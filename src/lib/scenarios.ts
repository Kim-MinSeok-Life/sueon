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

export const normalizeKorean = (s: string) => s.replace(/[\s.,!?~·"'“”‘’]/g, "");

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
  return null;
}
