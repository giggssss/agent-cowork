import test from 'node:test';
import assert from 'node:assert/strict';
import { isQuotaError, parseResetAt, QuotaTracker } from '../server/quota.js';
import { addDirArgs, resolveBackends, describeBackends } from '../server/cli.js';
import { DEFAULT_CONFIG } from '../server/config.js';

test('isQuotaError: 각 CLI 의 한도 도달 문구를 인식하고 일반 오류는 무시한다', () => {
  for (const s of [
    "claude 가 오류로 종료되었습니다 (exit 1)\nYou've hit your limit · resets 11:40pm (Asia/Seoul)",
    "You've hit your usage limit. Upgrade to Pro or try again in 3 hours.",
    'Error: 429 Too Many Requests',
    '[API Error: RESOURCE_EXHAUSTED] Quota exceeded for quota metric',
    'insufficient_quota: You exceeded your current quota',
    'Rate limit reached for requests',
    'Your credit balance is too low to access the API',
    '일일 사용량 한도에 도달했습니다',
  ]) {
    assert.equal(isQuotaError(s), true, s);
  }
  for (const s of ['not logged in', 'codex 가 오류로 종료되었습니다 (exit 2)\nerror: unexpected argument', '제한 시간(900초)을 초과했습니다', '']) {
    assert.equal(isQuotaError(s), false, s);
  }
});

test('parseResetAt: 시각·상대 시간·ISO·Retry-After 를 읽고, 모르면 null', () => {
  const now = new Date(2026, 10, 15, 23, 16, 0); // 로컬 23:16
  const at = (h, m, dayOffset = 0) => new Date(2026, 10, 15 + dayOffset, h, m, 0).getTime();
  assert.equal(parseResetAt("You've hit your limit · resets 11:40pm (Asia/Seoul)", now), at(23, 40));
  assert.equal(parseResetAt('limit resets at 3am', now), at(3, 0, 1)); // 이미 지난 시각이면 다음 날
  assert.equal(parseResetAt('resets 9:05', now), at(9, 5, 1));
  assert.equal(parseResetAt('try again in 25 minutes', now), now.getTime() + 25 * 60000);
  assert.equal(parseResetAt('Please retry after 30s', now), now.getTime() + 30000);
  assert.equal(parseResetAt('Retry-After: 120', now), now.getTime() + 120000);
  assert.equal(parseResetAt('3시간 후에 다시 시도하세요', now), now.getTime() + 3 * 3600000);
  assert.equal(parseResetAt('quota resets at 2026-11-16T09:00:00Z', now), Date.parse('2026-11-16T09:00:00Z'));
  assert.equal(parseResetAt('429 Too Many Requests', now), null);
  assert.equal(parseResetAt('resets soon', now), null);
});

test('QuotaTracker: 재설정 시각까지 제외하고, 지나면 자동 해제한다', () => {
  let clock = new Date(2026, 10, 15, 23, 16, 0).getTime();
  const q = new QuotaTracker({ cooldownMs: 10 * 60000, now: () => clock });
  const claude = { command: 'claude', path: '/bin/claude' };
  const substituteCopy = { ...claude, substituteFor: 'gpt' }; // 같은 CLI 가 다른 좌석을 대행 중이면 함께 제외
  const gpt = { command: 'codex', path: '/bin/codex' };

  const e = q.mark(claude, "You've hit your limit · resets 11:40pm");
  assert.equal(e.exact, true);
  assert.equal(q.isExhausted(claude), true);
  assert.equal(q.isExhausted(substituteCopy), true);
  assert.equal(q.isExhausted(gpt), false);

  const g = q.mark(gpt, '429 Too Many Requests'); // 시각을 모르면 기본 대기 시간
  assert.equal(g.exact, false);
  assert.equal(g.until, clock + 10 * 60000);
  assert.equal(q.earliestReset(), g.until);

  clock = g.until + 1;
  assert.equal(q.isExhausted(gpt), false);
  assert.equal(q.list().length, 1);
  clock = new Date(2026, 10, 15, 23, 41, 0).getTime();
  assert.equal(q.isExhausted(claude), false);
  assert.deepEqual(q.list(), []);
});

test('addDirArgs: NFD 경로(Google Drive 등)는 NFC·NFD 두 형태를 모두 허용한다', () => {
  const nfd = '/Users/me/내 드라이브/ws'.normalize('NFD');
  const args = addDirArgs('--add-dir', nfd);
  assert.deepEqual(args, ['--add-dir', nfd, '--add-dir', nfd.normalize('NFC')]);
  assert.deepEqual(addDirArgs('--add-dir', '/tmp/ws'), ['--add-dir', '/tmp/ws']); // ASCII 경로는 하나만
  assert.deepEqual(addDirArgs(null, '/tmp/ws'), []);
});

test('resolveBackends: 같은 좌석에 설치된 나머지 후보 CLI 는 한도 백업용 alternates 로 보관한다', () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.agents.gemini.candidates = [{ command: 'definitely-not-installed-cli-abc' }, { command: 'node' }, { command: 'npm' }];
  const backends = resolveBackends(config);
  assert.equal(backends.gemini.command, 'node');
  assert.deepEqual(backends.gemini.alternates.map((b) => b.command), ['npm']);
  const info = describeBackends(config, backends).find((a) => a.id === 'gemini');
  assert.deepEqual(info.alternates, ['npm']);
});
