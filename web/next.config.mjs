/** @type {import('next').NextConfig} */
const nextConfig = {
  // 정적 사이트로 내보내 오케스트레이터 서버(server/app.js)가 web/out 을 그대로 서빙한다
  output: 'export',
  images: { unoptimized: true },
  reactStrictMode: true,
  // 루트와 web/ 에 각각 lockfile 이 있으므로 Turbopack 루트를 명시한다
  turbopack: { root: import.meta.dirname },
};

export default nextConfig;
