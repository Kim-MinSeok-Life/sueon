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
test("동작 폴더(시험용 제외)와 카메라 인식 자료가 공개 배포 차단 경로에 포함된다", () => {
  const proxySource = readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  // 차단 목록(BLOCKED_DATA_PATHS)에 카메라 인식 자료가 있어야 한다
  const list = proxySource.match(/BLOCKED_DATA_PATHS = \[([^\]]*)\]/)?.[1] ?? "";
  assert.ok(list.includes(`"/signs/"`), "/signs/ 차단 경로 누락");
  // 동작 폴더는 /motions/test/ 만 빼고 모두 막아야 한다
  const rule = proxySource.match(/const isBlockedMotion = \(p: string\) => ([^;]*);/)?.[1] ?? "";
  assert.ok(rule, "동작 폴더 차단 규칙 누락");
  const isBlockedMotion = new Function("p", `return ${rule};`) as (p: string) => boolean;
  for (const p of ["/motions/sueon_dict/a.json", "/motions/gesture/nod.json", "/motions/anything/x.json"]) assert.ok(isBlockedMotion(p), `${p} 차단 안 됨`);
  assert.ok(!isBlockedMotion("/motions/test/wave.json"), "시험용 동작이 막힘");
  assert.ok(proxySource.includes("isBlockedMotion(path)"), "차단 규칙을 쓰지 않음");
  assert.match(proxySource, /NODE_ENV === "production"/);
  assert.ok(!/export const config/.test(proxySource), "proxy는 모든 요청에서 실행되어야 함(matcher가 있으면 접근 잠금이 일부 경로에만 걸림)");
});
