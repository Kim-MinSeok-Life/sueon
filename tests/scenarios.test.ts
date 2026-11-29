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
  // 농인 줄도 정방향(글 → 수어)으로 같은 수어가 나와야 한다
  assert.deepEqual(match("서울역 가는 방향이 여기예요?")?.line.parts?.map((p) => p.gloss), ["서울", "기차역", "가다", "여기", "맞다"]);
  assert.equal(match("반대편으로 어떻게 건너가요?")?.line.sentence, "SEN0284");
  assert.equal(match("감사합니다")?.line.sentence, "SEN0355");
  // 단어 동작을 잇는 줄: 사전 대조 일치 단어 동작을 순서대로
  assert.deepEqual(match("도움이 필요하세요?")?.line.parts?.map((p) => p.gloss), ["도움받다", "필요"]);
  assert.equal(match("열차 시간이 지연되고 있어요")?.line.sentence, "SEN0127");
  assert.equal(match("5분 정도요")?.line.sentence, "SEN0129");
});

test("같은 단어라도 질문(물음표)이면 질문형 원본, 평서면 평서형 원본", () => {
  assert.equal(match("여기서 내리는 거 맞아요?")?.line.sentence, "SEN0788");

});

test("시나리오에 없는 문장은 원본 문장 재생으로 넘기지 않는다", () => {
  assert.equal(match("버스 정류장은 어디예요?"), null);
  assert.equal(match("여기서 타는 거 맞아요?"), null);
});

test("시나리오 1: 모든 수어 줄의 단어가 사전 대조 2인 일치로 기록되어 있다", () => {
  const sc = set.scenarios.find((s) => s.id === "subway")!;
  assert.deepEqual(sc.lines.map((l) => l.korean), ["도움이 필요하세요?", "서울역 가는 방향이 여기예요?", "아니요, 반대편으로 건너가셔야 해요", "반대편으로 어떻게 건너가요?", "길 안내해 드릴까요?", "네", "감사합니다", "아니요", "반대편으로 건너가셔야 해요"]);
  for (const l of sc.lines) assert.ok(!/애매|다름/.test(l.verification.words), `${l.korean}: ${l.verification.words}`);
  // 몸짓 줄(아니요·네)은 아바타 고개 동작으로 정방향 재생
  assert.equal(match("아니요")?.line.parts?.[0].motion, "/motions/gesture/headshake.json");
  assert.equal(match("네")?.line.parts?.[0].motion, "/motions/gesture/nod.json");
  assert.equal(match("아니요, 반대편으로 가셔야 해요")?.line.parts?.length, 2);
});

test("시나리오 원본 문장 동작 파일과 수어 순서가 데이터와 맞다", () => {
  for (const sc of set.scenarios) for (const line of sc.lines) {
    if (line.type !== "sentence" || !line.motion) continue;
    const clip = read(line.motion.slice(1));
    assert.equal(clip.retarget.source_sentence, `NIA_SL_${line.sentence}_REAL02_F`);
    assert.deepEqual(clip.retarget.gloss_segments.map((g: [string, number, number]) => g[0]), line.glosses, line.korean);
  }
});

test("지연 시나리오: 같은 '시간'이 지연(손목 #24028) 줄에 들어 있고, 원본 문장 동작에 '시간' 구간이 있다", () => {
  const sc = set.scenarios.find((s) => s.id === "delay")!;
  for (const sid of ["SEN0127", "SEN0352", "SEN0129"]) {
    const line = sc.lines.find((l) => l.sentence === sid)!;
    assert.ok(line.glosses?.includes("시간") && line.verification.words.includes("#24028"), sid);
    assert.ok(read(`motions/scenario/${sid}.json`).retarget.gloss_segments.some((g: [string]) => g[0] === "시간"), sid);
  }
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
