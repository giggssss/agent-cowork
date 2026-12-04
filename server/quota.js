// 사용량 한도(쿼터) 감지 — CLI 가 "한도 도달"로 실패하면 그 CLI 를 재설정 시각까지 제외하고
// 다른 CLI 가 즉시 이어받게 하기 위한 판별기와 상태 저장소.

// 실패한 호출의 오류 출력에만 적용한다 (정상 응답 본문에 "rate limit" 이 나와도 오탐하지 않도록).
const QUOTA_PATTERNS = [
  /hit (?:your|the) (?:usage |rate |session |weekly |daily )?limit/i, // Claude Code, Codex
  /usage limit/i,
  /rate[ _-]?limit(?:ed|s)?\b/i,
  /quota (?:exceeded|exhausted|reached|limit)/i,
  /exceeded (?:your|the) (?:current )?quota/i,
  /RESOURCE_EXHAUSTED/,
  /insufficient_quota/i,
  /too many requests/i,
  /\b(?:status|code|error|http)[\s:=]*429\b/i,
  /credit balance is too low/i,
  /out of (?:credits|usage)/i,
  /(?:daily|weekly|monthly|hourly|5-hour|session) (?:usage )?limit/i,
  /limit (?:reached|exceeded)/i,
  /(?:사용(?:량)?|요청) ?한도/,
];

/** 실패 출력이 사용량 한도 때문인지 판별한다. */
export function isQuotaError(text) {
  const s = String(text || '');
  return QUOTA_PATTERNS.some((re) => re.test(s));
}

const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };

function unitMs(unit) {
  const u = unit.toLowerCase();
  if (u.startsWith('초') || u.startsWith('s')) return UNIT_MS.s;
  if (u.startsWith('분') || u === 'm' || u.startsWith('min')) return UNIT_MS.m;
  if (u.startsWith('시') || u.startsWith('h')) return UNIT_MS.h;
  if (u.startsWith('일') || u.startsWith('d')) return UNIT_MS.d;
  return null;
}

/**
 * 오류 문구에서 한도 재설정 시각을 읽는다 (서버의 로컬 시간대 기준). 모르면 null.
 *   "resets 11:40pm (Asia/Seoul)" · "resets at 3am" · "try again in 25 minutes"
 *   "retry after 30s" · "Retry-After: 120" · "2026-11-16T09:00:00Z" · "3시간 후"
 */
export function parseResetAt(text, now = new Date()) {
  const s = String(text || '');
  const base = now.getTime();

  const iso = s.match(/\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/);
  if (iso) {
    const t = Date.parse(iso[1].replace(' ', 'T'));
    if (Number.isFinite(t) && t > base) return t;
  }

  const clock = s.match(/resets?\s+(?:at\s+|on\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] || 0);
    const ampm = clock[3]?.toLowerCase().replace(/\./g, '');
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    if (hour < 24 && minute < 60 && (clock[2] || ampm)) {
      const at = new Date(now);
      at.setHours(hour, minute, 0, 0);
      if (at.getTime() <= base) at.setDate(at.getDate() + 1);
      return at.getTime();
    }
  }

  // "Resets in 3h17m11s" · "try again in 1h 5m" (단위가 여러 개 붙은 형태)
  const compound = s.match(/(?:try again|retry|resets?|available again)\s+(?:in|after)\s+((?:\d+\s*[dhms]\s*){2,})/i);
  if (compound) {
    let ms = 0;
    for (const [, n, u] of compound[1].matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(n) * UNIT_MS[u.toLowerCase()];
    if (ms > 0) return base + ms;
  }

  const rel =
    s.match(/(?:try again|retry|resets?|available again)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i) ||
    s.match(/(\d+(?:\.\d+)?)\s*(초|분|시간|일)\s*(?:후|뒤)/);
  if (rel) {
    const ms = unitMs(rel[2]);
    if (ms) return base + Math.round(Number(rel[1]) * ms);
  }

  const retryAfter = s.match(/retry-after\s*:?\s*(\d+)/i);
  if (retryAfter) return base + Number(retryAfter[1]) * 1000;

  return null;
}

/** 한도에 걸린 CLI 와 재설정 시각을 기억한다. 키는 CLI 실행 파일 경로(없으면 명령 이름). */
export class QuotaTracker {
  constructor({ cooldownMs = 30 * 60000, now = () => Date.now() } = {}) {
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.map = new Map(); // key -> { key, command, until, message, since }
  }

  static keyOf(backend) {
    return backend?.quotaKey || backend?.path || backend?.command || null;
  }

  /** 사용량 조회(agy usage 등)로 미리 알아낸 소진 상태를 기록한다. 이미 더 늦은 시각이 있으면 유지. */
  markUntil(backend, until, message = '') {
    const key = QuotaTracker.keyOf(backend);
    const now = this.now();
    if (!key || !(until > now)) return null;
    const prev = this.map.get(key);
    if (prev && prev.until >= until) return prev;
    const entry = { key, command: backend.command, label: backend.quotaLabel || backend.command, since: now, until, exact: true, message };
    this.map.set(key, entry);
    return entry;
  }

  /** 사용량 조회에서 한도가 남아 있다고 나온 키는 제외를 푼다 */
  release(backend) {
    const key = QuotaTracker.keyOf(backend);
    if (key) this.map.delete(key);
  }

  /** 한도 도달 기록. 재설정 시각을 모르면 기본 대기 시간을 쓴다. */
  mark(backend, errorText) {
    const key = QuotaTracker.keyOf(backend);
    if (!key) return null;
    const now = this.now();
    const parsed = parseResetAt(errorText, new Date(now));
    const entry = {
      key,
      command: backend.command,
      label: backend.quotaLabel || backend.command,
      since: now,
      until: parsed && parsed > now ? parsed : now + this.cooldownMs,
      exact: Boolean(parsed && parsed > now),
      message: String(errorText || '').trim().split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 200) || '',
    };
    this.map.set(key, entry);
    return entry;
  }

  isExhausted(backend) {
    const key = QuotaTracker.keyOf(backend);
    const entry = key && this.map.get(key);
    if (!entry) return false;
    if (entry.until <= this.now()) {
      this.map.delete(key);
      return false;
    }
    return true;
  }

  get(backend) {
    return this.isExhausted(backend) ? this.map.get(QuotaTracker.keyOf(backend)) : null;
  }

  list() {
    const now = this.now();
    for (const [k, e] of this.map) if (e.until <= now) this.map.delete(k);
    return [...this.map.values()];
  }

  earliestReset() {
    const l = this.list();
    return l.length ? Math.min(...l.map((e) => e.until)) : null;
  }

  clear() {
    this.map.clear();
  }
}

export function formatClock(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  const sameDay = new Date().toDateString() === d.toDateString();
  return `${sameDay ? '' : `${d.getMonth() + 1}/${d.getDate()} `}${p(d.getHours())}:${p(d.getMinutes())}`;
}
