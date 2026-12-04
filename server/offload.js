// 클라우드 동기화 폴더(iCloud 의 "데스크탑 및 문서", Google Drive 스트리밍 등)는 용량을 아끼려고
// 파일 내용을 지우고 자리표시자만 남겨 둔다(dataless). 그런 파일을 동기식으로 읽으면 내려받을 때까지
// 서버 전체가 멈추고, 동기화가 막혀 있으면 영영 돌아오지 않는다. 읽기 전에 걸러낸다.
import fs from 'node:fs';

/** macOS 에서 내용이 내려받아져 있지 않은 파일인지 (크기는 있는데 디스크 블록이 0) */
export function isOffloaded(file, platform = process.platform) {
  if (platform !== 'darwin') return false;
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size > 0 && st.blocks === 0;
  } catch {
    return false;
  }
}

/** 내려받아져 있지 않으면 읽지 않고 오류를 던지는 readFileSync */
export function readLocalFile(file, encoding) {
  if (isOffloaded(file)) {
    const e = new Error(`클라우드에만 있고 이 컴퓨터에 내려받아져 있지 않은 파일이라 읽지 않았습니다: ${file}`);
    e.code = 'EOFFLOADED';
    throw e;
  }
  return fs.readFileSync(file, encoding);
}
