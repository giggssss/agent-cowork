// 프로젝트(작업 폴더) 전환: 새 프로젝트는 별도 폴더에서, 이전 프로젝트로 되돌아가기, 진행 중 전환
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../server/config.js';
import { createApp } from '../server/app.js';
import { createMockBackend } from '../server/mock.js';
import { projectSlug, createProjectDir, listProjects, readCurrent, writeCurrent } from '../server/projects.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function makeConfig() {
  const config = structuredClone(DEFAULT_CONFIG);
  config.workspace = tmp('ta-ws-');
  config.projectsDir = path.join(tmp('ta-projects-'), 'projects');
  config.port = 0;
  config.limits = { ...config.limits, retries: 0 };
  return config;
}

const mockTeam = (delayMs = 0) => Object.fromEntries(['claude', 'gpt', 'gemini'].map((id) => [id, createMockBackend(id, { delayMs })]));

test('projectSlug: 날짜 + 이름, 위험한 문자 제거, 한글 유지', () => {
  const now = new Date(2026, 11, 4, 9, 0, 0);
  assert.equal(projectSlug('포모도로 타이머 웹앱', now), '20261204-포모도로-타이머-웹앱');
  assert.equal(projectSlug('../../etc/passwd', now), '20261204-etc-passwd');
  assert.equal(projectSlug('a/b\\c:d*?"<>|', now), '20261204-a-b-c-d');
  assert.equal(projectSlug('   ', now), '20261204-새-프로젝트');
  assert.equal(projectSlug('x'.repeat(100), now).length, '20261204-'.length + 40);
  assert.equal(projectSlug('한글'.normalize('NFD'), now), '20261204-한글'); // macOS 가 돌려주는 NFD 도 NFC 로
});

test('createProjectDir·listProjects·current: 겹치지 않는 폴더, 최근 순 목록, 마지막 프로젝트 기억', () => {
  const root = path.join(tmp('ta-p-'), 'projects');
  const def = tmp('ta-def-');
  const now = new Date(2026, 11, 4);
  const a = createProjectDir(root, '같은 이름', now);
  const b = createProjectDir(root, '같은 이름', now);
  assert.equal(path.basename(a), '20261204-같은-이름');
  assert.equal(path.basename(b), '20261204-같은-이름-2');
  fs.mkdirSync(path.join(b, '.agency'), { recursive: true });
  fs.writeFileSync(path.join(b, '.agency', 'state.json'), JSON.stringify({ goal: '목표 B', status: 'completed', updatedAt: new Date(2030, 0, 1).toISOString() }));

  const list = listProjects({ projectsDir: root, defaultWorkspace: def, current: a });
  assert.deepEqual(list.map((p) => p.path), [a, b, def]); // 현재 → 최근 갱신 순
  assert.equal(list[0].current, true);
  assert.equal(list[1].goal, '목표 B');
  assert.equal(list[1].status, 'completed');
  assert.equal(list[2].isDefault, true);
  assert.match(list[2].name, /^기본 작업 폴더/);

  assert.equal(readCurrent(root), null);
  writeCurrent(root, b);
  assert.equal(readCurrent(root), b);
  fs.rmSync(b, { recursive: true });
  assert.equal(readCurrent(root), null); // 사라진 폴더는 무시
});

test('새 프로젝트는 별도 폴더에서 진행되고, 이전 프로젝트로 돌아가면 그 대화·상태가 복원된다', async () => {
  const config = makeConfig();
  const instance = await createApp(config, { backends: mockTeam(), watch: false });
  const { orchestrator } = instance;
  try {
    const first = config.workspace;
    instance.handleInput('/goal 첫 번째 프로젝트');
    await orchestrator.runPromise;
    assert.equal(orchestrator.state.status, 'completed');
    const firstFiles = fs.readdirSync(first).filter((f) => !f.startsWith('.'));
    assert.ok(firstFiles.length > 0);

    const res = await instance.handleInput('/new 두 번째: 계산기 앱');
    assert.ok(res.runId);
    const second = config.workspace;
    assert.notEqual(second, first);
    assert.equal(path.dirname(second), config.projectsDir);
    assert.match(path.basename(second), /^\d{8}-두-번째$/);
    assert.equal(orchestrator.workspace, second);
    await orchestrator.runPromise;
    assert.equal(orchestrator.state.goal, '두 번째: 계산기 앱');
    assert.equal(orchestrator.state.status, 'completed');
    // 결과물이 서로 섞이지 않는다
    assert.deepEqual(fs.readdirSync(first).filter((f) => !f.startsWith('.')).sort(), firstFiles.sort());
    assert.ok(fs.existsSync(path.join(second, '.agency', 'report.md')));

    // 목록과 전환
    const list = instance.projects();
    assert.equal(list.length, 2);
    assert.equal(list.find((p) => p.current).path, second);
    await instance.openProject(first);
    assert.equal(config.workspace, first);
    assert.equal(orchestrator.state.goal, '첫 번째 프로젝트');
    assert.ok(orchestrator.snapshot().messages.some((m) => m.text === '/goal 첫 번째 프로젝트'));
    assert.ok(!orchestrator.snapshot().messages.some((m) => /두 번째/.test(m.text || '')));
    assert.equal(instance.blackboard.workspace, first);

    await assert.rejects(instance.openProject('/etc'), /목록에 없는 프로젝트/);
    assert.throws(() => instance.handleInput('/new'), /목표를 함께/);
    instance.handleInput('/projects');
    assert.match(orchestrator.snapshot().messages.at(-1).text, /프로젝트 목록\*\* \(2개\)/);
  } finally {
    await instance.close();
  }
});

test('진행 중에는 전환을 막고, stopCurrent 면 중단한 뒤 새 프로젝트를 시작한다 (HTTP API)', async () => {
  const config = makeConfig();
  const instance = await createApp(config, { backends: mockTeam(200), watch: false });
  const { orchestrator } = instance;
  const { port } = await instance.listen();
  const base = `http://127.0.0.1:${port}`;
  const post = (body) =>
    fetch(`${base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const first = config.workspace;
    instance.handleInput('/goal 오래 걸리는 작업');
    assert.equal(orchestrator.isBusy(), true);

    let r = await post({ action: 'create', goal: '다른 작업' });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /진행 중/);
    assert.equal(config.workspace, first);
    assert.throws(() => instance.handleInput('/new 다른 작업'), /진행 중인 작업이 있습니다/);

    r = await post({ action: 'create', name: '급한 일', goal: '급한 일을 먼저 해 줘', stopCurrent: true });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.runId);
    assert.match(body.project.name, /^\d{8}-급한-일$/);
    assert.equal(orchestrator.state.goal, '급한 일을 먼저 해 줘');
    // 이전 프로젝트는 '중단됨' 으로 남는다
    const old = JSON.parse(fs.readFileSync(path.join(first, '.agency', 'state.json'), 'utf8'));
    assert.equal(old.status, 'stopped');

    r = await fetch(`${base}/api/projects`);
    const listed = await r.json();
    assert.equal(listed.busy, true);
    assert.equal(listed.projects.length, 2);
    assert.equal(listed.current, config.workspace);

    orchestrator.stop();
    await orchestrator.runPromise;
    r = await post({ action: 'open', path: first });
    assert.equal(r.status, 200);
    assert.equal(config.workspace, first);
    assert.equal((await post({ action: 'open', path: '/tmp' })).status, 400);
    assert.equal((await post({ action: 'nope' })).status, 400);
    assert.equal((await post({ action: 'create' })).status, 400);
    const meta = await (await fetch(`${base}/api/snapshot`)).json();
    assert.equal(meta.meta.workspace, first);
    assert.equal(meta.meta.project.isDefault, true);
  } finally {
    await instance.close();
  }
});

test('서버를 다시 켜면 마지막으로 연 프로젝트를 이어서 연다 (--workspace 를 지정하지 않은 경우)', async () => {
  const config = makeConfig();
  config.workspaceExplicit = false;
  const def = config.workspace;
  const a = await createApp(config, { backends: mockTeam(), watch: false });
  let created;
  try {
    created = (await a.newProject({ name: '이어서 열기' })).project.path;
    assert.equal(readCurrent(config.projectsDir), created);
  } finally {
    await a.close();
  }

  const again = { ...structuredClone(config), workspace: def };
  const b = await createApp(again, { backends: mockTeam(), watch: false });
  try {
    assert.equal(again.workspace, created);
  } finally {
    await b.close();
  }

  const explicit = { ...structuredClone(config), workspace: def, workspaceExplicit: true };
  const c = await createApp(explicit, { backends: mockTeam(), watch: false });
  try {
    assert.equal(explicit.workspace, def); // 명시한 폴더가 우선
  } finally {
    await c.close();
  }
});
