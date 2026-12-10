/**
 * 카메라 수어 인식 — 얼굴로 의문문 가리기.
 *
 * 근거: 「한국수어 문법」(국립국어원, 2021) 70쪽 "평서문의 경우 얼굴표지는 중립 상태인 반면, 의문문의 경우에는
 * 눈썹이 올라가고 눈이 커지며 턱은 당겨진다", 173~176쪽(판정의문·설명의문 모두 눈썹 올리기).
 * 문턱(기준 자세 대비 눈썹 8% 올림)은 다시 측정해야 한다.
 *
 * 눈썹 높이 = (눈 가운데 y − 눈썹 가운데 y) ÷ 두 눈 사이 거리. 사람마다 다르므로 절대값이 아니라 자기 기준 자세 대비 비율로 본다.
 */

/** MediaPipe FaceLandmarker(478점) 번호: 눈썹 가운데 부분(위·아래 선), 눈 양 끝 */
export const BROW_RIGHT = [105, 66, 52, 65];
export const BROW_LEFT = [334, 296, 282, 295];
export const EYE_RIGHT = [33, 133];
export const EYE_LEFT = [263, 362];
/** 기준 자세 대비 이만큼(비율) 오르면 의문으로 본다 */
export const QUESTION_RISE = 0.08;

type P = { x: number; y: number };
const mean = (ps: P[]) => ({ x: ps.reduce((a, p) => a + p.x, 0) / ps.length, y: ps.reduce((a, p) => a + p.y, 0) / ps.length });
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** 얼굴 점(화면 좌표, 가로·세로 같은 단위)으로 눈썹 높이. 점이 모자라면 null */
export function browHeight(face: P[] | null | undefined): number | null {
  if (!face || face.length < 468) return null;
  const pick = (ids: number[]) => ids.map((i) => face[i]);
  const eR = mean(pick(EYE_RIGHT)), eL = mean(pick(EYE_LEFT));
  const bR = mean(pick(BROW_RIGHT)), bL = mean(pick(BROW_LEFT));
  const eye = Math.hypot(eR.x - eL.x, eR.y - eL.y);
  if (!(eye > 0)) return null;
  return ((eR.y - bR.y) + (eL.y - bL.y)) / 2 / eye;
}

/**
 * rest: 손을 내리고 있던 동안(수어 직전)의 눈썹 높이들, sign: 수어 구간의 눈썹 높이들.
 * 수어 구간 뒤쪽 절반의 가운데값이 기준 자세 가운데값보다 QUESTION_RISE 넘게 높으면 "question".
 * 기준이나 구간 값이 모자라면 판단하지 않는다(null).
 */
export function questionByBrow(rest: number[], sign: number[], rise = QUESTION_RISE): "question" | "statement" | null {
  if (rest.length < 5 || sign.length < 4) return null;
  const base = median(rest);
  if (!(base > 0)) return null;
  const late = median(sign.slice(Math.floor(sign.length / 2)));
  return (late - base) / base > rise ? "question" : "statement";
}

/** 눈꺼풀 점(위·아래): 오른눈 159·145, 왼눈 386·374 */
export const LID_RIGHT = [159, 145];
export const LID_LEFT = [386, 374];

/** 눈 뜬 정도 = 위아래 눈꺼풀 사이 거리 ÷ 두 눈 사이 거리. 지금은 기록만 하고 판단에는 쓰지 않는다 */
export function eyeOpen(face: P[] | null | undefined): number | null {
  if (!face || face.length < 468) return null;
  const pick = (ids: number[]) => ids.map((i) => face[i]);
  const eR = mean(pick(EYE_RIGHT)), eL = mean(pick(EYE_LEFT));
  const eye = Math.hypot(eR.x - eL.x, eR.y - eL.y);
  if (!(eye > 0)) return null;
  return ((face[LID_RIGHT[1]].y - face[LID_RIGHT[0]].y) + (face[LID_LEFT[1]].y - face[LID_LEFT[0]].y)) / 2 / eye;
}
