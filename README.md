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

### 결과물은 어디에 생기나요? — 작업 폴더

에이전트가 만든 파일은 모두 **작업 폴더**에 저장됩니다. 기본값은 프로젝트 안의 `./workspace/` 이고, `--workspace <경로>` 로 바꿀 수 있습니다.

- 서버를 시작하면 터미널에 `작업 폴더 /절대/경로` 가 표시됩니다 (`npm run doctor` 에도 나옵니다).
- 웹 UI 상단의 **📁 작업 폴더 열기** 버튼, 오른쪽 패널 맨 위의 경로 줄(**경로 복사** · **Finder에서 열기**), 왼쪽 패널 맨 아래에서 언제든 확인할 수 있습니다.
- 발주 접수 메시지와 납품 완료 메시지에 폴더 경로와 산출물 목록이 함께 남고, `.agency/report.md` 보고서에도 **작업 폴더**·**산출물** 항목이 들어갑니다.

### 백그라운드 앱으로 실행 (macOS 메뉴 막대)

터미널을 열어 두지 않아도 서버가 계속 돌도록 메뉴 막대 앱으로 설치할 수 있습니다.

```bash
npm run app:mac            # 빌드 → ~/Applications/Trinity Agency.app 설치 → 실행
npm run app:mac:uninstall  # 앱과 로그인 항목 제거
```

- Dock 아이콘 없이 메뉴 막대에 **사람 세 명 아이콘**으로 상주하며, 서버를 백그라운드에서 실행합니다. 작업이 진행 중이면 아이콘이 바뀝니다.
- 메뉴에서 **웹 UI 열기**, **작업 폴더 열기**, **서버 시작·중지·재시작**, **로그 보기**를 할 수 있고, 진행 상태(대기·진행 중·납품 완료, 작업 중인 세션 수, 한도 도달 CLI)를 바로 확인할 수 있습니다.
- **로그인 시 자동 실행**을 켜면 Mac 에 로그인할 때마다 조용히 시작됩니다 (웹 UI 는 자동으로 열지 않음). 로그인 직후 Google Drive 가 아직 연결되지 않았으면 최대 10분 동안 기다렸다가 시작합니다.
- 서버가 죽으면 자동으로 다시 띄웁니다 (1분에 5번 넘게 죽으면 멈추고 메뉴에 오류 표시). 앱을 끄면 서버도 같이 꺼지고, 앱이 강제 종료돼도 서버가 스스로 내려가 포트를 붙잡고 있지 않습니다.
- 이미 `npm start` 로 띄운 서버가 같은 포트에 있으면 새로 띄우지 않고 그 서버에 연결합니다.
- 서버 로그는 `~/Library/Logs/TrinityAgency/server.log` 에 쌓입니다.
- 앱은 **이 저장소 폴더의 서버를 그대로 실행**하므로, 코드를 고치면 메뉴의 **서버 재시작**만 하면 반영됩니다. 저장소를 옮겼다면 **프로젝트 폴더 변경…** 으로 다시 지정하세요.
- 빌드에는 Xcode Command Line Tools(`swiftc`)가 필요합니다. 처음 실행할 때 macOS 가 Google Drive 폴더 접근을 허용할지 물으면 허용하세요.
- 포트는 `defaults write com.trinity-agency.menubar port -int 4400` 으로 바꿀 수 있습니다.

### 다른 프로젝트로 바꾸기

프로젝트 하나는 작업 폴더 하나입니다. 다른 걸 만들고 싶으면 **새 프로젝트**로 시작하세요.

- 화면 왼쪽 위의 **📂 프로젝트 이름 ▾** 버튼을 누르면 **새 프로젝트 시작**과 **프로젝트 목록**이 나옵니다. 메뉴 막대 앱에서는 **새 프로젝트 / 프로젝트 바꾸기…**(⌘N) 입니다.
- 새 프로젝트는 기본 위치(처음에는 `projects/`)에 `<날짜>-<이름>/` 폴더를 새로 만들어 그 안에서 진행하므로 이전 프로젝트의 파일과 섞이지 않습니다. 입력창에서 `/new <목표>` 로 해도 됩니다.
- **작업 폴더를 직접 고를 수 있습니다.** 새 프로젝트 창에서 **폴더 직접 지정**을 고르고 경로를 입력하거나 **찾아보기…**(Finder·탐색기 선택 창)로 고르세요. 없는 폴더면 새로 만들고, 기존 폴더면 그 안의 파일을 이어서 작업합니다.
- **기본 위치 변경…** 으로 새 프로젝트가 만들어질 위치를 바꿀 수 있습니다 (예: `~/Documents/TrinityProjects`). 바꾼 위치는 기억됩니다.
- 목록의 **기존 폴더 열기…** 나 입력창의 `/open <경로>` 로 컴퓨터의 아무 폴더나 작업 폴더로 열 수 있습니다. 한 번 연 폴더는 목록에 남습니다.
- 에이전트가 파일을 쓰고 명령을 실행하는 곳이라 시스템 폴더, 홈 폴더 자체, Trinity Agency 앱 소스 폴더는 작업 폴더로 고를 수 없습니다. 고른 폴더 안에는 대화·상태를 담는 `.agency/` 폴더가 생깁니다.
- 목록에서 이전 프로젝트를 **열기**하면 그 프로젝트의 대화·진행 상태·보고서가 그대로 돌아옵니다.
- 진행 중일 때도 바꿀 수 있습니다. 버튼이 **중단하고 새로 시작**으로 바뀌고, 지금 작업을 중단한 뒤 전환합니다 (만든 파일은 남음).
- 서버를 다시 켜면 마지막으로 연 프로젝트가 열립니다. `--workspace <경로>` 로 폴더를 지정하면 그 폴더가 우선합니다.
- 같은 폴더에서 목표만 바꿔 다시 하려면 `/goal <목표>` 를 쓰세요.

### 필요한 것

- Node.js 20 이상
- 아래 CLI 중 **하나 이상** (설치 후 각 CLI 에서 로그인까지 마쳐야 합니다)

| 좌석 | CLI | 설치 |
| :-- | :-- | :-- |
| Claude | `claude` (Claude Code) | `npm i -g @anthropic-ai/claude-code` |
| GPT | `codex` (또는 텍스트 전용 `llm` / `sgpt`) | `npm i -g @openai/codex` → `codex login` |
| Gemini | `gemini` (Gemini CLI) 또는 `agy` (Antigravity CLI) | `npm i -g @google/gemini-cli` / Antigravity 공식 설치 스크립트 |

Gemini 좌석은 `gemini` 가 없으면 `agy` 를 사용합니다.

**agy 로 Claude·GPT 모델도 쓰기.** Antigravity CLI(`agy`)는 Gemini 외에 Claude·GPT 모델도 실행할 수 있고, 사용 한도가 **"Gemini 모델"과 "Claude·GPT 모델"로 따로** 잡힙니다. 서버는 시작할 때 `agy models` 목록을 읽어(하루 캐시: `.trinity/agy-models.json`) Claude 좌석에 `agy · claude-opus-…` 같은 **같은 회사 모델 후보**를 덧붙입니다. 그래서 `claude` CLI 가 한도에 걸리거나 설치되어 있지 않아도 Claude 좌석은 다른 회사 모델이 아니라 agy 의 Claude 모델로 이어 갑니다 (GPT 모델이 목록에 있으면 GPT 좌석도 같은 방식). 모델을 직접 고르거나 끄려면 설정의 `agyModels` 를 바꾸세요 (`{ "claude": "claude-sonnet-5-5-high", "gpt": false }`).

**CLI 가 없는 좌석은?** 기본 설정(`fallback: "substitute"`)에서는 설치된 CLI 가 그 좌석을 **대행**합니다. 예를 들어 `claude` 만 설치되어 있으면 Claude CLI 가 세 좌석을 모두 맡아 각각 독립된 호출로 토론·리뷰합니다. UI 와 대화록에는 항상 `대행` 으로 표시됩니다. 진짜 3-모델 협업을 하려면 세 CLI 를 모두 설치하세요.

## 채팅 명령

| 입력 | 동작 |
| :-- | :-- |
| `/new <목표>` | **새 폴더**에서 새 프로젝트 시작 (`projects/<날짜>-<이름>/`). 이전 결과물과 섞이지 않음 |
| 일반 메시지 (실행 전) | **기획 대화** — 기획 담당(기본: Claude 좌석)이 질문하며 요구사항을 정리하고, 충분히 구체적이면 **발주서 초안**(`[GOAL]`)을 냅니다. 초안 카드의 **▶ 이 목표로 발주** / **📂 새 폴더에서 발주** 버튼이나 `/goal`(목표 없이)로 바로 발주. 기획 대화는 새 실행의 기록 맨 앞으로 이어집니다 |
| `/goal <목표>` | **지금 프로젝트 폴더**에서 새 목표로 다시 발주. 목표를 비우면 기획 대화의 초안으로 발주. 이전 실행의 대화·메타데이터는 `.agency/runs/<id>/` 로 보관되고, 채팅 위쪽 **📜 실행 기록** 에서 다시 볼 수 있습니다 |
| `/open <경로>` | 그 폴더를 작업 폴더로 열기 (예: `/open ~/Documents/my-app`) |
| `/projects` | 프로젝트 목록 |
| 일반 메시지 (실행 중) | **끼어들기** — 다음 턴부터 모든 에이전트 프롬프트에 "발주자 개입 메시지(최우선 반영)" 로 주입 |
| `/pause` · `/resume` | 진행 중인 턴이 끝난 뒤 일시정지 / 재개 |
| `/stop` | 즉시 중단 (실행 중인 CLI 프로세스 트리 종료) |
| `/help` | 명령 목록 |

## 동작 방식 — 4단계 파이프라인

```
/goal ─▶ Phase 1 역할 분담 ─▶ Phase 2 실무 수행 ─▶ Phase 3 교차 검증 ─▶ Phase 4 최종 납품
          토론 ≤ 2라운드        병렬 + 파일 락       리뷰 ⇄ 수정 ≤ 3회      report.md
          → plan.json           → workspace/         만장일치 or 2/3 다수결
```

1. **Phase 1 — 역량 평가 및 자율 역할 분담.** 역할은 하드코딩되어 있지 않습니다. 각 에이전트가 목표를 분석해 자신이 맡을 파트를 `[TASK_CLAIM]` 으로 선언하고 `[PLAN]`(JSON) 으로 분담표를 제안합니다. 토론은 **최대 2라운드(3명 × 2 = 6회 발언)** 로 강제 종료되며, 전원이 `[STATUS: AGREED]` 하면 더 일찍 끝납니다. 유효한 분담표가 끝내 안 나오면 정리 턴 → 기본 분담안 순으로 수렴시킵니다. 결과는 `.agency/plan.json`.
2. **Phase 2 — 실무 수행.** 분담표의 Task 를 의존 순서대로 담당 에이전트가 실행합니다. 대상 파일이 겹치지 않는 Task 는 동시에 돌고, 한 모델이 여러 Task 를 맡았으면 **세션을 여러 개 열어 병렬로** 수행합니다(아래 참조). 에이전트형 CLI 는 자신의 도구로 워크스페이스 파일을 직접 만들고, 텍스트 전용 CLI 는 `[FILE_EDIT]` 블록을 내면 오케스트레이터가 대신 기록합니다. 파일 감시자가 변경을 감지해 Diff 를 채팅과 코드 뷰어에 실시간으로 띄웁니다.
3. **Phase 3 — 상호 리뷰 및 보완.** 세 에이전트가 차례로 결과물을 검증하고 `[STATUS: APPROVED]` 또는 `[STATUS: CHANGES_REQUESTED]` 를 냅니다. 수정 요청이 있으면 `@멘션` 된 담당자가 파일을 패치하고 다시 리뷰합니다. **전원 승인**이면 즉시 통과, **수정 루프 3회** 후에는 **2/3 다수결**로 완료 처리하며, 그래도 미달이면 "미합의 종료" 로 명시합니다.
4. **Phase 4 — 최종 납품.** 합의 결과·역할 분담·실행 방법을 담은 최종 보고서가 `.agency/report.md` 와 UI 의 **보고서** 탭에 출력됩니다.

### 병렬 실행 — 한 모델의 다중 세션

Phase 2 에서는 `limits.maxParallelTasks`(기본 4)개까지 Task 를 동시에 실행합니다. 같은 모델이 맡은 Task 라도 `limits.sessionsPerAgent`(기본 2)개까지 **별도의 CLI 프로세스(세션)** 로 동시에 수행합니다. 채팅과 왼쪽 패널에는 `Claude #1`, `Claude #2` 처럼 세션 번호가 표시됩니다.

- 동시에 도는 Task 끼리는 분담표의 `files` 가 겹치지 않아야 합니다. 겹치면 파일 락이 풀릴 때까지 기다립니다.
- `files` 가 비어 있는 Task 는 워크스페이스 전체를 잠그고 단독으로 실행됩니다.
- 역할 분담 단계에서 에이전트에게 이 규칙을 알려 주므로, 독립적인 작업은 파일을 나눠 병렬 실행되도록 분담표를 짭니다.
- 완전 턴제로 돌리려면 `maxParallelTasks: 1`, 모델당 한 세션만 쓰려면 `sessionsPerAgent: 1` 로 설정하세요.

### 사용 한도 도달 시 자동 백업

CLI 가 구독·요금제의 **사용 한도**("You've hit your limit", `429 Too Many Requests`, `RESOURCE_EXHAUSTED`, `insufficient_quota` 등)로 실패하면, 재시도하지 않고 **같은 턴을 다른 CLI 가 즉시 이어받습니다.**

1. 백업 순서는 ① 같은 좌석에 설치된 다른 후보 CLI(예: Gemini 좌석의 `gemini` → `agy`, Claude 좌석의 `claude` → `agy · Claude 모델`) → ② 다른 좌석의 CLI(발언 순서대로)입니다. agy 는 모델 묶음(Gemini / Claude·GPT)별로 한도를 따로 셉니다.
   - **시작 전 확인:** 발주할 때 `agy usage` 로 남은 한도를 먼저 조회해, 이미 바닥난 묶음(예: Gemini 5시간 한도 0%)은 첫 턴부터 건너뛰고 누가 대신 맡는지 채팅에 알립니다.
2. 한도에 걸린 CLI 는 오류 문구의 재설정 시각(예: `resets 11:40pm`, `try again in 25 minutes`)까지 제외됩니다. 시각을 읽지 못하면 `limits.quotaCooldownMin`(기본 30분) 동안 제외합니다. 그동안 그 좌석의 턴은 계속 백업 CLI 가 맡고, 시각이 지나면 원래 CLI 로 돌아갑니다.
3. 좌석(역할)은 그대로 유지되고, 채팅에는 `⛽ Gemini CLI(agy) 백업` 처럼 누가 이어받았는지 표시됩니다. 왼쪽 팀 패널에는 한도가 풀리는 시각이 나옵니다.
4. 모든 CLI 가 한도에 걸리면 그 턴은 건너뛰고, 가장 빠른 재설정 시각을 채팅에 알립니다.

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

- **권한 프로필.** 기본값 `safe` 는 CLI 가 워크스페이스 안에서 파일을 읽고 쓰는 것만 자동 승인합니다(`claude --permission-mode acceptEdits`, `codex --sandbox workspace-write`, `gemini --approval-mode auto_edit`). 에이전트가 테스트·빌드 같은 **셸 명령까지 직접 실행**하게 하려면 `npm start -- --full-access` 로 `full` 프로필을 켭니다. 이 경우 `--dangerously-skip-permissions` 등 확인 생략 플래그가 붙어 **에이전트가 여러분의 계정 권한으로 임의 명령을 실행할 수 있으므로**, 신뢰할 수 있는 목표에만, 가급적 격리된 환경(VM·컨테이너)에서 사용하세요.
- **샌드박스.** CLI 는 워크스페이스를 작업 디렉토리로 실행되고, 오케스트레이터가 기록하는 `[FILE_EDIT]` 와 파일 조회 API 는 워크스페이스 밖·`.agency/`·`.git/` 경로를 거부합니다. 다만 `full` 프로필에서 CLI 가 자체 도구로 하는 행동까지 OS 수준에서 막지는 못합니다 — 그 경계는 각 CLI 의 샌드박스와 프롬프트 지시에 의존합니다.
- **파일 락.** 토론·리뷰 단계에서는 파일 쓰기가 무시되고, 작업 단계에서는 분담표의 `files` 단위로 락을 걸어(`.agency/locks/`) 같은 파일을 두 세션이 동시에 수정하지 못하게 합니다. 대상 파일이 없는 Task 와 Phase 3 의 수정 턴은 워크스페이스 전체 락으로 단독 실행합니다. 에이전트형 CLI 가 자체 도구로 하는 쓰기까지 락이 강제하지는 못하므로, 대상 파일 밖은 수정하지 말라는 지시를 프롬프트로 함께 줍니다.
- **한글 경로.** Google Drive 같은 동기화 폴더는 한글 경로를 NFD(자모 분리형)로 돌려줘 CLI 의 권한 검사가 워크스페이스 안의 파일을 "밖"으로 오판할 수 있습니다. 이를 막기 위해 `addDirFlag` 가 있는 CLI(`claude`, `agy`)에는 작업 폴더를 NFC·NFD 두 형태로 추가 허용합니다.
- **감시 제외.** 빌드 산출물·의존성 폴더(`target/`, `node_modules/`, `.venv/`, `dist/`, `build/` 등)와 작업 폴더의 `.gitignore` 규칙에 걸리는 경로는 파일 감시·파일 트리에서 뺍니다. macOS·Windows 에서는 폴더 전체를 핸들 하나로 감시합니다 (파일마다 핸들을 열면 Rust `target/` 같은 큰 폴더에서 핸들이 바닥나 CLI 를 실행하지 못합니다 — `spawn EBADF`).
- **즉시 중단.** 에이전트가 한 명도 응답하지 못하거나(로그인·설치 문제) 프로세스를 만들 수 없는 시스템 오류가 나면, 빈 계획으로 다음 단계로 넘어가지 않고 원인과 함께 바로 실패로 끝냅니다.
- **무한 루프 방지.** 토론 라운드·수정 루프·턴당 제한 시간(기본 15분)이 모두 상한을 가집니다.
- **로컬 전용.** 서버는 `127.0.0.1` 에만 바인딩하고, 브라우저의 교차 출처 요청(Origin 이 localhost 가 아닌 요청, JSON 이 아닌 POST)을 거부합니다.

## 설정

`agency.config.example.json` 을 `agency.config.json` 으로 복사해 필요한 값만 남기면 기본값에 병합됩니다.

| 키 | 기본값 | 설명 |
| :-- | :-- | :-- |
| `port` | `4317` | 서버 포트 (`--port`, `AGENCY_PORT`) |
| `workspace` | `./workspace` | 기본 작업 폴더. 지정하면 마지막 프로젝트 복원보다 우선 (`--workspace`, `AGENCY_WORKSPACE`) |
| `projectsDir` | `./projects` | 새 프로젝트 폴더가 만들어지는 곳. 화면의 **기본 위치 변경…** 으로 바꾸면 그 값이 우선 (`.trinity/settings.json` 에 저장) |
| `permissionProfile` | `safe` | `safe` \| `full` (`--full-access`) |
| `fallback` | `substitute` | CLI 미설치 좌석 처리: `substitute`(대행) \| `mock` \| `skip`(제외) |
| `speakingOrder` | `gemini, claude, gpt` | 토론·리뷰 발언 순서 |
| `limits.negotiationRounds` | `2` | 역할 토론 최대 라운드 |
| `limits.maxRevisionLoops` | `3` | 리뷰 → 수정 최대 반복 |
| `limits.turnTimeoutSec` | `900` | CLI 1회 호출 제한 시간 |
| `limits.maxContextChars` | `24000` | 프롬프트에 주입하는 최근 대화 길이 |
| `limits.maxParallelTasks` | `4` | Phase 2 동시 실행 Task 수. 1 = 완전 턴제 |
| `limits.sessionsPerAgent` | `2` | 한 모델이 동시에 여는 CLI 세션 수 |
| `limits.retries` | `1` | 일반 실패 시 재시도 횟수 (한도 도달은 재시도 대신 즉시 백업) |
| `limits.quotaCooldownMin` | `30` | 한도 재설정 시각을 모를 때 그 CLI 를 제외하는 시간(분) |
| `agyModels` | `{ "claude": "auto", "gpt": "auto" }` | 좌석마다 agy 로 같은 회사 모델을 돌리는 백업 후보. `"auto"` = `agy models` 에서 자동 선택, 모델 ID 지정, `false` = 끔 |
| `briefAgent` | (Claude 좌석) | 발주 전 기획 대화를 맡을 좌석 ID |
| `agents.<id>.candidates` | — | 좌석별 CLI 후보 목록. 앞에서부터 PATH 에 있는 첫 번째를 사용하고, 나머지 설치된 후보는 한도 백업용 |

CLI 후보 한 항목의 형식:

```jsonc
{
  "command": "codex",                       // PATH 에서 찾을 실행 파일
  "args": ["exec", "--skip-git-repo-check"],
  "profiles": { "safe": ["--sandbox", "workspace-write"], "full": ["--dangerously-bypass-approvals-and-sandbox"] },
  "argsTail": ["-"],                        // 항상 맨 뒤에 붙는 인자 (위치 인자)
  "addDirFlag": "--add-dir",                // (선택) 작업 폴더를 추가 허용하는 플래그 — 한글 경로 대응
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
  quota.js         사용 한도 감지, 재설정 시각 파싱, 한도 도달 CLI 관리
  protocol.js      ANSI 제거, 구조화 블록 파서, PLAN 정규화
  prompts.js       공유 컨텍스트 + 단계별 지시문 조립
  blackboard.js    .agency/ 읽기·쓰기
  locks.js         파일 락 매니저
  watcher.js       파일 감시 + Diff
  ignore.js        감시 제외 규칙 (빌드 산출물 폴더 + .gitignore)
  agy.js           Antigravity CLI 모델 목록·모델 선택·남은 한도 조회
  paths.js         워크스페이스 경로 검증
  mock.js          데모/테스트용 mock 에이전트
  doctor.js        환경 점검
  projects.js      프로젝트(작업 폴더) 목록·생성·마지막 프로젝트 기억
  parent-watch.js  관리 앱이 종료되면 서버도 내려가게 하는 감시
desktop/macos/     메뉴 막대 앱 (Swift 소스 + 빌드·설치 스크립트)
web/               Next.js + Tailwind CSS 관전 UI (정적 빌드 → web/out)
test/              node:test 단위·통합 테스트
workspace/         기본 작업 폴더
projects/          새 프로젝트마다 만들어지는 작업 폴더 (git 에서 제외)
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
- 턴마다 CLI 를 새로 호출하므로 각 구독/요금제의 사용량을 소모합니다. 작은 과제도 보통 12~20회 호출이 필요하고, 다중 세션을 쓰면 짧은 시간에 더 많이 소모합니다. 한도에 걸리면 다른 CLI 가 이어받지만, 백업 CLI 는 그 좌석 고유의 모델이 아니라는 점에 유의하세요.
- 대행 모드에서는 같은 모델이 여러 좌석을 맡으므로, 서로 다른 모델의 강점을 결합하는 효과는 없습니다(독립된 호출 간의 교차 검증 효과만 있습니다).
