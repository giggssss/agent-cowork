// 메뉴 막대 앱(desktop/macos)이 기대는 서버 쪽 기능: /api/health, 부모 프로세스 감시
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../server/config.js';
import { createApp } from '../server/app.js';
import { createMockBackend } from '../server/mock.js';
import { watchParent, isAlive } from '../server/parent-watch.js';

test('/api/health: 앱 식별자·상태·작업 폴더를 가볍게 돌려준다', async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-ws-'));
  config.port = 0;
  const backends = Object.fromEntries(['claude', 'gpt', 'gemini'].map((id) => [id, createMockBackend(id)]));
  const instance = await createApp(config, { backends, watch: false });
  try {
    const { port } = await instance.listen();
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const h = await res.json();
    assert.equal(h.app, 'trinity-agency');
    assert.equal(h.ok, true);
    assert.equal(h.status, 'idle');
    assert.equal(h.pid, process.pid);
    assert.equal(h.active, 0);
    assert.equal(h.workspace, config.workspace);
  } finally {
    await instance.close();
  }
});

test('watchParent: 부모가 사라지면 한 번만 알리고, pid 가 없거나 잘못되면 아무것도 하지 않는다', async () => {
  let alive = true;
  let calls = 0;
  const stop = watchParent(12345, () => calls++, { intervalMs: 10, alive: () => alive });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls, 0);
  alive = false;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls, 1);
  stop();

  for (const pid of [undefined, '', 'abc', '1', '0', '-5']) {
    let called = false;
    watchParent(pid, () => (called = true), { intervalMs: 5, alive: () => false })();
    assert.equal(called, false, String(pid));
  }
  assert.equal(isAlive(process.pid), true);
});
