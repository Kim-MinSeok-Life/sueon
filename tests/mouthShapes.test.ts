import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_OPEN, mouthAt, syllableVisemes } from "../src/lib/mouthShapes.ts";

test("입 모양: 음절마다 모음에 맞는 모양, 괄호 설명은 뺌", () => {
  assert.deepEqual(syllableVisemes("가다").map(([v]) => v), ["aa", "aa"]);
  assert.deepEqual(syllableVisemes("눈(신체)").map(([v]) => v), ["ou"]);
  assert.deepEqual(syllableVisemes("여기").map(([v]) => v), ["aa", "ih"]);
  assert.deepEqual(syllableVisemes("?"), []);
});

test("입 모양: 구간 밖은 닫힘, 음절 가운데서 가장 크게 열고 MAX_OPEN을 넘지 않음", () => {
  const zero = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  assert.deepEqual(mouthAt("가다", 1, 2, 0.5), zero);
  assert.deepEqual(mouthAt("가다", 1, 2, 2.5), zero);
  const mid = mouthAt("가다", 1, 2, 1.25);
  assert.ok(Math.abs(mid.aa - MAX_OPEN) < 1e-9);
  for (let t = 1; t <= 2; t += 0.01) {
    const w = mouthAt("여기", 1, 2, t);
    for (const v of Object.values(w)) assert.ok(v >= 0 && v <= MAX_OPEN + 1e-9);
  }
  // 두 번째 음절(기)은 ih
  assert.ok(mouthAt("여기", 1, 2, 1.75).ih > 0);
});
