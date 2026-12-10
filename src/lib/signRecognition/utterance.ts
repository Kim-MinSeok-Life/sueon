/**
 * 카메라 수어 인식 — 한 말(입력칸으로 보내기 전까지 쌓인 수어 구간·몸짓)을 글 조각으로 바꾸는 계산.
 *
 * 1) 무엇: 구간이 하나 들어올 때마다 ① 그 구간만 보고 단어를 정하고(classify·classifyContinuous)
 *    ② 쌓인 구간 전체를 문장표(시나리오 대사)와 맞춰(lineDecoder.ts) 대사로 풀 수 있는 부분은 대사 문장으로 바꾼다.
 * 2) 어떻게: 끝에서부터 "마지막 구간에서 끝나는 대사"를 찾고(가장 많은 구간을 설명하는 것), 그 앞은 다시 같은 방법으로 푼다.
 *    대사로 못 푼 구간은 단어 판정 결과를 그대로 쓴다. 맨 끝은 '하는 중인 대사의 앞부분'일 수 있다.
 * 3) 어디서: 웹 워커(recognizer.worker.ts)에서 돌려 카메라 처리가 멈추지 않게 한다(구간 하나에 1초 넘게 걸릴 수 있음).
 *    워커를 못 쓰는 브라우저에서는 화면 쪽에서 이 클래스를 그대로 부른다.
 * 4) 못 알아본 구간: 혼자서는 어느 단어에도 안 맞은 구간(다시 하라고 안내한 구간)이 가운데 남아 있으면 대사 맞춤이 막힌다.
 *    그대로는 대사로 못 풀 때에만 그런 구간을 빼고 한 번 더 맞춰 본다.
 * 5) 같은 대사의 짧은 순서(예: 다섯 수어)로 이미 대사가 된 뒤 남은 수어(여섯째)가 따로 단어로 붙지 않게, 더 긴 순서가 있으면 그 수만큼 대사에 넣는다.
 * 기기가 느려 프레임 간격이 1/15초보다 벌어지면 찍힌 시각으로 초당 15장 간격을 다시 채운 뒤 비교한다(견본이 초당 15장).
 */
import { classify, classifyContinuous, type Candidate, type TemplateSet } from "./classifier.ts";
import { decodeLine, resampleByTime, type LineCandidate, type LineDecodeOptions, type UtteranceItem } from "./lineDecoder.ts";

export interface EngineInit {
  set: TemplateSet;
  lines: LineCandidate[];
  all: string[];          // 한 단어 판정에 쓰는 단어(견본이 있는 모든 말)
  splitVocab: string[];   // 이어 한 여러 단어를 나눌 때 쓰는 단어
  maxDistance: number;    // 한 단어 판정에서 이보다 멀면 '모르겠음'
  lineOptions?: LineDecodeOptions;
}
/** 한 구간의 단어 판정 결과(대사 판정과 따로). found가 비면 '모르겠음' */
export interface WordResult { found: Candidate[] }
/** 글 조각: 대사 문장 / 하는 중인 대사의 앞부분 / 단어 판정. from·to는 구간 번호(to는 포함 안 함) */
export type Block =
  | { kind: "line"; from: number; to: number; text: string; glosses: string[]; groups: Candidate[][]; mean: number; worst: number }
  | { kind: "prefix"; from: number; to: number; text: string; glosses: string[]; groups: Candidate[][]; mean: number }
  | { kind: "free"; from: number; to: number };
export type PushItem = { frames: number[][]; times?: number[] } | { gesture: string };

export class UtteranceEngine {
  private items: UtteranceItem[] = [];
  private init: EngineInit;
  // 혼자서는 어느 단어에도 안 맞은 구간(프레임 배열 자체를 기억한다)
  private dead = new WeakSet<object>();
  constructor(init: EngineInit) { this.init = init; }
  get size() { return this.items.length; }

  /** 구간(또는 몸짓)을 더하고 그 번호를 돌려준다. 프레임 시각을 주면 시간 기준으로 다시 채운다 */
  push(it: PushItem): number {
    if ("gesture" in it) this.items.push(it.gesture);
    else this.items.push(it.times && it.times.length === it.frames.length ? resampleByTime(it.frames, it.times) : it.frames);
    return this.items.length - 1;
  }
  /** 마지막 구간 지우기('한 단어 지우기') */
  pop() { this.items.pop(); }
  clear() { this.items = []; }

  /** 한 구간만 보고 단어 정하기: ① 한 단어(또는 문장 견본) ② 이어 한 여러 단어로 나누기 → 더 잘 맞는 쪽. 몸짓은 그대로 */
  words(index: number): WordResult {
    const it = this.items[index];
    if (it === undefined) return { found: [] };
    if (typeof it === "string") return { found: [{ word: it, distance: 0 }] };
    const { set, all, splitVocab, maxDistance } = this.init;
    const one = classify(it, set, { vocabulary: all, maxDistance }).best;
    const multi = classifyContinuous(it, set, { vocabulary: splitVocab, maxDistance }).words;
    const mean = multi.length ? multi.reduce((a, b) => a + b.distance, 0) / multi.length : Infinity;
    const found = multi.length > 1 && (!one || mean < one.distance - 0.02) ? multi : one ? [one] : [];
    if (!found.length) this.dead.add(it);
    return { found };
  }

  /** 쌓인 구간 전체를 글 조각으로 나눈다(끝에서부터 대사 찾기) */
  decode(): Block[] {
    const { set, lines, lineOptions } = this.init;
    const out: Block[] = [];
    let end = this.items.length, tail = true;
    while (end > 0) {
      const slice = this.items.slice(0, end);
      let r = decodeLine(slice, set, lines, { ...lineOptions, maxSkip: end });
      // keep[k] = 맞춤에 쓴 k번째 구간의 원래 번호(못 알아본 구간을 뺐을 때만 번호가 달라진다)
      let keep = slice.map((_, i) => i);
      const isDead = (x: UtteranceItem) => typeof x !== "string" && this.dead.has(x);
      if (!r.line && !(tail && r.prefix) && !isDead(slice[end - 1]) && slice.some(isDead)) {
        const live = keep.filter((i) => !isDead(slice[i]));
        const r2 = decodeLine(live.map((i) => slice[i]), set, lines, { ...lineOptions, maxSkip: live.length });
        if (r2.line || (tail && r2.prefix)) { r = r2; keep = live; }
      }
      // 조각별 단어 묶음을 원래 구간 번호 자리에 놓는다(뺀 구간 자리는 빈 묶음)
      const spread = (start: number, groups: Candidate[][]) => {
        const g: Candidate[][] = Array.from({ length: end - keep[start] }, () => []);
        groups.forEach((c, k) => { g[keep[start + k] - keep[start]] = c; });
        return g;
      };
      if (r.line) {
        const m = r.line;
        out.unshift({ kind: "line", from: keep[m.start], to: end, text: m.line.text, glosses: m.line.glosses, groups: spread(m.start, m.groups), mean: m.mean, worst: m.worst });
        end = keep[m.start];
      } else if (tail && r.prefix) {
        const m = r.prefix;
        out.unshift({ kind: "prefix", from: keep[m.start], to: end, text: m.line.text, glosses: m.line.glosses.slice(0, m.matched), groups: spread(m.start, m.groups), mean: m.mean });
        end = keep[m.start];
      } else {
        const last = out[0];
        if (last?.kind === "free" && last.from === end) last.from = end - 1;
        else out.unshift({ kind: "free", from: end - 1, to: end });
        end -= 1;
      }
      tail = false;
    }
    // 맨 끝에 단어로 남은 구간이 바로 앞 대사의 '더 긴 순서'에 들어갈 자리이면 그 대사에 넣는다(같은 글, 앞쪽 수어가 같은 순서)
    const a = out[out.length - 2], b = out[out.length - 1];
    if (a?.kind === "line" && b?.kind === "free") {
      const room = Math.max(0, ...lines.filter((l) => l.text === a.text && l.glosses.length > a.glosses.length && a.glosses.every((g, i) => l.glosses[i] === g)).map((l) => l.glosses.length - a.glosses.length));
      if (b.to - b.from <= room) { for (let i = b.from; i < b.to; i++) a.groups.push([]); a.to = b.to; out.pop(); }
    }
    return out;
  }
}

/** 화면 → 계산 쪽 말. 받은 순서대로 처리한다 */
export type WorkerIn =
  | { type: "init"; init: EngineInit }
  | { type: "push"; id: number; item: PushItem }
  | { type: "pop" }
  | { type: "clear" };
/** 계산 쪽 → 화면 말. decode의 size·lastId로 화면이 지금 목록에 맞는 결과인지 확인한다(지우기와 엇갈린 옛 결과는 버림) */
export type WorkerOut =
  | { type: "ready"; where: "worker" | "local" }
  | { type: "decode"; size: number; lastId: number | null; blocks: Block[]; ms: number }
  | { type: "words"; id: number; result: WordResult; ms: number }
  | { type: "error"; message: string };
export interface EngineHost { engine: UtteranceEngine | null; ids: number[]; where: "worker" | "local" }

/** 웹 워커와 화면 쪽(워커를 못 쓸 때)이 같이 쓰는 처리. 대사 판정(화면에 바로 보일 글)을 먼저, 단어 판정을 그다음에 보낸다 */
export function handleMessage(host: EngineHost, m: WorkerIn, post: (o: WorkerOut) => void) {
  try {
    if (m.type === "init") { host.engine = new UtteranceEngine(m.init); host.ids = []; post({ type: "ready", where: host.where }); return; }
    const e = host.engine;
    if (!e) return;
    const decode = () => {
      const t = performance.now();
      const blocks = e.decode();
      post({ type: "decode", size: e.size, lastId: host.ids[host.ids.length - 1] ?? null, blocks, ms: performance.now() - t });
    };
    if (m.type === "clear") { e.clear(); host.ids = []; decode(); return; }
    if (m.type === "pop") { e.pop(); host.ids.pop(); decode(); return; }
    const index = e.push(m.item);
    host.ids.push(m.id);
    decode();
    const t = performance.now();
    post({ type: "words", id: m.id, result: e.words(index), ms: performance.now() - t });
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
}

/** 문장표 줄 목록: 줄의 수어 순서 + 같은 줄로 알아들을 다른 순서. 같은 수어 순서는 처음 것만(lineTextByGlosses와 같은 규칙) */
export function scenarioLines(set: { scenarios: { lines: { korean: string; glosses?: string[]; parts?: { gloss: string }[]; recognize?: string[][] }[] }[] }): LineCandidate[] {
  const out: LineCandidate[] = [];
  const seen = new Set<string>();
  for (const s of set.scenarios) for (const l of s.lines) {
    for (const gs of [l.glosses ?? l.parts?.map((p) => p.gloss), ...(l.recognize ?? [])]) {
      if (!gs?.length || seen.has(gs.join(" "))) continue;
      seen.add(gs.join(" "));
      out.push({ text: l.korean, glosses: gs });
    }
  }
  return out;
}
