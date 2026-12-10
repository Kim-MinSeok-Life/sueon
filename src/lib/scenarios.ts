/**
 * 시연 시나리오 문장표. 말한(또는 입력한) 문장이 시나리오의 줄과 같으면 그 줄에 정해 둔 동작을 재생한다.
 * - composed 줄: 수어온사전의 단어 동작을 정해 둔 순서대로 잇는다.
 * - type이 없는 줄: 대사와 수어 순서만 있고 동작은 없다(정방향 재생 대상 아님, 카메라 역방향 문장표에는 들어감).
 * 같은지 판단: ① 한국어 표현(띄어쓰기·문장부호 무시)이 목록과 같거나 ② 문장 분석 결과의 수어 단어 순서가 원본과 같을 때.
 * 이 문장들은 미리 정해 두었으므로 LLM을 부르지 않는다(대기 0초).
 */
import { sentenceMood } from "./ksl/planner.ts";

export interface ScenarioLine {
  speaker: "hearing" | "deaf";
  korean: string;
  variants?: string[];
  type?: "composed";
  glosses?: string[];
  question?: "yesno" | "wh";
  /** 역방향(카메라): glosses 말고도 이 줄로 알아들을 수어 순서들. 예) 맥락으로 알 수 있어 아바타는 빼는 말('지하철')을 넣어 한 경우 */
  recognize?: string[][];
  expect?: [string, number][];
  verification: Record<string, string>;
  needs_decision?: boolean;
  /** type "composed": 단어 동작을 순서대로 이어 재생(수어 단어 이름·동작 경로·국립국어원 한국수어사전 번호·수어온사전 단어 번호) */
  parts?: { gloss: string; motion: string; dict: number; word?: string }[];
}
export interface Scenario { id: string; title: string; status: string; setup?: string[]; lines: ScenarioLine[] }
export interface ScenarioSet { format: string; sign_language: string; scenarios: Scenario[] }

/** 흔한 맞춤법 틀림을 표준 표기로: '-ㄹ께요'(드릴께요·할께요) → '-ㄹ게요'. 받침 ㄹ 뒤의 '께' + 요/말끝만 바꾼다('께서' 같은 조사는 그대로) */
export const fixSpelling = (s: string) => s.replace(/([가-힣])께(?=요|$|[\s.,!?~])/g, (m, p: string) => ((p.charCodeAt(0) - 0xac00) % 28 === 8 ? `${p}게` : m));
export const normalizeKorean = (s: string) => fixSpelling(s).replace(/[\s.,!?~·"'“”‘’]/g, "");

/**
 * 역방향(카메라 → 글): 알아본 수어 순서 → 그 줄의 한국어 문장.
 * 줄의 수어 순서(glosses, 없으면 parts)와 recognize에 적은 다른 순서를 모두 넣는다. 같은 순서가 여러 줄에 있으면 먼저 나온 줄.
 */
export function lineTextByGlosses(set: { scenarios: { lines: Pick<ScenarioLine, "korean" | "glosses" | "parts" | "recognize">[] }[] }): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of set.scenarios) for (const l of s.lines) {
    for (const gs of [l.glosses ?? l.parts?.map((x) => x.gloss), ...(l.recognize ?? [])]) {
      if (gs?.length && !map.has(gs.join(" "))) map.set(gs.join(" "), l.korean);
    }
  }
  return map;
}

/** 시나리오 줄에 쓰인 수어 단어 이름(glosses·parts·recognize)을 모두 모은다. 카메라가 이어 한 수어를 나눌 때 후보로 쓴다 */
export function scenarioGlosses(set: { scenarios: { lines: Pick<ScenarioLine, "glosses" | "parts" | "recognize">[] }[] }): Set<string> {
  const out = new Set<string>();
  for (const s of set.scenarios) for (const l of s.lines) {
    for (const gs of [l.glosses ?? [], l.parts?.map((p) => p.gloss) ?? [], ...(l.recognize ?? [])]) for (const g of gs) out.add(g);
  }
  return out;
}

/**
 * mood: 입력 끝 문장부호로 가른 문장 종류(sentenceMood). "statement"(마침표)면 질문 줄에 이어져도 질문 표정을 넣지 않는다.
 * null(문장부호 없음, 음성 입력 등)이면 아직 가를 수 없어 그 줄에 정해 둔 종류를 따른다.
 */
export function matchScenarioLine(input: string, lemmas: string[], set: ScenarioSet | null):
  { scenario: Scenario; line: ScenarioLine; by: "text" | "glosses"; mood: "question" | "statement" | null } | null {
  if (!set) return null;
  const n = normalizeKorean(input);
  const mood = sentenceMood(input);
  // 물음표로 끝난 입력은 질문 줄에만 잇는다.
  // 마침표로 끝난 입력은 질문 줄에도 같은 단어로 잇되 질문 표정을 넣지 않는다(화면이 mood를 본다)
  const fits = (line: ScenarioLine) => (mood === "question" ? !!line.question : true);
  for (const scenario of set.scenarios) {
    for (const line of scenario.lines) {
      // 청인 줄·농인 줄 모두: 정방향(글·음성 → 수어)으로도 시나리오의 모든 줄이 같은 수어로 나와야 한다
      if (!line.parts?.length || !fits(line)) continue;
      if ([line.korean, ...(line.variants ?? [])].some((v) => normalizeKorean(v) === n)) return { scenario, line, by: "text", mood };
    }
  }
  for (const scenario of set.scenarios) {
    for (const line of scenario.lines) {
      if (!line.parts?.length || !line.glosses || !fits(line)) continue;
      if (lemmas.length === line.glosses.length && lemmas.every((l, i) => l === line.glosses![i])) return { scenario, line, by: "glosses", mood };
    }
  }
  // ③ 조사만 다른 입력(예: '방향이' ↔ '방향'): 어절 끝 조사를 떼고 견준다. 맞는 대사가 하나일 때만 쓴다(둘 이상이면 고르지 않음)
  const loose = stripParticles(input);
  const hits: { scenario: Scenario; line: ScenarioLine }[] = [];
  for (const scenario of set.scenarios) {
    for (const line of scenario.lines) {
      if (!line.parts?.length || !fits(line)) continue;
      if ([line.korean, ...(line.variants ?? [])].some((v) => stripParticles(v) === loose)) hits.push({ scenario, line });
    }
  }
  if (hits.length && hits.every((h) => h.line.korean === hits[0].line.korean)) return { ...hits[0], by: "text", mood };
  return null;
}

// 어절 끝 조사. 긴 것부터 떼야 '으로'가 '로'보다 먼저 떨어진다
const PARTICLES = ["에서", "까지", "으로", "로", "이", "가", "은", "는", "을", "를", "에"];
/** 띄어 쓴 어절마다 끝 조사 하나를 떼고 이어 붙인다(문장부호·띄어쓰기 무시). 대사와 입력에 똑같이 쓰므로 '가는'의 '는'처럼 조사가 아닌 글자를 떼도 양쪽이 같이 바뀐다 */
export function stripParticles(s: string): string {
  return fixSpelling(s).replace(/[.,!?~·"'“”‘’]/g, " ").split(/\s+/).filter(Boolean).map((w) => {
    const p = PARTICLES.find((x) => w.length > x.length && w.endsWith(x));
    return p ? w.slice(0, -p.length) : w;
  }).join("");
}
