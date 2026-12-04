'use client';

// 실시간 협업 채팅방 — 에이전트 발언, 스트리밍 중인 턴, 파일 변경, 입력창
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { agentColor, httpBase } from '../lib/useAgency';
import { Avatar, DiffView, Elapsed, Markdown, MODE_LABEL, StatusBadge, WorkspaceLocation, clock } from './ui';

/** 대행/백업/세션 표시 배지 */
function BackendBadges({ via, backup, session }) {
  return (
    <>
      {session && (
        <span className="rounded border border-line-strong px-1 font-mono text-[10px] text-ink-2" title={`이 모델의 병렬 세션 #${session}`}>
          #{session}
        </span>
      )}
      {via && (
        <span
          className={`rounded border px-1 text-[10px] ${backup ? 'border-warn/50 text-warn' : 'border-line-strong text-ink-3'}`}
          title={backup ? '이 좌석의 CLI 가 사용 한도에 도달해 다른 CLI 가 이어받았습니다' : '전용 CLI 가 없어 다른 백엔드가 이 좌석을 맡고 있습니다'}
        >
          {backup ? `⛽ ${via} 백업` : via === 'mock' ? 'mock' : `${via} 대행`}
        </span>
      )}
    </>
  );
}

const EXAMPLES = [
  '반응형 포모도로 타이머 웹앱 만들어줘',
  '마크다운으로 메모를 쓰고 로컬에 저장하는 단일 페이지 앱 만들어줘',
  'CSV 파일을 읽어 요약 통계를 출력하는 Node.js CLI 도구를 테스트와 함께 만들어줘',
];

function parsePlanJson(text) {
  const fence = text.match(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/i);
  const candidates = [fence?.[1], text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)].filter(Boolean);
  for (const c of candidates) {
    try {
      const v = JSON.parse(c.replace(/,\s*([}\]])/g, '$1'));
      if (v && Array.isArray(v.tasks)) return v;
    } catch {
      /* 다음 후보 */
    }
  }
  return null;
}

function PlanCard({ text, names }) {
  const plan = useMemo(() => parsePlanJson(text), [text]);
  if (!plan) return <Markdown>{text}</Markdown>;
  return (
    <div>
      {plan.summary && <p className="mb-2 text-ink-2">{plan.summary}</p>}
      <ul className="space-y-1.5">
        {plan.tasks.map((t, i) => {
          const owner = String(t.owner || '').toLowerCase();
          return (
            <li key={t.id || i} className="flex items-start gap-2">
              <span className="mt-0.5 shrink-0 rounded bg-white/5 px-1.5 font-mono text-[11px] text-ink-3">{t.id || `T${i + 1}`}</span>
              <span className="min-w-0 flex-1">
                <span className="font-medium">{t.title}</span>
                {Array.isArray(t.files) && t.files.length > 0 && (
                  <span className="ml-1.5 font-mono text-[11px] text-ink-3">{t.files.join(', ')}</span>
                )}
              </span>
              <span className="shrink-0 text-xs font-semibold" style={{ color: agentColor(owner) }}>
                {names[owner] || t.owner || '미정'}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const BLOCK_FRAME = {
  task_claim: { label: '맡겠습니다', cls: 'border-gemini/30 bg-gemini/5', labelCls: 'text-gemini' },
  plan: { label: '역할 분담안', cls: 'border-user/30 bg-user/5', labelCls: 'text-user' },
  review: { label: '리뷰', cls: 'border-warn/30 bg-warn/5', labelCls: 'text-warn' },
  report: { label: '최종 보고서', cls: 'border-ok/30 bg-ok/5', labelCls: 'text-ok' },
  goal: { label: '📝 발주서 초안', cls: 'border-user/40 bg-user/5', labelCls: 'text-user' },
};

/** 기획 대화에서 나온 발주서 초안 — 그대로 발주하거나, 새 폴더에서 시작하거나, 입력창에서 고쳐 쓴다 */
function GoalActions({ text, actions }) {
  if (!actions) return null;
  const { busy, onSend, onEdit } = actions;
  const btn = 'rounded-md px-2.5 py-1 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50';
  return (
    <div className="mt-2.5 flex flex-wrap gap-2">
      <button type="button" disabled={busy} onClick={() => onSend(`/goal ${text}`)} className={`${btn} bg-ink text-bg hover:bg-white`}>
        ▶ 이 목표로 발주
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => onSend(`/new ${text}`)}
        className={`${btn} border border-line-strong text-ink hover:bg-hover`}
        title="결과물이 섞이지 않게 새 프로젝트 폴더를 만들어 거기서 시작합니다"
      >
        📂 새 폴더에서 발주
      </button>
      <button type="button" onClick={() => onEdit(`/goal ${text}`)} className={`${btn} text-ink-2 hover:text-ink`}>
        ✏ 고쳐서 발주
      </button>
    </div>
  );
}

function Block({ block, names, onOpenFile, goalActions }) {
  if (block.type === 'file_edit') {
    return (
      <button
        type="button"
        onClick={() => block.applied && onOpenFile(block.path)}
        disabled={!block.applied}
        title={block.error || '파일 열기'}
        className={`flex max-w-full items-center gap-2 rounded-md border px-2.5 py-1 text-left font-mono text-xs ${
          block.applied ? 'border-line-strong bg-raised hover:bg-hover' : 'cursor-not-allowed border-bad/40 bg-bad/10 text-bad'
        }`}
      >
        <span aria-hidden="true">{block.applied ? '📝' : '⛔'}</span>
        <span className="truncate">{block.path}</span>
        {block.applied ? (
          <span className="shrink-0 text-ink-3">{block.bytes?.toLocaleString()} B</span>
        ) : (
          <span className="shrink-0 font-sans">{block.error ? '거부됨' : '미적용'}</span>
        )}
      </button>
    );
  }
  const frame = BLOCK_FRAME[block.type];
  if (!frame) return <Markdown>{block.text}</Markdown>;
  return (
    <div className={`rounded-lg border px-3 py-2 ${frame.cls}`}>
      <div className={`mb-1 text-[11px] font-semibold tracking-wide ${frame.labelCls}`}>{frame.label}</div>
      {block.type === 'plan' ? <PlanCard text={block.text} names={names} /> : <Markdown>{block.text}</Markdown>}
      {block.type === 'goal' && <GoalActions text={block.text.replace(/^```\w*\n?|\n?```$/g, '').trim()} actions={goalActions} />}
    </div>
  );
}

function AgentMessage({ msg, names, onOpenFile, goalActions }) {
  const color = agentColor(msg.agent);
  return (
    <article className="flex gap-3 px-4 py-2.5 hover:bg-white/[0.02]">
      <Avatar id={msg.agent} name={names[msg.agent]} />
      <div className="min-w-0 flex-1">
        <header className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-semibold" style={{ color }}>
            {names[msg.agent] || msg.agent}
          </span>
          <BackendBadges via={msg.via} backup={msg.backup} session={msg.session} />
          <span className="text-[11px] text-ink-3">
            {MODE_LABEL[msg.mode] || msg.mode}
            {msg.taskId ? ` · ${msg.taskId}` : ''}
            {msg.mode === 'negotiate' && msg.round ? ` · ${msg.round}라운드` : ''}
            {msg.mode === 'review' && msg.loop != null ? ` · ${msg.loop + 1}회차` : ''}
          </span>
          <time className="text-[11px] tabular-nums text-ink-3">{clock(msg.ts)}</time>
        </header>
        <div className="space-y-2">
          {(msg.blocks || []).map((b, i) => (
            <Block key={i} block={b} names={names} onOpenFile={onOpenFile} goalActions={goalActions} />
          ))}
          {msg.status && <StatusBadge status={msg.status} />}
        </div>
      </div>
    </article>
  );
}

function FileMessage({ msg, names, onOpenFile }) {
  const [open, setOpen] = useState(false);
  const verb = { add: '생성', change: '수정', unlink: '삭제' }[msg.change] || msg.change;
  return (
    <div className="px-4 py-1 pl-[60px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-2">
        <span aria-hidden="true">{msg.change === 'unlink' ? '🗑' : '📄'}</span>
        {msg.by && (
          <span className="font-semibold" style={{ color: agentColor(msg.by) }}>
            {names[msg.by] || msg.by}
          </span>
        )}
        <span>{verb}</span>
        <button
          type="button"
          className="max-w-full truncate font-mono text-ink hover:underline disabled:no-underline"
          onClick={() => onOpenFile(msg.path)}
          disabled={msg.change === 'unlink'}
        >
          {msg.path}
        </button>
        {!msg.binary && (
          <span className="font-mono tabular-nums">
            <span className="text-ok">+{msg.added}</span> <span className="text-bad">−{msg.removed}</span>
          </span>
        )}
        {msg.diff && (
          <button type="button" className="text-ink-3 hover:text-ink" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? 'diff 접기' : 'diff 보기'}
          </button>
        )}
        <time className="tabular-nums text-ink-3">{clock(msg.ts)}</time>
      </div>
      {open && (
        <div className="mt-1.5 max-h-80 overflow-auto rounded-lg border border-line bg-[#0a0c12] py-1.5">
          <DiffView diff={msg.diff} />
        </div>
      )}
    </div>
  );
}

function SystemMessage({ msg, meta }) {
  if (msg.divider) {
    return (
      <div className="flex items-center gap-3 px-4 py-3" role="separator">
        <span className="h-px flex-1 bg-line" />
        <span className="text-xs font-semibold tracking-wide text-ink-2">{msg.text.replace(/━/g, '').trim()}</span>
        <span className="h-px flex-1 bg-line" />
      </div>
    );
  }
  const bad = msg.level === 'error';
  const warn = msg.level === 'warn';
  return (
    <div className="px-4 py-1.5 pl-[60px]">
      <div
        className={`rounded-lg border px-3 py-2 text-[13px] ${
          bad
            ? 'border-bad/30 bg-bad/5'
            : warn
              ? 'border-warn/40 bg-warn/5'
              : msg.final || msg.planFinal
                ? 'border-ok/30 bg-ok/5'
                : 'border-line bg-panel text-ink-2'
        }`}
      >
        <Markdown>{msg.text}</Markdown>
        {msg.workspace && <WorkspaceLocation path={msg.workspace} fileManager={meta?.fileManager} variant="inline" />}
      </div>
    </div>
  );
}

function UserMessage({ msg }) {
  return (
    <article className="flex gap-3 px-4 py-2.5">
      <Avatar id="user" />
      <div className="min-w-0 flex-1">
        <header className="mb-1 flex items-center gap-2">
          <span className="font-semibold text-user">발주자 (나)</span>
          {msg.isGoal && <span className="rounded bg-user/15 px-1.5 text-[10px] font-semibold text-user">발주</span>}
          {msg.brief && <span className="rounded border border-line-strong px-1.5 text-[10px] text-ink-3">기획 대화</span>}
          <time className="text-[11px] tabular-nums text-ink-3">{clock(msg.ts)}</time>
        </header>
        <p className="whitespace-pre-wrap">{msg.text}</p>
      </div>
    </article>
  );
}

function LiveTurn({ turn, names }) {
  const color = agentColor(turn.agentId);
  const boxRef = useRef(null);
  useEffect(() => {
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turn.text]);
  const lastActivity = turn.activity[turn.activity.length - 1];
  return (
    <article className="flex gap-3 px-4 py-2.5" aria-live="off">
      <span style={{ color }}>
        <Avatar id={turn.agentId} name={names[turn.agentId]} live />
      </span>
      <div className="min-w-0 flex-1">
        <header className="mb-1 flex flex-wrap items-center gap-2">
          <span className="font-semibold" style={{ color }}>
            {names[turn.agentId] || turn.agentId}
          </span>
          <BackendBadges via={turn.via} backup={Boolean(turn.via)} session={turn.session} />
          <span className="text-[11px] text-ink-2">
            {MODE_LABEL[turn.mode] || turn.mode}
            {turn.taskId ? ` · ${turn.taskId}` : ''} 중… <Elapsed since={turn.startedAt} />
          </span>
        </header>
        {turn.text ? (
          <pre
            ref={boxRef}
            className="caret max-h-56 overflow-y-auto rounded-lg border border-line bg-panel px-3 py-2 font-sans text-[13px] whitespace-pre-wrap text-ink-2"
          >
            {turn.text.length > 6000 ? `…${turn.text.slice(-6000)}` : turn.text}
          </pre>
        ) : (
          <p className="caret text-[13px] text-ink-3">{lastActivity ? '' : '생각하는 중'}</p>
        )}
        {lastActivity && <p className="mt-1 truncate font-mono text-[11px] text-ink-3">{lastActivity}</p>}
      </div>
    </article>
  );
}

function Welcome({ meta, onPick, disabled }) {
  return (
    <div className="mx-auto flex max-w-xl flex-col items-start gap-5 px-6 py-12">
      <div>
        <h2 className="text-xl font-semibold text-balance">세 모델에게 프로젝트를 맡겨 보세요</h2>
        <p className="mt-2 text-ink-2">
          <code className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[13px]">/goal 목표</code> 로 발주하면 Claude · GPT · Gemini 가 스스로
          역할을 나누고, 워크스페이스에 파일을 만들고, 서로의 결과물을 리뷰해 합의에 이를 때까지 일합니다. 진행 중 언제든 메시지를 보내
          끼어들 수 있습니다.
        </p>
        <p className="mt-2 text-ink-2">
          아직 무엇을 만들지 정하지 않았다면 <b className="text-ink">그냥 말을 걸어 보세요.</b> 기획 담당이 질문하며 요구사항을 정리해 발주서
          초안을 만들어 드리고, 버튼 하나로 발주할 수 있습니다.
        </p>
      </div>
      <div className="w-full">
        <p className="mb-2 text-xs font-semibold text-ink-3">예시로 시작하기</p>
        <ul className="space-y-2">
          {EXAMPLES.map((ex) => (
            <li key={ex}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPick(`/goal ${ex}`)}
                className="w-full rounded-lg border border-line bg-panel px-3.5 py-2.5 text-left hover:border-line-strong hover:bg-raised disabled:opacity-50"
              >
                <span className="font-mono text-xs text-user">/goal</span> {ex}
              </button>
            </li>
          ))}
        </ul>
      </div>
      {meta?.agents?.some((a) => a.kind !== 'cli' || a.substitutedBy) && (
        <p className="rounded-lg border border-warn/30 bg-warn/5 px-3.5 py-2.5 text-[13px] text-ink-2">
          일부 좌석의 전용 CLI 가 설치되어 있지 않습니다. 왼쪽 <b className="text-ink">팀</b> 패널에서 각 좌석이 어떤 백엔드로 동작하는지 확인하세요.
        </p>
      )}
    </div>
  );
}

function Composer({ busy, paused, connected, onSend, draft, setDraft, finished, onNewProject, goalDraft, briefing }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draft]);

  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    if (onSend(text)) setDraft('');
  };
  const isCommand = draft.trimStart().startsWith('/');
  const placeholder = busy
    ? '팀 대화에 끼어들기… (다음 턴부터 모든 에이전트에게 최우선 지시로 전달됩니다)'
    : '무엇을 만들고 싶은지 편하게 말해 보세요 — 기획 담당과 대화하며 목표를 정리합니다 (바로 발주: /goal 목표)';

  return (
    <div className="border-t border-line bg-panel px-4 pt-3 pb-3">
      {!busy && goalDraft && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-user/40 bg-user/5 px-3 py-2 text-xs text-ink-2">
          <span className="min-w-0 flex-1 truncate" title={goalDraft}>
            📝 <b className="text-ink">발주서 초안</b> · {goalDraft.split('\n')[0]}
          </span>
          <button
            type="button"
            disabled={!connected}
            onClick={() => onSend('/goal')}
            className="shrink-0 rounded-md bg-ink px-2.5 py-1 text-xs font-semibold text-bg hover:bg-white disabled:opacity-50"
          >
            ▶ 이 목표로 발주
          </button>
        </div>
      )}
      {finished && onNewProject && !goalDraft && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-line bg-raised/50 px-3 py-2 text-xs text-ink-2">
          <span className="min-w-0 flex-1">
            이 프로젝트는 끝났습니다. 다른 걸 만들려면 새 프로젝트를 시작하세요. 같은 폴더에서 이어 하려면 <code className="font-mono text-user">/goal</code>.
          </span>
          <button
            type="button"
            onClick={onNewProject}
            className="shrink-0 rounded-md bg-ink px-2.5 py-1 text-xs font-semibold text-bg hover:bg-white"
          >
            📂 새 프로젝트 시작
          </button>
        </div>
      )}
      <div className="flex items-end gap-2 rounded-xl border border-line-strong bg-bg px-3 py-2 focus-within:border-gemini/60">
        <label htmlFor="composer" className="sr-only">
          메시지 입력
        </label>
        <textarea
          id="composer"
          ref={ref}
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={placeholder}
          className={`max-h-[180px] min-h-[24px] flex-1 resize-none bg-transparent leading-6 outline-none placeholder:text-ink-3 ${isCommand ? 'font-mono text-[13px]' : ''}`}
        />
        <button
          type="button"
          onClick={submit}
          disabled={!draft.trim() || !connected}
          className="shrink-0 rounded-lg bg-ink px-3 py-1 text-[13px] font-semibold text-bg hover:bg-white disabled:cursor-not-allowed disabled:bg-raised disabled:text-ink-3"
        >
          {isCommand || !busy ? '보내기' : '끼어들기'}
        </button>
      </div>
      <p className="mt-1.5 flex flex-wrap gap-x-3 text-[11px] text-ink-3">
        <span>Enter 전송 · Shift+Enter 줄바꿈</span>
        <span>
          {busy
            ? paused
              ? '/resume 재개 · /stop 중단'
              : '/pause 일시정지 · /stop 중단'
            : briefing
              ? '기획 담당이 답하는 중… · /stop 답변 중단'
              : '채팅으로 목표 정리 · /goal 이 폴더에서 발주 · /new 새 폴더에서 시작 · /help 도움말'}
        </span>
      </p>
    </div>
  );
}

const RUN_STATUS = {
  completed: { label: '납품 완료', cls: 'text-ok' },
  unresolved: { label: '미합의 종료', cls: 'text-warn' },
  failed: { label: '실패', cls: 'text-bad' },
  stopped: { label: '중단됨', cls: 'text-ink-3' },
  interrupted: { label: '중단됨', cls: 'text-ink-3' },
  running: { label: '진행 중', cls: 'text-warn' },
};
const when = (ts) =>
  ts ? new Date(ts).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

/** 이전 실행 기록 — 새 목표를 발주하면 그 전 대화는 .agency/runs/ 에 보관된다 */
function RunHistoryBar({ runs, viewing, onOpenRun, onBack, onRefresh }) {
  const [open, setOpen] = useState(false);
  const goalOf = (r) => (r.goal || '(목표 없음)').split('\n')[0];
  return (
    <div className="relative flex items-center gap-2 border-b border-line bg-panel/60 px-4 py-1.5 text-xs">
      {viewing ? (
        <>
          <span className="min-w-0 flex-1 truncate text-ink-2">
            📜 <b className="text-ink">이전 실행 기록</b> (읽기 전용) · {goalOf({ goal: viewing.state?.goal || viewing.messages.find((m) => m.isGoal)?.text?.replace(/^\/goal\s*/, '') })}
            {viewing.state?.startedAt ? ` · ${when(Date.parse(viewing.state.startedAt))}` : ''}
          </span>
          <button type="button" onClick={onBack} className="shrink-0 rounded-md bg-ink px-2 py-0.5 font-semibold text-bg hover:bg-white">
            ← 현재 대화로
          </button>
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate text-ink-3">새 목표를 발주해도 이전 대화는 실행 기록에 보관됩니다</span>
      )}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
          onRefresh();
        }}
        className="shrink-0 rounded-md border border-line-strong px-2 py-0.5 text-ink-2 hover:bg-hover hover:text-ink"
      >
        📜 실행 기록 {runs.length}
      </button>
      {open && (
        <>
          <button type="button" aria-label="닫기" className="fixed inset-0 z-10 cursor-default" onClick={() => setOpen(false)} />
          <div className="absolute top-full right-4 z-20 mt-1 max-h-[60vh] w-[min(420px,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-line-strong bg-raised p-1 shadow-xl">
            {runs.length === 0 ? (
              <p className="px-3 py-2 text-ink-3">아직 보관된 실행이 없습니다.</p>
            ) : (
              <ul>
                {runs.map((r) => {
                  const st = RUN_STATUS[r.status] || { label: r.status || '기록', cls: 'text-ink-3' };
                  return (
                    <li key={r.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          onOpenRun(r.id);
                        }}
                        className={`w-full rounded-md px-3 py-2 text-left hover:bg-hover ${viewing?.id === r.id ? 'bg-hover' : ''}`}
                      >
                        <span className="line-clamp-2 text-[13px] text-ink">{goalOf(r)}</span>
                        <span className="mt-0.5 flex gap-2 text-[11px] text-ink-3">
                          <span>{when(r.startedAt)}</span>
                          <span className={st.cls}>{st.label}</span>
                          <span>메시지 {r.messages}개</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default function ChatPanel({ agency, names, onOpenFile, onNewProject }) {
  const { messages, live, state, meta, connected, send } = agency;
  const [draft, setDraft] = useState('');
  const scrollRef = useRef(null);
  const stick = useRef(true);
  const [unseen, setUnseen] = useState(false);
  const busy = state?.status === 'running' || state?.status === 'paused';

  // 이전 실행 기록 보기
  const [runs, setRuns] = useState([]);
  const [viewing, setViewing] = useState(null);
  const loadRuns = useCallback(async () => {
    try {
      const r = await fetch(`${httpBase()}/api/runs`);
      if (r.ok) setRuns((await r.json()).runs || []);
    } catch {
      /* 서버 연결 끊김 */
    }
  }, []);
  useEffect(() => {
    loadRuns();
    setViewing(null);
  }, [state?.runId, meta?.workspace, loadRuns]);
  const openRun = async (id) => {
    const r = await fetch(`${httpBase()}/api/runs/${encodeURIComponent(id)}`);
    if (!r.ok) return;
    setViewing(await r.json());
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      stick.current = false;
    });
  };
  const back = () => {
    setViewing(null);
    stick.current = true;
  };

  const liveTurns = viewing ? [] : Object.values(live);
  const shown = viewing ? viewing.messages : messages;
  const goalActions = { busy, onSend: send, onEdit: (t) => setDraft(t) };

  const onScroll = () => {
    const el = scrollRef.current;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (stick.current) setUnseen(false);
  };
  const liveSize = liveTurns.reduce((n, t) => n + t.text.length + t.activity.length, 0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else setUnseen(true);
  }, [shown.length, liveTurns.length, liveSize]);

  const toBottom = () => {
    const el = scrollRef.current;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setUnseen(false);
  };

  return (
    <section className="relative flex min-h-0 min-w-0 flex-1 flex-col" aria-label="팀 채팅">
      {(runs.length > 0 || viewing) && (
        <RunHistoryBar runs={runs} viewing={viewing} onOpenRun={openRun} onBack={back} onRefresh={loadRuns} />
      )}
      <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto py-2">
        {shown.length === 0 && liveTurns.length === 0 ? (
          <Welcome meta={meta} disabled={!connected} onPick={(t) => setDraft(t)} />
        ) : (
          <>
            {shown.map((m) => {
              if (m.kind === 'agent') return <AgentMessage key={m.id} msg={m} names={names} onOpenFile={onOpenFile} goalActions={goalActions} />;
              if (m.kind === 'file') return <FileMessage key={m.id} msg={m} names={names} onOpenFile={onOpenFile} />;
              if (m.kind === 'user') return <UserMessage key={m.id} msg={m} />;
              return <SystemMessage key={m.id} msg={m} meta={meta} />;
            })}
            {liveTurns.map((t) => (
              <LiveTurn key={t.turnId} turn={t} names={names} />
            ))}
            {!viewing && state?.status === 'paused' && liveTurns.length === 0 && (
              <p className="px-4 py-3 pl-[60px] text-[13px] text-warn">⏸ 일시정지됨 — 입력창에 /resume 을 보내면 이어서 진행합니다.</p>
            )}
          </>
        )}
      </div>
      {unseen && (
        <button
          type="button"
          onClick={toBottom}
          className="absolute bottom-28 left-1/2 -translate-x-1/2 rounded-full border border-line-strong bg-raised px-3 py-1 text-xs font-medium shadow-lg hover:bg-hover"
        >
          ↓ 새 메시지
        </button>
      )}
      <Composer
        busy={busy}
        paused={state?.status === 'paused'}
        connected={connected}
        onSend={send}
        draft={draft}
        setDraft={setDraft}
        finished={['completed', 'unresolved', 'failed', 'stopped', 'interrupted'].includes(state?.status)}
        onNewProject={onNewProject}
        goalDraft={state?.goalDraft || null}
        briefing={Object.values(live).some((t) => t.mode === 'brief')}
      />
    </section>
  );
}
