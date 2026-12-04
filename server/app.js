// HTTP + WebSocket 서버 조립. index.js(실행 진입점)와 테스트가 함께 사용한다.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import express from 'express';
import { WebSocketServer } from 'ws';
import { ROOT } from './config.js';
import { Blackboard } from './blackboard.js';
import { LockManager } from './locks.js';
import { WorkspaceWatcher, listTree } from './watcher.js';
import { Orchestrator } from './orchestrator.js';
import { resolveBackends, describeBackends } from './cli.js';
import { resolveInWorkspace } from './paths.js';

const HELP = `**사용할 수 있는 명령**
- \`/goal <프로젝트 목표>\` — 새 프로젝트 발주 (예: \`/goal 반응형 포모도로 타이머 웹앱 만들어줘\`)
- \`/pause\` · \`/resume\` — 일시정지 / 재개 (진행 중인 턴이 끝난 뒤 멈춤)
- \`/stop\` — 즉시 중단 (실행 중인 CLI 프로세스 종료)
- 그 외 메시지 — 진행 중인 팀 대화에 끼어들기 (다음 턴부터 모든 에이전트에게 최우선 지시로 전달)`;

/** 브라우저의 교차 출처 요청으로 로컬 에이전트를 조종하지 못하게 한다 (CSRF 방어). */
export function isAllowedOrigin(origin) {
  if (!origin) return true; // curl 등 브라우저가 아닌 클라이언트
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/** 운영체제 파일 관리자(Finder/탐색기/xdg-open)로 폴더를 연다. 셸을 거치지 않고 인자 배열로 실행한다. */
export function openInFileManager(dir, platform = process.platform) {
  const [cmd, args] =
    platform === 'darwin' ? ['open', [dir]] : platform === 'win32' ? ['explorer.exe', [dir]] : ['xdg-open', [dir]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export const FILE_MANAGER_NAME = { darwin: 'Finder', win32: '탐색기' }[process.platform] || '파일 관리자';

export async function createApp(config, { backends: injected, watch = true, openFolder = openInFileManager } = {}) {
  fs.mkdirSync(config.workspace, { recursive: true });
  const backends = injected || resolveBackends(config);
  const agentNames = Object.fromEntries(Object.entries(config.agents).map(([id, a]) => [id, a.name]));
  const blackboard = new Blackboard(config.workspace, { agentNames }).init();
  const locks = new LockManager(blackboard.locksDir);
  locks.clearStale();
  const watcher = watch ? new WorkspaceWatcher(config.workspace) : null;
  const orchestrator = new Orchestrator({ config, backends, blackboard, locks, watcher });

  const agentsInfo = () => describeBackends(config, backends);
  const meta = () => ({
    agents: agentsInfo(),
    limits: config.limits,
    workspace: config.workspace,
    fileManager: FILE_MANAGER_NAME,
    permissionProfile: config.permissionProfile,
    speakingOrder: orchestrator.agentIds,
    mock: Boolean(config.forceMock),
  });

  /** 채팅 입력 한 줄을 해석한다: 슬래시 명령 또는 끼어들기 메시지 */
  function handleInput(raw) {
    const text = String(raw || '').trim();
    if (!text) throw new Error('메시지가 비어 있습니다');
    if (text.length > 20000) throw new Error('메시지가 너무 깁니다 (최대 20000자)');
    const cmd = text.match(/^\/(\w+)(?:\s+([\s\S]*))?$/);
    if (!cmd) {
      orchestrator.userMessage(text);
      if (!orchestrator.isBusy()) {
        orchestrator.system('진행 중인 프로젝트가 없습니다. `/goal <목표>` 로 발주하세요.');
      }
      return { ok: true };
    }
    const [, name, arg = ''] = cmd;
    switch (name.toLowerCase()) {
      case 'goal':
        return { ok: true, runId: orchestrator.startGoal(arg) };
      case 'pause':
        if (!orchestrator.pause()) throw new Error('실행 중일 때만 일시정지할 수 있습니다');
        return { ok: true };
      case 'resume':
        if (!orchestrator.resume()) throw new Error('일시정지 상태가 아닙니다');
        return { ok: true };
      case 'stop':
        if (!orchestrator.stop()) throw new Error('진행 중인 실행이 없습니다');
        return { ok: true };
      case 'help':
        orchestrator.system(HELP);
        return { ok: true };
      default:
        throw new Error(`알 수 없는 명령입니다: /${name} — /help 를 입력해 보세요`);
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) return res.status(403).json({ error: '허용되지 않은 출처입니다' });
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    // 상태를 바꾸는 요청은 JSON 만 받는다 → 단순 폼 전송(CORS preflight 없는 요청) 차단
    if (req.method === 'POST' && !req.is('application/json')) {
      return res.status(415).json({ error: 'Content-Type: application/json 이 필요합니다' });
    }
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  // 메뉴 막대 앱 등 외부 관리 도구용 가벼운 상태 확인
  app.get('/api/health', (req, res) => {
    const st = orchestrator.state;
    res.json({
      app: 'trinity-agency',
      ok: true,
      pid: process.pid,
      status: st.status,
      phaseName: st.phaseName,
      goal: st.goal,
      active: st.active.length,
      quota: st.quota.length,
      workspace: config.workspace,
    });
  });
  app.get('/api/snapshot', (req, res) => res.json({ ...orchestrator.snapshot(), meta: meta() }));
  app.get('/api/tree', (req, res) => res.json({ tree: listTree(config.workspace) }));
  app.get('/api/file', (req, res) => {
    try {
      const { abs, rel } = resolveInWorkspace(config.workspace, String(req.query.path || ''), { allowAgency: true });
      const stat = fs.statSync(abs);
      if (!stat.isFile()) throw new Error('파일이 아닙니다');
      if (stat.size > 1024 * 1024) return res.json({ path: rel, size: stat.size, tooLarge: true, content: null });
      const buf = fs.readFileSync(abs);
      if (buf.subarray(0, 8000).includes(0)) return res.json({ path: rel, size: stat.size, binary: true, content: null });
      res.json({ path: rel, size: stat.size, mtime: stat.mtimeMs, content: buf.toString('utf8') });
    } catch (e) {
      res.status(e.code === 'ENOENT' ? 404 : 400).json({ error: e.code === 'ENOENT' ? '파일을 찾을 수 없습니다' : e.message });
    }
  });
  // 작업 폴더(또는 그 안의 하위 폴더/파일이 있는 폴더)를 Finder·탐색기로 연다
  app.post('/api/open-folder', async (req, res) => {
    try {
      const rel = req.body?.path ? String(req.body.path) : '';
      let dir = config.workspace;
      if (rel) {
        const { abs } = resolveInWorkspace(config.workspace, rel, { allowAgency: true });
        dir = fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
      }
      fs.mkdirSync(dir, { recursive: true });
      await openFolder(dir);
      res.json({ ok: true, path: dir });
    } catch (e) {
      res.status(e.code === 'ENOENT' ? 404 : 400).json({ error: e.code === 'ENOENT' ? '폴더를 찾을 수 없습니다' : e.message });
    }
  });
  app.post('/api/message', (req, res) => {
    try {
      res.json(handleInput(req.body?.text));
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  const webOut = path.join(ROOT, 'web', 'out');
  if (fs.existsSync(path.join(webOut, 'index.html'))) {
    app.use(express.static(webOut, { extensions: ['html'] }));
  } else {
    app.get('/', (req, res) =>
      res
        .status(503)
        .type('html')
        .send('<meta charset="utf-8"><body style="font-family:sans-serif;padding:2rem"><h2>웹 UI 가 아직 빌드되지 않았습니다</h2><p>프로젝트 루트에서 <code>npm run setup</code> (또는 <code>npm run build</code>) 을 실행한 뒤 서버를 다시 시작하세요.</p></body>'),
    );
  }
  app.use('/api', (req, res) => res.status(404).json({ error: '없는 API 입니다' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: ({ origin }) => isAllowedOrigin(origin),
  });
  const send = (ws, payload) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
  };
  const broadcastAll = (payload) => {
    const data = JSON.stringify(payload);
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.send(data);
  };

  wss.on('connection', (ws) => {
    send(ws, { type: 'init', ...orchestrator.snapshot(), meta: meta() });
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.type === 'input') {
        try {
          handleInput(msg.text);
        } catch (e) {
          send(ws, { type: 'error', error: e.message });
        }
      }
    });
    ws.on('error', () => {});
  });

  orchestrator.on('event', (ev) => {
    if (ev.type === 'reset') broadcastAll({ ...ev, meta: meta() });
    else broadcastAll(ev);
  });
  locks.on('change', (list) => broadcastAll({ type: 'locks', locks: list }));
  if (watcher) {
    watcher.on('change', (change) => orchestrator.postFileChange(change));
    watcher.on('tree', () => broadcastAll({ type: 'tree', tree: listTree(config.workspace) }));
    watcher.on('error', (e) => console.error('[watcher]', e.message));
    await watcher.start();
  }

  return {
    app,
    server,
    wss,
    orchestrator,
    blackboard,
    locks,
    watcher,
    backends,
    agentsInfo,
    handleInput,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => resolve(server.address()));
      }),
    close: async () => {
      orchestrator.stop();
      await orchestrator.runPromise;
      await watcher?.stop();
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => server.close(r));
    },
  };
}
