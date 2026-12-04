'use client';

// 오케스트레이터 서버와의 WebSocket 연결 + 화면 상태 리듀서
import { useCallback, useEffect, useReducer, useRef } from 'react';

export const AGENT_STYLE = {
  claude: { color: 'var(--color-claude)', initial: 'C' },
  gpt: { color: 'var(--color-gpt)', initial: 'G' },
  gemini: { color: 'var(--color-gemini)', initial: 'G' },
};
const FALLBACK_COLORS = ['#e6a157', '#d98ad6', '#7fd1d8'];

export function agentColor(id, index = 0) {
  return AGENT_STYLE[id]?.color || FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}

/** 서버 주소. `next dev`(3000번 포트)로 띄웠을 때는 기본 서버 포트(4317)로 붙는다. */
export function serverHost() {
  if (process.env.NEXT_PUBLIC_AGENCY_SERVER) return process.env.NEXT_PUBLIC_AGENCY_SERVER;
  if (typeof window === 'undefined') return 'localhost:4317';
  return window.location.port === '3000' ? `${window.location.hostname}:4317` : window.location.host;
}

export function httpBase() {
  const proto = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'https' : 'http';
  return `${proto}://${serverHost()}`;
}

const initial = {
  connected: false,
  everConnected: false,
  meta: null,
  state: null,
  plan: null,
  draftPlan: null,
  messages: [],
  live: {},
  locks: [],
  tree: [],
  report: null,
  error: null,
};

function reducer(s, ev) {
  switch (ev.type) {
    case 'ws_open':
      return { ...s, connected: true, everConnected: true };
    case 'ws_close':
      return { ...s, connected: false, live: {} };
    case 'init':
    case 'reset':
      return {
        ...s,
        meta: ev.meta || s.meta,
        state: ev.state,
        plan: ev.plan || null,
        draftPlan: null,
        messages: ev.messages || [],
        live: Object.fromEntries((ev.live || []).map((t) => [t.turnId, { ...t, activity: t.activity || [] }])),
        locks: ev.locks || [],
        tree: ev.tree || [],
        report: ev.report || null,
        error: null,
      };
    case 'message':
      if (s.messages.some((m) => m.id === ev.message.id)) return s;
      return { ...s, messages: [...s.messages, ev.message] };
    case 'turn_start':
      return { ...s, live: { ...s.live, [ev.turn.turnId]: { ...ev.turn, text: ev.turn.text || '', activity: ev.turn.activity || [] } } };
    case 'stream': {
      const t = s.live[ev.turnId];
      if (!t) return s;
      const next =
        ev.kind === 'text'
          ? { ...t, text: t.text + ev.text }
          : { ...t, activity: [...t.activity.slice(-29), ev.text] };
      return { ...s, live: { ...s.live, [ev.turnId]: next } };
    }
    case 'turn_end': {
      if (!s.live[ev.turnId]) return s;
      const live = { ...s.live };
      delete live[ev.turnId];
      return { ...s, live };
    }
    case 'state':
      return { ...s, state: ev.state };
    case 'meta':
      return { ...s, meta: ev.meta };
    case 'plan':
      return { ...s, plan: ev.plan, draftPlan: null };
    case 'draft_plan':
      return { ...s, draftPlan: ev.plan };
    case 'report':
      return { ...s, report: ev.report };
    case 'locks':
      return { ...s, locks: ev.locks };
    case 'tree':
      return { ...s, tree: ev.tree };
    case 'error':
      return { ...s, error: { text: ev.error, at: Date.now() } };
    case 'clear_error':
      return { ...s, error: null };
    default:
      return s;
  }
}

export function useAgency() {
  const [state, dispatch] = useReducer(reducer, initial);
  const wsRef = useRef(null);

  useEffect(() => {
    let closed = false;
    let retry = 0;
    let timer = null;

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${serverHost()}/ws`);
      wsRef.current = ws;
      ws.onopen = () => {
        retry = 0;
        dispatch({ type: 'ws_open' });
      };
      ws.onmessage = (e) => {
        try {
          dispatch(JSON.parse(e.data));
        } catch {
          /* 알 수 없는 프레임은 무시 */
        }
      };
      ws.onclose = () => {
        if (closed) return;
        dispatch({ type: 'ws_close' });
        retry += 1;
        timer = setTimeout(connect, Math.min(5000, 400 * retry));
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      wsRef.current?.close();
    };
  }, []);

  const send = useCallback((text) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      dispatch({ type: 'error', error: '서버에 연결되어 있지 않습니다. 서버가 실행 중인지 확인하세요.' });
      return false;
    }
    ws.send(JSON.stringify({ type: 'input', text }));
    return true;
  }, []);

  const clearError = useCallback(() => dispatch({ type: 'clear_error' }), []);

  return { ...state, send, clearError };
}
