// agy 다중 모델(Claude·GPT 모델을 agy 로 실행), 사용량 조회, 실패 시 즉시 중단, 감시 제외 규칙
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../server/config.js';
import { createApp } from '../server/app.js';
import { resolveBackends } from '../server/cli.js';
import { parseAgyModels, pickAgyModel, parseAgyUsage, summarizeAgyUsage } from '../server/agy.js';
import { parseGitignore, createIgnore } from '../server/ignore.js';
import { WorkspaceWatcher, listTree } from '../server/watcher.js';

const tmp = (p = 'ta-agy-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

const MODELS_OUT = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n');

const USAGE_OUT = [
  'Gemini Models\tWeekly Limit Remaining\t35%\t2099-12-08T18:00:14Z',
  'Gemini Models\tFive Hour Limit Remaining\t0%\t2099-12-04T13:58:17Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
].join('\n');

test('agy 출력 해석: 모델 목록, 좌석별 모델 선택, 묶음별 남은 한도', () => {
  const models = parseAgyModels(MODELS_OUT);
  assert.deepEqual(models.map((m) => m.id), ['gemini-4-neon-high', 'claude-opus-5-5-low', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high']);
  assert.equal(pickAgyModel(models, 'claude'), 'claude-opus-5-5-high'); // Opus > Sonnet, high > low
  assert.equal(pickAgyModel(models, 'gpt'), null); // GPT 모델이 목록에 없으면 쓰지 않는다
  assert.equal(pickAgyModel(models, 'claude', 'claude-sonnet-5-5-high'), 'claude-sonnet-5-5-high');
  assert.equal(pickAgyModel(models, 'claude', 'claude-nope'), null);
  assert.equal(pickAgyModel([], 'claude', 'claude-x'), 'claude-x'); // 목록을 모르면 지정값을 믿는다
  assert.equal(pickAgyModel(models, 'claude', false), null);

  const usage = summarizeAgyUsage(parseAgyUsage(USAGE_OUT), Date.parse('2026-12-04T00:00:00Z'));
  assert.equal(usage.gemini.exhausted, true);
  assert.equal(usage.gemini.until, Date.parse('2099-12-04T13:58:17Z'));
  assert.equal(usage.partner.exhausted, false);
  assert.equal(usage.partner.remaining, 100);
});

function fakeBin(dir, name) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return p;
}

test('resolveBackends: 각 좌석에 같은 회사 모델을 agy 로 돌리는 후보를 붙이고, 한도는 모델 묶음별로 나눈다', () => {
  const bin = tmp('ta-bin-');
  fakeBin(bin, 'claude');
  fakeBin(bin, 'agy');
  const env = { PATH: bin };
  const config = structuredClone(DEFAULT_CONFIG);
  const b = resolveBackends(config, { env, agyModels: parseAgyModels(MODELS_OUT) });

  assert.equal(b.claude.command, 'claude');
  assert.equal(b.claude.alternates.length, 1);
  const agyClaude = b.claude.alternates[0];
  assert.equal(agyClaude.model, 'claude-opus-5-5-high');
  assert.match(agyClaude.quotaKey, /#partner$/);
  assert.match(agyClaude.display, /agy · claude-opus-5-5-high/);

  assert.equal(b.gemini.command, 'agy');
  assert.equal(b.gemini.model, null);
  assert.match(b.gemini.quotaKey, /#gemini$/);
  assert.equal(b.gemini.alternates.length, 0);

  // codex 가 없고 agy 에 GPT 모델도 없으면 GPT 좌석은 다른 CLI 가 대행한다
  assert.ok(b.gpt.substitutedBy);

  // claude CLI 가 없으면 agy 의 Claude 모델이 Claude 좌석의 주 CLI 가 된다
  fs.rmSync(path.join(bin, 'claude'));
  const b2 = resolveBackends(config, { env, agyModels: parseAgyModels(MODELS_OUT) });
  assert.equal(b2.claude.model, 'claude-opus-5-5-high');
  assert.equal(b2.claude.substitutedBy, undefined);

  // agyModels 를 끄면 붙이지 않는다
  const off = resolveBackends({ ...config, agyModels: { claude: false, gpt: false } }, { env, agyModels: parseAgyModels(MODELS_OUT) });
  assert.equal(off.claude.substitutedBy, 'gemini');
});

const PLAN = `[PLAN]\n\`\`\`json\n${JSON.stringify({ summary: 's', tasks: [{ id: 'T1', title: '구현', owner: 'claude', files: ['out.txt'] }] })}\n\`\`\``;
const defaultReply = (meta) =>
  meta.mode === 'negotiate' ? (meta.round === 1 && meta.isFirstSpeaker ? PLAN : '[STATUS: AGREED]') : meta.mode === 'execute' || meta.mode === 'fix' ? '[STATUS: DONE]' : '[STATUS: APPROVED]';

/** run 이 호출될 때 응답을 돌려주는 가짜 CLI 백엔드 */
function fake(id, { quotaKey, quotaGroup, probe, reply, model = null, command = id } = {}) {
  const calls = [];
  return {
    kind: 'cli',
    id: `${command}|${model || ''}`,
    command,
    model,
    display: model ? `${command} · ${model}` : command,
    path: `/bin/${command}`,
    quotaKey,
    quotaGroup,
    quotaLabel: quotaGroup ? `${command} (${quotaGroup})` : undefined,
    probeQuota: probe,
    agentic: false,
    calls,
    async run(req) {
      calls.push(req.meta);
      return reply ? reply(req.meta) : { ok: true, text: defaultReply(req.meta) };
    },
  };
}

function makeConfig() {
  const config = structuredClone(DEFAULT_CONFIG);
  config.workspace = tmp('ta-ws-');
  config.port = 0;
  config.limits = { ...config.limits, retries: 0, negotiationRounds: 1, maxRevisionLoops: 1 };
  return config;
}

test('시작 전 agy usage 로 Gemini 묶음이 바닥난 걸 알면, Gemini 좌석은 첫 턴부터 다른 CLI 가 맡는다', async () => {
  const until = Date.now() + 3600000;
  const probe = async () => ({ gemini: { exhausted: true, until, remaining: 0 }, partner: { exhausted: false, remaining: 100 } });
  const agyGemini = fake('gemini', { command: 'agy', quotaKey: '/bin/agy#gemini', quotaGroup: 'gemini', probe, reply: () => ({ ok: false, text: '', error: 'should not run' }) });
  const agyClaude = fake('claude', { command: 'agy', model: 'claude-opus', quotaKey: '/bin/agy#partner', quotaGroup: 'partner', probe });
  const claude = fake('claude');
  claude.alternates = [agyClaude];
  const gpt = fake('gpt', { command: 'codex' });
  const config = makeConfig();
  const instance = await createApp(config, { backends: { claude, gpt, gemini: agyGemini }, watch: false });
  try {
    instance.orchestrator.startGoal('한도 테스트');
    await instance.orchestrator.runPromise;
    assert.equal(agyGemini.calls.length, 0, 'Gemini 묶음이 바닥난 agy 는 호출하지 않는다');
    const msgs = instance.orchestrator.blackboard.messages;
    const notice = msgs.find((m) => m.kind === 'system' && /사용 한도 확인/.test(m.text));
    assert.ok(notice, '시작할 때 대신 맡는 CLI 를 알린다');
    assert.match(notice.text, /Gemini: agy \(gemini\) 한도 소진/);
    assert.ok(msgs.some((m) => m.kind === 'agent' && m.agent === 'gemini' && m.backup), 'Gemini 좌석 턴은 백업 CLI 가 수행');
    assert.equal(instance.orchestrator.state.quota[0].label, 'agy (gemini)');

    // Claude 좌석의 claude CLI 가 바닥나면 같은 회사 모델(agy · Claude)이 먼저 이어받는다
    const o = instance.orchestrator;
    o.quota.markUntil(claude, Date.now() + 60000);
    assert.equal(o.pickBackend('claude').backend, agyClaude);
    // Gemini 좌석: agy(Gemini) 바닥 → claude 바닥 → agy · Claude (Claude·GPT 묶음은 따로라 쓸 수 있다)
    assert.equal(o.pickBackend('gemini').backend, agyClaude);
  } finally {
    await instance.close();
  }
});

test('아무 에이전트도 응답하지 못하면 Phase 2 로 넘어가지 않고 원인과 함께 바로 실패한다', async () => {
  const fail = () => ({ ok: false, text: '', error: 'claude: not logged in' });
  const config = makeConfig();
  const backends = { claude: fake('claude', { reply: fail }), gpt: fake('gpt', { reply: fail }), gemini: fake('gemini', { reply: fail }) };
  const instance = await createApp(config, { backends, watch: false });
  try {
    instance.orchestrator.startGoal('실패 테스트');
    await instance.orchestrator.runPromise;
    const st = instance.orchestrator.state;
    assert.equal(st.status, 'failed');
    assert.equal(st.phase, 1);
    assert.match(st.error, /한 명도 응답하지 않아/);
    assert.match(st.error, /not logged in/);
  } finally {
    await instance.close();
  }
});

test('파일 핸들 고갈(EBADF) 같은 시스템 오류는 다른 CLI 로 넘기지 않고 즉시 중단한다', async () => {
  const sys = () => ({ ok: false, text: '', systemError: true, error: 'claude 를 실행하지 못했습니다 (EBADF)' });
  const config = makeConfig();
  const backends = { claude: fake('claude', { reply: sys }), gpt: fake('gpt', { reply: sys }), gemini: fake('gemini', { reply: sys }) };
  const instance = await createApp(config, { backends, watch: false });
  try {
    instance.orchestrator.startGoal('시스템 오류');
    await instance.orchestrator.runPromise;
    const st = instance.orchestrator.state;
    assert.equal(st.status, 'failed');
    assert.match(st.error, /EBADF/);
    const called = Object.values(backends).reduce((n, b) => n + b.calls.length, 0);
    assert.equal(called, 1, '첫 호출에서 멈춘다');
  } finally {
    await instance.close();
  }
});

test('감시 제외: 빌드 산출물 폴더와 .gitignore 규칙', () => {
  const rules = parseGitignore('# c\n/target/\n*.log\n!keep.log\ndata/raw\nbuild-*\n');
  assert.equal(rules.length, 4);
  const ws = tmp('ta-ign-');
  fs.writeFileSync(path.join(ws, '.gitignore'), '/out/\n*.log\nsecret/\n');
  const ig = createIgnore(ws);
  assert.equal(ig('target', true), true); // 기본 제외 (Rust)
  assert.equal(ig('target/debug/x.o'), true);
  assert.equal(ig('src/target.rs'), false);
  assert.equal(ig('out', true), true);
  assert.equal(ig('src/out', true), false); // / 로 시작하는 규칙은 최상위만
  assert.equal(ig('a/b/app.log'), true);
  assert.equal(ig('a/secret/k.txt'), true);
  assert.equal(ig('README.md'), false);
});

test('WorkspaceWatcher: 제외 폴더 안의 변경은 무시하고, 나머지는 추가·수정·삭제를 알린다', async () => {
  const ws = tmp('ta-watch-');
  fs.writeFileSync(path.join(ws, '.gitignore'), 'gen/\n');
  fs.mkdirSync(path.join(ws, 'target/debug'), { recursive: true });
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(ws, `target/debug/f${i}.o`), 'x');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'one\n');
  const w = new WorkspaceWatcher(ws, { debounceMs: 50 });
  const events = [];
  w.on('change', (c) => events.push(`${c.change} ${c.path}`));
  await w.start();
  try {
    assert.ok(!listTree(ws).some((e) => e.path.startsWith('target')));
    assert.equal(w.files.has('a.txt'), true);
    assert.equal([...w.files].some((f) => f.startsWith('target/')), false);
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(path.join(ws, 'target/debug/new.o'), 'y');
    fs.mkdirSync(path.join(ws, 'gen'));
    fs.writeFileSync(path.join(ws, 'gen/out.js'), 'z');
    fs.writeFileSync(path.join(ws, 'a.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(ws, 'b.txt'), 'b\n');
    await new Promise((r) => setTimeout(r, 1000));
    fs.rmSync(path.join(ws, 'b.txt'));
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(events.includes('change a.txt'), events.join(', '));
    assert.ok(events.includes('add b.txt'), events.join(', '));
    assert.ok(events.includes('unlink b.txt'), events.join(', '));
    assert.ok(!events.some((e) => e.includes('target/') || e.includes('gen/')), events.join(', '));
  } finally {
    await w.stop();
  }
});

test('isOffloaded: 크기는 있는데 디스크 블록이 0 인 파일(클라우드 자리표시자)만 걸러낸다', async () => {
  const { isOffloaded, readLocalFile } = await import('../server/offload.js');
  const dir = tmp('ta-off-');
  const f = path.join(dir, 'a.txt');
  fs.writeFileSync(f, 'hello');
  assert.equal(isOffloaded(f), false);
  assert.equal(isOffloaded(path.join(dir, 'none')), false);
  assert.equal(isOffloaded(f, 'linux'), false);
  assert.equal(readLocalFile(f, 'utf8'), 'hello');
});
