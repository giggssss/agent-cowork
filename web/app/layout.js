import './globals.css';

export const metadata = {
  title: 'Trinity Agency',
  description: 'Claude · GPT · Gemini 멀티 LLM 자율 협업 플랫폼',
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0d1017',
};

export default function RootLayout({ children }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
