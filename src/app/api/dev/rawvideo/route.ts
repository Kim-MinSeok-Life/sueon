import { readFile } from "node:fs/promises";
import path from "node:path";

// 개발 전용: 역방향 견본을 만들 때 저장소 밖 원본 영상 폴더의 촬영 영상을 이 PC의 개발 서버에서만 읽어 카메라 인식 시험(?camtest=)에 넘긴다.
// 원본 영상은 초상권 때문에 저장소·배포에 절대 넣지 않으므로, 영상을 public으로 옮기지 않고 그 자리에서 읽는다.
// 운영 모드이거나, 폴더 위치(.env.local의 SUEON_RAW_VIDEO_DIR)가 없으면 없는 주소처럼 404를 돌려준다
export async function GET(request: Request) {
  const root = process.env.SUEON_RAW_VIDEO_DIR;
  if (process.env.NODE_ENV === "production" || !root) return new Response("Not Found", { status: 404 });
  const DIR = path.resolve(root);
  const name = new URL(request.url).searchParams.get("name") ?? "";
  // 파일 이름만 받는다(폴더 이동 막기): 한글·영문·숫자·밑줄·하이픈·점·괄호·빈칸, 영상 확장자
  if (!/^[\w가-힣() .-]+\.(mp4|mov|webm)$/i.test(name) || name.startsWith(".")) return new Response("Bad Request", { status: 400 });
  const file = path.join(DIR, name);
  if (path.dirname(file) !== DIR) return new Response("Bad Request", { status: 400 });
  try {
    const data = await readFile(file);
    const type = name.toLowerCase().endsWith(".webm") ? "video/webm" : name.toLowerCase().endsWith(".mov") ? "video/quicktime" : "video/mp4";
    return new Response(new Uint8Array(data), { headers: { "Content-Type": type, "Cache-Control": "no-store" } });
  } catch {
    return new Response("Not Found", { status: 404 });
  }
}
