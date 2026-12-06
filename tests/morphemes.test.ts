import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { matchSentence, playableEntries } from "../src/lib/matcher.ts";

const load = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const entries = load("../data/expressions.json").entries;

test("미확인 표현을 자동으로 수어 표현에 치환하지 않는다", () => {
  const seg = matchSentence("운전면허증을 갱신해요", entries);
  assert.deepEqual(seg.map((s) => s.status), ["unsupported", "unsupported"]);
});

// 정적 경로 검증이다. 실제 Next.js proxy 차단 확인은 빌드된 서버에서 수행해야 한다.
test("기존 원본과 새 안정화 파생 모션 모두 공개 배포 차단 경로에 포함된다", () => {
  const proxySource = readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  // 차단 목록(BLOCKED_DATA_PATHS)에 막아야 할 경로가 모두 있어야 한다
  const list = proxySource.match(/BLOCKED_DATA_PATHS = \[([^\]]*)\]/)?.[1] ?? "";
  for (const p of ["/motions/sample/", "/motions/stabilized/", "/motions/scenario/", "/signs/"]) {
    assert.ok(list.includes(`"${p}"`), `${p} 차단 경로 누락`);
  }
  // 예전 동작 폴더 두 종류(_real02, _gloss)를 막는 규칙도 남아 있어야 한다
  assert.ok(proxySource.includes("BLOCKED_OLD_MOTION.test(path)") && proxySource.includes("(real02|gloss)"), "예전 동작 폴더 차단 규칙 누락");
  assert.match(proxySource, /NODE_ENV === "production"/);
  assert.ok(!/export const config/.test(proxySource), "proxy는 모든 요청에서 실행되어야 함(matcher가 있으면 접근 잠금이 일부 경로에만 걸림)");
});
