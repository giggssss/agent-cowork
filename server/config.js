// 설정 로더 — 기본값 + 프로젝트 루트의 agency.config.json 을 깊은 병합한다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 4317,
  workspace: './workspace',
  // 새 프로젝트 폴더가 만들어지는 곳 (프로젝트마다 별도 작업 폴더)
  projectsDir: './projects',

  // safe : 워크스페이스 내 파일 편집만 자동 승인 (셸 명령 등은 거부됨)
  // full : 모든 권한 확인을 생략 (계획서의 --dangerously-skip-permissions). 에이전트가 테스트/빌드 명령까지 실행 가능.
  permissionProfile: 'safe',

  // CLI 가 설치되지 않은 좌석 처리 방식
  // substitute : 설치된 다른 CLI 가 해당 좌석을 대행 (UI 에 "대행" 으로 표시)
  // mock       : 스크립트된 가짜 에이전트 사용 (데모/테스트용)
  // skip       : 해당 좌석을 팀에서 제외
  fallback: 'substitute',

  // Antigravity CLI(agy) 는 Gemini 외에 Claude·GPT 모델도 실행하며, 사용 한도가 "Gemini 모델" 과
  // "Claude·GPT 모델" 로 따로다. 각 좌석에 같은 회사 모델을 agy 로 돌리는 후보를 덧붙여, 그 좌석의 전용 CLI 가
  // 사용 한도에 걸리거나 설치되어 있지 않으면 같은 회사 모델로 이어 간다.
  //   'auto' = `agy models` 목록에서 자동 선택 · '<모델 ID>' = 직접 지정 · false = 사용 안 함
  agyModels: { claude: 'auto', gpt: 'auto' },

  // 발언 순서 (Phase 1 토론, Phase 3 리뷰)
  speakingOrder: ['gemini', 'claude', 'gpt'],

  limits: {
    negotiationRounds: 2, // 역할 분담 토론 최대 라운드 (3명 × 2 = 최대 6회 발언)
    maxRevisionLoops: 3, // 리뷰 → 수정 루프 최대 횟수
    turnTimeoutSec: 900, // CLI 1회 호출 제한 시간
    maxContextChars: 24000, // 프롬프트에 주입하는 최근 대화 최대 길이
    // Phase 2 동시 실행 Task 수. 1 = 완전 턴제. 2 이상이면 대상 파일이 겹치지 않는 Task 를 병렬 실행
    maxParallelTasks: 4,
    // 한 모델(좌석)이 동시에 여는 CLI 세션 수. 2 이상이면 한 에이전트가 맡은 여러 Task 를
    // 별도 프로세스로 동시에 수행한다 (예: "Claude #1", "Claude #2").
    sessionsPerAgent: 2,
    retries: 1, // CLI 호출 실패 시 재시도 횟수 (사용 한도 도달은 재시도 대신 다른 CLI 로 즉시 넘긴다)
    // 사용 한도 도달 시 오류 문구에서 재설정 시각을 못 읽으면, 이 시간(분) 동안 그 CLI 를 제외한다
    quotaCooldownMin: 30,
  },

  agents: {
    claude: {
      name: 'Claude',
      vendor: 'Anthropic',
      profile: '아키텍처 설계와 코드 구현력, 클린 코드',
      candidates: [
        {
          command: 'claude',
          args: ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'],
          profiles: {
            safe: ['--permission-mode', 'acceptEdits'],
            full: ['--dangerously-skip-permissions'],
          },
          // 워크스페이스 경로를 NFC·NFD 두 형태로 추가 허용 (한글 경로가 든 동기화 폴더의 권한 오판 방지)
          addDirFlag: '--add-dir',
          prompt: 'stdin',
          parser: 'claude-stream-json',
          agentic: true,
        },
      ],
    },
    gpt: {
      name: 'GPT',
      vendor: 'OpenAI',
      profile: '추론, 문제 해결, 디버깅 논리와 테스트',
      candidates: [
        {
          command: 'codex',
          args: ['exec', '--skip-git-repo-check'],
          profiles: {
            safe: ['--sandbox', 'workspace-write'],
            full: ['--dangerously-bypass-approvals-and-sandbox'],
          },
          argsTail: ['-'], // stdin 에서 프롬프트를 읽는다
          prompt: 'stdin',
          parser: 'text',
          agentic: true,
        },
        // 아래 둘은 파일 접근 도구가 없는 텍스트 전용 CLI — [FILE_EDIT] 블록으로만 파일을 수정한다.
        { command: 'llm', args: [], prompt: 'stdin', parser: 'text', agentic: false },
        { command: 'sgpt', args: [], prompt: 'stdin', parser: 'text', agentic: false },
      ],
    },
    gemini: {
      name: 'Gemini',
      vendor: 'Google',
      profile: '방대한 컨텍스트 분석과 다각도 구조화, 문서화',
      candidates: [
        {
          command: 'gemini',
          args: [],
          profiles: {
            safe: ['--approval-mode', 'auto_edit'],
            full: ['--yolo'],
          },
          prompt: 'stdin',
          parser: 'text',
          agentic: true,
        },
        // Antigravity CLI — gemini CLI 가 없을 때 Gemini 좌석을 맡는다.
        // -p 는 프롬프트를 값으로 받으며 stdin 을 읽지 않으므로 인자로 전달한다.
        // 모델은 agy 의 기본값을 따른다. 고정하려면 args 에 '--model', '<id>' 를 추가 (`agy models` 로 확인).
        {
          command: 'agy',
          multiModel: 'agy', // --model 로 Claude·GPT 모델도 실행 가능 (아래 agyModels 참고)
          args: ['-p', '{prompt}'],
          profiles: {
            safe: ['--mode', 'accept-edits'],
            full: ['--dangerously-skip-permissions'],
          },
          addDirFlag: '--add-dir',
          prompt: 'arg',
          parser: 'text',
          agentic: true,
        },
      ],
    },
  },
};

function isObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, override) {
  if (!isObject(base) || !isObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = isObject(v) && isObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function loadConfig({ argv = process.argv.slice(2), env = process.env } = {}) {
  let config = structuredClone(DEFAULT_CONFIG);
  const file = env.AGENCY_CONFIG || path.join(ROOT, 'agency.config.json');
  if (fs.existsSync(file)) {
    try {
      config = deepMerge(config, JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      throw new Error(`설정 파일을 읽을 수 없습니다 (${file}): ${e.message}`);
    }
  }
  const flag = (name) => argv.includes(name);
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (env.AGENCY_PORT) config.port = Number(env.AGENCY_PORT);
  if (opt('--port')) config.port = Number(opt('--port'));
  if (env.AGENCY_WORKSPACE) config.workspace = env.AGENCY_WORKSPACE;
  if (opt('--workspace')) config.workspace = opt('--workspace');
  if (flag('--full-access')) config.permissionProfile = 'full';
  if (flag('--safe')) config.permissionProfile = 'safe';
  config.forceMock = flag('--mock') || env.AGENCY_MOCK === '1';
  config.workspaceExplicit = Boolean(env.AGENCY_WORKSPACE || opt('--workspace'));
  config.workspace = path.resolve(ROOT, config.workspace);
  config.projectsDir = path.resolve(ROOT, config.projectsDir || './projects');
  // 화면에서 바꾼 설정(새 프로젝트 기본 위치·마지막 프로젝트·최근 폴더)을 기억하는 곳
  config.stateDir = path.resolve(ROOT, env.AGENCY_STATE_DIR || '.trinity');
  // speakingOrder 에 없는 에이전트는 뒤에 붙인다
  const ids = Object.keys(config.agents);
  config.speakingOrder = [
    ...config.speakingOrder.filter((id) => ids.includes(id)),
    ...ids.filter((id) => !config.speakingOrder.includes(id)),
  ];
  return config;
}
