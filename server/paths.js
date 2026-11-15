// 워크스페이스 샌드박스 경로 검증
import path from 'node:path';

export const AGENCY_DIR = '.agency';

/**
 * 상대 경로를 워크스페이스 내부의 절대 경로로 해석한다.
 * 워크스페이스를 벗어나거나 (allowAgency 가 아니면) .agency/ 를 가리키면 예외.
 */
export function resolveInWorkspace(workspace, rel, { allowAgency = false } = {}) {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('경로가 비어 있습니다');
  if (rel.includes('\0')) throw new Error('잘못된 경로입니다');
  const cleaned = rel.trim().replace(/\\/g, '/');
  if (path.isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`절대 경로는 허용되지 않습니다: ${rel}`);
  }
  const root = path.resolve(workspace);
  const abs = path.resolve(root, cleaned);
  const relative = path.relative(root, abs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`워크스페이스 밖의 경로입니다: ${rel}`);
  }
  const normalized = relative.split(path.sep).join('/');
  const top = normalized.split('/')[0].toLowerCase();
  if (!allowAgency && top === AGENCY_DIR) {
    throw new Error(`.agency/ 는 오케스트레이터 전용입니다: ${rel}`);
  }
  if (top === '.git') throw new Error(`.git/ 은 수정할 수 없습니다: ${rel}`);
  return { abs, rel: normalized };
}
