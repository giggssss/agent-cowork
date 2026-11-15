'use client';

// 작은 공용 컴포넌트: 마크다운, 아바타, Diff 뷰, 경과 시간
import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AGENT_STYLE, agentColor } from '../lib/useAgency';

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
