import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LockManager, WORKSPACE_LOCK } from '../server/locks.js';
import { runCli, createClaudeStreamParser, which, resolveBackends } from '../server/cli.js';
import { DEFAULT_CONFIG } from '../server/config.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-test-'));

test('LockManager: 같은 파일은 한 번에 한 에이전트만, 락 파일이 디스크에 남는다', () => {
  const dir = tmp();
  const locks = new LockManager(dir);
  assert.equal(locks.tryAcquire('claude:T1', ['src/a.js']), true);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.equal(locks.tryAcquire('gpt:T2', ['src/a.js']), false);
  assert.equal(locks.tryAcquire('gpt:T2', ['src/b.js']), true);
  // 전체 락은 다른 모든 락과 충돌
  assert.equal(locks.tryAcquire('gemini:T3', [WORKSPACE_LOCK]), false);
  // all-or-nothing: 하나라도 충돌하면 아무것도 얻지 않는다
  assert.equal(locks.tryAcquire('gemini:T3', ['c.js', 'src/a.js']), false);
  assert.equal(locks.list().length, 2);
  locks.release('claude:T1', ['src/a.js']);
  locks.release('gpt:T2', ['src/b.js']);
  assert.equal(fs.readdirSync(dir).length, 0);
  assert.equal(locks.tryAcquire('gemini:T3', [WORKSPACE_LOCK]), true);
  assert.equal(locks.tryAcquire('claude:T1', ['x']), false);
  assert.equal(locks.holds('gemini:T3', 'anything'), true);
  // 재진입
  assert.equal(locks.tryAcquire('gemini:T3', ['x']), true);
  locks.release('gemini:T3', ['x']);
  assert.equal(locks.tryAcquire('claude:T1', ['x']), false);
  locks.releaseAll();
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('LockManager: 다른 프로세스가 남긴 락 파일도 존중하고, acquire 는 대기 후 획득/타임아웃한다', async () => {
  const dir = tmp();
  const a = new LockManager(dir);
  const b = new LockManager(dir); // 다른 프로세스 흉내
  assert.equal(a.tryAcquire('a', ['f.txt']), true);
  assert.equal(b.tryAcquire('b', ['f.txt']), false);
  await assert.rejects(b.acquire('b', ['f.txt'], { timeoutMs: 120, pollMs: 20 }), /시간 초과/);
  setTimeout(() => a.release('a', ['f.txt']), 60);
  assert.equal(await b.acquire('b', ['f.txt'], { timeoutMs: 2000, pollMs: 20 }), true);
  b.clearStale();
  assert.equal(fs.readdirSync(dir).length, 0);
});

function fakeCli(script) {
  const dir = tmp();
  const file = path.join(dir, 'fake.mjs');
  fs.writeFileSync(file, script);
  return { command: 'fake', resolved: process.execPath, args: [file], prompt: 'stdin', parser: 'text', agentic: true };
}

test('runCli: stdin 프롬프트 전달, ANSI 제거, 스트리밍', async () => {
  const spec = fakeCli(`
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (input += d));
    process.stdin.on('end', () => {
      process.stderr.write('\\u001b[33mthinking...\\u001b[0m\\n');
      process.stdout.write('\\u001b[1m[CHAT]\\u001b[0m\\n받은 프롬프트: ' + input + '\\n');
    });
  `);
  const chunks = [];
  const activity = [];
  const res = await runCli(spec, { prompt: '안녕 "따옴표" & 특수문자\n둘째 줄', cwd: os.tmpdir(), onChunk: (c) => chunks.push(c), onActivity: (a) => activity.push(a) });
  assert.equal(res.ok, true);
  assert.equal(res.text.trim(), '[CHAT]\n받은 프롬프트: 안녕 "따옴표" & 특수문자\n둘째 줄');
  assert.ok(chunks.join('').includes('받은 프롬프트'));
  assert.deepEqual(activity, ['thinking...']);
});

test('runCli: 비정상 종료, 빈 응답, 타임아웃, 중단을 실패로 보고한다', async () => {
  const fail = await runCli(fakeCli(`process.stderr.write('boom: not logged in'); process.exit(3);`), { prompt: 'x', cwd: os.tmpdir() });
  assert.equal(fail.ok, false);
  assert.match(fail.error, /exit 3/);
  assert.match(fail.error, /not logged in/);

  const empty = await runCli(fakeCli(`process.exit(0);`), { prompt: 'x', cwd: os.tmpdir() });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /빈 응답/);

  const hang = fakeCli(`setInterval(() => {}, 1000);`);
  const t0 = Date.now();
  const timeout = await runCli(hang, { prompt: 'x', cwd: os.tmpdir(), timeoutMs: 300 });
  assert.equal(timeout.ok, false);
  assert.match(timeout.error, /제한 시간/);
  assert.ok(Date.now() - t0 < 10000);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const aborted = await runCli(hang, { prompt: 'x', cwd: os.tmpdir(), signal: ac.signal });
  assert.equal(aborted.ok, false);
  assert.match(aborted.error, /중단/);

  const missing = await runCli({ ...hang, resolved: path.join(os.tmpdir(), 'no-such-binary-xyz') }, { prompt: 'x', cwd: os.tmpdir() });
  assert.equal(missing.ok, false);
});

test('createClaudeStreamParser: 텍스트 델타 스트리밍, 도구 사용 알림, 최종 결과 선택', () => {
  const chunks = [];
  const activity = [];
  const p = createClaudeStreamParser({ onChunk: (c) => chunks.push(c), onActivity: (a) => activity.push(a) });
  const ev = (o) => `${JSON.stringify(o)}\n`;
  const delta = (text) => ev({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  const data =
    ev({ type: 'system', subtype: 'init' }) +
    ev({ type: 'stream_event', event: { type: 'message_start' } }) +
    delta('파일을 ') + delta('만듭니다') +
    ev({ type: 'assistant', message: { content: [{ type: 'text', text: '파일을 만듭니다' }, { type: 'tool_use', name: 'Write', input: { file_path: 'a.js' } }] } }) +
    ev({ type: 'stream_event', event: { type: 'message_start' } }) +
    delta('[CHAT]\n완료') +
    ev({ type: 'stream_event', parent_tool_use_id: 'x', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '서브에이전트' } } }) +
    ev({ type: 'assistant', message: { content: [{ type: 'text', text: '[CHAT]\n완료' }] } }) +
    'not json warning\n' +
    ev({ type: 'result', result: '[CHAT]\n완료', is_error: false });
  // 줄 중간에서 잘려 들어와도 처리되어야 한다
  p.push(data.slice(0, 97));
  p.push(data.slice(97));
  const out = p.finish();
  assert.equal(chunks.join(''), '파일을 만듭니다\n\n[CHAT]\n완료');
  assert.deepEqual(activity, ['🔧 Write · a.js']);
  assert.deepEqual(out, { text: '[CHAT]\n완료', isError: false });

  // 프로토콜 태그가 마지막 메시지에 없으면 전체 텍스트를 쓴다
  const q = createClaudeStreamParser({});
  q.push(ev({ type: 'assistant', message: { content: [{ type: 'text', text: '[REVIEW]\n문제 없음\n[STATUS: APPROVED]' }] } }));
  q.push(ev({ type: 'assistant', message: { content: [{ type: 'text', text: '이상입니다.' }] } }));
  q.push(ev({ type: 'result', result: '이상입니다.', is_error: false }));
  assert.match(q.finish().text, /\[STATUS: APPROVED\]/);
});

test('which / resolveBackends: 미설치 좌석은 대행·mock·제외로 폴백한다', () => {
  assert.ok(which('node'));
  assert.equal(which('definitely-not-installed-cli-xyz'), null);

  const base = structuredClone(DEFAULT_CONFIG);
  base.agents.claude.candidates = [{ command: 'node', args: [], profiles: { safe: ['--safe-flag'], full: ['--full-flag'] }, argsTail: ['-'] }];
  base.agents.gpt.candidates = [{ command: 'definitely-not-installed-cli-xyz' }];
  base.agents.gemini.candidates = [{ command: 'definitely-not-installed-cli-abc' }];

  const sub = resolveBackends({ ...base, fallback: 'substitute' });
  assert.equal(sub.claude.kind, 'cli');
  assert.equal(sub.claude.substitutedBy, undefined);
  assert.equal(sub.gpt.kind, 'cli');
  assert.equal(sub.gpt.substitutedBy, 'claude');
  assert.match(sub.gemini.note, /대행/);

  assert.equal(resolveBackends({ ...base, fallback: 'mock' }).gpt.kind, 'mock');
  assert.equal(resolveBackends({ ...base, fallback: 'skip' }).gemini.kind, 'none');
  const forced = resolveBackends({ ...base, forceMock: true });
  assert.deepEqual(Object.values(forced).map((b) => b.kind), ['mock', 'mock', 'mock']);
});
