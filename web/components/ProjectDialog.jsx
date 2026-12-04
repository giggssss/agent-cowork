'use client';

// 프로젝트 전환 창 — 새 프로젝트(새 작업 폴더) 시작, 이전 프로젝트 열기
import { useCallback, useEffect, useRef, useState } from 'react';
import { httpBase } from '../lib/useAgency';

const STATUS = {
  idle: ['대기 중', 'text-ink-3 border-line-strong'],
  running: ['진행 중', 'text-gemini border-gemini/40 bg-gemini/10'],
  paused: ['일시정지', 'text-warn border-warn/40 bg-warn/10'],
  completed: ['납품 완료', 'text-ok border-ok/40 bg-ok/10'],
  unresolved: ['미합의 종료', 'text-warn border-warn/40 bg-warn/10'],
  failed: ['실패', 'text-bad border-bad/40 bg-bad/10'],
  stopped: ['중단됨', 'text-ink-2 border-line-strong'],
  interrupted: ['중단됨', 'text-warn border-warn/40 bg-warn/10'],
};

function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}일 전`;
  return new Date(ts).toLocaleDateString();
}

async function api(method, body) {
  const r = await fetch(`${httpBase()}/api/projects`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || '요청을 처리하지 못했습니다');
  return data;
}

/** 운영체제 폴더 선택 창을 띄운다. 취소하면 null */
async function pickFolder(purpose, start) {
  const r = await fetch(`${httpBase()}/api/pick-folder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose, start }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || '폴더 선택 창을 열 수 없습니다. 경로를 직접 입력하세요');
  return data.canceled ? null : data.path;
}

/** 경로 끝부분만 보이게 줄인다 */
function shortPath(p, keep = 3) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length <= keep ? p : `…/${parts.slice(-keep).join('/')}`;
}

/** 헤더의 "📂 프로젝트" 버튼 */
export function ProjectButton({ project, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-w-0 items-center gap-1.5 rounded-md border border-line-strong px-2 py-0.5 text-xs text-ink-2 hover:bg-hover hover:text-ink"
      title={`현재 프로젝트: ${project?.name || ''}\n클릭하면 새 프로젝트를 시작하거나 다른 프로젝트로 바꿀 수 있습니다`}
    >
      <span aria-hidden="true">📂</span>
      <span className="max-w-[14rem] truncate">{project?.name || '프로젝트'}</span>
      <span className="text-ink-3" aria-hidden="true">
        ▾
      </span>
      <span className="sr-only">— 프로젝트 바꾸기</span>
    </button>
  );
}

export default function ProjectDialog({ open, onClose, busy, currentGoal }) {
  const [list, setList] = useState(null);
  const [projectsDir, setProjectsDir] = useState('');
  const [where, setWhere] = useState('auto'); // 'auto' = 기본 위치에 새 폴더 | 'custom' = 직접 지정
  const [dir, setDir] = useState('');
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [pending, setPending] = useState(null); // 'create' | 경로
  const [error, setError] = useState(null);
  const goalRef = useRef(null);
  const dialogRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const data = await api('GET');
      setList(data.projects);
      setProjectsDir(data.projectsDir || '');
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    setError(null);
    load();
    const t = setTimeout(() => goalRef.current?.focus(), 30);
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, load, onClose]);

  if (!open) return null;

  const create = async (e) => {
    e.preventDefault();
    if (!goal.trim()) {
      setError('무엇을 만들지 목표를 입력하세요');
      goalRef.current?.focus();
      return;
    }
    if (where === 'custom' && !dir.trim()) {
      setError('작업할 폴더를 고르거나 경로를 입력하세요');
      return;
    }
    setPending('create');
    setError(null);
    try {
      await api('POST', {
        action: 'create',
        name: name.trim(),
        goal: goal.trim(),
        dir: where === 'custom' ? dir.trim() : undefined,
        stopCurrent: busy,
      });
      setName('');
      setGoal('');
      setDir('');
      setWhere('auto');
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setPending(null);
    }
  };

  const browse = async (purpose, start) => {
    setError(null);
    setPending('pick');
    try {
      return await pickFolder(purpose, start);
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setPending(null);
    }
  };

  const chooseDir = async () => {
    const picked = await browse('workdir', dir || projectsDir);
    if (picked) {
      setDir(picked);
      setWhere('custom');
    }
  };

  const changeProjectsDir = async () => {
    const picked = await browse('projectsDir', projectsDir);
    if (!picked) return;
    try {
      const r = await fetch(`${httpBase()}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectsDir: picked }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || '기본 위치를 바꾸지 못했습니다');
      setProjectsDir(data.projectsDir);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const openExisting = async () => {
    const picked = await browse('workdir', projectsDir);
    if (picked) openProject({ path: picked });
  };

  const openProject = async (p) => {
    if (busy && !window.confirm('진행 중인 작업을 중단하고 이 프로젝트로 바꿀까요?\n(지금까지 만든 파일은 그대로 남습니다)')) return;
    setPending(p.path);
    setError(null);
    try {
      await api('POST', { action: 'open', path: p.path, stopCurrent: busy });
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setPending(null);
    }
  };

  const field = 'w-full rounded-lg border border-line-strong bg-bg px-3 py-2 text-[13px] outline-none placeholder:text-ink-3 focus:border-gemini/60';

  return (
    <div
      className="fixed inset-0 z-20 flex items-start justify-center overflow-y-auto bg-black/60 px-4 py-10"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-dialog-title"
        className="w-full max-w-xl rounded-xl border border-line-strong bg-panel shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 id="project-dialog-title" className="font-semibold">
            📂 프로젝트
          </h2>
          <button type="button" onClick={onClose} className="rounded px-1.5 text-ink-3 hover:text-ink" aria-label="닫기">
            ✕
          </button>
        </div>

        <form onSubmit={create} className="space-y-3 border-b border-line px-5 py-4">
          <div>
            <h3 className="text-[13px] font-semibold">새 프로젝트 시작</h3>
            <p className="mt-0.5 text-xs text-ink-3">새 작업 폴더를 만들어 그곳에서 시작합니다. 이전 프로젝트의 파일과 섞이지 않습니다.</p>
          </div>
          <label className="block">
            <span className="mb-1 block text-xs text-ink-2">무엇을 만들까요?</span>
            <textarea
              ref={goalRef}
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) create(e);
              }}
              placeholder="예: 반응형 포모도로 타이머 웹앱 만들어줘"
              className={`${field} resize-y`}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-ink-2">
              프로젝트 이름 <span className="text-ink-3">(선택 — 비우면 목표에서 자동으로 지음)</span>
            </span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 포모도로 타이머" className={field} maxLength={60} />
          </label>
          <fieldset className="space-y-1.5">
            <legend className="mb-1 text-xs text-ink-2">작업 폴더 (에이전트가 파일을 만드는 곳)</legend>
            <label className="flex items-start gap-2 text-[13px]">
              <input type="radio" name="where" className="mt-1" checked={where === 'auto'} onChange={() => setWhere('auto')} />
              <span className="min-w-0 flex-1">
                새 폴더 자동으로 만들기
                <span className="block truncate font-mono text-[11px] text-ink-3" title={projectsDir}>
                  {projectsDir ? `${shortPath(projectsDir)}/<날짜-이름>` : '불러오는 중…'}
                </span>
              </span>
              <button
                type="button"
                onClick={changeProjectsDir}
                disabled={pending !== null}
                className="shrink-0 rounded-md border border-line-strong px-2 py-0.5 text-[11px] text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-50"
                title="새 프로젝트 폴더가 만들어질 기본 위치를 바꿉니다"
              >
                기본 위치 변경…
              </button>
            </label>
            <label className="flex items-start gap-2 text-[13px]">
              <input type="radio" name="where" className="mt-1" checked={where === 'custom'} onChange={() => setWhere('custom')} />
              <span className="min-w-0 flex-1">
                폴더 직접 지정 <span className="text-[11px] text-ink-3">— 기존 폴더를 고르면 그 안의 파일을 이어서 작업합니다</span>
              </span>
            </label>
            {where === 'custom' && (
              <div className="flex gap-2 pl-6">
                <input
                  value={dir}
                  onChange={(e) => setDir(e.target.value)}
                  placeholder="예: ~/Documents/my-app (없으면 새로 만듭니다)"
                  className={`${field} font-mono text-[12px]`}
                  aria-label="작업 폴더 경로"
                />
                <button
                  type="button"
                  onClick={chooseDir}
                  disabled={pending !== null}
                  className="shrink-0 rounded-lg border border-line-strong px-2.5 text-xs text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-50"
                >
                  {pending === 'pick' ? '선택 중…' : '찾아보기…'}
                </button>
              </div>
            )}
          </fieldset>
          {busy && (
            <p className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn" role="note">
              지금 진행 중인 작업{currentGoal ? ` (${currentGoal.slice(0, 40)}${currentGoal.length > 40 ? '…' : ''})` : ''}이 있습니다. 시작하면 그 작업을
              중단합니다. 만든 파일은 그대로 남고, 아래 목록에서 다시 열 수 있습니다.
            </p>
          )}
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] text-ink-3">⌘/Ctrl + Enter 로 시작 · 같은 폴더에서 다시 하려면 입력창에 /goal</span>
            <button
              type="submit"
              disabled={pending !== null}
              className={`shrink-0 rounded-lg px-3 py-1.5 text-[13px] font-semibold disabled:opacity-50 ${
                busy ? 'bg-warn text-bg hover:brightness-110' : 'bg-ink text-bg hover:bg-white'
              }`}
            >
              {pending === 'create' ? '시작하는 중…' : busy ? '중단하고 새로 시작' : '새 프로젝트 시작'}
            </button>
          </div>
        </form>

        <div className="px-5 py-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold">프로젝트 목록</h3>
            <button
              type="button"
              onClick={openExisting}
              disabled={pending !== null}
              className="rounded-md border border-line-strong px-2 py-0.5 text-xs text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-50"
              title="컴퓨터의 아무 폴더나 골라 작업 폴더로 엽니다"
            >
              기존 폴더 열기…
            </button>
          </div>
          {error && (
            <p className="mb-2 rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad" role="alert">
              {error}
            </p>
          )}
          {!list ? (
            <p className="text-xs text-ink-3">불러오는 중…</p>
          ) : (
            <ul className="max-h-[40vh] space-y-1.5 overflow-y-auto">
              {list.map((p) => {
                const [label, cls] = STATUS[p.status] || STATUS.idle;
                return (
                  <li
                    key={p.path}
                    className={`flex items-center gap-3 rounded-lg border px-3 py-2 ${p.current ? 'border-gemini/40 bg-gemini/5' : 'border-line'}`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13px] font-medium" title={p.path}>
                          {p.name}
                        </span>
                        <span className={`shrink-0 rounded-full border px-1.5 text-[10.5px] ${cls}`}>{label}</span>
                      </div>
                      <p className="truncate font-mono text-[10.5px] text-ink-3" title={p.path}>
                        {shortPath(p.path, 4)}
                      </p>
                      <p className="truncate text-xs text-ink-3" title={p.goal || ''}>
                        {p.goal || '아직 발주한 목표가 없습니다'} {p.updatedAt ? `· ${ago(p.updatedAt)}` : ''}
                      </p>
                    </div>
                    {p.current ? (
                      <span className="shrink-0 text-xs text-gemini">현재</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => openProject(p)}
                        disabled={pending !== null}
                        className="shrink-0 rounded-md border border-line-strong px-2 py-0.5 text-xs text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-50"
                      >
                        {pending === p.path ? '여는 중…' : '열기'}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
