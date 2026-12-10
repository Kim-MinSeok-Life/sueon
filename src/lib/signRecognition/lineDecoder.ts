/**
 * 카메라 수어 인식 — 대사 문맥 판정(문장표 맞춤).
 *
 * 1) 무엇: 지금까지 한 수어 구간들이 문장표(시나리오 대사)의 어느 줄을 순서대로 한 것인지 찾는다.
 * 2) 어떻게: 줄마다 "i번째 구간은 그 줄의 j번째 단어"라고 놓고 그 단어의 견본과만 거리를 잰다(DTW, classifier.ts).
 *    손을 덜 내려 두세 단어가 한 구간이 된 경우는 그 구간을 줄의 단어 순서대로 나눠 본다(나눈 조각에도 ③을 똑같이 적용).
 *    줄 앞에 손을 잠깐 든 엉뚱한 구간이 끼어 있어도 되도록, 뒤쪽 구간들만으로 맞춰 보기도 한다(가장 많은 구간을 설명하는 쪽이 우선).
 *    아래를 모두 채울 때만 그 줄로 본다.
 *      ① 구간 길이로 가중한 평균 거리 ≤ maxMean
 *      ② 가장 먼 조각의 거리 ≤ maxPiece
 *      ③ 구간마다, 문맥이 기대한 단어의 거리가 전체 단어 중 가장 가까운 단어의 거리보다 margin 넘게 멀지 않다
 *         (다른 단어가 뚜렷하게 더 가까우면 문맥보다 그 단어를 믿는다)
 *         예외: 구간 하나가 통째로 한 단어이고 가장 가까운 단어가 줄의 바로 앞·뒤 단어이면 neighborMargin까지 받는다(아래 passes)
 *      ④ 같은 구간들로 맞춘 다른 문장(글이 다른 줄)의 평균 거리보다 gap 이상 가깝다
 * 3) 한계: 문장표에 없는 말은 여기서 풀지 못한다(null) → 화면은 단어 단위 판정으로 넘어간다.
 *    기준값은 본인 촬영(휴대폰으로 찍은 대사)으로 고른 값이라 처음 보는 사람에게는 다시 재야 한다.
 */
import { classify, wordDistance, type Candidate, type TemplateSet } from "./classifier.ts";

export interface LineCandidate { text: string; glosses: string[] }
/** 한 번에 한 말의 조각: 수어 구간(프레임 특징 열) 또는 몸짓 이름(고개 끄덕임 등, 손 수어가 아님) */
export type UtteranceItem = number[][] | string;
export interface LineMatch {
  line: LineCandidate;
  start: number;            // 맞추기에 쓴 첫 구간 번호(앞의 구간은 엉뚱한 동작으로 보고 뺐다)
  matched: number;          // 줄의 앞에서부터 몇 단어까지 맞췄는가
  complete: boolean;        // 줄 끝까지 맞췄는가
  words: Candidate[];       // 맞춘 단어(줄의 순서대로)와 거리. 몸짓은 거리 0
  groups: Candidate[][];    // 구간마다 맞춘 단어(groups[i]는 start+i번째 구간. 여러 단어가 한 구간이면 여러 개)
  mean: number;             // 구간 길이로 가중한 평균 거리
  worst: number;            // 가장 먼 조각의 거리
  margin: number;           // 구간(나눈 조각)별 (기대한 단어 거리 − 전체에서 가장 가까운 단어 거리)의 최댓값
  margins: number[];        // 위 값을 조각마다(words와 같은 순서). 몸짓은 0
  nears: number[];          // 조각마다: 그 조각에 가장 가까운 단어(아무 단어)의 거리. 몸짓은 0
  blended: boolean[];       // 조각마다: 그 조각에 가장 가까운 단어가 줄의 바로 앞·뒤 단어인가(③의 예외). 나눈 조각은 바깥 구간 쪽 옆 단어일 때만
}
export interface LineDecodeOptions {
  maxMean?: number; maxPiece?: number; margin?: number; gap?: number;
  neighborMargin?: number;  // ③의 예외: 옆 단어와 섞인 조각(blended)에 받아 주는 여유. margin 이하면 예외를 쓰지 않는다
  neighborMax?: number;     // 한 줄에서 그 예외를 쓸 수 있는 조각 수
  splitBlend?: boolean;     // 붙은 구간을 나눈 조각에도 그 예외를 쓸지(맨 끝·맨 앞 조각이 바깥 구간의 옆 단어와 섞인 경우만)
  shortBlend?: number;      // 붙은 구간을 나눈 조각이 이 장수 이하로 짧으면(짧은 수어가 옆 구간에 묻힌 경우) 그 예외 대상으로 본다. 0이면 끔
  marginFloor?: number;     // ③을 묻는 조건: 그 조각에 가장 가까운 단어의 거리가 이 값 이하일 때만
  singleMax?: number;       // 한 수어짜리 줄을 받는 거리 상한
  neighborMean?: number;    // 그 예외를 쓸 수 있는 줄의 평균 거리 상한(줄 전체가 잘 맞을 때만)
  maxMerge?: number;       // 한 구간에 이어 붙어 있을 수 있는 단어 수 상한
  minPiece?: number;        // 나눈 조각의 최소 프레임 수
  step?: number;            // 나눌 위치를 보는 간격(프레임)
  maxSkip?: number;         // 줄 앞에서 빼 볼 수 있는 엉뚱한 구간 수
  prune?: number;           // 조각 거리를 끝까지 재는 상한. 이보다 먼 조각은 쓰지 않는다. ②(maxPiece)보다 넉넉해야 ④가 경쟁 줄을 본다
  vocabulary?: string[];    // ③의 '전체 단어' 범위(없으면 견본이 있는 모든 단어)
}
// 기준값 고른 방법: 휴대폰으로 찍은 대사 촬영을 하나씩 빼고 나머지를 견본으로 두고 맞히기(초당 장수를 낮춘 경우 포함)와,
// 견본에 없는 촬영자의 단어 구간을 무작위 순서로 이은 경우(대사가 아니므로 대사가 뜨면 틀림)를 같이 재서,
// 틀린 대사가 가장 적고 맞힌 수가 가장 많은 조합을 골랐다(평균 0.7, 가장 먼 단어 0.8, 여유 0.05, 다른 대사와 차이 0.05)
// 한 수어짜리 줄(singleMax 0.6): 한 단어 판정과 같은 거리까지만 받는다. 더 느슨하면 흐리게 잡힌 수어 하나가 한 수어짜리 대사로 뜬다
// 꺼 둔 것: shortBlend(8로 켜면 다른 대사 구간을 섞은 입력 2건이 대사로 떴다), marginFloor(켜면 견본에 없는 사람의 틀린 순서가 대사로 뜨는 수가 늘었다), splitBlend(효과 없음)
// 한 수어짜리 줄(singleMax 0.6): 한 단어 판정과 같은 거리까지만 받는다. 더 느슨하면 흐리게 잡힌 수어 하나가 한 수어짜리 대사로 뜬다
// 꺼 둔 것: shortBlend(8로 켜면 다른 대사 구간을 섞은 입력 2건이 대사로 떴다), marginFloor(켜면 견본에 없는 사람의 틀린 순서가 대사로 뜨는 수가 늘었다), splitBlend(효과 없음)
export const LINE_DEFAULTS = { maxMean: 0.7, maxPiece: 0.8, margin: 0.05, gap: 0.05, neighborMargin: 0.25, neighborMax: 1, neighborMean: 0.4, splitBlend: false, shortBlend: 0, marginFloor: 9, singleMax: 0.6, prune: 1.0, maxMerge: 3, minPiece: 5, step: 2, maxSkip: 2 };

// 같은 구간·같은 단어의 거리를 다시 재지 않게 적어 둔다(구간이 하나씩 늘 때마다 앞 구간을 다시 보므로)
const memo = new WeakMap<TemplateSet, WeakMap<number[][], Map<string, number>>>();
function cacheOf(set: TemplateSet, frames: number[][]) {
  let bySet = memo.get(set);
  if (!bySet) { bySet = new WeakMap(); memo.set(set, bySet); }
  let m = bySet.get(frames);
  if (!m) { m = new Map(); bySet.set(frames, m); }
  return m;
}
function pieceDistance(set: TemplateSet, frames: number[][], a: number, b: number, word: string, prune: number): number {
  const c = cacheOf(set, frames), k = `${a}:${b}:${word}:${prune}`;
  let d = c.get(k);
  if (d === undefined) { d = wordDistance(a === 0 && b === frames.length ? frames : frames.slice(a, b), set, word, prune); c.set(k, d); }
  return d;
}
/** 구간(또는 그 a~b 조각)에 전체 단어 중 가장 가까운 단어와 그 거리(③에 쓴다). 견본이 없으면 null */
const memoNear = new WeakMap<TemplateSet, WeakMap<number[][], Map<string, Candidate | null>>>();
function freeNearest(set: TemplateSet, frames: number[][], vocabulary?: string[], a = 0, b = frames.length): Candidate | null {
  let bySet = memoNear.get(set);
  if (!bySet) { bySet = new WeakMap(); memoNear.set(set, bySet); }
  let c = bySet.get(frames);
  if (!c) { c = new Map(); bySet.set(frames, c); }
  const k = `${a}:${b}:${vocabulary ? vocabulary.join("|") : "all"}`;
  let r = c.get(k);
  if (r === undefined) { r = classify(a === 0 && b === frames.length ? frames : frames.slice(a, b), set, { vocabulary }).ranked[0] ?? null; c.set(k, r); }
  return r;
}
function freeDistance(set: TemplateSet, frames: number[][], vocabulary?: string[], a = 0, b = frames.length): number {
  return freeNearest(set, frames, vocabulary, a, b)?.distance ?? Infinity;
}

/** 한 구간을 정해진 단어 순서(2개 이상)대로 나눈다. 점수 = Σ(조각 거리 × 조각 길이). 못 나누면 null */
function splitInOrder(set: TemplateSet, frames: number[][], words: string[], minPiece: number, step: number, prune: number): { cost: number; pieces: Candidate[]; spans: [number, number][] } | null {
  const n = frames.length, k = words.length;
  if (n < k * minPiece) return null;
  const cuts: number[] = [];
  for (let i = 0; i <= n; i += step) cuts.push(i);
  if (cuts[cuts.length - 1] !== n) cuts.push(n);
  const C = cuts.length;
  // best[p][c]: 처음~cuts[c]를 앞의 단어 p개로 나눈 최소 점수
  const best = Array.from({ length: k + 1 }, () => new Array<number>(C).fill(Infinity));
  const from = Array.from({ length: k + 1 }, () => new Array<number>(C).fill(-1));
  best[0][0] = 0;
  for (let p = 1; p <= k; p++) {
    for (let c = 1; c < C; c++) {
      if (p === k && c !== C - 1) continue; // 마지막 단어는 구간 끝에서 끝난다
      for (let q = 0; q < c; q++) {
        if (!Number.isFinite(best[p - 1][q])) continue;
        const len = cuts[c] - cuts[q];
        if (len < minPiece) continue;
        const d = pieceDistance(set, frames, cuts[q], cuts[c], words[p - 1], prune);
        if (!Number.isFinite(d)) continue;
        const v = best[p - 1][q] + d * len;
        if (v < best[p][c]) { best[p][c] = v; from[p][c] = q; }
      }
    }
  }
  if (!Number.isFinite(best[k][C - 1])) return null;
  const pieces: Candidate[] = [], spans: [number, number][] = [];
  for (let p = k, c = C - 1; p > 0; p--) {
    const q = from[p][c];
    pieces.unshift({ word: words[p - 1], distance: pieceDistance(set, frames, cuts[q], cuts[c], words[p - 1], prune) });
    spans.unshift([cuts[q], cuts[c]]);
    c = q;
  }
  return { cost: best[k][C - 1], pieces, spans };
}

/**
 * 구간들(items[start..])을 한 줄의 앞에서부터 순서대로 맞춘다. 구간은 하나도 건너뛰지 않는다.
 * 돌려주는 것: 줄 끝까지 맞춘 것(complete)과, 앞부분만 맞춘 것 가운데 평균 거리가 가장 작은 것(prefix). 못 맞추면 null
 */
function matchLine(items: UtteranceItem[], start: number, set: TemplateSet, line: LineCandidate, o: typeof LINE_DEFAULTS & LineDecodeOptions): { complete: LineMatch | null; prefix: LineMatch | null } {
  const g = line.glosses, n = g.length, m = items.length;
  const prune = o.prune;
  type Cell = { cost: number; words: Candidate[]; groups: Candidate[][]; worst: number; margins: number[]; blended: boolean[]; nears: number[] };
  let row: (Cell | null)[] = new Array(n + 1).fill(null);
  row[0] = { cost: 0, words: [], groups: [], worst: 0, margins: [], blended: [], nears: [] };
  let frames = 0;
  for (let i = start; i < m; i++) {
    const next: (Cell | null)[] = new Array(n + 1).fill(null);
    const it = items[i];
    if (typeof it !== "string") frames += it.length;
    for (let j = 0; j < n; j++) {
      const cur = row[j];
      if (!cur) continue;
      const put = (j2: number, cost: number, pieces: Candidate[], margins: number[], blended: boolean[] = pieces.map(() => false)) => {
        const worst = Math.max(cur.worst, ...pieces.map((p) => p.distance));
        const cell = { cost: cur.cost + cost, words: [...cur.words, ...pieces], groups: [...cur.groups, pieces], worst, margins: [...cur.margins, ...margins], blended: [...cur.blended, ...blended], nears: [...cur.nears, ...pieces.map((pc, x) => pc.distance - margins[x])] };
        if (!next[j2] || cell.cost < next[j2]!.cost) next[j2] = cell;
      };
      if (typeof it === "string") { if (g[j] === it) put(j + 1, 0, [{ word: it, distance: 0 }], [0]); continue; }
      for (let k = 1; k <= Math.min(o.maxMerge, n - j); k++) {
        const ws = g.slice(j, j + k);
        if (ws.some((w) => !set.words[w]?.length)) break; // 견본이 없는 단어(몸짓 등)는 수어 구간으로 맞출 수 없다
        if (k === 1) {
          const d = pieceDistance(set, it, 0, it.length, ws[0], prune);
          if (!Number.isFinite(d)) continue;
          // 이 구간에 가장 가까운 단어가 줄의 바로 앞·뒤 단어인가(짧은 수어가 옆 단어로 넘어가는 모습과 섞인 경우 → ③의 예외 대상)
          const near = freeNearest(set, it, o.vocabulary);
          const blended = !!near && near.word !== ws[0] && (near.word === g[j - 1] || near.word === g[j + 1]);
          put(j + 1, d * it.length, [{ word: ws[0], distance: d }], [d - (near?.distance ?? Infinity)], [blended]);
        } else {
          const r = splitInOrder(set, it, ws, o.minPiece, o.step, prune);
          // 나눈 조각마다 ③: 조각이 다른 단어(예: 앞 단어의 뒷부분)에 뚜렷하게 더 가까우면 빠진 단어를 억지로 채운 것으로 본다
          // 예외 대상(SPLITBLEND): 구간의 맨 끝 조각이 '다음 구간의 단어'(줄의 다음 단어)에, 맨 앞 조각이 '앞 구간의 단어'에 가장 가까운 경우만.
          // 같은 구간 안의 옆 조각 단어에 가까운 것은 대상이 아니다(빠진 단어를 억지로 채운 모습과 구별되지 않는다)
          if (r) {
            const nears = r.spans.map(([a, b]) => freeNearest(set, it, o.vocabulary, a, b));
            put(j + k, r.cost, r.pieces, r.pieces.map((pc, x) => pc.distance - (nears[x]?.distance ?? Infinity)),
              r.pieces.map((pc, x) => !!nears[x] && nears[x]!.word !== pc.word && ((o.splitBlend && ((x === k - 1 && nears[x]!.word === g[j + k]) || (x === 0 && nears[x]!.word === g[j - 1]))) || r.spans[x][1] - r.spans[x][0] <= o.shortBlend)));
          }
        }
      }
    }
    row = next;
  }
  const mk = (j: number): LineMatch | null => {
    const c = row[j];
    return c ? { line, start, matched: j, complete: j === n, words: c.words, groups: c.groups, mean: frames ? c.cost / frames : 0, worst: c.worst, margin: Math.max(0, ...c.margins), margins: c.margins, blended: c.blended, nears: c.nears } : null;
  };
  let prefix: LineMatch | null = null;
  for (let j = 1; j < n; j++) { const s = mk(j); if (s && (!prefix || s.mean < prefix.mean)) prefix = s; }
  return { complete: mk(n), prefix };
}

/** 모든 줄·모든 시작 구간(앞에서 maxSkip개까지 빼 봄)의 맞춤 결과. 기준으로 거르지 않는다 */
export function scoreLines(items: UtteranceItem[], set: TemplateSet, lines: LineCandidate[], opts: LineDecodeOptions = {}): LineMatch[] {
  const o = { ...LINE_DEFAULTS, ...opts };
  const out: LineMatch[] = [];
  for (let s = 0; s < items.length && s <= o.maxSkip; s++) {
    for (const line of lines) {
      if (!line.glosses.length) continue;
      const r = matchLine(items, s, set, line, o);
      if (r.complete) out.push(r.complete);
      if (r.prefix) out.push(r.prefix);
    }
  }
  return out.sort((a, b) => a.mean - b.mean);
}

// ③의 예외: 조각의 여유가 margin을 넘어도, 그 조각이 구간 하나를 통째로 쓴 것이고 그 구간에 가장 가까운 단어가
// 줄의 바로 앞·뒤 단어이면(blended) neighborMargin까지 받는다. 한 줄에 neighborMax개까지, 줄의 평균 거리가 neighborMean 이하일 때만.
// (기기가 느려 짧은 수어가 두세 장만 찍히면 옆 단어로 넘어가는 모습이 섞여 옆 단어에 더 가깝게 나온다.
//  줄에 없는 단어나 떨어진 단어에 더 가까운 조각은 예외가 아니다 → 다른 단어를 한 경우는 그대로 걸러진다)
const passes = (s: LineMatch, o: typeof LINE_DEFAULTS) => {
  if (s.mean > o.maxMean || s.worst > o.maxPiece) return false;
  // 한 수어짜리 줄은 한 단어 판정과 같은 기준(singleMax)까지만 받는다: 구간 하나가 흐릿하게 닮았다고 대사 문장으로 바꾸지 않는다
  if (s.words.length === 1 && s.worst > o.singleMax) return false;
  let excused = 0;
  for (let i = 0; i < s.margins.length; i++) {
    if (s.margins[i] <= o.margin) continue;
    // 가장 가까운 단어조차 한 단어로 알아볼 만큼 가깝지 않으면(marginFloor 초과) '다른 단어였다'는 근거가 못 된다 → ③을 묻지 않는다(①②④는 그대로)
    if (s.nears[i] > o.marginFloor) continue;
    if (!s.blended[i] || s.mean > o.neighborMean || s.margins[i] > o.neighborMargin || ++excused > o.neighborMax) return false;
  }
  return true;
};

/**
 * 기준 ①~④를 채우는 '끝까지 맞춘 줄'. 여러 개면 더 많은 구간을 설명하는 것(시작이 앞인 것), 그다음 평균 거리가 작은 것.
 * 없으면 null(화면은 단어 단위 판정으로 넘어간다). prefix: 아직 줄 중간일 때 화면에 보여 줄 앞부분(기준 ①~③을 채운 것만)
 */
export function decodeLine(items: UtteranceItem[], set: TemplateSet, lines: LineCandidate[], opts: LineDecodeOptions = {}): { line: LineMatch | null; prefix: LineMatch | null; all: LineMatch[] } {
  const all = scoreLines(items, set, lines, opts);
  return { ...pickLine(all, opts), all };
}

/** scoreLines 결과에서 기준 ①~④로 줄(과 앞부분)을 고른다. 기준값만 바꿔 다시 고를 때도 쓴다(거리는 다시 재지 않음) */
export function pickLine(all: LineMatch[], opts: LineDecodeOptions = {}): { line: LineMatch | null; prefix: LineMatch | null } {
  const o = { ...LINE_DEFAULTS, ...opts };
  const complete = all.filter((s) => s.complete);
  let line: LineMatch | null = null;
  for (const s of complete) {
    if (!passes(s, o)) continue;
    // ④ 같은 시작에서 맞춘, 글이 다른 줄이 너무 가까우면 어느 줄인지 정하지 않는다
    const rival = complete.find((r) => r.start === s.start && r.line.text !== s.line.text);
    if (rival && rival.mean - s.mean < o.gap) continue;
    if (!line || s.start < line.start || (s.start === line.start && s.mean < line.mean)) line = s;
  }
  // 앞부분: 마지막 구간까지 쓴 것 가운데 기준을 채운 것. 더 많은 구간을 설명하는 것(시작이 앞인 것), 그다음 평균 거리가 작은 것
  // (평균만 보면 마지막 구간 하나를 어느 줄의 첫 단어로 본 것이 늘 가장 작아 앞 구간들을 설명하지 못한다). 줄이 정해졌으면 필요 없음
  let prefix: LineMatch | null = null;
  if (!line) for (const s of all) {
    if (s.complete || !passes(s, o)) continue;
    if (!prefix || s.start < prefix.start || (s.start === prefix.start && s.mean < prefix.mean)) prefix = s;
  }
  return { line, prefix };
}

/**
 * 시간 기준으로 다시 채우기: 기기가 느려 프레임이 덜 들어왔을 때(초당 15장보다 적게), 찍힌 시각을 보고
 * 초당 fps장 간격으로 사이를 이어 채운다(견본은 초당 15장). 손이 한 프레임에만 있으면 가까운 프레임 값을 쓴다.
 * 프레임 간격이 이미 1/fps초 근처면(1.25배 이내) 그대로 돌려준다.
 */
export function resampleByTime(frames: number[][], times: number[], fps = 15): number[][] {
  const n = frames.length;
  if (n < 2 || times.length !== n) return frames;
  const step = 1000 / fps;
  const span = times[n - 1] - times[0];
  if (!(span > 0) || span / (n - 1) <= step * 1.25) return frames;
  const out: number[][] = [];
  const count = Math.max(2, Math.round(span / step) + 1);
  let i = 0;
  for (let k = 0; k < count; k++) {
    const t = times[0] + (span * k) / (count - 1);
    while (i < n - 2 && times[i + 1] < t) i++;
    const a = frames[i], b = frames[i + 1];
    const w = Math.min(1, Math.max(0, (t - times[i]) / ((times[i + 1] - times[i]) || 1)));
    out.push(mix(a, b, w));
  }
  return out;
}
// 손 하나의 값 묶음: 0~21(오른손), 22~43(왼손). 44 뒤(검지 끝 등)는 두 프레임 모두 있을 때만 잇는다
function mix(a: number[], b: number[], w: number): number[] {
  const r = a.slice();
  for (const off of [0, 22]) {
    if (a[off] !== b[off]) { const src = w < 0.5 ? a : b; for (let d = off; d < off + 22; d++) r[d] = src[d]; continue; }
    for (let d = off + 1; d < off + 22; d++) r[d] = a[d] + (b[d] - a[d]) * w;
  }
  for (let d = 44; d < a.length; d++) r[d] = a[d] + ((b[d] ?? a[d]) - a[d]) * w;
  return r;
}
