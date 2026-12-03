import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildLexicon, planSentence, type DictEntry, type MotionSenses } from "../src/lib/ksl/planner.ts";
import { lineTextByGlosses, matchScenarioLine, type ScenarioSet } from "../src/lib/scenarios.ts";
import { localDataTest } from "./localData.ts";

// 시나리오 줄 시험은 동작 목록·수어온사전·문장 동작(외부 데이터 파생, 데이터 신청자 PC에만 있음)이 있어야 한다
const { skip, test } = localDataTest(["public/motions/extsrc_gloss/index.json", "public/motions/extsrc_gloss/senses.json",
  "public/motions/sueon_dict/index.json", "public/motions/scenario"]);
const read = (p: string) => JSON.parse(readFileSync(new URL(`../public/${p}`, import.meta.url), "utf8"));
const set = read("scenarios/ksl/scenarios.json") as ScenarioSet;
const lex = skip ? (null as unknown as ReturnType<typeof buildLexicon>) : buildLexicon({ glossItems: read("motions/extsrc_gloss/index.json").items, dictionary: read("ksl/dictionary.json").entries as DictEntry[],
  motionSenses: read("motions/extsrc_gloss/senses.json") as MotionSenses });
const match = (s: string) => matchScenarioLine(s, planSentence(s, lex).order.map((t) => t.lemma), set);

test("시나리오 줄: 표현이 조금 달라도 같은 줄의 동작으로 이어진다", () => {
  assert.deepEqual(match("길 안내해 드릴까요?")?.line.parts?.map((p) => p.word), ["길-1", "안내-1", "돕다-1"]);
  assert.deepEqual(match("반대편으로 건너가셔야 해요")?.line.parts?.map((p) => p.word), ["반대-1", "건너다-1", "가다-1"]);
  assert.deepEqual(match("반대편으로 건너가세요")?.line.parts?.map((p) => p.word), ["반대-1", "건너다-1", "가다-1"]);
  // 농인 줄도 정방향(글 → 수어)으로 같은 수어가 나와야 한다
  assert.deepEqual(match("서울역 가는 방향이 여기예요?")?.line.parts?.map((p) => p.gloss), ["서울", "기차역", "가다", "길", "여기", "맞다"]);
  // '따라오세요': 국립국어원 한국수어사전에 '따라오다'가 없어 같은 뜻 '이쪽으로 오세요'(여기 + 오다)
  assert.deepEqual(match("따라오세요")?.line.parts?.map((p) => p.word), ["여기-1", "오다-1"]);
  assert.deepEqual(match("이쪽으로 오세요")?.line.parts?.map((p) => p.word), ["여기-1", "오다-1"]);
  assert.deepEqual(match("반대편으로 어떻게 건너가요?")?.line.parts?.map((p) => p.word), ["반대-1", "건너다-1", "방법-1"]);
  assert.equal(match("반대편으로 어떻게 가요?")?.line.question, "wh");
  assert.deepEqual(match("감사합니다")?.line.parts?.map((p) => p.word), ["감사-1"]);
  // 단어 동작을 잇는 줄: 청인이 도움을 주겠다고 묻는 말이므로 돕다-1(도움을 주다)
  assert.deepEqual(match("도움이 필요하세요?")?.line.parts?.map((p) => p.word), ["돕다-1", "필요-1"]);
  assert.equal(match("열차 시간이 지연되고 있어요")?.line.sentence, "SEN0127");
  assert.equal(match("5분 정도요")?.line.sentence, "SEN0129");
});

test("물음표로 끝난 입력은 질문 줄에만 이어진다", () => {
  assert.equal(match("여기서 내리는 거 맞아요?")?.line.sentence, "SEN0788");
  assert.equal(match("여기서 내리는 거 맞아요?")?.line.question, "yesno");
  // 평서 줄(감사합니다)에 물음표를 붙여 넣으면 그 줄로 가지 않는다
  assert.ok(match("감사합니다"));
  assert.equal(match("감사합니다?"), null);
});

test("시나리오에 없는 문장은 원본 문장 재생으로 넘기지 않는다", () => {
  assert.equal(match("버스 정류장은 어디예요?"), null);
  assert.equal(match("여기서 타는 거 맞아요?"), null);
});

test("시나리오 1: 줄이 정해 둔 순서대로 있고, 대조 기록이 비어 있지 않으며 '애매'·'다름'이 없다", () => {
  const sc = set.scenarios.find((s) => s.id === "subway")!;
  assert.deepEqual(sc.lines.map((l) => l.korean), ["도움이 필요하세요?", "서울역 가는 방향이 여기예요?", "아니요, 반대편으로 건너가셔야 해요", "반대편으로 어떻게 건너가요?", "길 안내해 드릴까요?", "네", "따라오세요", "감사합니다", "아니요", "반대편으로 건너가셔야 해요"]);
  for (const l of sc.lines) assert.ok(l.verification.words && !/애매|다름/.test(l.verification.words), `${l.korean}: ${l.verification.words}`);
  // 몸짓 줄(아니요·네)은 아바타 고개 동작으로 정방향 재생
  assert.equal(match("아니요")?.line.parts?.[0].motion, "/motions/gesture/headshake.json");
  assert.equal(match("네")?.line.parts?.[0].motion, "/motions/gesture/nod.json");
  // 고개 젓기 뒤에 수어온사전 단어 3개를 잇는다
  assert.deepEqual(match("아니요, 반대편으로 가셔야 해요")?.line.parts?.map((p) => p.word ?? p.motion), ["/motions/gesture/headshake.json", "반대-1", "건너다-1", "가다-1"]);
  // '네'는 고개 끄덕임만: '네, 좋아요'는 끄덕임 줄로 잇지 않는다('좋다'는 대답 '네'가 아니라 좋다·좋아하다의 수어)
  assert.notEqual(match("네 좋아요")?.line.korean, "네");
});

test("맥락으로 알 수 있는 '지하철'은 아바타가 빼고, 카메라는 '지하철'을 넣어 한 수어도 같은 줄로 알아듣는다", () => {
  const sc = set.scenarios.find((s) => s.id === "subway")!;
  assert.ok(sc.lines.every((l) => !l.parts?.some((p) => p.word === "지하철-1")));
  const text = lineTextByGlosses(set);
  assert.equal(text.get("반대 건너다 가다"), "반대편으로 건너가셔야 해요");
  assert.equal(text.get("지하철 반대 건너다 가다"), "반대편으로 건너가셔야 해요");
  assert.equal(text.get("반대 건너다 방법"), "반대편으로 어떻게 건너가요?");
  assert.equal(text.get("지하철 반대 건너다 방법"), "반대편으로 어떻게 건너가요?");
  assert.equal(text.get("아니요(고개 젓기) 반대 건너다 가다"), "아니요, 반대편으로 건너가셔야 해요");
  assert.equal(text.get("아니요(고개 젓기) 지하철 반대 건너다 가다"), "아니요, 반대편으로 건너가셔야 해요");
  // 다른 말을 끼워 넣을 수 있는 순서는 그 줄의 수어 순서에서 '지하철'만 더한 것이다
  // ('방향'을 나타내는 '길'을 넣지 않고 한 순서도 2번 줄로 알아듣는다)
  for (const l of sc.lines) for (const alt of l.recognize ?? []) {
    const ok = JSON.stringify(alt.filter((g) => g !== "지하철")) === JSON.stringify(l.glosses) || JSON.stringify(alt) === JSON.stringify(l.glosses?.filter((g) => g !== "길"));
    assert.ok(ok, `${l.korean}: ${alt.join(" ")}`);
  }
  assert.equal(text.get("서울 기차역 가다 여기 맞다"), "서울역 가는 방향이 여기예요?");
  assert.equal(text.get("여기 오다"), "따라오세요");
});

test("마침표로 끝난 입력은 평서문: 질문 줄과 같은 단어여도 질문 표정을 넣지 않는다", () => {
  assert.equal(match("핸드폰이 필요하세요?")?.mood, "question");
  assert.equal(match("핸드폰이 필요하세요.")?.mood, "statement");
  assert.deepEqual(match("핸드폰이 필요하세요.")?.line.parts?.map((p) => p.word), ["핸드폰-1", "필요-1"]);
  // 문장부호가 없으면(음성 입력 등) 글만으로는 가를 수 없어 줄에 정해 둔 종류를 따른다
  assert.equal(match("핸드폰이 필요하세요")?.mood, null);
  // 표정이 촬영에 들어 있는 질문 문장(통째 재생)에는 평서문을 잇지 않는다
  assert.equal(match("여기서 내리는 거 맞아요.")?.line.sentence, undefined);
  // 문장 분석도 같은 기준: 의문사가 있어도 마침표로 끝나면 평서
  assert.equal(planSentence("반대편으로 어떻게 가요?", lex).question, "wh");
  assert.equal(planSentence("반대편으로 어떻게 가요.", lex).question, null);
});

test("수어온사전을 쓰는 줄: 동작 파일이 있고, 그 단어의 자체 대조 결과가 통과다", () => {
  const dict = read("motions/sueon_dict/index.json").items as Record<string, { path: string; checks: { status?: string } }>;
  let used = 0;
  for (const sc of set.scenarios) for (const line of sc.lines) for (const part of line.parts ?? []) {
    if (!part.word) continue;
    used++;
    assert.equal(dict[part.word]?.path, part.motion, `${line.korean}: ${part.word}`);
    assert.equal(dict[part.word].checks.status, "통과", `${line.korean}: ${part.word}`);
    assert.ok(read(part.motion.slice(1)).keyframes.length > 0, part.motion);
  }
  assert.ok(used > 0);
});

test("시나리오 2: 청인과 농인 대사가 번갈아 오가고, 카메라로 알아들은 수어 순서는 그 줄의 글이 된다", () => {
  const sc = set.scenarios.find((s) => s.id === "needs")!;
  assert.deepEqual(sc.lines.slice(0, 8).map((l) => [l.speaker, l.korean]), [
    ["hearing", "괜찮으세요?"], ["deaf", "우산이 필요해요"], ["hearing", "표도 필요하세요?"], ["deaf", "아니요, 괜찮아요"],
    ["hearing", "엘리베이터가 필요하세요?"], ["deaf", "네"], ["hearing", "따라오세요"], ["deaf", "감사합니다"]]);
  // 역방향에서 잘 틀리던 물건(가방·카드·번호·영수증)과 견본이 없던 의자는 시나리오에서 뺐다
  const words = new Set(sc.lines.flatMap((l) => l.glosses ?? []));
  for (const w of ["가방", "카드", "번호", "영수증", "의자"]) assert.ok(!words.has(w), w);
  // 같은 수어 순서가 두 줄에 있으면 카메라 글이 하나로 정해지지 않으므로 겹치지 않아야 한다(같은 글인 줄은 괜찮다)
  const seen = new Map<string, string>();
  for (const s of set.scenarios) for (const l of s.lines) {
    const key = (l.glosses ?? []).join(" "); if (!key) continue;
    const prev = seen.get(key); assert.ok(prev === undefined || prev === l.korean, `${key}: ${prev} / ${l.korean}`); seen.set(key, l.korean);
  }
  const text = lineTextByGlosses(set);
  assert.equal(text.get("괜찮다"), "괜찮으세요?");
  assert.equal(text.get("우산 필요"), "우산이 필요해요");
  assert.equal(text.get("아니요(고개 젓기) 괜찮다"), "아니요, 괜찮아요");
  assert.equal(text.get("표 필요"), "표도 필요하세요?");
});

test("시나리오 2: 정방향으로도 모든 줄이 같은 수어로 나오고, 물건 이름을 바꿔 물어도 같은 틀로 이어진다", () => {
  assert.deepEqual(match("괜찮으세요?")?.line.parts?.map((p) => p.word), ["괜찮다-1"]);
  assert.equal(match("괜찮으세요?")?.line.question, "yesno");
  assert.deepEqual(match("우산이 필요해요")?.line.parts?.map((p) => p.word), ["우산-1", "필요-1"]);
  assert.equal(match("우산이 필요해요")?.line.question, undefined);
  assert.deepEqual(match("표도 필요하세요?")?.line.parts?.map((p) => p.word), ["표-1", "필요-1"]);
  assert.deepEqual(match("아니요, 괜찮아요")?.line.parts?.map((p) => p.word ?? p.motion), ["/motions/gesture/headshake.json", "괜찮다-1"]);
  assert.deepEqual(match("엘리베이터가 필요하세요?")?.line.parts?.map((p) => p.word), ["엘리베이터-1", "필요-1"]);
  assert.deepEqual(match("휴대폰이 필요하세요?")?.line.parts?.map((p) => p.word), ["핸드폰-1", "필요-1"]);
  assert.deepEqual(match("약이 필요하신가요?")?.line.parts?.map((p) => p.word), ["약-1", "필요-1"]);
  assert.deepEqual(match("지갑 필요해요?")?.line.parts?.map((p) => p.word), ["지갑-1", "필요-1"]);
});

test("시나리오 2: 목록에 적어 두지 않은 말끝·같은 뜻의 다른 이름도 수어 단어 순서가 같으면 이어진다", () => {
  // 아래 문장들은 시나리오 파일에 글자 그대로 적혀 있지 않다(문장 분석 결과의 수어 단어 순서로 잇는다)
  const sc = set.scenarios.find((s) => s.id === "needs")!;
  const listed = new Set(sc.lines.flatMap((l) => [l.korean, ...(l.variants ?? [])]));
  for (const [input, words] of [
    ["핸드폰 필요하신가요?", ["핸드폰-1", "필요-1"]],
    ["휴대폰 필요하신가요?", ["핸드폰-1", "필요-1"]],
    ["승강기 필요하신가요?", ["엘리베이터-1", "필요-1"]],
    ["지갑은 필요하세요?", ["지갑-1", "필요-1"]],
  ] as [string, string[]][]) {
    assert.ok(!listed.has(input), input);
    assert.deepEqual(match(input)?.line.parts?.map((p) => p.word), words, input);
  }
  // 다른 물건 이름은 이 틀의 줄로 잘못 가지 않는다
  assert.equal(match("볼펜이 필요하세요?"), null);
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
