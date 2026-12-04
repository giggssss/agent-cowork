// 프로젝트(= 작업 폴더) 관리 — 새 프로젝트마다 별도 폴더를 만들어 결과물이 섞이지 않게 하고,
// 이전 프로젝트로 되돌아갈 수 있게 목록을 제공한다.
//
//   projects/
//     .current                 마지막으로 연 프로젝트 경로 (서버 재시작 시 복원)
//     20261204-포모도로-타이머/  프로젝트 하나 = 작업 폴더 하나 (.agency/ 에 대화·상태 보관)
import fs from 'node:fs';
import path from 'node:path';
import { AGENCY_DIR } from './paths.js';

const CURRENT_FILE = '.current';
const MAX_NAME = 40;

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

export function readCurrent(projectsDir) {
  try {
    const p = fs.readFileSync(path.join(projectsDir, CURRENT_FILE), 'utf8').trim();
    return p && fs.statSync(p).isDirectory() ? p : null;
  } catch {
    return null;
  }
}

export function writeCurrent(projectsDir, dir) {
  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.writeFileSync(path.join(projectsDir, CURRENT_FILE), `${dir}\n`);
  } catch {
    /* 기억하지 못해도 동작에는 지장 없음 */
  }
}

const same = (a, b) => path.resolve(a).normalize('NFC') === path.resolve(b).normalize('NFC');

/** 폴더 하나의 요약: 마지막 목표·상태·갱신 시각 */
export function describeProject(dir, { defaultWorkspace } = {}) {
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(path.join(dir, AGENCY_DIR, 'state.json'), 'utf8'));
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

/** 기본 작업 폴더 + projects/ 의 하위 폴더 + (목록에 없으면) 현재 폴더. 최근에 쓴 순서. */
export function listProjects({ projectsDir, defaultWorkspace, current }) {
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
  add(current);
  return dirs
    .map((d) => ({ ...describeProject(d, { defaultWorkspace }), current: Boolean(current && same(d, current)) }))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.updatedAt - a.updatedAt);
}

export const isSameDir = same;
