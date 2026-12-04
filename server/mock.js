// Mock 에이전트 — CLI 없이 전체 파이프라인을 시연/테스트하기 위한 스크립트된 가짜 에이전트.
// 실제 LLM 이 아니며, 목표와 무관하게 정해진 예시 산출물(간단한 카운터 웹앱)을 만든다.

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('중단되었습니다'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('중단되었습니다'));
    }, { once: true });
  });

const PITCH = {
  claude: '프론트엔드 UI 컴포넌트와 클린 코드 구현에 강점이 있으니 메인 코딩 파트를 맡겠습니다.',
  gpt: '상태 관리 로직 검증과 테스트 코드 작성, 디버깅 파트를 맡는 것이 유리하다고 봅니다.',
  gemini: '요구사항을 분석해 작업 목록을 나누고, 전체 구조 설계와 문서화·엣지 케이스 검증을 맡겠습니다.',
};

const CLAIM = {
  claude: '- T2: 메인 UI 구현 (`index.html`)',
  gpt: '- T3: 핵심 로직 테스트 작성 (`logic.test.js`)',
  gemini: '- T1: 요구사항 정리 및 설계 문서 (`DESIGN.md`)',
};

function mockPlan(goal) {
  return {
    summary: `[MOCK] "${goal}" 을(를) 3개 Task 로 분할`,
    roles: {
      gemini: '요구사항 분석 · 구조 설계 · 문서화',
      claude: '메인 UI/코드 구현',
      gpt: '로직 검증 · 테스트 · 디버깅',
    },
    tasks: [
      { id: 'T1', title: '요구사항 정리 및 설계 문서', description: '목표를 분석해 DESIGN.md 작성', owner: 'gemini', files: ['DESIGN.md'], dependsOn: [] },
      { id: 'T2', title: '메인 UI 구현', description: 'index.html 에 동작하는 화면 구현', owner: 'claude', files: ['index.html'], dependsOn: ['T1'] },
      { id: 'T3', title: '핵심 로직 테스트 작성', description: 'logic.test.js 작성', owner: 'gpt', files: ['logic.test.js'], dependsOn: ['T2'] },
    ],
  };
}

const HTML_V1 = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Mock Deliverable</title>
</head>
<body>
  <h1>Mock 산출물</h1>
  <p>카운터: <span id="count">0</span></p>
  <button id="inc">+1</button>
  <script>
    let count = 0;
    setInterval(() => {}, 1000); // 의미 없는 타이머 (리뷰에서 지적될 예정)
    document.getElementById('inc').addEventListener('click', () => {
      count += 1;
      document.getElementById('count').textContent = count;
    });
  </script>
</body>
</html>
`;

const HTML_V2 = HTML_V1.replace("    setInterval(() => {}, 1000); // 의미 없는 타이머 (리뷰에서 지적될 예정)\n", '');

function fileContentFor(task, goal) {
  const file = task?.files?.[0] || `${(task?.id || 'task').toLowerCase()}.md`;
  if (file.endsWith('.html')) return [file, HTML_V1];
  if (file.endsWith('.test.js')) {
    return [
      file,
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\n\nconst increment = (n) => n + 1;\n\ntest('카운터는 1씩 증가한다', () => {\n  assert.equal(increment(0), 1);\n  assert.equal(increment(41), 42);\n});\n`,
    ];
  }
  return [file, `# 설계 문서 (MOCK)\n\n## 목표\n${goal}\n\n## 구조\n- \`index.html\` : 단일 페이지 UI\n- \`logic.test.js\` : 핵심 로직 테스트\n\n## 엣지 케이스\n- 빠른 연속 클릭\n- 백그라운드 탭 전환\n`];
}

function respond(agentId, meta) {
  const { mode, goal = '', round = 1, task, loop = 0, isLastSpeaker } = meta;
  switch (mode) {
    case 'negotiate': {
      if (round === 1) {
        let out = `[CHAT]\n(mock) ${PITCH[agentId] || '남은 작업과 교차 리뷰를 맡겠습니다.'}\n\n[TASK_CLAIM]\n${CLAIM[agentId] || '- 교차 리뷰'}\n`;
        if (isLastSpeaker) {
          out += `\n[CHAT]\n앞선 제안을 종합해 역할 분담표를 정리했습니다.\n\n[PLAN]\n\`\`\`json\n${JSON.stringify(mockPlan(goal), null, 2)}\n\`\`\`\n`;
        }
        return out;
      }
      return `[CHAT]\n(mock) 정리된 분담표에 동의합니다. 바로 시작하죠.\n\n[STATUS: AGREED]\n`;
    }
    case 'plan_compile':
      return `[PLAN]\n\`\`\`json\n${JSON.stringify(mockPlan(goal), null, 2)}\n\`\`\`\n`;
    case 'execute': {
      const [file, content] = fileContentFor(task, goal);
      return `[CHAT]\n(mock) ${task?.id || ''} "${task?.title || ''}" 작업을 완료했습니다. \`${file}\` 을(를) 작성했습니다.\n\n[FILE_EDIT path="${file}"]\n${content}[/FILE_EDIT]\n\n[STATUS: DONE]\n`;
    }
    case 'review': {
      if (agentId === 'gpt' && loop === 0) {
        return `[REVIEW]\n(mock) 전체적으로 동작하지만 결함이 하나 있습니다.\n- [@claude] \`index.html\`: 아무 일도 하지 않는 \`setInterval\` 이 남아 있어 백그라운드 탭에서 불필요하게 깨어납니다. 제거가 필요합니다.\n\n[STATUS: CHANGES_REQUESTED]\n`;
      }
      return `[REVIEW]\n(mock) 요구사항 대비 결함을 찾지 못했습니다. 납품 가능합니다.\n\n[STATUS: APPROVED]\n`;
    }
    case 'fix':
      return `[CHAT]\n(mock) 지적을 수용해 불필요한 타이머를 제거했습니다.\n\n[FILE_EDIT path="index.html"]\n${HTML_V2}[/FILE_EDIT]\n\n[STATUS: DONE]\n`;
    case 'report':
      return `[REPORT]\n## 결과물 요약 (MOCK)\n목표: ${goal}\n\n| 파일 | 설명 |\n| :-- | :-- |\n| \`DESIGN.md\` | 요구사항·구조 문서 |\n| \`index.html\` | 메인 화면 |\n| \`logic.test.js\` | 로직 테스트 |\n\n## 실행 방법\n1. 워크스페이스의 \`index.html\` 을 브라우저로 엽니다.\n2. 테스트: \`node --test logic.test.js\`\n\n> 이 보고서는 mock 에이전트가 생성한 예시입니다. 실제 LLM 산출물이 아닙니다.\n`;
    case 'brief': {
      const want = String(meta.userText || '프로젝트').trim();
      return `[CHAT]\n(mock) "${want}" 을(를) 원하시는군요. 웹 앱으로, 혼자 쓰는 용도로 가정해 발주서를 정리했습니다. 바꿀 점이 있으면 말씀해 주세요.\n\n[GOAL]\n${want} — 반응형 단일 페이지 웹 앱. 데이터는 브라우저 로컬 저장소에 보관하고, 핵심 로직 테스트를 포함한다. 완료 기준: index.html 을 열면 바로 동작.\n`;
    }
    default:
      return `[CHAT]\n(mock) 확인했습니다.\n`;
  }
}

export function createMockBackend(agentId, { delayMs = Number(process.env.AGENCY_MOCK_DELAY ?? 25) } = {}) {
  return {
    kind: 'mock',
    command: 'mock',
    agentic: false,
    async run({ meta = {}, signal, onChunk, onActivity }) {
      try {
        const text = respond(meta.agentId || agentId, meta);
        onActivity?.('mock 에이전트 응답 생성 중');
        // 실제 CLI 처럼 조각 단위로 스트리밍한다
        const size = 48;
        for (let i = 0; i < text.length; i += size) {
          if (delayMs) await sleep(delayMs, signal);
          else if (signal?.aborted) throw new Error('중단되었습니다');
          onChunk?.(text.slice(i, i + size));
        }
        return { ok: true, text };
      } catch (e) {
        return { ok: false, text: '', error: e.message };
      }
    },
  };
}
