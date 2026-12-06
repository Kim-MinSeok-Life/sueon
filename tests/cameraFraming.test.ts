import { test } from "node:test";
import assert from "node:assert/strict";
import { framingAdvice, handCropRect, mapTileLandmarks, shoulders, StillnessGate, upperBodyVisible } from "../src/lib/signRecognition/camera.ts";
import type { Vec3 } from "../src/lib/signRecognition/features.ts";

// 합성 몸 관절(33점): 어깨 가운데 (cx, cy), 어깨너비 sw. 오른어깨(12)는 화면 왼쪽, 왼어깨(11)는 오른쪽
function body(cx: number, cy: number, sw: number): Vec3[] {
  const P: Vec3[] = Array.from({ length: 33 }, () => [cx, cy, 0] as Vec3);
  P[0] = [cx, cy - 0.8 * sw, 0];
  P[11] = [cx + sw / 2, cy, 0]; P[12] = [cx - sw / 2, cy, 0];
  P[15] = [cx + sw / 2, cy + sw, 0]; P[16] = [cx - sw / 2, cy + sw, 0];
  P[17] = [cx + sw / 2 + 10, cy + sw - 20, 0]; P[19] = [cx + sw / 2 - 10, cy + sw - 20, 0];
  P[18] = [cx - sw / 2 - 10, cy + sw - 20, 0]; P[20] = [cx - sw / 2 + 10, cy + sw - 20, 0];
  return P;
}

test("상반신 판단: 코·두 어깨가 화면 안이고 보이면 된다(엉덩이는 보지 않음)", () => {
  const lms = Array.from({ length: 33 }, () => ({ x: 0.5, y: 1.4, visibility: 0.1 })); // 엉덩이 등은 화면 밖
  lms[0] = { x: 0.5, y: 0.2, visibility: 0.99 }; lms[11] = { x: 0.7, y: 0.5, visibility: 0.9 }; lms[12] = { x: 0.3, y: 0.5, visibility: 0.9 };
  assert.equal(upperBodyVisible(lms), true);
  lms[11] = { x: 1.05, y: 0.5, visibility: 0.9 }; // 어깨가 화면 밖(너무 가까움)
  assert.equal(upperBodyVisible(lms), false);
  assert.equal(upperBodyVisible(undefined), false);
});

test("거리 안내: 어깨너비 ÷ 화면 너비", () => {
  assert.equal(framingAdvice(0.45), "back");
  assert.equal(framingAdvice(0.19), "ok");
  assert.equal(framingAdvice(0.06), "forward");
});

test("손목 잘라내기 칸: 크기 = 어깨너비 × 1.5, 손가락 쪽으로 옮긴 중심", () => {
  const P = body(320, 200, 100);
  const r = handCropRect(P, "R");
  assert.equal(r.size, 150);
  const cx = r.x + r.size / 2, cy = r.y + r.size / 2;
  assert.ok(Math.abs(cx - 270) < 1e-9);          // 오른손목 x=270, 검지·새끼 뿌리 가운데도 x=270
  assert.ok(Math.abs(cy - (300 - 0.7 * 20)) < 1e-9);
});

test("잘라 키운 칸의 손 좌표를 영상 좌표로 되돌린다", () => {
  const rects = [{ x: 100, y: 50, size: 200 }];
  const { pts } = mapTileLandmarks([{ x: 0.5, y: 0.25, z: 0.1 }], rects);
  assert.deepEqual(pts[0], [200, 100, 20]);
  const two = [{ x: 0, y: 0, size: 100 }, { x: 500, y: 500, size: 50 }];
  const m = mapTileLandmarks([{ x: 0.75, y: 0.5, z: 0 }], two); // 오른쪽 칸 가운데
  assert.equal(m.tile, 1);
  assert.deepEqual(m.pts[0], [525, 525, 0]);
});

test("자리 잡기: 1초 가만히 → 준비, 몸 전체가 크게 움직이면 다시 자리 잡는 중", () => {
  const g = new StillnessGate();
  let t = 0;
  for (; t < 900; t += 66) assert.equal(g.push(t, shoulders(body(320, 200, 100))), "settling");
  for (; t < 1200; t += 66) g.push(t, shoulders(body(320 + (t % 2) * 3, 200, 100)));
  assert.equal(g.ready, true);
  // 손만 움직이는 수어: 어깨는 그대로 → 준비 유지
  for (let i = 0; i < 15; i++, t += 66) assert.equal(g.push(t, shoulders(body(321, 201, 101))), "ready");
  // 걸어서 옆으로 이동(어깨너비의 0.6배) → 다시 자리 잡는 중
  for (let i = 0; i < 5; i++, t += 66) g.push(t, shoulders(body(321 + i * 15, 201, 101)));
  assert.equal(g.ready, false);
  // 몸이 안 보이면 처음부터
  g.push(t, null);
  assert.equal(g.ready, false);
});
