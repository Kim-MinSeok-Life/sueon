/**
 * 카메라 수어 인식 — 견본 비교(DTW, 동적 시간 정렬) 분류기.
 *
 * 1) 무엇: 입력 동작의 특징 열을 단어별 견본 특징 열과 비교해 가장 가까운 단어를 고른다.
 * 2) 어떻게: 같은 수어라도 사람마다 빠르기가 다르므로, DTW로 두 열의 시간축을 늘이고 줄여 가장 잘 맞는 짝을 찾은 뒤
 *    짝지은 프레임끼리의 거리 평균을 '차이'로 쓴다. 단어마다 견본 여러 개 중 가장 가까운 거리를 그 단어의 점수로 한다.
 * 3) 한계: 견본에 없는 단어는 알아보지 못하고 가장 비슷한 단어를 고를 위험이 있다 → 거리 기준(maxDistance)을 넘으면
 *    '모르겠음'으로 돌려준다. 견본이 촬영자 1~2명뿐이라 처음 보는 사람에게는 정확도가 떨어질 수 있다.
 */
export interface SignTemplate { signer: string; take: string; frames: number[][] }
export interface TemplateSet { format: string; sign_language: string; fps: number; words: Record<string, SignTemplate[]> }
export interface Candidate { word: string; distance: number }

// 특징 묶음별 무게와 전처리. 자체 평가(단어 23·14개, 144건)에서 고른 값. 견본 데이터가 생기면 다시 측정:
//   기본(위치 1.0·손모양 0.8) 52.8% → 손모양 2.0·위치 0.5 + 손 위치 중심화 + 앞뒤 20% 자르기 72.9%
//   (같은 144건으로 고른 값이라 처음 보는 사람에게는 이보다 낮을 수 있다)
const W = { present: 0.5, wrist: 0.5, angle: 2.0, palm: 0.5 };
const TRIM = 0.2;        // 구간 앞뒤에 섞이는 '앞뒤 단어로 옮겨 가는 움직임'을 덜어 낸다
const CENTER = 0.7;      // 손목 위치에서 구간 평균의 70%를 빼서 사람마다 다른 손 높이·몸 앞 거리 차이를 줄인다

/** 비교 전 처리: 앞뒤 자르기 + 손 위치 중심화 (견본과 입력에 똑같이 적용) */
export function prepareSequence(seq: number[][]): number[][] {
  let s = seq;
  if (s.length > 6) { const k = Math.floor(s.length * TRIM); s = s.slice(k, s.length - k); }
  s = s.map((x) => x.slice());
  for (const off of [0, 22]) {
    const pres = s.filter((x) => x[off] === 1);
    if (!pres.length) continue;
    for (let i = 1; i <= 3; i++) {
      const m = pres.reduce((a, x) => a + x[off + i], 0) / pres.length;
      for (const x of s) if (x[off] === 1) x[off + i] -= m * CENTER;
    }
  }
  return s;
}

function frameDistance(a: number[], b: number[]): number {
  let d = 0;
  for (const off of [0, 22]) {
    const pa = a[off], pb = b[off];
    if (pa !== pb) { d += W.present; continue; }   // 한쪽만 손이 있으면 고정 벌점
    if (!pa) continue;                              // 둘 다 손 없음
    d += W.wrist * Math.hypot(a[off + 1] - b[off + 1], a[off + 2] - b[off + 2], (a[off + 3] - b[off + 3]) * 0.5); // 깊이는 추정값이라 절반
    let ang = 0;
    for (let i = 4; i < 19; i++) ang += Math.abs(a[off + i] - b[off + i]);
    d += W.angle * (ang / 15);
    d += W.palm * Math.hypot(a[off + 19] - b[off + 19], a[off + 20] - b[off + 20], a[off + 21] - b[off + 21]) / 2;
  }
  return d;
}

/**
 * cutoff: 이 값보다 큰 거리는 필요 없을 때(이미 더 가까운 견본을 찾았을 때) 넘긴다.
 * 표의 한 줄 전체가 cutoff를 넘으면 끝까지 가도 넘으므로(누적값은 줄어들지 않는다) 거기서 그만두고 Infinity를 돌려준다.
 * cutoff 이하인 거리는 그만두지 않으므로 값이 달라지지 않는다(계산 시간만 줄어든다).
 */
export function dtwDistance(A: number[][], B: number[][], band = 0.5, cutoff = Infinity): number {
  const n = A.length, m = B.length;
  if (!n || !m) return Infinity;
  const w = Math.max(Math.ceil(Math.max(n, m) * band), Math.abs(n - m));
  const limit = cutoff * (n + m);
  // 표 전체 대신 두 줄만 둔다(바로 윗줄과 지금 줄)
  let prev = new Float64Array(m + 1).fill(Infinity), cur = new Float64Array(m + 1);
  prev[0] = 0;
  for (let i = 1; i <= n; i++) {
    cur.fill(Infinity);
    const j0 = Math.max(1, i - w), j1 = Math.min(m, i + w);
    let rowMin = Infinity;
    for (let j = j0; j <= j1; j++) {
      const v = frameDistance(A[i - 1], B[j - 1]) + Math.min(prev[j], cur[j - 1], prev[j - 1]);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > limit) return Infinity;
    const t = prev; prev = cur; cur = t;
  }
  return prev[m] / (n + m);
}

// 견본 전처리 결과를 한 번만 계산해 둔다(여러 단어 나누기에서 같은 견본을 수천 번 비교하므로)
const prepared = new WeakMap<SignTemplate, number[][]>();
function preparedTemplate(t: SignTemplate) {
  let p = prepared.get(t);
  if (!p) { p = prepareSequence(t.frames); prepared.set(t, p); }
  return p;
}

/** 전처리한 입력과 한 단어의 견본들 사이의 가장 가까운 거리. cutoff보다 먼 견본은 끝까지 계산하지 않는다 */
function nearestTemplate(input: number[][], tpls: SignTemplate[], cutoff = Infinity): number {
  let best = Infinity;
  for (const t of tpls) {
    const d = dtwDistance(input, preparedTemplate(t), 0.5, Math.min(best, cutoff));
    if (d < best) best = d;
  }
  return best;
}

/** 구간과 한 단어의 거리(그 단어 견본들 중 가장 가까운 것). 견본이 없는 단어는 Infinity. 문맥으로 기대하는 단어와만 견줄 때 쓴다.
 *  cutoff를 주면 그보다 먼 것은 끝까지 재지 않고 Infinity(더 멀다는 것만 안다) — 계산을 줄인다 */
export function wordDistance(seq: number[][], set: TemplateSet, word: string, cutoff = Infinity): number {
  const tpls = set.words[word];
  if (!tpls?.length || !seq.length) return Infinity;
  const d = nearestTemplate(prepareSequence(seq), tpls, cutoff);
  return d > cutoff ? Infinity : d;
}

export function classify(seq: number[][], set: TemplateSet, opts: { vocabulary?: string[]; maxDistance?: number } = {}): { best: Candidate | null; ranked: Candidate[] } {
  const ranked: Candidate[] = [];
  const input = prepareSequence(seq);
  for (const [word, tpls] of Object.entries(set.words)) {
    if (opts.vocabulary && !opts.vocabulary.includes(word)) continue;
    ranked.push({ word, distance: nearestTemplate(input, tpls) });
  }
  ranked.sort((a, b) => a.distance - b.distance);
  const top = ranked[0];
  const ok = top && Number.isFinite(top.distance) && (opts.maxDistance === undefined || top.distance <= opts.maxDistance);
  return { best: ok ? top : null, ranked };
}

/** 가장 가까운 단어 하나만 필요할 때: 지금까지의 최소 거리보다 먼 단어·견본은 끝까지 계산하지 않는다(결과는 classify의 1순위와 같다) */
function nearestWord(seq: number[][], set: TemplateSet, vocabulary?: string[]): Candidate | null {
  const input = prepareSequence(seq);
  let top: Candidate | null = null;
  for (const [word, tpls] of Object.entries(set.words)) {
    if (vocabulary && !vocabulary.includes(word)) continue;
    const d = nearestTemplate(input, tpls, top ? top.distance : Infinity);
    if (!top || d < top.distance) top = { word, distance: d };
  }
  return top;
}

/**
 * 손을 내리지 않고 이어서 한 여러 단어 나누기 (구간 나누기 + 분류를 함께).
 * 1) 무엇: 한 구간이 단어 하나보다 길 때, 여러 단어로 나눴을 때가 통째로 한 단어로 볼 때보다 견본과 더 잘 맞으면 나눈다.
 * 2) 어떻게: 나눌 위치를 모두 시험하는 동적 계획법. 점수 = Σ(조각 거리 × 조각 길이) + 단어를 하나 더할 때마다 벌점(penalty × 구간 길이).
 *    즉 나눈 쪽의 평균 거리가 통째보다 penalty 이상 작을 때만 나눈다(한 단어를 둘로 잘못 쪼개는 일을 줄임).
 *    벌점을 길이에 비례시켜, 구간 길이(손이 보인 프레임 수)가 달라도 같은 기준이 되게 한다.
 * 3) 한계: 조각 최소 길이(minLen)보다 짧은 단어는 못 나눈다. 단어 사이 옮겨 가는 동작은 각 조각 앞뒤 자르기로만 덜어 낸다.
 */
export function classifyContinuous(
  seq: number[][], set: TemplateSet,
  opts: { vocabulary?: string[]; maxDistance?: number; minLen?: number; maxLen?: number; maxWords?: number; penalty?: number; step?: number } = {},
): { words: Candidate[]; whole: Candidate | null } {
  // 기본값(penalty 0.02, step 2 등)은 본인 촬영 견본이 생기면 다시 측정해야 한다.
  // step 2: 나눌 위치를 2프레임 간격으로 본다(계산량을 줄임). maxLen: 한 조각은 최대 40프레임(15fps)까지만 본다
  // maxWords 6·maxLen 40: 시나리오 1의 '서울 기차역 가다 곳 여기 맞다'(수어 6개)를 손을 내리지 않고 이어 하면
  // 3단어까지로는 나누지 못했고, '어떻게'는 사전 영상 구간이 39프레임이라 32프레임 조각에 안 들어갔다.
  // 사전 영상 구간을 이어 붙인 시험(자기 견본이라 상한값)에서 3·6·3단어 줄 모두 맞게 나뉘었고, 147프레임 계산은 Node에서 1.5초
  const minLen = opts.minLen ?? 4, maxLen = opts.maxLen ?? 40, maxWords = opts.maxWords ?? 6, penalty = opts.penalty ?? 0.02, step = opts.step ?? 2;
  const n = seq.length;
  const whole = classify(seq, set, opts).best;
  if (n < minLen * 2) return { words: whole ? [whole] : [], whole };
  // 나눌 수 있는 위치: 처음·끝과 step 간격
  const cuts: number[] = [];
  for (let i = 0; i <= n; i += step) cuts.push(i);
  if (cuts[cuts.length - 1] !== n) cuts.push(n);
  const memo = new Map<string, Candidate | null>();
  const seg = (a: number, b: number) => {
    const k = `${a}:${b}`;
    if (!memo.has(k)) memo.set(k, nearestWord(seq.slice(a, b), set, opts.vocabulary));
    return memo.get(k)!;
  };
  // best[c][w]: 처음~cuts[c]를 단어 w개로 나눈 최소 점수
  const C = cuts.length;
  const best = Array.from({ length: C }, () => new Array(maxWords + 1).fill(Infinity));
  const from = Array.from({ length: C }, () => new Array(maxWords + 1).fill(-1));
  best[0][0] = 0;
  for (let c = 1; c < C; c++) {
    for (let p = 0; p < c; p++) {
      const len = cuts[c] - cuts[p];
      if (len < minLen || len > maxLen) continue;
      const r = seg(cuts[p], cuts[c]);
      if (!r || !Number.isFinite(r.distance)) continue;
      for (let w = 1; w <= maxWords; w++) {
        const v = best[p][w - 1] + r.distance * len + (w > 1 ? penalty * n : 0);
        if (v < best[c][w]) { best[c][w] = v; from[c][w] = p; }
      }
    }
  }
  let bw = 1;
  for (let w = 2; w <= maxWords; w++) if (best[C - 1][w] < best[C - 1][bw]) bw = w;
  if (bw === 1 || !Number.isFinite(best[C - 1][bw])) return { words: whole ? [whole] : [], whole };
  const out: Candidate[] = [];
  for (let c = C - 1, w = bw; w > 0; w--) { const p = from[c][w]; out.unshift(seg(cuts[p], cuts[c])!); c = p; }
  // 이어진 같은 단어는 하나로(한 단어를 둘로 쪼갠 경우)
  const merged = out.filter((x, i) => i === 0 || x.word !== out[i - 1].word);
  if (merged.length === 1) return { words: whole ? [whole] : [], whole };
  if (opts.maxDistance !== undefined && merged.some((x) => x.distance > opts.maxDistance!)) return { words: whole ? [whole] : [], whole };
  return { words: merged, whole };
}
