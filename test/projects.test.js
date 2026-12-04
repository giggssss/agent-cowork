// 프로젝트(작업 폴더) 전환: 새 프로젝트는 별도 폴더에서, 이전 프로젝트로 되돌아가기, 진행 중 전환
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../server/config.js';
import { createApp } from '../server/app.js';
import { createMockBackend } from '../server/mock.js';
import { projectSlug, createProjectDir, listProjects, checkWorkDir, ProjectSettings } from '../server/projects.js';
import { ROOT } from '../server/config.js';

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

test('createProjectDir·listProjects·ProjectSettings: 겹치지 않는 폴더, 최근 순 목록, 설정 기억', () => {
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

  // 최근에 연 바깥 폴더도 목록에 나온다
  const outside = tmp('ta-outside-');
  assert.ok(listProjects({ projectsDir: root, defaultWorkspace: def, current: a, recent: [outside] }).some((p) => p.path === outside));

  const stateDir = tmp('ta-state-');
  const st = new ProjectSettings(stateDir);
  assert.equal(st.current, null);
  st.remember(b);
  st.remember(outside);
  st.update({ projectsDir: root });
  const again = new ProjectSettings(stateDir); // 파일에서 다시 읽기
  assert.equal(again.current, outside);
  assert.deepEqual(again.recent, [outside, b]);
  assert.equal(again.projectsDir, root);
  fs.rmSync(b, { recursive: true });
  assert.deepEqual(again.recent, [outside]); // 사라진 폴더는 무시
  assert.equal(new ProjectSettings(null).current, null); // stateDir 없으면 메모리에만
});

test('checkWorkDir: 사용자가 지정한 폴더를 검사한다', () => {
  const home = '/Users/me';
  const opts = { appRoot: '/Users/me/dev/agency', allowed: ['/Users/me/dev/agency/workspace'], home, platform: 'darwin' };
  assert.equal(checkWorkDir('~/Documents/my-app', opts), '/Users/me/Documents/my-app');
  assert.equal(checkWorkDir('/Users/me/Documents/a/../b/', opts), '/Users/me/Documents/b');
  assert.equal(checkWorkDir('/Users/me/dev/agency/workspace/sub', opts), '/Users/me/dev/agency/workspace/sub');
  for (const [bad, why] of [
    ['', /경로를 입력/],
    ['relative/dir', /전체 경로/],
    ['/', /최상위/],
    ['~', /홈 폴더 자체/],
    ['/Users/me/', /홈 폴더 자체/],
    ['/System/Library/x', /시스템 폴더/],
    ['/usr/local/bin', /시스템 폴더/],
    ['/Users/me/dev/agency', /앱 소스 폴더/],
    ['/Users/me/dev/agency/server', /앱 소스 폴더/],
  ]) {
    assert.throws(() => checkWorkDir(bad, opts), why, bad);
  }
  assert.throws(() => checkWorkDir('C:\\Windows\\System32', { home: 'C:\\Users\\me', platform: 'win32' }), /시스템 폴더/);
  const file = path.join(tmp('ta-file-'), 'a.txt');
  fs.writeFileSync(file, 'x');
  assert.throws(() => checkWorkDir(file, { home }), /파일입니다/);
});

test('작업 폴더 직접 지정·기존 폴더 열기·기본 위치 변경·폴더 선택 창 (HTTP API)', async () => {
  const config = makeConfig();
  const picks = [];
  let nextPick = null;
  const instance = await createApp(config, {
    backends: mockTeam(),
    watch: false,
    pickFolder: async (opts) => {
      picks.push(opts);
      return nextPick;
    },
  });
  const { orchestrator } = instance;
  const { port } = await instance.listen();
  const base = `http://127.0.0.1:${port}`;
  const post = (url, body) =>
    fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    // 1) 새 프로젝트를 내가 고른 폴더(아직 없음)에서 시작
    const mine = path.join(tmp('ta-mine-'), '내-앱');
    let r = await post('/api/projects', { action: 'create', goal: '내 폴더에서 해 줘', dir: mine });
    assert.equal(r.status, 200);
    assert.equal(config.workspace, mine);
    await orchestrator.runPromise;
    assert.equal(orchestrator.state.status, 'completed');
    assert.ok(fs.existsSync(path.join(mine, '.agency', 'report.md')));

    // 2) 이미 파일이 있는 기존 폴더 열기 → 목록에 남는다
    const existing = tmp('ta-existing-');
    fs.writeFileSync(path.join(existing, 'main.py'), 'print(1)\n');
    r = await post('/api/projects', { action: 'open', path: existing });
    assert.equal(r.status, 200);
    assert.equal(config.workspace, existing);
    assert.ok(orchestrator.snapshot().tree.some((t) => t.path === 'main.py'));
    const list = await (await fetch(`${base}/api/projects`)).json();
    assert.ok(list.projects.some((p) => p.path === mine));
    assert.ok(list.projects.some((p) => p.path === existing && p.current));

    // 위험한 경로·없는 폴더는 거부
    for (const bad of ['/usr', '/', 'relative', path.join(ROOT, 'server'), path.join(existing, 'nope')]) {
      r = await post('/api/projects', { action: 'open', path: bad });
      assert.equal(r.status, 400, bad);
    }
    r = await post('/api/projects', { action: 'create', goal: 'x', dir: '/etc/evil' });
    assert.equal(r.status, 400);
    assert.equal(config.workspace, existing);

    // 3) 새 프로젝트 기본 위치 바꾸기
    const newHome = path.join(tmp('ta-home-'), 'MyProjects');
    r = await post('/api/settings', { projectsDir: newHome });
    assert.equal(r.status, 200);
    assert.equal(config.projectsDir, newHome);
    assert.ok(fs.existsSync(newHome));
    r = await post('/api/projects', { action: 'create', name: '기본 위치 확인' });
    assert.equal(path.dirname(config.workspace), newHome);
    assert.equal((await post('/api/settings', { projectsDir: '/System' })).status, 400);
    assert.equal((await post('/api/settings', {})).status, 400);

    // 4) 폴더 선택 창: 고른 경로 / 취소
    nextPick = '/Users/someone/picked';
    r = await post('/api/pick-folder', { purpose: 'projectsDir' });
    assert.deepEqual(await r.json(), { path: '/Users/someone/picked' });
    assert.match(picks[0].prompt, /기본 위치/);
    nextPick = null;
    r = await post('/api/pick-folder', {});
    assert.deepEqual(await r.json(), { canceled: true });

    // 5) 채팅 명령 /open
    await instance.handleInput(`/open ${mine}`);
    assert.equal(config.workspace, mine);
    assert.throws(() => instance.handleInput('/open'), /경로를 입력/);
  } finally {
    await instance.close();
  }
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

    await assert.rejects(instance.openProject('/etc'), /시스템 폴더/);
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
    assert.equal((await post({ action: 'open', path: '/usr/bin' })).status, 400);
    assert.equal((await post({ action: 'nope' })).status, 400);
    assert.equal((await post({ action: 'create' })).status, 400);
    const meta = await (await fetch(`${base}/api/snapshot`)).json();
    assert.equal(meta.meta.workspace, first);
    assert.equal(meta.meta.project.isDefault, true);
  } finally {
    await instance.close();
  }
});

test('서버를 다시 켜면 마지막 프로젝트와 기본 위치를 이어서 쓴다 (--workspace 를 지정하지 않은 경우)', async () => {
  const config = makeConfig();
  config.workspaceExplicit = false;
  config.stateDir = tmp('ta-state-');
  const customHome = path.join(tmp('ta-home-'), 'P');
  const def = config.workspace;
  const a = await createApp(config, { backends: mockTeam(), watch: false });
  let created;
  try {
    a.setProjectsDir(customHome);
    created = (await a.newProject({ name: '이어서 열기' })).project.path;
    assert.equal(path.dirname(created), customHome);
  } finally {
    await a.close();
  }

  const again = { ...structuredClone(config), workspace: def };
  const b = await createApp(again, { backends: mockTeam(), watch: false });
  try {
    assert.equal(again.workspace, created);
    assert.equal(again.projectsDir, customHome);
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
