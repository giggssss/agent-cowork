// Orchestrator — /goal 4단계 파이프라인의 상태 머신이자 발언권 중재자.
//
//   Phase 1  역량 평가 및 자율 역할 분담   (최대 N라운드 토론 → plan.json)
//   Phase 2  로컬 파일 기반 실무 수행       (턴제 + 파일 락)
//   Phase 3  상호 코드 리뷰 및 보완         (만장일치 APPROVED 또는 최대 M회 수정 후 2/3 다수결)
//   Phase 4  최종 합의 및 납품              (report.md)
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { parseAgentOutput, normalizePlan, elideFileEdits } from './protocol.js';
import { buildPrompt, workspaceSnapshot } from './prompts.js';
import { resolveInWorkspace } from './paths.js';
import { WORKSPACE_LOCK } from './locks.js';
import { listTree } from './watcher.js';

export class StopError extends Error {
  constructor() {
    super('사용자가 중단했습니다');
  }
}

export const PHASES = {
  1: '역할 분담',
  2: '실무 수행',
  3: '교차 검증',
  4: '최종 납품',
};

const WRITE_MODES = new Set(['execute', 'fix']);
const BUSY = new Set(['running', 'paused']);

function makeRunId(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

function idleState() {
  return {
    status: 'idle', // idle | running | paused | completed | unresolved | failed | stopped | interrupted
    phase: 0,
    phaseName: '',
    runId: null,
    goal: null,
    round: 0,
    reviewLoop: 0,
    active: [],
    tasks: [],
    roles: {},
    approvals: {},
    consensus: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: new Date().toISOString(),
  };
}

export class Orchestrator extends EventEmitter {
  constructor({ config, backends, blackboard, locks, watcher = null }) {
    super();
    this.config = config;
    this.backends = backends;
    this.blackboard = blackboard;
    this.locks = locks;
    this.watcher = watcher;
    this.workspace = config.workspace;
    this.limits = config.limits;
    this.state = idleState();
    this.plan = null;
    this.directives = [];
    this.live = new Map(); // turnId -> 진행 중인 턴 (늦게 접속한 UI 를 위한 스냅샷)
    this.writeIntervals = []; // 끝난 쓰기 턴의 { agentId, start, end } — 파일 변경의 작성자 추정용
    this.abort = null;
    this.resumeWaiters = [];
    this.runPromise = null;

    // 서버 재시작 시 이전 상태 복원
    const saved = blackboard.readState();
    if (saved) {
      this.state = { ...idleState(), ...saved, active: [] };
      if (BUSY.has(this.state.status)) {
        this.state.status = 'interrupted';
        this.state.error = '서버가 재시작되어 진행 중이던 실행이 중단되었습니다. /goal 로 다시 발주하세요.';
        this.state.tasks = this.state.tasks.map((t) => (t.status === 'running' ? { ...t, status: 'pending' } : t));
        blackboard.writeState(this.state);
      }
      this.plan = blackboard.readPlan();
    }
    if (watcher) watcher.resolveAuthor = (rel, mtime) => this.writerAt(mtime);
  }

  // ───────────────────────── 기본 도구 ─────────────────────────

  get agentIds() {
    return this.config.speakingOrder.filter((id) => this.backends[id] && this.backends[id].kind !== 'none');
  }

  get team() {
    return this.agentIds.map((id) => ({
      id,
      name: this.config.agents[id].name,
      vendor: this.config.agents[id].vendor,
      profile: this.config.agents[id].profile,
      kind: this.backends[id].kind,
      substitutedBy: this.backends[id].substitutedBy
        ? this.config.agents[this.backends[id].substitutedBy]?.name
        : null,
    }));
  }

  isBusy() {
    return BUSY.has(this.state.status);
  }

  broadcast(type, payload = {}) {
    this.emit('event', { type, ...payload });
  }

  setState(patch) {
    this.state = { ...this.state, ...patch, updatedAt: new Date().toISOString() };
    this.blackboard.writeState(this.state);
    this.broadcast('state', { state: this.state });
  }

  post(msg) {
    const full = {
      id: randomUUID().slice(0, 8),
      ts: Date.now(),
      runId: this.state.runId,
      phase: this.state.phase || undefined,
      ...msg,
    };
    this.blackboard.append(full);
    this.broadcast('message', { message: full });
    return full;
  }

  system(text, extra = {}) {
    return this.post({ kind: 'system', text, ...extra });
  }

  /** 주어진 시각에 파일을 쓰고 있던 에이전트가 정확히 한 명이면 그 id (파일 변경의 작성자 추정용) */
  writerAt(time = Date.now()) {
    const slack = 50; // 파일 시스템 타임스탬프 오차 허용
    const writers = new Set();
    for (const t of this.live.values()) if (t.writing && t.startedAt - slack <= time) writers.add(t.agentId);
    for (const w of this.writeIntervals) if (w.start - slack <= time && time <= w.end + slack) writers.add(w.agentId);
    return writers.size === 1 ? [...writers][0] : null;
  }

  postFileChange(change) {
    this.post({ kind: 'file', ...change });
    this.broadcast('tree', { tree: listTree(this.workspace) });
  }

  updateTask(id, patch) {
    const tasks = this.state.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    if (this.plan) this.plan.tasks = this.plan.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    this.setState({ tasks });
  }

  snapshot() {
    return {
      state: this.state,
      plan: this.plan,
      messages: this.blackboard.messages,
      report: this.blackboard.readReport(),
      live: [...this.live.values()],
      locks: this.locks.list(),
      tree: listTree(this.workspace),
    };
  }

  // ───────────────────────── 사용자 제어 ─────────────────────────

  userMessage(text) {
    const msg = this.post({ kind: 'user', text });
    if (this.isBusy()) this.directives.push({ ts: msg.ts, text });
    return msg;
  }

  pause() {
    if (this.state.status !== 'running') return false;
    this.setState({ status: 'paused' });
    this.system('⏸ 일시정지 요청됨 — 진행 중인 턴이 끝나면 멈춥니다. `/resume` 으로 재개하세요.');
    return true;
  }

  resume() {
    if (this.state.status !== 'paused') return false;
    this.setState({ status: 'running' });
    this.system('▶ 재개합니다.');
    for (const w of this.resumeWaiters.splice(0)) w();
    return true;
  }

  stop() {
    if (!this.isBusy()) return false;
    this.abort?.abort();
    for (const w of this.resumeWaiters.splice(0)) w();
    return true;
  }

  /** 턴 사이의 관문: 중단되었으면 예외, 일시정지면 재개될 때까지 대기 */
  async gate() {
    for (;;) {
      if (this.abort?.signal.aborted) throw new StopError();
      if (this.state.status !== 'paused') return;
      await new Promise((r) => this.resumeWaiters.push(r));
    }
  }

  // ───────────────────────── 에이전트 턴 ─────────────────────────

  async applyEdits(agentId, edits, lockOwner) {
    const results = [];
    for (const edit of edits) {
      try {
        const { abs, rel } = resolveInWorkspace(this.workspace, edit.path);
        await this.locks.acquire(lockOwner, [rel], { timeoutMs: 30000, signal: this.abort?.signal });
        try {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          this.watcher?.attribute(rel, agentId);
          fs.writeFileSync(abs, edit.content);
        } finally {
          this.locks.release(lockOwner, [rel]);
        }
        results.push({ path: rel, applied: true });
      } catch (e) {
        results.push({ path: edit.path, applied: false, error: e.message });
      }
    }
    return results;
  }

  /**
   * 한 에이전트의 발언/작업 턴을 실행한다.
   * @returns {Promise<{ok:boolean, parsed?:object, text?:string, error?:string}>}
   */
  async turn(agentId, mode, meta = {}, { lockOwner } = {}) {
    await this.gate();
    const backend = this.backends[agentId];
    const agent = this.config.agents[agentId];
    const writing = WRITE_MODES.has(mode);
    const owner = lockOwner || `${agentId}:${mode}`;
    const maxAttempts = 1 + Math.max(0, this.limits.retries ?? 0);
    let res = null;
    let turnId = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      turnId = randomUUID().slice(0, 8);
      const info = {
        turnId,
        agentId,
        mode,
        writing,
        taskId: meta.task?.id || null,
        phase: this.state.phase,
        text: '',
        activity: [],
        startedAt: Date.now(),
      };
      this.live.set(turnId, info);
      this.setState({ active: [...this.live.values()].map(({ turnId: t, agentId: a, mode: m, taskId }) => ({ turnId: t, agentId: a, mode: m, taskId })) });
      this.broadcast('turn_start', { turn: info });

      const tree = listTree(this.workspace);
      const prompt = buildPrompt({
        agent,
        agentId,
        agentic: backend.agentic,
        profile: this.config.permissionProfile,
        team: this.team,
        goal: this.state.goal,
        plan: this.plan,
        draftPlan: meta.draftPlan,
        directives: this.directives,
        transcript: this.blackboard.recentTranscript(this.limits.maxContextChars),
        snapshot: workspaceSnapshot(this.workspace, tree, { withContents: !backend.agentic && mode !== 'negotiate' }),
        limits: this.limits,
        mode,
        meta,
      });

      try {
        res = await backend.run({
          prompt,
          meta: { ...meta, mode, agentId, goal: this.state.goal },
          cwd: this.workspace,
          signal: this.abort?.signal,
          timeoutMs: this.limits.turnTimeoutSec * 1000,
          onChunk: (text) => {
            info.text += text;
            this.broadcast('stream', { turnId, agentId, kind: 'text', text });
          },
          onActivity: (text) => {
            info.activity.push(text);
            if (info.activity.length > 30) info.activity.shift();
            this.broadcast('stream', { turnId, agentId, kind: 'activity', text });
          },
        });
      } catch (e) {
        res = { ok: false, text: '', error: e.message };
      }

      this.live.delete(turnId);
      if (writing) {
        this.writeIntervals.push({ agentId, start: info.startedAt, end: Date.now() });
        if (this.writeIntervals.length > 200) this.writeIntervals.shift();
      }
      this.setState({ active: [...this.live.values()].map(({ turnId: t, agentId: a, mode: m, taskId }) => ({ turnId: t, agentId: a, mode: m, taskId })) });
      this.broadcast('turn_end', { turnId, agentId, ok: res.ok });

      if (this.abort?.signal.aborted) throw new StopError();
      if (res.ok && res.text.trim()) break;
      const retrying = attempt < maxAttempts;
      this.system(
        `⚠ ${agent.name} 호출 실패 (${mode})${retrying ? ' — 재시도합니다' : ' — 이 턴은 건너뜁니다'}\n\`\`\`\n${(res.error || '빈 응답').slice(0, 1500)}\n\`\`\``,
        { level: 'error', agent: agentId },
      );
      res = { ...res, ok: false };
    }

    if (!res.ok) return { ok: false, error: res.error || '빈 응답' };

    const parsed = parseAgentOutput(res.text);
    let editResults = [];
    if (parsed.fileEdits.length) {
      if (writing) {
        editResults = await this.applyEdits(agentId, parsed.fileEdits, owner);
      } else {
        editResults = parsed.fileEdits.map((e) => ({
          path: e.path,
          applied: false,
          error: '이 단계에서는 파일 수정이 허용되지 않아 무시되었습니다',
        }));
      }
      let i = 0;
      for (const block of parsed.blocks) {
        if (block.type !== 'file_edit') continue;
        Object.assign(block, editResults[i] || {});
        i += 1;
      }
    }
    if (!parsed.blocks.length && !parsed.status) parsed.blocks.push({ type: 'chat', text: res.text.trim() });

    this.post({
      kind: 'agent',
      agent: agentId,
      mode,
      taskId: meta.task?.id,
      round: meta.round,
      loop: meta.loop,
      blocks: parsed.blocks,
      status: parsed.status,
      raw: elideFileEdits(res.text).trim(),
      via: backend.substitutedBy ? this.config.agents[backend.substitutedBy]?.name : backend.kind === 'mock' ? 'mock' : null,
    });
    const failedEdits = editResults.filter((r) => !r.applied && writing);
    if (failedEdits.length) {
      this.system(
        `⚠ ${agent.name} 의 파일 쓰기 ${failedEdits.length}건이 거부되었습니다:\n${failedEdits.map((r) => `- \`${r.path}\`: ${r.error}`).join('\n')}`,
        { level: 'error' },
      );
    }
    return { ok: true, parsed, text: res.text, editResults };
  }

  // ───────────────────────── 실행 ─────────────────────────

  startGoal(goal) {
    const text = String(goal || '').trim();
    if (!text) throw new Error('목표가 비어 있습니다. 예: /goal 반응형 포모도로 타이머 웹앱 만들어줘');
    if (this.isBusy()) throw new Error('이미 진행 중인 목표가 있습니다. 끝나기를 기다리거나 /stop 으로 중단하세요.');
    if (!this.agentIds.length) throw new Error('사용 가능한 에이전트가 없습니다. CLI 설치 상태를 확인하세요 (npm run doctor).');

    fs.mkdirSync(this.workspace, { recursive: true });
    this.blackboard.archiveRun(this.state.runId);
    this.blackboard.init();
    this.locks.clearStale();

    const runId = makeRunId();
    this.plan = null;
    this.directives = [];
    this.abort = new AbortController();
    this.state = { ...idleState(), status: 'running', runId, goal: text, startedAt: new Date().toISOString() };
    this.blackboard.writeGoal(text, runId);
    this.blackboard.writeState(this.state);
    this.broadcast('reset', this.snapshot());
    this.post({ kind: 'user', text: `/goal ${text}`, isGoal: true });

    const team = this.team
      .map((t) => `${t.name}${t.substitutedBy ? `(대행: ${t.substitutedBy})` : t.kind === 'mock' ? '(mock)' : ''}`)
      .join(', ');
    this.system(`🚀 발주 접수 — 팀 구성: ${team}\n목표를 \`.agency/goal.md\` 에 기록했습니다.`);

    this.runPromise = this.#run().catch(() => {});
    return runId;
  }

  async #run() {
    try {
      await this.#phase1();
      await this.#phase2();
      const consensus = await this.#phase3();
      await this.#phase4(consensus);
      this.setState({
        status: consensus.kind === 'unresolved' ? 'unresolved' : 'completed',
        active: [],
        finishedAt: new Date().toISOString(),
      });
    } catch (e) {
      this.live.clear();
      if (e instanceof StopError) {
        this.setState({ status: 'stopped', active: [], finishedAt: new Date().toISOString() });
        this.system('⏹ 사용자 요청으로 중단되었습니다. 워크스페이스의 파일은 그대로 남아 있습니다.');
      } else {
        this.setState({ status: 'failed', active: [], error: e.message, finishedAt: new Date().toISOString() });
        this.system(`❌ 실행 실패: ${e.message}`, { level: 'error' });
      }
    } finally {
      this.locks.releaseAll();
    }
  }

  enterPhase(phase) {
    this.setState({ phase, phaseName: PHASES[phase] });
    this.system(`━━ Phase ${phase}: ${PHASES[phase]} ━━`, { divider: true });
  }

  // Phase 1 ─ 역량 평가 및 자율 역할 분담
  async #phase1() {
    this.enterPhase(1);
    const order = this.agentIds;
    const rounds = Math.max(1, this.limits.negotiationRounds);
    let draft = null;
    let agreed = new Set();
    const allAgreed = () => draft && order.every((id) => agreed.has(id));

    for (let round = 1; round <= rounds && !allAgreed(); round++) {
      this.setState({ round });
      for (const [i, id] of order.entries()) {
        if (round > 1 && allAgreed()) break;
        const res = await this.turn(id, 'negotiate', {
          round,
          totalRounds: rounds,
          isFirstSpeaker: round === 1 && i === 0,
          isLastSpeaker: i === order.length - 1,
          draftPlan: draft,
        });
        if (!res.ok) continue;
        const proposed = normalizePlan(res.parsed.plan, order);
        if (proposed) {
          draft = { ...proposed, proposedBy: id };
          agreed = new Set([id]); // 새 안이 나오면 동의는 초기화된다
          this.broadcast('draft_plan', { plan: draft });
        } else if (res.parsed.status === 'AGREED' && draft) {
          agreed.add(id);
        }
      }
    }

    // 토론에서 유효한 PLAN 이 나오지 않았으면 정리 턴으로 강제 수렴
    if (!draft) {
      this.system('토론에서 유효한 [PLAN] 이 나오지 않아 분담표 정리를 요청합니다.');
      for (const id of order) {
        const res = await this.turn(id, 'plan_compile', {});
        const proposed = res.ok ? normalizePlan(res.parsed.plan, order) : null;
        if (proposed) {
          draft = { ...proposed, proposedBy: id };
          break;
        }
      }
    }
    if (!draft) {
      const owner = order.find((id) => this.backends[id].agentic) || order[0];
      draft = normalizePlan(
        { summary: '분담 합의 실패 — 기본 분담안', tasks: [{ id: 'T1', title: '목표 전체 구현', description: this.state.goal, owner }] },
        order,
      );
      draft.proposedBy = 'orchestrator';
      this.system('⚠ 분담표를 얻지 못해 기본 분담안(단일 구현 + 전원 교차 리뷰)으로 진행합니다.', { level: 'error' });
    }

    const unanimous = order.every((id) => agreed.has(id));
    this.plan = {
      goal: this.state.goal,
      runId: this.state.runId,
      createdAt: new Date().toISOString(),
      consensus: unanimous ? 'unanimous' : 'round-limit',
      agreedBy: [...agreed],
      proposedBy: draft.proposedBy,
      summary: draft.summary,
      roles: draft.roles,
      tasks: draft.tasks,
    };
    this.blackboard.writePlan(this.plan);
    this.setState({ tasks: this.plan.tasks, roles: this.plan.roles, round: 0 });
    this.broadcast('plan', { plan: this.plan });

    const names = this.config.agents;
    const table = [
      '| Task | 담당 | 내용 | 파일 |',
      '| :-- | :-- | :-- | :-- |',
      ...this.plan.tasks.map(
        (t) => `| ${t.id} | ${names[t.owner]?.name || t.owner} | ${t.title.replace(/\|/g, '\\|')} | ${t.files.map((f) => `\`${f}\``).join(', ') || '-'} |`,
      ),
    ].join('\n');
    this.system(
      `✅ 역할 분담 ${unanimous ? '만장일치 합의' : `확정 (토론 ${rounds}라운드 제한 도달 — 최신 분담안 채택)`} → \`.agency/plan.json\`\n\n${table}`,
      { planFinal: true },
    );
  }

  // Phase 2 ─ 실무 수행 (턴제 + 파일 락)
  async #phase2() {
    this.enterPhase(2);
    const maxParallel = Math.max(1, this.limits.maxParallelTasks || 1);
    const parallel = maxParallel > 1;
    const pending = this.plan.tasks.map((t) => t.id);
    const finished = new Set();
    const running = new Map(); // taskId -> Promise
    const busyAgents = new Set();
    const taskById = (id) => this.plan.tasks.find((t) => t.id === id);

    const startTask = (task, keys, lockOwner) => {
      busyAgents.add(task.owner);
      this.updateTask(task.id, { status: 'running' });
      const p = (async () => {
        try {
          const res = await this.turn(task.owner, 'execute', { task, parallel }, { lockOwner });
          this.updateTask(task.id, { status: res.ok ? 'done' : 'failed' });
        } finally {
          this.locks.release(lockOwner, keys);
          busyAgents.delete(task.owner);
          finished.add(task.id);
          running.delete(task.id);
        }
      })();
      p.catch(() => {}); // 중단 시 race 에서 선택되지 않은 Task 의 거부가 unhandled 가 되지 않게 한다
      running.set(task.id, p);
    };

    while (pending.length || running.size) {
      await this.gate();
      let started = false;
      for (const id of [...pending]) {
        if (running.size >= maxParallel) break;
        const task = taskById(id);
        if (busyAgents.has(task.owner)) continue;
        if (!task.dependsOn.every((d) => finished.has(d))) continue;
        const keys = parallel && task.files.length ? task.files : [WORKSPACE_LOCK];
        const lockOwner = `${task.owner}:${task.id}`;
        if (!this.locks.tryAcquire(lockOwner, keys)) continue;
        pending.splice(pending.indexOf(id), 1);
        startTask(task, keys, lockOwner);
        started = true;
      }
      if (running.size) {
        // 하나라도 끝나면 다음 Task 를 고른다. 중단(StopError)은 여기서 전파된다.
        await Promise.race(running.values());
      } else if (!started && pending.length) {
        // 순환 의존 등으로 아무것도 시작할 수 없음 → 의존성을 무시하고 순서대로 진행
        const task = taskById(pending[0]);
        this.system(`⚠ ${task.id} 의 선행 조건을 만족할 수 없어 의존성을 무시하고 진행합니다.`);
        task.dependsOn = [];
      }
    }

    const failed = this.plan.tasks.filter((t) => t.status === 'failed');
    this.blackboard.writePlan(this.plan);
    this.system(
      failed.length
        ? `1차 구현 종료 — ${failed.map((t) => t.id).join(', ')} 실패. 교차 검증에서 보완을 시도합니다.`
        : '1차 구현이 끝났습니다. 교차 검증 세션을 시작합니다.',
    );
  }

  // Phase 3 ─ 상호 코드 리뷰 및 보완
  async #phase3() {
    this.enterPhase(3);
    const order = this.agentIds;
    const maxLoops = Math.max(0, this.limits.maxRevisionLoops);
    const needed = Math.ceil((order.length * 2) / 3); // 2/3 다수결
    const names = this.config.agents;
    let approvals = {};

    for (let loop = 0; ; loop++) {
      approvals = {};
      this.setState({ reviewLoop: loop, approvals });
      const requests = [];
      for (const id of order) {
        const res = await this.turn(id, 'review', { loop });
        if (res.ok && (res.parsed.status === 'APPROVED' || res.parsed.status === 'CHANGES_REQUESTED')) {
          approvals[id] = res.parsed.status;
          if (res.parsed.status === 'CHANGES_REQUESTED') requests.push({ reviewer: id, parsed: res.parsed, text: res.text });
        } else if (res.ok) {
          // STATUS 를 빠뜨린 리뷰는 승인으로 치지 않는다
          approvals[id] = 'NO_STATUS';
          requests.push({ reviewer: id, parsed: res.parsed, text: res.text });
        } else {
          approvals[id] = 'ABSTAIN';
        }
        this.setState({ approvals: { ...approvals } });
      }

      const voters = order.filter((id) => approvals[id] !== 'ABSTAIN');
      const approved = order.filter((id) => approvals[id] === 'APPROVED');
      if (!voters.length) throw new Error('리뷰 응답을 하나도 받지 못했습니다. CLI 상태를 확인하세요.');

      if (approved.length === voters.length) {
        const kind = voters.length === order.length ? 'unanimous' : 'unanimous-of-voters';
        const consensus = { kind, approved, approvals, loops: loop };
        this.setState({ consensus });
        this.system(
          `✅ ${kind === 'unanimous' ? '만장일치' : `응답한 ${voters.length}명 전원`} \`[STATUS: APPROVED]\` — 수정 루프 ${loop}회 만에 합의했습니다.`,
        );
        return consensus;
      }

      if (loop >= maxLoops) {
        const kind = approved.length >= needed ? 'majority' : 'unresolved';
        const consensus = { kind, approved, approvals, loops: loop };
        this.setState({ consensus });
        this.system(
          kind === 'majority'
            ? `☑ 수정 루프 최대 ${maxLoops}회 도달 — 다수결(${approved.length}/${order.length} 찬성)로 완료 처리합니다.`
            : `⚠ 수정 루프 최대 ${maxLoops}회 도달 — 찬성 ${approved.length}/${order.length} 으로 2/3 에 미달해 미합의 상태로 종료합니다.`,
          kind === 'majority' ? {} : { level: 'error' },
        );
        return consensus;
      }

      // 수정 턴: 리뷰에서 @멘션된 담당자, 없으면 Task 담당자 전원
      const mentioned = new Set();
      for (const r of requests) for (const m of r.parsed.mentions) if (order.includes(m)) mentioned.add(m);
      const owners = [...new Set(this.plan.tasks.map((t) => t.owner))].filter((id) => order.includes(id));
      const fixers = order.filter((id) => (mentioned.size ? mentioned.has(id) : owners.includes(id)));
      const feedback = requests
        .map((r) => {
          const body = r.parsed.blocks
            .filter((b) => b.type === 'review' || b.type === 'chat')
            .map((b) => b.text)
            .join('\n');
          return `### @${r.reviewer} (${names[r.reviewer].name}) 의 리뷰\n${body}`;
        })
        .join('\n\n');
      this.system(
        `🔁 수정 루프 ${loop + 1}/${maxLoops} — ${(fixers.length ? fixers : owners).map((id) => names[id].name).join(', ')} 이(가) 리뷰를 반영합니다.`,
      );
      for (const id of fixers.length ? fixers : owners) {
        const lockOwner = `${id}:fix:${loop}`;
        await this.gate();
        await this.locks.acquire(lockOwner, [WORKSPACE_LOCK], { signal: this.abort?.signal });
        try {
          await this.turn(id, 'fix', { loop, feedback }, { lockOwner });
        } finally {
          this.locks.release(lockOwner, [WORKSPACE_LOCK]);
        }
      }
    }
  }

  // Phase 4 ─ 최종 합의 및 납품
  async #phase4(consensus) {
    this.enterPhase(4);
    const names = this.config.agents;
    const label = {
      unanimous: '만장일치 승인',
      'unanimous-of-voters': '응답자 전원 승인 (일부 기권)',
      majority: `다수결 승인 (${consensus.approved.length}/${this.agentIds.length})`,
      unresolved: `미합의 종료 (찬성 ${consensus.approved.length}/${this.agentIds.length})`,
    }[consensus.kind];

    let body = null;
    for (const id of this.agentIds) {
      const res = await this.turn(id, 'report', { consensusLabel: label });
      if (res.ok) {
        body = res.parsed.report || res.parsed.blocks.filter((b) => b.type !== 'file_edit').map((b) => b.text).join('\n\n');
        if (body?.trim()) break;
      }
    }

    const started = new Date(this.state.startedAt);
    const minutes = Math.max(1, Math.round((Date.now() - started.getTime()) / 60000));
    const approvalLine = this.agentIds
      .map((id) => `${names[id].name}: ${{ APPROVED: '✅ 승인', CHANGES_REQUESTED: '✋ 수정 요청', ABSTAIN: '— 기권', NO_STATUS: '? 상태 미표기' }[consensus.approvals[id]] || '—'}`)
      .join(' · ');
    const report = `# 최종 완성 보고서

- **목표:** ${this.state.goal}
- **실행 ID:** ${this.state.runId}
- **합의 결과:** ${label} (수정 루프 ${consensus.loops}회)
- **승인 현황:** ${approvalLine}
- **소요 시간:** 약 ${minutes}분
- **워크스페이스:** \`${this.workspace}\`

## 역할 분담

| Task | 담당 | 내용 | 상태 |
| :-- | :-- | :-- | :-- |
${this.plan.tasks.map((t) => `| ${t.id} | ${names[t.owner]?.name || t.owner} | ${t.title.replace(/\|/g, '\\|')} | ${t.status === 'done' ? '완료' : t.status === 'failed' ? '실패' : t.status} |`).join('\n')}

${body?.trim() || '_에이전트가 보고서 본문을 작성하지 못했습니다. 워크스페이스의 파일과 `.agency/chat_history.md` 를 직접 확인하세요._'}
`;
    this.blackboard.writeReport(report);
    this.broadcast('report', { report });
    this.system(
      `📦 ${consensus.kind === 'unresolved' ? '미합의 상태로 종료' : '납품 완료'} — 최종 보고서를 \`.agency/report.md\` 에 저장했습니다. 오른쪽 **보고서** 탭에서 실행 방법을 확인하세요.`,
      { final: true },
    );
  }
}
