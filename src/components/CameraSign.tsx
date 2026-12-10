"use client";

/**
 * 역방향: 카메라로 찍은 수어 → 글.  (글은 답하기 입력칸으로 넘어가고, 소리는 '읽어주기' 버튼으로 선택해서 듣는다)
 *
 * 흐름: 카메라 프레임 → MediaPipe(손·몸 관절, 브라우저 안에서 처리, 영상은 서버로 가지 않음)
 *       → 몸 기준 특징(features.ts) → 수어 구간 나누기(segmenter.ts) → 견본 비교(classifier.ts) → 단어 → 글
 * 화면 맞추기: 상반신(얼굴·두 어깨)만 보이면 되고, 어깨너비로 거리를 안내하며, 몸이 1초쯤 가만히 있어야 인식을 시작한다(camera.ts).
 * 멀리 서서 손이 작으면 손목 주변을 잘라 키워 손을 다시 찾는다.
 * 견본(templates.json)이 있는 말은 모두 알아본다. 견본이 없으면 찾기·안내만 하고 단어로 바꾸지 않는다. 알아본 말 옆에는 수어온사전 자체 대조 결과를 붙인다
 * (통과면 표시 없음, 아니면 '보류'·'국립국어원 한국수어사전과 다름'·'수어온사전에 없음').
 */
import { useEffect, useRef, useState } from "react";
import type { FaceLandmarker, HandLandmarker, PoseLandmarker } from "@mediapipe/tasks-vision";
import { browHeight, eyeOpen, questionByBrow } from "@/lib/signRecognition/face";
import { assignHands, fingertipExtra, frameFeature, handsRaised, toPx, type Vec3 } from "@/lib/signRecognition/features";
import { framingAdvice, handCropRect, mapTileLandmarks, shoulders, StillnessGate, upperBodyVisible, type CropRect } from "@/lib/signRecognition/camera";
import { SignSegmenter } from "@/lib/signRecognition/segmenter";
import type { Candidate, TemplateSet } from "@/lib/signRecognition/classifier";
import { scenarioLines, type Block, type WorkerOut } from "@/lib/signRecognition/utterance";
import { createRecognizer, type Recognizer } from "@/lib/signRecognition/recognizer";
import { loadTemplates } from "@/lib/signRecognition/signData";
import { lineTextByGlosses, scenarioGlosses, type ScenarioSet } from "@/lib/scenarios";

// 의문사 수어 이름: 이 단어가 있으면 문장 끝에 '?'를 붙인다
const WH_WORDS = new Set(["어디", "어떻게", "무엇", "뭐", "누구", "언제", "왜", "몇", "방법"]);
interface VocabEntry { gloss: string; korean: string; verified: boolean }
/** 수어온사전(public/motions/sueon_dict/index.json) 한 단어: 수어 이름(gloss)과 자체 대조 결과 */
interface DictItem { label: string; source: { gloss: string }; inputs?: string[]; checks: { status?: string } }
type DictStatus = Map<string, string>;
/** 수어 이름 → 수어온사전 상태. 같은 이름이 여러 단어면(눈-1·눈-2) 하나라도 통과면 통과.
 *  수어온사전에 있지만 사람이 사전 영상과 아직 견주지 않은 단어(checks 비어 있음)는 '대조 전'.
 *  카메라 단어 이름은 수어 이름(source.gloss)이나 글 입력 이름(inputs, 예: 감사)과 같을 수 있어 둘 다 넣는다 */
function dictStatusByGloss(items: Record<string, DictItem>): DictStatus {
  const m: DictStatus = new Map();
  for (const it of Object.values(items)) {
    const s = it.checks?.status || "대조 전";
    for (const g of [it.source?.gloss, ...(it.inputs ?? [])]) {
      if (!g || m.get(g) === "통과") continue;
      if (s === "통과" || !m.has(g) || m.get(g) === "대조 전") m.set(g, s);
    }
  }
  return m;
}
/** 알아본 말 옆 표시. 문장 견본('지하철 반대 건너다 가다')은 들어 있는 단어가 모두 통과일 때만 표시 없음 */
function dictMark(word: string, st: DictStatus): string {
  const parts = word.split(" ");
  const ss = parts.map((g) => st.get(g));
  if (ss.every((s) => s === "통과")) return "";
  if (ss.some((s) => s === "다름")) return " (국립국어원 한국수어사전과 다름)";
  if (ss.some((s) => s === "보류")) return " (수어온사전 보류)";
  if (ss.some((s) => s === undefined)) return " (수어온사전에 없음)";
  return " (국립국어원 한국수어사전과 대조 전)";
}
/** 한 말(입력칸으로 보내기 전까지)의 구간 하나. found: 그 구간만 보고 정한 단어(null = 판정 중), gesture: 고개 몸짓, note: 얼굴(눈썹) 판단 */
interface UItem { id: number; found: Candidate[] | null; gesture?: string; note: string }

/** 화면에 보일 글: 대사로 푼 부분은 대사 문장, 하는 중인 대사는 앞부분 단어, 나머지는 단어 판정을 잇는다.
 *  대사 판정이 아직 안 온 뒤쪽 구간은 단어 판정으로 보여 준다 */
function composeText(items: UItem[], blocks: Block[], ask: boolean, toText: (ws: string[], q: boolean) => string): string {
  const valid = blocks.filter((b) => b.to <= items.length);
  const end = valid.length ? valid[valid.length - 1].to : 0;
  const all: Block[] = end < items.length ? [...valid, { kind: "free", from: end, to: items.length }] : valid;
  const parts: string[] = [];
  all.forEach((b, k) => {
    if (b.kind === "line") parts.push(b.text);
    else if (b.kind === "prefix") parts.push(toText(b.glosses, false));
    else {
      const t = toText(items.slice(b.from, b.to).flatMap((x) => (x.found ?? []).map((c) => c.word)), ask && k === all.length - 1);
      if (t) parts.push(t);
    }
  });
  return parts.join(" ");
}

/** 고개 몸짓 이름('네(고개 끄덕임)' 등)인가: 수어 단어가 아니라 몸짓으로 표시한다 */
const isGestureName = (g: string) => g.includes("고개");
/** 알아본 수어를 순서대로 늘어놓는다(통역 화면의 '수어 순서·단어 카드'와 같은 모양으로 보여 주려고).
 *  대사로 푼 부분은 그 대사의 수어 순서, 나머지는 구간마다 정한 단어. 문장 견본 이름('반대 건너다')은 단어로 펼친다 */
function composeSigns(items: UItem[], blocks: Block[]): { name: string; gesture: boolean }[] {
  const valid = blocks.filter((b) => b.to <= items.length);
  const end = valid.length ? valid[valid.length - 1].to : 0;
  const all: Block[] = end < items.length ? [...valid, { kind: "free", from: end, to: items.length }] : valid;
  const out: { name: string; gesture: boolean }[] = [];
  for (const b of all) {
    const names = b.kind === "free" ? items.slice(b.from, b.to).flatMap((x) => (x.found ?? []).map((c) => c.word)) : b.glosses;
    for (const g of names) {
      if (isGestureName(g)) out.push({ name: g, gesture: true });
      else for (const w of g.split(" ")) if (w) out.push({ name: w, gesture: false });
    }
  }
  return out;
}

/** '방금' 줄: 마지막 구간을 무엇으로 봤는지(대사 문맥으로 본 단어 또는 단어 판정)와 차이 값 */
function describeRecent(items: UItem[], blocks: Block[], st: DictStatus): string {
  const i = items.length - 1, it = items[i];
  if (!it) return "";
  if (it.gesture) return `몸짓: ${it.gesture}`;
  const show = (cs: Candidate[]) => cs.map((c) => `${c.word}${dictMark(c.word, st)} (차이 ${c.distance.toFixed(2)})`).join(" · ");
  const b = blocks.find((x) => x.from <= i && i < x.to && x.to <= items.length);
  if (b && b.kind !== "free" && b.groups[i - b.from]?.length) return `${show(b.groups[i - b.from])} · 대사 순서로 봄${it.note}`;
  if (it.found === null) return "판정 중…";
  return it.found.length ? show(it.found) + it.note : "알아보지 못했어요. 다시 해 주세요.";
}

type Phase = "intro" | "loading" | "running" | "denied" | "unsupported" | "error";
const FRAME_MS = 1000 / 15; // 견본과 같은 초당 15장
// 이보다 멀면 '모르겠음'. 정답 거리 중앙값 0.32~0.39(자체 평가) → 여유를 두어 0.6. 견본 데이터가 생기면 다시 측정
const MAX_DISTANCE = 0.6;

// 몸 연결선(MediaPipe Pose 번호): 어깨끼리, 어깨-팔꿈치-손목. 엉덩이는 가까이 찍으면 화면 밖이라 그리지 않는다
const POSE_LINKS: [number, number][] = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16]];
// 손 연결선(MediaPipe Hand 21점): 손목에서 손가락마다
const HAND_LINKS: [number, number][] = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
type Pt = [number, number, number];
/** 영상 위 캔버스에 관절을 그린다. 영상 표시 방식(전체 보기=contain, 꽉 채우기=cover)과 같은 비율로 맞춘다 */
function drawOverlay(cv: HTMLCanvasElement | null, video: HTMLVideoElement, P: Pt[] | null, hands: Pt[][], who: { R: Pt[] | null; L: Pt[] | null },
  dbg?: { crops: CropRect[]; text: string } | null) {
  if (!cv) return;
  const cw = cv.clientWidth, ch = cv.clientHeight, vw = video.videoWidth, vh = video.videoHeight;
  if (!cw || !ch || !vw || !vh) return;
  if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
  const fitAll = video.classList.contains("fit-all");
  const k = fitAll ? Math.min(cw / vw, ch / vh) : Math.max(cw / vw, ch / vh), ox = (cw - vw * k) / 2, oy = (ch - vh * k) / 2;
  const X = (p: Pt) => ox + p[0] * k, Y = (p: Pt) => oy + p[1] * k;
  const g = cv.getContext("2d")!;
  g.clearRect(0, 0, cw, ch);
  g.lineWidth = 3; g.lineCap = "round";
  if (P) {
    g.strokeStyle = "#38bdf8";
    for (const [a, b] of POSE_LINKS) { g.beginPath(); g.moveTo(X(P[a]), Y(P[a])); g.lineTo(X(P[b]), Y(P[b])); g.stroke(); }
    g.fillStyle = "#38bdf8"; g.beginPath(); g.arc(X(P[0]), Y(P[0]), 5, 0, 7); g.fill();
  }
  for (const hd of hands) {
    const color = hd === who.R ? "#fb923c" : hd === who.L ? "#4ade80" : "#e5e7eb";
    g.strokeStyle = color; g.fillStyle = color;
    for (const [a, b] of HAND_LINKS) { g.beginPath(); g.moveTo(X(hd[a]), Y(hd[a])); g.lineTo(X(hd[b]), Y(hd[b])); g.stroke(); }
    for (const p of hd) { g.beginPath(); g.arc(X(p), Y(p), 3, 0, 7); g.fill(); }
  }
  // 개발 전용(?debug): 잘라 키운 손목 칸과 거리·흔들림 숫자
  if (dbg) {
    g.strokeStyle = "#facc15"; g.lineWidth = 2;
    for (const r of dbg.crops) g.strokeRect(ox + r.x * k, oy + r.y * k, r.size * k, r.size * k);
    // 위쪽 배지 아래에 쓴다(아래쪽은 사용자 안내 문구 자리)
    g.fillStyle = "rgba(0,0,0,.6)"; g.fillRect(0, 36, cw, 20);
    g.fillStyle = "#facc15"; g.font = "12px monospace"; g.fillText(dbg.text, 6, 50);
  }
}

export default function CameraSign({ basePath, onText }: { basePath: string; onText: (text: string) => void }) {
  const [phase, setPhase] = useState<Phase>("intro");
  const [message, setMessage] = useState("");
  const [signing, setSigning] = useState(false);
  // 한 말의 구간 목록과, 그 목록 전체를 문장표와 맞춘 글 조각(계산은 웹 워커에서: recognizer.ts)
  const [items, setItems] = useState<UItem[]>([]);
  const [blocks, setBlocks] = useState<Block[]>([]);
  const itemsRef = useRef<UItem[]>([]);
  const recogRef = useRef<Recognizer | null>(null);
  const dictStatusRef = useRef<DictStatus>(new Map());
  const setItemList = (xs: UItem[]) => { itemsRef.current = xs; setItems(xs); };
  // 계산 쪽에 구간을 넣고 목록에도 더한다(판정 결과는 나중에 온다)
  const idRef = useRef(0);
  const gestureAtRef = useRef(0);
  const addItem = (it: Omit<UItem, "id">, push: Parameters<Recognizer["push"]>[1] | null, startedAt = performance.now()) => {
    const xs = itemsRef.current;
    // 같은 고개 몸짓이 이어서 또 잡히면 한 번만 넣는다('네 네' 방지)
    if (it.gesture && xs[xs.length - 1]?.gesture === it.gesture) return;
    // 고개 몸짓만 남아 있고 3초 넘게 지난 뒤 손 수어가 시작되면, 그 몸짓은 앞 대화에 대한 반응으로 보고 새 말에 붙이지 않는다
    if (!it.gesture && xs.length && xs.every((x) => x.gesture) && startedAt - gestureAtRef.current > 3000) { itemsRef.current = []; setBlocks([]); recogRef.current?.clear(); }
    if (it.gesture) gestureAtRef.current = performance.now();
    const id = ++idRef.current;
    setItemList([...itemsRef.current, { ...it, id }]);
    if (push) recogRef.current?.push(id, push);
  };
  const clearUtterance = () => { setItemList([]); setBlocks([]); recogRef.current?.clear(); setLast(""); setAsk(false); };
  // 입력칸으로 보낸 말의 글과 수어 순서: 보낸 뒤에도 다음 수어를 시작하기 전까지 단어 카드로 남겨 보여 준다
  const [sent, setSent] = useState<{ text: string; signs: { name: string; gesture: boolean }[] } | null>(null);
  // 계산 쪽에서 온 결과. 지우기와 엇갈려 지금 목록과 맞지 않는 옛 결과는 버린다
  const onRecog = (m: WorkerOut) => {
    const dbg = process.env.NODE_ENV !== "production" ? (window as unknown as { __CAMSIGN__?: Record<string, unknown> }).__CAMSIGN__ : undefined;
    if (m.type === "decode") {
      const xs = itemsRef.current;
      if (m.size !== xs.length || m.lastId !== (xs[xs.length - 1]?.id ?? null)) return;
      setBlocks(m.blocks);
      if (dbg) ((dbg.decodes ??= []) as unknown[]).push({ size: m.size, ms: Math.round(m.ms), blocks: m.blocks.map((b) => (b.kind === "free" ? `단어 ${b.from}-${b.to}` : `${b.kind === "line" ? "대사" : "앞부분"} ${b.from}-${b.to} ${b.text} 평균 ${b.mean.toFixed(2)}`)) });
    } else if (m.type === "words") {
      if (dbg) { dbg.pending = Math.max(0, ((dbg.pending as number) ?? 0) - 1); ((dbg.wordsMs ??= []) as number[]).push(Math.round(m.ms)); }
      if (!itemsRef.current.some((x) => x.id === m.id)) return;
      setItemList(itemsRef.current.map((x) => (x.id === m.id ? { ...x, found: m.result.found } : x)));
    } else if (m.type === "ready") {
      if (dbg) dbg.recognizer = m.where;
    } else if (m.type === "error") {
      if (dbg) { dbg.pending = 0; dbg.error = m.message; }
      // 판정 중으로 남은 구간을 풀어 준다(안 그러면 보내기 버튼이 계속 꺼져 있다)
      setItemList(itemsRef.current.map((x) => (x.found === null ? { ...x, found: [] } : x)));
      setLast(`인식 계산에 문제가 생겼어요. 카메라를 껐다 켜 주세요. (${m.message})`);
    }
  };
  const [last, setLast] = useState<string>("");
  // 마지막 수어 구간에서 눈썹이 올라갔는가(의문문 표지). 얼굴 모델 파일이 있을 때만 판단한다
  const [ask, setAsk] = useState(false);
  // 마지막으로 알아본 말의 다른 후보(2·3순위). 단어가 많아 1순위가 틀릴 수 있어 눌러서 바꿀 수 있게 한다
  // 처음에는 상대(농인)를 찍는 뒤쪽 카메라. 노트북처럼 카메라가 하나뿐이면 브라우저가 있는 카메라를 쓴다
  const [facing, setFacing] = useState<"user" | "environment">("environment");
  // 앞(셀카) 카메라면 거울처럼 좌우를 뒤집어 보여 준다. 기기가 알려 주는 방향(facingMode)·이름으로 정한다
  const [mirror, setMirror] = useState(false);
  // 거리 안내(어깨너비 ÷ 화면 너비): 좋아요 / 조금 뒤로 / 조금 앞으로. 사람이 안 보이면 빈 값
  const [framing, setFraming] = useState<"" | "ok" | "back" | "forward">("");
  // 몸이 1초쯤 가만히 있어야 인식 시작(자리를 옮기는 움직임을 수어로 잘못 알아보지 않게)
  const [ready, setReady] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  // 관절 선 그리기(영상 위): 몸(어깨·팔·얼굴)과 두 손 좌표를 실시간으로 보여 줘서 무엇을 인식하는지 눈으로 확인
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // 지금 왜 '대기'인지 알려 주는 안내(몸이 안 보임 / 손이 안 보임 / 손을 올려야 함)
  const [hint, setHint] = useState("");
  // 화면 보기: 전체(카메라에 찍히는 범위를 자르지 않고 다 보여 줌 = 축소) / 꽉 채우기(가운데를 크게)
  const [fitAll, setFitAll] = useState(true);
  // 카메라 확대·축소(기기가 지원할 때만): 시작은 가장 넓게. 가까이 마주 선 상대의 상반신과 두 손이 다 들어오게
  const [zoom, setZoom] = useState<{ min: number; max: number; step: number; value: number } | null>(null);
  const changeZoom = (dir: 1 | -1) => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !zoom) return;
    const step = Math.max(zoom.step, (zoom.max - zoom.min) / 8);
    const value = Math.min(zoom.max, Math.max(zoom.min, zoom.value + dir * step));
    track.applyConstraints({ advanced: [{ zoom: value } as MediaTrackConstraintSet] }).then(() => setZoom({ ...zoom, value })).catch(() => {});
  };
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef(0);
  const stopRef = useRef(false);
  // 지금 켜져 있는 모델들을 닫는 함수(끄기·카메라 전환 때 stop()이 부른다)
  const closeRef = useRef<(() => void) | null>(null);

  useEffect(() => () => stop(), []); // eslint-disable-line react-hooks/exhaustive-deps
  // 먼저 시험해 볼 말: 수어온사전에서 자체 대조를 통과했고 카메라 견본이 있는 단어.
  // (견본이 있는 다른 말도 알아보지만, 옆에 대조 결과를 붙여 구분한다)
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => {
    // 견본은 여기서 미리 받아 기억해 둔다(카메라를 켜거나 바꿀 때 다시 받지 않는다: signData.ts)
    Promise.all([
      loadTemplates(`${basePath}/templates.json`).then((r) => r.set),
      fetch("/motions/sueon_dict/index.json").then((r) => (r.ok ? r.json() : null)),
    ]).then(([tpl, dict]: [TemplateSet | null, { items: Record<string, DictItem> } | null]) => {
      if (!tpl || !dict) return;
      const seen = new Set<string>(), out: string[] = [];
      for (const it of Object.values(dict.items)) {
        const g = it.source?.gloss;
        if (it.checks?.status !== "통과" || !g || !tpl.words[g] || seen.has(g)) continue;
        seen.add(g); out.push(g);
      }
      setKnown(out);
    }).catch(() => {});
  }, [basePath]);
  const knownList = known.length ? <p className="camsign-known">먼저 시험해 볼 말(수어온사전 대조 통과): {known.join(" · ")}</p> : null;

  // 카메라 시작 번호: 켜기·바꾸기·끄기 때마다 올린다. 앞서 시작한 준비·화면 처리는 자기 번호가 지금 번호와 다르면 스스로 그만둔다
  // (바꾸기를 누른 뒤에도 옛 처리가 남아 판정기 없이 구간을 잡는 일을 막는다)
  const genRef = useRef(0);

  /** keepCamera: 카메라와 화면은 그대로 두고 인식 모델·판정기만 닫는다(모델 오류로 다시 시작할 때. 휴대폰은 카메라를 닫자마자 다시 열면 화면이 안 올 때가 있다) */
  function stop(keepCamera = false) {
    genRef.current++;
    stopRef.current = true;
    cancelAnimationFrame(rafRef.current);
    if (!keepCamera) {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      // 끝난 카메라를 화면 요소가 붙들고 있지 않게 한다
      const v = videoRef.current;
      if (v?.srcObject) { v.pause(); v.srcObject = null; }
    }
    closeRef.current?.();
    recogRef.current?.close();
    recogRef.current = null;
  }

  // 화면 처리가 멈췄을 때 스스로 다시 시작한 횟수(연달아 두 번까지만. 잘 돌면 0으로 되돌린다)
  const reviveRef = useRef(0);
  // 그래픽 장치(GPU)로 돌리던 모델이 프레임 처리 중 오류를 낸 기기에서는, 이 화면을 닫을 때까지 모델을 CPU로만 만든다
  // (일부 휴대폰은 GPU 계산이 손·몸을 찾는 순간 오류를 내고, 한 번 오류가 난 모델은 다시 쓰지 못한다)
  const cpuOnlyRef = useRef(false);
  // 오류 글에 어느 모델인지 적혀 있으면 그 모델만 CPU로 바꾼다(나머지는 빠른 GPU 그대로). 이름: hand·handCrop·pose·face
  const cpuNamesRef = useRef(new Set<string>());
  // 얼굴 모델이 CPU에서도 오류를 내면 얼굴(눈썹) 보기를 끄고 손·몸만으로 인식한다(모델 파일이 없을 때와 같은 동작)
  const faceOffRef = useRef(false);

  async function start(face = facing, revived = false, keepCamera = false) {
    if (!revived) reviveRef.current = 0; // 사람이 누른 시작이면 다시 시작 횟수를 처음부터 센다
    // 개발·자동 시험 전용: ?camtest=<영상 주소> 이면 카메라 대신 그 영상을 넣는다(사람 없이 전체 흐름 시험)
    const camtest = process.env.NODE_ENV !== "production" ? new URLSearchParams(window.location.search).get("camtest") : null;
    if (!camtest && (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)) {
      setPhase("unsupported");
      setMessage(window.isSecureContext ? "이 브라우저는 카메라를 지원하지 않습니다." : "카메라는 https 주소에서만 쓸 수 있어요.");
      return;
    }
    // 개발 전용 ?camcpu: 처음부터 CPU 방식으로 돌려 본다(GPU 오류 뒤 바뀌는 방식의 인식 결과 시험)
    if (process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).has("camcpu")) cpuOnlyRef.current = true;
    // 모델 오류로 다시 시작할 때는 살아 있는 카메라를 그대로 쓴다(닫았다 다시 열지 않는다)
    const kept = revived && keepCamera && !camtest && streamRef.current?.getVideoTracks()[0]?.readyState === "live" ? streamRef.current : null;
    stop(!!kept); stopRef.current = false;
    const gen = genRef.current;
    /** 이 시작이 끝났는가: 끄기를 눌렀거나, 뒤에 다른 시작(카메라 바꾸기)이 생겼다 */
    const dead = () => stopRef.current || gen !== genRef.current;
    setPhase("loading"); setMessage("카메라와 인식 모델을 준비하고 있어요…");
    try {
      const video = videoRef.current!;
      if (camtest) {
        // 메모리(blob)에 올려야 구간 요청을 지원하지 않는 서버의 영상도 위치를 옮길 수 있다(1/15초씩 처리용)
        video.src = URL.createObjectURL(await (await fetch(camtest)).blob());
        video.muted = true;
        setMirror(false);
      } else if (!kept) {
        // 카메라를 닫은 직후 다시 열 때는 잠깐 기다린다(휴대폰이 카메라를 놓아주는 시간)
        if (revived) { await new Promise((r) => setTimeout(r, 500)); if (dead()) return; }
        // 해상도는 1280×720을 바란다(멀리 선 사람의 손을 잘라 키울 때 화질이 남게). 기기가 못 하면 브라우저가 낮춘다
        const size = { width: { ideal: 1280 }, height: { ideal: 720 } };
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: face, ...size }, audio: false });
        // 허용을 기다리는 사이에 다른 시작이 생겼으면 방금 연 카메라만 닫고 그만둔다
        if (gen !== genRef.current) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        video.srcObject = stream;
        setZoom(null);
        const track = stream.getVideoTracks()[0];
        const settings = track.getSettings?.() ?? {};
        const label = track.label ?? "";
        setMirror(settings.facingMode ? settings.facingMode === "user" : /front|전면|user|facetime/i.test(label));
        const zc = (track.getCapabilities?.() as { zoom?: { min: number; max: number; step: number } } | undefined)?.zoom;
        if (zc && zc.max > zc.min) {
          await track.applyConstraints({ advanced: [{ zoom: zc.min } as MediaTrackConstraintSet] }).catch(() => {});
          setZoom({ min: zc.min, max: zc.max, step: zc.step || 0.1, value: zc.min });
        }
      }
      // 개발 전용 ?camtpl=: 다른 견본 파일(시험할 촬영을 뺀 것)로 바꿔 '처음 보는 촬영' 조건으로 시험한다
      const camtpl = process.env.NODE_ENV !== "production" ? new URLSearchParams(window.location.search).get("camtpl") : null;
      // 견본은 한 번 받으면 기억해 둔 것을 쓴다(카메라를 바꿀 때 다시 받다가 못 받는 일이 없게). 못 받으면 몇 번 더 시도한다
      const [vision, tpl, vocabRes, dictRes, scenRes] = await Promise.all([
        import("@mediapipe/tasks-vision"),
        loadTemplates(camtpl && camtpl.startsWith("/_check/") ? camtpl : `${basePath}/templates.json`),
        fetch(`${basePath}/vocabulary.json`).catch(() => null),
        fetch("/motions/sueon_dict/index.json").catch(() => null),
        fetch("/scenarios/ksl/scenarios.json").catch(() => null),
      ]);
      if (dead()) return; // 받는 사이에 꺼졌거나 다른 시작이 생김(카메라는 stop()이 이미 닫았다)
      // 단어 견본 파일(templates.json)을 끝내 못 받으면 단어 인식은 하지 않고, 몸·손 찾기와 자리 안내만 한다.
      // 견본이 없어도 몸·손 찾기, 거리 안내, '자리 잡는 중' 판단은 그대로 돌린다(단어로 바꾸는 단계만 쉰다)
      const set: TemplateSet | null = tpl.set;
      const vocab = vocabRes?.ok ? ((await vocabRes.json()).entries as VocabEntry[]) : [];
      // 견본이 있는 말은 모두 알아본다. 옆에는 수어온사전 자체 대조 결과를 붙인다(dictMark)
      const dictStatus = dictRes?.ok ? dictStatusByGloss(((await dictRes.json()) as { items: Record<string, DictItem> }).items) : new Map<string, string>();
      dictStatusRef.current = dictStatus;
      // 시나리오 줄: 인식된 수어 순서가 어떤 줄의 수어 순서와 같으면 그 줄의 한국어 문장으로 보여 준다(정방향과 같은 문장)
      let scen: ScenarioSet | null = null;
      try { scen = scenRes?.ok ? ((await scenRes.json()) as ScenarioSet) : null; } catch { /* 시나리오 표가 없어도 단어 인식은 그대로 */ }
      const all = set ? Object.keys(set.words) : [];
      const korean = new Map(vocab.map((v) => [v.gloss, v.korean]));
      const isVerified = new Set(vocab.filter((v) => v.verified).map((v) => v.gloss));
      // 손을 내리지 않고 이어 한 여러 단어 나누기는 계산이 많아 후보를 줄인다:
      // 검증된 말·한국어 표현이 있는 말·문장 견본 + 시나리오 줄에 쓰인 말(빠지면 대사를 이어서 했을 때 그 단어를 못 나눈다)
      const inScenario = scen ? scenarioGlosses(scen) : new Set<string>();
      const splitVocab = all.filter((g) => isVerified.has(g) || korean.has(g) || g.includes(" ") || inScenario.has(g));
      setItemList([]); setBlocks([]); // 지난 말은 비우고 시작
      const fileset = await vision.FilesetResolver.forVisionTasks("/mediapipe/wasm");
      const delegates: Record<string, string> = {}; // 개발 기록용: 모델마다 GPU로 만들어졌는지
      // 안드로이드 휴대폰은 얼굴 모델을 처음부터 CPU로 만든다: 일부 휴대폰 그래픽 칩에서 얼굴 모델의 GPU 계산이
      // 숫자가 아닌 값(NaN)을 내고 죽는다(화면 글 "ROI contains NaN values"). 처음부터 CPU면 오류도 다시 시작도 없다
      if (/Android/i.test(navigator.userAgent)) cpuNamesRef.current.add("face");
      const make = async <T,>(fn: (delegate: "GPU" | "CPU") => Promise<T>, name = "") => {
        if (cpuOnlyRef.current || cpuNamesRef.current.has(name)) { delegates[name] = "CPU"; return fn("CPU"); }
        try { const r = await fn("GPU"); delegates[name] = "GPU"; return r; } catch { delegates[name] = "CPU"; return fn("CPU"); }
      };
      // 손 찾기는 기준을 조금 낮춘다(먼 거리·어두운 옷 앞의 손도 잡게). 일부 휴대폰에서 GPU로 몸과 손을 같이 돌리면
      // 손이 하나도 안 잡히는 경우가 있어, 몸은 보이는데 손이 계속 안 잡히면 손 찾기를 CPU로 바꿔 다시 만든다
      const handOptions = (delegate: "GPU" | "CPU") => ({
        baseOptions: { modelAssetPath: "/models/mediapipe/hand_landmarker.task", delegate }, runningMode: "VIDEO" as const, numHands: 2,
        minHandDetectionConfidence: 0.3, minHandPresenceConfidence: 0.3, minTrackingConfidence: 0.3,
      });
      let hand: HandLandmarker = await make((delegate) => vision.HandLandmarker.createFromOptions(fileset, handOptions(delegate)), "hand");
      let handOnCpu = cpuOnlyRef.current || cpuNamesRef.current.has("hand"), bodyNoHand = 0, swapping = false;
      // 손목 주변 잘라 키우기용 손 찾기(한 장씩 따로 보는 방식). 멀리 서서 손이 작게 찍혀도 잡게 한다.
      // 오프라인 실험(사전 영상 20개)에서 전체 화면만 볼 때보다 손 찾는 비율이 올라 넣었다. 만들지 못하면 전체 화면만 쓴다
      const handCrop: HandLandmarker | null = await make((delegate) => vision.HandLandmarker.createFromOptions(fileset, {
        ...handOptions(delegate), runningMode: "IMAGE" as const, numHands: 1,
      }), "handCrop").catch(() => null);
      const CROP_PX = 256;
      const cropCanvas = document.createElement("canvas"); cropCanvas.width = cropCanvas.height = CROP_PX;
      const cropCtx = cropCanvas.getContext("2d");
      const pose: PoseLandmarker = await make((delegate) => vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: "/models/mediapipe/pose_landmarker_lite.task", delegate }, runningMode: "VIDEO",
      }), "pose");
      // 모델을 만드는 사이에 꺼졌거나 다른 시작이 생겼으면, 방금 만든 모델만 닫고 그만둔다
      const closeMine = (ms: ({ close(): void } | null)[]) => { for (const m of ms) { try { m?.close(); } catch { /* 이미 닫힘 */ } } };
      if (dead()) { closeMine([hand, handCrop, pose]); return; }
      // 한 번만 닫는다. 실제 카메라에서는 stop()이 화면 갱신 예약을 취소해 아래 loop가 다시 돌지 않으므로 stop()에서도 부른다
      const closeAll = () => {
        if (closeRef.current !== closeAll) return;
        closeRef.current = null;
        for (const m of [hand, handCrop, pose, faceLm]) { try { m?.close(); } catch { /* 이미 닫힘 */ } }
      };
      closeRef.current = closeAll;
      const gate = new StillnessGate();
      const debugView = process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).has("debug");
      // 얼굴(의문문 표지 = 눈썹 올림). 모델 파일이 없으면 얼굴은 보지 않고 손·몸만으로 인식한다
      const FACE_MODEL = "/models/mediapipe/face_landmarker.task";
      let faceLm: FaceLandmarker | null = null;
      if (!faceOffRef.current && await fetch(FACE_MODEL, { method: "HEAD" }).then((r) => r.ok).catch(() => false)) {
        faceLm = await make((delegate) => vision.FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: FACE_MODEL, delegate }, runningMode: "VIDEO", numFaces: 1,
        }), "face").catch(() => null);
      }
      if (dead()) { closeMine([hand, handCrop, pose, faceLm]); return; }
      // 손을 내린 동안(기준 자세)의 눈썹 높이 최근 15장(1초), 수어 구간 동안의 눈썹 높이
      const restBrow: number[] = [], signBrow: number[] = [];
      // 얼굴 모델은 가까운 얼굴용이라, 몸 전체가 나오는 화면에서는 얼굴이 작아 못 찾는다 → 코 주변(어깨너비 크기)만 잘라 키워서 본다
      const FACE_PX = 256;
      const faceCanvas = document.createElement("canvas"); faceCanvas.width = faceCanvas.height = FACE_PX;
      const faceCtx = faceCanvas.getContext("2d");
      // 인식된 단어 → 글: 단어마다 정해 둔 한국어 표현을 잇는다(문장 다듬기는 사람이 입력칸에서 확인·수정).
      // 처리를 시작하기 전에 정해야 첫 인식부터 한국어로 보인다
      // 줄의 수어 순서 + 같은 줄로 알아들을 다른 순서(맥락으로 알 수 있어 아바타는 빼는 '지하철'을 넣어 한 경우 등)
      const lineByGlosses = scen ? lineTextByGlosses(scen) : new Map<string, string>();
      korean.set("아니요(고개 젓기)", "아니요"); korean.set("네(고개 끄덕임)", "네");
      wordsToTextRef.current = (ws: string[], question: boolean) => {
        // 한 단어씩 손을 내렸다 올린 경우에도 문장 견본 이름('지하철 반대 건너다 가다')은 여러 단어로 펼쳐서 비교
        const flat = ws.flatMap((g) => g.split(" "));
        // 시나리오 줄과 같으면 그 줄의 문장(문장부호 포함)을 그대로 쓴다. 아니면 단어를 잇고, 얼굴이 의문이면 '?'
        const line = lineByGlosses.get(flat.join(" ")) ?? lineByGlosses.get(ws.join(" "));
        if (line) return line;
        const joined = ws.map((g) => korean.get(g) ?? g).join(" ");
        // 의문사(어디·어떻게 등)가 있으면 눈썹을 못 읽어도 질문으로 본다(「한국수어 문법」 2021, 174쪽: 의문사는 문장 끝)
        const wh = flat.some((g) => WH_WORDS.has(g));
        return joined && (question || wh) && !/[?？]$/.test(joined) ? `${joined}?` : joined;
      };
      const seg = new SignSegmenter();
      // 고개 몸짓(아니요=좌우로 젓기, 네=끄덕임): 손을 내린 동안 코 위치를 어깨너비 단위로 1.5초 모아 왕복 횟수를 센다
      const headBuf: { t: number; x: number; y: number }[] = [];
      let lastHeadGesture = 0;
      const turns = (v: number[]) => { let n = 0, dir = 0; for (let i = 1; i < v.length; i++) { const d = v[i] - v[i - 1]; if (Math.abs(d) < 0.01) continue; const s1 = Math.sign(d); if (dir && s1 !== dir) n++; dir = s1; } return n; };
      setPhase("running");
      setMessage(set ? "자리를 잡고 1초쯤 가만히 서면 인식을 시작해요. 손을 올려 수어를 하고, 한 단어가 끝나면 손을 내려 주세요."
        : `단어 견본 파일을 받지 못했어요(${tpl.reason}). 페이지를 새로 고친 뒤 카메라를 다시 켜 주세요. 지금은 몸·손 찾기와 자리 안내만 됩니다.`);
      const debug: Record<string, unknown> | null = process.env.NODE_ENV !== "production"
        ? ((window as unknown as { __CAMSIGN__?: Record<string, unknown> }).__CAMSIGN__ = { frames: 0, feats: 0, segments: 0, ms: 0, pending: 0, delegates }) : null;
      // 구간 판정 계산(웹 워커). 견본이 없으면 만들지 않는다(몸짓만 글로 바꾼다). ?noworker(개발 전용): 워커 없이 화면 쪽에서 계산
      const forceLocal = !!debug && new URLSearchParams(window.location.search).has("noworker");
      const recog = set ? createRecognizer({ set, lines: scen ? scenarioLines(scen) : [], all, splitVocab, maxDistance: MAX_DISTANCE }, onRecog, { forceLocal }) : null;
      recogRef.current = recog;
      /** 한 프레임 처리: 관절 → 특징 → 구간 → (구간이 끝나면) 견본 비교. end=true면 진행 중인 구간을 마무리 */
      let lastStepTs = -Infinity;
      const step = (now0: number, end = false) => {
        // 모델(VIDEO 방식)은 시각이 늘 커져야 한다: 화면 새로 고침 시각과 직접 잰 시각이 섞여도 거꾸로 가지 않게
        const now = Math.max(now0, lastStepTs + 1);
        lastStepTs = now;
        const t0 = performance.now();
        const w = video.videoWidth, h = video.videoHeight;
        // 개발 전용: 프레임 한 장에서 모델마다 걸린 시간(느린 기기에서 무엇을 줄일지 보려고)
        const part = debug ? ((debug.part ??= { pose: 0, hand: 0, crop: 0, face: 0, n: 0 }) as Record<string, number>) : null;
        let tp = performance.now();
        const lap = (k: string) => { if (part) { const x = performance.now(); part[k] += x - tp; tp = x; } };
        const pr = pose.detectForVideo(video, now);
        lap("pose");
        const hr = hand.detectForVideo(video, now);
        lap("hand");
        if (part) part.n++;
        if (!handOnCpu && !swapping) {
          // 손목이 화면 안에 또렷이 보이는데도 손을 못 찾는 프레임만 센다(손을 내려 화면 밖에 둔 채 서 있는 것은 세지 않는다)
          const lm0 = pr.landmarks[0];
          const wristSeen = !!lm0 && [15, 16].some((i) => lm0[i] && lm0[i].x > 0.05 && lm0[i].x < 0.95 && lm0[i].y > 0.05 && lm0[i].y < 0.95 && (lm0[i].visibility ?? 1) > 0.5);
          bodyNoHand = hr.landmarks.length ? -1e9 : wristSeen ? bodyNoHand + 1 : bodyNoHand;
          if (bodyNoHand > 60) {
            swapping = true;
            vision.HandLandmarker.createFromOptions(fileset, handOptions("CPU")).then((h) => { if (dead()) { h.close(); return; } hand.close(); hand = h; handOnCpu = true; }).catch(() => {}).finally(() => { swapping = false; });
          }
        }
        // 몸: 상반신(코·두 어깨)만 화면 안에 보이면 된다. 엉덩이는 가까이 서면 화면 밖이라 보지 않는다
        const rawPose = pr.landmarks[0];
        const bodyOk = upperBodyVisible(rawPose);
        const P = bodyOk ? toPx(rawPose, w, h) : null;
        const handPts: Vec3[][] = hr.landmarks.map((l) => toPx(l, w, h));
        const hands = P ? assignHands(P, handPts) : { R: null, L: null };
        // 전체 화면에서 못 찾은 손: 그쪽 손목이 올라와 있으면 손목 주변을 잘라 키워 다시 찾는다(얼굴 모델의 코 주변 자르기와 같은 방식)
        const crops: CropRect[] = [];
        let cropFound = 0;
        tp = performance.now();
        if (P && handCrop && cropCtx) {
          const sh = shoulders(P);
          for (const side of ["R", "L"] as const) {
            const wr = P[side === "R" ? 16 : 15];
            if (hands[side] || wr[1] > sh.cy + 1.2 * sh.sw || wr[0] < 0 || wr[0] > w || wr[1] < 0 || wr[1] > h) continue;
            const r = handCropRect(P, side);
            crops.push(r);
            cropCtx.fillStyle = "#000"; cropCtx.fillRect(0, 0, CROP_PX, CROP_PX);
            cropCtx.drawImage(video, r.x, r.y, r.size, r.size, 0, 0, CROP_PX, CROP_PX);
            let best: Vec3[] | null = null, bestD = 0.8 * sh.sw; // 손목에서 어깨너비 0.8배 안에서 찾은 손만 인정
            for (const lm of handCrop.detect(cropCanvas).landmarks) {
              const pts = mapTileLandmarks(lm, [r]).pts;
              const d = Math.hypot(pts[0][0] - wr[0], pts[0][1] - wr[1]);
              if (d < bestD) { best = pts; bestD = d; }
            }
            if (best) { hands[side] = best; handPts.push(best); cropFound++; }
          }
        }
        lap("crop");
        // 44개 특징 뒤에 검지 끝 위치 6개를 붙인다(견본과 카메라 입력이 같은 길이)
        const f0 = P ? frameFeature(P, hands) : null;
        const f = f0 ? [...f0, ...fingertipExtra(P, hands)] : null;
        // 거리 안내와 '자리 잡는 중': 어깨 가운데·어깨너비가 1초 동안 거의 그대로여야 인식한다
        const sh = P ? shoulders(P) : null;
        const fr = sh && w ? framingAdvice(sh.sw / w) : "";
        setFraming((x) => (x === fr ? x : fr));
        const isReady = gate.push(now, sh) === "ready";
        setReady((x) => (x === isReady ? x : isReady));
        if (!isReady && seg.isSigning) seg.reset(); // 몸이 움직이면 하던 구간은 버린다(자리 옮기는 동작)
        const up = handsRaised(P, hands);
        tp = performance.now();
        if (faceLm) {
          let fl: { x: number; y: number }[] | undefined, fw = w, fh = h;
          if (P && faceCtx) {
            const size = Math.hypot(P[11][0] - P[12][0], P[11][1] - P[12][1]) * 1.1;
            faceCtx.drawImage(video, P[0][0] - size / 2, P[0][1] - size * 0.6, size, size, 0, 0, FACE_PX, FACE_PX);
            fl = faceLm.detectForVideo(faceCanvas, now).faceLandmarks[0]; fw = fh = FACE_PX;
          } else fl = faceLm.detectForVideo(video, now).faceLandmarks[0];
          const facePx = fl?.map((q) => ({ x: q.x * fw, y: q.y * fh }));
          const bh = browHeight(facePx);
          if (debug) ((debug.face ??= []) as unknown[]).push({ t: video.currentTime, n: fl?.length ?? 0, bh, eo: eyeOpen(facePx), up, sg: seg.isSigning });
          if (bh != null) {
            if (up) signBrow.push(bh);
            else if (!seg.isSigning) { restBrow.push(bh); if (restBrow.length > 15) restBrow.shift(); }
          }
        }
        lap("face");
        if (P && isReady && !up && now - lastHeadGesture > 1500) {
          const sw = Math.hypot(P[11][0] - P[12][0], P[11][1] - P[12][1]) || 1;
          const cx = (P[11][0] + P[12][0]) / 2, cy = (P[11][1] + P[12][1]) / 2;
          headBuf.push({ t: now, x: (P[0][0] - cx) / sw, y: (P[0][1] - cy) / sw });
          while (headBuf.length && now - headBuf[0].t > 1500) headBuf.shift();
          // 1.5초 창에 13장(초당 약 8장 이상) 또는, 기기가 느려 그보다 적게 찍혀도 1.2초 넘게 모인 6장 이상이면 판정한다
          if (headBuf.length > 12 || (headBuf.length >= 6 && now - headBuf[0].t >= 1200)) {
            const xs = headBuf.map((b) => b.x), ys = headBuf.map((b) => b.y);
            const ax = Math.max(...xs) - Math.min(...xs), ay = Math.max(...ys) - Math.min(...ys);
            const g = ax > 0.12 && ax > ay * 1.5 && turns(xs) >= 2 ? "아니요(고개 젓기)" : ay > 0.08 && ay > ax * 1.5 && turns(ys) >= 2 ? "네(고개 끄덕임)" : null;
            if (g) { lastHeadGesture = now; headBuf.length = 0; setLast(""); addItem({ found: [{ word: g, distance: 0 }], gesture: g, note: "" }, { gesture: g }); }
          }
        } else if (up || !isReady) headBuf.length = 0;
        const spread = gate.spread();
        drawOverlay(canvasRef.current, video, P, handPts, hands, debugView
          ? { crops, text: `어깨/화면 ${sh && w ? (sh.sw / w).toFixed(3) : "-"} 이동 ${spread.move.toFixed(2)} 크기 ${spread.scale.toFixed(2)} 잘라찾음 ${cropFound} ${w}x${h}` } : null);
        // 사람이 이해하기 쉬운 순서로 한 가지만 안내한다
        const anyPose = !!rawPose;
        // 몸 관절로 본 손목이 올라와 있는가(손을 내리고 있으면 '손이 안 보여요' 대신 '손을 올리면' 안내)
        const wristUp = !!P && !!sh && [P[15], P[16]].some((p) => p[1] < sh.cy + 1.2 * sh.sw);
        const nextHint = !anyPose ? "사람이 안 보여요. 얼굴과 두 어깨가 화면에 들어오게 해 주세요"
          : !P ? "얼굴과 두 어깨가 다 보이게 해 주세요. 너무 가까우면 조금 뒤로 가 주세요"
          : fr === "back" ? "조금 뒤로 가 주세요. 손을 올리면 화면 밖으로 나갈 수 있어요"
          : !isReady ? "자리 잡는 중이에요. 1초만 그대로 서 주세요"
          : !hands.R && !hands.L && wristUp ? "손이 안 보여요. 두 손이 화면 안에 들어오게 해 주세요"
          : fr === "forward" && !up ? "조금 앞으로 와 주세요. 손이 작게 찍혀요"
          : !up ? "손을 가슴~어깨 높이로 올리면 인식을 시작해요" : "";
        setHint((h0) => (h0 === nextHint ? h0 : nextHint));
        // 프레임 시각을 같이 넣는다: 기기가 느려 프레임 간격이 벌어지면 판정 전에 초당 15장 간격으로 다시 채운다(견본과 같은 간격)
        const done = !isReady ? null : end ? seg.push(f, up, now) ?? seg.flush() : seg.push(f, up, now);
        if (debug) {
          (debug.frames as number)++; if (f) (debug.feats as number)++; if (done) (debug.segments as number)++; debug.ms = Math.round(performance.now() - t0);
          debug.readyFrames = ((debug.readyFrames as number) ?? 0) + (isReady ? 1 : 0);
          debug.bodyFrames = ((debug.bodyFrames as number) ?? 0) + (P ? 1 : 0);
          debug.cropTried = ((debug.cropTried as number) ?? 0) + crops.length;
          debug.cropFound = ((debug.cropFound as number) ?? 0) + cropFound;
          ((debug.trace ??= []) as unknown[]).push({ t: video.currentTime, f, n: hr.landmarks.length, c: cropFound, ready: isReady, fr, hint: nextHint, mv: spread.move, sc: spread.scale });   // 견본 도구(Python)와 특징 비교용
        }
        setSigning(seg.isSigning);
        if (done) {
          // 이 구간의 얼굴: 기준 자세보다 눈썹이 올라갔으면 의문문으로 본다(문장 끝 = 마지막 구간의 판단을 쓴다)
          const mood = faceLm ? questionByBrow(restBrow, signBrow) : null;
          if (debug) {
            ((debug.mood ??= []) as unknown[]).push({ rest: restBrow.length, sign: signBrow.length, mood });
            // 견본 만들기용: 화면이 잘라 낸 구간의 프레임 특징 그대로(앞뒤 자르기·중심화 전)
            ((debug.segs ??= []) as unknown[]).push({ t: video.currentTime, mood, frames: done, times: seg.lastTimes });
          }
          signBrow.length = 0;
          setAsk(mood === "question");
          const moodNote = mood === "question" ? " · 눈썹 올림: 질문으로 봄" : mood === "statement" ? " · 눈썹 그대로: 평서로 봄" : "";
          if (!set) { setLast(`수어 동작은 잡았지만, 단어 견본 파일을 받지 못해(${tpl.reason}) 글로 바꾸지 못했어요. 페이지를 새로 고쳐 주세요.`); return; }
          if (recogRef.current !== recog) return; // 이 시작의 판정기가 아니면(끄는 중) 구간을 넣지 않는다
          // 판정은 웹 워커에서: ① 이 구간만 보고 단어 정하기 ② 쌓인 구간 전체를 문장표 대사와 맞추기(utterance.ts). 결과는 onRecog로 온다
          if (debug) debug.pending = ((debug.pending as number) ?? 0) + 1;
          setLast("");
          addItem({ found: null, note: moodNote }, { frames: done, times: seg.lastTimes }, seg.lastTimes[0]);
        }
      };
      // 시험 영상이 끝났을 때: 워커 판정이 다 올 때까지(최대 2분) 기다린 뒤, 잘라 낸 구간들을 로컬 파일(public/_check/camtrace/)로 남긴다(개발 전용)
      const finishTest = async () => {
        const until = performance.now() + 120000;
        while (debug && ((debug.pending as number) ?? 0) > 0 && performance.now() < until && !dead()) await new Promise((r) => setTimeout(r, 100));
        if (debug) debug.finished = true;
        if (debug && !dead() && camtest) {
          const name = new URLSearchParams(window.location.search).get("camname") ?? camtest.split("/").pop()!.replace(/\.[^.]+$/, "");
          debug.saved = await fetch("/api/dev/camtrace", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, source: camtest, fps: 1000 / FRAME_MS, frames: debug.frames, feats: debug.feats, segs: debug.segs ?? [], face: debug.face ?? [] }),
          }).then((r) => r.json()).catch((e) => ({ ok: false, error: String(e) }));
        }
      };
      // 개발 전용 시험 방식: ?camlive=1 이면 시험 영상을 실제 속도로 틀어 카메라처럼 처리(판정 중 멈춤·프레임 놓침 재현),
      // ?camfps=7.5 처럼 주면 초당 그만큼만 처리해 느린 기기를 흉내 낸다
      const q = new URLSearchParams(window.location.search);
      const camlive = !!camtest && q.has("camlive");
      const procGap = debug && Number(q.get("camfps")) > 0 ? 1000 / Number(q.get("camfps")) : FRAME_MS;
      if (camtest && !camlive) {
        // 시험 영상: 실시간으로 흘리지 않고 1/15초씩 멈춰 가며 한 장씩 처리한다(느린 기기·자동 시험에서도 모든 프레임을 본다)
        await new Promise((r) => (video.readyState >= 1 ? r(null) : video.addEventListener("loadedmetadata", r, { once: true })));
        // 영상이 저절로 재생되면(autoPlay) 위치를 옮기는 사이에도 흘러가 다른 장면을 처리한다 → 멈춘 채로 옮긴다
        video.pause();
        const n = Math.floor(video.duration * 1000 / FRAME_MS);
        for (let i = 0; i <= n && !dead(); i++) {
          const t = Math.min((i * FRAME_MS) / 1000, video.duration - 0.001);
          // 같은 위치로 옮기면 'seeked'가 오지 않을 수 있어, 같으면 기다리지 않고 다르면 최대 2초만 기다린다
          if (Math.abs(video.currentTime - t) > 1e-4) {
            const moved = new Promise((r) => video.addEventListener("seeked", r, { once: true }));
            video.currentTime = t;
            await Promise.race([moved, new Promise((r) => setTimeout(r, 2000))]);
          }
          step(i * FRAME_MS + 1, i === n);
        }
        closeAll();
        await finishTest(); // 이름은 ?camname= 또는 영상 파일 이름
      } else {
        if (camlive) {
          // 시험 영상을 첫 장면에 세워 두고 1.5초 동안 처리해 모델을 데우고 '자리 잡기'를 마친 뒤 튼다
          // (실제 시연에서 사람이 먼저 가만히 선 뒤 수어를 시작하는 것과 같게. 안 하면 첫 단어 앞부분을 놓친다)
          await new Promise((r) => (video.readyState >= 2 ? r(null) : video.addEventListener("loadeddata", r, { once: true })));
          video.pause(); video.currentTime = 0;
          const warm = performance.now();
          while (performance.now() - warm < 1500 && !dead()) { step(performance.now()); await new Promise((r) => setTimeout(r, FRAME_MS)); }
        }
        let lastT = 0;
        // 멈춤 지킴이: 프레임 처리에서 오류가 이어지거나(모델이 죽음) 카메라에서 새 화면이 3초 넘게 안 오면(카메라가 멈춤)
        // 이유를 화면에 적고 같은 카메라로 다시 시작한다. 연달아 두 번 해도 안 되면 안내만 남기고 멈춘다
        let frameCount = 0;
        let failRun = 0, okRun = 0, lastFrameAt = performance.now(), lastLoop = lastFrameAt;
        // 새 화면이 실제로 그려질 때마다 브라우저가 알려 준다(재생 시각은 화면이 멈춰도 흐르는 브라우저가 있어 쓰지 않는다). 지원하지 않는 브라우저는 이 검사를 건너뛴다
        type FrameVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
        const onFrame = typeof (video as FrameVideo).requestVideoFrameCallback === "function"
          ? () => { lastFrameAt = performance.now(); frameCount++; if (!dead()) (video as FrameVideo).requestVideoFrameCallback!(onFrame!); } : null;
        if (onFrame) (video as FrameVideo).requestVideoFrameCallback!(onFrame);
        // 멈춘 이유를 가를 수 있게 카메라와 화면 요소의 상태를 글로 적는다
        const camState = () => {
          const t = streamRef.current?.getVideoTracks()[0];
          return `카메라 ${t ? `${t.readyState}${t.muted ? "·멈춤(muted)" : ""}` : "없음"} · 화면 ${video.readyState}단계 ${video.videoWidth}×${video.videoHeight}${video.paused ? "·일시정지" : ""} · 받은 화면 ${frameCount}장`;
        };
        const revive = (why: string, keepCam = false) => {
          if (reviveRef.current < 2) {
            reviveRef.current++;
            setLast(`카메라 처리가 멈춰 다시 시작했어요(${why}).`);
            void start(face, true, keepCam);
          } else {
            stop();
            setPhase("error");
            setMessage(`카메라 처리가 계속 멈춰요(${why}). '다시 시도'를 누르거나 페이지를 새로 고쳐 주세요.`);
          }
        };
        // 카메라가 화면을 한 장도 보내지 않으면 재생 시작이 끝나지 않는다 → 5초만 기다리고 다시 시작한다
        const played = await Promise.race([video.play().then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(camtest ? true : false), camtest ? 600000 : 5000))]);
        if (dead()) return; // 재생을 기다리는 사이에 꺼졌거나 다른 시작이 생김(모델·카메라는 stop()이 이미 닫았다)
        if (!played) { revive(`카메라 화면이 시작되지 않음 · ${camState()}`); return; }
        lastFrameAt = lastLoop = performance.now();
        const loop = (now: number) => {
          if (dead()) { closeAll(); return; }
          // 시험 영상(camlive)이 끝나면 하던 구간을 마무리하고 멈춘다
          if (camlive && video.ended) { step(now, true); closeAll(); void finishTest(); return; }
          rafRef.current = requestAnimationFrame(loop);
          // 화면 새로 고침 간격(60Hz면 16.7ms)의 4배가 1/15초와 거의 같아, 오차로 한 번 더 기다리면 초당 12장이 된다 → 5ms 여유
          if (!camtest) {
            // 화면을 가렸다 돌아온 직후(이 함수가 1초 넘게 안 불림)는 멈춤으로 세지 않는다
            if (debug) { debug.sinceFrame = Math.round(now - lastFrameAt); debug.loopGap = Math.max((debug.loopGap as number) ?? 0, Math.round(now - lastLoop)); }
            if (now - lastLoop > 1000) lastFrameAt = now;
            else if (onFrame && now - lastFrameAt > 3000) { revive(`카메라에서 새 화면이 3초 넘게 오지 않음 · ${camState()}`); return; }
            lastLoop = now;
          }
          if (now - lastT < procGap - 5 || video.readyState < 2) return;
          lastT = now;
          try {
            step(now);
            failRun = 0;
            if (++okRun > 150) reviveRef.current = 0; // 10초쯤 잘 돌았으면 다시 시작 횟수를 되돌린다
          } catch (e) {
            okRun = 0;
            if (++failRun >= 15) {
              // 오류 글에 모델 이름이 있으면 그 모델만, 없으면 전부를 다음 시작부터 CPU로 바꾼다(느리지만 오류가 나지 않는 쪽).
              // 얼굴 모델이 CPU에서도 오류를 내면 얼굴 보기를 끈다. 바꿀 것이 더 없으면 그대로 다시 시작한다(두 번까지)
              const msg = e instanceof Error ? e.message : String(e);
              const names = /face_landmarker/.test(msg) ? ["face"] : /hand_landmarker/.test(msg) ? ["hand", "handCrop"] : /pose_landmarker/.test(msg) ? ["pose"] : [];
              const onCpu = (n: string) => cpuOnlyRef.current || cpuNamesRef.current.has(n);
              let changed = "";
              if (names.length && !names.every(onCpu)) { for (const n of names) cpuNamesRef.current.add(n); changed = `${names[0] === "face" ? "얼굴" : names[0] === "pose" ? "몸" : "손"} 찾기를 느리지만 안정적인 방식으로 바꿈`; }
              else if (names[0] === "face" && !faceOffRef.current) { faceOffRef.current = true; changed = "얼굴(눈썹) 보기를 끄고 손·몸만 봄"; }
              else if (!cpuOnlyRef.current) { cpuOnlyRef.current = true; changed = "느리지만 안정적인 방식으로 바꿈"; }
              if (changed) reviveRef.current = 0;
              // 모델 오류는 카메라와 상관없다 → 카메라는 그대로 두고 모델만 다시 만든다
              revive(`${changed ? `${changed} · ` : ""}프레임 처리 오류: ${msg}`.slice(0, 600), true);
              return;
            }
            return;
          }
          if (debug) ((debug.gaps ??= []) as number[]).push(Math.round(performance.now() - now));
        };
        rafRef.current = requestAnimationFrame(loop);
      }
    } catch (e) {
      // 이미 끝난 시작(끄기·카메라 바꾸기 뒤)에서 난 오류는 지금 켜진 카메라를 건드리지 않는다
      if (gen !== genRef.current) return;
      stop();
      const name = (e as { name?: string })?.name;
      if (name === "NotAllowedError" || name === "SecurityError") {
        setPhase("denied");
        setMessage("카메라 사용이 허용되지 않았어요. 주소창(아이폰은 설정 > Safari > 카메라)에서 허용한 뒤 다시 눌러 주세요.");
      } else {
        setPhase("error");
        setMessage(e instanceof Error ? e.message : "카메라를 시작하지 못했어요.");
      }
    }
  }

  const wordsToTextRef = useRef<(ws: string[], question: boolean) => string>((ws) => ws.join(" "));
  const text = composeText(items, blocks, ask, wordsToTextRef.current);
  const recent = last || describeRecent(items, blocks, dictStatusRef.current);
  // 지금 하는 말의 수어 순서. 아직 아무것도 없으면 방금 보낸 말의 것을 보여 준다
  const liveSigns = composeSigns(items, blocks);
  const shownSigns = liveSigns.length ? { text, signs: liveSigns, sentAlready: false } : sent ? { ...sent, sentAlready: true } : null;

  return (
    <div className="camsign">
      {phase === "intro" && (
        <div className="camsign-intro">
          <p><strong>수어로 답하기</strong>: 카메라로 수어를 찍으면 글로 바꿔 드려요.</p>
          <ul>
            <li>영상은 이 기기 안에서만 처리되고 서버로 보내지 않아요.</li>
            <li>처음에는 브라우저가 카메라 사용을 물어봐요. &lsquo;허용&rsquo;을 눌러 주세요.</li>
            <li>상반신과 두 손이 화면에 들어오게 해 주세요.</li>
          </ul>
          {knownList}
          <button type="button" className="primary" onClick={() => start()}>📷 카메라 켜기</button>
        </div>
      )}
      <div className="camsign-stage" hidden={phase !== "running" && phase !== "loading"}>
        <video ref={videoRef} playsInline muted autoPlay className={`${mirror ? "mirror" : ""}${fitAll ? " fit-all" : ""}`} />
        <canvas ref={canvasRef} className={`camsign-overlay${mirror ? " mirror" : ""}`} aria-hidden="true" />
        {phase === "running" && hint && <p className="camsign-hint">{hint}</p>}
        <span className={`camsign-badge${signing ? " on" : ""}`}>{signing ? "수어 인식 중" : phase === "running" && framing && !ready ? "자리 잡는 중" : "대기"}</span>
        {phase === "running" && framing && (
          <span className={`camsign-framing ${framing}`}>{framing === "ok" ? "거리: 좋아요" : framing === "back" ? "조금 뒤로" : "조금 앞으로"}</span>
        )}
      </div>
      {message && <p className="camsign-msg" role="status">{message}</p>}
      {phase === "running" && (
        <>
          {knownList}
          {recent && <p className="camsign-last">방금: {recent}</p>}
          <p className="camsign-text" aria-live="polite">{text || "인식된 말이 여기에 나와요"}</p>
          {/* 알아본 수어의 순서와 단어 카드: 통역 화면(말·글 → 수어)의 단어 카드와 같은 모양 */}
          {shownSigns && <div className="camsign-signs">
            <p className="scenario-glosses">{shownSigns.sentAlready ? `보낸 말: ${shownSigns.text} · ` : ""}수어 순서: {shownSigns.signs.map((s) => s.name).join(" · ")}{/[?？]$/.test(shownSigns.text) ? " · ?" : ""}</p>
            <ul className="segments">
              {shownSigns.signs.map((s, i) => <li className="seg seg-test" key={`${s.name}-${i}`}><span className="seg-word">{s.name}</span><span className="badge">{s.gesture ? "몸짓" : "수어"}</span></li>)}
              {/[?？]$/.test(shownSigns.text) && <li className="seg seg-test" key="question-mark"><span className="seg-word">?</span><span className="badge">질문</span></li>}
            </ul>
          </div>}
          <div className="camsign-actions">
            {/* 보낸 말은 지운다: 남겨 두면 다음 대사의 단어가 앞 대사 뒤에 붙어 줄 문장으로 바뀌지 않고, 다시 보낼 때 앞 대사가 두 번 들어간다 */}
            {/* 수어 중이거나 마지막 구간을 판정하는 중에는 보내지 않는다: 덜 된 글이 넘어가고 남은 수어가 다음 말 앞에 붙는다 */}
            <button type="button" className="primary" disabled={!text || signing || items.some((x) => x.found === null)} onClick={() => { onText(text); setSent({ text, signs: liveSigns }); clearUtterance(); }}>입력칸으로 보내기</button>
            {/* 지금까지 알아본 말을 한 번에 모두 지운다(대사를 처음부터 다시 할 때) */}
            <button type="button" disabled={!items.length && !last} onClick={clearUtterance}>전부 지우기</button>
            {/* 마지막 동작(손을 내리기 전까지 한 구간 또는 고개 몸짓) 하나를 지운다 */}
            <button type="button" disabled={!items.length} onClick={() => { setItemList(itemsRef.current.slice(0, -1)); recogRef.current?.pop(); setLast(""); }}>한 단어 지우기</button>
            {/* 카메라는 앞·뒤 두 가지만 오간다(뒤 카메라가 여러 개인 기기에서도 브라우저가 고른 기본 뒤 카메라 하나만 쓴다) */}
            <button type="button" onClick={() => { const f = facing === "user" ? "environment" : "user"; setFacing(f); void start(f); }}>카메라 전환 (앞 ↔ 뒤)</button>
            <button type="button" onClick={() => setFitAll(!fitAll)}>{fitAll ? "꽉 채워 보기" : "전체 보기(축소)"}</button>
            {zoom && (
              <div className="camsign-zoom">
                <button type="button" onClick={() => changeZoom(-1)} disabled={zoom.value <= zoom.min}>－ 넓게</button>
                <span>{zoom.value.toFixed(1)}배</span>
                <button type="button" onClick={() => changeZoom(1)} disabled={zoom.value >= zoom.max}>＋ 가깝게</button>
              </div>
            )}
            <button type="button" onClick={() => { stop(); setPhase("intro"); setMessage(""); clearUtterance(); setFraming(""); setReady(false); }}>끄기</button>
          </div>
        </>
      )}
      {(phase === "denied" || phase === "error") && <button type="button" onClick={() => start()}>다시 시도</button>}
    </div>
  );
}
