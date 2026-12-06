import { NextResponse, type NextRequest } from "next/server";

// 이 파일은 Next.js 16의 proxy 규약을 따른다. 모든 요청(화면·정적 파일 포함)에서 실행된다.
//
// ① 접근 잠금(선택): 환경 변수 SUEON_ACCESS_PASSWORD가 있으면 모든 요청에 비밀번호(HTTP 기본 인증)를 요구한다.
//    공개 전 시험 서버를 정해진 사람만 쓰게 할 때 배포 설정에만 넣는다. 값이 없으면(로컬 개발 등) 잠그지 않는다.
// ② 공개 배포 권한을 확인하지 않은 데이터 차단: 예전 촬영 자료로 만든 동작·견본은 운영 모드에서 기본적으로 막는다.
//    시나리오 문장 통째 동작(/motions/scenario)과 카메라 인식 견본(/signs)도 같은 규칙.
const BLOCKED_DATA_PATHS = ["/motions/sample/", "/motions/stabilized/", "/motions/sueon_dict/", "/motions/scenario/", "/motions/gesture/", "/signs/"];
// 예전 동작 폴더 두 종류(이름이 _real02, _gloss 로 끝나는 폴더)도 같은 규칙으로 막는다
const BLOCKED_OLD_MOTION = /^\/motions\/[a-z]+_(real02|gloss)\//;

function authorized(request: NextRequest, password: string) {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Basic ")) return false;
  try {
    const decoded = atob(header.slice(6));
    return decoded.slice(decoded.indexOf(":") + 1) === password; // 아이디는 아무거나, 비밀번호만 확인
  } catch {
    return false;
  }
}

// 앱 설치(홈 화면에 추가)에 필요한 파일은 비밀번호 없이 받게 둔다: 브라우저가 이 파일들을 로그인 정보 없이 요청하기 때문. 민감한 내용 없음
const INSTALL_FILES = ["/manifest.webmanifest", "/sw.js", "/icons/"];

export function proxy(request: NextRequest) {
  const password = process.env.SUEON_ACCESS_PASSWORD;
  const installFile = INSTALL_FILES.some((p) => request.nextUrl.pathname === p || (p.endsWith("/") && request.nextUrl.pathname.startsWith(p)));
  if (password && !installFile && !authorized(request, password)) {
    return new NextResponse("비밀번호가 필요합니다.", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="SUEON test", charset="UTF-8"' } });
  }
  const path = request.nextUrl.pathname;
  if ((BLOCKED_DATA_PATHS.some((p) => path.startsWith(p)) || BLOCKED_OLD_MOTION.test(path)) && process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_SUEON_ALLOW_SAMPLE_PUBLIC !== "true") {
    return new NextResponse("이 데이터는 외부 배포 권한 검증 전입니다.", { status: 403 });
  }
  return NextResponse.next();
}
