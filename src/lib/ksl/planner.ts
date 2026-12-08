/**
 * 한국어 문장 → 한국수어(KSL) 표현 계획 (규칙 기반, 직접 구현 · AI 학습 모델 아님).
 *
 * 처리 순서
 *  1. 말버릇 정리: "어/음" 같은 군말, 같은 말 반복, 더듬은 조각("택 택시", "택택시") 제거
 *  2. 형태 분석: 조사 떼기(택시를→택시), 용언 활용 복원(탔어요→타다), "운전해요"→운전,
 *     복합명사 나누기(기본요금→기본+요금), 부탁 보조용언 빼기("내려 주세요"의 '주세요')
 *  3. 오타 교정: 사전에 없는 말은 자모 편집 거리로 가장 가까운 사전 단어 제안("택씨"→택시)
 *  4. 의미 고르기: 국립국어원 한국수어사전에서 의미가 여러 개인 단어(배: 신체/과일/선박/배수)는
 *     괄호 문맥 단서와 함께 쓰인 말(먹다·타다·아프다)로 고른다
 *  5. 동작 연결: 실제 촬영 문장에서 잘라 낸 gloss 동작 → 단어 촬영 동작 순. 동작에도 원래 문장의 문맥으로
 *     뜻을 정해 두고, 입력 문장의 뜻과 다르면 재생하지 않는다(배를 탔다 ↛ 배(신체) 동작)
 *  6. 수어 어순: 시간 표현은 앞으로, 의문사(얼마·어디…)는 뒤로, "안 ~"은 동사 뒤 부정으로
 *  7. 자신 없으면(오타 교정·모르는 말·의미 애매) needsConfirm=true. 화면은 동작 있는 단어를 먼저 재생하고 확인 안내를 함께 보여 준다
 *
 * 한계: 수어 문법(공간 지시, 일치동사, 분류사, 표정)을 모두 처리하지 않는다. 한국어 정답 문장이 없어
 * 정확도 점수를 아직 측정하지 못했다. 결과를 정확한 한국수어 번역이라고 표시하지 않는다.
 */
import { addJong, dropJong, jamoDistance, jongOf, jungOf, setJung } from "./hangul.ts";

export interface DictEntry { id: number; w: string[][]; c: string; d: boolean; h: string; j: string | null }
export interface MotionRef {
  gloss: string;
  path: string;
  source: "sentence-gloss" | "word";
  duration?: number;
  /** 원래 촬영 문장의 문맥으로 정한 수어사전 의미 번호(동음이의어 판별용) */
  senseId?: number;
  senseCategory?: string;
  /** 국립국어원 사전 영상과 대조한 판정(senses.json). '다름'은 재생하지 않는다. 없으면 아직 대조 안 함 */
  verdict?: "일치" | "애매" | "다름";
}
/** 동작별 뜻 번호·판정 파일(signLanguages의 motionSenses, 지금 데이터 없음): 사람이 사전 영상과 대조해 정한 동작별 뜻 번호와 판정, 같은 단어의 다른 뜻 동작 */
export interface MotionSenses {
  motions: Record<string, { sense_id: number | null; verdict: string }>;
  variants: { gloss: string; id: string; path: string; sense_id: number; verdict: string; duration?: number }[];
}
export interface Lexicon {
  motions: Map<string, MotionRef[]>;
  senses: Map<string, DictEntry[]>;
  nouns: Set<string>;
  predStems: Map<string, string>;
  predLemmas: Set<string>;
}

export type TokenStatus = "playable" | "no_motion" | "unknown";
export interface PlanToken {
  surface: string;
  lemma: string;
  kind: "noun" | "pred" | "number" | "unknown";
  status: TokenStatus;
  motion?: MotionRef;
  sense?: { id: number; category: string; handshape: string; reason: string };
  alternatives?: { id: number; category: string }[];
  note?: string;
}
export interface Correction { from: string; to: string; reason: "filler" | "repeat" | "stutter" | "typo" | "aux" | "synonym" }
export interface SignPlan {
  input: string;
  tokens: PlanToken[];
  order: PlanToken[];
  question: "yesno" | "wh" | null;
  negation: boolean;
  corrections: Correction[];
  confidence: "high" | "medium" | "low";
  needsConfirm: boolean;
  reasons: string[];
  /** 누가 만든 계획인가: 규칙 분석기 / LLM 후보를 규칙·사전으로 검증한 것(llm.ts) */
  source: "rules" | "llm";
  /** LLM 후보를 쓰지 않았거나 고친 이유(검증 기록) */
  llmNotes?: string[];
  /** LLM이 음성 오인식·띄어쓰기·어순을 바로잡은 한국어 문장(화면에 보여 줄 문장). 규칙 분석만 했으면 없음 */
  correctedText?: string;
}

// "가방2"처럼 같은 단어의 변이형 번호만 뗀다. "5" "12"처럼 숫자만 있는 말(지숫자)은 그대로 둔다
export const strip = (w: string) => w.replace(/\s+/g, "").replace(/(\D)\d+$/, "$1");

// ---------------------------------------------------------------- 용언 활용
/** "타다" → {타, 탔, 탄, 탈, 탑} 처럼 활용형의 앞부분(어간 변이형)을 만든다. */
export function predicateStems(lemma: string): string[] {
  if (!lemma.endsWith("다") || lemma.length < 2) return [];
  const S = lemma.slice(0, -1);
  const out = new Set<string>([S]);
  const last = S.at(-1)!;
  const v = jungOf(last);
  const jong = jongOf(last);
  const bright = ["ㅏ", "ㅗ", "ㅑ"].includes(v);
  const forms: (string | null)[] = [];
  if (S.endsWith("하")) forms.push(S.slice(0, -1) + "해", S + "여");
  else if (!jong) {
    const map: Record<string, string> = { "ㅗ": "ㅘ", "ㅜ": "ㅝ", "ㅣ": "ㅕ", "ㅚ": "ㅙ" };
    if (["ㅏ", "ㅓ", "ㅐ", "ㅔ", "ㅕ", "ㅑ"].includes(v)) forms.push(S);
    else if (map[v]) forms.push(setJung(S, map[v]), S + (v === "ㅚ" ? "어" : ""));
    else if (v === "ㅡ") {
      const prev = S.length > 1 ? jungOf(S.at(-2)!) : "";
      forms.push(setJung(S, ["ㅏ", "ㅗ"].includes(prev) ? "ㅏ" : "ㅓ"));
      if (S.endsWith("르") && S.length > 1) { // 르 불규칙: 모르다 → 몰라
        const head = addJong(S.slice(0, -1), "ㄹ");
        if (head) forms.push(head + (["ㅏ", "ㅗ"].includes(prev) ? "라" : "러"));
      }
    } else forms.push(S + "어");
    for (const j of ["ㄴ", "ㄹ", "ㅂ"]) forms.push(addJong(S, j));
  } else {
    forms.push(S + (bright ? "아" : "어"));
    // ㅂ 불규칙: 춥다→추워. 단 돕다·곱다는 '와'(도와, 고와)
    if (jong === "ㅂ") { const d = dropJong(S); if (d) forms.push(d + (S === "돕" || S === "곱" ? "와" : "워"), d + "우"); }
    if (jong === "ㄷ") { const d = dropJong(S); const l = d && addJong(d, "ㄹ"); if (l) forms.push(l + (bright ? "아" : "어"), l); }
    if (jong === "ㅅ") { const d = dropJong(S); if (d) forms.push(d + (bright ? "아" : "어")); }
    // ㅎ 불규칙: 빨갛다→빨개·빨간, 하얗다→하얘. 좋다·놓다·넣다·낳다·닿다·쌓다는 규칙 활용(좋아)
    if (jong === "ㅎ" && !/(좋|놓|넣|낳|닿|쌓)$/.test(S)) {
      const d = dropJong(S);
      if (d) forms.push(setJung(d, v === "ㅑ" ? "ㅒ" : "ㅐ"), addJong(d, "ㄴ"), addJong(d, "ㄹ"));
    }
    if (jong === "ㄹ") { const d = dropJong(S); if (d) { forms.push(d); for (const j of ["ㄴ", "ㅂ"]) forms.push(addJong(d, j)); } }
  }
  for (const f of forms) {
    if (!f) continue;
    out.add(f);
    const past = addJong(f, "ㅆ");
    if (past) out.add(past);
  }
  return [...out];
}

const PARTICLES = new Set(["", "이", "가", "은", "는", "을", "를", "에", "에서", "서", "에선", "에게", "한테", "께", "께서", "도", "만",
  "의", "로", "으로", "와", "과", "랑", "이랑", "하고", "까지", "부터", "처럼", "보다", "요", "이요", "이에요", "예요", "에요", "입니다",
  "이다", "야", "이야", "이나", "나", "라도", "이라도", "마다", "밖에", "에는", "에서는", "으로는", "로는", "에도", "는요", "은요",
  "이지", "지", "인데", "이고", "인가요", "인가", "일까요", "이죠", "죠", "니까", "이니까", "이면", "면", "에서요", "으로요", "로요",
  // 겹조사: '에·에서·으로' 뒤 강조 보조사 '를'("시장에를 갔니"), '에다(가)', '에게서·한테서', 조사+보조사
  "에를", "에서를", "로를", "으로를", "에다", "에다가", "에게서", "한테서", "께서는", "에서도", "까지는", "부터는", "만을", "만은",
  "으로도", "로도", "와는", "과는", "하고는", "이랑은", "랑은"]);
const COMMON_PARTICLE = new Set(["이", "가", "을", "를", "은", "는", "도", "의", "에"]);
// 드리다·드릴: 높임 보조용언("도와드릴까요", "알려드릴게요")은 어미처럼 떼어 낸다
const ENDING_HEAD = /^(다|요|고|서|니|는|은|을|면|으|지|죠|네|나|까|세|시|셔|습|ㅂ|어|아|야|도|게|기|던|든|자|려|러|며|냐|래|군|구|ㄴ|ㄹ|드리|드릴|드려|드립|드렸)/;
const NOUN_VERB = /^(하|해|했|합|한|할|함|하세|되|돼|됐|된|될|됩|나|났|난|날)/;
// 요청·보조 표현: 수어 단어가 아니라 높임·부탁의 말씨(표정·자세로 표현)
const AUX = new Set(["주세요", "줘요", "줘", "주십시오", "주실래요", "주시겠어요", "주실", "주시면", "줄래요", "주세용", "있어요", "있습니까",
  // 띄어 쓴 높임 보조용언("안내해 드릴게요"): 붙여 쓴 꼴은 ENDING_HEAD가 뗀다
  "드릴게요", "드릴게", "드릴까요", "드려요", "드립니다", "드리겠습니다", "드렸어요", "드릴께요",
  // 용언 뒤 의존명사("내리는 거 맞아요", "가는 게 좋아요"): 한국어 문법 장치라 수어 단어로 옮기지 않는다
  "거", "것", "게", "건", "걸"]);
// 동작이 없는 말을 같은 뜻의 수어 단어(동작이 있는 쪽)로 바꾼다.
// ※ 이 표의 일부(오다→오다오다, 요금→돈, 역→곳 등)는 근거를 다시 확인해야 한다
// 도움·구매·구입: 국립국어원 사전에서 '돕다', '사다'와 같은 항목(같은 수어)
// 휴대폰·휴대전화(#4399), 승강기(#10772), 승차권(#2647): 국립국어원 한국수어사전에서 핸드폰·엘리베이터·표와 같은 항목
export const SYNONYMS: Record<string, string> = { "돕다": "도와주다", "도움": "도와주다", "구매": "사다", "구입": "사다", "구매하다": "사다", "구입하다": "사다", "오다": "오다오다", "요금": "돈", "운임": "돈", "역": "곳", "정류장": "곳", "정거장": "곳", "이후": "후", "뒤": "후", "어떻게": "방법",
  "휴대폰": "핸드폰", "휴대전화": "핸드폰", "승강기": "엘리베이터", "승차권": "표" };

function isEnding(rest: string) {
  return rest === "" || (rest.length <= 6 && ENDING_HEAD.test(rest));
}

// ---------------------------------------------------------------- 사전 구성
export function buildLexicon(input: {
  glossItems: Record<string, { id?: string; path: string; duration?: number; context?: string[] }>;
  words?: { korean: string; motion_path: string | null }[];
  dictionary?: DictEntry[];
  motionSenses?: MotionSenses;
}): Lexicon {
  const senses = new Map<string, DictEntry[]>();
  const byId = new Map<number, DictEntry>();
  for (const e of input.dictionary ?? []) {
    byId.set(e.id, e);
    for (const [w] of e.w) {
      const k = strip(w);
      if (k) senses.set(k, [...(senses.get(k) ?? []), e]);
    }
  }
  const lex: Lexicon = { motions: new Map(), senses, nouns: new Set(), predStems: new Map(), predLemmas: new Set() };
  /** 사람이 사전 영상과 대조해 정한 뜻 번호를 동작에 붙인다(자동 추정보다 우선).
   *  사전에서 그 뜻이 다른 표제어로 올라 있으면(예: 자동차 = '승용차' #6956) 이 단어의 뜻 후보에도 넣는다 */
  const applyVerified = (k: string, ref: MotionRef, v: { sense_id: number | null; verdict: string }) => {
    ref.verdict = (["일치", "애매", "다름"].includes(v.verdict) ? v.verdict : undefined) as MotionRef["verdict"];
    const e = v.sense_id != null ? byId.get(v.sense_id) : undefined;
    if (!e) return false;
    ref.senseId = e.id; ref.senseCategory = e.c;
    const list = senses.get(k) ?? [];
    if (!list.some((x) => x.id === e.id)) senses.set(k, [...list, e]);
    return true;
  };
  const add = (g: string, ref: MotionRef, context: string[] = [], verified?: { sense_id: number | null; verdict: string }) => {
    const k = strip(g);
    if (!k) return;
    if (!(verified && applyVerified(k, ref, verified))) {
      const s = chooseSense(k, context, lex, ref.source === "sentence-gloss" ? /교통/ : undefined);
      // 단서도 영역 기본값도 없으면 뜻을 정하지 않는다(재생을 막지 않음)
      if (s.sense && (s.cued || s.domain)) { ref.senseId = s.sense.id; ref.senseCategory = s.sense.category; }
    }
    lex.motions.set(k, [...(lex.motions.get(k) ?? []), ref]);
  };
  for (const [g, it] of Object.entries(input.glossItems)) {
    add(g, { gloss: g, path: it.path, source: "sentence-gloss", duration: it.duration }, (it.context ?? []).map(strip),
      it.id ? input.motionSenses?.motions[it.id] : undefined);
  }
  // 같은 단어의 다른 뜻 동작(예: 눈(신체) v0001 — 기본 '눈' 동작은 눈(날씨))
  for (const v of input.motionSenses?.variants ?? []) {
    add(v.gloss, { gloss: v.gloss, path: v.path, source: "word", duration: v.duration }, [], v);
  }
  for (const w of input.words ?? []) if (w.motion_path && !w.korean.startsWith("#")) add(w.korean, { gloss: w.korean, path: w.motion_path, source: "word" });
  for (const w of new Set([...lex.motions.keys(), ...senses.keys()])) {
    if (w.endsWith("다") && w.length >= 2) {
      lex.predLemmas.add(w);
      for (const s of predicateStems(w)) if (!lex.predStems.has(s) || lex.motions.has(w)) lex.predStems.set(s, w);
    } else lex.nouns.add(w);
  }
  return lex;
}

// ---------------------------------------------------------------- 1. 말버릇 정리
const FILLERS = new Set(["어", "음", "엄", "어어", "음음", "으음", "에", "에에", "아아", "흠", "막", "좀", "이제", "그니까", "그러니까", "뭐지", "저기요"]);
const SOFT_FILLERS = new Set(["그", "저", "뭐"]); // 같은 말이 이어질 때만 군말로 본다

export function normalizeTokens(text: string, corrections: Correction[]): { tokens: string[]; questionMark: boolean } {
  const questionMark = /[?？]/.test(text);
  const raw = text.replace(/[.,!?？~…·"'“”‘’()\[\]{}:;]/g, " ").split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    // "ㅇㅇ" "ㅋㅋ"처럼 자음·모음만 있는 말은 단어가 아니라 군말로 본다(오타 교정으로 엉뚱한 단어가 되지 않게)
    if (FILLERS.has(t) || /^[ㄱ-ㅣ]+$/.test(t)) { corrections.push({ from: t, to: "", reason: "filler" }); continue; }
    const softRun = raw[i + 1] === t || raw[i - 1] === t || SOFT_FILLERS.has(raw[i + 1] ?? "") || (raw[i + 1] ?? "").startsWith(t);
    if (SOFT_FILLERS.has(t) && softRun) { corrections.push({ from: t, to: "", reason: "filler" }); continue; }
    if (out.at(-1) === t) { corrections.push({ from: t, to: "", reason: "repeat" }); continue; }
    out.push(t);
  }
  return { tokens: out, questionMark };
}

// ---------------------------------------------------------------- 2·3. 형태 분석 + 오타 교정
interface Parsed { lemma: string; kind: PlanToken["kind"]; rest: string }

/**
 * 숫자+단위를 동작 목록의 표기로 맞춘다("1호선" → 동작 목록에 '1호'가 있으면 '1호').
 * 맞는 동작이 없으면 그대로 두고, 화면에는 "지숫자 동작 필요"로 표시된다.
 */
export function numberGloss(lemma: string, lex: Pick<Lexicon, "motions">): string {
  const line = lemma.match(/^(\d+)호선$/);
  if (line && lex.motions.has(`${line[1]}호`)) return `${line[1]}호`;
  if (lex.motions.has(lemma)) return lemma;
  // "5번"처럼 단위까지 붙은 지숫자 동작이 없으면 숫자만이라도 보여 준다(지문자 데이터의 숫자 1~12 등)
  const n = lemma.match(/^(\d+)\D+$/);
  return n && lex.motions.has(n[1]) ? n[1] : lemma;
}

function parseExact(tok: string, lex: Lexicon): Parsed | null {
  const num = tok.match(/^(\d+(?:시간|시|분|호선|호|회|사람|원|번|살|개|명|층|월|일)?)(.*)$/);
  if (num && PARTICLES.has(num[2])) return { lemma: numberGloss(num[1], lex), kind: "number", rest: num[2] };
  // "배가 아파요": 사전에 '배가(倍加)'도 있지만 흔한 쓰임은 '배+가'. 짧은 명사+주요 조사 우선(긴 쪽에 동작이 있으면 예외)
  const last = tok.at(-1) ?? "";
  if (tok.length >= 2 && COMMON_PARTICLE.has(last) && lex.nouns.has(tok.slice(0, -1)) && !lex.motions.has(tok)) {
    return { lemma: tok.slice(0, -1), kind: "noun", rest: last };
  }
  let noun: Parsed | null = null;
  let pred: Parsed | null = null;
  let predLen = 0; // 처음 찾은(가장 긴) 용언 어간의 길이
  for (let n = tok.length; n >= 1 && !noun; n--) {
    const p = tok.slice(0, n);
    const rest = tok.slice(n);
    if (lex.nouns.has(p) && (PARTICLES.has(rest) || NOUN_VERB.test(rest))) noun = { lemma: p, kind: "noun", rest };
  }
  // 긴 어간부터 찾되, 동작이 없으면 더 짧은 어간도 본다: "가시면" = '가시다'가 아니라 가다+높임 '-시-'+면
  for (let n = tok.length; n >= 1; n--) {
    const p = tok.slice(0, n);
    const rest = tok.slice(n);
    const lemma = lex.predStems.get(p);
    // '시' 하나로 끝나는 말은 어미가 아니다("다시"를 '달다+시'로 읽지 않게. 높임은 "가시면·가세요"처럼 뒤에 어미가 붙음)
    if (!lemma || !isEnding(rest) || rest === "시") continue;
    // 받침 ㄴ·ㄹ·ㅂ을 붙인 어간(가다 → 간·갈·갑) 뒤에는 '아·어·으'로 시작하는 어미가 오지 않는다("갈아타요"를 가다로 읽지 않게)
    if (/^[아어으]/.test(rest) && ["ㄴ", "ㄹ", "ㅂ"].includes(jongOf(p.at(-1)!)) && !jongOf(lemma.slice(0, -1).at(-1)!)) continue;
    if (!pred) { pred = { lemma, kind: "pred", rest }; predLen = n; }
    if (lex.motions.has(pred.lemma)) break;
    // 사전에 있는 긴 용언이 짧은 용언보다 두 글자 넘게 길면 다른 말이다("갈아타요"를 가다+'아타요'로 읽지 않게)
    if (predLen - n >= 2) break;
    if (lex.motions.has(lemma) && /^(시|셔|세)/.test(rest)) { pred = { lemma, kind: "pred", rest }; break; }
    // "가는 게": 긴 어간 '가늘다'(동작 없음)보다 짧은 어간 '가다'+'-는'(동작 있음)을 쓴다
    if (lex.motions.has(lemma) && !lex.motions.has(pred.lemma) && rest) { pred = { lemma, kind: "pred", rest }; break; }
  }
  if (noun && pred) {
    // "전하기·위해": '전(앞)+하기', '위(신체)+해'가 아니라 사전에 있는 용언 '전하다·위하다'. 명사 동작은 findMotion이 뜻이 같을 때만 빌려 씀
    if (NOUN_VERB.test(noun.rest) && pred.lemma.startsWith(noun.lemma) && lex.senses.has(pred.lemma)) return pred;
    // "가요": 명사(노래)와 용언(가다+요) 모두 가능 → 통째 명사 일치가 아니거나 동작이 용언 쪽에만 있으면 용언
    // 유의어로 동작에 닿는 쪽도 "동작 있음"으로 본다("와요": 명사 '와'가 아니라 오다 → 오다오다)
    const hasMotion = (l: string) => lex.motions.has(l) || (!!SYNONYMS[l] && lex.motions.has(SYNONYMS[l]));
    const nm = hasMotion(noun.lemma), pm = hasMotion(pred.lemma);
    if (pm && !nm) return pred;
    if (nm && !pm) return noun;
    // "와요·와서": 사전 표제어 '와'(와·과, 잇는 말)는 문장에서 홀로 쓰는 명사가 아니므로 오다의 활용형으로 본다.
    // 둘 다 동작이 없을 때 길이로 고르면 '와'가 뽑혀 "눈이 와요"가 '와·과'로 풀렸다
    if (noun.lemma === "와") return pred;
    return noun.lemma.length > pred.lemma.length - 1 && noun.rest === "" && pred.rest !== "" ? pred : noun;
  }
  return noun ?? pred;
}

// 사전이 두 수어를 이어 쓴다고 적은 말(국립국어원 한국수어사전 결합정보: #10132 '반대쪽' = 반대²+곳, #8569 '서울역' = 서울+기차역).
// '반대편'은 사전 표제어가 없어 같은 뜻의 '반대쪽'을 따른다
const SPLIT_WORDS: Record<string, string[]> = { "반대쪽": ["반대", "곳"], "반대편": ["반대", "곳"], "서울역": ["서울", "기차역"] };

function parseSplit(tok: string, lex: Lexicon): Parsed[] | null {
  for (const [w, parts] of Object.entries(SPLIT_WORDS)) {
    const rest = tok.startsWith(w) ? tok.slice(w.length) : null;
    if (rest !== null && (rest === "" || PARTICLES.has(rest)) && parts.every((p) => lex.motions.has(p))) {
      return parts.map((p, i) => ({ lemma: p, kind: "noun" as const, rest: i === parts.length - 1 ? rest : "" }));
    }
  }
  return null;
}

/** 복합명사: "기본요금이" → [기본, 요금] (앞 명사 2음절 이상) */
function parseCompound(tok: string, lex: Lexicon): Parsed[] | null {
  for (let k = tok.length - 1; k >= 2; k--) {
    const head = tok.slice(0, k);
    if (!lex.nouns.has(head)) continue;
    const tail = parseExact(tok.slice(k), lex);
    if (tail && tail.kind === "noun") return [{ lemma: head, kind: "noun", rest: "" }, tail];
  }
  return null;
}

function parseFuzzy(tok: string, lex: Lexicon): Parsed | null {
  // 끝의 조사·어미 후보를 떼어 낸 핵심부를 사전 단어와 자모 거리로 비교
  const cores = new Set([tok]);
  for (let n = tok.length - 1; n >= 1; n--) if (PARTICLES.has(tok.slice(n)) || ENDING_HEAD.test(tok.slice(n))) cores.add(tok.slice(0, n));
  let best: { d: number; lemma: string; kind: "noun" | "pred"; rest: string; motion: boolean } | null = null;
  for (const core of cores) {
    if (core.length < 2) continue;
    const limit = core.length >= 4 ? 2 : 1;
    const rest = tok.slice(core.length);
    const consider = (cand: string, lemma: string, kind: "noun" | "pred") => {
      if (Math.abs(cand.length - core.length) > 1 || !findMotion(lemma, lex)) return;
      const d = jamoDistance(core, cand);
      if (d === 0 || d > limit) return;
      const motion = lex.motions.has(lemma);
      if (!best || d < best.d || (d === best.d && motion && !best.motion)) best = { d, lemma, kind, rest, motion };
    };
    for (const nn of lex.nouns) consider(nn, nn, "noun");
    for (const [stem, lemma] of lex.predStems) consider(stem, lemma, "pred");
  }
  const b = best as { lemma: string; kind: "noun" | "pred"; rest: string } | null;
  return b ? { lemma: b.lemma, kind: b.kind, rest: b.rest } : null;
}

// ---------------------------------------------------------------- 4. 의미 고르기
const CATEGORY_CUES: [RegExp, string[]][] = [
  [/교통/, ["타다", "내리다", "차내리다", "갈아타다", "가다", "오다", "운전", "항구", "바다", "섬", "여행", "출발", "도착", "버스", "지하철", "택시", "기차", "곳", "역"]],
  [/식생활|과일|음식/, ["먹다", "맛있다", "맛없다", "사다", "깎다", "달다", "시다", "과일", "마시다", "요리", "맛", "디저트"]],
  [/신체/, ["아프다", "고프다", "부르다", "다치다", "병원", "약", "통증", "배부르다", "배고프다", "수술", "위쪼이다", "감다", "뜨다", "깜빡이다", "가렵다", "충혈", "안경",
    // 눈·얼굴 색이 변한 상태("눈이 빨개요", "얼굴이 붓다")
    "빨갛다", "붓다", "부시다", "따갑다"]],
  // '많이'는 아무 말이나 꾸미므로 날씨 단서로 쓰지 않는다("눈이 많이 아파요"가 날씨로 가던 문제)
  [/날씨/, ["오다", "내리다", "쌓이다", "춥다", "겨울", "녹다", "하얗다", "그치다", "펑펑"]],
  [/개념 > 수/, ["두", "세", "몇", "숫자", "곱하다", "많다"]],
];

/**
 * 단어별 뜻 단서(국립국어원 사전 번호 → 함께 쓰이면 그 뜻으로 보는 말).
 * 사전 분류만으로 갈리지 않는 경우에 쓴다. 예: '있다' — 장소에 있음(존재·머무르다 #6281, 두 주먹을 내림)과
 * 사전의 '있다'(#8966, 엄지·새끼를 코끝에)가 다른 수어다.
 */
const LEMMA_CUES: Record<string, { id: number; cues: string[]; label?: string }[]> = {
  "있다": [{ id: 6281, label: "장소", cues: ["여기", "저기", "거기", "곳", "안", "밖", "집", "화장실", "역", "학교", "앞", "뒤", "옆", "위", "아래", "엘리베이터", "계단", "어디"] }],
  // '시간'은 두 수어가 같은 분류(개념 > 시간)라 분류로는 못 가른다.
  // 걸리는 길이·늦어짐(#24028, 왼 주먹 손목등에서 검지를 한 바퀴 돌림)과 정해진 시각(#11301, 왼 손바닥에 대고 검지를 돌림).
  "시간": [
    { id: 24028, label: "걸리는 길이", cues: ["지연되다", "지연", "늦다", "늦어지다", "걸리다", "동안", "기다리다", "오래", "길다", "짧다", "한", "두", "세", "몇", "반", "더", "넘다"] },
    { id: 11301, label: "정해진 시각", cues: ["도착", "도착하다", "출발", "출발하다", "막차", "첫차", "언제", "알려주다", "알려받다", "알다", "모르다", "확인", "약속", "급하다", "맞다", "시계", "정하다", "바뀌다"] },
  ],
};

/** 사전 뜻 번호 → 문장에 있어야 그 뜻으로 볼 수 있는 말(국립국어원 사전의 뜻풀이 문맥) */
const SENSE_REQUIRES: Record<number, string[]> = { 8317: ["모자"], 8316: ["맛", "약", "커피", "음식", "먹다", "마시다"] };

/** 분류로 갈리지 않는 말의 뜻 이름(예: 시간 → 걸리는 길이 #24028 / 정해진 시각 #11301). LLM 뜻 힌트 확인용 */
export function senseLabels(lemma: string): { id: number; label: string }[] {
  return (LEMMA_CUES[lemma] ?? []).filter((r) => r.label).map((r) => ({ id: r.id, label: r.label! }));
}

export function chooseSense(lemma: string, context: string[], lex: Pick<Lexicon, "senses">, domain?: RegExp):
  Pick<PlanToken, "sense" | "alternatives"> & { ambiguous: boolean; cued: boolean; domain?: boolean } {
  const all = lex.senses.get(lemma);
  if (!all?.length) return { ambiguous: false, cued: false };
  // 일상생활 수어가 있으면 전문용어 수어는 후보에서 뺀다(교과·학술 용어로 잘못 고르는 것 방지)
  const cands = all.some((e) => e.d) ? all.filter((e) => e.d) : all;
  const scored = cands.map((e) => {
    let score = 0;
    const reasons: string[] = [];
    for (const [, ctx] of e.w.filter(([w]) => strip(w) === lemma)) {
      if (!ctx) continue;
      const cue = ctx.replace(/(의|이|가|을|를|은|는)$/, "");
      if (context.some((c) => c === cue || c.startsWith(cue))) { score += 3; reasons.push(`문맥 '${cue}'`); }
    }
    // 사전이 목적어를 정해 둔 뜻(쓰다 #8317 = '모자를' 쓰다)은 그 말이 없으면 분류 단서를 주지 않는다
    // ("안경을 썼어요"가 '안경'(신체 단서) 때문에 모자를 쓰다로 가던 문제. 사전에 '안경을 쓰다' 뜻은 없음)
    const required = SENSE_REQUIRES[e.id];
    const blocked = !!required && !context.some((c) => required.includes(c));
    for (const [re, cues] of CATEGORY_CUES) {
      if (blocked || !re.test(e.c)) continue;
      const hit = context.find((c) => cues.includes(c));
      if (hit) { score += 2; reasons.push(`'${hit}'와 함께 쓰임`); }
    }
    for (const rule of LEMMA_CUES[lemma] ?? []) {
      if (rule.id !== e.id) continue;
      // 단서가 여러 개면 조금 더 믿는다("도착까지 몇 시간 걸려요": 몇·걸리다 2개 > 도착 1개)
      const hits = context.filter((c) => rule.cues.includes(c));
      if (hits.length) { score += 3 + (hits.length - 1) * 0.5; reasons.push(`'${hits.join("·")}'와 함께 쓰임${rule.label ? `(${rule.label})` : ""}`); }
    }
    if (strip(e.w[0][0]) === lemma && !blocked) score += 0.3;
    // 정해진 목적어가 없는 뜻은 단서가 없을 때 다른 뜻보다 뒤로
    if (blocked) score -= 1;
    // 대화 상황은 주로 교통·길 안내 영역: 단서가 없을 때만 영역 뜻을 약하게 우선
    if (domain?.test(e.c)) score += 1;
    return { e, score, reasons };
  }).sort((a, b) => b.score - a.score);
  const top = scored[0];
  const cued = top.reasons.length > 0;
  return {
    ambiguous: cands.length > 1 && !cued,
    cued,
    domain: !!domain && domain.test(top.e.c),
    sense: { id: top.e.id, category: top.e.c, handshape: top.e.h, reason: top.reasons.join(", ") || (cands.length > 1 ? "문맥 단서 없음" : "단일 의미") },
    alternatives: scored.slice(1).map((s) => ({ id: s.e.id, category: s.e.c })),
  };
}

// ---------------------------------------------------------------- 5. 동작 연결
export function findMotion(lemma: string, lex: Pick<Lexicon, "motions" | "senses">): MotionRef[] | undefined {
  const direct = lex.motions.get(strip(lemma));
  if (direct?.length) return direct;
  // "고장나다·운전하다·추가되다" → 명사 동작(고장·운전·추가)
  const noun = lemma.match(/^(.+?)(나다|하다|되다|시키다)$/)?.[1];
  const m = noun ? lex.motions.get(noun) : undefined;
  if (!m) return undefined;
  // 둘 다 사전에 있는데 큰 분류가 겹치지 않으면 다른 말이다(전하다 '사회생활' ≠ 전 '개념 > 시간')
  const top = (c: string) => c.split(" > ")[0];
  const vs = lex.senses.get(lemma), ns = lex.senses.get(noun!);
  if (vs?.length && ns?.length && !vs.some((v) => ns.some((n) => top(n.c) === top(v.c)))) return undefined;
  return m;
}

// ---------------------------------------------------------------- 6. 어순
const TIME_WORDS = new Set(["오늘", "내일", "어제", "지금", "아침", "점심", "저녁", "밤", "낮", "새벽", "주말", "평일", "이번", "지난", "모레", "요즘"]);
const WH_WORDS = new Set(["무엇", "뭐", "어디", "언제", "누구", "왜", "어떻게", "얼마", "몇", "방법"]);
/**
 * 정도 부사: 수어 단어로 옮기지 않는다. 근거: 국립국어원 「한국수어 문법」(2021) 141쪽
 * "'매우', '너무' 등 정도를 나타낼 때는 어휘보다 비수지표지로 표현하는 것이 자연스럽다".
 * 그 비수지 표지(표정)는 아직 만들지 않았다(미구현).
 */
export const DEGREE_ADVERBS = new Set(["많이", "매우", "너무", "아주", "정말", "진짜", "엄청", "되게", "무척", "몹시", "굉장히"]);
// 부사: 동작 있는 같은 뜻 단어로("조심히 가세요" → 조심 · 가다)
const ADVERB: Record<string, string> = { "조심히": "조심", "조심해서": "조심" };
const PRONOUN: Record<string, string> = { "저": "나", "제": "나", "내": "나", "뭐": "무엇" };
const QUESTION_END = /(까|까요|나요|니|냐|가요|ㄹ까|죠)$/;
/**
 * 문장 끝 문장부호로 가른 문장 종류: 물음표 = 의문문, 마침표 = 평서문.
 * 문장부호가 없으면(브라우저 음성 인식 결과 등) null = 글만으로는 아직 가를 수 없음.
 */
export function sentenceMood(text: string): "question" | "statement" | null {
  const t = text.trim();
  return /[?？]$/.test(t) ? "question" : /[.。]$/.test(t) ? "statement" : null;
}
/** 음절의 받침 번호(0 = 없음, 4 = ㄴ, 17 = ㅂ). 한글 음절이 아니면 -1 */
function jongseong(ch: string): number {
  const c = ch.charCodeAt(0) - 0xac00;
  return c >= 0 && c < 11172 ? c % 28 : -1;
}
/**
 * 의문문에만 쓰는 끝말(어미)로 끝나는가. 문장부호 없이 들어오는 음성 입력에 "?"를 붙일 때만 쓴다.
 * 넣는 것: -까/-까요(갈까요), -ㅂ니까/-습니까(입니까), -냐, -니(가니), -나요(있나요), -ㄴ가요/-는가요/-던가요(괜찮은가요).
 * 넣지 않는 것(평서문에도 쓰임): -가요(학교에 가요), -어요/-세요, -죠, -니까(바쁘니까 = 이유).
 * '-나요'·'-니'는 어간 뒤 어미일 때만: '열이 나요'(나다+요), '어머니'(명사)는 걸리지 않게 사전 분석으로 가른다.
 */
export function endsWithQuestionEnding(text: string, lex?: Lexicon): boolean {
  const w = text.trim().replace(/[\s.,!~…"'”’]+$/, "").split(/\s+/).at(-1) ?? "";
  if (w.length < 2) return false;
  const pre = (suffix: string) => w.at(-suffix.length - 1) ?? "";
  if (/니까요?$/.test(w)) return jongseong(pre(w.endsWith("요") ? "니까요" : "니까")) === 17; // 입니까·있습니까 / 바쁘니까
  if (/(까|까요)$/.test(w)) return true;
  if (/(냐|냐고요?)$/.test(w)) return true;
  if (/(던가요|는가요)$/.test(w)) return true;
  if (/가요$/.test(w)) return jongseong(pre("가요")) === 4;                                      // 괜찮은가요·인가요·큰가요
  if (/(나요|니)$/.test(w)) {
    if (!lex) return w !== "나요";
    const p = parseExact(w, lex);
    return !!p && p.kind === "pred" && /(나요|니)$/.test(p.rest);
  }
  return false;
}

// 내리는 동작이 수어 안에 들어 있는 날씨 표제어(국립국어원 사전 번호): 눈(날씨) #5398
const WEATHER_FALL = new Set([5398]);

/** 날씨 수어 합치기: 눈(날씨, 사전 #5398)은 '손가락을 움직이며 아래로 내린다'까지가 한 수어라
 *  "눈이 와요/내려요"의 '오다·내리다'를 따로 하면 한국어를 그대로 옮긴 꼴이 된다 → 앞 수어에 포함시키고 뺀다.
 *  규칙 분석과 LLM 후보 검사가 같이 쓴다. tokens를 바로 고치고, 뺀 말과 이유를 돌려준다 */
export function mergeWeatherFall(tokens: PlanToken[]): { surface: string; reason: string }[] {
  const out: { surface: string; reason: string }[] = [];
  for (let i = tokens.length - 1; i > 0; i--) {
    const prev = tokens[i - 1], cur = tokens[i];
    if (WEATHER_FALL.has(prev.sense?.id ?? -1) && (cur.lemma === "오다" || cur.lemma === "내리다")) {
      out.push({ surface: cur.surface, reason: `'${prev.lemma}' 수어에 내리는 동작이 들어 있어 '${cur.lemma}'를 따로 하지 않음(사전 #${prev.sense!.id})` });
      tokens.splice(i, 1);
    }
  }
  return out;
}

export function planSentence(text: string, lex: Lexicon): SignPlan {
  const corrections: Correction[] = [];
  const reasons: string[] = [];
  const { tokens: words, questionMark } = normalizeTokens(text, corrections);
  const parsed: { surface: string; p: Parsed | null; typo: boolean }[] = [];
  for (let i = 0; i < words.length; i++) {
    let w = words[i];
    // "한 시간": 사전 #24028 수어 하나가 '한 시간'을 뜻하므로 '한'을 따로 하지 않는다
    if (w === "한" && words[i + 1]?.startsWith("시간")) {
      reasons.push("'한 시간'은 수어 하나(사전 #24028)로 나타냄");
      continue;
    }
    // 더듬은 조각: "택 택시" → 뒤 단어만, "택택시" → "택시"
    if (i + 1 < words.length && words[i + 1].startsWith(w) && w.length < words[i + 1].length && !parseExact(w, lex)) {
      corrections.push({ from: w, to: "", reason: "stutter" });
      continue;
    }
    if (w.length >= 3 && w[0] === w[1] && !parseExact(w, lex) && parseExact(w.slice(1), lex)) {
      corrections.push({ from: w, to: w.slice(1), reason: "stutter" });
      w = w.slice(1);
    }
    // "탈 수 있어요 / 갈 수 없어요": 의존명사 '수'+있다/없다는 수어 '가능/불가능'(국립국어원 사전: 가능 = 할 수 있다)
    const next = words[i + 1] ?? "";
    if (/^수(가|는|도)?$/.test(w) && i > 0 && jongOf(words[i - 1].at(-1)!) === "ㄹ" && /^(있|없)/.test(next)) {
      const lemma = next.startsWith("있") ? "가능" : "불가능";
      corrections.push({ from: `${w} ${next}`, to: lemma, reason: "aux" });
      parsed.push({ surface: `${w} ${next}`, p: { lemma, kind: "pred", rest: "" }, typo: false });
      i++;
      continue;
    }
    // 부탁 보조용언("내려 주세요")은 앞에 용언이 있을 때 뺀다
    if (AUX.has(w) && parsed.at(-1)?.p?.kind === "pred") { corrections.push({ from: w, to: "", reason: "aux" }); continue; }
    // "타고 가시면 됩니다 / 기다리시면 돼요": '-면 되다'는 권유하는 말씨라 수어 단어로 옮기지 않는다
    if ((/^(됩니다|돼요|되요|됩니까|되세요|돼)$/.test(w) && i > 0 && words[i - 1].endsWith("면")) ||
      // "가셔야 해요 / 타셔야 합니다": '-야 하다'(해야 함)도 말씨
      (/^(해요|합니다|해|하죠|돼요|되요|됩니다|돼)$/.test(w) && i > 0 && words[i - 1].endsWith("야"))) {
      corrections.push({ from: w, to: "", reason: "aux" }); continue;
    }
    // "종합운동장 방면으로 가세요": 방향은 수어에서 '가다'의 손 방향으로 나타내므로 따로 옮기지 않는다
    // (사전에 없는 '방향'을 오타로 보고 '방황'으로 바꾸던 문제)
    if (/^(방향|방면|쪽)(으로|으로는|에|에서|은|는|이|가)?$/.test(w) && parsed.length) { corrections.push({ from: w, to: "", reason: "aux" }); continue; }
    if (DEGREE_ADVERBS.has(w)) {
      corrections.push({ from: w, to: "", reason: "aux" });
      reasons.push(`'${w}'는 수어 단어로 옮기지 않음: 정도는 어휘보다 비수지 표지로 나타내는 것이 자연스러움(「한국수어 문법」 2021, 141쪽). 그 표정은 미구현`);
      continue;
    }
    const mapped = PRONOUN[w.replace(/(가|는|도)$/, "")] ?? ADVERB[w];
    if (mapped) { parsed.push({ surface: w, p: { lemma: mapped, kind: "noun", rest: "" }, typo: false }); continue; }
    const split = parseSplit(w, lex);
    if (split) { for (const c of split) parsed.push({ surface: c.lemma, p: c, typo: false }); continue; }
    const exact = parseExact(w, lex);
    // "충전은 여기서 하시면 됩니다": 따로 떨어진 '하다'는 앞 명사(충전)의 동사 꼬리라 수어 단어로 옮기지 않는다
    if (exact?.lemma === "하다" && !lex.motions.has("하다") && parsed.some((x) => x.p?.kind === "noun")) {
      corrections.push({ from: w, to: "", reason: "aux" }); continue;
    }
    if (exact) { parsed.push({ surface: w, p: exact, typo: false }); continue; }
    const compound = parseCompound(w, lex);
    if (compound) { for (const c of compound) parsed.push({ surface: c.lemma, p: c, typo: false }); continue; }
    const fuzzy = parseFuzzy(w, lex);
    if (fuzzy) corrections.push({ from: w, to: fuzzy.lemma, reason: "typo" });
    parsed.push({ surface: w, p: fuzzy, typo: !!fuzzy });
  }
  // 부정: "안 가요" / "가지 않아요" / "못 가요" · "안 돼요"는 수어 '안되다'가 있으면 그것으로
  let negation = false;
  const content: typeof parsed = [];
  for (let i = 0; i < parsed.length; i++) {
    const x = parsed[i];
    if (x.surface === "안" || x.surface === "못") {
      const next = parsed[i + 1];
      if (x.surface === "안" && next?.p?.lemma === "되다" && lex.motions.has("안되다")) {
        content.push({ surface: "안 " + next.surface, p: { lemma: "안되다", kind: "pred", rest: "" }, typo: false });
        i++;
        continue;
      }
      negation = true;
      continue;
    }
    if (x.p?.lemma === "않다" || /^않/.test(x.surface)) { negation = true; continue; }
    content.push(x);
  }
  // 유의어: 동작이 없는 말을 유의어 표(SYNONYMS)의 수어 단어로 바꿈
  for (const x of content) {
    const syn = x.p && SYNONYMS[x.p.lemma];
    if (syn && !findMotion(x.p!.lemma, lex) && findMotion(syn, lex)) {
      corrections.push({ from: x.p!.lemma, to: syn, reason: "synonym" });
      x.p = { ...x.p!, lemma: syn };
    }
  }
  const lemmas = content.map((x) => x.p?.lemma ?? x.surface);
  let ambiguousCount = 0;
  const tokens: PlanToken[] = content.map((x, i) => {
    let r = resolveToken(x.surface, x.p, senseContext(lemmas, i), lex, x.typo);
    // 바로 뒤 말에 단서가 없으면 문장 전체를 단서로 다시 고른다
    if (r.ambiguous && isRepeated(lemmas, i)) r = resolveToken(x.surface, x.p, lemmas.filter((l) => l !== lemmas[i]), lex, x.typo);
    if (r.ambiguous) ambiguousCount++;
    return r.token;
  });
  // 단어 하나만 입력하면 단독 촬영(word) 동작을 우선
  if (tokens.length === 1 && tokens[0].status === "playable") {
    // 뜻이 정해진 동작이면 같은 뜻의 단독 동작만(눈(날씨)를 눈(신체) 단독 동작으로 바꾸지 않도록)
    const sid = tokens[0].motion?.senseId;
    const word = findMotion(tokens[0].lemma, lex)?.find((m) => m.source === "word" && m.verdict !== "다름" && (!sid || m.senseId === sid));
    if (word) tokens[0].motion = word;
  }
  // 날씨 수어 합치기(mergeWeatherFall 설명)
  for (const m of mergeWeatherFall(tokens)) {
    corrections.push({ from: m.surface, to: "", reason: "aux" });
    reasons.push(m.reason);
  }
  const order = orderTokens(tokens, negation, lex);
  const wh = tokens.filter((t) => WH_WORDS.has(t.lemma));
  const lastRest = parsed.at(-1)?.p?.rest ?? parsed.at(-1)?.surface ?? "";
  // 마침표로 끝난 입력은 평서문: 의문사가 들어 있어도(예: 어디인지 몰라요.) 질문 표정을 넣지 않는다
  const question = sentenceMood(text) === "statement" ? null : wh.length ? "wh" : questionMark || QUESTION_END.test(lastRest) ? "yesno" : null;
  if (question === "yesno") reasons.push("의문문: 눈썹 올림 표정은 규칙으로 근사한 것(얼굴 데이터·검수 없음)");

  const typos = corrections.filter((c) => c.reason === "typo").length;
  const unknown = tokens.filter((t) => t.status === "unknown").length;
  if (typos) reasons.push(`오타로 보이는 말 ${typos}개를 사전 단어로 바꿈`);
  if (unknown) reasons.push(`사전에 없는 말 ${unknown}개`);
  if (ambiguousCount) reasons.push(`뜻이 여러 개인데 문맥 단서가 없는 말 ${ambiguousCount}개`);
  const confidence = unknown || !tokens.length ? "low" : typos || ambiguousCount ? "medium" : "high";
  return { input: text, tokens, order, question, negation, corrections, confidence, needsConfirm: confidence !== "high", reasons, source: "rules" };
}

/** 같은 말이 문장에 두 번 이상 나오는가 */
export const isRepeated = (lemmas: string[], i: number) => lemmas.filter((l) => l === lemmas[i]).length > 1;

/**
 * 뜻 고르기 단서로 쓸 말. 같은 말이 여러 번 나오면("눈이 내려서 눈이 아파요") 그 말 바로 뒤에서 다음 같은 말 앞까지를 쓴다
 * (한국어는 서술어가 뒤에 오므로). 뒤에 아무 말도 없으면 앞의 같은 말 뒤부터 그 말 앞까지를 쓴다.
 */
export function senseContext(lemmas: string[], i: number): string[] {
  const me = lemmas[i];
  const others = (arr: string[]) => arr.filter((l) => l !== me);
  if (!isRepeated(lemmas, i)) return others(lemmas);
  const next = lemmas.indexOf(me, i + 1);
  const after = others(lemmas.slice(i + 1, next < 0 ? lemmas.length : next));
  if (after.length) return after;
  const prev = i > 0 ? lemmas.lastIndexOf(me, i - 1) : -1;
  return others(lemmas.slice(prev + 1, i));
}

/**
 * 단어 하나(기본형)를 사전·동작과 맞춰 PlanToken으로 만든다. 규칙 분석과 LLM 후보 검증(llm.ts)이 함께 쓴다.
 * context는 같은 문장의 다른 기본형들(의미 고르기 단서), ambiguous는 문맥 단서 없이 뜻이 여러 개인지 여부다.
 */
export function resolveToken(surface: string, p: { lemma: string; kind: PlanToken["kind"] } | null, context: string[], lex: Lexicon, typo = false):
  { token: PlanToken; ambiguous: boolean } {
  if (!p) return { token: { surface, lemma: surface, kind: "unknown", status: "unknown", note: "사전에 없는 말(고유명사면 지문자 필요)" }, ambiguous: false };
  const { lemma, kind } = p;
  const t: PlanToken = { surface, lemma, kind, status: "no_motion" };
  let ambiguous = false;
  const s = chooseSense(lemma, context, lex);
  const found = findMotion(lemma, lex);
  // 국립국어원 사전과 대조해 '다름'으로 판정된 동작은 재생하지 않는다(표준과 다른 수어를 보여 주지 않음)
  const motions = found?.filter((m) => m.verdict !== "다름");
  let motion = motions?.[0];
  if (found?.length && !motions?.length) t.note = "표준 사전(국립국어원)과 다른 동작이라 재생하지 않음";
  if (s.sense) {
    // 의미가 여러 개인 단어: 문맥 단서가 없으면 보유 동작의 의미(교통 문장 영역)를 기본값으로 따른다
    // 단, 단어 하나만 입력해 문맥이 전혀 없으면 기본값을 쓰지 않고 확인을 요청한다("배" 단독)
    // 예외: 문맥이 전혀 없어도, 보유 동작이 표준 사전과 '일치'로 확인된 뜻이면 그 뜻을 쓴다
    //   ("맞아요" 단독 → 사실·맞다 #11077. 대답으로 쓰는 뜻이고 검증된 동작이 있음. '애매'·'다름' 동작은 해당 없음)
    // 수어온사전 동작은 만들 때 국립국어원 사전 번호(뜻)를 정해 두었으므로, 단어 하나만 넣어도 그 뜻으로 재생한다('애매' 판정은 제외)
    const verifiedAlone = context.length === 0 && (motion?.verdict === "일치" || (!!motion?.senseId && motion.verdict !== "애매"));
    const fallback = !s.cued && (context.length > 0 || verifiedAlone) && motion?.senseId ? lex.senses.get(lemma)?.find((e) => e.id === motion!.senseId) : undefined;
    t.sense = fallback ? { id: fallback.id, category: fallback.c, handshape: fallback.h, reason: context.length ? "보유 동작의 의미(문맥 단서 없음)" : "문맥 없음: 표준 대조 '일치' 동작의 뜻" } : s.sense;
    t.alternatives = s.alternatives?.filter((a) => a.id !== t.sense!.id);
    // 동작은 있는데 그 동작의 뜻이 정해지지 않았다면 어느 뜻이든 같은 동작을 재생하므로 확인하지 않는다
    if (s.ambiguous && !fallback && !(motion && !motion.senseId)) ambiguous = true;
    // 동작이 다른 뜻으로 촬영된 것이면 재생하지 않는다
    // 명사 동작을 빌려 온 용언(운전하다→운전)은 findMotion에서 분류를 이미 맞춰 봤으므로 뜻 번호를 비교하지 않는다
    const borrowed = !lex.motions.has(strip(lemma));
    const same = borrowed ? motion : motions?.find((m) => !m.senseId || m.senseId === t.sense!.id);
    if (motion && !same) t.note = `보유 동작은 다른 뜻(${motion.senseCategory?.split(" > ").at(-1)})이라 재생하지 않음`;
    motion = same;
  }
  if (motion) { t.status = "playable"; t.motion = motion; }
  else if (kind === "number") t.note = "지숫자 동작 필요";
  if (typo) t.note = `오타 교정: ${surface} → ${lemma}`;
  return { token: t, ambiguous };
}

/** 수어 어순: 시간 표현 앞으로, 의문사 뒤로, 부정은 동사 뒤(의문사 앞) */
export function orderTokens(tokens: PlanToken[], negation: boolean, lex: Pick<Lexicon, "motions">): PlanToken[] {
  const time = tokens.filter((t) => isTimeWord(t.lemma));
  const wh = tokens.filter((t) => WH_WORDS.has(t.lemma));
  const order = [...time, ...tokens.filter((t) => !time.includes(t) && !wh.includes(t))];
  if (negation) {
    const neg = lex.motions.get("아니다")?.[0] ?? lex.motions.get("안되다")?.[0];
    order.push({ surface: "(부정)", lemma: neg?.gloss ?? "아니다", kind: "pred", status: neg ? "playable" : "no_motion", motion: neg, note: "부정 표현" });
  }
  return [...order, ...wh];
}

export const isTimeWord = (lemma: string) => TIME_WORDS.has(lemma) || /^\d+(시|분)$/.test(lemma);
export const isWhWord = (lemma: string) => WH_WORDS.has(lemma);

/** 확인 질문·말풍선에 보여 줄 "이렇게 이해했어요" 문장 */
export function describePlan(plan: SignPlan): string {
  return plan.order.map((t) => t.sense && t.alternatives?.length ? `${t.lemma}(${t.sense.category.split(" > ").at(-1)})` : t.lemma).join(" · ")
    + (plan.question === "yesno" ? " ?" : "");
}
