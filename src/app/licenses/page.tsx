import { readFileSync } from "node:fs";
import path from "node:path";
import type { Metadata } from "next";

// 오픈소스 고지 화면. 앱에 들어간 남의 코드·모델·글꼴·아바타의 저작권과 라이선스 전문을 보여 준다.
// 빌드할 때 node_modules와 licenses/ 폴더의 라이선스 파일을 그대로 읽어 화면에 싣는다(손으로 옮겨 적지 않음).

export const metadata: Metadata = { title: "오픈소스 고지 | 수어온" };
export const dynamic = "force-static";

function readText(...parts: string[]) {
  try {
    // 이 화면은 빌드할 때 한 번만 만들어지므로(force-static) 서버 코드에 파일을 담을 필요가 없다 → 추적 제외 표시
    return readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), ...parts), "utf-8").trim();
  } catch {
    return "(라이선스 파일을 찾지 못했습니다. 아래 주소에서 확인하세요.)";
  }
}

// 버전은 손으로 적지 않고 설치된 패키지 정보에서 읽는다(업그레이드하면 화면도 저절로 바뀜)
function version(...pkg: string[]) {
  try {
    return JSON.parse(readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "node_modules", ...pkg, "package.json"), "utf-8")).version as string;
  } catch {
    return "확인 못 함";
  }
}

interface Item { name: string; version: string; use: string; license: string; url: string; text?: string }

const MIT: Item[] = [
  { name: "Next.js", version: version("next"), use: "웹 앱 뼈대", license: "MIT", url: "https://github.com/vercel/next.js", text: readText("node_modules", "next", "license.md") },
  { name: "React", version: version("react"), use: "화면 구성", license: "MIT", url: "https://github.com/facebook/react", text: readText("node_modules", "react", "LICENSE") },
  { name: "React DOM", version: version("react-dom"), use: "화면 구성", license: "MIT", url: "https://github.com/facebook/react", text: readText("node_modules", "react-dom", "LICENSE") },
  { name: "three.js", version: version("three"), use: "3D 아바타 그리기", license: "MIT", url: "https://github.com/mrdoob/three.js", text: readText("node_modules", "three", "LICENSE") },
  { name: "@pixiv/three-vrm", version: version("@pixiv", "three-vrm"), use: "VRM 아바타 불러오기", license: "MIT", url: "https://github.com/pixiv/three-vrm", text: readText("node_modules", "@pixiv", "three-vrm", "LICENSE") },
];

const APACHE: Item[] = [
  { name: "Google MediaPipe (@mediapipe/tasks-vision)", version: version("@mediapipe", "tasks-vision"), use: "카메라 영상에서 손·몸·얼굴 관절 위치 찾기. 실행 파일(wasm)과 모델 3개(손 hand_landmarker, 몸 pose_landmarker_lite, 얼굴 face_landmarker)를 바꾸지 않고 그대로 씀", license: "Apache License 2.0", url: "https://github.com/google-ai-edge/mediapipe" },
];

const OTHERS: Item[] = [
  { name: "Pretendard 글꼴", version: version("pretendard"), use: "화면 글꼴", license: "SIL Open Font License 1.1", url: "https://github.com/orioncactus/pretendard", text: readText("node_modules", "pretendard", "dist", "LICENSE.txt") },
  { name: "3D 아바타 (VRM1_Constraint_Twist_Sample)", version: "2022", use: "수어를 보여 주는 아바타. 파일 이름만 avatar.vrm으로 바꿈", license: "VRM Public License 1.0 · (c) 2022 pixiv Inc.", url: "https://vrm.dev/licenses/1.0/" },
];

const pre: React.CSSProperties = { whiteSpace: "pre-wrap", fontSize: 12, lineHeight: 1.5, background: "var(--surface)", color: "var(--ink)", border: "1px solid var(--line)", borderRadius: 8, padding: 12, maxHeight: 320, overflow: "auto" };
const cell: React.CSSProperties = { borderBottom: "1px solid #e3e6e8", padding: "8px 6px", textAlign: "left", verticalAlign: "top", fontSize: 14 };

function Table({ items }: { items: Item[] }) {
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", margin: "8px 0 16px" }}>
      <thead><tr><th style={cell}>이름</th><th style={cell}>버전</th><th style={cell}>쓰는 곳</th><th style={cell}>라이선스</th></tr></thead>
      <tbody>
        {items.map((it) => (
          <tr key={it.name}>
            <td style={cell}><a href={it.url} target="_blank" rel="noreferrer">{it.name}</a></td>
            <td style={cell}>{it.version}</td>
            <td style={cell}>{it.use}</td>
            <td style={cell}>{it.license}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function LicensesPage() {
  const apache = readText("licenses", "apache-2.0.txt");
  return (
    <main style={{ maxWidth: 860, margin: "0 auto", padding: "24px 16px 64px", lineHeight: 1.6 }}>
      <p><a href="/">← 수어온으로 돌아가기</a></p>
      <h1 style={{ fontSize: 24 }}>오픈소스 고지</h1>
      <p>수어온은 아래 오픈소스 소프트웨어와 공개 자료를 사용합니다. 각 저작권은 원저작자에게 있습니다.</p>

      <h2 style={{ fontSize: 18, marginTop: 24 }}>1. MIT 라이선스</h2>
      <Table items={MIT} />
      {MIT.map((it) => (
        <details key={it.name} style={{ margin: "6px 0" }}>
          <summary>{it.name} 라이선스 전문</summary>
          <pre style={pre}>{it.text}</pre>
        </details>
      ))}

      <h2 style={{ fontSize: 18, marginTop: 24 }}>2. Apache License 2.0</h2>
      <Table items={APACHE} />
      <details style={{ margin: "6px 0" }}>
        <summary>Apache License 2.0 전문</summary>
        <pre style={pre}>{apache}</pre>
      </details>

      <h2 style={{ fontSize: 18, marginTop: 24 }}>3. 글꼴·아바타</h2>
      <Table items={OTHERS} />
      {OTHERS.filter((it) => it.text).map((it) => (
        <details key={it.name} style={{ margin: "6px 0" }}>
          <summary>{it.name} 라이선스 전문</summary>
          <pre style={pre}>{it.text}</pre>
        </details>
      ))}
      <p style={{ fontSize: 14 }}>VRM Public License 1.0 전문: <a href="https://vrm.dev/licenses/1.0/" target="_blank" rel="noreferrer">vrm.dev/licenses/1.0</a></p>

      <h2 style={{ fontSize: 18, marginTop: 24 }}>4. 수어 자료</h2>
      <ul>
        <li>수어사전 낱말 목록: 국립국어원 한국수어사전 한국어대응표현정보(공공데이터포털 15135637). 형식만 JSON으로 바꿈.</li>
        <li>문법 기준: 국립국어원 「한국수어 문법」(2021). 책의 문장·표·그림은 싣지 않고, 설명된 규칙을 바탕으로 코드를 새로 작성함.</li>
        <li>아바타 단어 동작: 국립국어원 한국수어사전 영상에서 뽑은 관절 좌표를 아바타 뼈대로 수학적으로 옮긴 것. 동작 파일마다 사전 번호를 적음.</li>
        <li>국립국어원 한국수어사전 영상과 영상 속 수어자 얼굴은 앱에 넣지 않습니다.</li>
      </ul>
    </main>
  );
}
