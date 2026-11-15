'use client';

// 오른쪽 패널 — 워크스페이스 파일 트리/뷰어, 변경 내역(Diff), 최종 보고서
import { useEffect, useMemo, useState } from 'react';
import { agentColor, httpBase } from '../lib/useAgency';
import { DiffView, Markdown, WorkspaceLocation, clock } from './ui';

const TABS = [
  { id: 'files', label: '파일' },
  { id: 'changes', label: '변경 내역' },
  { id: 'report', label: '보고서' },
];

function FileTree({ tree, selected, onSelect, recent }) {
  const [collapsed, setCollapsed] = useState(() => new Set(['.agency']));
  const visible = tree.filter((e) => {
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i++) if (collapsed.has(parts.slice(0, i).join('/'))) return false;
    return true;
  });
  if (!tree.some((e) => e.type === 'file' && !e.path.startsWith('.agency/'))) {
    return (
      <>
        <p className="px-4 py-3 text-xs text-ink-3">워크스페이스가 비어 있습니다. 에이전트가 파일을 만들면 여기에 나타납니다.</p>
        {visible.length > 0 && <TreeList items={visible} {...{ collapsed, setCollapsed, selected, onSelect, recent }} />}
      </>
    );
  }
  return <TreeList items={visible} {...{ collapsed, setCollapsed, selected, onSelect, recent }} />;
}

function TreeList({ items, collapsed, setCollapsed, selected, onSelect, recent }) {
  return (
    <ul className="py-1.5">
      {items.map((e) => {
        const depth = e.path.split('/').length - 1;
        const name = e.path.split('/').pop();
        const pad = { paddingLeft: 14 + depth * 14 };
        if (e.type === 'dir') {
          const closed = collapsed.has(e.path);
          return (
            <li key={e.path}>
              <button
                type="button"
                style={pad}
                aria-expanded={!closed}
                onClick={() =>
                  setCollapsed((prev) => {
                    const next = new Set(prev);
                    if (closed) next.delete(e.path);
                    else next.add(e.path);
                    return next;
                  })
                }
                className="flex w-full items-center gap-1.5 py-[3px] pr-3 text-left text-[13px] text-ink-2 hover:bg-hover"
              >
                <span className="w-3 text-[10px] text-ink-3" aria-hidden="true">
                  {closed ? '▸' : '▾'}
                </span>
                <span className="truncate">{name}</span>
              </button>
            </li>
          );
        }
        const by = recent[e.path];
        return (
          <li key={e.path}>
            <button
              type="button"
              style={pad}
              onClick={() => onSelect(e.path)}
              aria-current={selected === e.path ? 'true' : undefined}
              className={`flex w-full items-center gap-1.5 py-[3px] pr-3 text-left text-[13px] hover:bg-hover ${
                selected === e.path ? 'bg-raised text-ink' : e.path.startsWith('.agency/') ? 'text-ink-3' : 'text-ink'
              }`}
            >
              <span className="w-3" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{name}</span>
              {by && <span className="size-1.5 shrink-0 rounded-full" style={{ background: agentColor(by) }} title={`최근 수정: ${by}`} />}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function FileViewer({ path, version }) {
  const [file, setFile] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!path) return undefined;
    let cancelled = false;
    setError(null);
    fetch(`${httpBase()}/api/file?path=${encodeURIComponent(path)}`)
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.error || '파일을 불러올 수 없습니다');
        return body;
      })
      .then((body) => !cancelled && setFile(body))
      .catch((e) => !cancelled && (setError(e.message), setFile(null)));
    return () => {
      cancelled = true;
    };
  }, [path, version]);

  if (!path) return <p className="px-4 py-6 text-center text-xs text-ink-3">파일을 선택하면 내용이 표시됩니다.</p>;
  const lines = file?.content != null ? file.content.split('\n') : [];
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-y border-line bg-raised px-3 py-1.5">
        <span className="truncate font-mono text-xs">{path}</span>
        {file && <span className="shrink-0 text-[11px] tabular-nums text-ink-3">{file.size.toLocaleString()} B</span>}
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-[#0a0c12]">
        {error ? (
          <p className="px-4 py-4 text-xs text-bad">{error}</p>
        ) : !file || file.path !== path ? (
          <p className="px-4 py-4 text-xs text-ink-3">불러오는 중…</p>
        ) : file.binary ? (
          <p className="px-4 py-4 text-xs text-ink-3">바이너리 파일은 미리 볼 수 없습니다.</p>
        ) : file.tooLarge ? (
          <p className="px-4 py-4 text-xs text-ink-3">파일이 너무 커서(1MB 초과) 미리 볼 수 없습니다.</p>
        ) : (
          <pre className="min-w-max py-2 font-mono text-[12px] leading-[1.55]">
            {lines.map((line, i) => (
              <div key={i} className="flex">
                <span className="w-11 shrink-0 pr-3 text-right text-ink-3/60 select-none">{i + 1}</span>
                <span className="pr-4 whitespace-pre">{line || ' '}</span>
              </div>
            ))}
          </pre>
        )}
      </div>
    </div>
  );
}

function Changes({ changes, names, onOpenFile }) {
  if (!changes.length) return <p className="px-4 py-6 text-center text-xs text-ink-3">아직 파일 변경이 없습니다.</p>;
  return (
    <ul className="divide-y divide-line">
      {changes
        .slice()
        .reverse()
        .map((c) => (
          <li key={c.id}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-2 text-xs">
              <button type="button" className="max-w-full truncate font-mono text-[12.5px] hover:underline" onClick={() => c.change !== 'unlink' && onOpenFile(c.path)}>
                {c.path}
              </button>
              <span className="text-ink-3">{{ add: '생성', change: '수정', unlink: '삭제' }[c.change]}</span>
              {c.by && (
                <span className="font-semibold" style={{ color: agentColor(c.by) }}>
                  {names[c.by] || c.by}
                </span>
              )}
              <span className="font-mono tabular-nums">
                <span className="text-ok">+{c.added}</span> <span className="text-bad">−{c.removed}</span>
              </span>
              <time className="ml-auto tabular-nums text-ink-3">{clock(c.ts)}</time>
            </div>
            {c.diff && (
              <div className="max-h-72 overflow-auto bg-[#0a0c12] py-1.5">
                <DiffView diff={c.diff} />
              </div>
            )}
          </li>
        ))}
    </ul>
  );
}

export default function FilePanel({ agency, names, tab, setTab, selected, setSelected }) {
  const { tree, messages, report, state, meta } = agency;
  const changes = useMemo(() => messages.filter((m) => m.kind === 'file'), [messages]);
  const recent = useMemo(() => {
    const map = {};
    for (const c of changes) if (c.by) map[c.path] = c.by;
    return map;
  }, [changes]);
  // 선택한 파일이 바뀌면(mtime) 뷰어를 새로 고친다
  const version = tree.find((e) => e.path === selected)?.mtime || 0;
  const agencyVersion = selected?.startsWith('.agency/') ? state?.updatedAt : '';

  const openFile = (p) => {
    setSelected(p);
    setTab('files');
  };

  return (
    <aside className="flex h-full min-h-0 w-full flex-col bg-panel" aria-label="워크스페이스">
      <WorkspaceLocation path={meta?.workspace} fileManager={meta?.fileManager} />
      <div role="tablist" aria-label="워크스페이스 보기" className="flex shrink-0 border-b border-line px-2">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            type="button"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`relative px-3 py-2.5 text-[13px] font-medium ${tab === t.id ? 'text-ink' : 'text-ink-3 hover:text-ink-2'}`}
          >
            {t.label}
            {t.id === 'changes' && changes.length > 0 && <span className="ml-1.5 text-[11px] tabular-nums text-ink-3">{changes.length}</span>}
            {t.id === 'report' && report && <span className="ml-1.5 inline-block size-1.5 rounded-full bg-ok align-middle" title="보고서 도착" />}
            {tab === t.id && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded bg-ink" />}
          </button>
        ))}
      </div>

      {tab === 'files' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className={`overflow-y-auto ${selected ? 'max-h-[38%] shrink-0' : 'flex-1'}`}>
            <FileTree tree={tree} selected={selected} onSelect={setSelected} recent={recent} />
          </div>
          {selected && <FileViewer path={selected} version={`${version}:${agencyVersion}`} />}
        </div>
      )}
      {tab === 'changes' && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <Changes changes={changes} names={names} onOpenFile={openFile} />
        </div>
      )}
      {tab === 'report' && (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {report ? (
            <Markdown>{report}</Markdown>
          ) : (
            <p className="py-2 text-center text-xs text-ink-3">
              세 에이전트가 결과물을 승인하면 최종 완성 보고서와 실행 방법이 여기에 표시됩니다.
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
