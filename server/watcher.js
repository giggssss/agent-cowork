// 워크스페이스 파일 감시자 — 변경을 감지해 Diff 를 계산하고 이벤트로 내보낸다.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import chokidar from 'chokidar';
import { createTwoFilesPatch } from 'diff';
import { AGENCY_DIR } from './paths.js';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', '__pycache__', '.venv', 'venv', 'dist', 'build', '.cache']);
// 운영체제·동기화 도구가 만드는 파일 (Finder 로 폴더를 열면 생기는 .DS_Store 등) — 산출물이 아니므로 무시
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized', 'Icon\r']);
export const isJunkFile = (name) => IGNORED_FILES.has(name) || name.startsWith('._') || name.startsWith('~$');
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_DIFF_CHARS = 30000;
const MAX_TREE_ENTRIES = 3000;

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function readText(abs) {
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_TEXT_BYTES) return null;
    const buf = fs.readFileSync(abs);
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
export function listTree(workspace) {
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
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name)) continue;
        if (relDir === AGENCY_DIR && (e.name === 'locks' || e.name === 'runs')) continue;
        out.push({ path: rel, type: 'dir' });
        walk(path.join(dir, e.name), rel);
      } else if (e.isFile()) {
        if (rel.endsWith('.tmp') && relDir === AGENCY_DIR) continue;
        if (isJunkFile(e.name)) continue;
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
  constructor(workspace) {
    super();
    this.workspace = path.resolve(workspace);
    this.snapshots = new Map(); // rel -> 마지막으로 본 텍스트 내용
    this.attribution = new Map(); // rel -> { agent, until }
    this.resolveAuthor = () => null; // 오케스트레이터가 주입: (rel, mtimeMs) → 그 시각에 쓰기 중이던 에이전트
    this.ready = false;
    this.watcher = null;
  }

  #rel(abs) {
    return path.relative(this.workspace, abs).split(path.sep).join('/');
  }

  #ignored(abs) {
    const rel = this.#rel(abs);
    if (!rel) return false;
    const parts = rel.split('/');
    if (parts[0] === AGENCY_DIR) return true;
    if (isJunkFile(parts[parts.length - 1])) return true;
    return parts.some((p) => IGNORED_DIRS.has(p));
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

  start() {
    return new Promise((resolve) => {
      this.watcher = chokidar.watch(this.workspace, {
        ignored: (p) => this.#ignored(p),
        ignoreInitial: false,
        awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 30 },
      });
      const onChange = (change) => (abs) => {
        const rel = this.#rel(abs);
        if (!rel) return;
        if (!this.ready) {
          if (change !== 'unlink') this.snapshots.set(rel, readText(abs));
          return;
        }
        const before = this.snapshots.get(rel);
        const after = change === 'unlink' ? null : readText(abs);
        if (change === 'unlink') this.snapshots.delete(rel);
        else this.snapshots.set(rel, after);
        if (change === 'change' && before === after && after !== null) return; // 내용 변화 없음
        const isText = change === 'unlink' ? before != null : after !== null;
        const { diff, added, removed } = isText
          ? computeDiff(rel, before ?? '', after ?? '')
          : { diff: null, added: 0, removed: 0 };
        // 감시 시작 전부터 있던 파일인데 스냅샷이 없으면 'add' 로 취급된다
        const kind = change === 'change' && before === undefined ? 'add' : change;
        this.emit('change', { path: rel, change: kind, diff, added, removed, binary: !isText, by: this.#author(rel, abs) });
      };
      this.watcher
        .on('add', onChange('add'))
        .on('change', onChange('change'))
        .on('unlink', onChange('unlink'))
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
    await this.watcher?.close();
    this.watcher = null;
  }
}
