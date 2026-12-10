/**
 * LLM 공급자 연결 지점(서버 전용). 키는 .env.local의 환경변수로만 받고, 브라우저로 보내지 않는다.
 *
 * 이 앱은 Google Gemini API의 무료 등급만 쓴다(유료 API는 연결 코드 자체를 두지 않는다).
 *  - GEMINI_API_KEY가 있으면 Gemini. Gemini가 제공하는 Chat Completions 호환 주소로 fetch 호출
 *  - SUEON_LLM_PROVIDER="mock": 개발 전용 가짜 응답(키·비용 없음). 화면 흐름 확인용이며 번역 결과가 아니다
 *  - 키가 없으면 null(규칙 분석만)
 */
const GEMINI_OPENAI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

export interface LlmProvider {
  id: "gemini" | "mock";
  model: string;
  /** 시스템 프롬프트 + 사용자 문장 → 모델이 돌려준 원문 텍스트(JSON 기대) */
  complete(system: string, user: string, signal: AbortSignal): Promise<string>;
}

export function getLlmProvider(env: NodeJS.ProcessEnv = process.env): LlmProvider | null {
  const choice = (env.SUEON_LLM_PROVIDER ?? "").trim().toLowerCase();
  if (choice === "mock") return env.NODE_ENV === "production" ? null : mockProvider;
  if (!env.GEMINI_API_KEY) return null;
  // 짧은 변환 작업이라 생각 단계를 줄인다(기본값이면 20초를 넘겨 시간 초과가 났음)
  return geminiProvider(env.GEMINI_API_KEY, env.SUEON_LLM_MODEL || "gemini-3.5-flash-lite",
    { reasoning_effort: env.SUEON_LLM_REASONING || "low" });
}

/** Gemini의 Chat Completions 호환 주소로 호출 */
function geminiProvider(apiKey: string, model: string, extra: Record<string, unknown> = {}): LlmProvider {
  const id = "gemini";
  const url = GEMINI_OPENAI_URL;
  const call = (body: object, signal: AbortSignal) => fetch(url, {
    method: "POST", signal, cache: "no-store",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    id, model,
    async complete(system, user, signal) {
      const base = { model, temperature: 0, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
      let res = await call({ ...base, ...extra, response_format: { type: "json_object" } }, signal);
      // JSON 모드나 추가 옵션을 지원하지 않는 호환 주소면 400 → 기본 요청으로 한 번 더(응답 정리는 parseCandidate가 함)
      if (res.status === 400) res = await call(base, signal);
      if (!res.ok) {
        // 원인 파악용으로 상태와 응답 앞부분만 서버 로그에 남긴다(키는 남기지 않음)
        const detail = (await res.text()).slice(0, 300);
        console.error(`[llm:${id}] 요청 실패 ${res.status}: ${detail}`);
        throw new Error(`${id} 요청 실패(${res.status}): ${detail}`);
      }
      const data = await res.json() as { choices?: { message?: { content?: string } }[] };
      return data.choices?.[0]?.message?.content ?? "";
    },
  };
}

/** 개발용 가짜 공급자: 정해 둔 문장에만 후보를 돌려준다(그 외는 빈 후보 → 규칙 분석으로 돌아감) */
const MOCK_ANSWERS: Record<string, object> = {
  "택시 기본요금 얼마예요?": { glosses: [{ word: "택시" }, { word: "기본" }, { word: "돈" }, { word: "얼마" }], question: "wh", note: "요금→돈(동작 목록 단어)" },
  "배를 탔어요": { glosses: [{ word: "배", sense: "교통" }, { word: "타다" }], question: null, note: "타다와 함께 쓰여 선박" },
  "다음 역에서 내려요": { glosses: [{ word: "다음" }, { word: "곳" }, { word: "내리다", sense: "교통" }], question: null, note: "역→곳" },
};
const mockProvider: LlmProvider = {
  id: "mock", model: "mock",
  async complete(_system, user) {
    return JSON.stringify(MOCK_ANSWERS[user.trim()] ?? { glosses: [], question: null, note: "mock: 준비된 문장 아님" });
  },
};
