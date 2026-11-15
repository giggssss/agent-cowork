import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { stripAnsi, parseAgentOutput, normalizePlan, unfence, extractJson, elideFileEdits } from '../server/protocol.js';
import { resolveInWorkspace } from '../server/paths.js';

test('stripAnsi: 색상 코드, 스피너, 캐리지 리턴 진행 표시를 제거한다', () => {
  assert.equal(stripAnsi('\u001b[32m초록\u001b[0m 글자'), '초록 글자');
  assert.equal(stripAnsi('⠋ loading\rdone'), 'done');
  assert.equal(stripAnsi('\u001b]0;title\u0007본문'), '본문');
  assert.equal(stripAnsi('a\r\nb'), 'a\nb');
});

test('parseAgentOutput: 블록과 STATUS 를 분리한다', () => {
  const out = parseAgentOutput(`서두 문장입니다.
[CHAT]
안녕하세요 @gpt 님
[TASK_CLAIM]
- T1: UI
[REVIEW]
- [@claude] \`a.js\`: 버그
[STATUS: changes requested]`);
  assert.deepEqual(out.blocks.map((b) => b.type), ['chat', 'chat', 'task_claim', 'review']);
  assert.equal(out.status, 'CHANGES_REQUESTED');
  assert.deepEqual(out.mentions.sort(), ['claude', 'gpt']);
});

test('parseAgentOutput: 태그 없는 출력은 통째로 chat 이 된다', () => {
  const out = parseAgentOutput('그냥 평범한 답변');
  assert.deepEqual(out.blocks, [{ type: 'chat', text: '그냥 평범한 답변' }]);
  assert.equal(out.status, null);
});

test('parseAgentOutput: 같은 줄 태그와 굵은 태그도 인식한다', () => {
  const out = parseAgentOutput('**[CHAT]** 한 줄 대화\n[STATUS: APPROVED]');
  assert.equal(out.blocks[0].type, 'chat');
  assert.equal(out.blocks[0].text, '한 줄 대화');
  assert.equal(out.status, 'APPROVED');
});

test('parseAgentOutput: FILE_EDIT 는 코드펜스를 벗기고, 내부의 태그 모양 줄을 보존한다', () => {
  const out = parseAgentOutput(`[CHAT]
파일을 씁니다
[FILE_EDIT path="src/a.md"]
\`\`\`md
# 제목
[CHAT]
이 줄은 파일 내용이다
\`\`\`
[/FILE_EDIT]
[FILE_EDIT path=b.txt]
plain
[/FILE_EDIT]
[STATUS: DONE]`);
  assert.equal(out.fileEdits.length, 2);
  assert.equal(out.fileEdits[0].path, 'src/a.md');
  assert.equal(out.fileEdits[0].content, '# 제목\n[CHAT]\n이 줄은 파일 내용이다\n');
  assert.equal(out.fileEdits[1].content, 'plain\n');
  assert.deepEqual(out.blocks.map((b) => b.type), ['chat', 'file_edit', 'file_edit']);
  assert.equal(out.status, 'DONE');
});

test('parseAgentOutput: PLAN 의 JSON 을 추출한다', () => {
  const out = parseAgentOutput('[PLAN]\n```json\n{"tasks":[{"id":"T1","title":"a","owner":"claude"},]}\n```');
  assert.equal(out.plan.tasks[0].id, 'T1'); // 후행 쉼표 허용
  const bad = parseAgentOutput('[PLAN]\nJSON 아님');
  assert.equal(bad.plan, null);
  assert.ok(bad.planError);
});

test('unfence / extractJson / elideFileEdits', () => {
  assert.equal(unfence('```js\nconst a = 1;\n```'), 'const a = 1;\n');
  assert.equal(unfence('no fence'), 'no fence\n');
  assert.deepEqual(extractJson('앞말 {"a":1} 뒷말'), { a: 1 });
  assert.equal(extractJson('없음'), null);
  const elided = elideFileEdits('[FILE_EDIT path="x.js"]\n엄청 긴 내용\n[/FILE_EDIT]');
  assert.ok(elided.includes('x.js') && !elided.includes('엄청 긴 내용'));
});

test('normalizePlan: 담당자 별칭 해석, 잘못된 담당자 자동 배정, 의존성 정리', () => {
  const ids = ['gemini', 'claude', 'gpt'];
  const plan = normalizePlan(
    {
      summary: 's',
      roles: { Claude: '구현' },
      tasks: [
        { id: 'T1', title: '설계', owner: 'Gemini' },
        { id: 'T2', title: '구현', owner: 'codex', files: ['.\\src\\a.js'], dependsOn: ['T1', 'T9', 'T2'] },
        { title: '테스트', owner: 'nobody' },
        { owner: 'claude' }, // 제목 없음 → 버림
      ],
    },
    ids,
  );
  assert.equal(plan.tasks.length, 3);
  assert.equal(plan.tasks[0].owner, 'gemini');
  assert.equal(plan.tasks[1].owner, 'gpt');
  assert.deepEqual(plan.tasks[1].files, ['src/a.js']);
  assert.deepEqual(plan.tasks[1].dependsOn, ['T1']);
  assert.equal(plan.tasks[2].owner, 'claude'); // 일이 가장 적은 에이전트
  assert.equal(plan.tasks[2].id, 'T3');
  assert.equal(plan.roles.claude, '구현');
  assert.ok(plan.roles.gemini && plan.roles.gpt);
  assert.equal(normalizePlan({ tasks: [] }, ids), null);
  assert.equal(normalizePlan(null, ids), null);
});

test('resolveInWorkspace: 샌드박스 탈출과 .agency 쓰기를 막는다', () => {
  const ws = path.join(os.tmpdir(), 'ta-ws');
  assert.equal(resolveInWorkspace(ws, 'src/../a.txt').rel, 'a.txt');
  assert.equal(resolveInWorkspace(ws, 'dir\\b.txt').rel, 'dir/b.txt');
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:\\Windows\\x', '.agency/plan.json', '.AGENCY/x', '.git/config', '', '.']) {
    assert.throws(() => resolveInWorkspace(ws, bad), undefined, bad);
  }
  assert.equal(resolveInWorkspace(ws, '.agency/plan.json', { allowAgency: true }).rel, '.agency/plan.json');
});
