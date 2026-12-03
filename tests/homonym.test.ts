import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildLexicon, planSentence, type DictEntry, type MotionSenses } from "../src/lib/ksl/planner.ts";
import { localDataTest } from "./localData.ts";

// 실제 데이터(동작 목록·국립국어원 사전·대조 판정)로 맥락에 따른 뜻 고르기를 검사한다
const { skip, test } = localDataTest(["public/motions/extsrc_gloss/index.json", "public/motions/extsrc_gloss/senses.json"]);
const read = (p: string) => JSON.parse(readFileSync(new URL(`../public/${p}`, import.meta.url), "utf8"));
const lex = skip ? (null as unknown as ReturnType<typeof buildLexicon>) : buildLexicon({
  glossItems: read("motions/extsrc_gloss/index.json").items,
  dictionary: read("ksl/dictionary.json").entries as DictEntry[],
  motionSenses: read("motions/extsrc_gloss/senses.json") as MotionSenses,
});
const tok = (text: string, lemma: string) => planSentence(text, lex).order.find((t) => t.lemma === lemma);

test("눈: '아프다'와 함께면 눈(신체, 사전 #5397) 동작 v0001", () => {
  const t = tok("눈이 아파요", "눈");
  assert.equal(t?.sense?.id, 5397);
  assert.equal(t?.status, "playable");
  assert.ok(t?.motion?.path.endsWith("/v0001.json"), t?.motion?.path);
});

test("눈: '오다·내리다'와 함께면 눈(날씨, 사전 #5398) 동작 w0003", () => {
  for (const s of ["눈이 와요", "눈이 많이 내려요"]) {
    const t = tok(s, "눈");
    assert.equal(t?.sense?.id, 5398, s);
    assert.ok(t?.motion?.path.endsWith("/w0003.json"), `${s}: ${t?.motion?.path}`);
  }
});

test("내리다: 버스와 함께면 하차(#6177) 동작, 눈과 함께면 하차 동작을 쓰지 않고 눈(날씨) 수어에 합침", () => {
  const bus = tok("버스에서 내려요", "내리다");
  assert.equal(bus?.sense?.id, 6177);
  assert.equal(bus?.status, "playable");
  for (const s of ["눈이 내려요", "눈이 와요"]) {
    const p = planSentence(s, lex);
    assert.deepEqual(p.order.map((t) => t.lemma), ["눈"], `${s}: ${p.order.map((t) => t.lemma)}`);
    assert.equal(p.order[0].sense?.id, 5398);
  }
});

test("차: '내리다'와 함께면 자동차(승용차 #6956) 동작", () => {
  const t = tok("차에서 내려요", "차");
  assert.equal(t?.sense?.id, 6956);
  assert.equal(t?.status, "playable");
});

test("있다: 장소와 함께면 존재(#6281, 두 주먹 내림) 동작 v0002, 아니면 사전의 '있다'(#8966)", () => {
  const here = tok("여기 있어요", "있다");
  assert.equal(here?.sense?.id, 6281);
  assert.ok(here?.motion?.path.endsWith("/v0002.json"), here?.motion?.path);
  const toilet = tok("화장실은 저기 있어요", "있다");
  assert.equal(toilet?.sense?.id, 6281);
  const money = tok("돈 있어요", "있다");
  assert.notEqual(money?.sense?.id, 6281);
});

test("표준 사전과 '다름'으로 판정된 동작은 재생하지 않는다 (오른쪽·배)", () => {
  const senses = read("motions/extsrc_gloss/senses.json") as MotionSenses;
  const diff = Object.entries(senses.motions).filter(([, v]) => v.verdict === "다름");
  assert.ok(diff.length > 0);
  const t = tok("배가 아파요", "배");
  assert.notEqual(t?.status, "playable", "배(신체) 동작은 사전과 손 모양이 달라 재생하지 않음");
  const r = tok("화장실은 오른쪽에 있어요", "오른쪽");
  assert.notEqual(r?.status, "playable", "오른쪽 동작은 사전과 달라(팔을 뻗음 vs 다른 손으로 팔을 침) 재생하지 않음");
});

test("문맥 없는 한 단어: 표준 대조 '일치' 동작이 있는 뜻이면 재생, 없으면 재생 안 함", () => {
  const ok = tok("맞아요", "맞다");
  assert.equal(ok?.sense?.id, 11077, "대답 '맞아요'는 사실·맞다(#11077)");
  assert.equal(ok?.status, "playable");
  const bae = tok("배", "배");
  assert.notEqual(bae?.status, "playable", "배는 동작이 '다름'이라 단독이어도 재생 안 함");
});

test("용언 활용: '가는'을 동작 없는 '가늘다'가 아니라 '가다'로 읽는다", () => {
  assert.deepEqual(planSentence("가는 게 좋아요", lex).order.map((t) => t.lemma), ["가다", "좋다"]);
  assert.deepEqual(planSentence("명동 가는 지하철", lex).order.map((t) => t.lemma), ["명동", "가다", "지하철"]);
});

test("시간: 지연·길이 문맥이면 손목 모양(#24028) 동작 v0003, 시각 문맥이면 #11301 동작 g0005", () => {
  const long = ["열차 시간이 지연되고 있어요", "한 시간 기다렸어요", "몇 시간 걸려요?"];
  const clock = ["도착 시간 알려 주실 수 있어요?", "막차 시간이 언제예요?", "시간이 급해요"];
  for (const s of long) {
    const t = tok(s, "시간");
    assert.equal(t?.sense?.id, 24028, s);
    assert.ok(t?.motion?.path.endsWith("/v0003.json"), `${s}: ${t?.motion?.path}`);
  }
  for (const s of clock) {
    const t = tok(s, "시간");
    assert.equal(t?.sense?.id, 11301, s);
    assert.ok(t?.motion?.path.endsWith("/g0005.json"), `${s}: ${t?.motion?.path}`);
  }
});
