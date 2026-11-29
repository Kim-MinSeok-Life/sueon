// 문장 재현 규칙 고르기: 문장 절반(A)으로 규칙값을 고르고 나머지 절반(B)으로 확인한다(같은 자료로 고르고 채점하는 낙관 방지)
import { sentenceCases, compose, compare, APP_DEFAULT, type Rules } from "./eval_grammar.ts";
import * as THREE from "three";
const cases = sentenceCases().filter((c) => c.complete && !c.leak);
// 짝수/홀수로 나눠 한쪽으로 고르고 다른 쪽으로 확인(같은 자료로 고르고 채점하는 낙관 방지)
const A = cases.filter((_, i) => i % 2 === 0), B = cases.filter((_, i) => i % 2 === 1);
const FPS = 30;
function origFrames(c: any) {
  const s = c.orig.retarget.gloss_segments; const a = s[0][1], b = s.at(-1)[2];
  const out: THREE.Quaternion[][] = []; const BONES = ["leftUpperArm","leftLowerArm","leftHand","rightUpperArm","rightLowerArm","rightHand","rightIndexProximal","rightMiddleProximal","rightThumbProximal","leftIndexProximal","leftMiddleProximal","leftThumbProximal"];
  const kf = c.orig.keyframes;
  for (let t = a; t <= b; t += 1 / FPS) {
    let i = 0; while (i < kf.length - 2 && kf[i + 1].t < t) i++;
    const p = kf[i], q = kf[Math.min(i + 1, kf.length - 1)]; const k = q.t > p.t ? Math.min(1, Math.max(0, (t - p.t) / (q.t - p.t))) : 0;
    out.push(BONES.map((bn) => p.bones[bn] && q.bones[bn] ? new THREE.Quaternion().slerpQuaternions(new THREE.Quaternion(...p.bones[bn]), new THREE.Quaternion(...q.bones[bn]), k) : new THREE.Quaternion()));
  }
  return out;
}
const OF = new Map(cases.map((c) => [c.sid, origFrames(c)]));
const score = (set: any[], r: Rules) => { const xs = set.map((c) => compare(compose(c.words.map((w: any) => w.clip), r), OF.get(c.sid)!)); return { a: xs.reduce((s, x) => s + x.angleDeg, 0) / xs.length, l: xs.reduce((s, x) => s + x.lengthRatio, 0) / xs.length }; };
let best: [number, Rules] = [Infinity, APP_DEFAULT];
// 목표: 각도 차이는 작게, 길이는 원본과 비슷하게(길이 비 1에서 0.1 벗어날 때마다 1° 벌점)
for (const speed of [1, 1.1, 1.2, 1.3, 1.4]) for (const transition of [0.08, 0.12, 0.16, 0.2, 0.3]) for (const margin of [0, 0.05, 0.1]) for (const overlap of [0, 0.1, 0.2]) {
  const r = { ...APP_DEFAULT, speed, transition, margin, overlap }; const s = score(A, r); const obj = s.a + 10 * Math.abs(1 - s.l);
  if (obj < best[0]) best = [obj, r];
}
const base = { A: score(A, APP_DEFAULT), B: score(B, APP_DEFAULT) }, tuned = { A: score(A, best[1]), B: score(B, best[1]) };
console.log("고른 규칙", best[1]);
console.log(`지금 방식  A ${base.A.a.toFixed(1)}° 길이 ${base.A.l.toFixed(2)} | B(확인용) ${base.B.a.toFixed(1)}° 길이 ${base.B.l.toFixed(2)}`);
console.log(`규칙 적용  A ${tuned.A.a.toFixed(1)}° 길이 ${tuned.A.l.toFixed(2)} | B(확인용) ${tuned.B.a.toFixed(1)}° 길이 ${tuned.B.l.toFixed(2)}`);
