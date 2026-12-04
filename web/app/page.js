'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAgency } from '../lib/useAgency';
import ChatPanel from '../components/ChatPanel';
import Sidebar from '../components/Sidebar';
import FilePanel from '../components/FilePanel';
import { WorkspaceLocation } from '../components/ui';
import ProjectDialog, { ProjectButton } from '../components/ProjectDialog';

const PHASES = [
  { n: 1, label: '역할 분담' },
  { n: 2, label: '실무 수행' },
  { n: 3, label: '교차 검증' },
  { n: 4, label: '최종 납품' },
];

const STATUS = {
  idle: { label: '대기 중', cls: 'text-ink-3 border-line-strong' },
  running: { label: '진행 중', cls: 'text-gemini border-gemini/40 bg-gemini/10' },
  paused: { label: '일시정지', cls: 'text-warn border-warn/40 bg-warn/10' },
  completed: { label: '납품 완료', cls: 'text-ok border-ok/40 bg-ok/10' },
  unresolved: { label: '미합의 종료', cls: 'text-warn border-warn/40 bg-warn/10' },
  failed: { label: '실패', cls: 'text-bad border-bad/40 bg-bad/10' },
  stopped: { label: '중단됨', cls: 'text-ink-2 border-line-strong bg-white/5' },
  interrupted: { label: '중단됨 (서버 재시작)', cls: 'text-warn border-warn/40 bg-warn/10' },
};

function PhaseStepper({ state }) {
  const phase = state?.phase || 0;
  const finished = ['completed', 'unresolved'].includes(state?.status);
  return (
    <ol className="flex items-center gap-1" aria-label="진행 단계">
      {PHASES.map((p, i) => {
        const done = finished || phase > p.n;
        const current = !finished && phase === p.n;
        return (
          <li key={p.n} className="flex items-center gap-1" aria-current={current ? 'step' : undefined}>
            {i > 0 && <span className={`h-px w-3 sm:w-5 ${done || current ? 'bg-ink-3' : 'bg-line'}`} />}
            <span
              className={`flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs whitespace-nowrap ${
                current ? 'border-gemini/50 bg-gemini/10 font-semibold text-ink' : done ? 'border-line-strong text-ink-2' : 'border-line text-ink-3'
              }`}
            >
              <span className={`tabular-nums ${done ? 'text-ok' : ''}`}>{done ? '✓' : p.n}</span>
              <span className={current ? '' : 'hidden xl:inline'}>{p.label}</span>
              {current && p.n === 1 && state.round > 0 && <span className="text-ink-3">R{state.round}</span>}
              {current && p.n === 3 && <span className="text-ink-3">{state.reviewLoop + 1}회차</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export default function Page() {
  const agency = useAgency();
  const { state, meta, connected, everConnected, error, clearError, send, report } = agency;
  const [view, setView] = useState('chat'); // 좁은 화면에서 보여 줄 패널
  const [tab, setTab] = useState('files');
  const [selected, setSelected] = useState(null);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const closeProjects = useCallback(() => setProjectsOpen(false), []);

  // 메뉴 막대 앱의 "새 프로젝트…" 는 /?new=1 로 연다
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('new')) {
      setProjectsOpen(true);
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  const names = useMemo(() => Object.fromEntries((meta?.agents || []).map((a) => [a.id, a.name])), [meta]);
  const status = STATUS[state?.status] || STATUS.idle;
  const busy = state?.status === 'running' || state?.status === 'paused';

  // 새 실행이 시작되면 선택 초기화 (아래 보고서 effect 보다 먼저 선언해, 첫 로드 때 보고서 탭이 이기게 한다)
  useEffect(() => {
    setSelected(null);
    setTab('files');
  }, [state?.runId]);
  // 보고서가 도착하면 보고서 탭을 연다
  useEffect(() => {
    if (report && ['completed', 'unresolved'].includes(state?.status)) setTab('report');
  }, [report, state?.status, state?.runId]);
  useEffect(() => {
    if (!error) return undefined;
    const t = setTimeout(clearError, 6000);
    return () => clearTimeout(t);
  }, [error, clearError]);

  const openFile = (p) => {
    setSelected(p);
    setTab('files');
    setView('files');
  };

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-panel px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <span className="flex" aria-hidden="true">
            <span className="size-3 rounded-full bg-claude" />
            <span className="-ml-1 size-3 rounded-full bg-gpt" />
            <span className="-ml-1 size-3 rounded-full bg-gemini" />
          </span>
          <h1 className="font-semibold tracking-tight">Trinity Agency</h1>
          <ProjectButton project={meta?.project} onClick={() => setProjectsOpen(true)} />
        </div>
        <p className="order-last min-w-0 basis-full truncate text-[13px] text-ink-2 md:order-none md:basis-0 md:flex-1" title={state?.goal || ''}>
          {state?.goal ? (
            <>
              <span className="mr-1.5 font-mono text-xs text-user">/goal</span>
              {state.goal}
            </>
          ) : (
            <span className="text-ink-3">Claude · GPT · Gemini 자율 협업 플랫폼</span>
          )}
        </p>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
          <WorkspaceLocation path={meta?.workspace} fileManager={meta?.fileManager} variant="compact" />
          <PhaseStepper state={state} />
          <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${status.cls}`}>{status.label}</span>
          {busy && (
            <div className="flex gap-1.5">
              {state.status === 'running' ? (
                <button type="button" onClick={() => send('/pause')} className="rounded-md border border-line-strong px-2 py-0.5 text-xs hover:bg-hover">
                  일시정지
                </button>
              ) : (
                <button type="button" onClick={() => send('/resume')} className="rounded-md border border-ok/50 px-2 py-0.5 text-xs text-ok hover:bg-ok/10">
                  재개
                </button>
              )}
              <button type="button" onClick={() => send('/stop')} className="rounded-md border border-bad/50 px-2 py-0.5 text-xs text-bad hover:bg-bad/10">
                중단
              </button>
            </div>
          )}
          <span
            className={`size-2 rounded-full ${connected ? 'bg-ok' : 'bg-bad'}`}
            role="status"
            aria-label={connected ? '서버 연결됨' : '서버 연결 끊김'}
            title={connected ? '서버 연결됨' : '서버 연결 끊김'}
          />
        </div>
      </header>

      {!connected && (
        <div className="shrink-0 border-b border-bad/30 bg-bad/10 px-4 py-1.5 text-center text-xs text-bad" role="alert">
          {everConnected ? '서버와의 연결이 끊겼습니다. 다시 연결하는 중…' : '서버에 연결하는 중… (프로젝트 루트에서 npm start 로 서버를 실행하세요)'}
        </div>
      )}

      <nav className="flex shrink-0 border-b border-line bg-panel lg:hidden" aria-label="패널 전환">
        {[
          ['team', '팀 · 진행'],
          ['chat', '채팅'],
          ['files', '파일 · 보고서'],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setView(id)}
            aria-pressed={view === id}
            className={`flex-1 py-2 text-[13px] font-medium ${view === id ? 'border-b-2 border-ink text-ink' : 'text-ink-3'}`}
          >
            {label}
          </button>
        ))}
      </nav>

      <main className="flex min-h-0 flex-1">
        <div className={`${view === 'team' ? 'flex' : 'hidden'} min-h-0 w-full border-line lg:flex lg:w-72 lg:shrink-0 lg:border-r`}>
          <Sidebar agency={agency} names={names} />
        </div>
        <div className={`${view === 'chat' ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-1 lg:flex`}>
          <ChatPanel agency={agency} names={names} onOpenFile={openFile} onNewProject={() => setProjectsOpen(true)} />
        </div>
        <div className={`${view === 'files' ? 'flex' : 'hidden'} min-h-0 w-full border-line lg:flex lg:w-[440px] lg:shrink-0 lg:border-l xl:w-[500px]`}>
          <FilePanel agency={agency} names={names} tab={tab} setTab={setTab} selected={selected} setSelected={setSelected} />
        </div>
      </main>

      <ProjectDialog open={projectsOpen} onClose={closeProjects} busy={busy} currentGoal={state?.goal} />

      {error && (
        <div role="alert" className="fixed bottom-24 left-1/2 z-10 max-w-[90vw] -translate-x-1/2 rounded-lg border border-bad/40 bg-[#2a1518] px-4 py-2 text-[13px] text-bad shadow-xl">
          {error.text}
          <button type="button" onClick={clearError} className="ml-3 text-ink-3 hover:text-ink" aria-label="닫기">
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
