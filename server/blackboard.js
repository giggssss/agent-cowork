// Blackboard — 모든 에이전트가 공유하는 게시판. 워크스페이스의 .agency/ 폴더에 기록한다.
//
//   goal.md           현재 목표
//   plan.json         합의된 역할 분담표
//   state.json        상태 머신의 현재 상태
//   chat_history.md   사람이 읽을 수 있는 전체 대화록 (에이전트 컨텍스트로 주입)
//   messages.jsonl    UI 복원용 구조화 로그
//   report.md         최종 보고서
//   locks/            파일 락
//   runs/<runId>/     이전 /goal 실행의 보관본
import fs from 'node:fs';
import { readLocalFile } from './offload.js';
import path from 'node:path';
import { AGENCY_DIR } from './paths.js';
import { elideFileEdits } from './protocol.js';

const RUN_FILES = ['goal.md', 'plan.json', 'state.json', 'chat_history.md', 'messages.jsonl', 'report.md'];

function hhmmss(ts) {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

export function renderForHistory(msg, agentNames = {}) {
  const t = hhmmss(msg.ts);
  switch (msg.kind) {
    case 'agent': {
      const name = agentNames[msg.agent] || msg.agent;
      const where = [msg.phase ? `Phase ${msg.phase}` : null, msg.mode].filter(Boolean).join(' · ');
      const status = msg.status ? `\n[STATUS: ${msg.status}]` : '';
      return `### [${t}] ${name} (@${msg.agent})${where ? ` — ${where}` : ''}\n${elideFileEdits(msg.raw || '').trim()}${status}\n`;
    }
    case 'user':
      return `### [${t}] 발주자(사용자)\n${msg.text}\n`;
    case 'file': {
      const verb = { add: '생성', change: '수정', unlink: '삭제' }[msg.change] || msg.change;
      const by = msg.by ? ` by @${msg.by}` : '';
      return `- [${t}] 📄 파일 ${verb}: \`${msg.path}\`${by} (+${msg.added ?? 0} −${msg.removed ?? 0})\n`;
    }
    default:
      return `### [${t}] 시스템\n${msg.text}\n`;
  }
}

export class Blackboard {
  constructor(workspace, { agentNames = {} } = {}) {
    this.workspace = workspace;
    this.dir = path.join(workspace, AGENCY_DIR);
    this.locksDir = path.join(this.dir, 'locks');
    this.agentNames = agentNames;
    this.messages = [];
  }

  file(name) {
    return path.join(this.dir, name);
  }

  init() {
    fs.mkdirSync(this.locksDir, { recursive: true });
    this.messages = [];
    const log = this.file('messages.jsonl');
    let text = '';
    try {
      text = fs.existsSync(log) ? readLocalFile(log, 'utf8') : '';
    } catch (e) {
      console.warn(`[blackboard] ${e.message}`); // 클라우드에만 있는 대화 기록 — 서버가 멈추지 않도록 비워 두고 시작
    }
    {
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          this.messages.push(JSON.parse(line));
        } catch {
          /* 깨진 줄은 건너뛴다 */
        }
      }
    }
    return this;
  }

  #readJson(name) {
    try {
      return JSON.parse(readLocalFile(this.file(name), 'utf8'));
    } catch {
      return null;
    }
  }

  #writeAtomic(name, content) {
    const target = this.file(name);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, content);
    try {
      fs.renameSync(tmp, target);
    } catch {
      // Windows 에서 대상 파일이 열려 있으면 rename 이 실패할 수 있다
      fs.writeFileSync(target, content);
      fs.rmSync(tmp, { force: true });
    }
  }

  readState() {
    return this.#readJson('state.json');
  }
  writeState(state) {
    this.#writeAtomic('state.json', JSON.stringify(state, null, 2));
  }
  readPlan() {
    return this.#readJson('plan.json');
  }
  writePlan(plan) {
    this.#writeAtomic('plan.json', JSON.stringify(plan, null, 2));
  }
  readReport() {
    try {
      return readLocalFile(this.file('report.md'), 'utf8');
    } catch {
      return null;
    }
  }
  writeReport(markdown) {
    this.#writeAtomic('report.md', markdown);
  }
  writeGoal(goal, runId) {
    this.#writeAtomic('goal.md', `# 프로젝트 목표\n\n${goal}\n\n- 실행 ID: ${runId}\n- 발주 시각: ${new Date().toISOString()}\n`);
  }

  /**
   * 새 /goal 시작 전에 이전 실행의 메타데이터를 runs/<id>/ 로 옮긴다.
   * carry: 새 실행으로 가져갈 메시지(발주 전 기획 대화) — 보관본에서는 뺀다.
   * 보관할 대화도 목표도 없으면(기획 대화만 있었던 경우) 보관 폴더를 만들지 않는다.
   */
  archiveRun(runId, { carry = [] } = {}) {
    if (carry.length) {
      const ids = new Set(carry.map((m) => m.id));
      this.messages = this.messages.filter((m) => !ids.has(m.id));
      this.#rewriteLogs();
    }
    const worth = ['goal.md', 'messages.jsonl'].some((f) => fs.existsSync(this.file(f)));
    const existing = RUN_FILES.filter((f) => fs.existsSync(this.file(f)));
    if (worth && existing.length) {
      const dest = path.join(this.dir, 'runs', runId || `run-${Date.now()}`);
      fs.mkdirSync(dest, { recursive: true });
      for (const f of existing) {
        try {
          fs.renameSync(this.file(f), path.join(dest, f));
        } catch {
          fs.copyFileSync(this.file(f), path.join(dest, f));
          fs.rmSync(this.file(f), { force: true });
        }
      }
    } else {
      for (const f of existing) fs.rmSync(this.file(f), { force: true });
    }
    this.messages = [];
  }

  #rewriteLogs() {
    if (!this.messages.length) {
      for (const f of ['messages.jsonl', 'chat_history.md']) fs.rmSync(this.file(f), { force: true });
      return;
    }
    this.#writeAtomic('messages.jsonl', this.messages.map((m) => `${JSON.stringify(m)}\n`).join(''));
    this.#writeAtomic('chat_history.md', this.messages.map((m) => `${renderForHistory(m, this.agentNames)}\n`).join(''));
  }

  /** 이전 실행 목록 (runs/<id>/) — 최근 것부터 */
  listRuns() {
    const root = path.join(this.dir, 'runs');
    let names = [];
    try {
      names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
    const runs = names.map((id) => {
      const dir = path.join(root, id);
      const read = (f) => {
        try {
          return readLocalFile(path.join(dir, f), 'utf8');
        } catch {
          return null;
        }
      };
      let state = null;
      try {
        state = JSON.parse(read('state.json'));
      } catch {
        /* 상태 파일 없음 */
      }
      const log = read('messages.jsonl') || '';
      let first = null;
      let last = null;
      let count = 0;
      let goal = state?.goal || null;
      for (const line of log.split('\n')) {
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          count += 1;
          first ??= m.ts;
          last = m.ts;
          if (!goal && m.isGoal) goal = String(m.text || '').replace(/^\/goal\s*/, '');
        } catch {
          /* 깨진 줄 */
        }
      }
      if (!goal) goal = read('goal.md')?.match(/# 프로젝트 목표\s+([\s\S]*?)\n\n- 실행 ID/)?.[1]?.trim() || null;
      const startedAt = state?.startedAt ? Date.parse(state.startedAt) : first;
      return {
        id,
        goal,
        status: state?.status || null,
        startedAt: Number.isFinite(startedAt) ? startedAt : null,
        finishedAt: state?.finishedAt ? Date.parse(state.finishedAt) : last,
        messages: count,
        hasReport: fs.existsSync(path.join(dir, 'report.md')),
      };
    });
    return runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  /** 이전 실행 하나의 기록 (읽기 전용) */
  readRun(id) {
    if (!/^[\w.-]+$/.test(String(id)) || id === '.' || id === '..') return null;
    const dir = path.join(this.dir, 'runs', id);
    if (!fs.existsSync(dir)) return null;
    const read = (f) => {
      try {
        return readLocalFile(path.join(dir, f), 'utf8');
      } catch {
        return null;
      }
    };
    const json = (f) => {
      try {
        return JSON.parse(read(f));
      } catch {
        return null;
      }
    };
    const messages = [];
    for (const line of (read('messages.jsonl') || '').split('\n')) {
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {
        /* 깨진 줄 */
      }
    }
    return { id, state: json('state.json'), plan: json('plan.json'), report: read('report.md'), messages };
  }

  append(msg) {
    this.messages.push(msg);
    fs.appendFileSync(this.file('messages.jsonl'), `${JSON.stringify(msg)}\n`);
    fs.appendFileSync(this.file('chat_history.md'), `${renderForHistory(msg, this.agentNames)}\n`);
    return msg;
  }

  /** 프롬프트 주입용 최근 대화. maxChars 를 넘으면 오래된 것부터 생략한다. */
  recentTranscript(maxChars = 24000) {
    const parts = [];
    let used = 0;
    let omitted = 0;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      let chunk = renderForHistory(this.messages[i], this.agentNames);
      if (used + chunk.length > maxChars) {
        if (!parts.length) {
          // 가장 최근 메시지 하나가 예산보다 크면 잘라서라도 넣는다
          chunk = `${chunk.slice(0, maxChars)}\n…(이하 생략)\n`;
          parts.unshift(chunk);
          omitted = i;
        } else {
          omitted = i + 1;
        }
        break;
      }
      parts.unshift(chunk);
      used += chunk.length;
    }
    const head = omitted
      ? `(앞선 메시지 ${omitted}개는 길이 제한으로 생략되었습니다. 전체 대화록: \`.agency/chat_history.md\`)\n\n`
      : '';
    return parts.length ? head + parts.join('\n') : '(아직 대화가 없습니다)';
  }
}
