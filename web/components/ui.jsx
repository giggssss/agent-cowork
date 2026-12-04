'use client';

// 작은 공용 컴포넌트: 마크다운, 아바타, Diff 뷰, 경과 시간
import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AGENT_STYLE, agentColor, httpBase } from '../lib/useAgency';

/** 작업 폴더를 Finder·탐색기로 연다. 실패하면 오류 문구를 돌려준다. */
export async function openWorkspaceFolder(relPath = '') {
  try {
    const r = await fetch(`${httpBase()}/api/open-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(relPath ? { path: relPath } : {}),
    });
    const data = await r.json().catch(() => ({}));
    return r.ok ? null : data.error || '폴더를 열 수 없습니다';
  } catch {
    return '서버에 연결할 수 없습니다';
  }
}

/** 경로 끝부분만 보이게 줄인다 (앞쪽 생략) */
function tailPath(p, keep = 3) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length <= keep ? p : `…/${parts.slice(-keep).join('/')}`;
}

/**
 * 작업 폴더 위치 표시 + 경로 복사 + Finder/탐색기로 열기.
 * variant: 'bar'(패널 상단 한 줄) | 'compact'(헤더용 버튼) | 'inline'(메시지 안)
 */
export function WorkspaceLocation({ path: dir, fileManager = 'Finder', variant = 'bar' }) {
  const [note, setNote] = useState(null);
  useEffect(() => {
    if (!note) return undefined;
    const t = setTimeout(() => setNote(null), 2500);
    return () => clearTimeout(t);
  }, [note]);
  if (!dir) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(dir);
      setNote({ ok: true, text: '경로를 복사했습니다' });
    } catch {
      setNote({ ok: false, text: '복사하지 못했습니다 — 경로를 직접 선택해 복사하세요' });
    }
  };
  const open = async () => {
    const err = await openWorkspaceFolder();
    setNote(err ? { ok: false, text: err } : { ok: true, text: `${fileManager}에서 열었습니다` });
  };
  const btn = 'shrink-0 rounded-md border border-line-strong px-2 py-0.5 text-[11px] text-ink-2 hover:bg-hover hover:text-ink';
  const toast = note && (
    <span role="status" className={`text-[11px] ${note.ok ? 'text-ok' : 'text-bad'}`}>
      {note.text}
    </span>
  );

  if (variant === 'compact') {
    return (
      <span className="flex items-center gap-1.5">
        <button type="button" onClick={open} className={btn} title={`작업 폴더: ${dir}\n클릭하면 ${fileManager}에서 엽니다`}>
          <span aria-hidden="true">📁 </span>작업 폴더 열기
        </button>
        {toast}
      </span>
    );
  }

  return (
    <div className={variant === 'inline' ? 'mt-2 flex flex-wrap items-center gap-1.5' : 'flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-raised/40 px-3 py-2'}>
      {variant === 'bar' && (
        <span className="text-[11px] font-semibold text-ink-3" aria-hidden="true">
          📁 작업 폴더
        </span>
      )}
      <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-2 select-all" title={dir}>
        {variant === 'bar' ? tailPath(dir) : dir}
      </code>
      <button type="button" onClick={copy} className={btn}>
        경로 복사
      </button>
      <button type="button" onClick={open} className={btn}>
        {fileManager}에서 열기
      </button>
      {toast && <span className="basis-full">{toast}</span>}
    </div>
  );
}

const mdComponents = {
  table: (props) => (
    <div className="table-wrap">
      <table {...props} />
    </div>
  ),
  a: ({ node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
};

export function Markdown({ children, className = '' }) {
  return (
    <div className={`md ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
        {children || ''}
      </ReactMarkdown>
    </div>
  );
}

export function Avatar({ id, name, size = 32, live = false }) {
  const color = id === 'user' ? 'var(--color-user)' : agentColor(id);
  const initial = id === 'user' ? '나' : AGENT_STYLE[id]?.initial || (name || id || '?')[0].toUpperCase();
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-lg font-semibold ${live ? 'live-dot' : ''}`}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.42,
        color,
        background: `color-mix(in srgb, ${color} 16%, transparent)`,
        border: `1px solid color-mix(in srgb, ${color} 38%, transparent)`,
      }}
    >
      {initial}
    </span>
  );
}

export function DiffView({ diff, className = '' }) {
  if (!diff) return <p className="px-3 py-2 text-xs text-ink-3">표시할 텍스트 변경이 없습니다 (바이너리이거나 너무 큰 파일).</p>;
  return (
    <pre className={`overflow-x-auto font-mono text-[12px] leading-[1.55] ${className}`}>
      {diff.split('\n').map((line, i) => {
        let cls = 'text-ink-2';
        if (line.startsWith('@@')) cls = 'text-gemini/80 bg-gemini/5';
        else if (line.startsWith('+')) cls = 'text-ok bg-ok/10';
        else if (line.startsWith('-')) cls = 'text-bad bg-bad/10';
        else if (line.startsWith('\\')) cls = 'text-ink-3';
        return (
          <div key={i} className={`min-w-max px-3 whitespace-pre ${cls}`}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

export function Elapsed({ since }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const sec = Math.max(0, Math.floor((now - since) / 1000));
  const text = sec < 60 ? `${sec}초` : `${Math.floor(sec / 60)}분 ${String(sec % 60).padStart(2, '0')}초`;
  return <span className="tabular-nums">{text}</span>;
}

export function clock(ts) {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

export const MODE_LABEL = {
  negotiate: '역할 토론',
  plan_compile: '분담표 정리',
  execute: '작업',
  review: '리뷰',
  fix: '수정',
  report: '보고서',
  brief: '기획 대화',
};

export const STATUS_STYLE = {
  APPROVED: { label: '승인', cls: 'text-ok border-ok/40 bg-ok/10', icon: '✓' },
  CHANGES_REQUESTED: { label: '수정 요청', cls: 'text-warn border-warn/40 bg-warn/10', icon: '!' },
  AGREED: { label: '동의', cls: 'text-ok border-ok/40 bg-ok/10', icon: '✓' },
  DONE: { label: '작업 완료', cls: 'text-gemini border-gemini/40 bg-gemini/10', icon: '✓' },
  ABSTAIN: { label: '기권', cls: 'text-ink-3 border-line-strong bg-white/5', icon: '–' },
  NO_STATUS: { label: '상태 미표기', cls: 'text-warn border-warn/40 bg-warn/10', icon: '?' },
};

export function StatusBadge({ status }) {
  const s = STATUS_STYLE[status] || { label: status, cls: 'text-ink-2 border-line-strong bg-white/5', icon: '•' };
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${s.cls}`}>
      <span aria-hidden="true">{s.icon}</span>
      {s.label}
    </span>
  );
}
