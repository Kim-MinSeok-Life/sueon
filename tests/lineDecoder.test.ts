import { test } from "node:test";
import assert from "node:assert/strict";
import type { TemplateSet } from "../src/lib/signRecognition/classifier.ts";
import { decodeLine, pickLine, resampleByTime, type LineCandidate, type LineMatch } from "../src/lib/signRecognition/lineDecoder.ts";
import { SignSegmenter } from "../src/lib/signRecognition/segmenter.ts";
import { handleMessage, scenarioLines, UtteranceEngine, type EngineHost, type WorkerOut } from "../src/lib/signRecognition/utterance.ts";

// 단어마다 손가락 굽힘이 다른 가짜 동작(signRecognition.test.ts와 같은 방식). len 프레임
const word = (k: number, len = 20) => Array.from({ length: len }, (_, i) => {
  const f = new Array(44).fill(0); f[0] = 1; f[2] = 0.2;
  for (let j = 4; j < 19; j++) f[j] = ((k * 7 + j * (k + 1)) % 10) / 10 + i * 0.002;
  return f;
});
const names = ["가", "나", "다", "라", "마", "바"];
const set: TemplateSet = { format: "t", sign_language: "ksl", fps: 15,
  words: Object.fromEntries(names.map((w, k) => [w, [{ signer: "A", take: w, frames: word(k) }]])) };
const W = (w: string, len = 20) => word(names.indexOf(w), len);
const lines: LineCandidate[] = [
  { text: "첫 줄이에요.", glosses: ["가", "나", "다"] },
  { text: "둘째 줄?", glosses: ["라", "마"] },
  { text: "네.", glosses: ["네(고개 끄덕임)"] },
];

test("대사 판정: 구간이 줄의 단어 순서와 맞으면 그 줄, 순서가 거꾸로면 정하지 않음", () => {
  assert.equal(decodeLine([W("가"), W("나"), W("다")], set, lines).line?.line.text, "첫 줄이에요.");
  assert.equal(decodeLine([W("라"), W("마")], set, lines).line?.line.text, "둘째 줄?");
  assert.equal(decodeLine([W("다"), W("나"), W("가")], set, lines).line, null);
  assert.equal(decodeLine([W("가"), W("다")], set, lines).line, null, "단어 하나가 빠지면 그 줄로 보지 않음");
});

test("대사 판정: 손을 덜 내려 두 단어가 한 구간이 되어도 줄의 순서대로 나눠 맞춘다", () => {
  const r = decodeLine([[...W("가"), ...W("나")], W("다")], set, lines).line;
  assert.equal(r?.line.text, "첫 줄이에요.");
  assert.deepEqual(r?.groups.map((g) => g.map((c) => c.word)), [["가", "나"], ["다"]]);
});

test("대사 판정: 줄 앞의 엉뚱한 구간은 빼고 맞춘다(가장 많은 구간을 설명하는 쪽)", () => {
  const r = decodeLine([W("바"), W("가"), W("나"), W("다")], set, lines, { maxSkip: 4 }).line;
  assert.equal(r?.line.text, "첫 줄이에요.");
  assert.equal(r?.start, 1);
});

test("대사 판정: 고개 몸짓은 이름으로 맞춘다", () => {
  assert.equal(decodeLine(["네(고개 끄덕임)"], set, lines).line?.line.text, "네.");
});

test("대사 판정: 하는 중인 줄은 앞부분으로 낸다", () => {
  const r = decodeLine([W("가"), W("나")], set, lines);
  assert.equal(r.line, null);
  assert.equal(r.prefix?.line.text, "첫 줄이에요.");
  assert.equal(r.prefix?.matched, 2);
});

test("대사 판정(③의 예외): 옆 단어와 섞인 조각만, 정해진 여유까지, 한 줄에 정해진 수까지 받는다", () => {
  const mk = (margins: number[], blended: boolean[]): LineMatch => ({ line: lines[0], start: 0, matched: 3, complete: true, words: [], groups: [], mean: 0.3, worst: 0.6, margin: Math.max(0, ...margins), margins, blended, nears: margins.map(() => 0.3) });
  const o = { margin: 0.05, neighborMargin: 0.25, neighborMax: 1 };
  assert.equal(pickLine([mk([0, 0.2, 0], [false, true, false])], o).line?.line.text, "첫 줄이에요.", "옆 단어와 섞인 조각 하나는 받음");
  assert.equal(pickLine([mk([0, 0.2, 0], [false, false, false])], o).line, null, "옆 단어가 아닌 단어에 더 가까우면 안 받음");
  assert.equal(pickLine([mk([0, 0.3, 0], [false, true, false])], o).line, null, "예외의 여유도 넘으면 안 받음");
  assert.equal(pickLine([mk([0.2, 0.2, 0], [true, true, false])], o).line, null, "그런 조각이 둘이면 안 받음");
  assert.equal(pickLine([mk([0.2, 0.2, 0], [true, true, false])], { ...o, neighborMax: 2 }).line?.line.text, "첫 줄이에요.");
  assert.equal(pickLine([mk([0, 0.2, 0], [false, true, false])], { ...o, neighborMargin: 0 }).line, null, "예외를 끄면 보통 여유만");
  assert.equal(pickLine([mk([0.04, 0.04, 0], [false, false, false])], o).line?.line.text, "첫 줄이에요.", "보통 여유 안이면 그대로 받음");
});

test("대사 판정(③의 예외): 가운데 구간이 다음 단어와 섞이면 예외 대상, 줄에 없는 단어와 섞이면 대상이 아니다", () => {
  const blend = (a: string, b: string, wb: number) => W(a).map((f, i) => f.map((v, d) => v * (1 - wb) + W(b)[i][d] * wb));
  const wide = { maxMean: 9, maxPiece: 9, prune: 9, margin: 0.01 };
  // '나' 자리에 '나'와 '다'(줄의 다음 단어)를 섞은 구간: 가장 가까운 단어가 '다' → blended
  const near = decodeLine([W("가"), blend("나", "다", 0.6), W("다")], set, lines, { ...wide, neighborMargin: 9 });
  const own = near.all.find((s) => s.complete && s.start === 0 && s.line.text === "첫 줄이에요.")!;
  assert.deepEqual(own.blended, [false, true, false]);
  assert.ok(own.margins[1] > 0.01, "섞인 구간은 '나'보다 '다'에 더 가깝다");
  assert.equal(near.line?.line.text, "첫 줄이에요.");
  assert.equal(decodeLine([W("가"), blend("나", "다", 0.6), W("다")], set, lines, { ...wide, neighborMargin: 0 }).line, null, "예외를 끄면 안 받음");
  // '나' 자리에 '나'와 '바'(줄에 없는 단어)를 섞은 구간: 예외 대상이 아니다
  const far = decodeLine([W("가"), blend("나", "바", 0.6), W("다")], set, lines, { ...wide, neighborMargin: 9 });
  assert.deepEqual(far.all.find((s) => s.complete && s.start === 0 && s.line.text === "첫 줄이에요.")!.blended, [false, false, false]);
  assert.equal(far.line, null, "줄에 없는 단어에 더 가까운 구간은 받지 않음");
});

test("시간 기준 다시 채우기: 초당 7.5장으로 들어온 구간을 초당 15장 간격으로 잇고, 이미 15장이면 그대로", () => {
  const frames = Array.from({ length: 5 }, (_, i) => { const f = new Array(44).fill(0); f[0] = 1; f[2] = i; return f; });
  const slow = frames.map((_, i) => i * 133.33);
  const r = resampleByTime(frames, slow);
  assert.equal(r.length, 9);
  assert.ok(Math.abs(r[1][2] - 0.5) < 1e-6 && Math.abs(r[8][2] - 4) < 1e-6, "사이 값은 앞뒤 프레임의 가운데");
  const fast = frames.map((_, i) => i * 66.67);
  assert.equal(resampleByTime(frames, fast), frames);
  // 한쪽 프레임에만 손이 있으면 섞지 않고 가까운 프레임 값을 쓴다
  const g = frames.map((f, i) => { const c = f.slice(); c[22] = i < 2 ? 1 : 0; c[24] = 9; return c; });
  const rg = resampleByTime(g, slow);
  assert.ok(rg.every((f) => f[22] === 0 || f[22] === 1));
});

test("구간 나누기: 시각을 넣으면 구간의 프레임별 시각을 같이 남긴다", () => {
  const seg = new SignSegmenter();
  const up = new Array(44).fill(0); up[0] = 1; up[2] = 0.2;
  const down = new Array(44).fill(0); down[0] = 1; down[2] = -2;
  let out: number[][] | null = null, t = 0;
  for (let i = 0; i < 8; i++) out = seg.push(up, true, (t += 100)) ?? out;
  for (let i = 0; i < 6; i++) out = seg.push(down, false, (t += 100)) ?? out;
  assert.equal(out?.length, 8);
  assert.deepEqual(seg.lastTimes, [100, 200, 300, 400, 500, 600, 700, 800]);
});

test("구간 나누기(시간 기준): 초당 15장이면 프레임 수 기준과 같고, 초당 5장이어도 손을 0.4초 내리면 끊는다", () => {
  const up = new Array(44).fill(0); up[0] = 1; up[2] = 0.2;
  const down = new Array(44).fill(0); down[0] = 1; down[2] = -2;
  // 올림·내림 무늬: 단어 3개(각 12·9·15장), 사이에 6장·3장·7장 내림(3장 내림은 0.2초라 끊지 않음)
  const pattern = [...Array(4).fill(0), ...Array(12).fill(1), ...Array(6).fill(0), ...Array(9).fill(1), ...Array(3).fill(0), ...Array(15).fill(1), ...Array(7).fill(0)];
  const run = (dt: number | null, pat: number[]) => {
    const seg = new SignSegmenter(); const out: number[] = [];
    pat.forEach((u, i) => { const r = seg.push(u ? up : down, !!u, dt === null ? undefined : i * dt + 1); if (r) out.push(r.length); });
    const tail = seg.flush(); // 영상이 끝날 때처럼 마무리
    if (tail) out.push(tail.length);
    return out;
  };
  assert.deepEqual(run(1000 / 15, pattern), run(null, pattern), "초당 15장: 시간 기준 = 프레임 수 기준");
  assert.deepEqual(run(1000 / 15, pattern), [12, 24], "내린 프레임은 구간에 넣지 않음(9+15)");
  // 같은 동작을 초당 5장으로 처리(세 장에 한 장): 프레임 수 기준이면 한 구간으로 붙지만 시간 기준은 15장일 때와 같은 곳에서 끊는다
  const slow = pattern.filter((_, i) => i % 3 === 0);
  assert.equal(run(null, slow).length, 1, "프레임 수 기준은 붙음");
  assert.equal(run(200, slow).length, 2, "시간 기준은 두 구간(0.2초 내림은 이어 봄)");
});

test("한 말 계산: 두 대사를 보내지 않고 이어 해도 대사 두 개로 푼다. 하는 중이면 앞부분, 지우면 다시 푼다", () => {
  const e = new UtteranceEngine({ set, lines, all: names, splitVocab: names, maxDistance: 0.6 });
  for (const w of ["가", "나", "다", "라", "마"]) e.push({ frames: W(w) });
  assert.deepEqual(e.decode().map((b) => [b.kind, b.from, b.to]), [["line", 0, 3], ["line", 3, 5]]);
  e.pop();
  assert.deepEqual(e.decode().map((b) => [b.kind, b.from, b.to]), [["line", 0, 3], ["prefix", 3, 4]]);
  e.push({ gesture: "네(고개 끄덕임)" });
  const bs = e.decode();
  assert.equal(bs[bs.length - 1].kind, "line");
  assert.equal(e.words(0).found[0]?.word, "가");
  e.clear();
  assert.deepEqual(e.decode(), []);
});

test("한 말 계산(워커 처리): 대사 판정을 먼저, 단어 판정을 그다음에 보내고, 지운 뒤 결과는 목록 길이·마지막 번호로 구분한다", () => {
  const host: EngineHost = { engine: null, ids: [], where: "local" };
  const out: WorkerOut[] = [];
  const post = (o: WorkerOut) => out.push(o);
  handleMessage(host, { type: "init", init: { set, lines, all: names, splitVocab: names, maxDistance: 0.6 } }, post);
  handleMessage(host, { type: "push", id: 7, item: { frames: W("라") } }, post);
  handleMessage(host, { type: "push", id: 8, item: { frames: W("마") } }, post);
  handleMessage(host, { type: "pop" }, post);
  assert.deepEqual(out.map((o) => o.type), ["ready", "decode", "words", "decode", "words", "decode"]);
  const d = out[3] as Extract<WorkerOut, { type: "decode" }>;
  assert.equal(d.size, 2); assert.equal(d.lastId, 8); assert.equal(d.blocks[0].kind, "line");
  const after = out[5] as Extract<WorkerOut, { type: "decode" }>;
  assert.equal(after.size, 1); assert.equal(after.lastId, 7);
});

test("문장표 줄 목록: 같은 수어 순서는 처음 것만 쓴다(글 입력 쪽 표와 같은 규칙)", () => {
  const ls = scenarioLines({ scenarios: [{ lines: [
    { korean: "가", glosses: ["A", "B"], recognize: [["A"]] },
    { korean: "나", glosses: ["A", "B"] },
    { korean: "다", parts: [{ gloss: "C" }] },
  ] }] });
  assert.deepEqual(ls.map((l) => `${l.text}:${l.glosses.join(" ")}`), ["가:A B", "가:A", "다:C"]);
});

// 어느 단어와도 먼 가짜 동작(못 알아본 구간)
const junk = (len = 20) => Array.from({ length: len }, () => { const f = new Array(44).fill(0); f[0] = 1; f[2] = 0.2; for (let j = 4; j < 19; j++) f[j] = j % 2 ? 3 : -2; return f; });

test("한 말 계산: 못 알아본 구간이 가운데 남아도, 그 구간을 뺀 나머지가 대사 순서이면 대사로 푼다", () => {
  const e = new UtteranceEngine({ set, lines, all: names, splitVocab: names, maxDistance: 0.6 });
  e.push({ frames: W("가") }); e.push({ frames: W("나") });
  const j = e.push({ frames: junk() });
  // 단어 판정 전에는 못 알아본 구간인지 모르므로 대사로 풀지 않는다
  e.push({ frames: W("다") });
  assert.notEqual(e.decode().at(-1)?.kind, "line");
  assert.deepEqual(e.words(j).found, []);
  const bs = e.decode();
  assert.deepEqual(bs.map((b) => [b.kind, b.from, b.to]), [["line", 0, 4]]);
  // 뺀 구간 자리의 단어 묶음은 비어 있다
  const b = bs[0];
  assert.ok(b.kind === "line" && b.groups.length === 4 && b.groups[2].length === 0 && b.groups[3][0].word === "다");
  // 알아본 다른 단어가 가운데 끼면 빼지 않는다(대사로 풀지 않음)
  const e2 = new UtteranceEngine({ set, lines, all: names, splitVocab: names, maxDistance: 0.6 });
  for (const w of ["가", "나", "바", "다"]) e2.words(e2.push({ frames: W(w) }));
  assert.ok(!e2.decode().some((x) => x.kind === "line" && x.from === 0));
});

test("한 말 계산: 짧은 순서로 대사가 된 뒤 남은 수어는, 같은 글의 더 긴 순서가 있을 때만 그 대사에 넣는다", () => {
  const two: LineCandidate[] = [{ text: "긴 줄?", glosses: ["가", "나", "다"] }, { text: "긴 줄?", glosses: ["가", "나"] }, { text: "다른 줄.", glosses: ["라", "마"] }];
  const e = new UtteranceEngine({ set, lines: two, all: names, splitVocab: names, maxDistance: 0.6 });
  e.push({ frames: W("가") }); e.push({ frames: W("나") });
  assert.deepEqual(e.decode().map((b) => [b.kind, b.from, b.to]), [["line", 0, 2]]);
  // 셋째 수어가 '다'가 아니어도 글 뒤에 낱말로 붙지 않는다(한 구간까지)
  e.push({ frames: W("바") });
  assert.deepEqual(e.decode().map((b) => [b.kind, b.from, b.to]), [["line", 0, 3]]);
  // 두 구간이면 넣지 않는다(더 긴 순서는 한 수어만 더 길다)
  e.push({ frames: W("바") });
  assert.deepEqual(e.decode().map((b) => [b.kind, b.from, b.to]), [["line", 0, 2], ["free", 2, 4]]);
  // 더 긴 순서가 없는 줄 뒤에는 넣지 않는다
  const e2 = new UtteranceEngine({ set, lines: two, all: names, splitVocab: names, maxDistance: 0.6 });
  for (const w of ["라", "마", "바"]) e2.push({ frames: W(w) });
  assert.deepEqual(e2.decode().map((b) => [b.kind, b.from, b.to]), [["line", 0, 2], ["free", 2, 3]]);
});

test("대사 판정: 한 수어짜리 줄은 한 단어 판정 기준(0.6)까지만 받는다", () => {
  const one: LineMatch = { line: { text: "한 수어 줄?", glosses: ["가"] }, start: 0, matched: 1, complete: true, words: [{ word: "가", distance: 0.61 }], groups: [], mean: 0.61, worst: 0.61, margin: 0, margins: [0], blended: [false], nears: [0.61] };
  assert.equal(pickLine([one]).line, null);
  assert.equal(pickLine([{ ...one, words: [{ word: "가", distance: 0.55 }], mean: 0.55, worst: 0.55 }]).line?.line.text, "한 수어 줄?");
});
