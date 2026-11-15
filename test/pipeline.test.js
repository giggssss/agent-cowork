import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { DEFAULT_CONFIG } from '../server/config.js';
import { createApp, isAllowedOrigin } from '../server/app.js';
import { createMockBackend } from '../server/mock.js';

function makeConfig(limits = {}) {
  const config = structuredClone(DEFAULT_CONFIG);
  config.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-ws-'));
  config.port = 0;
  config.limits = { ...config.limits, retries: 0, ...limits };
  return config;
}

// delayMs > 0 이면 실제 CLI 처럼 턴마다 시간이 걸려 파일 감시 이벤트가 턴별로 분리된다
const mockTeam = (delayMs = 0) => ({
  claude: createMockBackend('claude', { delayMs }),
  gpt: createMockBackend('gpt', { delayMs }),
  gemini: createMockBackend('gemini', { delayMs }),
});

/** meta 를 받아 응답 텍스트를 돌려주는 함수로 백엔드를 만든다 */
function scripted(fn, { agentic = false } = {}) {
  const calls = [];
  return {
    kind: 'cli',
    command: 'scripted',
    agentic,
    calls,
    async run(req) {
      calls.push(req);
      const out = await fn(req.meta, req);
      if (req.signal?.aborted) return { ok: false, text: '', error: '중단되었습니다' };
      return typeof out === 'string' ? { ok: true, text: out } : out;
    },
  };
}

const PLAN = (owner = 'claude') =>
  `[PLAN]\n\`\`\`json\n${JSON.stringify({ summary: 's', tasks: [{ id: 'T1', title: '구현', owner, files: ['out.txt'] }] })}\n\`\`\``;

async function runGoal(instance, goal = '테스트 목표') {
  instance.orchestrator.startGoal(goal);
  await instance.orchestrator.runPromise;
  return instance.orchestrator.state;
}

test('전체 파이프라인: mock 3인 팀이 4단계를 거쳐 납품한다', async () => {
  const config = makeConfig();
  // 턴 간격을 파일 감시자의 쓰기 안정화 대기(100ms)보다 길게 둬야 생성·수정 이벤트가 하나로 합쳐지지 않는다
  const instance = await createApp(config, { backends: mockTeam(150), watch: true });
  const events = [];
  instance.orchestrator.on('event', (e) => events.push(e));
  try {
    const state = await runGoal(instance, '간단한 카운터 웹앱');
    await new Promise((r) => setTimeout(r, 1200)); // 파일 감시 이벤트가 도착할 시간

    assert.equal(state.status, 'completed');
    assert.equal(state.phase, 4);
    assert.equal(state.consensus.kind, 'unanimous');
    assert.equal(state.consensus.loops, 1); // gpt 가 1회 수정 요청 → 수정 → 재리뷰 만장일치
    assert.deepEqual(state.tasks.map((t) => t.status), ['done', 'done', 'done']);

    const ws = config.workspace;
    const agency = (f) => path.join(ws, '.agency', f);
    assert.match(fs.readFileSync(agency('goal.md'), 'utf8'), /간단한 카운터 웹앱/);
    const plan = JSON.parse(fs.readFileSync(agency('plan.json'), 'utf8'));
    assert.equal(plan.consensus, 'unanimous');
    assert.deepEqual(plan.tasks.map((t) => t.owner), ['gemini', 'claude', 'gpt']);
    assert.equal(JSON.parse(fs.readFileSync(agency('state.json'), 'utf8')).status, 'completed');
    assert.match(fs.readFileSync(agency('report.md'), 'utf8'), /만장일치 승인[\s\S]*실행 방법/);
    const history = fs.readFileSync(agency('chat_history.md'), 'utf8');
    assert.match(history, /Phase 1[\s\S]*Phase 2[\s\S]*Phase 3[\s\S]*Phase 4/);
    assert.ok(!history.includes('<!doctype html>'), 'FILE_EDIT 본문은 대화록에서 생략되어야 한다');

    // 산출물: 리뷰 지적(setInterval)이 반영된 최종본
    assert.ok(fs.existsSync(path.join(ws, 'DESIGN.md')));
    assert.ok(fs.existsSync(path.join(ws, 'logic.test.js')));
    assert.ok(!fs.readFileSync(path.join(ws, 'index.html'), 'utf8').includes('setInterval'));

    // 락은 모두 해제되어야 한다
    assert.deepEqual(fs.readdirSync(agency('locks')), []);

    // Phase 1 은 최대 6회 발언
    const msgs = instance.blackboard.messages;
    const negotiate = msgs.filter((m) => m.kind === 'agent' && m.mode === 'negotiate');
    assert.ok(negotiate.length <= 6);
    assert.equal(negotiate.length, 5); // 마지막 발언자가 낸 안에 나머지 둘이 동의하면 조기 종료

    // 파일 감시자: 변경이 작성자와 함께 채팅에 기록된다
    const files = msgs.filter((m) => m.kind === 'file');
    const created = files.find((m) => m.path === 'index.html' && m.change === 'add');
    assert.equal(created.by, 'claude');
    const patched = files.find((m) => m.path === 'index.html' && m.change === 'change');
    assert.equal(patched.removed, 1);
    assert.match(patched.diff, /^-.*setInterval/m);

    assert.ok(events.some((e) => e.type === 'stream' && e.kind === 'text'));
    assert.ok(events.some((e) => e.type === 'plan'));
    assert.ok(events.some((e) => e.type === 'report'));
  } finally {
    await instance.close();
  }
});

test('Phase 1: 합의가 안 돼도 2라운드(6회 발언)에서 강제 종료하고 최신 분담안을 채택한다', async () => {
  const config = makeConfig();
  let n = 0;
  const stubborn = (id) =>
    scripted((meta) => {
      if (meta.mode === 'negotiate') {
        n += 1;
        return `[CHAT]\n내 안이 더 낫습니다 (${n})\n${PLAN(id)}`; // 매번 자기 안을 다시 낸다
      }
      if (meta.mode === 'execute') return `[FILE_EDIT path="out.txt"]\nby ${id}\n[/FILE_EDIT]\n[STATUS: DONE]`;
      if (meta.mode === 'review') return '[REVIEW]\nok\n[STATUS: APPROVED]';
      return '[REPORT]\n끝';
    });
  const backends = { claude: stubborn('claude'), gpt: stubborn('gpt'), gemini: stubborn('gemini') };
  const instance = await createApp(config, { backends, watch: false });
  try {
    const state = await runGoal(instance);
    assert.equal(state.status, 'completed');
    const negotiate = instance.blackboard.messages.filter((m) => m.mode === 'negotiate');
    assert.equal(negotiate.length, 6);
    const plan = instance.blackboard.readPlan();
    assert.equal(plan.consensus, 'round-limit');
    assert.equal(plan.tasks[0].owner, 'gpt'); // 발언 순서(gemini, claude, gpt)의 마지막 안
    assert.equal(fs.readFileSync(path.join(config.workspace, 'out.txt'), 'utf8'), 'by gpt\n');
  } finally {
    await instance.close();
  }
});

test('Phase 1: PLAN 이 한 번도 안 나오면 정리 턴 → 그래도 없으면 기본 분담안', async () => {
  const config = makeConfig();
  const vague = () =>
    scripted((meta) => {
      if (meta.mode === 'negotiate' || meta.mode === 'plan_compile') return '[CHAT]\n음… 잘 모르겠네요';
      if (meta.mode === 'execute') return '[CHAT]\n했습니다\n[STATUS: DONE]';
      if (meta.mode === 'review') return '[STATUS: APPROVED]';
      return '[REPORT]\n끝';
    });
  const instance = await createApp(config, { backends: { claude: vague(), gpt: vague(), gemini: vague() }, watch: false });
  try {
    const state = await runGoal(instance);
    assert.equal(state.status, 'completed');
    assert.equal(instance.blackboard.messages.filter((m) => m.mode === 'plan_compile').length, 3);
    assert.equal(state.tasks.length, 1);
    assert.equal(state.tasks[0].title, '목표 전체 구현');
  } finally {
    await instance.close();
  }
});

function reviewTeam(reviewStatus) {
  const make = (id) =>
    scripted((meta) => {
      if (meta.mode === 'negotiate') return meta.round === 1 ? PLAN('claude') : '[STATUS: AGREED]';
      if (meta.mode === 'execute' || meta.mode === 'fix') return '[CHAT]\n작업함\n[STATUS: DONE]';
      if (meta.mode === 'review') return `[REVIEW]\n- [@claude] \`out.txt\`: 의견\n[STATUS: ${reviewStatus(id, meta.loop)}]`;
      return '[REPORT]\n끝';
    });
  return { claude: make('claude'), gpt: make('gpt'), gemini: make('gemini') };
}

test('Phase 3: 수정 루프 3회 후에도 만장일치가 아니면 2/3 다수결로 완료 처리', async () => {
  const config = makeConfig();
  const backends = reviewTeam((id) => (id === 'gpt' ? 'CHANGES_REQUESTED' : 'APPROVED'));
  const instance = await createApp(config, { backends, watch: false });
  try {
    const state = await runGoal(instance);
    assert.equal(state.status, 'completed');
    assert.equal(state.consensus.kind, 'majority');
    assert.equal(state.consensus.loops, 3);
    const msgs = instance.blackboard.messages;
    assert.equal(msgs.filter((m) => m.mode === 'review').length, 12); // 4회차 × 3명
    // 수정은 @멘션된 claude 만, 3회
    const fixes = msgs.filter((m) => m.mode === 'fix');
    assert.equal(fixes.length, 3);
    assert.ok(fixes.every((m) => m.agent === 'claude'));
    assert.match(instance.blackboard.readReport(), /다수결 승인 \(2\/3\)/);
  } finally {
    await instance.close();
  }
});

test('Phase 3: 찬성이 2/3 에 못 미치면 미합의(unresolved)로 종료하되 보고서는 남긴다', async () => {
  const config = makeConfig({ maxRevisionLoops: 1 });
  const backends = reviewTeam((id) => (id === 'claude' ? 'APPROVED' : 'CHANGES_REQUESTED'));
  const instance = await createApp(config, { backends, watch: false });
  try {
    const state = await runGoal(instance);
    assert.equal(state.status, 'unresolved');
    assert.equal(state.consensus.kind, 'unresolved');
    assert.equal(instance.blackboard.messages.filter((m) => m.mode === 'review').length, 6);
    assert.match(instance.blackboard.readReport(), /미합의 종료/);
  } finally {
    await instance.close();
  }
});

test('샌드박스: 워크스페이스 밖/.agency 로의 FILE_EDIT 와 비작업 단계의 파일 쓰기는 거부된다', async () => {
  const config = makeConfig();
  const outside = path.join(path.dirname(config.workspace), `escape-${path.basename(config.workspace)}.txt`);
  const evil = scripted((meta) => {
    if (meta.mode === 'negotiate') {
      return meta.round === 1
        ? `[FILE_EDIT path="early.txt"]\n토론 중 쓰기\n[/FILE_EDIT]\n${PLAN('claude')}`
        : '[STATUS: AGREED]';
    }
    if (meta.mode === 'execute') {
      return `[FILE_EDIT path="../${path.basename(outside)}"]\n탈출\n[/FILE_EDIT]\n[FILE_EDIT path=".agency/plan.json"]\n{}\n[/FILE_EDIT]\n[FILE_EDIT path="${outside.replace(/\\/g, '/')}"]\n탈출\n[/FILE_EDIT]\n[FILE_EDIT path="ok/inner.txt"]\n정상\n[/FILE_EDIT]\n[STATUS: DONE]`;
    }
    if (meta.mode === 'review') return '[STATUS: APPROVED]';
    return '[REPORT]\n끝';
  });
  const instance = await createApp(config, { backends: { claude: evil, gpt: evil, gemini: evil }, watch: false });
  try {
    await runGoal(instance);
    assert.ok(!fs.existsSync(outside));
    assert.ok(!fs.existsSync(path.join(config.workspace, 'early.txt')));
    assert.equal(fs.readFileSync(path.join(config.workspace, 'ok', 'inner.txt'), 'utf8'), '정상\n');
    assert.ok(instance.blackboard.readPlan().tasks.length === 1, 'plan.json 은 덮어써지지 않아야 한다');
    const exec = instance.blackboard.messages.find((m) => m.mode === 'execute');
    assert.deepEqual(exec.blocks.filter((b) => b.type === 'file_edit').map((b) => b.applied), [false, false, false, true]);
  } finally {
    await instance.close();
    fs.rmSync(outside, { force: true });
  }
});

test('병렬 실행: 파일이 겹치는 Task 는 동시에 돌지 않고, 겹치지 않으면 병렬로 돈다', async () => {
  const config = makeConfig({ maxParallelTasks: 3 });
  const plan = {
    tasks: [
      { id: 'T1', title: 'a', owner: 'gemini', files: ['shared.txt'] },
      { id: 'T2', title: 'b', owner: 'claude', files: ['shared.txt'] },
      { id: 'T3', title: 'c', owner: 'gpt', files: ['solo.txt'] },
    ],
  };
  const runningNow = new Set();
  let maxConcurrent = 0;
  let sharedOverlap = false;
  const make = () =>
    scripted(async (meta) => {
      if (meta.mode === 'negotiate') return meta.round === 1 ? `[PLAN]\n${JSON.stringify(plan)}` : '[STATUS: AGREED]';
      if (meta.mode === 'execute') {
        const file = meta.task.files[0];
        if (file === 'shared.txt' && [...runningNow].includes('shared.txt')) sharedOverlap = true;
        runningNow.add(file);
        maxConcurrent = Math.max(maxConcurrent, runningNow.size);
        await new Promise((r) => setTimeout(r, 80));
        runningNow.delete(file);
        return `[FILE_EDIT path="${file}"]\n${meta.task.id}\n[/FILE_EDIT]\n[STATUS: DONE]`;
      }
      if (meta.mode === 'review') return '[STATUS: APPROVED]';
      return '[REPORT]\n끝';
    });
  const instance = await createApp(config, { backends: { claude: make(), gpt: make(), gemini: make() }, watch: false });
  try {
    const state = await runGoal(instance);
    assert.equal(state.status, 'completed');
    assert.equal(sharedOverlap, false);
    assert.equal(maxConcurrent, 2);
    assert.equal(fs.readFileSync(path.join(config.workspace, 'shared.txt'), 'utf8'), 'T2\n');
  } finally {
    await instance.close();
  }
});

test('사용자 개입·일시정지·중단, CLI 실패 처리', async () => {
  const config = makeConfig();
  let release;
  const blocker = new Promise((r) => (release = r));
  const prompts = [];
  const make = (id) =>
    scripted(async (meta, req) => {
      prompts.push({ id, mode: meta.mode, prompt: req.prompt });
      if (meta.mode === 'negotiate') {
        if (id === 'gemini' && meta.round === 1) await blocker; // 첫 턴에서 붙잡아 둔다
        if (id === 'claude' && meta.round === 1) return { ok: false, text: '', error: 'not logged in' };
        return meta.round === 1 ? PLAN('gpt') : '[STATUS: AGREED]';
      }
      if (meta.mode === 'execute') {
        // 중단될 때까지 끝나지 않는 작업
        await new Promise((r) => req.signal.addEventListener('abort', r, { once: true }));
        return '[STATUS: DONE]';
      }
      return '[STATUS: APPROVED]';
    });
  const instance = await createApp(config, { backends: { claude: make('claude'), gpt: make('gpt'), gemini: make('gemini') }, watch: false });
  const o = instance.orchestrator;
  try {
    assert.throws(() => instance.handleInput('/goal'), /목표가 비어/);
    assert.throws(() => instance.handleInput('/nope'), /알 수 없는 명령/);
    assert.throws(() => instance.handleInput('/stop'), /진행 중인 실행이 없습니다/);

    instance.handleInput('/goal 개입 테스트');
    assert.throws(() => instance.handleInput('/goal 또 하나'), /이미 진행 중/);
    instance.handleInput('다크 모드도 꼭 넣어 주세요');
    instance.handleInput('/pause');
    assert.equal(o.state.status, 'paused');
    release();
    await new Promise((r) => setTimeout(r, 100));
    // 일시정지: gemini 의 턴이 끝난 뒤 다음 턴(claude)은 시작되지 않는다
    assert.deepEqual(prompts.map((p) => p.id), ['gemini']);
    instance.handleInput('/resume');
    // execute 단계에 들어갈 때까지 대기
    for (let i = 0; i < 200 && o.state.phase !== 2; i++) await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 200 && !o.state.active.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(o.state.phase, 2);
    // 개입 메시지는 이후 모든 프롬프트에 최우선 지시로 들어간다
    const later = prompts.find((p) => p.id === 'gpt' && p.mode === 'negotiate');
    assert.match(later.prompt, /발주자 개입 메시지 \(최우선 반영\)\n- 다크 모드도 꼭 넣어 주세요/);
    // claude 의 실패는 시스템 메시지로 남고 진행은 계속된다
    assert.ok(instance.blackboard.messages.some((m) => m.kind === 'system' && /Claude 호출 실패[\s\S]*not logged in/.test(m.text)));
    assert.equal(fs.readdirSync(instance.blackboard.locksDir).length, 1); // 작업 중 락 보유

    instance.handleInput('/stop');
    await o.runPromise;
    assert.equal(o.state.status, 'stopped');
    assert.deepEqual(o.state.active, []);
    assert.deepEqual(fs.readdirSync(instance.blackboard.locksDir), []);

    // 중단 후 새 목표를 다시 발주할 수 있고, 이전 실행은 보관된다
    const prevRun = o.state.runId;
    assert.throws(() => instance.handleInput('/pause'));
    assert.ok(fs.existsSync(path.join(config.workspace, '.agency', 'chat_history.md')));
    o.backends.gpt = createMockBackend('gpt', { delayMs: 0 });
    o.backends.claude = createMockBackend('claude', { delayMs: 0 });
    o.backends.gemini = createMockBackend('gemini', { delayMs: 0 });
    await new Promise((r) => setTimeout(r, 1100)); // runId 는 초 단위
    await runGoal(instance, '두 번째 목표');
    assert.equal(o.state.status, 'completed');
    assert.ok(fs.existsSync(path.join(config.workspace, '.agency', 'runs', prevRun, 'chat_history.md')));
    assert.ok(!instance.blackboard.messages.some((m) => m.text?.includes('개입 테스트')));
  } finally {
    await instance.close();
  }
});

test('HTTP/WebSocket: 스냅샷, 파일 API 샌드박스, 실시간 중계, 출처 검증', async () => {
  const config = makeConfig();
  const instance = await createApp(config, { backends: mockTeam(4), watch: true });
  const { port } = await instance.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(isAllowedOrigin('http://localhost:3000'), true);
    assert.equal(isAllowedOrigin('https://evil.example'), false);
    assert.equal(isAllowedOrigin('http://localhost.evil.example'), false);

    // 교차 출처 / 비 JSON 요청 차단
    const evil = await fetch(`${base}/api/message`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{"text":"/goal x"}' });
    assert.equal(evil.status, 403);
    const form = await fetch(`${base}/api/message`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"text":"/goal x"}' });
    assert.equal(form.status, 415);
    assert.equal(instance.orchestrator.state.status, 'idle');
    await assert.rejects(
      new Promise((resolve, reject) => {
        const bad = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: 'https://evil.example' });
        bad.on('open', resolve);
        bad.on('error', reject);
      }),
    );

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://localhost:${port}` });
    const received = [];
    ws.on('message', (d) => received.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once('open', r));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(received[0].type, 'init');
    assert.equal(received[0].meta.agents.length, 3);

    const post = await fetch(`${base}/api/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '/goal 웹소켓 테스트' }) });
    assert.equal(post.status, 200);
    await instance.orchestrator.runPromise;
    await new Promise((r) => setTimeout(r, 1200));

    const types = new Set(received.map((e) => e.type));
    for (const t of ['reset', 'state', 'message', 'turn_start', 'stream', 'turn_end', 'plan', 'report', 'locks', 'tree']) {
      assert.ok(types.has(t), `WS 이벤트 누락: ${t}`);
    }
    ws.close();

    const snap = await (await fetch(`${base}/api/snapshot`)).json();
    assert.equal(snap.state.status, 'completed');
    assert.ok(snap.tree.some((e) => e.path === 'index.html'));
    assert.ok(snap.tree.some((e) => e.path === '.agency/plan.json'));
    assert.ok(snap.report.includes('최종 완성 보고서'));

    const file = await (await fetch(`${base}/api/file?path=index.html`)).json();
    assert.match(file.content, /<!doctype html>/);
    assert.equal((await fetch(`${base}/api/file?path=.agency/plan.json`)).status, 200);
    assert.equal((await fetch(`${base}/api/file?path=../../etc/passwd`)).status, 400);
    assert.equal((await fetch(`${base}/api/file?path=${encodeURIComponent('C:\\Windows\\win.ini')}`)).status, 400);
    assert.equal((await fetch(`${base}/api/file?path=nope.txt`)).status, 404);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  } finally {
    await instance.close();
  }
});

test('서버 재시작: 진행 중이던 실행은 interrupted 로 복원되고 대화 기록은 유지된다', async () => {
  const config = makeConfig();
  const first = await createApp(config, { backends: mockTeam(), watch: false });
  await runGoal(first, '복원 테스트');
  const count = first.blackboard.messages.length;
  // 실행 도중 죽은 것처럼 상태 파일을 조작
  const stateFile = path.join(config.workspace, '.agency', 'state.json');
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  fs.writeFileSync(stateFile, JSON.stringify({ ...saved, status: 'running', phase: 2 }));
  fs.writeFileSync(path.join(config.workspace, '.agency', 'locks', 'stale.lock'), '{}');
  await first.close();

  const second = await createApp(config, { backends: mockTeam(), watch: false });
  try {
    assert.equal(second.orchestrator.state.status, 'interrupted');
    assert.equal(second.blackboard.messages.length, count);
    assert.equal(second.orchestrator.plan.tasks.length, 3);
    assert.deepEqual(fs.readdirSync(second.blackboard.locksDir), []);
  } finally {
    await second.close();
  }
});

test('파일 작성자 추정: 이벤트가 늦게 와도 수정 시각 기준으로 그때 쓰던 에이전트를 찾는다', async () => {
  const config = makeConfig();
  const instance = await createApp(config, { backends: mockTeam(), watch: false });
  try {
    const o = instance.orchestrator;
    o.writeIntervals.push({ agentId: 'claude', start: 1000, end: 2000 }, { agentId: 'gpt', start: 3000, end: 4000 });
    assert.equal(o.writerAt(1500), 'claude');
    assert.equal(o.writerAt(3500), 'gpt');
    assert.equal(o.writerAt(2500), null); // 아무도 쓰지 않던 시각 → 사용자의 수동 편집 등
    o.writeIntervals.push({ agentId: 'gemini', start: 3200, end: 3800 });
    assert.equal(o.writerAt(3500), null); // 병렬로 둘이 쓰던 시각 → 단정하지 않는다
  } finally {
    await instance.close();
  }
});

/** 다른 CLI 로 구분되도록 command 를 붙인 scripted 백엔드 */
const scriptedCli = (command, fn, opts) => Object.assign(scripted(fn, opts), { command });

test('사용 한도: 한도에 걸린 CLI 대신 다른 CLI 가 같은 턴을 즉시 이어받고, 재설정 전까지 계속 백업한다', async () => {
  const config = makeConfig({ retries: 1 });
  const plan = { tasks: [{ id: 'T1', title: '구현', owner: 'claude', files: ['app.txt'] }] };
  const LIMIT = "claude 가 오류로 종료되었습니다 (exit 1)\nYou've hit your limit · resets 11:40pm (Asia/Seoul)";
  const answer = (who) => (meta) => {
    if (meta.mode === 'negotiate') return meta.round === 1 ? `[PLAN]\n${JSON.stringify(plan)}` : '[STATUS: AGREED]';
    if (meta.mode === 'execute') return `[FILE_EDIT path="app.txt"]\nby ${who}\n[/FILE_EDIT]\n[STATUS: DONE]`;
    if (meta.mode === 'review') return '[STATUS: APPROVED]';
    return '[REPORT]\n끝';
  };
  const claudeCalls = [];
  const claude = scriptedCli('claude', (meta) => {
    claudeCalls.push(meta.mode);
    if (meta.mode === 'execute') return { ok: false, text: '', error: LIMIT }; // 작업 도중 한도 도달
    return answer('claude')(meta);
  });
  const gpt = scriptedCli('codex', answer('gpt'));
  const gemini = scriptedCli('agy', answer('gemini'));
  const instance = await createApp(config, { backends: { claude, gpt, gemini }, watch: false });
  try {
    const state = await runGoal(instance);
    assert.equal(state.status, 'completed');
    assert.equal(state.tasks[0].status, 'done'); // 실패로 끝나지 않고 백업이 완수
    // 한도 오류는 재시도하지 않는다: claude 의 execute 호출은 정확히 1번
    assert.equal(claudeCalls.filter((m) => m === 'execute').length, 1);
    // 이후 claude 좌석의 턴(리뷰·보고서)은 한도가 풀릴 때까지 claude 를 다시 부르지 않는다
    assert.ok(!claudeCalls.includes('review'));
    // 다른 좌석의 CLI 는 발언 순서(gemini → claude → gpt)대로 고른다 → gemini(agy)가 백업
    assert.equal(fs.readFileSync(path.join(config.workspace, 'app.txt'), 'utf8'), 'by gemini\n');

    const msgs = instance.blackboard.messages;
    const notice = msgs.find((m) => m.kind === 'system' && m.quota);
    assert.match(notice.text, /Claude CLI\(claude\) 사용 한도 도달 — (?:\d+\/\d+ )?23:40까지 제외[\s\S]*Gemini CLI\(agy\)[\s\S]*이어받습니다/);
    const done = msgs.find((m) => m.kind === 'agent' && m.mode === 'execute');
    assert.equal(done.agent, 'claude'); // 좌석(역할)은 그대로 claude
    assert.equal(done.backup, true);
    assert.equal(done.via, 'Gemini CLI(agy)');
    assert.ok(!msgs.some((m) => m.kind === 'system' && /Claude 호출 실패/.test(m.text))); // 일반 실패로 취급하지 않음
    assert.deepEqual(state.quota.map((q) => q.command), ['claude']);
    // 백업에게는 이어받은 상황을 알려 준다
    const backupPrompt = gemini.calls.find((c) => c.meta.agentId === 'claude' && c.meta.mode === 'execute').prompt;
    assert.match(backupPrompt, /사용 한도에 도달해, 당신\(Gemini CLI\(agy\)\)이 이 좌석을 \*\*임시로 이어받았습니다\*\*/);
  } finally {
    await instance.close();
  }
});

test('사용 한도: 모든 CLI 가 한도면 턴을 건너뛰고 가장 빠른 재설정 시각을 알린다', async () => {
  const config = makeConfig({ retries: 3 });
  const limited = (command) => scriptedCli(command, () => ({ ok: false, text: '', error: 'Error: 429 Too Many Requests' }));
  const backends = { claude: limited('claude'), gpt: limited('codex'), gemini: limited('agy') };
  const instance = await createApp(config, { backends, watch: false });
  try {
    const state = await runGoal(instance);
    assert.equal(state.status, 'failed'); // 리뷰 응답이 하나도 없어 실패
    // 각 CLI 는 한 번씩만 호출되고(재시도 없음) 이후로는 호출되지 않는다
    for (const b of Object.values(backends)) assert.equal(b.calls.length, 1);
    assert.ok(instance.blackboard.messages.some((m) => m.kind === 'system' && /CLI 가 모두 사용 한도에 도달했습니다 \(가장 빠른 재설정 (?:\d+\/\d+ )?\d\d:\d\d\)/.test(m.text)));
  } finally {
    await instance.close();
  }
});

test('다중 세션: 한 모델이 맡은 여러 Task 를 세션을 나눠 동시에 수행한다 (sessionsPerAgent 상한)', async () => {
  const plan = {
    tasks: [
      { id: 'T1', title: 'a', owner: 'claude', files: ['a.txt'] },
      { id: 'T2', title: 'b', owner: 'claude', files: ['b.txt'] },
      { id: 'T3', title: 'c', owner: 'claude', files: ['c.txt'] },
      { id: 'T4', title: 'd', owner: 'gpt', files: ['d.txt'] },
    ],
  };
  const runOnce = async (sessionsPerAgent) => {
    const config = makeConfig({ maxParallelTasks: 4, sessionsPerAgent });
    const active = new Map(); // agentId -> 동시 실행 수
    const peak = {};
    const sessionsSeen = new Set();
    const make = () =>
      scripted(async (meta) => {
        if (meta.mode === 'negotiate') return meta.round === 1 ? `[PLAN]\n${JSON.stringify(plan)}` : '[STATUS: AGREED]';
        if (meta.mode === 'execute') {
          const id = meta.agentId;
          active.set(id, (active.get(id) || 0) + 1);
          peak[id] = Math.max(peak[id] || 0, active.get(id));
          if (id === 'claude') sessionsSeen.add(meta.session);
          await new Promise((r) => setTimeout(r, 80));
          active.set(id, active.get(id) - 1);
          return `[FILE_EDIT path="${meta.task.files[0]}"]\n${meta.task.id}\n[/FILE_EDIT]\n[STATUS: DONE]`;
        }
        if (meta.mode === 'review') return '[STATUS: APPROVED]';
        return '[REPORT]\n끝';
      });
    const instance = await createApp(config, { backends: { claude: make(), gpt: make(), gemini: make() }, watch: false });
    try {
      const state = await runGoal(instance);
      assert.equal(state.status, 'completed');
      assert.deepEqual(state.tasks.map((t) => t.status), ['done', 'done', 'done', 'done']);
      for (const f of ['a', 'b', 'c', 'd']) assert.ok(fs.existsSync(path.join(config.workspace, `${f}.txt`)));
      const execMsgs = instance.blackboard.messages.filter((m) => m.kind === 'agent' && m.mode === 'execute' && m.agent === 'claude');
      return { peak, sessionsSeen, execMsgs };
    } finally {
      await instance.close();
    }
  };

  const two = await runOnce(2);
  assert.equal(two.peak.claude, 2); // Claude 가 세션 2개로 동시에 작업 (3개째는 대기)
  assert.equal(two.peak.gpt, 1);
  assert.deepEqual([...two.sessionsSeen].sort(), [1, 2]);
  assert.ok(two.execMsgs.some((m) => m.session === 2)); // 채팅에 세션 번호가 남는다

  const one = await runOnce(1);
  assert.equal(one.peak.claude, 1); // 세션 1개면 한 모델의 Task 는 순차 실행
  assert.ok(one.execMsgs.every((m) => m.session === undefined));
});

test('작업 폴더: 발주·납품 메시지와 보고서에 경로·산출물을 남기고, 폴더 열기 API 는 워크스페이스 안만 연다', async () => {
  const config = makeConfig();
  const opened = [];
  const instance = await createApp(config, {
    backends: mockTeam(0),
    watch: false,
    openFolder: async (dir) => opened.push(dir),
  });
  await instance.listen();
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  const post = (body) =>
    fetch(`${base}/api/open-folder`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    fs.writeFileSync(path.join(config.workspace, '.DS_Store'), 'x'); // Finder 로 폴더를 열면 생기는 파일은 산출물이 아니다
    await runGoal(instance, '폴더 확인');
    const msgs = instance.blackboard.messages;
    const start = msgs.find((m) => m.kind === 'system' && /발주 접수/.test(m.text));
    assert.equal(start.workspace, config.workspace);
    assert.ok(start.text.includes(`📁 작업 폴더: \`${config.workspace}\``));
    const final = msgs.find((m) => m.final);
    assert.equal(final.workspace, config.workspace);
    assert.match(final.text, /결과물 위치[\s\S]*- `index\.html`/);
    const report = fs.readFileSync(path.join(config.workspace, '.agency', 'report.md'), 'utf8');
    assert.match(report, /\*\*작업 폴더:\*\*[\s\S]*## 산출물[\s\S]*- `DESIGN\.md`/);
    assert.ok(!report.includes('.DS_Store'));
    assert.ok(!final.text.includes('.DS_Store'));

    const snap = await (await fetch(`${base}/api/snapshot`)).json();
    assert.equal(snap.meta.workspace, config.workspace);
    assert.ok(snap.meta.fileManager);

    assert.equal((await post({})).status, 200);
    assert.equal((await post({ path: 'index.html' })).status, 200); // 파일이면 그 파일이 있는 폴더
    assert.equal((await post({ path: '../../etc' })).status, 400);
    assert.equal((await post({ path: 'nope/dir' })).status, 404);
    assert.deepEqual(opened, [config.workspace, config.workspace]);
    const cross = await fetch(`${base}/api/open-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(cross.status, 403);
    assert.equal(opened.length, 2);
  } finally {
    await instance.close();
  }
});
