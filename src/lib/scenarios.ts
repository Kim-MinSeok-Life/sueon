/**
 * 시연 시나리오 문장표. 말한(또는 입력한) 문장이 시나리오의 줄과 같으면 그 줄에 정해 둔 동작을 재생한다.
 * - composed 줄: 수어온사전의 단어 동작(자체 대조 통과)을 정해 둔 순서대로 잇는다.
 * - sentence 줄: AI-Hub 촬영자가 그 문장을 한 번에 수어한 촬영을 통째로 재생한다(어순·이음새·속도가 원본 그대로).
 * 같은지 판단: ① 한국어 표현(띄어쓰기·문장부호 무시)이 목록과 같거나 ② 문장 분석 결과의 수어 단어 순서가 원본과 같을 때.
 * 이 문장들은 미리 정해 두었으므로 LLM을 부르지 않는다(대기 0초).
 */
export interface ScenarioLine {
  speaker: "hearing" | "deaf";
  korean: string;
  variants?: string[];
  type: "sentence" | "composed";
  sentence?: string;
  motion?: string;
  glosses?: string[];
  question?: "yesno" | "wh";
  recognize?: string[];
  expect?: [string, number][];
  verification: Record<string, string>;
  needs_decision?: boolean;
  /** type "composed": 단어 동작을 순서대로 이어 재생(수어 단어 이름·동작 경로·국립국어원 한국수어사전 번호·수어온사전 단어 번호) */
  parts?: { gloss: string; motion: string; dict: number; word?: string }[];
}
export interface Scenario { id: string; title: string; status: string; setup?: string[]; lines: ScenarioLine[] }
export interface ScenarioSet { format: string; sign_language: string; scenarios: Scenario[] }

export const normalizeKorean = (s: string) => s.replace(/[\s.,!?~·"'“”‘’]/g, "");

export function matchScenarioLine(input: string, lemmas: string[], set: ScenarioSet | null):
  { scenario: Scenario; line: ScenarioLine; by: "text" | "glosses" } | null {
  if (!set) return null;
  const n = normalizeKorean(input);
  // 물음표로 끝난 입력은 질문형 원본 문장에만 잇는다(같은 단어의 평서형 촬영을 질문에 쓰면 질문 표정이 빠진다)
  const asked = /[?？]\s*$/.test(input.trim());
  const fits = (line: ScenarioLine) => !asked || !!line.question;
  for (const scenario of set.scenarios) {
    for (const line of scenario.lines) {
      // 청인 줄·농인 줄 모두: 정방향(글·음성 → 수어)으로도 시나리오의 모든 줄이 같은 수어로 나와야 한다
      if (!(line.motion || line.parts?.length) || !fits(line)) continue;
      if ([line.korean, ...(line.variants ?? [])].some((v) => normalizeKorean(v) === n)) return { scenario, line, by: "text" };
    }
  }
  for (const scenario of set.scenarios) {
    for (const line of scenario.lines) {
      if (!(line.motion || line.parts?.length) || !line.glosses || !fits(line)) continue;
      if (lemmas.length === line.glosses.length && lemmas.every((l, i) => l === line.glosses![i])) return { scenario, line, by: "glosses" };
    }
  }
  return null;
}
