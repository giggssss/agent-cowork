#!/usr/bin/env node
// Trinity Agency 서버 실행 진입점
//   node server/index.js [--mock] [--full-access] [--port 4317] [--workspace ./workspace]
import path from 'node:path';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { watchParent } from './parent-watch.js';

const config = loadConfig();
const instance = await createApp(config);

let address;
try {
  address = await instance.listen();
} catch (e) {
  console.error(
    e.code === 'EADDRINUSE'
      ? `포트 ${config.port} 가 이미 사용 중입니다. --port <번호> 로 다른 포트를 지정하세요.`
      : `서버를 시작할 수 없습니다: ${e.message}`,
  );
  process.exit(1);
}

const url = `http://${config.host === '127.0.0.1' ? 'localhost' : config.host}:${address.port}`;
console.log(`\n  Trinity Agency — 멀티 LLM 자율 협업 플랫폼`);
console.log(`  웹 UI        ${url}`);
console.log(`  프로젝트     ${path.basename(config.workspace)}   (📂 프로젝트 버튼 또는 /new 로 새 프로젝트를 별도 폴더에서 시작)`);
console.log(`  작업 폴더    ${config.workspace}   ← 에이전트가 만든 결과물이 여기에 저장됩니다`);
console.log(`  동시 실행    Task 최대 ${config.limits.maxParallelTasks}개 · 모델당 세션 최대 ${config.limits.sessionsPerAgent}개`);
console.log(`  권한 프로필  ${config.permissionProfile}${config.permissionProfile === 'full' ? '  ⚠ 에이전트가 확인 없이 명령을 실행합니다' : ''}`);
console.log(`  팀 구성`);
for (const a of instance.agentsInfo()) {
  const how =
    a.kind === 'cli'
      ? a.substitutedBy
        ? `대행 (${a.display || a.command} CLI)`
        : `${a.display || a.command} CLI`
      : a.kind === 'mock'
        ? 'mock 에이전트'
        : '제외됨';
  const backup = a.alternates?.length ? `  · 한도 시 ${a.alternates.join(', ')}` : '';
  console.log(`    - ${a.name.padEnd(7)} ${how}${backup}${a.note ? `  · ${a.note}` : ''}`);
}
console.log(`\n  브라우저에서 위 주소를 열고 "/goal <목표>" 를 입력하세요. (종료: Ctrl+C)\n`);

let closing = false;
const shutdown = async () => {
  if (closing) process.exit(1);
  closing = true;
  console.log('\n종료 중…');
  await instance.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// 메뉴 막대 앱이 띄운 경우: 앱이 비정상 종료되면 함께 내려간다
watchParent(process.env.AGENCY_PARENT_PID, () => {
  console.log('\n관리 앱이 종료되어 서버도 종료합니다.');
  shutdown();
});
