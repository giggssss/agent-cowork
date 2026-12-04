// 에이전트 출력 프로토콜 — ANSI 제거 + 구조화 블록 파서
//
//   [CHAT]            자유 대화
//   [TASK_CLAIM]      맡고 싶은 작업 선언
//   [PLAN]            역할 분담표 (JSON)
//   [REVIEW]          교차 검증 의견
//   [REPORT]          최종 보고서
//   [FILE_EDIT path="..."] ... [/FILE_EDIT]   파일 전체 내용 쓰기
//   [STATUS: APPROVED | CHANGES_REQUESTED | AGREED | DONE]

const ANSI_RE =
  // CSI, OSC, 그리고 단일 ESC 시퀀스
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;
const SPINNER_RE = /[⠀-⣿]/g; // 점자 스피너 문자

export function stripAnsi(text) {
  if (!text) return '';
  let out = String(text).replace(ANSI_RE, '').replace(SPINNER_RE, '');
  // 캐리지 리턴으로 덮어쓰는 진행 표시줄: 줄마다 마지막 \r 뒤의 내용만 남긴다
  out = out.replace(/\r\n/g, '\n');
  if (out.includes('\r')) {
    out = out
      .split('\n')
      .map((line) => (line.includes('\r') ? line.slice(line.lastIndexOf('\r') + 1) : line))
      .join('\n');
  }
  // 그 외 제어 문자 제거 (탭/개행 제외)
  return out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

const BLOCK_TAGS = ['CHAT', 'TASK_CLAIM', 'PLAN', 'REVIEW', 'REPORT', 'GOAL'];
const TAG_RE = new RegExp(
  `^[ \\t]*(?:\\*\\*|#+[ \\t]*)?\\[(${BLOCK_TAGS.join('|')})\\](?:\\*\\*)?[ \\t]*`,
  'gm',
);
const FILE_EDIT_RE =
  /^[ \t]*\[FILE_EDIT\s+path\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s\]]+))\s*\][ \t]*\n([\s\S]*?)\n?[ \t]*\[\/FILE_EDIT\]/gm;
const STATUS_RE = /\[STATUS:\s*([A-Za-z_ ]+?)\s*\]/g;
const PLACEHOLDER_RE = /\u0001FE(\d+)\u0001/g;

export const KNOWN_STATUSES = ['APPROVED', 'CHANGES_REQUESTED', 'AGREED', 'DONE'];

/** 코드펜스로 감싼 내용이면 바깥 펜스를 벗긴다. */
export function unfence(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length >= 2) {
    const open = lines[0].match(/^(`{3,}|~{3,})[\w.+-]*\s*$/);
    if (open && lines[lines.length - 1].trim() === open[1]) {
      return lines.slice(1, -1).join('\n') + '\n';
    }
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

/** 텍스트에서 JSON 객체를 최대한 관대하게 추출한다. */
export function extractJson(text) {
  if (!text) return null;
  const candidates = [];
  const fence = /```(?:json|JSON)?\s*\n([\s\S]*?)\n\s*```/g;
  let m;
  while ((m = fence.exec(text))) candidates.push(m[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object') return v;
    } catch {
      // 후행 쉼표 정도는 봐준다
      try {
        const v = JSON.parse(c.replace(/,\s*([}\]])/g, '$1'));
        if (v && typeof v === 'object') return v;
      } catch {
        /* 다음 후보 */
      }
    }
  }
  return null;
}

export function parseAgentOutput(raw) {
  let text = stripAnsi(raw).trim();
  const fileEdits = [];

  // 1) FILE_EDIT 블록을 먼저 떼어낸다 (내용 안에 태그처럼 보이는 줄이 있을 수 있음)
  text = text.replace(FILE_EDIT_RE, (_, q1, q2, bare, body) => {
    const idx = fileEdits.length;
    fileEdits.push({ path: (q1 || q2 || bare).trim(), content: unfence(body) });
    return `\u0001FE${idx}\u0001`;
  });

  // 2) STATUS 태그 (마지막 것이 유효)
  let status = null;
  text = text.replace(STATUS_RE, (_, s) => {
    status = s.trim().toUpperCase().replace(/\s+/g, '_');
    return '';
  });

  // 3) 태그 기준으로 분할
  const segments = [];
  let cursor = 0;
  let current = 'chat';
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(text))) {
    segments.push({ type: current, body: text.slice(cursor, m.index) });
    current = m[1].toLowerCase();
    cursor = m.index + m[0].length;
  }
  segments.push({ type: current, body: text.slice(cursor) });

  const blocks = [];
  let plan = null;
  let planError = null;
  let report = null;
  let goal = null;
  for (const seg of segments) {
    // 세그먼트 안의 FILE_EDIT 자리표시자를 순서대로 풀어낸다
    let last = 0;
    const pushText = (t) => {
      const body = t.trim();
      if (!body) return;
      const block = { type: seg.type, text: body };
      if (seg.type === 'plan') {
        const parsed = extractJson(body);
        if (parsed) plan = parsed;
        else planError = 'PLAN 블록에서 JSON 을 해석하지 못했습니다';
        block.valid = Boolean(parsed);
      }
      if (seg.type === 'report') report = report ? `${report}\n\n${body}` : body;
      if (seg.type === 'goal') goal = unfence(body).trim(); // 기획 대화에서 정리한 발주 목표 (마지막 것이 유효)
      blocks.push(block);
    };
    PLACEHOLDER_RE.lastIndex = 0;
    let p;
    while ((p = PLACEHOLDER_RE.exec(seg.body))) {
      pushText(seg.body.slice(last, p.index));
      const edit = fileEdits[Number(p[1])];
      blocks.push({ type: 'file_edit', path: edit.path, bytes: Buffer.byteLength(edit.content) });
      last = p.index + p[0].length;
    }
    pushText(seg.body.slice(last));
  }

  const plain = blocks
    .filter((b) => b.type !== 'file_edit')
    .map((b) => b.text)
    .join('\n');
  const mentions = [...new Set([...plain.matchAll(/@([A-Za-z][\w-]*)/g)].map((x) => x[1].toLowerCase()))];

  return { blocks, status, plan, planError, report, goal, fileEdits, mentions };
}

/** 히스토리/로그용: FILE_EDIT 본문을 생략한 텍스트 */
export function elideFileEdits(raw) {
  return stripAnsi(raw).replace(FILE_EDIT_RE, (_, q1, q2, bare) => {
    return `[FILE_EDIT path="${(q1 || q2 || bare).trim()}"] (내용 생략 — 워크스페이스의 실제 파일 참조) [/FILE_EDIT]`;
  });
}

const OWNER_ALIASES = {
  anthropic: 'claude',
  'claude-code': 'claude',
  openai: 'gpt',
  chatgpt: 'gpt',
  codex: 'gpt',
  google: 'gemini',
};

export function resolveAgentId(value, agentIds) {
  if (!value) return null;
  const v = String(value).trim().toLowerCase().replace(/^@/, '');
  if (agentIds.includes(v)) return v;
  if (OWNER_ALIASES[v] && agentIds.includes(OWNER_ALIASES[v])) return OWNER_ALIASES[v];
  return agentIds.find((id) => v.startsWith(id)) || null;
}

/** 에이전트가 낸 PLAN JSON 을 검증·정규화한다. 사용할 수 없으면 null. */
export function normalizePlan(input, agentIds) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.tasks)) return null;
  const tasks = [];
  const seen = new Set();
  input.tasks.forEach((t, i) => {
    if (!t || typeof t !== 'object') return;
    const title = String(t.title || t.name || t.description || '').trim();
    if (!title) return;
    let id = String(t.id || `T${i + 1}`).trim();
    if (seen.has(id)) id = `T${i + 1}_${seen.size}`;
    seen.add(id);
    const files = (Array.isArray(t.files) ? t.files : [])
      .filter((f) => typeof f === 'string' && f.trim())
      .map((f) => f.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
    tasks.push({
      id,
      title,
      description: String(t.description || '').trim(),
      owner: resolveAgentId(t.owner || t.assignee || t.agent, agentIds),
      files,
      dependsOn: Array.isArray(t.dependsOn || t.depends_on) ? (t.dependsOn || t.depends_on).map(String) : [],
      status: 'pending',
    });
  });
  if (!tasks.length) return null;
  // 담당자가 없거나 잘못된 Task 는 가장 일이 적은 에이전트에게 배정
  for (const task of tasks) {
    if (task.owner) continue;
    const load = Object.fromEntries(agentIds.map((id) => [id, 0]));
    for (const t of tasks) if (t.owner) load[t.owner] += 1;
    task.owner = agentIds.slice().sort((a, b) => load[a] - load[b])[0];
    task.autoAssigned = true;
  }
  const ids = new Set(tasks.map((t) => t.id));
  for (const task of tasks) task.dependsOn = task.dependsOn.filter((d) => ids.has(d) && d !== task.id);

  const roles = {};
  if (input.roles && typeof input.roles === 'object') {
    for (const [k, v] of Object.entries(input.roles)) {
      const id = resolveAgentId(k, agentIds);
      if (id) roles[id] = typeof v === 'string' ? v : JSON.stringify(v);
    }
  }
  for (const id of agentIds) {
    if (!roles[id]) {
      const mine = tasks.filter((t) => t.owner === id).map((t) => t.title);
      roles[id] = mine.length ? mine.join(', ') : '교차 리뷰 및 검증';
    }
  }
  return { summary: String(input.summary || '').trim(), roles, tasks };
}
