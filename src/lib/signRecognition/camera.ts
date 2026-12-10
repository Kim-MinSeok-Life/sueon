/**
 * 카메라 수어 인식 — 화면 맞추기(거리 안내), 손목 주변 잘라 키우기, '자리 잡는 중' 판단.
 * 좌표는 영상 픽셀(toPx 결과). 몸 기준 단위는 features.ts와 같이 '어깨너비'를 쓴다.
 *
 * 기준값은 국립국어원 한국수어사전 영상 20개로 한 오프라인 실험(nikl_data/camera_test, 로컬 전용)에서 정한 **임시값**이다.
 * 실제 휴대폰 카메라에서 다시 확인해야 한다.
 */
import type { Vec3 } from "./features";

/** MediaPipe 정규화 좌표(0~1)와 보이는 정도 */
export interface NormLm { x: number; y: number; visibility?: number }

/** 상반신만 보면 된다: 코(0)와 두 어깨(11·12)가 화면 안에 있고 보이는 정도가 기준 이상. 엉덩이는 보지 않는다 */
export function upperBodyVisible(lms: NormLm[] | undefined, minVisibility = 0.5): boolean {
  if (!lms || lms.length < 13) return false;
  return [0, 11, 12].every((i) => {
    const p = lms[i];
    return p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 && (p.visibility ?? 1) >= minVisibility;
  });
}

export interface Shoulders { cx: number; cy: number; sw: number }
export function shoulders(P: Vec3[]): Shoulders {
  return { cx: (P[11][0] + P[12][0]) / 2, cy: (P[11][1] + P[12][1]) / 2, sw: Math.hypot(P[11][0] - P[12][0], P[11][1] - P[12][1]) };
}

/**
 * 거리 안내: 어깨너비가 화면 너비의 몇 분의 몇인가.
 * - 너무 크면(가까움) 손을 올렸을 때 손이 화면 밖으로 나간다 → '조금 뒤로'
 * - 너무 작으면(멂) 손이 작아져 전체 화면에서 손을 놓친다 → '조금 앞으로'
 * 임시 기준: 0.08 미만 멂, 0.35 초과 가까움. 근거(사전 영상 20개 실험):
 *  - 가까움: 어깨너비가 화면의 0.33이면 올린 손목의 71%, 0.45면 60%만 화면 안에 남았다 → 그 사이 0.35
 *  - 멂: 전체 화면만 볼 때 손 찾는 비율이 0.09에서 67%, 0.065에서 13%로 떨어졌다(잘라 키우면 85%) → 0.08
 */
export const FRAMING = { tooFar: 0.08, tooClose: 0.35 } as const;
export type Framing = "back" | "forward" | "ok";
export function framingAdvice(swFrac: number, th: { tooFar: number; tooClose: number } = FRAMING): Framing {
  if (swFrac > th.tooClose) return "back";
  if (swFrac < th.tooFar) return "forward";
  return "ok";
}

/** 손목 주변 잘라낼 정사각형(영상 픽셀). 중심은 손목에서 손가락 쪽(검지·새끼 뿌리 가운데)으로 0.7만큼 옮긴 곳 */
export interface CropRect { x: number; y: number; size: number }
export const HAND_CROP_FACTOR = 1.5; // 자를 크기 = 어깨너비 × 1.5
export function handCropRect(P: Vec3[], side: "R" | "L", factor = HAND_CROP_FACTOR): CropRect {
  const [wi, pi, ii] = side === "R" ? [16, 18, 20] : [15, 17, 19];
  const wr = P[wi], km = [(P[pi][0] + P[ii][0]) / 2, (P[pi][1] + P[ii][1]) / 2];
  const cx = wr[0] + 0.7 * (km[0] - wr[0]), cy = wr[1] + 0.7 * (km[1] - wr[1]);
  const size = factor * shoulders(P).sw;
  return { x: cx - size / 2, y: cy - size / 2, size };
}

/**
 * 잘라 키운 칸들에서 찾은 손 좌표(칸 이미지 기준 정규화 0~1)를 영상 픽셀로 되돌린다.
 * 칸들은 가로로 나란히 붙인 한 장(너비 = 칸 수 × 칸 크기). 깊이(z)도 x와 같은 축척으로 바꾼다.
 */
export function mapTileLandmarks(lm: { x: number; y: number; z: number }[], rects: CropRect[]): { tile: number; pts: Vec3[] } {
  const n = rects.length;
  const tile = Math.min(n - 1, Math.max(0, Math.floor(lm[0].x * n)));
  const r = rects[tile];
  return { tile, pts: lm.map((p): Vec3 => [r.x + (p.x * n - tile) * r.size, r.y + p.y * r.size, p.z * n * r.size]) };
}

/**
 * '자리 잡는 중' 판단: 몸 전체(어깨 가운데·어깨너비)가 1초 동안 거의 그대로면 준비됨.
 * 준비된 뒤 어깨 가운데가 크게 움직이면(걸어서 자리를 옮김) 다시 '자리 잡는 중'.
 * 손만 움직이고 몸이 그대로면 수어로 본다.
 * 임시 기준(어깨너비 단위, 1초 창의 최대-최소): 준비 0.15 / 이동 0.35, 어깨너비 변화 준비 0.12 / 이동 0.25
 * 근거(사전 영상 20개, 1초 창 861개): 제자리 수어 중 어깨 가운데 이동 95% 0.146·최대 0.194,
 * 어깨너비 변화 95% 0.107·최대 0.179 → 준비 기준은 95% 근처, 이동 기준은 최대값보다 넉넉히 위.
 */
export const STILL = { windowMs: 1000, settleMove: 0.15, settleScale: 0.12, leaveMove: 0.35, leaveScale: 0.25 } as const;
export type StillState = "settling" | "ready";
export class StillnessGate {
  private buf: { t: number; cx: number; cy: number; sw: number }[] = [];
  private state: StillState = "settling";
  private th: typeof STILL;
  constructor(th: typeof STILL = STILL) { this.th = th; }
  get ready() { return this.state === "ready"; }
  reset() { this.buf = []; this.state = "settling"; }
  /** 몸이 안 보이면 s=null → 처음부터 다시 */
  push(t: number, s: Shoulders | null): StillState {
    if (!s || !(s.sw > 0)) { this.reset(); return this.state; }
    this.buf.push({ t, ...s });
    while (this.buf.length && t - this.buf[0].t > this.th.windowMs) this.buf.shift();
    const { move, scale } = this.spread();
    if (this.state === "ready") {
      if (move > this.th.leaveMove || scale > this.th.leaveScale) { this.state = "settling"; this.buf = [this.buf[this.buf.length - 1]]; }
    } else if (t - this.buf[0].t >= this.th.windowMs * 0.9 && move <= this.th.settleMove && scale <= this.th.settleScale) {
      this.state = "ready";
    }
    return this.state;
  }
  /** 창 안의 어깨 가운데 이동 범위·어깨너비 변화(평균 어깨너비 단위) */
  spread() {
    if (!this.buf.length) return { move: 0, scale: 0 };
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, s0 = Infinity, s1 = -Infinity, sum = 0;
    for (const b of this.buf) {
      x0 = Math.min(x0, b.cx); x1 = Math.max(x1, b.cx); y0 = Math.min(y0, b.cy); y1 = Math.max(y1, b.cy);
      s0 = Math.min(s0, b.sw); s1 = Math.max(s1, b.sw); sum += b.sw;
    }
    const m = sum / this.buf.length;
    return { move: Math.hypot(x1 - x0, y1 - y0) / m, scale: (s1 - s0) / m };
  }
}
