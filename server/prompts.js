// 프롬프트 빌더 — Blackboard 의 공유 컨텍스트 + 단계별 지시문을 조립한다.
// 역할은 하드코딩하지 않는다: 에이전트가 목표를 보고 스스로 맡을 파트를 제안·합의한다.
import fs from 'node:fs';
import { readLocalFile } from './offload.js';
import path from 'node:path';

const PLAN_SCHEMA = `{
  "summary": "분담안 한 줄 요약",
  "roles": { "<agentId>": "이 과제에서 맡는 역할" },
  "tasks": [
    {
      "id": "T1",
      "title": "작업 제목",
      "description": "무엇을 어떻게 만들지, 완료 기준",
      "owner": "<agentId>",
      "files": ["생성/수정할 파일의 워크스페이스 상대 경로"],
      "dependsOn": ["먼저 끝나야 하는 Task id"]
    }
  ]
}`;

function teamLines(team) {
  return team
    .map((t) => {
      const sub = t.substitutedBy ? ` — ⚠ 전용 CLI 미설치로 ${t.substitutedBy} CLI 가 이 좌석을 대행 중` : '';
      const mock = t.kind === 'mock' ? ' — (mock 에이전트)' : '';
      return `- **${t.name}** (\`${t.id}\`, ${t.vendor}) · 일반적으로 알려진 강점: ${t.profile}${sub}${mock}`;
    })
    .join('\n');
}

function protocolSection({ agentic, agentIds }) {
  const fileRule = agentic
    ? `- 파일 작업은 당신의 CLI 도구(파일 읽기/쓰기/편집)로 **직접** 수행하세요. 도구를 쓸 수 없는 상황이라면 아래 [FILE_EDIT] 블록으로 대신할 수 있습니다.`
    : `- 당신은 파일 시스템에 직접 접근할 수 없습니다. 파일을 만들거나 고치려면 반드시 아래 [FILE_EDIT] 블록을 사용하세요 (오케스트레이터가 대신 기록합니다).`;
  return `## 출력 프로토콜 (반드시 준수)
최종 응답은 아래 구조화 블록으로만 구성하세요. 태그는 줄의 맨 앞에 단독으로 씁니다.

- \`[CHAT]\` : 팀원/발주자에게 하는 말. 간결하게.
- \`[TASK_CLAIM]\` : 당신이 맡겠다고 선언하는 작업 목록 (Phase 1).
- \`[PLAN]\` : 역할 분담표. 아래 스키마의 JSON 을 \`\`\`json 코드펜스로 감싸 작성. owner 는 ${agentIds.map((i) => `"${i}"`).join(' | ')} 중 하나.
- \`[REVIEW]\` : 교차 검증 의견. 결함마다 \`- [@담당자id] \`파일\`: 문제와 수정 제안\` 형식 한 줄.
- \`[REPORT]\` : 최종 보고서 본문 (Phase 4).
- \`[FILE_EDIT path="상대/경로"]\` … \`[/FILE_EDIT]\` : 해당 파일의 **전체 내용**을 그대로 기록 (부분 패치 불가, 생략 표시 금지).
- \`[STATUS: …]\` : 응답 마지막 줄에 하나만. \`AGREED\`(분담안 동의) · \`DONE\`(작업 완료) · \`APPROVED\`(결함 없음, 납품 승인) · \`CHANGES_REQUESTED\`(수정 필요)

${fileRule}

PLAN JSON 스키마:
\`\`\`json
${PLAN_SCHEMA}
\`\`\``;
}

/** 텍스트 전용(비에이전트형) CLI 를 위해 워크스페이스 파일 내용을 프롬프트에 싣는다. */
export function workspaceSnapshot(workspace, tree, { withContents = false, maxChars = 60000 } = {}) {
  const files = tree.filter((e) => e.type === 'file' && !e.path.startsWith('.agency/'));
  if (!files.length) return '(워크스페이스가 비어 있습니다)';
  const listing = files.map((f) => `- ${f.path} (${f.size} bytes)`).join('\n');
  if (!withContents) return listing;
  let out = `${listing}\n`;
  let used = out.length;
  for (const f of files) {
    if (f.size > 200000) continue;
    let content;
    try {
      content = readLocalFile(path.join(workspace, f.path), 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\u0000')) continue;
    const chunk = `\n### ${f.path}\n\`\`\`\n${content}\n\`\`\`\n`;
    if (used + chunk.length > maxChars) {
      out += `\n(나머지 파일 내용은 길이 제한으로 생략)\n`;
      break;
    }
    out += chunk;
    used += chunk.length;
  }
  return out;
}

function planSection(plan, label = '합의된 역할 분담표 (.agency/plan.json)') {
  if (!plan) return '';
  const roles = Object.entries(plan.roles || {})
    .map(([id, role]) => `- ${id}: ${role}`)
    .join('\n');
  const tasks = plan.tasks
    .map(
      (t) =>
        `- **${t.id}** [담당: ${t.owner}${t.status && t.status !== 'pending' ? ` · ${t.status}` : ''}] ${t.title}${t.files?.length ? ` — 파일: ${t.files.join(', ')}` : ''}${t.dependsOn?.length ? ` — 선행: ${t.dependsOn.join(', ')}` : ''}${t.description ? `\n  ${t.description}` : ''}`,
    )
    .join('\n');
  return `## ${label}\n${plan.summary ? `${plan.summary}\n\n` : ''}${roles ? `역할:\n${roles}\n\n` : ''}Task:\n${tasks}`;
}

/** 병렬 실행이 켜져 있으면, 분담표를 병렬 실행에 유리하게 짜도록 안내한다. */
function parallelPlanningNote(limits) {
  const tasks = Math.max(1, limits?.maxParallelTasks || 1);
  const sessions = Math.max(1, limits?.sessionsPerAgent || 1);
  if (tasks <= 1) return '';
  return `
- **병렬 실행:** Phase 2 에서는 대상 파일(\`files\`)이 서로 겹치지 않는 Task 들이 최대 ${tasks}개까지 동시에 실행됩니다.${
    sessions > 1 ? ` 한 팀원이 여러 Task 를 맡으면 그 모델이 세션을 최대 ${sessions}개 열어 동시에 수행합니다.` : ''
  } 서로 독립적인 작업은 파일이 겹치지 않게 나누고 \`files\` 를 정확히 적으세요. 앞선 결과물이 필요한 Task 는 \`dependsOn\` 으로 순서를 지정하세요. \`files\` 를 비우면 그 Task 는 워크스페이스 전체를 잠그고 단독으로 실행됩니다.`;
}

function modeInstruction(mode, meta, ctx) {
  const { agentic, profile, limits } = ctx;
  const editHow = agentic
    ? '도구로 워크스페이스의 파일을 직접 생성/수정하세요.'
    : '[FILE_EDIT] 블록으로 파일 전체 내용을 제출하세요.';
  const shellNote =
    agentic && profile !== 'full'
      ? '\n- 현재 권한 프로필은 safe 입니다: 파일 읽기/쓰기는 가능하지만 셸 명령(테스트 실행, 패키지 설치 등)은 거부될 수 있습니다. 거부되면 멈추지 말고 코드 정독과 논리 검증으로 대신하세요.'
      : '';

  switch (mode) {
    case 'negotiate': {
      if (meta.round === 1) {
        const first = meta.isFirstSpeaker
          ? '당신이 첫 발언자입니다. 목표를 분석해 필요한 작업 목록(Task Breakdown)을 먼저 제안하세요.'
          : '앞선 팀원의 제안을 읽고, 빠진 작업이나 더 나은 분담이 있으면 보완·조율하세요. 같은 말을 반복하지 마세요.';
        const last = meta.isLastSpeaker
          ? '당신은 이번 라운드의 마지막 발언자입니다. 지금까지의 제안을 종합해 **반드시 [PLAN] 블록**으로 전체 역할 분담표를 작성하세요.'
          : '전체 분담안이 이미 그려진다면 [PLAN] 블록으로 초안을 제안해도 좋습니다.';
        return `## 지금 할 일 — Phase 1: 역량 평가 및 자율 역할 분담 (라운드 ${meta.round}/${meta.totalRounds})
1. ${first}
2. 이 과제의 성격에 비추어 **당신이 어느 파트를 맡는 것이 팀에 가장 유리한지** 스스로 평가하고, 근거와 함께 [TASK_CLAIM] 으로 선언하세요. 다른 팀원에게 더 맞는 일은 그 팀원에게 추천하세요. 역할은 미리 정해져 있지 않습니다.
3. ${last}
- 모든 Task 는 정확히 한 명의 owner 를 가져야 하고, 모든 팀원이 구현 또는 검증에 기여해야 합니다. 과제 규모에 맞게 Task 수를 정하세요 (보통 3~8개).${parallelPlanningNote(limits)}
- 이 단계에서는 파일을 만들거나 수정하지 마세요. 토론만 합니다.
- 토론은 최대 ${limits.negotiationRounds}라운드로 강제 종료됩니다. 간결하고 결정적으로 말하세요.`;
      }
      return `## 지금 할 일 — Phase 1: 역할 분담 확정 (라운드 ${meta.round}/${meta.totalRounds}, 마지막 라운드)
위의 "현재 분담안(초안)"을 검토하세요.
- 동의하면 한두 문장으로 확인하고 \`[STATUS: AGREED]\` 로 끝내세요.
- 꼭 필요한 조정이 있을 때만, 이유를 [CHAT] 으로 밝히고 수정된 **전체** [PLAN] 을 다시 제시하세요 (당신은 새 안에 동의한 것으로 간주됩니다).
- 사소한 취향 차이로 합의를 지연시키지 마세요. 이 라운드가 끝나면 최신 분담안으로 확정됩니다.
- 이 단계에서는 파일을 만들거나 수정하지 마세요.`;
    }
    case 'plan_compile':
      return `## 지금 할 일 — 역할 분담표 정리
지금까지의 토론과 각 팀원의 [TASK_CLAIM] 을 종합해 최종 역할 분담표를 **[PLAN] 블록 하나만** 출력하세요. 다른 말은 쓰지 마세요. 파일을 수정하지 마세요.`;
    case 'execute': {
      const t = meta.task;
      return `## 지금 할 일 — Phase 2: 실무 수행
당신에게 배정된 Task 를 지금 완수하세요.

- **${t.id}: ${t.title}**
- 설명: ${t.description || '(없음)'}
- 대상 파일: ${t.files?.length ? t.files.join(', ') : '(지정 없음 — 필요한 파일을 판단해 생성)'}
- 선행 Task: ${t.dependsOn?.length ? t.dependsOn.join(', ') : '없음'}

규칙:
- ${editHow}
- 먼저 워크스페이스의 기존 파일(다른 팀원의 선행 산출물 포함)을 읽고 그것과 맞물리게 작업하세요.
- 당신의 Task 범위만 작업하세요. 다른 팀원 담당 파일을 고쳐야 한다면 직접 고치지 말고 [CHAT] 으로 요청하세요.${
        meta.parallel
          ? `\n- 지금 다른 팀원${meta.sessionsPerAgent > 1 ? `이나 당신의 다른 세션(이 호출은 세션 #${meta.session})` : ''}이 동시에 다른 Task 를 작업 중일 수 있습니다. 위 "대상 파일" 외의 파일은 수정하지 마세요 (파일 락).`
          : ''
      }
- 실제로 동작하는 완성된 결과물을 만드세요. TODO 나 자리표시자를 남기지 마세요.${shellNote}
- 끝나면 [CHAT] 으로 무엇을 만들었고 팀원이 알아야 할 점(인터페이스, 가정)을 3~6줄로 요약하고 \`[STATUS: DONE]\` 으로 마치세요.`;
    }
    case 'review':
      return `## 지금 할 일 — Phase 3: 교차 검증 (리뷰 ${meta.loop + 1}회차 / 수정 루프 최대 ${limits.maxRevisionLoops}회)
워크스페이스의 현재 결과물을 **직접 읽고** 목표 대비 검증하세요. 특히 **다른 팀원이 만든 부분**을 중점적으로 봅니다.
- 확인할 것: 요구사항 충족 여부, 실제 버그·논리 오류, 엣지 케이스, 파일 간 인터페이스 불일치, 실행 방법의 정확성.${shellNote}
- **이 턴에서는 파일을 수정하지 마세요.** 결함은 [REVIEW] 에 \`- [@담당자id] \`파일\`: 문제 → 수정 제안\` 형식으로 적으면 담당자가 고칩니다.
- 이전 리뷰에서 지적된 사항이 제대로 고쳐졌는지도 확인하세요. 이미 해결된 것을 다시 지적하지 마세요.
- 실제 결함이나 요구사항 미충족이 있을 때만 \`[STATUS: CHANGES_REQUESTED]\`. 취향·스타일 수준의 의견은 승인하면서 참고로 남기세요.
- 더 고칠 결함이 없다고 판단하면 \`[STATUS: APPROVED]\`.
- 마지막 줄은 반드시 두 STATUS 중 하나여야 합니다.`;
    case 'fix':
      return `## 지금 할 일 — Phase 3: 리뷰 반영 (수정 루프 ${meta.loop + 1}/${limits.maxRevisionLoops})
아래는 이번 리뷰에서 나온 수정 요청입니다. 당신(@${ctx.agentId})에게 해당하는 항목을 검토하세요.

${meta.feedback}

규칙:
- 타당한 지적은 수용해 ${agentic ? '파일을 직접 패치하세요.' : '[FILE_EDIT] 로 수정된 파일 전체를 제출하세요.'}
- 동의하지 않는 지적은 고치지 말고 [CHAT] 에 근거를 들어 반박하세요.
- 지적과 무관한 리팩터링은 하지 마세요.${shellNote}
- 끝나면 [CHAT] 으로 항목별 처리 결과(수정함/반박함)를 요약하고 \`[STATUS: DONE]\` 으로 마치세요.`;
    case 'report':
      return `## 지금 할 일 — Phase 4: 최종 보고서 작성
팀을 대표해 발주자에게 전달할 최종 완성 보고서를 **[REPORT] 블록 하나**로 작성하세요 (마크다운).
포함할 내용:
1. 결과물 요약 — 무엇을 만들었는가
2. 파일 구성 — 주요 파일과 역할 (워크스페이스를 직접 확인해 정확히)
3. **실행 방법** — 발주자가 그대로 따라 할 수 있는 단계별 명령/절차
4. 검증 내역 — 교차 리뷰에서 발견·수정한 주요 사항
5. 알려진 한계 또는 후속 제안 (있다면)
- 합의 결과: ${meta.consensusLabel}
- 파일을 수정하지 마세요. 사실만 쓰고 확인하지 않은 것을 단정하지 마세요.`;
    default:
      return '## 지금 할 일\n상황을 확인하고 [CHAT] 으로 짧게 응답하세요.';
  }
}

export function buildPrompt(ctx) {
  const { agent, agentId, team, goal, plan, draftPlan, transcript, directives, mode, meta, snapshot } = ctx;
  const self = team.find((t) => t.id === agentId);
  const substituteNote = ctx.backup
    ? `\n> 참고: ${ctx.backup.reason}해, 당신(${ctx.backup.by})이 이 좌석을 **임시로 이어받았습니다**. ${agent.name} 좌석의 관점(${agent.profile})과 맡은 작업을 그대로 이어서 수행하세요. 앞선 시도가 중간에 끊겼을 수 있으니 워크스페이스의 현재 파일 상태부터 확인하세요.\n`
    : self?.substitutedBy
      ? `\n> 참고: \`${agentId}\` 전용 CLI 가 설치되어 있지 않아 당신이 이 좌석을 **대행**합니다. ${agent.name} 좌석의 관점(${agent.profile})을 대변하되, 다른 좌석과 독립적으로 판단하고 실제로 비판적인 검토를 하세요.\n`
      : '';

  const sections = [
    `당신은 멀티 LLM 협업 팀 「Trinity Agency」의 일원인 **${agent.name}** 입니다 (좌석 ID: \`${agentId}\`).
발주자(사용자)가 \`/goal\` 로 맡긴 프로젝트를 팀원들과 기획 → 구현 → 교차 검증 → 납품까지 자율적으로 완수합니다.
발주자는 웹 UI 에서 이 대화를 실시간으로 관전하며 중간에 끼어들 수 있습니다.
${substituteNote}
## 팀
${teamLines(team)}

## 작업 환경
- 현재 작업 디렉토리가 팀 공유 워크스페이스입니다. **이 디렉토리 밖의 파일은 읽지도 쓰지도 마세요.**
- \`.agency/\` 는 오케스트레이터 전용 메타데이터입니다 (goal.md, plan.json, state.json, chat_history.md). 읽기만 가능하며 수정 금지.
- 이 호출은 비대화형 1회성 턴입니다. 질문을 던지고 기다릴 수 없으니, 불확실하면 합리적으로 가정하고 그 가정을 밝히세요.
- 발주자의 목표와 같은 언어로 대화하세요.`,
    protocolSection({ agentic: ctx.agentic, agentIds: team.map((t) => t.id) }),
    `## 프로젝트 목표 (.agency/goal.md)\n${goal}`,
  ];

  if (directives?.length) {
    sections.push(
      `## 발주자 개입 메시지 (최우선 반영)\n${directives.map((d) => `- ${d.text}`).join('\n')}`,
    );
  }
  if (plan) sections.push(planSection(plan));
  else if (draftPlan) {
    sections.push(planSection(draftPlan, `현재 분담안(초안) — @${draftPlan.proposedBy} 제안`));
  }
  if (snapshot) sections.push(`## 워크스페이스 현재 파일\n${snapshot}`);
  sections.push(`## 최근 대화 (.agency/chat_history.md)\n${transcript}`);
  sections.push(modeInstruction(mode, meta, ctx));
  return sections.join('\n\n');
}

/**
 * 기획 대화 — 발주 전에 사용자와 대화하며 목표를 구체화한다. 파일을 수정하지 않고 묻고 정리만 한다.
 * 목표가 충분히 구체적이면 [GOAL] 블록으로 발주서 초안을 낸다 (사용자가 버튼이나 /goal 로 그대로 발주).
 */
export function buildBriefPrompt(ctx) {
  const { agent, agentId, team, transcript, snapshot, lastGoal, goalDraft } = ctx;
  const sections = [
    `당신은 멀티 LLM 협업 팀 「Trinity Agency」의 **${agent.name}** 입니다 (좌석 ID: \`${agentId}\`). 지금은 팀이 일을 시작하기 **전**입니다.
발주자(사용자)와 대화하며 무엇을 만들지 함께 정리하는 **기획 담당**을 맡았습니다. 정리된 목표는 팀 전체(${team.map((t) => t.name).join(', ')})에게 발주서로 전달됩니다.

## 팀
${teamLines(team)}

## 규칙
- **파일을 만들거나 수정하지 마세요.** 워크스페이스는 읽기만 할 수 있습니다 (기존 코드를 개선하는 요청이라면 읽고 파악하세요).
- 한 번에 핵심 질문을 1~3개만, 선택지가 있으면 추천안과 함께 짧게 물으세요. 사용자가 이미 답한 것을 다시 묻지 마세요.
- 사용자가 "알아서", "그대로 진행" 처럼 맡기면 합리적인 기본값으로 정하고 그 가정을 밝히세요.
- 목표가 팀이 바로 착수할 수 있을 만큼 구체적이 되면, 답변 끝에 **[GOAL] 블록**으로 발주서를 작성하세요. 사용자는 화면의 "이 목표로 발주" 버튼으로 바로 발주합니다.
  - [GOAL] 은 그 자체로 완결된 지시문이어야 합니다 (대화를 못 본 팀원도 이해하도록): 만들 것, 핵심 기능, 기술 스택·제약, 완료 기준을 담으세요.
  - 아직 정할 게 남았으면 [GOAL] 을 쓰지 말고 질문만 하세요. 사용자가 요구를 바꾸면 고친 [GOAL] 전체를 다시 쓰세요.
- 사용자와 같은 언어로, 간결하게 대화하세요.

## 출력 형식
[CHAT]
(사용자에게 하는 말: 이해한 내용 요약, 질문 또는 제안)

[GOAL]
(목표가 정리되었을 때만 — 발주서 본문)`,
  ];
  if (lastGoal) sections.push(`## 이 작업 폴더의 직전 목표 (참고)\n${lastGoal}`);
  if (goalDraft) sections.push(`## 지금까지 정리된 발주서 초안\n${goalDraft}`);
  if (snapshot) sections.push(`## 워크스페이스 현재 파일\n${snapshot}`);
  sections.push(`## 대화 (.agency/chat_history.md)\n${transcript}`);
  sections.push('## 지금 할 일\n위 대화의 마지막 발주자 메시지에 답하세요.');
  return sections.join('\n\n');
}
