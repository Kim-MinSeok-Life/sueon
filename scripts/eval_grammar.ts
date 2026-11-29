/**
 * 문장 재현 채점: 단어 동작을 이어 붙여 만든 문장이 실제 사람이 한 번에 한 원본 문장과 얼마나 가까운지 잰다.
 * 1) 무엇: 원본 문장 동작(public/motions/scenario/SEN….json)의 수어 순서대로 단어 동작(extsrc_gloss)을 이어 붙이고,
 *    두 결과를 30fps 자세 열로 만들어 DTW로 비교한다(팔·손목·손가락 뼈 회전의 평균 각도 차이, 도).
 * 2) 왜: 문법 규칙(이음새·문장 속 축소·쉼)을 넣을 때마다 원본에 가까워졌는지 숫자로 확인하기 위해.
 * 3) 주의: 단어 동작이 그 원본 문장 촬영에서 잘라 낸 것이면(같은 촬영) 정답을 미리 본 셈이라 결과에 표시한다.
 * 실행: node --experimental-strip-types scripts/eval_grammar.ts [규칙 이름…]
 */
import { readFileSync, readdirSync } from "node:fs";
import * as THREE from "three";

type Clip = { duration: number; keyframes: { t: number; bones: Record<string, [number, number, number, number]> }[]; retarget?: { gloss_segments?: [string, number, number][]; source_sentence?: string; take?: string } };
const pub = (p: string) => new URL(`../public/${p}`, import.meta.url);
const read = (p: string) => JSON.parse(readFileSync(pub(p), "utf8"));
const index = read("motions/extsrc_gloss/index.json").items as Record<string, { path: string; source_take: string; segment_sec: [number, number] }>;
const BONES = ["leftUpperArm", "leftLowerArm", "leftHand", "rightUpperArm", "rightLowerArm", "rightHand",
  "rightIndexProximal", "rightMiddleProximal", "rightThumbProximal", "leftIndexProximal", "leftMiddleProximal", "leftThumbProximal"];
const FPS = 30;

function sample(clip: Clip, t: number, bone: string, out: THREE.Quaternion) {
  const kf = clip.keyframes;
  let i = 0;
  while (i < kf.length - 2 && kf[i + 1].t < t) i++;
  const a = kf[i], b = kf[Math.min(i + 1, kf.length - 1)];
  const qa = a.bones[bone], qb = b.bones[bone];
  if (!qa || !qb) return out.identity();
  const span = b.t - a.t;
  const k = span > 0 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 0;
  return out.slerpQuaternions(new THREE.Quaternion(...qa), new THREE.Quaternion(...qb), k);
}

// 자세 한 장 = 뼈마다 쿼터니언
type Pose = THREE.Quaternion[];
function framesOf(clip: Clip, a = 0, b = clip.duration, speed = 1): Pose[] {
  const out: Pose[] = [];
  for (let t = a; t <= b; t += speed / FPS) out.push(BONES.map((bn) => sample(clip, t, bn, new THREE.Quaternion())));
  return out;
}

export interface Rules {
  margin: number;      // 단어 핵심 구간 앞뒤 여유(초) — 앱 기본 0.05
  transition: number;  // 단어 사이 옮겨 가는 시간(초) — 앱 기본 0.2(LEAD_IN_CHAIN)
  speed: number;       // 문장 속 단어 재생 속도(1=그대로, >1 빠르게: 문장 속 축소)
  hold: number;        // 문장 끝 손 유지(초)
  overlap?: number;    // 이음새 겹치기(초): 앞 단어 끝과 다음 단어 시작을 겹쳐 섞음(사람의 동시조음). 0이면 '옮겨 가기'만
}
export const APP_DEFAULT: Rules = { margin: 0.05, transition: 0.2, speed: 1, hold: 0 };

/** 앱처럼 단어 동작을 잇는다: 각 단어는 핵심 구간만, 사이에는 앞 단어 끝 자세 → 다음 단어 첫 자세로 옮겨 가기 */
export function compose(words: Clip[], r: Rules): Pose[] {
  const out: Pose[] = [];
  let prev: Pose | null = null;
  for (const c of words) {
    const seg = c.retarget?.gloss_segments?.[0];
    const a = seg ? Math.max(0, seg[1] - r.margin) : 0, b = seg ? Math.min(c.duration, seg[2] + r.margin) : c.duration;
    const f = framesOf(c, a, b, r.speed);
    const ov = Math.min(Math.round((r.overlap ?? 0) * FPS), Math.floor(f.length / 2), Math.floor(out.length / 2));
    if (prev && f.length && ov > 0) {
      // 겹치기: 앞 단어 마지막 ov장과 다음 단어 처음 ov장을 서서히 섞는다(앞 단어가 끝나기 전에 다음 손 모양이 시작)
      const tail = out.splice(out.length - ov, ov);
      for (let k = 0; k < ov; k++) out.push(tail[k].map((q, j) => q.clone().slerp(f[k][j], (k + 1) / (ov + 1))));
      out.push(...f.slice(ov));
      prev = f[f.length - 1] ?? prev;
      continue;
    }
    if (prev && f.length) {
      const n = Math.max(1, Math.round(r.transition * FPS));
      for (let k = 1; k <= n; k++) out.push(prev.map((q, j) => q.clone().slerp(f[0][j], k / (n + 1))));
    }
    out.push(...f);
    prev = f[f.length - 1] ?? prev;
  }
  if (prev) for (let k = 0; k < Math.round(r.hold * FPS); k++) out.push(prev);
  return out;
}

const poseDist = (a: Pose, b: Pose) => a.reduce((s, q, j) => s + q.angleTo(b[j]), 0) / a.length;
/** DTW 평균 각도 차이(도)와, 늘이고 줄인 정도(경로 길이/원본 길이) */
export function compare(x: Pose[], y: Pose[]) {
  const n = x.length, m = y.length;
  const D = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(Infinity));
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  D[0][0] = 0;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    const c = poseDist(x[i - 1], y[j - 1]);
    let best = D[i - 1][j - 1], len = L[i - 1][j - 1];
    if (D[i - 1][j] < best) { best = D[i - 1][j]; len = L[i - 1][j]; }
    if (D[i][j - 1] < best) { best = D[i][j - 1]; len = L[i][j - 1]; }
    D[i][j] = best + c; L[i][j] = len + 1;
  }
  return { angleDeg: THREE.MathUtils.radToDeg(D[n][m] / L[n][m]), lengthRatio: n / m };
}

export function sentenceCases() {
  const files = readdirSync(pub("motions/scenario")).filter((f) => f.endsWith(".json"));
  return files.map((f) => {
    const orig = read(`motions/scenario/${f}`) as Clip;
    const segs = orig.retarget?.gloss_segments ?? [];
    const sid = f.replace(".json", "");
    const words = segs.map(([g]) => index[g] ? { g, clip: read(index[g].path.slice(1)) as Clip, take: index[g].source_take } : { g, clip: null, take: "" });
    const leak = words.some((w) => w.take.includes(sid));
    return { sid, glosses: segs.map((s) => s[0]), orig, words, leak, complete: words.every((w) => w.clip) };
  }).filter((c) => c.glosses.length >= 2);
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1].endsWith("eval_grammar.ts")) {
  const cases = sentenceCases();
  const variants: [string, Rules][] = [["앱 지금 방식", APP_DEFAULT]];
  for (const [name, r] of variants) {
    const rows = cases.filter((c) => c.complete).map((c) => {
      const origF = framesOf(c.orig, c.orig.retarget!.gloss_segments![0][1], c.orig.retarget!.gloss_segments!.at(-1)![2]);
      const comp = compose(c.words.map((w) => w.clip!), r);
      return { sid: c.sid, glosses: c.glosses.join("·"), leak: c.leak, ...compare(comp, origF) };
    });
    const clean = rows.filter((x) => !x.leak);
    const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
    console.log(`[${name}] 문장 ${rows.length}개(같은 촬영 제외 ${clean.length}개) · 평균 각도 차이 ${mean(clean.map((x) => x.angleDeg)).toFixed(1)}° · 길이 비 ${mean(clean.map((x) => x.lengthRatio)).toFixed(2)}`);
    for (const x of rows) console.log(`  ${x.sid} ${x.glosses}${x.leak ? " (같은 촬영 단어 포함)" : ""}: ${x.angleDeg.toFixed(1)}° · 길이 비 ${x.lengthRatio.toFixed(2)}`);
  }
}
