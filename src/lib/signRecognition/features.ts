/**
 * 카메라 수어 인식 — 프레임 특징 계산.
 * 견본도 이 함수로 만든다: 카메라 인식 시험(?camtest=)이 잘라 낸 구간을 scripts/build_sign_templates.ts가 모은다
 * (견본과 카메라 입력의 영점·처리가 같아야 비교가 맞다).
 *
 * 영점(몸 기준 좌표): 원점 = 양 어깨 가운데, X = 수어자 오른어깨→왼어깨, Y = 어깨 가운데→코 방향(X에 직교화),
 * Z = X×Y, 길이 단위 = 어깨너비. 휴대폰 셀카 화면은 엉덩이가 잘 안 보여서 코를 위쪽 기준으로 쓴다.
 * 특징(손마다 22개, 오른손→왼손): 손 있음(1/0), 손목 xyz, 손가락 마디 굽힘 15개(도/180), 손바닥 법선 xyz.
 */
export type Vec3 = [number, number, number];
export const FEATURE_SIZE = 44;
const FINGERS = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** MediaPipe 정규화 좌표(x,y∈0~1, z는 x와 같은 축척) → 픽셀 비율이 맞는 3D 점 */
export function toPx(lms: { x: number; y: number; z: number }[], w: number, h: number): Vec3[] {
  return lms.map((p) => [p.x * w, p.y * h, p.z * w]);
}

function bodyFrame(P: Vec3[]) {
  const ls = P[11], rs = P[12], nose = P[0];
  const O: Vec3 = scale([ls[0] + rs[0], ls[1] + rs[1], ls[2] + rs[2]], 0.5);
  const s = norm(sub(ls, rs));
  const X = scale(sub(ls, rs), 1 / s);
  const up = sub(nose, O);
  let Y = sub(up, scale(X, dot(up, X)));
  Y = scale(Y, 1 / norm(Y));
  const Z = cross(X, Y);
  return { O, s, X, Y, Z };
}

function fingerAngles(h: Vec3[]): number[] {
  const out: number[] = [];
  for (const f of FINGERS) {
    const c = [h[0], ...f.map((i) => h[i])];
    for (let j = 1; j < 4; j++) {
      const a = sub(c[j], c[j - 1]), b = sub(c[j + 1], c[j]);
      const cos = dot(a, b) / (norm(a) * norm(b) + 1e-9);
      out.push((Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI);
    }
  }
  return out;
}

/**
 * 손을 수어자 기준 오른손/왼손으로 나눈다: 손목이 pose의 오른손목(16)·왼손목(15) 중 가까운 쪽.
 * MediaPipe 손의 Left/Right 표시는 거울 영상 기준이라 앞·뒤 카메라에 따라 뒤바뀌므로 쓰지 않는다.
 */
export function assignHands(P: Vec3[], hands: Vec3[][]): { R: Vec3[] | null; L: Vec3[] | null } {
  const out: { R: Vec3[] | null; L: Vec3[] | null } = { R: null, L: null };
  // 화면 평면(x,y)에서만 잰다: 손 좌표의 깊이는 손목 기준 상대값이라 몸 좌표의 깊이와 섞으면 엉뚱한 손으로 배정된다
  const d2 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  for (const h of hands) {
    const side = d2(h[0], P[16]) < d2(h[0], P[15]) ? "R" : "L";
    if (!out[side]) out[side] = h;
  }
  return out;
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * 손을 올렸는지(수어 중인지): 화면 평면에서 손목이 어깨선보다 어깨너비의 `below`배 아래보다 위에 있으면 올린 것.
 * 몸 기준 좌표의 '위'(어깨→코)는 깊이가 섞여 있어 높이 판단에는 화면 좌표를 쓴다. 화면 y는 아래가 +.
 */
export function handsRaised(P: Vec3[] | null, hands: { R: Vec3[] | null; L: Vec3[] | null }, below = 1.2): boolean {
  if (!P) return false;
  const shoulderY = (P[11][1] + P[12][1]) / 2;
  const sw = Math.hypot(P[11][0] - P[12][0], P[11][1] - P[12][1]);
  return [hands.R, hands.L].some((h) => !!h && h[0][1] < shoulderY + below * sw);
}

export function frameFeature(P: Vec3[] | null, hands: { R: Vec3[] | null; L: Vec3[] | null }): number[] | null {
  if (!P || (!hands.R && !hands.L)) return null;
  const { O, s, X, Y, Z } = bodyFrame(P);
  const to = (p: Vec3): Vec3 => { const d = sub(p, O); return [dot(d, X) / s, dot(d, Y) / s, dot(d, Z) / s]; };
  const feat: number[] = [];
  for (const side of ["R", "L"] as const) {
    const raw = hands[side];
    if (!raw) { feat.push(...new Array(22).fill(0)); continue; }
    // 영점 맞춤: 손 좌표의 깊이(z)는 '손목 기준 상대값'이라 몸 좌표의 깊이와 기준이 다르다.
    // 손 전체를 몸 좌표의 같은 손목(오른손 16, 왼손 15) 깊이로 옮겨 붙인다.
    const dz = P[side === "R" ? 16 : 15][2] - raw[0][2];
    const h = raw.map((p): Vec3 => [p[0], p[1], p[2] + dz]);
    const hb = h.map(to);
    let n = cross(sub(hb[5], hb[0]), sub(hb[17], hb[0]));
    n = scale(n, 1 / (norm(n) + 1e-9));
    if (side === "L") n = scale(n, -1);
    feat.push(1, ...hb[0], ...fingerAngles(hb).map((a) => a / 180), ...n);
  }
  return feat.map(r4);
}

/**
 * 검지 끝의 위치(손목 기준, 몸 기준 좌표·어깨너비 단위). 손마다 xyz 3개, 오른손→왼손, 손이 없으면 0.
 * frameFeature의 44개에는 손가락 끝이 어디를 가리키는지가 없어(굽힘 각도와 손바닥 방향뿐),
 * 손목은 그대로 두고 손가락으로 원을 그리는 동작('기차역' 앞부분)이 구별되지 않았다. 그 보충값이다.
 */
export function fingertipExtra(P: Vec3[] | null, hands: { R: Vec3[] | null; L: Vec3[] | null }): number[] {
  if (!P) return [0, 0, 0, 0, 0, 0];
  const { s, X, Y, Z } = bodyFrame(P);
  const out: number[] = [];
  for (const side of ["R", "L"] as const) {
    const h = hands[side];
    if (!h) { out.push(0, 0, 0); continue; }
    const d = sub(h[8], h[0]); // 같은 손 안의 차이라 손목 깊이 맞춤(dz)은 상쇄된다
    out.push(dot(d, X) / s, dot(d, Y) / s, dot(d, Z) / s);
  }
  return out.map(r4);
}
