// Antigravity CLI(agy) 보조 — agy 는 Gemini 외에 Claude·GPT 모델도 실행할 수 있고,
// 사용 한도가 "Gemini 모델" 과 "Claude·GPT 모델" 로 따로 잡힌다.
//   agy models  → "<id>\t<이름>" 목록
//   agy usage   → "<그룹>\t<기간> Limit Remaining\t<남은 %>\t<재설정 ISO 시각>"
import { spawn } from 'node:child_process';

export const AGY_GROUP_LABEL = { gemini: 'Gemini 모델', partner: 'Claude·GPT 모델' };

/** 모델 ID → 사용 한도 묶음. 모델을 지정하지 않으면 agy 기본값(Gemini). */
export const agyGroupOf = (model) => (!model || /^gemini/i.test(model) ? 'gemini' : 'partner');

const VENDOR_MODEL = {
  claude: { match: /^claude/i, families: ['claude-opus', 'claude-sonnet', 'claude'] },
  gpt: { match: /^(?:gpt|o\d|openai)/i, families: ['gpt', 'o', 'openai'] },
  gemini: { match: /^gemini/i, families: ['gemini'] },
};
const EFFORT_ORDER = ['high', 'medium', 'xhigh', 'max', 'low'];

export function parseAgyModels(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const [id, name] = line.split('\t');
    if (id && /^[a-z0-9][\w.:-]*$/i.test(id.trim())) out.push({ id: id.trim(), name: (name || id).trim() });
  }
  return out;
}

/**
 * 좌석 회사의 모델을 고른다.
 *   want 'auto' → 목록에서 가장 상위 계열(Opus > Sonnet)·높은 추론 수준 순으로 선택
 *   want '<모델 ID>' → 목록에 있거나 목록을 모르면 그대로 사용
 *   want false/null → 사용 안 함
 */
export function pickAgyModel(models, vendor, want = 'auto') {
  if (!want) return null;
  const list = Array.isArray(models) ? models : [];
  if (want !== 'auto') return !list.length || list.some((m) => m.id === want) ? want : null;
  const v = VENDOR_MODEL[vendor];
  if (!v) return null;
  const mine = list.filter((m) => v.match.test(m.id));
  if (!mine.length) return null;
  const effort = (id) => {
    const i = EFFORT_ORDER.findIndex((e) => id.endsWith(`-${e}`));
    return i < 0 ? EFFORT_ORDER.length : i;
  };
  const family = (id) => {
    const i = v.families.findIndex((f) => id.startsWith(f));
    return i < 0 ? v.families.length : i;
  };
  return [...mine].sort((a, b) => family(a.id) - family(b.id) || effort(a.id) - effort(b.id))[0].id;
}

/** `agy usage` 출력 → [{ group, window, remaining, resetAt }] */
export function parseAgyUsage(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const pct = cols.find((c) => /^\d+(?:\.\d+)?%$/.test(c));
    if (!pct) continue;
    const group = /gemini/i.test(cols[0]) ? 'gemini' : /claude|gpt/i.test(cols[0]) ? 'partner' : null;
    if (!group) continue;
    const iso = cols.find((c) => /^\d{4}-\d{2}-\d{2}T/.test(c));
    const t = iso ? Date.parse(iso) : NaN;
    out.push({
      group,
      window: cols[1].replace(/\s*limit remaining\s*/i, '') || cols[1],
      remaining: Number.parseFloat(pct),
      resetAt: Number.isFinite(t) && t > 86400000 ? t : null, // 1970-01-01 은 "사용 기록 없음"
    });
  }
  return out;
}

/** 묶음별로 지금 소진 상태인지 정리: { gemini: { exhausted, until, remaining }, partner: … } */
export function summarizeAgyUsage(rows, now = Date.now()) {
  const out = {};
  for (const r of rows) {
    const g = (out[r.group] ||= { exhausted: false, until: null, remaining: 100 });
    g.remaining = Math.min(g.remaining, r.remaining);
    if (r.remaining <= 0 && r.resetAt && r.resetAt > now) {
      g.exhausted = true;
      g.until = Math.max(g.until || 0, r.resetAt);
    }
  }
  return out;
}

/** 짧은 보조 명령 실행 (stdout 반환, 실패·시간 초과면 null) */
export function runQuick(command, args, { timeoutMs = 20000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(command, args, { env: { ...env, NO_COLOR: '1', TERM: 'dumb' }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out : null);
    });
  });
}

export async function listAgyModels(command, opts) {
  const out = await runQuick(command, ['models'], opts);
  return out == null ? null : parseAgyModels(out);
}

export async function agyUsage(command, opts) {
  const out = await runQuick(command, ['usage'], { timeoutMs: 15000, ...opts });
  return out == null ? null : summarizeAgyUsage(parseAgyUsage(out));
}
