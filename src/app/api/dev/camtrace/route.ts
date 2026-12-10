import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// 개발 전용: 카메라 인식 시험(?camtest=영상&debug=1)이 끝나면 화면이 잘라 낸 수어 구간의 프레임 특징을 로컬 파일로 남긴다.
// 견본 만들기·정확도 재기(scripts/build_sign_templates.ts)가 앱과 똑같은 브라우저 처리 결과를 쓰게 하려는 것.
// 운영 모드에서는 없는 주소처럼 404를 돌려주고 아무것도 쓰지 않는다. 저장 위치(public/_check/)는 Git에서 빠져 있다
const DIR = path.join(process.cwd(), "public", "_check", "camtrace");

export async function POST(request: Request) {
  if (process.env.NODE_ENV === "production") return new Response("Not Found", { status: 404 });
  let body: { name?: unknown };
  try { body = await request.json(); } catch { return Response.json({ ok: false, error: "JSON이 아님" }, { status: 400 }); }
  // 파일 이름: 한글·영문·숫자·밑줄·하이픈·점·괄호·빈칸만(경로 이동 막기). 괄호·빈칸은 '눈(신체)'·'차에서 내리다' 같은 단어 이름 때문
  const name = typeof body.name === "string" ? body.name.replace(/[^\w가-힣.() -]/g, "_").slice(0, 120) : "";
  if (!name || name.startsWith(".")) return Response.json({ ok: false, error: "이름 없음" }, { status: 400 });
  await mkdir(DIR, { recursive: true });
  const file = path.join(DIR, `${name}.json`);
  await writeFile(file, JSON.stringify(body), "utf-8");
  return Response.json({ ok: true, file: `public/_check/camtrace/${name}.json` });
}
