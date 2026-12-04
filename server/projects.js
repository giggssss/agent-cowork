// 프로젝트(= 작업 폴더) 관리 — 새 프로젝트마다 별도 폴더를 만들어 결과물이 섞이지 않게 하고,
// 이전 프로젝트로 되돌아갈 수 있게 목록을 제공한다.
//
//   <projectsDir>/20261204-포모도로-타이머/   새 프로젝트 기본 위치 (프로젝트 하나 = 작업 폴더 하나)
//   사용자가 고른 아무 폴더                  "작업 폴더 직접 지정" / "기존 폴더 열기"
//   <stateDir>/settings.json                기본 위치·마지막 프로젝트·최근 폴더 목록 기억
import fs from 'node:fs';
import { readLocalFile } from './offload.js';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AGENCY_DIR } from './paths.js';

const MAX_NAME = 40;
const MAX_RECENT = 30;

const pad = (n) => String(n).padStart(2, '0');

/** 사람이 읽을 수 있는 폴더 이름: 날짜 + 이름(한글 허용, 파일 시스템에 위험한 문자 제거) */
export function projectSlug(name, now = new Date()) {
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const cleaned = String(name || '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, MAX_NAME)
    .replace(/-+$/, '');
  return cleaned ? `${date}-${cleaned}` : `${date}-새-프로젝트`;
}

/** projectsDir 아래에 겹치지 않는 새 프로젝트 폴더를 만든다 */
export function createProjectDir(projectsDir, name, now = new Date()) {
  fs.mkdirSync(projectsDir, { recursive: true });
  const base = projectSlug(name, now);
  let dir = path.join(projectsDir, base);
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(projectsDir, `${base}-${i}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * 사용자 설정 저장소 (stateDir/settings.json). stateDir 이 없으면 메모리에만 둔다 (테스트 등).
 *   { projectsDir, current, recent: [경로...] }
 */
export class ProjectSettings {
  constructor(stateDir) {
    this.file = stateDir ? path.join(stateDir, 'settings.json') : null;
    this.data = { recent: [] };
    if (this.file) {
      try {
        this.data = { recent: [], ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
      } catch {
        /* 처음 실행 */
      }
    }
    if (!Array.isArray(this.data.recent)) this.data.recent = [];
  }

  get projectsDir() {
    return this.data.projectsDir && isDir(this.data.projectsDir) ? this.data.projectsDir : null;
  }
  get current() {
    return this.data.current && isDir(this.data.current) ? this.data.current : null;
  }
  get recent() {
    return this.data.recent.filter(isDir);
  }

  update(patch) {
    this.data = { ...this.data, ...patch };
    this.#save();
  }

  /** 최근에 연 폴더 맨 앞에 추가 */
  remember(dir) {
    this.data.recent = [dir, ...this.data.recent.filter((d) => !same(d, dir))].slice(0, MAX_RECENT);
    this.data.current = dir;
    this.#save();
  }

  forget(dir) {
    this.data.recent = this.data.recent.filter((d) => !same(d, dir));
    this.#save();
  }

  #save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, `${JSON.stringify(this.data, null, 2)}\n`);
    } catch {
      /* 기억하지 못해도 동작에는 지장 없음 */
    }
  }
}

const SYSTEM_DIRS = {
  darwin: ['/System', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/dev', '/Library', '/Applications', '/cores'],
  linux: ['/usr', '/bin', '/sbin', '/etc', '/var', '/dev', '/proc', '/sys', '/boot', '/lib', '/opt', '/root', '/run'],
  win32: ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData'],
};

const inside = (child, parent, P = path) => {
  const rel = P.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel));
};

/**
 * 사용자가 지정한 작업 폴더 경로를 검사해 절대 경로로 돌려준다.
 * 에이전트가 파일을 쓰고 명령을 실행할 곳이므로 시스템 폴더·홈 폴더 자체·앱 소스 폴더는 막는다.
 */
export function checkWorkDir(input, { appRoot, allowed = [], home = os.homedir(), platform = process.platform } = {}) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const key = (p) => (platform === 'win32' ? p.toLowerCase() : p).normalize('NFC');
  let raw = String(input || '').trim();
  if (!raw) throw new Error('폴더 경로를 입력하세요');
  if (raw.includes('\0')) throw new Error('잘못된 경로입니다');
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) raw = P.join(home, raw.slice(1));
  if (!P.isAbsolute(raw)) throw new Error('전체 경로를 입력하세요 (예: /Users/me/Documents/my-app 또는 ~/Documents/my-app)');
  const dir = P.resolve(raw);
  if (P.parse(dir).root === dir) throw new Error('디스크 최상위 폴더는 작업 폴더로 쓸 수 없습니다');
  if (key(dir) === key(P.resolve(home))) throw new Error('홈 폴더 자체는 작업 폴더로 쓸 수 없습니다. 그 안에 폴더를 하나 만들어 지정하세요');
  for (const sys of SYSTEM_DIRS[platform] || []) {
    if (inside(key(dir), key(sys), P)) throw new Error(`시스템 폴더는 작업 폴더로 쓸 수 없습니다: ${sys}`);
  }
  if (appRoot && inside(key(dir), key(appRoot), P) && !allowed.some((a) => inside(key(dir), key(a), P))) {
    throw new Error('Trinity Agency 앱 소스 폴더 안은 작업 폴더로 쓸 수 없습니다. 다른 위치를 고르세요');
  }
  if (fs.existsSync(dir) && !isDir(dir)) throw new Error('폴더가 아니라 파일입니다');
  return dir;
}

/**
 * 운영체제의 폴더 선택 창을 띄워 사용자가 고른 경로를 돌려준다. 취소하면 null.
 * (서버와 브라우저가 같은 컴퓨터에 있으므로 서버가 창을 띄운다)
 */
export function pickFolder({ prompt = '작업 폴더를 선택하세요', start, platform = process.platform, timeoutMs = 10 * 60000 } = {}) {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  let cmd;
  let args;
  if (platform === 'darwin') {
    const def = start && isDir(start) ? ` default location (POSIX file "${esc(start)}")` : '';
    cmd = 'osascript';
    // activate: 선택 창을 브라우저 뒤가 아니라 앞에 띄운다 (다른 앱을 제어하지 않음)
    args = ['-e', 'activate', '-e', `POSIX path of (choose folder with prompt "${esc(prompt)}"${def})`];
  } else if (platform === 'win32') {
    cmd = 'powershell.exe';
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$d.Description = '${String(prompt).replace(/'/g, "''")}'`,
      '$d.ShowNewFolderButton = $true',
      start && isDir(start) ? `$d.SelectedPath = '${String(start).replace(/'/g, "''")}'` : '',
      "if ($d.ShowDialog() -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; $d.SelectedPath }",
    ].filter(Boolean);
    args = ['-NoProfile', '-STA', '-Command', ps.join('; ')];
  } else {
    cmd = 'zenity';
    args = ['--file-selection', '--directory', `--title=${prompt}`, ...(start && isDir(start) ? [`--filename=${start}/`] : [])];
  }
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: false });
    } catch (e) {
      reject(new Error(`폴더 선택 창을 열 수 없습니다 (${e.message}). 경로를 직접 입력하세요`));
      return;
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`폴더 선택 창을 열 수 없습니다 (${e.code || e.message}). 경로를 직접 입력하세요`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const picked = out.trim().replace(/[\\/]+$/, '');
      if (code === 0 && picked) resolve(picked || '/');
      else if (/cancel|-128/i.test(err) || code === 1 || code === 0) resolve(null); // 사용자가 취소
      else reject(new Error(`폴더 선택 창 오류: ${err.trim() || `exit ${code}`}`));
    });
  });
}

const same = (a, b) => path.resolve(a).normalize('NFC') === path.resolve(b).normalize('NFC');

/** 폴더 하나의 요약: 마지막 목표·상태·갱신 시각 */
export function describeProject(dir, { defaultWorkspace } = {}) {
  let state = null;
  try {
    state = JSON.parse(readLocalFile(path.join(dir, AGENCY_DIR, 'state.json'), 'utf8'));
  } catch {
    /* 아직 발주하지 않은 폴더 */
  }
  let mtime = 0;
  try {
    mtime = fs.statSync(dir).mtimeMs;
  } catch {
    /* 사라진 폴더 */
  }
  const isDefault = Boolean(defaultWorkspace && same(dir, defaultWorkspace));
  const updated = state?.updatedAt ? Date.parse(state.updatedAt) : mtime;
  return {
    path: dir,
    name: isDefault ? `기본 작업 폴더 (${path.basename(dir)})` : path.basename(dir).normalize('NFC'),
    isDefault,
    goal: state?.goal || null,
    status: state?.status || 'idle',
    updatedAt: Number.isFinite(updated) ? updated : 0,
  };
}

/** 기본 작업 폴더 + 기본 위치의 하위 폴더 + 최근에 연 폴더 + 현재 폴더. 최근에 쓴 순서. */
export function listProjects({ projectsDir, defaultWorkspace, current, recent = [] }) {
  const dirs = [];
  const add = (d) => {
    if (d && !dirs.some((x) => same(x, d))) dirs.push(d);
  };
  if (defaultWorkspace && fs.existsSync(defaultWorkspace)) add(defaultWorkspace);
  try {
    for (const e of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith('.')) add(path.join(projectsDir, e.name));
    }
  } catch {
    /* projects/ 가 아직 없음 */
  }
  for (const d of recent) if (isDir(d)) add(d);
  add(current);
  return dirs
    .map((d) => ({ ...describeProject(d, { defaultWorkspace }), current: Boolean(current && same(d, current)) }))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.updatedAt - a.updatedAt);
}

export const isSameDir = same;
