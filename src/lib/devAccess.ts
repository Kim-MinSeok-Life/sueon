/**
 * 검수용 화면·경로를 열어도 되는 서버인지.
 * - 로컬 개발 서버: 열림
 * - 비밀번호가 걸린 시험 서버(미리보기 배포): 열림
 * - 공개 서버(운영 배포): 닫힘
 */
export function reviewToolsAllowed(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  return process.env.VERCEL_ENV === "preview" && !!process.env.SUEON_ACCESS_PASSWORD;
}
