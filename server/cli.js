// CLI 래퍼 — 각 모델의 CLI 를 비대화형 서브프로세스로 호출하고 stdout 을 실시간 중계한다.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripAnsi } from './protocol.js';
import { createMockBackend } from './mock.js';
import { AGY_GROUP_LABEL, agyGroupOf, agyUsage, pickAgyModel } from './agy.js';

const IS_WIN = process.platform === 'win32';

// 프로세스를 만들 수 없는 시스템 상태 (CLI 문제가 아니므로 다른 CLI 로 넘겨도 똑같이 실패한다)
const SYSTEM_SPAWN_ERRORS = new Set(['EBADF', 'EMFILE', 'ENFILE', 'EAGAIN', 'ENOMEM']);

function spawnFailure(command, e) {
  if (SYSTEM_SPAWN_ERRORS.has(e?.code)) {
    return {
      ok: false,
      text: '',
      systemError: true,
      error: `${command} 를 실행하지 못했습니다 (${e.code}): 서버가 열 수 있는 파일·프로세스 수가 바닥났습니다. 서버를 다시 시작하세요 (메뉴 막대 → 재시작).`,
    };
  }
  return { ok: false, text: '', error: `${command} 실행 실패: ${e?.code || e?.message}` };
}

/** PATH 에서 실행 파일을 찾는다 (Windows 는 PATHEXT 고려). 없으면 null. */
export function which(command, env = process.env) {
  if (!command) return null;
  const hasDir = command.includes('/') || command.includes('\\');
  const exts = IS_WIN ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  const dirs = hasDir ? [''] : (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  // Windows 에서는 확장자 있는 파일을 우선한다 (확장자 없는 셸 스크립트는 직접 실행 불가)
  const order = IS_WIN ? [...exts.slice(1), ''] : exts;
  for (const dir of dirs) {
    for (const ext of order) {
      const full = hasDir ? command + ext : path.join(dir, command + ext);
      try {
        if (fs.statSync(full).isFile()) {
          if (IS_WIN && !path.extname(full)) continue;
          return full;
        }
      } catch {
        /* 다음 후보 */
      }
    }
  }
  return null;
}

function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (IS_WIN) {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } catch {
      /* 이미 종료됨 */
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        /* 이미 종료됨 */
      }
    }
  }
}

function describeToolUse(block, cwd) {
  const input = block.input || {};
  let target =
    input.file_path || input.path || input.pattern || input.command || input.url || input.description || '';
  // 워크스페이스 안의 절대 경로는 상대 경로로 줄여 보여 준다
  const filePath = input.file_path || input.path;
  if (cwd && filePath && path.isAbsolute(String(filePath))) {
    const rel = path.relative(cwd, String(filePath));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) target = rel.split(path.sep).join('/');
  }
  const short = String(target).replace(/\s+/g, ' ').slice(0, 120);
  return `🔧 ${block.name}${short ? ` · ${short}` : ''}`;
}

/** `claude -p --output-format stream-json` 의 줄 단위 JSON 이벤트를 해석한다. */
export function createClaudeStreamParser({ onChunk, onActivity, cwd }) {
  let buffer = '';
  let streamedAny = false;
  let needSeparator = false;
  const assistantTexts = [];
  let result = null;
  let isError = false;
  const stray = [];

  const handle = (line) => {
    if (!line.trim()) return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      stray.push(line); // JSON 이 아닌 줄(경고 등)은 따로 모아 둔다
      return;
    }
    if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (ev.parent_tool_use_id) return; // 서브에이전트의 스트림은 중계하지 않는다
      if (e.type === 'message_start' && streamedAny) needSeparator = true;
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
        if (needSeparator) {
          onChunk?.('\n\n');
          needSeparator = false;
        }
        streamedAny = true;
        onChunk?.(e.delta.text);
      }
    } else if (ev.type === 'assistant') {
      if (ev.parent_tool_use_id) return;
      for (const block of ev.message?.content || []) {
        if (block.type === 'text' && block.text) assistantTexts.push(block.text);
        if (block.type === 'tool_use') onActivity?.(describeToolUse(block, cwd));
      }
    } else if (ev.type === 'result') {
      if (typeof ev.result === 'string') result = ev.result;
      isError = Boolean(ev.is_error);
    }
  };

  return {
    push(data) {
      buffer += data;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    },
    finish() {
      if (buffer.trim()) handle(buffer);
      buffer = '';
      const joined = assistantTexts.join('\n\n');
      // 최종 result 는 마지막 메시지뿐이다. 프로토콜 태그가 앞선 메시지에만 있으면 전체를 쓴다.
      const hasTag = (t) => /\[(CHAT|TASK_CLAIM|PLAN|REVIEW|REPORT|GOAL|FILE_EDIT|STATUS)\b/.test(t || '');
      let text = result ?? joined;
      if (!hasTag(result) && hasTag(joined)) text = joined;
      if (!text && stray.length) text = stray.join('\n');
      return { text: text || '', isError };
    },
  };
}

function createTextParser({ onChunk }) {
  let all = '';
  return {
    push(data) {
      all += data;
      const clean = stripAnsi(data);
      if (clean) onChunk?.(clean);
    },
    finish() {
      return { text: stripAnsi(all), isError: false };
    },
  };
}

/**
 * CLI 1회 호출.
 * @returns {Promise<{ok:boolean, text:string, error?:string, code?:number}>}
 */
/**
 * 작업 디렉토리를 CLI 에 "추가 허용 디렉토리"로 알리는 인자.
 * macOS 의 일부 동기화 폴더(Google Drive 등)는 한글 경로를 NFD(자모 분리형)로 돌려주는데,
 * 모델이 프롬프트에 쓰는 경로는 NFC 라서 CLI 의 권한 검사가 "작업 폴더 밖"으로 판단한다.
 * 두 정규화 형태를 모두 허용해 이 불일치를 없앤다.
 */
export function addDirArgs(flag, cwd) {
  if (!flag || !cwd) return [];
  const forms = [...new Set([cwd, cwd.normalize('NFC'), cwd.normalize('NFD')])];
  return forms.flatMap((d) => [flag, d]);
}

export function runCli(spec, { prompt, cwd, signal, timeoutMs = 900000, onChunk, onActivity, env = process.env }) {
  return new Promise((resolve) => {
    const usesArgPrompt = spec.prompt === 'arg';
    const args = [...spec.args, ...addDirArgs(spec.addDirFlag, cwd), ...(spec.argsTail || [])].map((a) =>
      a === '{prompt}' ? prompt : a,
    );
    const isBatch = IS_WIN && /\.(cmd|bat)$/i.test(spec.resolved);
    if (isBatch && usesArgPrompt) {
      resolve({ ok: false, text: '', error: `${spec.command}: .cmd 래퍼에는 인자 프롬프트를 안전하게 전달할 수 없습니다. prompt:"stdin" 을 사용하세요.` });
      return;
    }

    const childEnv = { ...env, NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', CI: '1' };
    let child;
    try {
      child = isBatch
        ? // .cmd/.bat 은 셸을 거쳐야 실행된다. 인자는 설정 파일의 고정 플래그뿐이며 프롬프트는 stdin 으로만 전달한다.
          spawn(`"${spec.resolved}"`, args, { cwd, env: childEnv, shell: true, windowsHide: true })
        : spawn(spec.resolved, args, { cwd, env: childEnv, windowsHide: true, detached: !IS_WIN });
    } catch (e) {
      resolve(spawnFailure(spec.command, e));
      return;
    }

    const parser =
      spec.parser === 'claude-stream-json'
        ? createClaudeStreamParser({ onChunk, onActivity, cwd })
        : createTextParser({ onChunk });
    let stderr = '';
    let settled = false;
    let reason = null;
    let spawnError = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const { text, isError } = parser.finish();
      const errTail = stripAnsi(stderr).trim().split('\n').slice(-12).join('\n');
      if (spawnError) return resolve(spawnFailure(spec.command, spawnError));
      if (reason) return resolve({ ok: false, text, error: reason, code });
      if (code !== 0 || isError) {
        return resolve({
          ok: false,
          text,
          code,
          error: `${spec.command} 가 오류로 종료되었습니다 (exit ${code})${errTail ? `\n${errTail}` : text ? `\n${text.slice(0, 600)}` : ''}`,
        });
      }
      if (!text.trim()) {
        return resolve({ ok: false, text, code, error: `${spec.command} 가 빈 응답을 반환했습니다${errTail ? `\n${errTail}` : ''}` });
      }
      resolve({ ok: true, text, code });
    };

    const onAbort = () => {
      reason = '중단되었습니다';
      killTree(child);
    };
    const timer = setTimeout(() => {
      reason = `제한 시간(${Math.round(timeoutMs / 1000)}초)을 초과했습니다`;
      killTree(child);
    }, timeoutMs);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => parser.push(d));
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
      // stderr 는 진행 로그로만 중계한다 (최종 응답에는 포함하지 않음)
      const line = stripAnsi(d).trim().split('\n').pop();
      if (line) onActivity?.(line.slice(0, 200));
    });
    child.on('error', (e) => {
      if (!reason) spawnError = e;
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));

    child.stdin.on('error', () => {}); // 프로세스가 먼저 죽으면 EPIPE
    if (!usesArgPrompt) child.stdin.write(prompt);
    child.stdin.end();
  });
}

function buildSpec(candidate, resolved, profile, model = candidate.model || null) {
  const modelArgs = model ? [candidate.modelFlag || '--model', model] : [];
  return {
    command: candidate.command,
    resolved,
    model,
    multiModel: candidate.multiModel || null,
    args: [...(candidate.args || []), ...modelArgs, ...(candidate.profiles?.[profile] || [])],
    argsTail: [...(candidate.argsTail || [])], // 위치 인자(예: stdin 을 뜻하는 '-')는 항상 맨 뒤
    addDirFlag: candidate.addDirFlag || null,
    prompt: candidate.prompt || 'stdin',
    parser: candidate.parser || 'text',
    agentic: candidate.agentic !== false,
  };
}

function cliBackend(spec, extra = {}) {
  const agy = spec.multiModel === 'agy';
  const group = agy ? agyGroupOf(spec.model) : null;
  return {
    kind: 'cli',
    id: `${spec.resolved}|${spec.model || ''}`,
    command: spec.command,
    path: spec.resolved,
    model: spec.model,
    display: spec.model ? `${spec.command} · ${spec.model}` : spec.command,
    agentic: spec.agentic,
    // agy 는 모델 묶음(Gemini / Claude·GPT)마다 사용 한도가 따로다
    ...(agy
      ? {
          quotaKey: `${spec.resolved}#${group}`,
          quotaLabel: `${spec.command} (${AGY_GROUP_LABEL[group]})`,
          quotaGroup: group,
          probeQuota: () => agyUsage(spec.resolved),
        }
      : {}),
    ...extra,
    run: (req) => runCli(spec, req),
  };
}

/**
 * 각 좌석(claude/gpt/gemini)에 실제로 사용할 백엔드를 결정한다.
 * 설치된 CLI → 없으면 config.fallback 에 따라 대행/mock/제외.
 * 같은 좌석에 설치된 나머지 후보 CLI 는 `alternates` 로 보관해, 주 CLI 가 사용 한도에 걸리면 먼저 투입한다.
 */
export function resolveBackends(config, { env = process.env, agyModels = null } = {}) {
  const backends = {};
  const missing = [];
  // agy 처럼 여러 회사 모델을 돌릴 수 있는 CLI — 각 좌석에 "같은 회사 모델로 돌리는 agy" 후보를 덧붙인다
  let multi = null;
  for (const agent of Object.values(config.agents)) {
    for (const c of agent.candidates || []) {
      if (!multi && c.multiModel) {
        const resolved = which(c.command, env);
        if (resolved) multi = { candidate: c, resolved };
      }
    }
  }
  for (const [id, agent] of Object.entries(config.agents)) {
    if (config.forceMock) {
      backends[id] = createMockBackend(id);
      continue;
    }
    const found = [];
    const seen = new Set();
    const push = (candidate, resolved, model) => {
      const b = cliBackend(buildSpec(candidate, resolved, config.permissionProfile, model));
      if (seen.has(b.id)) return;
      seen.add(b.id);
      found.push(b);
    };
    for (const candidate of agent.candidates || []) {
      const resolved = which(candidate.command, env);
      if (resolved) push(candidate, resolved);
    }
    const model = multi && pickAgyModel(agyModels, id, config.agyModels?.[id] ?? false);
    if (model) push(multi.candidate, multi.resolved, model);
    if (found.length) backends[id] = { ...found[0], alternates: found.slice(1) };
    else missing.push(id);
  }

  const available = Object.entries(backends).filter(([, b]) => b.kind === 'cli');
  for (const id of missing) {
    const tried = (config.agents[id].candidates || []).map((c) => c.command).join(', ');
    if (config.fallback === 'substitute' && available.length) {
      // 에이전트형(파일 접근 가능) CLI 를 우선해 대행시킨다
      const [subId, sub] = available.find(([, b]) => b.agentic) || available[0];
      backends[id] = {
        ...sub,
        substituteFor: id,
        substitutedBy: subId,
        note: `${tried} CLI 미설치 → ${config.agents[subId].name} CLI(${sub.command})가 대행`,
      };
    } else if (config.fallback === 'skip') {
      backends[id] = { kind: 'none', note: `${tried} CLI 미설치 → 팀에서 제외`, run: async () => ({ ok: false, text: '', error: 'CLI 미설치' }) };
    } else {
      backends[id] = { ...createMockBackend(id), note: `${tried} CLI 미설치 → mock 에이전트 사용` };
    }
  }
  return backends;
}

export function describeBackends(config, backends) {
  return Object.entries(config.agents).map(([id, agent]) => {
    const b = backends[id] || { kind: 'none' };
    return {
      id,
      name: agent.name,
      vendor: agent.vendor,
      kind: b.kind,
      command: b.command || null,
      model: b.model || null,
      quotaKey: b.quotaKey || b.path || b.command || null,
      display: b.display || b.command || null,
      alternates: (b.alternates || []).map((x) => x.display || x.command),
      agentic: Boolean(b.agentic),
      substitutedBy: b.substitutedBy || null,
      note: b.note || null,
    };
  });
}
