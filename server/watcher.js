// 워크스페이스 파일 감시자 — 변경을 감지해 Diff 를 계산하고 이벤트로 내보낸다.
import fs from 'node:fs';
import { readLocalFile } from './offload.js';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import chokidar from 'chokidar';
import { createTwoFilesPatch } from 'diff';
import { AGENCY_DIR } from './paths.js';
import { createIgnore, isJunkFile } from './ignore.js';

export { isJunkFile } from './ignore.js';
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_DIFF_CHARS = 30000;
const MAX_TREE_ENTRIES = 3000;
// 감시 시작 시 내용을 기억해 두는(diff 계산용) 파일 수·총량 상한 — 큰 폴더에서 메모리가 바닥나지 않도록
const MAX_SNAPSHOT_FILES = 20000;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
// 네이티브 재귀 감시: macOS(FSEvents)·Windows 는 폴더 전체를 핸들 하나로 감시한다.
// (chokidar 4 는 macOS 에서 파일마다 핸들을 열어, 파일이 많은 폴더에서 핸들이 바닥난다)
const NATIVE_RECURSIVE = process.platform === 'darwin' || process.platform === 'win32';

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function readText(abs) {
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_TEXT_BYTES) return null;
    const buf = readLocalFile(abs);
    return isBinary(buf) ? null : buf.toString('utf8');
  } catch {
    return null;
  }
}

export function computeDiff(rel, before, after) {
  const patch = createTwoFilesPatch(rel, rel, before ?? '', after ?? '', '', '', { context: 3 });
  let added = 0;
  let removed = 0;
  const lines = patch.split('\n');
  for (const line of lines.slice(4)) {
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  // 헤더 4줄(Index/====/---/+++)은 UI 에서 불필요
  let diff = lines.slice(4).join('\n');
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n… (diff 가 너무 길어 생략됨)`;
  return { diff, added, removed };
}

/** 워크스페이스 파일 트리 (평탄한 목록). .agency 는 메타데이터 파일만 포함한다. */
export function listTree(workspace, { ignore = createIgnore(workspace) } = {}) {
  const out = [];
  const walk = (dir, relDir) => {
    if (out.length >= MAX_TREE_ENTRIES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= MAX_TREE_ENTRIES) return;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      const inAgency = rel === AGENCY_DIR || rel.startsWith(`${AGENCY_DIR}/`);
      if (e.isDirectory()) {
        if (inAgency ? relDir === AGENCY_DIR && (e.name === 'locks' || e.name === 'runs') : ignore(rel, true)) continue;
        out.push({ path: rel, type: 'dir' });
        walk(path.join(dir, e.name), rel);
      } else if (e.isFile()) {
        if (rel.endsWith('.tmp') && relDir === AGENCY_DIR) continue;
        if (isJunkFile(e.name) || (!inAgency && ignore(rel, false))) continue;
        let size = 0;
        let mtime = 0;
        try {
          const st = fs.statSync(path.join(dir, e.name));
          size = st.size;
          mtime = st.mtimeMs;
        } catch {
          /* 사라진 파일 */
        }
        out.push({ path: rel, type: 'file', size, mtime });
      }
    }
  };
  walk(workspace, '');
  return out;
}

export class WorkspaceWatcher extends EventEmitter {
  constructor(workspace, { native = NATIVE_RECURSIVE, debounceMs = 150 } = {}) {
    super();
    this.workspace = path.resolve(workspace);
    this.snapshots = new Map(); // rel -> 마지막으로 본 텍스트 내용 (null = 바이너리·대용량)
    this.snapshotBytes = 0;
    this.files = new Set(); // 알고 있는 파일 (삭제 감지용)
    this.dirs = new Set();
    this.attribution = new Map(); // rel -> { agent, until }
    this.resolveAuthor = () => null; // 오케스트레이터가 주입: (rel, mtimeMs) → 그 시각에 쓰기 중이던 에이전트
    this.ignore = createIgnore(this.workspace);
    this.native = native;
    this.debounceMs = debounceMs;
    this.pending = new Map(); // rel -> timer
    this.ready = false;
    this.watcher = null;
  }

  #rel(abs) {
    return path.relative(this.workspace, abs).split(path.sep).join('/');
  }

  /** 오케스트레이터가 직접 쓴 파일의 작성자를 미리 알려 둔다. */
  attribute(rel, agent) {
    this.attribution.set(rel, { agent, until: Date.now() + 15000 });
  }

  #author(rel, abs) {
    const a = this.attribution.get(rel);
    if (a) {
      this.attribution.delete(rel);
      if (a.until > Date.now()) return a.agent;
    }
    // 이벤트는 실제 쓰기보다 늦게 도착하므로, 파일의 수정 시각으로 작성자를 찾는다
    let mtime = Date.now();
    try {
      mtime = fs.statSync(abs).mtimeMs;
    } catch {
      /* 삭제된 파일 */
    }
    return this.resolveAuthor(rel, mtime);
  }

  /** diff 용 내용 기억 — 상한을 넘으면 기억하지 않는다 (그 파일의 다음 변경은 '새 파일'로 보인다) */
  #remember(rel, text) {
    const prev = this.snapshots.get(rel);
    if (typeof prev === 'string') this.snapshotBytes -= prev.length;
    this.snapshots.delete(rel);
    if (text === undefined) return;
    const size = typeof text === 'string' ? text.length : 0;
    if (this.snapshots.size >= MAX_SNAPSHOT_FILES || this.snapshotBytes + size > MAX_SNAPSHOT_BYTES) return;
    this.snapshots.set(rel, text);
    this.snapshotBytes += size;
  }

  #emitChange(change, rel, abs) {
    const before = this.snapshots.get(rel);
    const after = change === 'unlink' ? null : readText(abs);
    if (change === 'unlink') {
      this.files.delete(rel);
      this.#remember(rel, undefined);
    } else {
      this.files.add(rel);
      this.#remember(rel, after);
    }
    if (!this.ready) return;
    if (change === 'change' && before === after && after !== null) return; // 내용 변화 없음
    const isText = change === 'unlink' ? before != null : after !== null;
    const { diff, added, removed } = isText
      ? computeDiff(rel, before ?? '', after ?? '')
      : { diff: null, added: 0, removed: 0 };
    // 감시 시작 전부터 있던 파일인데 스냅샷이 없으면 'add' 로 취급된다
    const kind = change === 'change' && before === undefined ? 'add' : change;
    this.emit('change', { path: rel, change: kind, diff, added, removed, binary: !isText, by: this.#author(rel, abs) });
  }

  /** 폴더를 훑어 파일을 등록한다. ready 이후에 새로 생긴 폴더라면 그 안의 파일을 'add' 로 알린다. */
  #scan(relDir) {
    const stack = [relDir];
    while (stack.length) {
      const rd = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(rd ? path.join(this.workspace, rd) : this.workspace, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const rel = rd ? `${rd}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (this.ignore(rel, true)) continue;
          this.dirs.add(rel);
          stack.push(rel);
        } else if (e.isFile()) {
          if (this.ignore(rel, false) || this.files.has(rel)) continue;
          this.#emitChange('add', rel, path.join(this.workspace, rel));
        }
      }
    }
  }

  #queue(rel) {
    if (!rel || rel.startsWith('..')) return;
    if (rel === '.gitignore') this.ignore.reload();
    if (this.ignore(rel, false)) return; // 무시 대상 폴더 안의 이벤트 (빌드 산출물 등) 는 여기서 버린다
    clearTimeout(this.pending.get(rel));
    this.pending.set(
      rel,
      setTimeout(() => {
        this.pending.delete(rel);
        this.#settle(rel);
      }, this.debounceMs),
    );
  }

  #settle(rel) {
    if (!this.watcher) return;
    const abs = path.join(this.workspace, rel);
    let st = null;
    try {
      st = fs.statSync(abs);
    } catch {
      /* 삭제됨 */
    }
    if (st?.isDirectory()) {
      if (this.ignore(rel, true) || this.dirs.has(rel)) return;
      this.dirs.add(rel);
      this.#scan(rel); // 통째로 옮겨 온 폴더는 안의 파일 이벤트가 따로 오지 않는다
      this.emit('tree');
      return;
    }
    if (st?.isFile()) {
      this.#emitChange(this.files.has(rel) ? 'change' : 'add', rel, abs);
      return;
    }
    if (this.dirs.has(rel)) {
      const prefix = `${rel}/`;
      for (const d of [...this.dirs]) if (d === rel || d.startsWith(prefix)) this.dirs.delete(d);
      for (const f of [...this.files]) if (f.startsWith(prefix)) this.#emitChange('unlink', f, path.join(this.workspace, f));
      this.emit('tree');
    } else if (this.files.has(rel)) {
      this.#emitChange('unlink', rel, abs);
    }
  }

  start() {
    return this.native ? this.#startNative() : this.#startChokidar();
  }

  async #startNative() {
    this.#scan('');
    try {
      this.watcher = fs.watch(this.workspace, { recursive: true }, (event, filename) => {
        if (filename) this.#queue(String(filename).split(path.sep).join('/'));
      });
    } catch (e) {
      this.emit('error', e);
      return this;
    }
    this.watcher.on('error', (e) => this.emit('error', e));
    this.ready = true;
    return this;
  }

  #startChokidar() {
    return new Promise((resolve) => {
      this.watcher = chokidar.watch(this.workspace, {
        ignored: (p, stats) => this.ignore(this.#rel(p), Boolean(stats?.isDirectory())),
        ignoreInitial: false,
        awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 30 },
      });
      const on = (change) => (abs) => {
        const rel = this.#rel(abs);
        if (rel) this.#emitChange(change, rel, abs);
      };
      this.watcher
        .on('add', on('add'))
        .on('change', on('change'))
        .on('unlink', on('unlink'))
        .on('addDir', () => this.ready && this.emit('tree'))
        .on('unlinkDir', () => this.ready && this.emit('tree'))
        .on('error', (e) => this.emit('error', e))
        .on('ready', () => {
          this.ready = true;
          resolve(this);
        });
    });
  }

  async stop() {
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
    const w = this.watcher;
    this.watcher = null;
    await w?.close();
  }
}
