// 기획 대화(발주 전 채팅으로 목표 정리)와 이전 실행 기록 보기
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../server/config.js';
import { createApp } from '../server/app.js';

const PLAN = `[PLAN]\n\`\`\`json\n${JSON.stringify({ summary: 's', tasks: [{ id: 'T1', title: '구현', owner: 'claude', files: ['out.txt'] }] })}\n\`\`\``;

function team(briefReply) {
  const prompts = [];
  const make = (id) => ({
    kind: 'cli',
    command: `${id}-cli`,
    agentic: false,
    async run(req) {
      const { mode } = req.meta;
      prompts.push({ id, mode, prompt: req.prompt });
      if (mode === 'brief') return { ok: true, text: briefReply(req) };
      const text =
        mode === 'negotiate'
          ? req.meta.isFirstSpeaker ? PLAN : '[STATUS: AGREED]'
          : mode === 'execute' || mode === 'fix' ? '[STATUS: DONE]'
          : mode === 'report' ? '[REPORT]\n완료' : '[STATUS: APPROVED]';
      return { ok: true, text };
    },
  });
  return { prompts, backends: { claude: make('claude'), gpt: make('gpt'), gemini: make('gemini') } };
}

function makeConfig() {
  const config = structuredClone(DEFAULT_CONFIG);
  config.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-brief-'));
  config.port = 0;
  config.limits = { ...config.limits, retries: 0, negotiationRounds: 1, maxRevisionLoops: 1 };
  return config;
}

const settle = async (o) => {
  for (let i = 0; i < 100 && o.briefing; i++) await new Promise((r) => setTimeout(r, 10));
};

test('기획 대화: 발주 전 메시지에 기획 담당이 답하고, [GOAL] 초안을 /goal 로 그대로 발주한다', async () => {
  let n = 0;
  const { prompts, backends } = team(() =>
    ++n === 1 ? '[CHAT]\n누가 쓰나요? 웹인가요 앱인가요?' : '[CHAT]\n정리했습니다.\n\n[GOAL]\n반응형 카운터 웹앱 — +/- 버튼, 로컬 저장, 테스트 포함',
  );
  const config = makeConfig();
  const instance = await createApp(config, { backends, watch: false });
  const o = instance.orchestrator;
  try {
    assert.throws(() => instance.handleInput('/goal'), /먼저 채팅으로/); // 초안이 없으면 안내

    instance.handleInput('카운터 앱을 만들고 싶어');
    await settle(o);
    assert.equal(o.state.status, 'idle');
    assert.equal(prompts.at(-1).mode, 'brief');
    assert.equal(prompts.at(-1).id, 'claude'); // 기본 기획 담당
    assert.match(prompts.at(-1).prompt, /파일을 만들거나 수정하지 마세요/);
    assert.match(prompts.at(-1).prompt, /카운터 앱을 만들고 싶어/);
    assert.equal(o.state.goalDraft, null);

    instance.handleInput('웹으로, 나 혼자 써');
    await settle(o);
    assert.equal(o.state.goalDraft, '반응형 카운터 웹앱 — +/- 버튼, 로컬 저장, 테스트 포함');
    const agentMsgs = o.blackboard.messages.filter((m) => m.kind === 'agent');
    assert.equal(agentMsgs.length, 2);
    assert.ok(agentMsgs.every((m) => m.brief));
    assert.ok(agentMsgs[1].goalDraft);

    instance.handleInput('/goal');
    assert.equal(o.state.goal, '반응형 카운터 웹앱 — +/- 버튼, 로컬 저장, 테스트 포함');
    // 기획 대화는 새 실행의 기록 맨 앞으로 옮겨지고, 보관 폴더는 만들지 않는다 (보관할 이전 실행이 없음)
    const kinds = o.blackboard.messages.slice(0, 5).map((m) => (m.isGoal ? 'goal' : m.brief ? 'brief' : m.kind));
    assert.deepEqual(kinds, ['brief', 'brief', 'brief', 'brief', 'goal']);
    assert.ok(o.blackboard.messages.every((m) => m.runId === o.state.runId));
    assert.deepEqual(o.blackboard.listRuns(), []);
    await o.runPromise;
    assert.equal(o.state.status, 'completed');
    const history = fs.readFileSync(path.join(config.workspace, '.agency/chat_history.md'), 'utf8');
    assert.match(history, /카운터 앱을 만들고 싶어/);
  } finally {
    await instance.close();
  }
});

test('실행 기록: 새 목표를 발주해도 이전 대화는 runs/ 에 남고 API 로 다시 볼 수 있다', async () => {
  const { backends } = team(() => '[CHAT]\n다음엔 다크 모드를 넣죠.\n[GOAL]\n카운터에 다크 모드 추가');
  const config = makeConfig();
  const instance = await createApp(config, { backends, watch: false });
  const o = instance.orchestrator;
  try {
    o.startGoal('첫 번째 목표');
    await o.runPromise;
    const firstRun = o.state.runId;

    instance.handleInput('다음엔 뭘 하면 좋을까?');
    await settle(o);
    assert.equal(o.state.goalDraft, '카운터에 다크 모드 추가');
    await new Promise((r) => setTimeout(r, 1100)); // runId 는 초 단위
    instance.handleInput('/goal');
    await o.runPromise;

    const { port } = await instance.listen();
    const runs = await (await fetch(`http://127.0.0.1:${port}/api/runs`)).json();
    assert.equal(runs.runs.length, 1);
    assert.equal(runs.runs[0].id, firstRun);
    assert.equal(runs.runs[0].goal, '첫 번째 목표');
    assert.equal(runs.runs[0].status, 'completed');
    assert.ok(runs.runs[0].messages > 3);

    const run = await (await fetch(`http://127.0.0.1:${port}/api/runs/${firstRun}`)).json();
    assert.ok(run.messages.some((m) => m.isGoal && /첫 번째 목표/.test(m.text)));
    assert.ok(!run.messages.some((m) => m.brief), '다음 목표를 위한 기획 대화는 새 실행 쪽에 있다');
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/runs/..%2F..`)).status, 404);

    // 현재 실행은 기획 대화로 시작한다
    assert.equal(o.blackboard.messages[0].brief, true);
  } finally {
    await instance.close();
  }
});

test('기획 대화 중 /stop 은 응답을 멈추고, 실행 중의 일반 메시지는 기존처럼 팀 개입이 된다', async () => {
  let release;
  const { backends } = team(
    (req) =>
      new Promise((r) => {
        release = () => r('[CHAT]\n늦은 답');
        req.signal.addEventListener('abort', () => r(''), { once: true });
      }),
  );
  // brief 응답이 Promise 를 돌려주도록 run 을 감싼다
  for (const b of Object.values(backends)) {
    const run = b.run.bind(b);
    b.run = async (req) => {
      const res = await run(req);
      return { ...res, text: await res.text, ok: Boolean(await res.text) };
    };
  }
  const config = makeConfig();
  const instance = await createApp(config, { backends, watch: false });
  const o = instance.orchestrator;
  try {
    instance.handleInput('안녕');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(o.briefing);
    instance.handleInput('/stop');
    await settle(o);
    assert.equal(o.briefing, null);
    assert.ok(!o.blackboard.messages.some((m) => m.kind === 'agent'));
    release?.();
  } finally {
    await instance.close();
  }
});
