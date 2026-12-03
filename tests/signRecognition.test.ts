import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assignHands, frameFeature, FEATURE_SIZE, handsRaised, type Vec3 } from "../src/lib/signRecognition/features.ts";
import { classify, classifyContinuous, dtwDistance, type TemplateSet } from "../src/lib/signRecognition/classifier.ts";
import { SignSegmenter } from "../src/lib/signRecognition/segmenter.ts";
import { browHeight, questionByBrow, BROW_LEFT, BROW_RIGHT, EYE_LEFT, EYE_RIGHT } from "../src/lib/signRecognition/face.ts";
import { localDataTest } from "./localData.ts";

// 견본(Python)과 앱(TS)의 특징 계산이 같아야 카메라 입력과 견본의 '영점'이 맞는다.
// 자료는 손으로 정한 가짜 몸·손 좌표(scripts/build_feature_fixture.py)라 외부 데이터 값이 들어 있지 않다
const cases = JSON.parse(readFileSync(new URL("./fixtures/sign_feature_synthetic.json", import.meta.url), "utf8")) as
  { pose: Vec3[]; hands: Vec3[][]; expected: number[] | null }[];

test("TS 특징 계산이 Python 견본 도구와 같다 (오차 0.0002 이하)", () => {
  for (const [k, c] of cases.entries()) {
    const f = frameFeature(c.pose, assignHands(c.pose, c.hands));
    assert.equal(f === null, c.expected === null, `case ${k}: null 여부`);
    if (!f || !c.expected) continue;
    assert.equal(f.length, FEATURE_SIZE);
    for (let i = 0; i < f.length; i++) assert.ok(Math.abs(f[i] - c.expected[i]) <= 2e-4, `case ${k} feature ${i}: ${f[i]} vs ${c.expected[i]}`);
  }
});

test("영점: 몸 위치·크기가 달라도 특징이 같다", () => {
  const c = cases[0];
  const move = (p: Vec3): Vec3 => [p[0] * 1.7 + 55, p[1] * 1.7 - 30, p[2] * 1.7];
  const a = frameFeature(c.pose, assignHands(c.pose, c.hands))!;
  const pose2 = c.pose.map(move), hands2 = c.hands.map((h) => h.map(move));
  const b = frameFeature(pose2, assignHands(pose2, hands2))!;
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= 2e-4, `feature ${i}`);
});

test("손 배정: 손과 몸의 깊이 기준이 크게 달라도 화면 위치로 오른손·왼손을 고른다", () => {
  // 오른손목(16)은 깊이 -600, 왼손목(15)은 -40: 깊이까지 넣어 재면 오른손이 왼손으로 잘못 배정되던 버그
  const P = cases[0].pose.map((p) => [...p] as Vec3);
  P[16] = [250, 330, -600]; P[15] = [400, 340, -40];
  const right: Vec3[] = Array.from({ length: 21 }, (_, i) => [250 + i, 325, 0]);
  const left: Vec3[] = Array.from({ length: 21 }, (_, i) => [400 + i, 335, 0]);
  const a = assignHands(P, [right, left]);
  assert.equal(a.R, right);
  assert.equal(a.L, left);
});

test("손 올림 판단: 화면에서 손목이 어깨 근처면 올림, 엉덩이 높이면 내림", () => {
  const P = cases[0].pose.map((p) => [...p] as Vec3);
  P[11] = [380, 260, 0]; P[12] = [260, 260, 0];          // 어깨너비 120px
  const hand = (y: number): Vec3[] => Array.from({ length: 21 }, (_, i) => [250 + i, y, 0]);
  assert.equal(handsRaised(P, { R: hand(300), L: null }), true, "가슴 앞");
  assert.equal(handsRaised(P, { R: hand(260 + 120 * 1.8), L: null }), false, "엉덩이 옆");
  assert.equal(handsRaised(P, { R: null, L: null }), false);
});

test("손이 하나도 없으면 특징 없음", () => {
  assert.equal(frameFeature(cases[0].pose, { R: null, L: null }), null);
});

test("DTW: 같은 열은 거리 0, 빠르기만 다른 열은 거리 작음, 다른 열은 거리 큼", () => {
  const base = cases.map((c) => frameFeature(c.pose, assignHands(c.pose, c.hands))!).filter(Boolean);
  const slow = base.flatMap((f) => [f, f]);
  const other = base.map((f) => f.map((v, i) => (i % 22 === 0 ? v : v + 0.8)));
  assert.equal(dtwDistance(base, base), 0);
  assert.ok(dtwDistance(base, slow) < 0.05, "빠르기만 다르면 가까워야 함");
  assert.ok(dtwDistance(base, other) > dtwDistance(base, slow) * 5, "다른 동작은 멀어야 함");
});

test("분류: 가까운 견본의 단어를 고르고, 기준보다 멀면 '모르겠음'", () => {
  const f = cases.map((c) => frameFeature(c.pose, assignHands(c.pose, c.hands))!).filter(Boolean);
  const g = f.map((x) => x.map((v, i) => (i % 22 === 0 ? v : v + 0.6)));
  const set: TemplateSet = { format: "t", sign_language: "ksl", fps: 15, words: {
    가: [{ signer: "A", take: "a", frames: f }], 나: [{ signer: "A", take: "b", frames: g }] } };
  assert.equal(classify(f, set).best?.word, "가");
  assert.equal(classify(g, set).best?.word, "나");
  assert.equal(classify(f, set, { vocabulary: ["나"] }).best?.word, "나", "검증된 단어만 대상");
  assert.equal(classify(f.map((x) => x.map((v, i) => (i % 22 === 0 ? v : v + 5))), set, { maxDistance: 0.5 }).best, null);
});

test("구간 나누기: 손을 올렸다 내리면 한 구간이 나온다", () => {
  const seg = new SignSegmenter();
  const up = new Array(44).fill(0); up[0] = 1; up[2] = 0.2;     // 오른손목이 어깨 근처
  const down = new Array(44).fill(0); down[0] = 1; down[2] = -2; // 손을 내림
  let out: number[][] | null = null;
  for (let i = 0; i < 3; i++) assert.equal(seg.push(down), null);
  for (let i = 0; i < 8; i++) out = seg.push(up) ?? out;
  assert.equal(out, null, "수어 중에는 구간을 내지 않음");
  for (let i = 0; i < 6; i++) out = seg.push(down) ?? out;
  assert.ok(out && out.length >= 6, `구간 길이 ${out?.length}`);
  for (let i = 0; i < 3; i++) out = seg.push(up);
  for (let i = 0; i < 6; i++) out = seg.push(null) ?? null;
  assert.equal(out, null, "너무 짧은 움직임은 버림");
  // 손을 내리지 않고 끝나면 flush로 마무리
  for (let i = 0; i < 8; i++) seg.push(up);
  const tail = seg.flush();
  assert.ok(tail && tail.length >= 6, `flush 구간 길이 ${tail?.length}`);
  assert.equal(seg.flush(), null, "두 번째 flush는 빈 결과");
});

// 카메라 견본과 시험 촬영본 특징은 외부 데이터 수어 영상에서 잰 값이라 데이터 신청자 PC에만 있다
const local = localDataTest(["public/signs/ksl/templates.json", "tests/fixtures/continuous_signs.json"]);

local.test("여러 단어 나누기: 손을 내리지 않고 이어 한 실제 문장(견본에 안 쓴 촬영본)을 단어로 나눈다", () => {
  const set = JSON.parse(readFileSync(new URL("../public/signs/ksl/templates.json", import.meta.url), "utf8")) as TemplateSet;
  const fx = JSON.parse(readFileSync(new URL("./fixtures/continuous_signs.json", import.meta.url), "utf8")) as { items: { take: string; gloss: string[]; frames: number[][] }[] };
  const vocab = ["맞다", "여기", "있다", "여기 있다", "괜찮다", "무엇", "곳", "내리다"];
  for (const it of fx.items) {
    // 시험 촬영본으로 만든 견본(문장 견본 포함)은 빼고 비교한다(정답을 미리 본 시험이 되지 않게)
    const held: TemplateSet = { ...set, words: Object.fromEntries(Object.entries(set.words).map(([w, ts]) => [w, ts.filter((t) => t.take !== it.take)])) };
    const r = classifyContinuous(it.frames, held, { vocabulary: vocab, maxDistance: 0.6 }).words.map((w) => w.word);
    assert.deepEqual(r, it.gloss, it.take);
  }
});

local.test("여러 단어 나누기: 한 단어만 한 견본(다른 촬영자)은 쪼개지 않는다 (알려진 예외: 곳 2건)", () => {
  const set = JSON.parse(readFileSync(new URL("../public/signs/ksl/templates.json", import.meta.url), "utf8")) as TemplateSet;
  const words = ["맞다", "여기", "괜찮다", "무엇", "곳", "내리다"];
  const train: TemplateSet = { ...set, words: {} };
  for (const w of words) train.words[w] = set.words[w].filter((t) => t.signer === "REAL02");
  const split: string[] = [];
  for (const w of words) for (const t of set.words[w].filter((x) => x.signer === "REAL01")) {
    const r = classifyContinuous(t.frames, train, { vocabulary: words, maxDistance: 0.6 }).words;
    if (r.length > 1) split.push(`${w}→${r.map((x) => x.word).join("·")}`);
  }
  // 알려진 한계: '곳'(검지로 가리킴 계열)이 '곳 내리다'로 쪼개지는 경우 2건(36건 중). 그 밖의 단어는 쪼개면 안 된다
  assert.ok(split.every((x) => x.startsWith("곳→")) && split.length <= 2, split.join(", "));
});

// 얼굴 478점 중 눈썹·눈 점만 정해 둔 가짜 얼굴(나머지는 0). lift = 눈썹이 눈보다 위에 있는 높이(화면 좌표, 아래로 갈수록 y가 크다)
function fakeFace(lift: number) {
  const pts = Array.from({ length: 478 }, () => ({ x: 0, y: 0 }));
  for (const i of EYE_RIGHT) pts[i] = { x: 100, y: 200 };
  for (const i of EYE_LEFT) pts[i] = { x: 200, y: 200 };
  for (const i of BROW_RIGHT) pts[i] = { x: 100, y: 200 - lift };
  for (const i of BROW_LEFT) pts[i] = { x: 200, y: 200 - lift };
  return pts;
}

test("얼굴: 눈썹 높이 = (눈 y − 눈썹 y) ÷ 두 눈 사이 거리, 점이 모자라면 판단 안 함", () => {
  assert.equal(browHeight(fakeFace(30)), 0.3);
  assert.equal(browHeight(fakeFace(30).slice(0, 100)), null);
  assert.equal(browHeight(null), null);
});

test("얼굴: 기준 자세보다 눈썹이 8% 넘게 올라가면 질문, 아니면 평서, 값이 모자라면 판단 안 함", () => {
  const rest = [0.30, 0.31, 0.30, 0.29, 0.30];
  // 수어 구간 뒤쪽 절반에서 눈썹이 오른 경우(문장 끝 표정)
  assert.equal(questionByBrow(rest, [0.30, 0.30, 0.34, 0.35, 0.35, 0.34]), "question");
  // 거의 그대로(5% 오름) → 평서
  assert.equal(questionByBrow(rest, [0.30, 0.31, 0.315, 0.315]), "statement");
  // 앞쪽에서만 올라갔다 내려온 경우 → 평서
  assert.equal(questionByBrow(rest, [0.36, 0.36, 0.30, 0.30]), "statement");
  assert.equal(questionByBrow(rest.slice(0, 3), [0.4, 0.4, 0.4, 0.4]), null);
  assert.equal(questionByBrow(rest, [0.4, 0.4]), null);
});
