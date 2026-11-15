// 파일 락 매니저 — .agency/locks/ 에 락 파일을 남겨 한 번에 한 에이전트만 같은 파일을 수정하게 한다.
//
// 키는 워크스페이스 상대 경로이며, '*' 는 워크스페이스 전체 쓰기 락이다.
// '*' 는 다른 모든 락과 충돌한다. 같은 소유자의 재획득은 허용(재진입).
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

export const WORKSPACE_LOCK = '*';

function lockFileName(key) {
  if (key === WORKSPACE_LOCK) return '__workspace__.lock';
  return `${encodeURIComponent(key.toLowerCase())}.lock`;
}

export class LockManager extends EventEmitter {
  constructor(locksDir) {
    super();
    this.dir = locksDir;
    this.held = new Map(); // key -> { owner, key, since, count }
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** 서버 시작 시: 이전 실행이 남긴 락 파일 정리 */
  clearStale() {
    for (const f of fs.readdirSync(this.dir)) {
      if (f.endsWith('.lock')) fs.rmSync(path.join(this.dir, f), { force: true });
    }
    this.held.clear();
    this.emit('change', this.list());
  }

  list() {
    return [...this.held.values()].map(({ owner, key, since }) => ({ owner, key, since }));
  }

  #conflicts(owner, key) {
    for (const lock of this.held.values()) {
      if (lock.owner === owner) continue;
      if (lock.key === key || lock.key === WORKSPACE_LOCK || key === WORKSPACE_LOCK) return lock;
    }
    return null;
  }

  /** 모든 키를 한꺼번에 얻거나, 하나도 얻지 않는다. */
  tryAcquire(owner, keys) {
    const list = [...new Set(keys.map((k) => (k === WORKSPACE_LOCK ? k : k.replace(/\\/g, '/'))))];
    for (const key of list) if (this.#conflicts(owner, key)) return false;
    const created = [];
    try {
      for (const key of list) {
        const existing = this.held.get(key);
        if (existing) {
          existing.count += 1;
          continue;
        }
        const file = path.join(this.dir, lockFileName(key));
        const info = { owner, key, since: new Date().toISOString(), pid: process.pid };
        // 'wx' : 이미 있으면 실패 → 프로세스 간에도 원자적
        fs.writeFileSync(file, JSON.stringify(info, null, 2), { flag: 'wx' });
        created.push(key);
        this.held.set(key, { ...info, count: 1 });
      }
    } catch (e) {
      for (const key of created) {
        this.held.delete(key);
        fs.rmSync(path.join(this.dir, lockFileName(key)), { force: true });
      }
      if (e.code === 'EEXIST') return false;
      throw e;
    }
    this.emit('change', this.list());
    return true;
  }

  async acquire(owner, keys, { timeoutMs = 60000, pollMs = 100, signal } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) throw new Error('락 대기 중 중단되었습니다');
      if (this.tryAcquire(owner, keys)) return true;
      if (Date.now() >= deadline) {
        const holder = keys.map((k) => this.#conflicts(owner, k)).find(Boolean);
        throw new Error(
          `파일 락 획득 시간 초과: ${keys.join(', ')}${holder ? ` (보유자: ${holder.owner})` : ''}`,
        );
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  release(owner, keys) {
    let changed = false;
    for (const raw of keys) {
      const key = raw === WORKSPACE_LOCK ? raw : raw.replace(/\\/g, '/');
      const lock = this.held.get(key);
      if (!lock || lock.owner !== owner) continue;
      lock.count -= 1;
      if (lock.count <= 0) {
        this.held.delete(key);
        fs.rmSync(path.join(this.dir, lockFileName(key)), { force: true });
        changed = true;
      }
    }
    if (changed) this.emit('change', this.list());
  }

  releaseAll(owner) {
    const keys = [...this.held.values()].filter((l) => !owner || l.owner === owner).map((l) => l.key);
    for (const key of keys) {
      this.held.delete(key);
      fs.rmSync(path.join(this.dir, lockFileName(key)), { force: true });
    }
    if (keys.length) this.emit('change', this.list());
  }

  holds(owner, key) {
    const k = key.replace(/\\/g, '/');
    return this.held.get(k)?.owner === owner || this.held.get(WORKSPACE_LOCK)?.owner === owner;
  }
}
