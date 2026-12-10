import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { buildSystemPrompt, parseCandidate } from "@/lib/ksl/llm";
import { SYNONYMS } from "@/lib/ksl/planner";
import { getLlmProvider } from "@/lib/ksl/llmProviders";

export const runtime = "nodejs";

// LLM 판단 계층(선택 기능). 서버는 LLM 후보를 형식만 정리해 돌려주고, 사전·동작 검증은 브라우저(llm.ts verifyCandidate)가 한다.
// 키가 없으면 enabled:false → 화면은 규칙 분석만 쓴다.
const paidBlocked = () => process.env.NODE_ENV === "production" && process.env.SUEON_ENABLE_PAID_API_PUBLIC !== "true";

// 동작 있는 단어 목록: 수어온사전 글 입력 목록(public/motions/sueon_dict/gloss_index.json)의 단어 이름. 없으면 빈 목록(사전 기본형만 요청)
let glossCache: string[] | null = null;
async function allowedGlosses(): Promise<string[]> {
  if (glossCache) return glossCache;
  try {
    const raw = await readFile(path.join(/*turbopackIgnore: true*/ process.cwd(), "public", "motions", "sueon_dict", "gloss_index.json"), "utf-8");
    glossCache = Object.keys((JSON.parse(raw) as { items?: Record<string, unknown> }).items ?? {});
  } catch {
    glossCache = [];
  }
  return glossCache;
}

// 속도: 동작 단어 목록이 길면 매번 다 보내지 않는다.
// 입력 문장과 글자가 겹치는 단어 + 비슷한 말 사전으로 이어지는 단어 + 자주 쓰는 기본 단어만 보낸다.
const CORE = ["나", "너", "여기", "저기", "가다", "오다", "있다", "없다", "맞다", "아니다", "왜", "무엇", "어디", "언제", "몇", "방법",
  "시간", "좋다", "필요", "도와주다", "도움받다", "알다", "모르다", "괜찮다", "감사합니다", "안녕하세요", "타다", "내리다", "곳"];
function relevantGlosses(all: string[], text: string): string[] {
  const chars = new Set(text.replace(/[^가-힣]/g, ""));
  const syn = Object.entries(SYNONYMS as Record<string, string>).filter(([k]) => text.includes(k)).map(([, v]) => v);
  const keep = new Set([...CORE, ...syn]);
  const picked = all.filter((g) => keep.has(g) || [...g.replace(/[^가-힣]/g, "")].some((c) => chars.has(c)));
  return picked.slice(0, 400);
}

/** 화면이 처음에 한 번 묻는다: LLM을 쓸 수 있는가(키 값은 절대 보내지 않음) */
export async function GET() {
  const provider = paidBlocked() ? null : getLlmProvider();
  return NextResponse.json({ enabled: !!provider, provider: provider?.id ?? null, model: provider?.model ?? null });
}

export async function POST(request: NextRequest) {
  if (paidBlocked()) {
    return NextResponse.json({ error: "공개 배포 환경에서는 AI 문장 분석을 끄고 규칙 분석만 씁니다.", fallback: "rules" }, { status: 503 });
  }
  const provider = getLlmProvider();
  if (!provider) return NextResponse.json({ error: "LLM API 키가 없어 규칙 분석만 사용합니다.", fallback: "rules" }, { status: 503 });
  let text: string;
  try {
    const body = (await request.json()) as { text?: unknown };
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 200) throw new Error();
    text = body.text.trim();
  } catch {
    return NextResponse.json({ error: "1~200자의 한국어 입력이 필요합니다." }, { status: 400 });
  }
  try {
    // 시간 제한 4.5초, 실패하면 남은 시간 안에서 한 번만 다시(화면 쪽 제한 6초)
    const prompt = buildSystemPrompt(relevantGlosses(await allowedGlosses(), text));
    let raw: string;
    try {
      raw = await provider.complete(prompt, text, AbortSignal.timeout(4500));
    } catch {
      raw = await provider.complete(prompt, text, AbortSignal.timeout(1400));
    }
    const candidate = parseCandidate(raw);
    if (!candidate) return NextResponse.json({ error: "LLM 응답 형식 오류", fallback: "rules" }, { status: 502 });
    return NextResponse.json({ candidate, provider: provider.id, model: provider.model,
      disclaimer: "LLM 후보를 규칙·사전으로 검사한 결과이며 한국수어 번역의 정확성을 보장하지 않습니다." });
  } catch (e) {
    // 개발 모드에서만 실패 이유(공급자 응답 앞부분, 키 없음)를 함께 돌려준다
    const detail = process.env.NODE_ENV !== "production" && e instanceof Error ? e.message.slice(0, 400) : undefined;
    return NextResponse.json({ error: "LLM 분석을 완료하지 못했습니다.", fallback: "rules", ...(detail ? { detail } : {}) }, { status: 502 });
  }
}
