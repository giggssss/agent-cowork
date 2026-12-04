// HTTP + WebSocket 서버 조립. index.js(실행 진입점)와 테스트가 함께 사용한다.
import fs from 'node:fs';
import { readLocalFile } from './offload.js';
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
import { resolveBackends, describeBackends, which } from './cli.js';
import { listAgyModels } from './agy.js';
import { resolveInWorkspace } from './paths.js';
import { checkWorkDir, createProjectDir, describeProject, isSameDir, listProjects, pickFolder as pickFolderDialog, ProjectSettings } from './projects.js';

const HELP = `**사용할 수 있는 명령**
- \`/new <프로젝트 목표>\` — **새 폴더**에서 새 프로젝트 시작 (이전 결과물과 섞이지 않음)
- 그냥 메시지 (실행 전) — **기획 대화**: 무엇을 만들지 편하게 말하면 기획 담당이 질문하며 발주서([GOAL])를 정리합니다
- \`/goal <프로젝트 목표>\` — 지금 프로젝트 폴더에서 새 목표로 발주 (예: \`/goal 반응형 포모도로 타이머 웹앱 만들어줘\`). 목표 없이 \`/goal\` 만 입력하면 기획 대화에서 정리된 초안으로 발주
- 📜 **실행 기록** 버튼 — 새 목표를 발주하기 전의 이전 대화를 다시 보기
- \`/open <폴더 경로>\` — 그 폴더를 작업 폴더로 열기 (예: \`/open ~/Documents/my-app\`)
- \`/projects\` — 프로젝트 목록 (화면 위쪽 **📂 프로젝트** 버튼으로 전환·새로 만들기)
- \`/pause\` · \`/resume\` — 일시정지 / 재개 (진행 중인 턴이 끝난 뒤 멈춤)
- \`/stop\` — 즉시 중단 (실행 중인 CLI 프로세스 종료)
- 그 외 메시지 (실행 중) — 진행 중인 팀 대화에 끼어들기 (다음 턴부터 모든 에이전트에게 최우선 지시로 전달)`;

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

const STATUS_LABEL = {
  idle: '대기 중',
  running: '진행 중',
  paused: '일시정지',
  completed: '납품 완료',
  unresolved: '미합의 종료',
  failed: '실패',
  stopped: '중단됨',
  interrupted: '중단됨 (서버 재시작)',
};

/**
 * agy 가 실행할 수 있는 모델 목록. stateDir 에 하루 동안 캐시하고, 캐시가 있으면 바로 쓰고 뒤에서 갱신한다.
 * (목록 조회는 네트워크를 거치므로 서버 시작을 오래 붙잡지 않는다)
 */
export async function loadAgyModels(config, { env = process.env, list = listAgyModels } = {}) {
  if (config.forceMock || !Object.values(config.agyModels || {}).some(Boolean)) return null;
  const candidate = Object.values(config.agents)
    .flatMap((a) => a.candidates || [])
    .find((c) => c.multiModel);
  const bin = candidate && which(candidate.command, env);
  if (!bin) return null;
  const file = config.stateDir ? path.join(config.stateDir, 'agy-models.json') : null;
  let cached = null;
  try {
    cached = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* 캐시 없음 */
  }
  const refresh = async () => {
    const models = await list(bin);
    if (models?.length && file) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify({ at: Date.now(), models }, null, 2)}\n`);
      } catch {
        /* 캐시 실패는 무시 */
      }
    }
    return models;
  };
  if (Array.isArray(cached?.models) && cached.models.length) {
    if (!(Date.now() - (cached.at || 0) < 86400000)) refresh().catch(() => {});
    return cached.models;
  }
  return (await refresh().catch(() => null)) || null;
}

export const FILE_MANAGER_NAME = { darwin: 'Finder', win32: '탐색기' }[process.platform] || '파일 관리자';

export async function createApp(
  config,
  { backends: injected, watch = true, openFolder = openInFileManager, pickFolder = pickFolderDialog } = {},
) {
  config.projectsDir = path.resolve(ROOT, config.projectsDir || './projects');
  const defaultWorkspace = config.workspace;
  const settings = new ProjectSettings(config.stateDir);
  if (settings.projectsDir) config.projectsDir = settings.projectsDir; // 화면에서 바꾼 기본 위치
  // --workspace 로 폴더를 지정하지 않았으면 마지막으로 연 프로젝트를 이어서 연다
  if (config.workspaceExplicit === false && settings.current) config.workspace = settings.current;
  /** 사용자가 지정한 폴더 검사: 시스템 폴더·홈 폴더 자체·앱 소스 폴더(기본 작업 폴더·프로젝트 위치 제외)는 거부 */
  const checkDir = (p) => checkWorkDir(p, { appRoot: ROOT, allowed: [defaultWorkspace, config.projectsDir] });
  fs.mkdirSync(config.workspace, { recursive: true });
  const backends = injected || resolveBackends(config, { agyModels: await loadAgyModels(config) });
  const agentNames = Object.fromEntries(Object.entries(config.agents).map(([id, a]) => [id, a.name]));

  // 작업 폴더 하나에 딸린 구성요소. 프로젝트를 바꾸면 통째로 새로 만든다.
  const openWorkspace = (dir) => {
    const bb = new Blackboard(dir, { agentNames }).init();
    const lk = new LockManager(bb.locksDir);
    lk.clearStale();
    return { workspace: dir, blackboard: bb, locks: lk, watcher: watch ? new WorkspaceWatcher(dir) : null };
  };
  let { blackboard, locks, watcher } = openWorkspace(config.workspace);
  const orchestrator = new Orchestrator({ config, backends, blackboard, locks, watcher });
  if (!injected) orchestrator.refreshQuota({ force: true }).catch(() => {}); // 화면에 남은 한도 표시

  const agentsInfo = () => describeBackends(config, backends);
  const meta = () => ({
    agents: agentsInfo(),
    limits: config.limits,
    workspace: config.workspace,
    project: describeProject(config.workspace, { defaultWorkspace }),
    projectsDir: config.projectsDir,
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
      // 실행 중이면 팀에게 개입 메시지, 아니면 기획 담당과 대화하며 목표를 정리한다
      if (orchestrator.isBusy()) orchestrator.userMessage(text);
      else orchestrator.brief(text);
      return { ok: true };
    }
    const [, name, arg = ''] = cmd;
    switch (name.toLowerCase()) {
      case 'goal':
        return { ok: true, runId: orchestrator.startGoal(arg) }; // 비워 두면 기획 대화에서 정리된 초안으로 발주
      case 'new':
        if (!arg.trim() && !orchestrator.state.goalDraft) throw new Error('목표를 함께 입력하세요. 예: /new 포모도로 타이머 웹앱 만들어줘');
        if (orchestrator.isBusy()) throw new Error('진행 중인 작업이 있습니다. /stop 으로 중단한 뒤 다시 시도하거나, 📂 프로젝트 버튼에서 "중단하고 시작"을 누르세요.');
        return newProject({ goal: arg.trim() || orchestrator.state.goalDraft });
      case 'open':
        if (!arg.trim()) throw new Error('열 폴더 경로를 입력하세요. 예: /open ~/Documents/my-app');
        if (orchestrator.isBusy()) throw new Error('진행 중인 작업이 있습니다. /stop 으로 중단한 뒤 다시 시도하세요.');
        return openProject(arg.trim());
      case 'projects': {
        const list = projects();
        const lines = list.map(
          (p, i) => `${i + 1}. ${p.current ? '**(현재)** ' : ''}**${p.name}** — ${STATUS_LABEL[p.status] || p.status}${p.goal ? ` · ${p.goal.slice(0, 60)}` : ''}`,
        );
        orchestrator.system(`📂 **프로젝트 목록** (${list.length}개)\n${lines.join('\n')}\n\n화면 위쪽 **📂 프로젝트** 버튼에서 다른 프로젝트를 열거나 새로 만들 수 있습니다.`);
        return { ok: true };
      }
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

  // ───────────── 프로젝트(작업 폴더) 전환 ─────────────
  const projects = () =>
    listProjects({ projectsDir: config.projectsDir, defaultWorkspace, current: config.workspace, recent: settings.recent });

  let broadcastAll = () => {};
  const wire = async () => {
    locks.on('change', (list) => broadcastAll({ type: 'locks', locks: list }));
    if (watcher) {
      watcher.on('change', (change) => orchestrator.postFileChange(change));
      watcher.on('tree', () => broadcastAll({ type: 'tree', tree: listTree(config.workspace) }));
      watcher.on('error', (e) => console.error('[watcher]', e.message));
      await watcher.start();
    }
  };

  let switching = Promise.resolve();
  /** 다른 작업 폴더로 전환한다. stopCurrent 면 진행 중인 실행을 중단한 뒤 전환. 동시에 하나씩만. */
  function switchProject(dir, { stopCurrent = false } = {}) {
    const job = switching.then(async () => {
      if (orchestrator.isBusy()) {
        if (!stopCurrent) throw Object.assign(new Error('진행 중인 작업이 있습니다. 중단하고 전환하세요.'), { status: 409 });
        orchestrator.stop();
        await orchestrator.runPromise;
      }
      if (!isSameDir(dir, config.workspace)) {
        fs.mkdirSync(dir, { recursive: true });
        const next = openWorkspace(dir);
        await watcher?.stop();
        locks.removeAllListeners('change');
        locks.releaseAll();
        ({ blackboard, locks, watcher } = next);
        config.workspace = dir;
        orchestrator.attachWorkspace(next);
        await wire();
      }
      settings.remember(config.workspace);
      broadcastAll({ type: 'reset', ...orchestrator.snapshot(), meta: meta() });
    });
    switching = job.catch(() => {});
    return job;
  }

  /** 새 프로젝트를 연다: dir 을 주면 그 폴더(없으면 만듦), 아니면 기본 위치에 새 폴더. 목표가 있으면 바로 발주. */
  async function newProject({ name, goal, dir: chosen, stopCurrent = false } = {}) {
    const g = String(goal || '').trim();
    const n = String(name || '').trim();
    if (!g && !n) throw new Error('프로젝트 이름이나 목표를 입력하세요');
    if (g.length > 20000) throw new Error('목표가 너무 깁니다 (최대 20000자)');
    if (orchestrator.isBusy() && !stopCurrent) {
      throw Object.assign(new Error('진행 중인 작업이 있습니다. 중단하고 시작하세요.'), { status: 409 });
    }
    let dir;
    if (String(chosen || '').trim()) {
      dir = checkDir(chosen);
      fs.mkdirSync(dir, { recursive: true });
    } else {
      dir = createProjectDir(config.projectsDir, n || g.split(/[\n:.(]/)[0].slice(0, 30));
    }
    await switchProject(dir, { stopCurrent });
    let runId = null;
    if (g) runId = orchestrator.startGoal(g);
    else orchestrator.system(`📂 새 프로젝트 폴더를 열었습니다: \`${dir}\`\n입력창에 \`/goal <목표>\` 를 입력해 발주하세요.`, { workspace: dir });
    return { ok: true, runId, project: describeProject(dir, { defaultWorkspace }) };
  }

  /** 목록에 있는 프로젝트나, 사용자가 지정한 기존 폴더를 연다 */
  async function openProject(target, { stopCurrent = false } = {}) {
    const found = projects().find((p) => isSameDir(p.path, String(target || '')));
    const dir = found ? found.path : checkDir(target);
    if (!fs.existsSync(dir)) throw new Error(`폴더가 없습니다: ${dir}`);
    await switchProject(dir, { stopCurrent });
    return { ok: true, project: describeProject(dir, { defaultWorkspace }) };
  }

  /** 새 프로젝트가 만들어질 기본 위치를 바꾼다 */
  function setProjectsDir(target) {
    const dir = checkWorkDir(target, { appRoot: ROOT, allowed: [path.join(ROOT, 'projects')] });
    fs.mkdirSync(dir, { recursive: true });
    config.projectsDir = dir;
    settings.update({ projectsDir: dir });
    broadcastAll({ type: 'meta', meta: meta() });
    return { ok: true, projectsDir: dir };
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
      project: describeProject(config.workspace, { defaultWorkspace }).name,
    });
  });
  app.get('/api/snapshot', (req, res) => res.json({ ...orchestrator.snapshot(), meta: meta() }));
  app.get('/api/tree', (req, res) => res.json({ tree: listTree(config.workspace) }));
  // 이전 실행 기록 (새 목표를 발주하면 그 전 대화는 .agency/runs/<id>/ 로 보관된다)
  app.get('/api/runs', (req, res) => res.json({ runs: orchestrator.blackboard.listRuns() }));
  app.get('/api/runs/:id', (req, res) => {
    const run = orchestrator.blackboard.readRun(req.params.id);
    if (!run) return res.status(404).json({ error: '그 실행 기록을 찾을 수 없습니다' });
    res.json(run);
  });
  app.get('/api/file', (req, res) => {
    try {
      const { abs, rel } = resolveInWorkspace(config.workspace, String(req.query.path || ''), { allowAgency: true });
      const stat = fs.statSync(abs);
      if (!stat.isFile()) throw new Error('파일이 아닙니다');
      if (stat.size > 1024 * 1024) return res.json({ path: rel, size: stat.size, tooLarge: true, content: null });
      const buf = readLocalFile(abs);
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
  app.post('/api/message', async (req, res) => {
    try {
      res.json(await handleInput(req.body?.text));
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  });
  // 새 프로젝트 기본 위치 바꾸기
  app.post('/api/settings', (req, res) => {
    try {
      if (req.body?.projectsDir === undefined) return res.status(400).json({ error: '바꿀 설정이 없습니다' });
      res.json(setProjectsDir(req.body.projectsDir));
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
  // 운영체제 폴더 선택 창 (서버가 같은 컴퓨터에서 띄운다)
  let picking = false;
  app.post('/api/pick-folder', async (req, res) => {
    if (picking) return res.status(409).json({ error: '폴더 선택 창이 이미 열려 있습니다' });
    picking = true;
    try {
      const prompt = req.body?.purpose === 'projectsDir' ? '새 프로젝트를 만들 기본 위치를 선택하세요' : '작업 폴더를 선택하세요';
      const start = req.body?.start ? String(req.body.start) : config.projectsDir;
      const picked = await pickFolder({ prompt, start });
      res.json(picked ? { path: picked } : { canceled: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    } finally {
      picking = false;
    }
  });
  app.get('/api/projects', (req, res) =>
    res.json({ current: config.workspace, projectsDir: config.projectsDir, busy: orchestrator.isBusy(), projects: projects() }),
  );
  app.post('/api/projects', async (req, res) => {
    const { action, name, goal, dir, path: target, stopCurrent } = req.body || {};
    try {
      if (action === 'create') res.json(await newProject({ name, goal, dir, stopCurrent: Boolean(stopCurrent) }));
      else if (action === 'open') res.json(await openProject(target, { stopCurrent: Boolean(stopCurrent) }));
      else res.status(400).json({ error: 'action 은 create 또는 open 이어야 합니다' });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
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
  broadcastAll = (payload) => {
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
        Promise.resolve()
          .then(() => handleInput(msg.text))
          .catch((e) => send(ws, { type: 'error', error: e.message }));
      }
    });
    ws.on('error', () => {});
  });

  orchestrator.on('event', (ev) => {
    if (ev.type === 'reset') broadcastAll({ ...ev, meta: meta() });
    else broadcastAll(ev);
  });
  await wire();

  return {
    app,
    server,
    wss,
    orchestrator,
    get blackboard() {
      return blackboard;
    },
    get locks() {
      return locks;
    },
    get watcher() {
      return watcher;
    },
    backends,
    agentsInfo,
    handleInput,
    switchProject,
    newProject,
    openProject,
    setProjectsDir,
    projects,
    settings,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => resolve(server.address()));
      }),
    close: async () => {
      orchestrator.stop();
      await orchestrator.runPromise;
      await switching;
      await watcher?.stop();
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => server.close(r));
    },
  };
}
