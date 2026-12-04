// 감시·파일 트리에서 제외할 경로 — 빌드 산출물·의존성 폴더와 작업 폴더의 .gitignore 규칙.
// Rust 의 target/ 처럼 파일이 수만 개인 폴더까지 감시하면 파일 핸들이 바닥나 CLI 를 실행하지 못한다 (spawn EBADF).
import fs from 'node:fs';
import path from 'node:path';
import { AGENCY_DIR } from './paths.js';

export const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn',
  'node_modules', 'bower_components', '.pnpm-store', '.yarn',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.vite', '.angular', '.expo',
  'dist', 'build', '.cache', 'coverage', '.nyc_output',
  'target', // Rust·Maven
  '.gradle', 'Pods', 'DerivedData', '.build', '.dart_tool',
  '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.ipynb_checkpoints',
  '.terraform', '.idea',
]);

// 운영체제·동기화 도구가 만드는 파일 (Finder 로 폴더를 열면 생기는 .DS_Store 등) — 산출물이 아니므로 무시
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized', 'Icon\r']);
export const isJunkFile = (name) => IGNORED_FILES.has(name) || name.startsWith('._') || name.startsWith('~$');

/** gitignore 의 glob 한 줄을 정규식으로 (부정 규칙 `!` 은 지원하지 않는다 — 더 많이 무시하는 쪽으로 안전) */
function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i);
      if (end < 0) re += '\\[';
      else {
        re += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return re;
}

/** .gitignore 본문 → [{ re, dirOnly }] */
export function parseGitignore(text) {
  const rules = [];
  for (let line of String(text || '').split(/\r?\n/)) {
    line = line.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    // 가운데에 / 가 있거나 / 로 시작하면 작업 폴더 기준, 아니면 어느 깊이에서든 이름과 맞춘다
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    if (!line) continue;
    const body = globToRegex(line);
    rules.push({ re: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`), dirOnly });
  }
  return rules;
}

/**
 * 작업 폴더 기준 상대 경로(`a/b/c`)를 제외할지 판단하는 함수를 만든다.
 * isDir 를 모르면(삭제 이벤트 등) 디렉터리 전용 규칙은 상위 폴더에만 적용된다.
 */
export function createIgnore(workspace, { gitignore = true } = {}) {
  let rules = [];
  let stamp = null;
  const file = path.join(workspace, '.gitignore');
  const reload = () => {
    let st = null;
    try {
      st = fs.statSync(file);
    } catch {
      /* .gitignore 없음 */
    }
    const next = st ? `${st.mtimeMs}:${st.size}` : 'none';
    if (next === stamp) return;
    stamp = next;
    try {
      rules = st && gitignore ? parseGitignore(fs.readFileSync(file, 'utf8')) : [];
    } catch {
      rules = [];
    }
  };
  reload();

  const matchRule = (rel, isDir) => rules.some((r) => (!r.dirOnly || isDir) && r.re.test(rel));

  const ignored = (rel, isDir = false) => {
    if (!rel) return false;
    const parts = rel.split('/');
    if (parts[0] === AGENCY_DIR) return true;
    if (isJunkFile(parts[parts.length - 1])) return true;
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      if ((!last || isDir) && IGNORED_DIRS.has(parts[i])) return true;
      if (rules.length && matchRule(parts.slice(0, i + 1).join('/'), !last || isDir)) return true;
    }
    return false;
  };
  ignored.reload = reload;
  return ignored;
}
