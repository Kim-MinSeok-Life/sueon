import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fixSpelling, lineTextByGlosses, matchScenarioLine, stripParticles, type ScenarioSet } from "../src/lib/scenarios.ts";

const set = JSON.parse(readFileSync(new URL("../public/scenarios/ksl/scenarios.json", import.meta.url), "utf8")) as ScenarioSet;

test("조사를 뗀 대사·변형이 서로 다른 대사끼리 겹치지 않는다", () => {
  const seen = new Map<string, string>();
  for (const s of set.scenarios) for (const l of s.lines) {
    for (const v of [l.korean, ...(l.variants ?? [])]) {
      const k = stripParticles(v);
      const before = seen.get(k);
      assert.ok(before === undefined || before === l.korean, `'${v}'가 '${before}'와 겹침`);
      seen.set(k, l.korean);
    }
  }
});

test("조사만 다르게 입력한 대사도 그 줄로 맞춘다", () => {
  for (const [input, want] of [
    ["서울역 가는 방향 여기예요?", "서울역 가는 방향이 여기예요?"],
    ["약국 안내해 드릴게요", "약국으로 안내해 드릴게요"],
    ["반대편 어떻게 건너가요?", "반대편으로 어떻게 건너가요?"],
    // 변형 대사: '여기 맞아요?'(이 빠짐·있음 모두), '건너가나요?'
    ["서울역 가는 방향 여기 맞아요?", "서울역 가는 방향이 여기예요?"],
    ["서울역 가는 방향이 여기 맞아요?", "서울역 가는 방향이 여기예요?"],
    ["반대편으로 어떻게 건너가나요?", "반대편으로 어떻게 건너가요?"],
    // 맞춤법 틀림 '-ㄹ께요' → '-ㄹ게요', 띄어 쓴 '안내 해'
    ["안내 해 드릴께요", "안내해 드릴게요"],
    ["병원으로 안내할께요", "병원으로 안내해 드릴게요"],
  ]) {
    assert.equal(matchScenarioLine(input, [], set)?.line.korean, want, input);
  }
});

test("시나리오 대사가 아닌 문장은 조사를 떼도 맞추지 않는다", () => {
  for (const input of ["화장실은 어디예요?", "눈이 많이 아파요", "서울역 가요"]) {
    assert.equal(matchScenarioLine(input, [], set), null, input);
  }
});

test("'-ㄹ께요'만 고치고 조사 '께서'·받침 없는 '께'는 그대로 둔다", () => {
  assert.equal(fixSpelling("드릴께요 할께 갈께."), "드릴게요 할게 갈게.");
  assert.equal(fixSpelling("선생님께서 오세요"), "선생님께서 오세요");
  assert.equal(fixSpelling("어머니께 드려요"), "어머니께 드려요");
});

test("역방향: 모든 줄의 수어 순서(숙임·쉼 빼고)가 그 줄의 대사로 돌아온다", () => {
  const map = lineTextByGlosses(set);
  for (const s of set.scenarios) for (const l of s.lines) {
    const cam = (l.glosses ?? []).filter((g) => g !== "숙임" && g !== "쉼");
    assert.equal(map.get(cam.join(" ")), l.korean, cam.join(" "));
  }
});
