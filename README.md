# Trinity Agency — 멀티 LLM 자율 협업 하청 플랫폼

`/goal <프로젝트 목표>` 로 발주하면 **Claude · GPT · Gemini** 세 모델이 가상 에이전시 팀을 꾸려 역할 분담 → 구현 → 교차 리뷰 → 납품까지 스스로 진행합니다. 유료 API 가 아니라 로컬에 설치·로그인된 각 모델의 **CLI** 를 서브프로세스로 구동하며, 모든 과정을 웹 브라우저의 채팅방에서 실시간으로 관전하고 끼어들 수 있습니다.

기획 문서: [`llm_cowork.md`](./llm_cowork.md)

## 빠른 시작

```bash
npm run setup     # 의존성 설치 + 웹 UI 빌드 (최초 1회)
npm run doctor    # 어떤 CLI 가 설치되어 있고 각 좌석에 무엇이 배정되는지 확인
npm start         # http://localhost:4317
```

브라우저에서 `http://localhost:4317` 을 열고 입력창에 다음처럼 입력합니다.

```
/goal 반응형 포모도로 타이머 웹앱 만들어줘
```

CLI 없이 화면과 흐름만 먼저 보고 싶다면 `npm run demo` (스크립트된 mock 에이전트, 실제 LLM 아님).

### 필요한 것

- Node.js 20 이상
- 아래 CLI 중 **하나 이상** (설치 후 각 CLI 에서 로그인까지 마쳐야 합니다)

| 좌석 | CLI | 설치 |
| :-- | :-- | :-- |
| Claude | `claude` (Claude Code) | `npm i -g @anthropic-ai/claude-code` |
| GPT | `codex` (또는 텍스트 전용 `llm` / `sgpt`) | `npm i -g @openai/codex` → `codex login` |
| Gemini | `gemini` (Gemini CLI) 또는 `agy` (Antigravity CLI) | `npm i -g @google/gemini-cli` / Antigravity 공식 설치 스크립트 |

Gemini 좌석은 `gemini` 가 없으면 `agy` 를 사용합니다. `agy` 는 여러 회사의 모델을 고를 수 있으므로, 좌석의 모델을 고정하려면 설정의 `args` 에 `"--model", "<id>"` 를 추가하세요 (`agy models` 로 목록 확인).

**CLI 가 없는 좌석은?** 기본 설정(`fallback: "substitute"`)에서는 설치된 CLI 가 그 좌석을 **대행**합니다. 예를 들어 `claude` 만 설치되어 있으면 Claude CLI 가 세 좌석을 모두 맡아 각각 독립된 호출로 토론·리뷰합니다. UI 와 대화록에는 항상 `대행` 으로 표시됩니다. 진짜 3-모델 협업을 하려면 세 CLI 를 모두 설치하세요.

## 채팅 명령

| 입력 | 동작 |
| :-- | :-- |
| `/goal <목표>` | 새 프로젝트 발주. 이전 실행의 메타데이터는 `.agency/runs/<id>/` 로 보관 |
| 일반 메시지 | **끼어들기** — 다음 턴부터 모든 에이전트 프롬프트에 "발주자 개입 메시지(최우선 반영)" 로 주입 |
| `/pause` · `/resume` | 진행 중인 턴이 끝난 뒤 일시정지 / 재개 |
| `/stop` | 즉시 중단 (실행 중인 CLI 프로세스 트리 종료) |
| `/help` | 명령 목록 |

## 동작 방식 — 4단계 파이프라인

```
/goal ─▶ Phase 1 역할 분담 ─▶ Phase 2 실무 수행 ─▶ Phase 3 교차 검증 ─▶ Phase 4 최종 납품
          토론 ≤ 2라운드        턴제 + 파일 락       리뷰 ⇄ 수정 ≤ 3회      report.md
          → plan.json           → workspace/         만장일치 or 2/3 다수결
```

1. **Phase 1 — 역량 평가 및 자율 역할 분담.** 역할은 하드코딩되어 있지 않습니다. 각 에이전트가 목표를 분석해 자신이 맡을 파트를 `[TASK_CLAIM]` 으로 선언하고 `[PLAN]`(JSON) 으로 분담표를 제안합니다. 토론은 **최대 2라운드(3명 × 2 = 6회 발언)** 로 강제 종료되며, 전원이 `[STATUS: AGREED]` 하면 더 일찍 끝납니다. 유효한 분담표가 끝내 안 나오면 정리 턴 → 기본 분담안 순으로 수렴시킵니다. 결과는 `.agency/plan.json`.
2. **Phase 2 — 실무 수행.** 분담표의 Task 를 의존 순서대로 담당 에이전트가 실행합니다. 에이전트형 CLI 는 자신의 도구로 워크스페이스 파일을 직접 만들고, 텍스트 전용 CLI 는 `[FILE_EDIT]` 블록을 내면 오케스트레이터가 대신 기록합니다. 파일 감시자가 변경을 감지해 Diff 를 채팅과 코드 뷰어에 실시간으로 띄웁니다.
3. **Phase 3 — 상호 리뷰 및 보완.** 세 에이전트가 차례로 결과물을 검증하고 `[STATUS: APPROVED]` 또는 `[STATUS: CHANGES_REQUESTED]` 를 냅니다. 수정 요청이 있으면 `@멘션` 된 담당자가 파일을 패치하고 다시 리뷰합니다. **전원 승인**이면 즉시 통과, **수정 루프 3회** 후에는 **2/3 다수결**로 완료 처리하며, 그래도 미달이면 "미합의 종료" 로 명시합니다.
4. **Phase 4 — 최종 납품.** 합의 결과·역할 분담·실행 방법을 담은 최종 보고서가 `.agency/report.md` 와 UI 의 **보고서** 탭에 출력됩니다.

### 공유 메모리 (Blackboard)

각 CLI 는 독립 프로세스라 서로의 말을 들을 수 없으므로, 오케스트레이터가 워크스페이스의 `.agency/` 폴더를 공유 게시판으로 씁니다. 매 턴마다 목표·분담표·최근 대화(길이 제한 내)·사용자 개입 메시지를 프롬프트로 주입합니다.

```
workspace/
├─ (에이전트들이 만든 산출물)
└─ .agency/
   ├─ goal.md            현재 목표
   ├─ plan.json          합의된 역할 분담표
   ├─ state.json         상태 머신의 현재 상태 (단계, 활성 에이전트, 승인 현황)
   ├─ chat_history.md    전체 대화록 (사람·LLM 이 읽는 형식)
   ├─ messages.jsonl     UI 복원용 구조화 로그
   ├─ report.md          최종 보고서
   ├─ locks/             파일 락
   └─ runs/<runId>/      이전 /goal 실행 보관본
```

### 출력 프로토콜

CLI 마다 다른 출력(ANSI 색상, 스피너, 진행 표시줄)은 파서가 제거하고, 에이전트의 응답은 아래 블록으로 통일합니다.

```
[CHAT]  [TASK_CLAIM]  [PLAN]  [REVIEW]  [REPORT]
[FILE_EDIT path="상대/경로"] … [/FILE_EDIT]
[STATUS: AGREED | DONE | APPROVED | CHANGES_REQUESTED]
```

## 안전장치

- **권한 프로필.** 기본값 `safe` 는 CLI 가 워크스페이스 안에서 파일을 읽고 쓰는 것만 자동 승인합니다(`claude --permission-mode acceptEdits`, `codex --full-auto`, `gemini --approval-mode auto_edit`). 에이전트가 테스트·빌드 같은 **셸 명령까지 직접 실행**하게 하려면 `npm start -- --full-access` 로 `full` 프로필을 켭니다. 이 경우 `--dangerously-skip-permissions` 등 확인 생략 플래그가 붙어 **에이전트가 여러분의 계정 권한으로 임의 명령을 실행할 수 있으므로**, 신뢰할 수 있는 목표에만, 가급적 격리된 환경(VM·컨테이너)에서 사용하세요.
- **샌드박스.** CLI 는 워크스페이스를 작업 디렉토리로 실행되고, 오케스트레이터가 기록하는 `[FILE_EDIT]` 와 파일 조회 API 는 워크스페이스 밖·`.agency/`·`.git/` 경로를 거부합니다. 다만 `full` 프로필에서 CLI 가 자체 도구로 하는 행동까지 OS 수준에서 막지는 못합니다 — 그 경계는 각 CLI 의 샌드박스와 프롬프트 지시에 의존합니다.
- **파일 락 & 턴제.** 토론·리뷰 단계에서는 파일 쓰기가 무시되고, 작업 단계에서는 기본적으로 한 번에 한 에이전트만 워크스페이스를 수정합니다(`.agency/locks/` 에 락 파일). `limits.maxParallelTasks` 를 2 이상으로 올리면 분담표의 `files` 가 겹치지 않는 Task 만 병렬 실행합니다.
- **무한 루프 방지.** 토론 라운드·수정 루프·턴당 제한 시간(기본 15분)이 모두 상한을 가집니다.
- **로컬 전용.** 서버는 `127.0.0.1` 에만 바인딩하고, 브라우저의 교차 출처 요청(Origin 이 localhost 가 아닌 요청, JSON 이 아닌 POST)을 거부합니다.

## 설정

`agency.config.example.json` 을 `agency.config.json` 으로 복사해 필요한 값만 남기면 기본값에 병합됩니다.

| 키 | 기본값 | 설명 |
| :-- | :-- | :-- |
| `port` | `4317` | 서버 포트 (`--port`, `AGENCY_PORT`) |
| `workspace` | `./workspace` | 에이전트 작업 폴더 (`--workspace`, `AGENCY_WORKSPACE`) |
| `permissionProfile` | `safe` | `safe` \| `full` (`--full-access`) |
| `fallback` | `substitute` | CLI 미설치 좌석 처리: `substitute`(대행) \| `mock` \| `skip`(제외) |
| `speakingOrder` | `gemini, claude, gpt` | 토론·리뷰 발언 순서 |
| `limits.negotiationRounds` | `2` | 역할 토론 최대 라운드 |
| `limits.maxRevisionLoops` | `3` | 리뷰 → 수정 최대 반복 |
| `limits.turnTimeoutSec` | `900` | CLI 1회 호출 제한 시간 |
| `limits.maxContextChars` | `24000` | 프롬프트에 주입하는 최근 대화 길이 |
| `limits.maxParallelTasks` | `1` | 1 = 완전 턴제 |
| `agents.<id>.candidates` | — | 좌석별 CLI 후보 목록. 앞에서부터 PATH 에 있는 첫 번째를 사용 |

CLI 후보 한 항목의 형식:

```jsonc
{
  "command": "codex",                       // PATH 에서 찾을 실행 파일
  "args": ["exec", "--skip-git-repo-check"],
  "profiles": { "safe": ["--full-auto"], "full": ["--dangerously-bypass-approvals-and-sandbox"] },
  "argsTail": ["-"],                        // 프로필 플래그 뒤에 붙는 인자
  "prompt": "stdin",                        // 프롬프트 전달 방식 (stdin 권장)
  "parser": "text",                         // text | claude-stream-json
  "agentic": true                           // false 면 [FILE_EDIT] 블록으로만 파일 수정
}
```

CLI 버전에 따라 플래그 이름이 다를 수 있습니다. 호출이 실패하면 채팅창에 CLI 의 오류 출력이 그대로 표시되니, 그에 맞춰 `args`/`profiles` 를 조정하세요.

## 프로젝트 구조

```
server/
  index.js         실행 진입점
  app.js           HTTP API + WebSocket + 정적 UI 서빙
  orchestrator.js  4단계 상태 머신, 발언권 중재, 합의 프로토콜
  cli.js           CLI 래퍼 (비대화형 실행, 스트리밍, 타임아웃/중단, 좌석 배정)
  protocol.js      ANSI 제거, 구조화 블록 파서, PLAN 정규화
  prompts.js       공유 컨텍스트 + 단계별 지시문 조립
  blackboard.js    .agency/ 읽기·쓰기
  locks.js         파일 락 매니저
  watcher.js       파일 감시 + Diff
  paths.js         워크스페이스 경로 검증
  mock.js          데모/테스트용 mock 에이전트
  doctor.js        환경 점검
web/               Next.js + Tailwind CSS 관전 UI (정적 빌드 → web/out)
test/              node:test 단위·통합 테스트
workspace/         에이전트 공유 작업 폴더
```

## 개발

```bash
npm test             # 단위 + 통합 테스트 (mock/스크립트 백엔드, CLI 불필요)
npm run dev:server   # 서버 (파일 변경 시 자동 재시작)
npm run dev:web      # Next.js 개발 서버 http://localhost:3000 (4317 번 서버에 접속)
npm run build        # UI 정적 빌드
```

## 알아 둘 점

- 한 서버는 한 번에 하나의 `/goal` 만 실행합니다. 서버가 실행 도중 재시작되면 대화 기록과 파일은 남지만 그 실행은 "중단됨" 으로 표시되며 이어서 재개하지는 않습니다 — 같은 워크스페이스에 `/goal` 을 다시 발주하면 기존 파일 위에서 작업합니다.
- 턴마다 CLI 를 새로 호출하므로 각 구독/요금제의 사용량을 소모합니다. 작은 과제도 보통 12~20회 호출이 필요합니다.
- 대행 모드에서는 같은 모델이 여러 좌석을 맡으므로, 서로 다른 모델의 강점을 결합하는 효과는 없습니다(독립된 호출 간의 교차 검증 효과만 있습니다).
