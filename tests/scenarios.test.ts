import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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

test("역방향: 서울역 대사는 여섯 단어를 순서대로 다 했을 때만 그 대사로 바뀐다", async () => {
  const want = ["서울", "기차역", "가다", "곳", "여기", "맞다"];
  const map = lineTextByGlosses(set);
  assert.equal(map.get(want.join(" ")), "서울역 가는 방향이 여기예요?");
  // 한 단어가 빠진 순서는 어느 것도 이 대사로 바뀌지 않는다
  for (let i = 0; i < want.length; i++) assert.notEqual(map.get(want.filter((_, k) => k !== i).join(" ")), "서울역 가는 방향이 여기예요?", `${want[i]} 빠짐`);
  // 실제 견본으로도 같은지: 다섯 구간까지는 대사가 정해지지 않고 여섯째 구간에서 정해진다
  const TPL = "public/signs/ksl/templates.json";
  if (!existsSync(TPL)) return;
  const { decodeLine } = await import("../src/lib/signRecognition/lineDecoder.ts");
  const { scenarioLines } = await import("../src/lib/signRecognition/utterance.ts");
  const tpl = JSON.parse(readFileSync(TPL, "utf8"));
  const lines = scenarioLines(set);
  const items = want.map((w) => tpl.words[w][0].frames as number[][]);
  for (let n = 1; n < want.length; n++) assert.equal(decodeLine(items.slice(0, n), tpl, lines).line, null, `${n}구간에서 벌써 정해짐`);
  assert.equal(decodeLine(items, tpl, lines).line?.line.text, "서울역 가는 방향이 여기예요?");
});
