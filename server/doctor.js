#!/usr/bin/env node
// 환경 점검 — 각 좌석에 어떤 CLI 가 연결되는지 보여 준다.
import { loadConfig } from './config.js';
import { which, resolveBackends, describeBackends } from './cli.js';

const config = loadConfig();
console.log(`\nTrinity Agency 환경 점검 (Node ${process.version}, ${process.platform})\n`);
console.log('설치된 CLI:');
for (const [id, agent] of Object.entries(config.agents)) {
  for (const c of agent.candidates || []) {
    const found = which(c.command);
    console.log(`  ${found ? '✔' : '✘'} ${c.command.padEnd(8)} (${id} 좌석 후보)${found ? ` → ${found}` : ''}`);
  }
}
const backends = resolveBackends(config);
console.log(`\n좌석 배정 (fallback: ${config.fallback}, 권한 프로필: ${config.permissionProfile}):`);
for (const a of describeBackends(config, backends)) {
  const how = a.kind === 'cli' ? (a.substitutedBy ? `${a.command} CLI 가 대행` : `${a.command} CLI`) : a.kind === 'mock' ? 'mock 에이전트' : '제외';
  console.log(`  - ${a.name.padEnd(7)} ${how}${a.alternates?.length ? `  (한도 백업 후보: ${a.alternates.join(', ')})` : ''}`);
}
const l = config.limits;
console.log(`\n동시 실행: Task 최대 ${l.maxParallelTasks}개 · 모델당 세션 최대 ${l.sessionsPerAgent}개`);
console.log('사용 한도 도달 시: 같은 좌석의 다른 후보 CLI → 다른 좌석의 CLI 순으로 즉시 백업');
console.log(`\n작업 폴더 (결과물 저장 위치):\n  ${config.workspace}`);
const missing = describeBackends(config, backends).filter((a) => a.kind !== 'cli' || a.substitutedBy);
if (missing.length) {
  console.log('\n진짜 3-모델 협업을 하려면 아래 CLI 를 설치하고 각각 로그인하세요:');
  console.log('  Claude : npm i -g @anthropic-ai/claude-code   → claude  (최초 실행 시 로그인)');
  console.log('  GPT    : npm i -g @openai/codex               → codex login');
  console.log('  Gemini : npm i -g @google/gemini-cli          → gemini  (최초 실행 시 로그인)');
  console.log('           또는 Antigravity CLI                → agy     (최초 실행 시 로그인)');
}
console.log('');
