import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildLexicon, planSentence, type DictEntry, type MotionSenses } from "../src/lib/ksl/planner.ts";
import { matchScenarioLine, type ScenarioSet } from "../src/lib/scenarios.ts";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../public/${p}`, import.meta.url), "utf8"));
const set = read("scenarios/ksl/scenarios.json") as ScenarioSet;
const lex = buildLexicon({ glossItems: read("motions/extsrc_gloss/index.json").items, dictionary: read("ksl/dictionary.json").entries as DictEntry[],
  motionSenses: read("motions/extsrc_gloss/senses.json") as MotionSenses });
const match = (s: string) => matchScenarioLine(s, planSentence(s, lex).order.map((t) => t.lemma), set);

test("시나리오 청인 줄: 표현이 조금 달라도 같은 원본 문장 동작으로 이어진다", () => {
  assert.equal(match("길 안내해 드릴까요?")?.line.sentence, "SEN0387");
  assert.equal(match("반대편으로 건너가셔야 해요")?.line.sentence, "SEN0283");
  assert.equal(match("도움이 필요하세요?")?.line.sentence, "SEN0182");
  assert.equal(match("창문 내려 드릴게요")?.line.sentence, "SEN0501");
  assert.equal(match("창문 다시 올려 드릴게요")?.line.sentence, "SEN0506");
});

test("같은 단어라도 질문(물음표)이면 질문형 원본, 평서면 평서형 원본", () => {
  assert.equal(match("여기서 내리는 거 맞아요?")?.line.sentence, "SEN0788");
  assert.equal(match("네, 여기서 내리는 거 맞아요")?.line.sentence, "SEN0359");
});

test("시나리오에 없는 문장은 원본 문장 재생으로 넘기지 않는다", () => {
  assert.equal(match("버스 정류장은 어디예요?"), null);
  assert.equal(match("여기서 타는 거 맞아요?"), null);
});

test("시나리오 원본 문장 동작 파일과 수어 순서가 데이터와 맞다", () => {
  for (const sc of set.scenarios) for (const line of sc.lines) {
    if (line.type !== "sentence" || !line.motion) continue;
    const clip = read(line.motion.slice(1));
    assert.equal(clip.retarget.source_sentence, `NIA_SL_${line.sentence}_REAL02_F`);
    assert.deepEqual(clip.retarget.gloss_segments.map((g: [string, number, number]) => g[0]), line.glosses, line.korean);
  }
});

test("버스 시나리오: 같은 '내리다'가 창문(SEN0501)과 하차(SEN0359)에서 서로 다른 원본 수어로 재생된다", () => {
  const bus = set.scenarios.find((s) => s.id === "bus")!;
  const win = bus.lines.find((l) => l.sentence === "SEN0501")!, off = bus.lines.find((l) => l.sentence === "SEN0359")!;
  assert.ok(win.glosses?.includes("내리다") && off.glosses?.includes("내리다"));
  const seg = (sid: string) => read(`motions/scenario/${sid}.json`).retarget.gloss_segments.find((g: [string]) => g[0] === "내리다");
  assert.ok(seg("SEN0501") && seg("SEN0359"), "두 문장 모두 '내리다' 구간이 있어야 함");
});

test("원본 얼굴 트랙: 의문 문장은 눈썹이 올라가고(최대 0.4 이상), 평서 문장은 0.3 이하 (기준: 의문형 표시 문장 평균 +30%, 평서 +8% → 가중치 0.86 vs 0.23)", () => {
  for (const sc of set.scenarios) for (const line of sc.lines) {
    if (line.type !== "sentence" || !line.motion) continue;
    const clip = read(line.motion.slice(1));
    assert.ok(clip.face?.frames?.length, `${line.korean}: 얼굴 트랙 없음`);
    assert.equal(clip.face.frames.length, clip.keyframes.length, `${line.korean}: 얼굴 트랙과 동작 프레임 수가 다름`);
    const brow = Math.max(...clip.face.frames.map((f: number[]) => f[0]));
    if (line.question) assert.ok(brow >= 0.4, `${line.korean}: 의문인데 눈썹 최대 ${brow}`);
  }
  for (const sid of ["SEN0175", "SEN0187", "SEN1771"]) {
    const brow = Math.max(...read(`motions/scenario/${sid}.json`).face.frames.map((f: number[]) => f[0]));
    assert.ok(brow <= 0.3, `${sid} 평서인데 눈썹 최대 ${brow}`);
  }
});
