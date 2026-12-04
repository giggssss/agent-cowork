'use client';

// 왼쪽 패널 — 팀 구성, 역할 분담/Task 진행, 승인 현황, 파일 락
import { agentColor } from '../lib/useAgency';
import { Avatar, MODE_LABEL, StatusBadge, WorkspaceLocation } from './ui';

function hhmm(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function Section({ title, aside, children }) {
  return (
    <section className="border-b border-line px-4 py-3.5">
      <div className="mb-2.5 flex items-baseline justify-between gap-2">
        <h2 className="text-[11px] font-semibold tracking-wider text-ink-3 uppercase">{title}</h2>
        {aside && <span className="text-[11px] text-ink-3">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

function backendLabel(a) {
  if (a.kind === 'cli') return a.substitutedBy ? `${a.display || a.command} CLI 대행` : `${a.display || a.command} CLI`;
  if (a.kind === 'mock') return 'mock 에이전트';
  return '제외됨';
}

const TASK_ICON = {
  pending: { icon: '○', cls: 'text-ink-3', label: '대기' },
  running: { icon: '◐', cls: 'text-warn', label: '진행 중' },
  done: { icon: '●', cls: 'text-ok', label: '완료' },
  failed: { icon: '✕', cls: 'text-bad', label: '실패' },
};

export default function Sidebar({ agency, names }) {
  const { meta, state, plan, draftPlan, locks, live } = agency;
  const agents = meta?.agents || [];
  const liveByAgent = {};
  for (const t of Object.values(live)) (liveByAgent[t.agentId] ||= []).push(t);
  const now = Date.now();
  const quota = (state?.quota || []).filter((q) => q.until > now);
  const quotaOf = (a) => quota.find((q) => (q.key && a.quotaKey ? q.key === a.quotaKey : q.command === a.command));
  const shownPlan = plan || draftPlan;
  const tasks = plan ? state?.tasks?.length ? state.tasks : plan.tasks : draftPlan?.tasks || [];
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const approvals = state?.approvals || {};
  const showApprovals = (state?.phase || 0) >= 3;
  const limits = meta?.limits;

  return (
    <aside className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-panel" aria-label="팀과 진행 상황">
      <Section title="팀" aside={meta?.permissionProfile === 'full' ? '권한: full' : '권한: safe'}>
        <ul className="space-y-2.5">
          {agents.map((a) => {
            const turns = liveByAgent[a.id] || [];
            const turn = turns[0];
            const role = shownPlan?.roles?.[a.id];
            const degraded = a.kind !== 'cli' || a.substitutedBy;
            const limited = a.command ? quotaOf(a) : null;
            return (
              <li key={a.id} className={`flex gap-2.5 ${a.kind === 'none' ? 'opacity-45' : ''}`}>
                <span style={{ color: agentColor(a.id) }}>
                  <Avatar id={a.id} name={a.name} size={30} live={turns.length > 0} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold" style={{ color: agentColor(a.id) }}>
                      {a.name}
                    </span>
                    <span
                      className={`rounded border px-1 text-[10px] ${degraded ? 'border-warn/40 text-warn' : 'border-line-strong text-ink-3'}`}
                      title={[a.note || `${a.vendor} · ${backendLabel(a)}`, a.alternates?.length ? `한도 도달 시 먼저 투입: ${a.alternates.join(', ')}` : ''].filter(Boolean).join('\n')}
                    >
                      {backendLabel(a)}
                    </span>
                    {turns.length > 1 && (
                      <span className="rounded bg-raised px-1 text-[10px] text-ink-2" title="동시에 열린 CLI 세션 수">
                        세션 {turns.length}
                      </span>
                    )}
                  </div>
                  {limited && (
                    <p className="text-[11px] text-warn" title="이 CLI 가 사용 한도에 도달해, 그동안 다른 CLI 가 이 좌석의 턴을 대신 맡습니다">
                      ⛽ {limited.label && limited.label !== a.command ? `${limited.label} ` : ''}한도 도달 · {hhmm(limited.until)}
                      {limited.exact ? '' : '(추정)'}까지 {a.alternates?.length ? a.alternates[0] : '다른 CLI'} 가 백업
                    </p>
                  )}
                  {turns.length > 1 ? (
                    <ul className="text-xs text-ink-2">
                      {turns.map((t) => (
                        <li key={t.turnId} className="truncate">
                          {t.session ? <span className="mr-1 font-mono text-[10px] text-ink-3">#{t.session}</span> : null}
                          {MODE_LABEL[t.mode] || t.mode}
                          {t.taskId ? ` · ${t.taskId}` : ''} 중…{t.via ? ` (${t.via})` : ''}
                        </li>
                      ))}
                    </ul>
                  ) : turn ? (
                    <p className="truncate text-xs text-ink-2">
                      {MODE_LABEL[turn.mode] || turn.mode}
                      {turn.taskId ? ` · ${turn.taskId}` : ''} 중…{turn.via ? ` (${turn.via})` : ''}
                    </p>
                  ) : role ? (
                    <p className="line-clamp-2 text-xs text-ink-2" title={role}>
                      {role}
                    </p>
                  ) : (
                    <p className="text-xs text-ink-3">{a.kind === 'none' ? 'CLI 미설치' : '대기 중'}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {agents.some((a) => a.substitutedBy || a.kind === 'mock') && !meta?.mock && (
          <p className="mt-3 text-[11px] leading-relaxed text-ink-3">
            전용 CLI 가 없는 좌석은 설치된 CLI 가 대행합니다. <code className="font-mono">npm run doctor</code> 로 설치 방법을 확인하세요.
          </p>
        )}
        {meta?.mock && <p className="mt-3 text-[11px] leading-relaxed text-warn">데모(mock) 모드 — 실제 LLM 이 아닌 스크립트된 응답입니다.</p>}
      </Section>

      <Section
        title={plan ? '역할 분담 · Task' : draftPlan ? '분담안 (초안)' : '역할 분담 · Task'}
        aside={plan && tasks.length ? `${doneCount}/${tasks.length} 완료` : null}
      >
        {tasks.length === 0 ? (
          <p className="text-xs text-ink-3">
            {state?.phase === 1 ? '에이전트들이 역할을 논의하는 중입니다…' : '발주하면 에이전트들이 스스로 정한 분담표가 여기에 표시됩니다.'}
          </p>
        ) : (
          <ol className="space-y-2">
            {tasks.map((t) => {
              const st = TASK_ICON[t.status] || TASK_ICON.pending;
              return (
                <li key={t.id} className="flex gap-2">
                  <span className={`mt-px shrink-0 ${st.cls}`} title={st.label} aria-label={st.label}>
                    {st.icon}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="leading-snug">
                      <span className="mr-1.5 font-mono text-[11px] text-ink-3">{t.id}</span>
                      {t.title}
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px]">
                      <span className="font-semibold" style={{ color: agentColor(t.owner) }}>
                        {names[t.owner] || t.owner}
                        {t.status === 'running' && t.session && (meta?.limits?.sessionsPerAgent || 1) > 1 ? ` #${t.session}` : ''}
                      </span>
                      {t.files?.length > 0 && <span className="truncate font-mono text-ink-3">{t.files.join(', ')}</span>}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </Section>

      {showApprovals && (
        <Section title="납품 승인" aside={limits ? `수정 루프 ${state.reviewLoop}/${limits.maxRevisionLoops}` : null}>
          <ul className="space-y-1.5">
            {agents
              .filter((a) => a.kind !== 'none')
              .map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-2">
                  <span className="font-medium" style={{ color: agentColor(a.id) }}>
                    {a.name}
                  </span>
                  {approvals[a.id] ? <StatusBadge status={approvals[a.id]} /> : <span className="text-[11px] text-ink-3">검토 대기</span>}
                </li>
              ))}
          </ul>
          {state?.consensus && (
            <p className="mt-2.5 text-xs text-ink-2">
              {{
                unanimous: '만장일치로 승인되었습니다.',
                'unanimous-of-voters': '응답한 에이전트 전원이 승인했습니다.',
                majority: '수정 루프 한도 도달 — 2/3 다수결로 완료 처리되었습니다.',
                unresolved: '2/3 찬성에 미달해 미합의로 종료되었습니다.',
              }[state.consensus.kind]}
            </p>
          )}
        </Section>
      )}

      <Section title="파일 락" aside={locks.length ? `${locks.length}개` : null}>
        {locks.length === 0 ? (
          <p className="text-xs text-ink-3">잠긴 파일이 없습니다.</p>
        ) : (
          <ul className="space-y-1">
            {locks.map((l) => {
              const owner = l.owner.split(':')[0];
              return (
                <li key={l.key} className="flex items-center gap-1.5 text-xs">
                  <span aria-hidden="true">🔒</span>
                  <span className="min-w-0 flex-1 truncate font-mono">{l.key === '*' ? '워크스페이스 전체 (턴제)' : l.key}</span>
                  <span className="shrink-0 font-semibold" style={{ color: agentColor(owner) }}>
                    {names[owner] || owner}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {meta?.workspace && (
        <div className="mt-auto px-4 py-3">
          <p className="text-[11px] font-semibold text-ink-3">📁 작업 폴더 (결과물 저장 위치)</p>
          <p className="mt-0.5 font-mono text-[11px] break-all text-ink-2 select-all">{meta.workspace}</p>
          <WorkspaceLocation path={meta.workspace} fileManager={meta.fileManager} variant="inline" />
        </div>
      )}
    </aside>
  );
}
