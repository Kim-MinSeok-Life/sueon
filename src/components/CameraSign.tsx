"use client";

/**
 * 역방향: 카메라로 찍은 수어 → 글.  (글은 답하기 입력칸으로 넘어가고, 소리는 '읽어주기' 버튼으로 선택해서 듣는다)
 *
 * 흐름: 카메라 프레임 → MediaPipe(손·몸 관절, 브라우저 안에서 처리, 영상은 서버로 가지 않음)
 *       → 몸 기준 특징(features.ts) → 수어 구간 나누기(segmenter.ts) → 견본 비교(classifier.ts) → 단어 → 글
 * 견본(templates.json)이 있는 말은 모두 알아본다. 알아본 말 옆에는 수어온사전 자체 대조 결과를 붙인다
 * (통과면 표시 없음, 아니면 '보류'·'국립국어원 한국수어사전과 다름'·'수어온사전에 없음').
 */
import { useEffect, useRef, useState } from "react";
import type { FaceLandmarker, HandLandmarker, PoseLandmarker } from "@mediapipe/tasks-vision";
import { browHeight, questionByBrow } from "@/lib/signRecognition/face";
import { assignHands, frameFeature, handsRaised, toPx } from "@/lib/signRecognition/features";
import { SignSegmenter } from "@/lib/signRecognition/segmenter";
import { classify, classifyContinuous, type TemplateSet } from "@/lib/signRecognition/classifier";
import { lineTextByGlosses, scenarioGlosses, type ScenarioSet } from "@/lib/scenarios";

interface VocabEntry { gloss: string; korean: string; verified: boolean }
/** 수어온사전(public/motions/sueon_dict/index.json) 한 단어: 동작을 만든 AI-Hub 수어 이름(gloss)과 자체 대조 결과 */
interface DictItem { label: string; source: { gloss: string }; checks: { status: string } }
type DictStatus = Map<string, string>;
/** 수어 이름 → 수어온사전 상태. 같은 이름이 여러 단어면(눈-1·눈-2) 하나라도 통과면 통과 */
function dictStatusByGloss(items: Record<string, DictItem>): DictStatus {
  const m: DictStatus = new Map();
  for (const it of Object.values(items)) {
    const g = it.source?.gloss, s = it.checks?.status;
    if (g && s && m.get(g) !== "통과") m.set(g, s);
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
  return " (수어온사전에 없음)";
}
type Phase = "intro" | "loading" | "running" | "denied" | "unsupported" | "error";
const FRAME_MS = 1000 / 15; // 견본과 같은 초당 15장
// 이보다 멀면 '모르겠음'. 촬영자 교차 평가에서 정답 거리 중앙값 0.32~0.39 → 여유를 두어 0.6
const MAX_DISTANCE = 0.6;

// 몸 연결선(MediaPipe Pose 번호): 어깨끼리, 어깨-팔꿈치-손목. 엉덩이는 가까이 찍으면 화면 밖이라 그리지 않는다
const POSE_LINKS: [number, number][] = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16]];
// 손 연결선(MediaPipe Hand 21점): 손목에서 손가락마다
const HAND_LINKS: [number, number][] = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
type Pt = [number, number, number];
/** 영상 위 캔버스에 관절을 그린다. 영상 표시 방식(전체 보기=contain, 꽉 채우기=cover)과 같은 비율로 맞춘다 */
function drawOverlay(cv: HTMLCanvasElement | null, video: HTMLVideoElement, P: Pt[] | null, hands: Pt[][], who: { R: Pt[] | null; L: Pt[] | null }) {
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
}

export default function CameraSign({ basePath, onText }: { basePath: string; onText: (text: string) => void }) {
  const [phase, setPhase] = useState<Phase>("intro");
  const [message, setMessage] = useState("");
  const [signing, setSigning] = useState(false);
  const [words, setWords] = useState<string[]>([]);
  const [last, setLast] = useState<string>("");
  // 마지막 수어 구간에서 눈썹이 올라갔는가(의문문 표지). 얼굴 모델 파일이 있을 때만 판단한다
  const [ask, setAsk] = useState(false);
  // 마지막으로 알아본 말의 다른 후보(2·3순위). 단어가 많아 1순위가 틀릴 수 있어 눌러서 바꿀 수 있게 한다
  // 처음에는 상대(농인)를 찍는 뒤쪽 카메라. 노트북처럼 카메라가 하나뿐이면 브라우저가 있는 카메라를 쓴다
  const [facing, setFacing] = useState<"user" | "environment">("environment");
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

  useEffect(() => () => stop(), []); // eslint-disable-line react-hooks/exhaustive-deps
  // 먼저 시험해 볼 말: 수어온사전에서 자체 대조를 통과했고 카메라 견본이 있는 단어.
  // (견본이 있는 다른 말도 알아보지만, 옆에 대조 결과를 붙여 구분한다)
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => {
    Promise.all([
      fetch(`${basePath}/templates.json`).then((r) => (r.ok ? r.json() : null)),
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

  function stop() {
    stopRef.current = true;
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }

  async function start(face = facing) {
    // 개발·자동 시험 전용: ?camtest=<영상 주소> 이면 카메라 대신 그 영상을 넣는다(사람 없이 전체 흐름 시험)
    const camtest = process.env.NODE_ENV !== "production" ? new URLSearchParams(window.location.search).get("camtest") : null;
    if (!camtest && (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)) {
      setPhase("unsupported");
      setMessage(window.isSecureContext ? "이 브라우저는 카메라를 지원하지 않습니다." : "카메라는 https 주소에서만 쓸 수 있어요.");
      return;
    }
    stop(); stopRef.current = false;
    setPhase("loading"); setMessage("카메라와 인식 모델을 준비하고 있어요…");
    try {
      const video = videoRef.current!;
      if (camtest) {
        // 메모리(blob)에 올려야 구간 요청을 지원하지 않는 서버의 영상도 위치를 옮길 수 있다(1/15초씩 처리용)
        video.src = URL.createObjectURL(await (await fetch(camtest)).blob());
        video.muted = true;
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: face, width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
        streamRef.current = stream;
        video.srcObject = stream;
        setZoom(null);
        const track = stream.getVideoTracks()[0];
        const zc = (track.getCapabilities?.() as { zoom?: { min: number; max: number; step: number } } | undefined)?.zoom;
        if (zc && zc.max > zc.min) {
          await track.applyConstraints({ advanced: [{ zoom: zc.min } as MediaTrackConstraintSet] }).catch(() => {});
          setZoom({ min: zc.min, max: zc.max, step: zc.step || 0.1, value: zc.min });
        }
      }
      const [vision, tplRes, vocabRes, dictRes, scenRes] = await Promise.all([
        import("@mediapipe/tasks-vision"),
        fetch(`${basePath}/templates.json`),
        fetch(`${basePath}/vocabulary.json`),
        fetch("/motions/sueon_dict/index.json").catch(() => null),
        fetch("/scenarios/ksl/scenarios.json").catch(() => null),
      ]);
      // 견본은 AI-Hub 수어 영상에서 잰 값이라 이용 조건에 따라 저장소에 넣지 않는다(데이터 신청자의 PC에만 있음)
      if (!tplRes.ok) throw new Error(tplRes.status === 404 ? "인식 견본은 AI-Hub 데이터로 만들어 데이터 신청자의 PC에만 있어요. 이 사본에서는 카메라 인식을 쓸 수 없어요." : "인식 견본을 불러오지 못했어요.");
      const set = (await tplRes.json()) as TemplateSet;
      const vocab = vocabRes.ok ? ((await vocabRes.json()).entries as VocabEntry[]) : [];
      // 견본이 있는 말은 모두 알아본다. 옆에는 수어온사전 자체 대조 결과를 붙인다(dictMark)
      const dictStatus = dictRes?.ok ? dictStatusByGloss(((await dictRes.json()) as { items: Record<string, DictItem> }).items) : new Map<string, string>();
      // 시나리오 줄: 인식된 수어 순서가 어떤 줄의 수어 순서와 같으면 그 줄의 한국어 문장으로 보여 준다(정방향과 같은 문장)
      let scen: ScenarioSet | null = null;
      try { scen = scenRes?.ok ? ((await scenRes.json()) as ScenarioSet) : null; } catch { /* 시나리오 표가 없어도 단어 인식은 그대로 */ }
      const all = Object.keys(set.words);
      if (!all.length) throw new Error("인식 견본이 비어 있어요.");
      const korean = new Map(vocab.map((v) => [v.gloss, v.korean]));
      const isVerified = new Set(vocab.filter((v) => v.verified).map((v) => v.gloss));
      // 손을 내리지 않고 이어 한 여러 단어 나누기는 계산이 많아 후보를 줄인다:
      // 검증된 말·한국어 표현이 있는 말·문장 견본 + 시나리오 줄에 쓰인 말(빠지면 대사를 이어서 했을 때 그 단어를 못 나눈다)
      const inScenario = scen ? scenarioGlosses(scen) : new Set<string>();
      const splitVocab = all.filter((g) => isVerified.has(g) || korean.has(g) || g.includes(" ") || inScenario.has(g));
      const fileset = await vision.FilesetResolver.forVisionTasks("/mediapipe/wasm");
      const make = async <T,>(fn: (delegate: "GPU" | "CPU") => Promise<T>) => { try { return await fn("GPU"); } catch { return fn("CPU"); } };
      // 손 찾기는 기준을 조금 낮춘다(먼 거리·어두운 옷 앞의 손도 잡게). 일부 휴대폰에서 GPU로 몸과 손을 같이 돌리면
      // 손이 하나도 안 잡히는 경우가 있어, 몸은 보이는데 손이 계속 안 잡히면 손 찾기를 CPU로 바꿔 다시 만든다
      const handOptions = (delegate: "GPU" | "CPU") => ({
        baseOptions: { modelAssetPath: "/models/mediapipe/hand_landmarker.task", delegate }, runningMode: "VIDEO" as const, numHands: 2,
        minHandDetectionConfidence: 0.3, minHandPresenceConfidence: 0.3, minTrackingConfidence: 0.3,
      });
      let hand: HandLandmarker = await make((delegate) => vision.HandLandmarker.createFromOptions(fileset, handOptions(delegate)));
      let handOnCpu = false, bodyNoHand = 0, swapping = false;
      const pose: PoseLandmarker = await make((delegate) => vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: "/models/mediapipe/pose_landmarker_lite.task", delegate }, runningMode: "VIDEO",
      }));
      // 얼굴(의문문 표지 = 눈썹 올림). 모델 파일이 없으면 얼굴은 보지 않고 손·몸만으로 인식한다
      const FACE_MODEL = "/models/mediapipe/face_landmarker.task";
      let faceLm: FaceLandmarker | null = null;
      if (await fetch(FACE_MODEL, { method: "HEAD" }).then((r) => r.ok).catch(() => false)) {
        faceLm = await make((delegate) => vision.FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: FACE_MODEL, delegate }, runningMode: "VIDEO", numFaces: 1,
        })).catch(() => null);
      }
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
        return joined && question && !/[?？]$/.test(joined) ? `${joined}?` : joined;
      };
      const seg = new SignSegmenter();
      // 고개 몸짓(아니요=좌우로 젓기, 네=끄덕임): 손을 내린 동안 코 위치를 어깨너비 단위로 1.5초 모아 왕복 횟수를 센다
      const headBuf: { t: number; x: number; y: number }[] = [];
      let lastHeadGesture = 0;
      const turns = (v: number[]) => { let n = 0, dir = 0; for (let i = 1; i < v.length; i++) { const d = v[i] - v[i - 1]; if (Math.abs(d) < 0.01) continue; const s1 = Math.sign(d); if (dir && s1 !== dir) n++; dir = s1; } return n; };
      setPhase("running"); setMessage("손을 올려 수어를 하고, 한 단어가 끝나면 손을 내려 주세요.");
      const debug: Record<string, unknown> | null = process.env.NODE_ENV !== "production"
        ? ((window as unknown as { __CAMSIGN__?: Record<string, unknown> }).__CAMSIGN__ = { frames: 0, feats: 0, segments: 0, ms: 0 }) : null;
      /** 한 프레임 처리: 관절 → 특징 → 구간 → (구간이 끝나면) 견본 비교. end=true면 진행 중인 구간을 마무리 */
      const step = (now: number, end = false) => {
        const t0 = performance.now();
        const w = video.videoWidth, h = video.videoHeight;
        const pr = pose.detectForVideo(video, now);
        const hr = hand.detectForVideo(video, now);
        if (!handOnCpu && !swapping) {
          bodyNoHand = pr.landmarks[0] && !hr.landmarks.length ? bodyNoHand + 1 : hr.landmarks.length ? -1e9 : bodyNoHand;
          if (bodyNoHand > 60) {
            swapping = true;
            vision.HandLandmarker.createFromOptions(fileset, handOptions("CPU")).then((h) => { hand.close(); hand = h; handOnCpu = true; }).catch(() => {}).finally(() => { swapping = false; });
          }
        }
        const P = pr.landmarks[0] ? toPx(pr.landmarks[0], w, h) : null;
        const hands = P ? assignHands(P, hr.landmarks.map((l) => toPx(l, w, h))) : { R: null, L: null };
        const f = P ? frameFeature(P, hands) : null;
        const up = handsRaised(P, hands);
        if (faceLm) {
          let fl: { x: number; y: number }[] | undefined, fw = w, fh = h;
          if (P && faceCtx) {
            const size = Math.hypot(P[11][0] - P[12][0], P[11][1] - P[12][1]) * 1.1;
            faceCtx.drawImage(video, P[0][0] - size / 2, P[0][1] - size * 0.6, size, size, 0, 0, FACE_PX, FACE_PX);
            fl = faceLm.detectForVideo(faceCanvas, now).faceLandmarks[0]; fw = fh = FACE_PX;
          } else fl = faceLm.detectForVideo(video, now).faceLandmarks[0];
          const bh = browHeight(fl?.map((q) => ({ x: q.x * fw, y: q.y * fh })));
          if (debug) ((debug.face ??= []) as unknown[]).push({ t: video.currentTime, n: fl?.length ?? 0, bh, up, sg: seg.isSigning });
          if (bh != null) {
            if (up) signBrow.push(bh);
            else if (!seg.isSigning) { restBrow.push(bh); if (restBrow.length > 15) restBrow.shift(); }
          }
        }
        if (P && !up && now - lastHeadGesture > 1500) {
          const sw = Math.hypot(P[11][0] - P[12][0], P[11][1] - P[12][1]) || 1;
          const cx = (P[11][0] + P[12][0]) / 2, cy = (P[11][1] + P[12][1]) / 2;
          headBuf.push({ t: now, x: (P[0][0] - cx) / sw, y: (P[0][1] - cy) / sw });
          while (headBuf.length && now - headBuf[0].t > 1500) headBuf.shift();
          if (headBuf.length > 12) {
            const xs = headBuf.map((b) => b.x), ys = headBuf.map((b) => b.y);
            const ax = Math.max(...xs) - Math.min(...xs), ay = Math.max(...ys) - Math.min(...ys);
            const g = ax > 0.12 && ax > ay * 1.5 && turns(xs) >= 2 ? "아니요(고개 젓기)" : ay > 0.08 && ay > ax * 1.5 && turns(ys) >= 2 ? "네(고개 끄덕임)" : null;
            if (g) { lastHeadGesture = now; headBuf.length = 0; setWords((ws) => [...ws, g]); setLast(`몸짓: ${g}`); }
          }
        } else if (up) headBuf.length = 0;
        drawOverlay(canvasRef.current, video, P, hr.landmarks.map((l) => toPx(l, w, h)), hands);
        const nextHint = !P ? "몸이 안 보여요. 어깨와 얼굴이 화면에 들어오게 조금 멀리서 찍어 주세요"
          : !hr.landmarks.length ? "손이 안 보여요. 두 손이 화면 안에 들어오게 해 주세요"
          : !up ? "손을 가슴~어깨 높이로 올리면 인식을 시작해요" : "";
        setHint((h0) => (h0 === nextHint ? h0 : nextHint));
        const done = end ? seg.push(f, up) ?? seg.flush() : seg.push(f, up);
        if (debug) {
          (debug.frames as number)++; if (f) (debug.feats as number)++; if (done) (debug.segments as number)++; debug.ms = Math.round(performance.now() - t0);
          ((debug.trace ??= []) as unknown[]).push({ t: video.currentTime, f, n: hr.landmarks.length });   // 견본 도구(Python)와 특징 비교용
        }
        setSigning(seg.isSigning);
        if (done) {
          // 이 구간의 얼굴: 기준 자세보다 눈썹이 올라갔으면 의문문으로 본다(문장 끝 = 마지막 구간의 판단을 쓴다)
          const mood = faceLm ? questionByBrow(restBrow, signBrow) : null;
          if (debug) ((debug.mood ??= []) as unknown[]).push({ rest: restBrow.length, sign: signBrow.length, mood });
          signBrow.length = 0;
          setAsk(mood === "question");
          const moodNote = mood === "question" ? " · 눈썹 올림: 질문으로 봄" : mood === "statement" ? " · 눈썹 그대로: 평서로 봄" : "";
          // ① 전체 견본과 한 단어(또는 문장 견본)로 비교 ② 이어 한 여러 단어로 나눠 비교 → 더 잘 맞는 쪽
          const res = classify(done, set, { vocabulary: all, maxDistance: MAX_DISTANCE });
          const one = res.best;
          const multi = classifyContinuous(done, set, { vocabulary: splitVocab, maxDistance: MAX_DISTANCE }).words;
          const mean = multi.length ? multi.reduce((a, b) => a + b.distance, 0) / multi.length : Infinity;
          const found = multi.length > 1 && (!one || mean < one.distance - 0.02) ? multi : one ? [one] : [];
          if (found.length) {
            setLast(found.map((b) => `${b.word}${dictMark(b.word, dictStatus)} (차이 ${b.distance.toFixed(2)})`).join(" · ") + moodNote);
            setWords((ws) => [...ws, ...found.map((b) => b.word)]);
          } else {
            setLast("알아보지 못했어요. 다시 해 주세요.");
          }
        }
      };
      if (camtest) {
        // 시험 영상: 실시간으로 흘리지 않고 1/15초씩 멈춰 가며 한 장씩 처리한다(느린 기기·자동 시험에서도 모든 프레임을 본다)
        await new Promise((r) => (video.readyState >= 1 ? r(null) : video.addEventListener("loadedmetadata", r, { once: true })));
        const n = Math.floor(video.duration * 1000 / FRAME_MS);
        for (let i = 0; i <= n && !stopRef.current; i++) {
          const t = Math.min((i * FRAME_MS) / 1000, video.duration - 0.001);
          // 같은 위치로 옮기면 'seeked'가 오지 않을 수 있어, 같으면 기다리지 않고 다르면 최대 2초만 기다린다
          if (Math.abs(video.currentTime - t) > 1e-4) {
            const moved = new Promise((r) => video.addEventListener("seeked", r, { once: true }));
            video.currentTime = t;
            await Promise.race([moved, new Promise((r) => setTimeout(r, 2000))]);
          }
          step(i * FRAME_MS + 1, i === n);
        }
        hand.close(); pose.close(); faceLm?.close();
      } else {
        await video.play();
        let lastT = 0;
        const loop = (now: number) => {
          if (stopRef.current) { hand.close(); pose.close(); faceLm?.close(); return; }
          rafRef.current = requestAnimationFrame(loop);
          if (now - lastT < FRAME_MS || video.readyState < 2) return;
          lastT = now;
          step(now);
        };
        rafRef.current = requestAnimationFrame(loop);
      }
    } catch (e) {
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
  const text = wordsToTextRef.current(words, ask);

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
        <video ref={videoRef} playsInline muted autoPlay className={`${facing === "user" ? "mirror" : ""}${fitAll ? " fit-all" : ""}`} />
        <canvas ref={canvasRef} className={`camsign-overlay${facing === "user" ? " mirror" : ""}`} aria-hidden="true" />
        {phase === "running" && hint && <p className="camsign-hint">{hint}</p>}
        <span className={`camsign-badge${signing ? " on" : ""}`}>{signing ? "수어 인식 중" : "대기"}</span>
      </div>
      {message && <p className="camsign-msg" role="status">{message}</p>}
      {phase === "running" && (
        <>
          {knownList}
          {last && <p className="camsign-last">방금: {last}</p>}
          <p className="camsign-text" aria-live="polite">{text || "인식된 말이 여기에 나와요"}</p>
          <div className="camsign-actions">
            {/* 보낸 말은 지운다: 남겨 두면 다음 대사의 단어가 앞 대사 뒤에 붙어 줄 문장으로 바뀌지 않고, 다시 보낼 때 앞 대사가 두 번 들어간다 */}
            <button type="button" className="primary" disabled={!text} onClick={() => { onText(text); setWords([]); setLast(""); setAsk(false); }}>입력칸으로 보내기</button>
            <button type="button" disabled={!words.length} onClick={() => setWords((w) => w.slice(0, -1))}>한 단어 지우기</button>
            <button type="button" onClick={() => { const f = facing === "user" ? "environment" : "user"; setFacing(f); void start(f); }}>카메라 전환</button>
            <button type="button" onClick={() => setFitAll(!fitAll)}>{fitAll ? "꽉 채워 보기" : "전체 보기(축소)"}</button>
            {zoom && (
              <div className="camsign-zoom">
                <button type="button" onClick={() => changeZoom(-1)} disabled={zoom.value <= zoom.min}>－ 넓게</button>
                <span>{zoom.value.toFixed(1)}배</span>
                <button type="button" onClick={() => changeZoom(1)} disabled={zoom.value >= zoom.max}>＋ 가깝게</button>
              </div>
            )}
            <button type="button" onClick={() => { stop(); setPhase("intro"); setMessage(""); setWords([]); setLast(""); setAsk(false); }}>끄기</button>
          </div>
        </>
      )}
      {(phase === "denied" || phase === "error") && <button type="button" onClick={() => start()}>다시 시도</button>}
    </div>
  );
}
