"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import registry from "@data/expressions.json";
import { matchSentence, playableEntries } from "@/lib/matcher";
import { loadClipForEntry, MotionDataError } from "@/lib/motion";
import type { MotionPlayer, PlayerState } from "@/lib/MotionPlayer";
import type { ExpressionEntry, MatchSegment, MotionClip } from "@/lib/types";
import { QUESTION_EXPRESSION, type StageStatus } from "./AvatarStage";
import { buildLexicon, DEGREE_ADVERBS, describePlan, endsWithQuestionEnding, planSentence, sentenceMood, type DictEntry, type Lexicon, type MotionSenses, type PlanToken, type SignPlan } from "@/lib/ksl/planner";
import { parseCandidate, ruleIsConfident, verifyCandidate } from "@/lib/ksl/llm";
import { getSignLanguage, loadSignLanguageChoice, saveSignLanguageChoice, type SignLanguageCode } from "@/lib/signLanguages";
import LanguagePicker from "./LanguagePicker";
import { matchScenarioLine, type ScenarioLine, type ScenarioSet } from "@/lib/scenarios";
import { asksWithWhWord, collapseRepeats, punctuateSpeech } from "@/lib/ksl/speechText";

const AvatarStage = dynamic(() => import("./AvatarStage"), { ssr: false });
// 카메라 수어 인식은 버튼을 눌렀을 때만 불러온다(MediaPipe 용량이 커서 첫 화면을 느리게 하지 않도록)
const CameraSign = dynamic(() => import("./CameraSign"), { ssr: false });
// 운영 모드에서는 검수 전 동작 데이터(proxy.ts가 막는 경로)를 불러오지 않는다.
const SHOW_SAMPLES = process.env.NODE_ENV !== "production" || process.env.NEXT_PUBLIC_SUEON_ALLOW_SAMPLE_PUBLIC === "true";
const ENTRIES = registry.entries as ExpressionEntry[];
// 운영 모드의 표현 사전 매칭은 한국수어(ksl) 항목만 쓴다
const PUBLIC_ENTRIES = ENTRIES.filter((e) => e.kind === "ksl");
const DEMO_ENTRIES = ENTRIES.filter((e) => e.kind === "test");
// 예시 문장: 시나리오 문장(public/scenarios/ksl/scenarios.json)
const EXAMPLES = SHOW_SAMPLES ? ["도움이 필요하세요?", "아니요, 반대편으로 꼭 건너가셔야 해요", "길 안내해 드릴까요?", "괜찮으세요?", "약이 필요하세요?", "눈이 내려요. 우산이 필요하세요?"] : ["안녕하세요", "감사합니다", "화장실은 어디예요?"];

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<{ 0: { transcript: string } }> } ) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

function segmentTone(s: MatchSegment) {
  if (s.status === "playable") return s.entry?.kind === "test" ? "test" : "ok";
  return s.status === "no_motion" ? "pending" : "bad";
}

/** 분석 결과의 수어 단어를 기존 재생 경로(ExpressionEntry)로 넘기기 위한 임시 항목 */
function planEntry(t: PlanToken): ExpressionEntry {
  return {
    expression_id: `PLAN-${t.motion!.gloss}`, kind: "test", korean: t.motion!.gloss, match: [],
    motion_path: t.motion!.path, source: "동작 목록의 단어 동작(정확도 미검증)",
    verification_status: "not_sign_language", supported: true,
  };
}
/**
 * 화면에 보여 줄 수어 단어 이름: 사전 표제어가 뜻을 함께 담고 있으면 그대로 붙여 보여 준다.
 * 예) 눈(이 내리다) — 이 수어 하나가 '눈이 내리다'까지 나타냄, 기차역·역, 눈(신체의).
 */
function signLabel(lex: Lexicon | null, lemma: string, senseId?: number | null) {
  const entry = senseId != null ? lex?.senses.get(lemma)?.find((e) => e.id === senseId) : undefined;
  if (!entry) return lemma;
  const own = entry.w.find(([h]) => h.replace(/\s/g, "") === lemma.replace(/\s/g, ""));
  if (own?.[1]) return `${own[0]}(${own[1]})`;
  // 같은 수어의 다른 표제어(돈 → 값·대금, 밖 → 나중)는 카드에 붙이지 않는다: 입력한 말과 다른 단어가 보여 헷갈렸음
  return lemma;
}
const GESTURE_WORDS: Record<string, { path: string }> = {
  "네": { path: "/motions/gesture/nod.json" }, "예": { path: "/motions/gesture/nod.json" }, "아니요": { path: "/motions/gesture/headshake.json" },
  // 브라우저 음성 인식이 '아니요'를 '아니오'로 적는 경우가 있다
  "아니오": { path: "/motions/gesture/headshake.json" },
};
const GESTURE_NAMES: [string, string][] = [["/motions/gesture/nod.json", "네(고개 끄덕임)"], ["/motions/gesture/headshake.json", "아니요(고개 젓기)"]];
// 수어온사전 동작이 있는 단어는 대조 화면(/dict)과 같은 이름(예: 눈(신체))을 먼저 쓴다
const tokenLabel = (lex: Lexicon | null, t: PlanToken, dictNames?: Map<string, string>) =>
  (t.motion?.path && dictNames?.get(t.motion.path)) || signLabel(lex, t.lemma, t.motion?.senseId ?? t.sense?.id);
// 시나리오 검증 항목 이름(scenarios.json의 verification 키)을 화면용으로
const CHECK_LABEL: Record<string, string> = { words: "단어(국립국어원 사전 대조)", grammar: "문법(「한국수어 문법」)" };
// 비교할 국립국어원 사전 번호: 동작에 확인된 뜻 번호가 있으면 그것, 없으면 분석기가 고른 뜻
const dictId = (t: PlanToken) => t.motion?.senseId ?? t.sense?.id ?? null;
const tokenNote = (t: PlanToken) => [
  t.note,
  // 국립국어원 사전 영상과 대조한 판정(senses.json). 없으면 아직 대조하지 않은 동작
  t.motion ? (t.motion.verdict ? `표준 대조: ${t.motion.verdict}` : "표준 대조 전") : null,
  t.sense && t.alternatives?.length ? `의미 선택: ${t.sense.reason} · 수어사전 ${t.sense.id}` : null,
  t.sense && t.status !== "playable" && t.sense.handshape ? `수형: ${t.sense.handshape}` : null,
].filter(Boolean).join(" · ");
// 음성 인식 오류 코드를 사용자용 문장으로. 브라우저는 https 또는 localhost 주소에서만 마이크를 허용한다
const voiceErrorText = (code: string) =>
  code === "not-allowed" || code === "service-not-allowed"
    ? (window.isSecureContext ? "마이크 사용이 허용되지 않았어요. 주소창의 마이크 아이콘에서 허용해 주세요." : "이 주소에서는 마이크를 쓸 수 없어요. 글로 입력해 주세요.")
    : code === "no-speech" ? "말소리가 들리지 않았어요. 다시 눌러 말해 주세요."
    : code === "audio-capture" ? "마이크를 찾을 수 없어요. 연결을 확인해 주세요."
    : code === "network" ? "인터넷 연결을 확인해 주세요."
    : "음성을 알아듣지 못했어요. 다시 말하거나 글로 입력해 주세요.";
/**
 * 시나리오 줄 설명. 고개 몸짓(네·아니요)은 국립국어원 한국수어사전의 단어가 아니므로 따로 밝힌다
 * (출처: 국립국어원 「한국수어 문법」(2021) 66~67쪽 — 고개를 앞뒤로 흔들면 긍정, 좌우로 흔들면 부정)
 */
function scenarioSummary(line: ScenarioLine): string {
  const parts = line.parts ?? [];
  const words = parts.filter((p) => p.word).length;
  if (words === parts.length) return "국립국어원 한국수어사전 번호와 맞춘 단어를 수어 순서대로 보여 드려요.";
  // 이 줄에 들어 있는 몸짓만 설명한다(동작 파일 이름으로 가름)
  const has = (name: string) => parts.some((p) => !p.word && p.motion?.endsWith(`/${name}.json`));
  // 카드 이름 '뜻(몸짓)'에서 뜻을 읽는다: 같은 끄덕임이라도 대답(네)과 문장 끝 강조는 뜻이 다르다
  const meaning = (name: string) => parts.find((p) => !p.word && p.motion?.endsWith(`/${name}.json`))?.gloss.split("(")[0];
  const kinds = [has("nod") && `고개 끄덕임 = ${meaning("nod")}`, has("headshake") && "좌우로 젓기 = 아니요", has("bow") && "고개·상체 숙임 = 정중함"].filter(Boolean);
  const gesture = [
    kinds.length ? `몸짓(${kinds.join(", ")})은 국립국어원 「한국수어 문법」(2021)이 설명하는 몸짓이에요.` : "",
    has("pause") ? "쉼은 두 문장 사이에 손을 내려 문장을 맺는 것이에요(「한국수어 문법」 2021, 145쪽 휴지·손 풀림)." : "",
  ].filter(Boolean).join(" ");
  return words ? `${gesture} 나머지는 국립국어원 한국수어사전 번호와 맞춘 단어를 수어 순서대로 보여 드려요.` : gesture;
}
const correctionText = (c: SignPlan["corrections"][number]) =>
  c.to ? `${c.from}→${c.to}${c.reason === "typo" ? "(오타 교정)" : ""}` : `'${c.from}' 뺌`;

export default function SignTranslator() {
  const [text, setText] = useState("");
  const [sentence, setSentence] = useState<string | null>(null);
  const [segments, setSegments] = useState<MatchSegment[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [stage, setStage] = useState<StageStatus>({ kind: "loading", progress: 0 });
  const [playerState, setPlayerState] = useState<PlayerState | null>(null);
  const [loadedClips, setLoadedClips] = useState<MotionClip[]>([]);
  // 불러온 동작마다 화면 이름(단어 카드와 같은 이름)과 몸짓 여부: 아바타 아래 "수어: …" / "몸짓: …" 표시용
  const [clipMeta, setClipMeta] = useState<{ name: string; gesture: boolean }[]>([]);
  const [voiceState, setVoiceState] = useState<"idle" | "listening" | "processing">("idle");
  const [voiceMessage, setVoiceMessage] = useState("");
  // 음성 입력을 누른 때부터 다듬은 글이 입력칸에 들어올 때까지 true: 그동안 "수어로 보기"를 막는다
  const [polishing, setPolishing] = useState(false);
  const [debugMode, setDebugMode] = useState(false);
  // 단어별 사전 대조·뜻 선택 근거는 개발 확인용(debug)에서만 보인다
  const detail = debugMode;
  const [viewMode, setViewMode] = useState<"upper" | "hands">("upper");
  const [reply, setReply] = useState("");
  // 규칙 기반 문장 분석(직접 구현): 국립국어원 사전 + 동작 목록(지금 데이터 없음)
  const [lexicon, setLexicon] = useState<Lexicon | null>(null);
  const [plan, setPlan] = useState<SignPlan | null>(null);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);
  // LLM 판단 계층(선택): 서버에 키가 있을 때만 켜진다. 없으면 규칙 분석만 쓴다
  const [llm, setLlm] = useState<{ enabled: boolean; provider: string | null }>({ enabled: false, provider: null });
  // 수어 종류(국가 키). null = 아직 고르지 않음(처음 방문) → 선택 화면을 띄운다
  const [signLangCode, setSignLangCode] = useState<SignLanguageCode | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  // 시연 시나리오 문장표와, 지금 문장이 맞은 시나리오 줄
  const [scenarios, setScenarios] = useState<ScenarioSet | null>(null);
  const [scenarioHit, setScenarioHit] = useState<ScenarioLine | null>(null);
  // 그 입력의 문장 종류(끝 문장부호): 마침표 = 평서문이면 질문 줄에 이어져도 질문 표정을 넣지 않는다
  const signLang = getSignLanguage(signLangCode);
  const playerRef = useRef<MotionPlayer | null>(null);
  const latestClipsRef = useRef<MotionClip[]>([]);
  const unsubRef = useRef<(() => void) | null>(null);
  const recognitionRef = useRef<Recognition | null>(null);
  const seqRef = useRef(0);
  /** 같은 문장의 LLM 검증 결과(새로고침하면 비워짐) */
  const llmCacheRef = useRef(new Map<string, SignPlan>());
  const polishSeqRef = useRef(0);
  // 마지막으로 "수어로 보기"를 한 글(음성 교정이 늦게 도착했을 때 다시 변환할지 판단)
  const convertedRef = useRef("");

  useEffect(() => {
    // 실사용 화면과 관절 실험 도구를 명확히 분리한다.
    setDebugMode(process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).has("debug"));
  }, []);

  useEffect(() => {
    const saved = loadSignLanguageChoice();
    setSignLangCode(saved);
    setPickerOpen(!saved);
  }, []);

  function pickSignLanguage(code: SignLanguageCode) {
    saveSignLanguageChoice(code);
    setSignLangCode(code);
    setPickerOpen(false);
  }

  const dataPaths = signLang.data;
  const [motionsMissing, setMotionsMissing] = useState(false);
  // 동작 파일 경로 → 수어온사전 단어 이름(동작 목록 폴더의 index.json)
  const [dictNames, setDictNames] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    if (!dataPaths) return;
    let alive = true;
    const get = (url: string) => fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (SHOW_SAMPLES && dataPaths.glossIndex) {
      void get(dataPaths.glossIndex.replace(/[^/]+$/, "index.json")).then((idx: { items?: Record<string, { path?: string }> } | null) => {
        if (!alive || !idx?.items) return;
        setDictNames(new Map([...GESTURE_NAMES, ...Object.entries(idx.items).filter(([, v]) => v.path).map(([name, v]) => [v.path as string, name] as [string, string])]));
      });
    }
    // 운영 모드에서는 동작·시나리오 경로가 차단되어 사전 분석만 동작한다.
    // 사전·동작 경로는 고른 수어 종류(국가 키)에서 가져온다. 동작 목록 경로가 없으면 부르지 않는다
    void Promise.all([
      SHOW_SAMPLES && dataPaths.glossIndex ? get(dataPaths.glossIndex) : null,
      get(dataPaths.dictionary),
      SHOW_SAMPLES && dataPaths.motionSenses ? get(dataPaths.motionSenses) : null,
      SHOW_SAMPLES ? get(dataPaths.scenarios) : null,
    ]).then(([gloss, dict, senses, scen]) => {
      if (!alive) return;
      // 아바타 동작 목록이 없으면 화면에 알린다
      setMotionsMissing(SHOW_SAMPLES && !gloss);
      setScenarios((scen as ScenarioSet | null) ?? null);
      setLexicon(buildLexicon({
        // 네·아니요는 사전 단어가 아니라 고개 몸짓(국립국어원 「한국수어 문법」(2021) 66~67쪽): 자유 문장에서도 몸짓 동작으로
        glossItems: gloss?.items ? { ...gloss.items, ...GESTURE_WORDS } : {},
        words: [],
        dictionary: (dict?.entries ?? []) as DictEntry[],
        // 사전 영상과 대조한 뜻 번호·판정: 동음이의어를 문맥에 맞는 동작으로 고르고, '다름' 동작은 재생하지 않는다
        motionSenses: (senses as MotionSenses | null) ?? undefined,
      }));
    });
    return () => { alive = false; };
  }, [dataPaths?.glossIndex, dataPaths?.dictionary, dataPaths?.motionSenses, dataPaths?.scenarios]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    fetch("/api/analyze").then((r) => (r.ok ? r.json() : null)).then((info: { enabled?: boolean; provider?: string | null } | null) => {
      if (info?.enabled) setLlm({ enabled: true, provider: info.provider ?? null });
    }).catch(() => undefined);
  }, []);

  /**
   * 규칙 분석 → (LLM이 켜져 있고 규칙이 확실하지 않을 때만) LLM 후보를 받아 규칙·사전으로 검증. 실패·시간 초과면 규칙 결과.
   * 규칙이 확실하면 LLM을 부르지 않고(1~5초 → 1ms 미만), LLM 결과는 같은 문장에 다시 쓰도록 저장한다(캐시).
   */
  async function analyze(input: string, lex: Lexicon): Promise<SignPlan> {
    const rule = planSentence(input, lex);
    if (!llm.enabled) return rule;
    if (ruleIsConfident(rule, input)) return { ...rule, llmNotes: ["규칙 분석이 확실해 LLM을 부르지 않음(속도)"] };
    const cached = llmCacheRef.current.get(input);
    if (cached) return { ...cached, llmNotes: [...(cached.llmNotes ?? []), "같은 문장의 이전 LLM 결과 사용(캐시)"] };
    try {
      const res = await fetch("/api/analyze", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: input }), signal: AbortSignal.timeout(6000) });
      const payload = await res.json() as { candidate?: unknown; error?: string };
      if (!res.ok) return { ...rule, llmNotes: [`LLM 사용 못 함(${payload.error ?? res.status}) → 규칙 분석`] };
      const plan = verifyCandidate(input, parseCandidate(payload.candidate), lex, rule).plan;
      // 정상 응답만 저장한다(오류·시간 초과는 다음에 다시 시도). 너무 커지지 않게 오래된 것부터 지운다
      const cache = llmCacheRef.current;
      cache.set(input, plan);
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
      return plan;
    } catch {
      return { ...rule, llmNotes: ["LLM 응답 시간 초과·오류 → 규칙 분석"] };
    }
  }

  const handlePlayer = useCallback((p: MotionPlayer | null) => {
    unsubRef.current?.();
    playerRef.current = p;
    if (!p) return;
    let last = "";
    unsubRef.current = p.onChange((state) => {
      const sig = `${state.status}|${state.clipIndex}|${Math.floor(state.time * 10)}`;
      if (last !== sig) { last = sig; setPlayerState(state); }
    });
    // 모델 로딩 중 변환을 완료했어도, 모델 준비 후 재생 가능하게 한다.
    if (latestClipsRef.current.length) p.load(latestClipsRef.current);
  }, []);
  const handleStatus = useCallback((s: StageStatus) => setStage(s), []);
  useEffect(() => () => {
    unsubRef.current?.();
    recognitionRef.current?.stop();
  }, []);

  async function convert(input: string, confirmed = false) {
    const trimmed = input.trim();
    if (!trimmed) return;
    const requestSeq = ++seqRef.current;
    convertedRef.current = trimmed;
    setSentence(trimmed);
    setErrors([]);
    setAwaitingConfirm(false);
    let toLoad: ExpressionEntry[];
    let names: string[] | null = null;
    setScenarioHit(null);
    // 시나리오 문장이면 그 줄에 정해 둔 단어 동작을 순서대로 잇는다(LLM 호출 없음)
    const rulePlan = lexicon && !trimmed.startsWith("#") ? planSentence(trimmed, lexicon) : null;
    const hit = rulePlan ? matchScenarioLine(trimmed, rulePlan.order.map((t) => t.lemma), scenarios) : null;
    if (hit?.line.parts?.length) {
      // 사전 대조로 확인된 단어 동작을 시나리오에 정한 순서대로 잇는다
      setPlan(rulePlan);
      setSegments([]);
      setScenarioHit(hit.line);
      toLoad = hit.line.parts.map((part) => ({
        expression_id: `PART-${part.gloss}`, kind: "test" as const, korean: part.gloss, match: [],
        motion_path: part.motion, source: part.word ? `수어온사전 ${part.word}(국립국어원 한국수어사전 #${part.dict}과 대조)` : `국립국어원 사전 #${part.dict}과 대조한 단어 동작`,
        verification_status: "not_sign_language" as const, supported: true,
      }));
    } else if (lexicon && !trimmed.startsWith("#")) {
      const p = await analyze(trimmed, lexicon);
      if (requestSeq !== seqRef.current) return;
      setPlan(p);
      // 입력칸의 글이 최종 내용: "수어로 보기"에서는 글을 바꾸지 않는다(교정은 음성 → 글 단계에서만, polishSpeech)
      setSegments([]);
      // 확실하지 않은 부분이 있어도 동작이 있는 단어는 바로 재생하고, 이해한 내용을 아래에 보여 고칠 수 있게 한다
      // (예전: 재생 전에 확인을 강제 → 한 단어만 애매해도 아무것도 안 나와 불편함)
      setAwaitingConfirm(debugMode && p.needsConfirm && !confirmed); // 제품 화면에서는 확인을 묻지 않음(개발 모드 ?debug=1에서만)
      const playable = p.order.filter((t) => t.status === "playable" && t.motion);
      toLoad = playable.map(planEntry);
      names = playable.map((t) => tokenLabel(lexicon, t, dictNames));
    } else {
      setPlan(null);
      const next = matchSentence(trimmed, debugMode ? ENTRIES : PUBLIC_ENTRIES);
      setSegments(next);
      toLoad = playableEntries(next);
    }
    const clips: MotionClip[] = [];
    const meta: { name: string; gesture: boolean }[] = [];
    const errs: string[] = [];
    for (const [i, entry] of toLoad.entries()) {
      try {
        clips.push(await loadClipForEntry(entry));
        meta.push({ name: names?.[i] ?? entry.korean, gesture: !!entry.motion_path?.includes("/gesture/") });
      }
      catch (e) { errs.push(e instanceof MotionDataError ? e.message : `${entry.korean} 동작 로드 실패`); }
    }
    if (requestSeq !== seqRef.current) return;
    setErrors(errs);
    setClipMeta(meta);
    setLoadedClips(clips);
    latestClipsRef.current = clips;
    if (playerRef.current) {
      if (clips.length) playerRef.current.load(clips);
      else playerRef.current.clear();
    }
  }

  function stopVoice() {
    recognitionRef.current?.stop();
  }

  /**
   * 음성 → 글 단계에서 바로 교정: 말이 끝나면 Gemini가 잘못 들린 말·띄어쓰기·어순을 바로잡은 문장을 입력칸에 넣는다.
   * 규칙 분석이 확실한 문장은 LLM을 부르지 않는다. 받은 결과는 저장해 두어 "수어로 보기"에서 다시 부르지 않는다.
   */
  async function polishSpeech(rawHeard: string) {
    // 브라우저 음성 인식은 문장부호를 붙이지 않는다. 질문이면 "?", 아니면 "."를 붙이고, 맨 앞 대답말(네·아니요) 뒤에는 쉼표를 넣는다(speechText.ts).
    // 질문으로 보는 경우: 의문문에만 쓰는 끝말(갈까요·있나요·입니까 등), 의문사로 묻는 말(어디예요), 시나리오의 질문 줄에 이어지는 말
    // 그 밖의 말끝(-어요·-세요 등)은 질문인지 글만으로 알 수 없어 마침표를 붙인다(필요하면 사용자가 "?"로 고침)
    const heard = collapseRepeats(rawHeard);
    const heardPlan = lexicon ? planSentence(heard, lexicon) : null;
    const heardLine = heardPlan ? matchScenarioLine(heard, heardPlan.order.map((t) => t.lemma), scenarios)?.line : undefined;
    const ask = sentenceMood(heard) === null && (endsWithQuestionEnding(heard, lexicon ?? undefined) || !!heardLine?.question
      || asksWithWhWord(heard, heardPlan?.question === "wh"));
    const words = punctuateSpeech(heard, ask);
    setText(words);
    const lex = lexicon;
    // 다듬기가 끝나야 "수어로 보기"를 누를 수 있다(다듬는 도중에 누르면 고치기 전 글로 변환되어 카드가 빠지거나 다른 말로 나왔음)
    const done = () => { setPolishing(false); setVoiceMessage("문장을 확인한 뒤 \"수어로 보기\"를 눌러 주세요."); };
    if (!lex || !llm.enabled) return done();
    const rule = planSentence(words, lex);
    if (ruleIsConfident(rule, words)) return done();
    const seq = ++polishSeqRef.current;
    setVoiceMessage("말한 내용을 다듬는 중이에요…");
    try {
      // 서버로는 문장부호 없는 원래 말을 보낸다(Gemini가 질문인지 스스로 판단하도록)
      const res = await fetch("/api/analyze", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: heard }), signal: AbortSignal.timeout(8000) });
      const payload = await res.json() as { candidate?: unknown };
      if (seq !== polishSeqRef.current) return;
      if (!res.ok) return done();
      const plan = verifyCandidate(heard, parseCandidate(payload.candidate), lex, planSentence(heard, lex)).plan;
      // Gemini가 질문으로 본 문장도 "?"를 붙인다(글에 '?'가 있어야 질문 표정이 나오므로)
      const fixed = punctuateSpeech(plan.correctedText ?? heard, ask || !!plan.question);
      const cache = llmCacheRef.current;
      cache.set(fixed, { ...plan, input: fixed, correctedText: undefined });
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
      // 그사이 사용자가 직접 고쳤으면 덮어쓰지 않는다
      setText((cur) => (cur === words ? fixed : cur));
      setPolishing(false);
      setVoiceMessage(plan.correctedText ? "잘못 들린 말을 고쳤어요. 확인한 뒤 \"수어로 보기\"를 눌러 주세요." : "문장을 확인한 뒤 \"수어로 보기\"를 눌러 주세요.");
    } catch { if (seq === polishSeqRef.current) done(); }
  }

  async function startVoice() {
    if (voiceState !== "idle") { stopVoice(); return; }
    setVoiceMessage("");
    // 이전 다듬기 결과가 늦게 도착해도 쓰지 않는다
    polishSeqRef.current++;
    const Speech = (window as SpeechWindow).SpeechRecognition || (window as SpeechWindow).webkitSpeechRecognition;
    if (Speech) {
      try {
        const rec = new Speech();
        rec.lang = signLang.speechLang;
        rec.continuous = false;
        rec.interimResults = false;
        let heard = false, failed = false;
        rec.onresult = (event) => {
          const words = Array.from(event.results).map((r) => r[0].transcript).join(" ").trim();
          if (words) { heard = true; void polishSpeech(words.slice(0, 200)); }
        };
        rec.onerror = (event) => { failed = true; setVoiceMessage(voiceErrorText(event.error)); };
        rec.onend = () => {
          recognitionRef.current = null;
          setVoiceState("idle");
          if (heard) return; // 다듬기가 끝나면 polishSpeech가 잠금을 푼다
          setPolishing(false);
          // 들은 말이 없이 끝남(짧은 한 음절 대답이 자주 그럼): 오류 안내가 없을 때만 알린다
          if (!failed) setVoiceMessage("알아듣지 못했어요. 짧은 말은 직접 입력해 주세요.");
        };
        recognitionRef.current = rec;
        setPolishing(true);
        setVoiceState("listening");
        rec.start();
        return;
      } catch { recognitionRef.current = null; setVoiceState("idle"); setPolishing(false); }
    }
    // 음성 입력은 브라우저 음성 인식(Web Speech API)만 쓴다. 없는 브라우저에서는 글로 입력하게 안내한다
    setVoiceMessage("이 브라우저에서는 음성 입력을 사용할 수 없습니다. 텍스트를 입력해 주세요.");
  }

  function speakReply() {
    if (!("speechSynthesis" in window)) { setVoiceMessage("이 브라우저는 음성 출력을 지원하지 않습니다."); return; }
    window.speechSynthesis.cancel();
    if (!reply.trim()) return;
    const utterance = new SpeechSynthesisUtterance(reply.trim()); utterance.lang = signLang.speechLang;
    utterance.rate = 0.94; window.speechSynthesis.speak(utterance);
  }

  // "수어로 보기" 잠금: 입력칸이 비었을 때, 음성 입력 중이거나 들은 말을 다듬는 중일 때(글이 이미 있어도)
  const convertLocked = !text.trim() || voiceState !== "idle" || polishing;
  const hasPlayable = loadedClips.length > 0;
  // 시나리오 줄에 이어졌으면 그 줄에 정해 둔 질문 종류를 따른다(화면의 "질문" 표시와 아바타 표정이 어긋나지 않게).
  // 마침표로 끝난 입력은 평서문이라 질문 표정을 넣지 않는다. 문장부호가 없는 입력(음성 등)은
  // 글만으로는 의문문·평서문을 가를 수 없어 그 줄에 정해 둔 종류를 따른다.
  // 질문 표정·'?' 카드는 글에 물음표가 있을 때만 넣는다(글과 수어가 어긋나지 않게). 음성 입력은 질문으로 보이면 글에 '?'를 먼저 붙인다(polishSpeech)
  const asked = sentenceMood(sentence ?? "") === "question";
  const questionKind = !asked ? null : scenarioHit ? scenarioHit.question ?? null : plan?.question ?? null;
  const status = playerState?.status || "idle";
  const current = hasPlayable ? loadedClips[playerState?.clipIndex ?? 0] : null;
  // 문장 클립 재생 중이면 지금 시각의 수어 단어(gloss)를 보여 준다
  // 단어 하나짜리 동작은 단어 카드와 같은 이름을, 여러 단어가 든 문장 동작은 지금 시각의 단어를 보여 준다
  const currentMeta = hasPlayable ? clipMeta[playerState?.clipIndex ?? 0] : undefined;
  const segs = current?.retarget?.gloss_segments;
  const currentGloss = (segs && segs.length > 1 ? segs
    .find(([, a, b]) => (playerState?.time ?? 0) >= a - 0.15 && (playerState?.time ?? 0) <= b + 0.15)?.[0] : null)
    ?? currentMeta?.name ?? current?.retarget?.gloss ?? segs?.[0]?.[0] ?? null;
  // 고개 끄덕임·젓기·숙임·쉼은 수어 단어가 아니라 몸짓이다
  const currentKind = currentMeta?.gesture ? "몸짓" : "수어";
  const samplePlaying = current?.kind === "test" && (status === "playing" || status === "paused");
  const summary = useMemo(() => {
    if (plan) {
      const playable = plan.order.filter((t) => t.status === "playable").length;
      if (!playable) return "이 문장의 단어들은 아직 아바타 동작 데이터가 없어요. 수어 순서만 보여 드려요.";
      if (awaitingConfirm) return `동작이 있는 ${playable}개 단어를 먼저 보여 드려요. 확실하지 않은 부분이 있으니 아래 내용을 확인해 주세요.`;
      // 정도 부사('많이' 등)는 단어로 옮기지 않았다는 것을 숨기지 않고 알린다(planner.ts DEGREE_ADVERBS, 「한국수어 문법」 2021, 141쪽)
      const degree = plan.corrections.filter((c) => DEGREE_ADVERBS.has(c.from)).map((c) => `'${c.from}'`);
      const degreeNote = degree.length ? ` ${degree.join("·")}처럼 정도를 나타내는 말은 수어에서 단어보다 표정으로 나타내는데, 그 표정은 아직 없어요.` : "";
      if (debugMode) {
        // 개발 모드: 동작 수·분석 방식 설명
        return degreeNote.trim() + (degreeNote ? " " : "") + `수어 단어 ${plan.order.length}개 중 ${playable}개를 동작 목록의 단어 동작으로 이어서 재생합니다. ${plan.source === "llm" ? "LLM 후보를 규칙·사전으로 검사한 분석이며" : "규칙 기반 분석이며"} 한국수어 문법·정확성은 검증되지 않았습니다.`;
      }
      return (playable === plan.order.length ? `수어 단어 ${playable}개를 이어서 보여 드려요.`
        : `수어 단어 ${plan.order.length}개 중 ${playable}개를 보여 드려요. 나머지 단어는 아직 동작 데이터가 없어요.`) + degreeNote;
    }
    if (!segments.length) return "";
    const playable = segments.filter((s) => s.status === "playable").length;
    const missing = segments.filter((s) => s.status === "no_motion").length;
    const unsupported = segments.filter((s) => s.status === "unsupported").length;
    if (!playable) return missing ? "아직 재생할 수 있는 수어 동작이 없습니다." : "해당 표현은 아직 지원하지 않습니다.";
    if (segments.some((s) => s.entry?.kind === "test")) return "개발용 관절 제어 테스트이며 한국수어가 아닙니다.";
    return unsupported || missing ? "지원되는 표현만 재생합니다. 일부 표현은 아직 제공되지 않습니다." : "동작을 재생합니다.";
  }, [segments, plan, awaitingConfirm, debugMode]);

  const friendlyName = (s: MatchSegment) => {
    if (s.entry?.kind === "test") return s.entry.expression_id === "TEST-0001" ? "손가락 움직임" : "팔·손목 움직임";
    return s.entry?.korean || s.text;
  };
  const statusText = (s: MatchSegment) => s.status === "playable"
    ? s.entry?.kind === "test" ? "관절 테스트" : "재생 가능"
    : s.status === "no_motion" ? "동작 없음" : "지원 안 함";
  function useDemo(entry: ExpressionEntry) {
    setText(entry.match[0]);
    // 샘플 재생은 사용자 입력 매칭의 별도 가공 없이 검증된 경로를 사용한다.
    void convert(entry.match[0]);
    if (window.innerWidth < 861) document.getElementById("avatar-title")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  return <main className="app">
    <header className="masthead">
      <img className="brand-mark" src="/icons/logo.svg" alt="" aria-hidden="true" />
      <div><h1>SUEO:N <small>수어온</small></h1><p>손으로 전하는 더 가까운 소통</p></div>
      <button type="button" className="lang-btn" onClick={() => setPickerOpen(true)} aria-label={`수어 종류 바꾸기 (지금: ${signLang.country} ${signLang.nameKo})`}>
        🌐 {signLang.country} · {signLang.nameKo}
      </button>
    </header>
    {pickerOpen && <LanguagePicker current={signLangCode} onPick={pickSignLanguage} onClose={signLangCode ? () => setPickerOpen(false) : undefined} />}

    <div className="layout">
      <section className="panel input-panel" aria-labelledby="input-title">
        <h2 id="input-title">한국어로 말하거나 입력하세요</h2>
        <form onSubmit={(e) => { e.preventDefault(); if (!convertLocked) void convert(text); }}>
          <label htmlFor="sentence" className="sr-only">한국어 문장</label>
          <textarea id="sentence" rows={2} maxLength={200} value={text} onChange={(e) => setText(e.target.value)}
            placeholder="전하고 싶은 말을 입력하세요" onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!convertLocked) void convert(text); }
            }} />
          <div className="input-tools">
            <button type="button" onClick={() => void startVoice()} className={`voice-button ${voiceState !== "idle" ? "voice-active" : ""}`}
              aria-pressed={voiceState === "listening"} disabled={voiceState === "processing"}>
              {voiceState === "listening" ? "■ 녹음 종료" : voiceState === "processing" ? "변환 중..." : "🎙 음성 입력"}
            </button>
            <button className="primary convert-button" type="submit" disabled={convertLocked}
              title={polishing || voiceState !== "idle" ? "말한 내용을 글로 다 옮긴 뒤 누를 수 있어요" : undefined}>수어로 보기</button>
          </div>
          {voiceMessage && <p className="voice-message" role="status">{voiceMessage}</p>}
        </form>
        {motionsMissing && <p className="data-local-note" role="status">아직 아바타 수어 동작 데이터가 없어 동작은 재생되지 않습니다. 수어 순서만 보여 드려요.</p>}
        {debugMode && <details className="examples-toggle">
          <summary>예시 문장</summary>
          <div className="examples" aria-label="예시 문장">
            {EXAMPLES.map((example) => <button type="button" key={example} className="chip" onClick={() => { setText(example); void convert(example); }}>{example}</button>)}
          </div>
        </details>}
        {/* 단어 공부하기: 수어온사전 단어를 하나씩 아바타로 본다. 동작 경로가 막힌 서버에서는 볼 것이 없어 버튼을 내지 않는다 */}
        {SHOW_SAMPLES && !motionsMissing && <a className="learn-open" href="/learn">📖 단어 공부하기</a>}
      </section>

      <section className="stage-col" aria-labelledby="avatar-title">
        <div className="stage-heading">
          <h2 id="avatar-title">수어 아바타</h2>
          <button type="button" className="zoom-button" aria-pressed={viewMode === "hands"} onClick={() => setViewMode(viewMode === "hands" ? "upper" : "hands")}>
            {viewMode === "hands" ? "전체 보기" : "손동작 확대"}
          </button>
        </div>
        <AvatarStage onPlayer={handlePlayer} onStatus={handleStatus} viewMode={viewMode}
          expression={questionKind ? QUESTION_EXPRESSION[questionKind] : null}>
          {sentence && <div className="bubble" aria-label="입력한 문장">{plan ? (debugMode ? describePlan(plan) || sentence : sentence) : segments.some((s) => s.entry?.kind === "test") ? "관절 테스트 · 한국수어 아님" : sentence}</div>}
          {stage.kind === "loading" && <p className="stage-loading">아바타 불러오는 중 {Math.round(stage.progress * 100)}%</p>}
          {debugMode && samplePlaying && <p className="test-flag">{current?.motion_id.startsWith("TEST-") ? "관절 제어용 테스트 · 한국수어 아님" : "한국수어 정확도 미검증"}</p>}
        </AvatarStage>
        <div className="controls">
          <div className="now" role="status">
            {stage.kind === "error" ? <span className="now-error">{stage.message}</span> : current && status !== "idle" ?
              <><span>{currentGloss ? `${currentKind}: ${currentGloss}` : samplePlaying && debugMode ? "정확도 미검증 모션" : "재생 중"}</span><progress max={current.duration} value={Math.min(playerState?.time ?? 0, current.duration)} aria-label="재생 진행률" /></> :
              <span className="muted">{hasPlayable ? "재생 완료" : stage.kind === "ready" ? "문장을 입력해 주세요" : "아바타 불러오는 중"}</span>}
          </div>
          <div className="buttons">
            <button type="button" disabled={!hasPlayable || stage.kind !== "ready" || !["playing","paused"].includes(status)} onClick={() => status === "paused" ? playerRef.current?.resume() : playerRef.current?.pause()}>{status === "paused" ? "▶ 계속" : "Ⅱ 일시정지"}</button>
            <button type="button" className="primary" disabled={!hasPlayable || stage.kind !== "ready"} onClick={() => playerRef.current?.replay()}>↺ 다시 재생</button>
            <button type="button" disabled={!hasPlayable || stage.kind !== "ready" || status === "idle"} onClick={() => playerRef.current?.stop()}>■ 정지</button>
          </div>
        </div>
      </section>

      <div className="more-panel">
        {plan && <section className="result" aria-live="polite">
          <div className="result-head"><h2>이렇게 이해했어요</h2></div>
          {scenarioHit ? <div className="scenario-hit">
            <p className="summary">{scenarioHit.parts?.length ? scenarioSummary(scenarioHit) : "이 문장을 수어 순서로 보여 드려요."}</p>
            <p className="scenario-glosses">수어 순서: {(scenarioHit.parts?.length ? scenarioHit.parts.map((part) => (part.word ? part.gloss : signLabel(lexicon, part.gloss, part.dict))) : scenarioHit.glosses ?? []).join(" · ")}{questionKind ? " · ?" : ""}{questionKind === "yesno" ? " (예/아니요 질문)" : questionKind === "wh" ? " (어디·무엇 질문)" : scenarioHit.question ? " (물음표가 없어 평서문으로 봄: 질문 표정 없음)" : ""}</p>
            {/* 단어 카드: 시나리오 줄의 수어 순서 + 질문이면 '?' 카드(질문 표정을 문장 전체에 얹음) */}
            <ul className="segments">
              {(scenarioHit.parts ?? []).map((part, i) => <li className="seg seg-test" key={`${part.gloss}-${i}`}>
                <span className="seg-word">{part.gloss}</span><span className="badge">{part.dict ? "수어" : "몸짓"}</span></li>)}
              {questionKind && <li className="seg seg-test" key="question-mark"><span className="seg-word">?</span><span className="badge">의문 표정</span></li>}
            </ul>
            {detail && <ul className="plan-notes">
              {scenarioHit.parts?.some((part) => part.word) && <li>수어온사전 단어: {scenarioHit.parts.filter((part) => part.word).map((part) => part.word).join(" · ")} (<a href="/dict">대조 화면</a>)</li>}
              {Object.entries(scenarioHit.verification).map(([k, v]) => <li key={k}>{CHECK_LABEL[k] ?? k}: {v}</li>)}
            </ul>}
          </div> : <p className="summary">{summary}</p>}
          {debugMode && (plan.source === "llm" || plan.llmNotes?.length) && <p className="plan-source">
            {plan.source === "llm" ? `분석: LLM 후보(${llm.provider}) + 규칙·사전 검증` : "분석: 규칙 기반"}
          </p>}
          {!scenarioHit && <ul className="segments">{plan.order.map((t, i) => <li className={`seg seg-${t.status === "playable" ? "test" : t.status === "unknown" ? "bad" : "pending"}`} key={`${t.lemma}-${i}`}>
            <span className="seg-word">{tokenLabel(lexicon, t, dictNames)}</span><span className="badge">{t.status === "playable" ? (t.motion?.path.includes("/gesture/") ? "몸짓" : "수어") : debugMode ? (t.status === "unknown" ? "모르는 말" : "동작 없음") : "동작 없음"}</span>
            {detail && tokenNote(t) ? <span className="seg-note">{tokenNote(t)}</span> : null}
            {detail && dictId(t) ? <a className="seg-dict" href={`https://sldict.korean.go.kr/front/sign/signContentsView.do?origin_no=${dictId(t)}&top_category=CTE`} target="_blank" rel="noreferrer">국립국어원 사전 #{dictId(t)} 영상 보기 ↗</a> : null}
          </li>)}
            {/* 의문문 표지: 따로 하는 수어가 아니라 문장 전체에 얹는 얼굴 표정(「한국수어 문법」 국립국어원 2021, 70쪽) */}
            {questionKind && <li className="seg seg-test" key="question-mark"><span className="seg-word">?</span><span className="badge">의문 표정</span>
              {detail ? <span className="seg-note">눈썹을 올리는 얼굴 표정을 문장 전체에 얹음</span> : null}</li>}
          </ul>}
          {detail && (plan.question || plan.negation || plan.corrections.length > 0) && <ul className="plan-notes">
            {plan.question && <li>{plan.question === "wh" ? "의문사 질문 → 의문사를 문장 끝에 두고 눈썹을 올리는 표정(문법 보고서 기준, 아바타 표정은 근사)" : "예/아니요 질문 → 눈썹을 올리는 표정(문법 보고서 기준, 아바타 표정은 근사)"}</li>}
            {plan.negation && <li>부정 표현 → 동사 뒤에 부정 수어</li>}
            {plan.corrections.length > 0 && <li>정리: {plan.corrections.map(correctionText).join(", ")}</li>}
          </ul>}
          {debugMode && plan.llmNotes?.length ? <details className="llm-notes"><summary>LLM 검증 기록</summary>
            <ul>{plan.llmNotes.map((n, i) => <li key={i}>{n}</li>)}</ul></details> : null}
          {awaitingConfirm && <div className="confirm-box" role="alert">
            <p>{plan.reasons.join(" · ")}</p>
            <div className="buttons">
              <button type="button" className="primary" onClick={() => setAwaitingConfirm(false)}>맞아요</button>
              <button type="button" onClick={() => { setAwaitingConfirm(false); setPlan(null); document.getElementById("sentence")?.focus(); }}>다시 입력</button>
            </div>
          </div>}
          {errors.length > 0 && <ul className="errors" role="alert">{errors.map((error, i) => <li key={i}>동작을 불러오지 못했습니다. {debugMode ? error : "다시 시도해 주세요."}</li>)}</ul>}
        </section>}
        {segments.length > 0 && <section className="result" aria-live="polite">
          <h2>변환 결과</h2>
          <p className="summary">{summary}</p>
          <ul className="segments">{segments.map((s, i) => <li className={`seg seg-${segmentTone(s)}`} key={`${s.text}-${i}`}>
            <span className="seg-word">{friendlyName(s)}</span><span className="badge">{statusText(s)}</span>
          </li>)}</ul>
          {errors.length > 0 && <ul className="errors" role="alert">{errors.map((error, i) => <li key={i}>동작을 불러오지 못했습니다. {debugMode ? error : "다시 시도해 주세요."}</li>)}</ul>}
        </section>}
        <section className="reply-panel">
          <h2>상대방에게 답하기</h2>
          <label htmlFor="reply" className="sr-only">답변</label>
          <input id="reply" value={reply} onChange={(e) => setReply(e.target.value)} maxLength={200} placeholder="답변을 입력하세요" />
          <button type="button" onClick={speakReply} disabled={!reply.trim()}>🔊 입력한 말 읽어주기</button>
          {signLang.data && (cameraOpen
            ? <CameraSign basePath={signLang.data.signs} onText={(t) => setReply(t.slice(0, 200))} />
            : <button type="button" className="camsign-open" onClick={() => setCameraOpen(true)}>✋ 수어로 답하기 (카메라)</button>)}
        </section>
        {debugMode && <details className="dev-tools">
          <summary>관절 동작 확인 (개발용)</summary>
          <p>직접 만든 관절 확인용 동작입니다. 한국수어가 아닙니다.</p>
          <div className="examples">{DEMO_ENTRIES.map((entry) => <button type="button" className="chip chip-test" key={entry.expression_id} onClick={() => useDemo(entry)}>
            {entry.expression_id === "TEST-0001" ? "손가락 테스트" : entry.expression_id === "TEST-0002" ? "팔 테스트" : entry.korean}
          </button>)}</div>
        </details>}
        <footer className="app-footer"><a href="/licenses">오픈소스 고지</a></footer>
      </div>
    </div>
  </main>;
}
