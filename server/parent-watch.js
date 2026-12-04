// 부모 프로세스 감시 — 메뉴 막대 앱처럼 서버를 띄운 프로그램이 비정상 종료되면
// 서버가 고아로 남아 포트를 붙잡고 있지 않도록 스스로 내려간다.
//   AGENCY_PARENT_PID=<pid> 환경 변수가 있을 때만 동작한다.

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // 살아 있지만 신호 권한이 없는 경우
  }
}

/**
 * pid 가 사라지면 onGone() 을 한 번 호출한다. 감시를 멈추는 함수를 돌려준다.
 * pid 가 올바르지 않으면 아무것도 하지 않는다.
 */
export function watchParent(pid, onGone, { intervalMs = 3000, alive = isAlive } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return () => {};
  const timer = setInterval(() => {
    if (!alive(n)) {
      clearInterval(timer);
      onGone();
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
