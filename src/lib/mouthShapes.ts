/**
 * 규칙형 입 모양(직접 만든 규칙, AI 아님).
 *
 * 단어 동작의 핵심 구간(gloss_segments의 시작~끝) 동안 그 단어의 한국어 글자를 음절마다 나눠
 * 모음에 맞는 VRM 기본 입 모양(aa·ih·ou·ee·oh)을 작게 열었다 닫는다.
 * - 근거: 국립국어원 「한국수어 문법」(2021) 6쪽 용어 풀이 "마우딩: … 수어 단어를 산출하면서 수어 단어에 대응하는
 *   음성언어 전체 음절 혹은 일부를 소리 없이" 입으로 나타냄, 74쪽 "마우딩은 두 가지 방식으로 나타난다".
 *   이 규칙은 단어 전체 음절을 모음 모양으로만 근사한다. 단어마다 실제 수어자가 어떤 마우딩을 하는지는 검증하지 않았다.
 * - 기괴해 보이지 않도록 가장 크게 열어도 MAX_OPEN까지만 연다. 값 0.35는 화면을 보고 고른 근사값이다.
 */

export type Viseme = "aa" | "ih" | "ou" | "ee" | "oh";
export const VISEMES: Viseme[] = ["aa", "ih", "ou", "ee", "oh"];
export const MAX_OPEN = 0.35;

// 한글 음절의 중성(모음) 번호 0~20 → [입 모양, 비율]
// ㅏ ㅐ ㅑ ㅒ ㅓ ㅔ ㅕ ㅖ ㅗ ㅘ ㅙ ㅚ ㅛ ㅜ ㅝ ㅞ ㅟ ㅠ ㅡ ㅢ ㅣ
const VOWEL: [Viseme, number][] = [
  ["aa", 1], ["ee", 0.9], ["aa", 1], ["ee", 0.9], ["aa", 0.7], ["ee", 0.9], ["aa", 0.7], ["ee", 0.9],
  ["oh", 1], ["aa", 0.9], ["ee", 0.9], ["ee", 0.8], ["oh", 1], ["ou", 1], ["oh", 0.8], ["ee", 0.8],
  ["ou", 0.8], ["ou", 1], ["ih", 0.6], ["ih", 0.7], ["ih", 1],
];

/** 한글 음절만 골라 [입 모양, 비율] 목록으로. 괄호 안 설명(예: "눈(신체)"의 "신체")은 뺀다 */
export function syllableVisemes(word: string): [Viseme, number][] {
  const plain = word.replace(/\([^)]*\)/g, "");
  const out: [Viseme, number][] = [];
  for (const ch of plain) {
    const code = ch.charCodeAt(0) - 0xac00;
    if (code < 0 || code > 11171) continue;
    out.push(VOWEL[Math.floor((code % 588) / 28)]);
  }
  return out;
}

/**
 * 시각 t(초)의 입 모양 목표값. 구간 [start, end] 밖이면 모두 0(입 닫음).
 * 음절마다 같은 길이로 나누고, 음절 안에서는 sin 곡선으로 열었다 닫는다(음절 사이에 입이 살짝 닫힘).
 */
export function mouthAt(word: string, start: number, end: number, t: number): Record<Viseme, number> {
  const w: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  const syl = syllableVisemes(word);
  if (!syl.length || !(end > start) || t < start || t > end) return w;
  const per = (end - start) / syl.length;
  const i = Math.min(syl.length - 1, Math.floor((t - start) / per));
  const frac = (t - start - i * per) / per;
  const [v, ratio] = syl[i];
  w[v] = MAX_OPEN * ratio * Math.pow(Math.sin(Math.PI * frac), 0.7);
  return w;
}
