import { notFound } from "next/navigation";
import { reviewToolsAllowed } from "@/lib/devAccess";

// 수어온사전 대조 화면은 검수용이다. 공개 운영 서버에서는 없는 주소(404)로 처리한다.
// 로컬 개발 서버와 비밀번호가 걸린 시험 서버에서만 열린다(src/lib/devAccess.ts).
export const dynamic = "force-dynamic";

export default function DictLayout({ children }: { children: React.ReactNode }) {
  if (!reviewToolsAllowed()) notFound();
  return children;
}
