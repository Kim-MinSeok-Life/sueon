"use client";

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { VRMExpression, VRMExpressionMorphTargetBind, VRMLoaderPlugin, VRMUtils, type VRM, type VRMHumanBoneName } from "@pixiv/three-vrm";
import { MotionPlayer } from "@/lib/MotionPlayer";
import { SkeletonOverlay } from "@/lib/SkeletonOverlay";
import { validateClip } from "@/lib/motion";
import { mouthAt, type Viseme } from "@/lib/mouthShapes";

const AVATAR_URL = "/models/avatar.vrm";

export type StageStatus =
  | { kind: "loading"; progress: number }
  | { kind: "ready" }
  | { kind: "error"; message: string };

interface Props {
  onPlayer: (player: MotionPlayer | null) => void;
  onStatus: (status: StageStatus) => void;
  children?: React.ReactNode;
  viewMode?: "upper" | "hands";
  /** 재생 중에 얹을 VRM 표정(비수지 근사). null이면 무표정 */
  expression?: StageExpression | null;
}

/**
 * 비수지 표정 근사(규칙): 아바타에 눈썹 전용 표정이 없어 VRM 기본 표정(surprised = 눈썹 올림·눈 크게)을 약하게 섞는다.
 * 국립국어원 「한국수어 문법」(2021): 설명의문문(의문사)은 눈썹을 올리고 눈을 크게 뜨고, 판정의문문(예/아니요)도
 * 같은 표지에 턱을 몸 쪽으로 당기는 경우가 많다.
 * ※ 예전에는 의문사 질문에 angry(눈썹 모음)를 썼는데, 이는 한국수어 기준과 달라 고쳤다. 얼굴 좌표를 그대로 옮긴 값은 아니다.
 */
// chin: 턱을 몸 쪽으로 당기는 고개 숙임 각도(도). 판정의문문 예문 (5가)·(5나)의 눈썹 올림·턱 당김(같은 책 176쪽).
// 각도 8°는 출처 없는 근사값이다(눈으로 확인할 것)
export interface StageExpression { name: "surprised" | "angry"; weight: number; chin?: number }
export const QUESTION_EXPRESSION: Record<"yesno" | "wh", StageExpression> = {
  yesno: { name: "surprised", weight: 0.45, chin: 8 },
  wh: { name: "surprised", weight: 0.4 },
};
const EXPRESSION_RATE = 3; // 초당 표정 변화량(약 0.15초 만에 들어오고 빠짐)
const X_AXIS = new THREE.Vector3(1, 0, 0); // VRM 정규화 뼈에서 +x 회전 = 고개를 앞(아래)으로

/**
 * 단어 표정용 추가 표정. VRM 기본 표정에는 눈썹만 움직이는 것이 없어서, 아바타 얼굴의 모프(Fcl_*)로 직접 만든다.
 * 코 모프는 아바타에 없어 코 표정은 만들지 않는다.
 */
const EXTRA_EXPRESSIONS: Record<string, string> = {
  browDown: "Fcl_BRW_Angry",     // 눈썹 내리고 모으기(찡그림)
  browUp: "Fcl_BRW_Surprised",   // 눈썹 올리기
  squint: "Fcl_EYE_Close",       // 눈 가늘게(가중치가 최대 0.6이라 다 감지 않음)
  browSad: "Fcl_BRW_Sorrow",     // 아픈·걱정스러운 눈썹(안쪽이 올라가며 모임). 찡그림과 함께 쓰면 아픈 얼굴(12-09 얼굴 확대 화면으로 비교)
  pout: "Fcl_MTH_Angry",         // 입을 다문 채 내밀고 입꼬리를 내림(화나다 사전 영상 사진과 비교해 고름)
};
function registerExtraExpressions(vrm: VRM) {
  const em = vrm.expressionManager;
  if (!em) return;
  for (const [name, morph] of Object.entries(EXTRA_EXPRESSIONS)) {
    if (em.getExpression(name)) continue;
    const expr = new VRMExpression(name);
    vrm.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      const dict = mesh.isMesh ? mesh.morphTargetDictionary : undefined;
      if (!dict) return;
      const key = Object.keys(dict).find((k) => k === morph || k.endsWith(`.${morph}`));
      if (key !== undefined) expr.addBind(new VRMExpressionMorphTargetBind({ primitives: [mesh], index: dict[key], weight: 1 }));
    });
    expr.isBinary = false;
    vrm.scene.add(expr);
    em.registerExpression(expr);
  }
}
/** 단어 표정 트랙(scripts/face_track.py)의 채널 이름. 몸짓 동작의 위치 기반 트랙과 구분하는 데 쓴다 */
const WORD_FACE_CHANNELS = ["browDown", "browUp", "squint", "aa", "ee", "ou"];

declare global {
  interface Window {
    __SUEON__?: Record<string, unknown>;
  }
}

/** 개발·자동 테스트용 훅. ?debug=1 일 때만 설치된다. */
function installDebugHook(vrm: VRM, player: MotionPlayer, skeleton: SkeletonOverlay | null, camera?: THREE.PerspectiveCamera) {
  const euler = new THREE.Euler();
  window.__SUEON__ = {
    ready: true,
    fingerBones: Object.keys(vrm.humanoid.humanBones).filter((b) =>
      /Thumb|Index|Middle|Ring|Little/.test(b),
    ),
    /** 실제 스킨 본(raw)의 월드 회전. 정규화 본에 쓴 값이 실제 메시에 전달됐는지 확인용 */
    rawWorldQuat(bone: VRMHumanBoneName) {
      const node = vrm.humanoid.getRawBoneNode(bone);
      if (!node) return null;
      node.updateWorldMatrix(true, false);
      const q = new THREE.Quaternion();
      node.getWorldQuaternion(q);
      return q.toArray();
    },
    /** 관절 각도를 직접 지정 (도 단위 XYZ). 포즈 제작 확인용 */
    setPoseDeg(pose: Record<string, [number, number, number]>) {
      for (const [bone, [x, y, z]] of Object.entries(pose)) {
        const node = vrm.humanoid.getNormalizedBoneNode(bone as VRMHumanBoneName);
        node?.quaternion.setFromEuler(euler.set((x * Math.PI) / 180, (y * Math.PI) / 180, (z * Math.PI) / 180));
      }
    },
    playerState: () => player.getState(),
    seek: (t: number) => player.seek(t),
    /** 동작 파일 하나를 바로 올리고 0초 자세에서 멈춘다 (검증용: 이후 seek + bonePositions로 프레임별 관절 위치 측정) */
    async loadClipUrl(url: string) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const clip = validateClip(await res.json());
      player.load([clip]);
      player.seek(0);
      return { duration: clip.duration, keyframes: clip.keyframes.length };
    },
    currentClip: () => player.getCurrentClip(),
    poseSafetyStats: () => player.getPoseSafetyStats(),
    setPoseSafetyEnabled: (value: boolean) => player.setPoseSafetyEnabled(value),
    /** 정규화 본의 월드 위치. 원본 관절(skeletonFrame)과 방향 비교용 */
    bonePositions(bones: VRMHumanBoneName[]) {
      const v = new THREE.Vector3();
      return Object.fromEntries(bones.map((b) => {
        const node = vrm.humanoid.getNormalizedBoneNode(b);
        if (!node) return [b, null];
        node.updateWorldMatrix(true, false);
        return [b, node.getWorldPosition(v).toArray()];
      }));
    },
    /** 정면(+Z)에서 -Z로 광선을 쏴 몸 표면 깊이를 잰다. 몸통 앞면 측정용 */
    raycastFront(x: number, y: number) {
      vrm.scene.updateMatrixWorld(true);
      const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 1), new THREE.Vector3(0, 0, -1));
      return ray.intersectObject(vrm.scene, true).map((h) => ({
        z: h.point.z,
        mesh: h.object.name,
        material: (Array.isArray((h.object as THREE.Mesh).material) ? "" : ((h.object as THREE.Mesh).material as THREE.Material).name),
      }));
    },
    /** VRM 표정 값 지정(0~1). 비수지 표정 근사 확인용 */
    setExpression(name: string, weight: number) { vrm.expressionManager?.setValue(name, weight); },
    /** 지금 표정 값 읽기. 입 모양·질문 표정 확인용 */
    expressionValues: (names: string[]) => Object.fromEntries(names.map((n) => [n, vrm.expressionManager?.getValue(n) ?? null])),
    /** 얼굴 모프(Fcl_*) 하나를 직접 지정(0~1). 표정에 쓸 모프를 눈으로 고르는 용도. 표정 관리자가 같은 모프를 쓰면 덮어쓴다 */
    setMorph(name: string, weight: number) {
      let n = 0;
      vrm.scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        const dict = mesh.isMesh ? mesh.morphTargetDictionary : undefined;
        const key = dict && Object.keys(dict).find((k) => k === name || k.endsWith(`.${name}`));
        if (dict && key !== undefined && mesh.morphTargetInfluences) { mesh.morphTargetInfluences[dict[key]] = weight; n++; }
      });
      return n;
    },
    /** 카메라 위치·바라보는 점 지정(미터). 얼굴 표정을 크게 보고 확인하는 용도. 창 크기가 바뀌면 원래 위치로 돌아간다 */
    setCamera(pos: [number, number, number], look: [number, number, number], fov?: number) {
      if (!camera) return false;
      if (fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
      camera.position.set(...pos);
      camera.lookAt(...look);
      return true;
    },
    /** 지금 카메라 위치·화각·화면비. 손 확대 구도 확인용 */
    cameraState: () => camera ? { pos: camera.position.toArray(), fov: camera.fov, aspect: camera.aspect } : null,
    /** 마지막으로 그린 원본 관절 프레임 (?skeleton=1) */
    skeletonFrame: () => skeleton?.lastFrame ?? null,
  };
}

/** 손 확대 화면 가장자리 여유(화면 반폭·반높이의 비율) */
const HAND_VIEW_MARGIN = 0.05;
/** 몸 옆으로 늘어뜨린 손(손목이 엉덩이보다 아래)을 손 확대 구도 계산에서 뺄지. 빼지 않으면 거의 모든 단어에서 확대가 되지 않는다 */
const HAND_VIEW_SKIP_HANGING = true;
/** 단어마다 구도를 따로 잡고 단어 사이에 카메라를 천천히 옮길지. false(지금)면 문장 전체를 한 구도로 고정한다.
 *  시나리오 1·2 문장 19개를 재 보니 true여도 확대가 거의 늘지 않았다(중앙 1.18배 그대로, 가장 큰 문장만 1.19→1.29배).
 *  거의 모든 단어에서 허리 높이에 내려놓은 손의 손끝이 화면 아래 끝을 정하기 때문이다 */
const HAND_VIEW_ADAPTIVE = false;
/** 손목이 엉덩이 높이 + 이 값(m)보다 낮으면 쉬는 손으로 보고 구도 계산에서 뺀다.
 *  0(지금): 몸 옆으로 늘어뜨린 손만 뺀다. 0.08로 올리면 허리 앞에 내려놓은 손(기본 자세, 수어 중 쉬는 손)도 빠져
 *  더 크게 확대되지만 그 손의 손끝은 화면 아래로 잘린다 */
const HAND_VIEW_REST_BAND = 0;
/** 단어 사이 카메라 옮기기: 앞 단어 끝과 다음 단어 시작에서 각각 최대 이만큼(초) 더 써서 천천히 옮긴다 */
const HAND_VIEW_MOVE_PAD = 0.4;
/** 카메라 최고 속도(m/s). 넘으면 두 단어를 한 구도로 묶어 움직이지 않는다 */
const HAND_VIEW_MAX_SPEED = 0.6;
/** 화면 위쪽 문장 말풍선(.bubble: 위 10px + 높이 약 42px)이 얼굴(이마 아래)을 가리지 않게 비워 둘 높이(px).
 *  머리카락 윗부분은 말풍선 뒤로 들어가도 되고, 머리 꼭대기는 화면 밖으로 나가지 않는다 */
const HAND_VIEW_TOP_RESERVE_PX = 60;

type FitPoint = [number, number, number, number];

/**
 * 손 확대 구도: 정면에서 수평으로 바라보는 카메라(0, cy, dist)가 모든 점(반지름 포함)을
 * 화면 가장자리 margin 안쪽에 담는 가장 가까운 거리를 이분 탐색으로 찾는다.
 * facePts(얼굴 윗부분)는 위쪽에서 topReserve만큼 더 아래에 있어야 한다(말풍선에 가리지 않게).
 * 점이 카메라에 가까울수록(z가 클수록) 크게 보이는 원근을 그대로 계산한다.
 * margin은 반폭·반높이의 비율, topReserve는 화면 전체 높이의 비율.
 */
type HandFrame = { dist: number; cy: number };
type HandFit = { fov: number; aspect: number; margin: number; topReserve: number };

/** dist에서 모든 점이 들어오는 카메라 높이 cy의 범위. 들어올 수 없으면 null */
function handCyRange(pts: FitPoint[], facePts: FitPoint[], dist: number, f: HandFit): [number, number] | null {
  const t = Math.tan(THREE.MathUtils.degToRad(f.fov / 2));
  const th = t * (1 - f.margin), thFace = t * (1 - f.margin - 2 * f.topReserve);
  let lo = -Infinity, hi = Infinity;
  for (const [x, y, z, r] of pts) {
    const depth = dist - z;
    if (depth <= 0.2) return null;
    if (Math.abs(x) + r > depth * th * f.aspect) return null;
    lo = Math.max(lo, y + r - depth * th);
    hi = Math.min(hi, y - r + depth * th);
  }
  for (const [, y, z, r] of facePts) lo = Math.max(lo, y + r - (dist - z) * thFace);
  return lo <= hi ? [lo, hi] : null;
}

/** 카메라 (0, cy, dist)가 모든 점을 담는지 */
function handFrameFits(fr: HandFrame, pts: FitPoint[], facePts: FitPoint[], f: HandFit) {
  const r = handCyRange(pts, facePts, fr.dist, f);
  return !!r && fr.cy >= r[0] - 1e-6 && fr.cy <= r[1] + 1e-6;
}

/**
 * 손 확대 구도: 정면에서 수평으로 바라보는 카메라(0, cy, dist)가 모든 점(반지름 포함)을
 * 화면 가장자리 margin 안쪽에 담는 가장 가까운 거리를 이분 탐색으로 찾는다.
 * facePts(얼굴 윗부분)는 위쪽에서 topReserve만큼 더 아래에 있어야 한다(말풍선에 가리지 않게).
 * 점이 카메라에 가까울수록(z가 클수록) 크게 보이는 원근을 그대로 계산한다.
 * margin은 반폭·반높이의 비율, topReserve는 화면 전체 높이의 비율.
 * 담기는 (cy, dist)의 모임은 볼록해서, 두 구도가 같은 자세를 담으면 그 사이 어느 구도도 그 자세를 담는다.
 */
export function fitHandView(pts: FitPoint[], fovDeg: number, aspect: number, margin: number, topReserve = 0, facePts: FitPoint[] = []): HandFrame {
  const f = { fov: fovDeg, aspect, margin, topReserve };
  const mid = (d: number) => { const r = handCyRange(pts, facePts, d, f); return r ? (r[0] + r[1]) / 2 : null; };
  let a = 0.6, b = 6;
  if (!pts.length || mid(b) === null) return { dist: 2.2, cy: 1.27 };
  for (let i = 0; i < 30; i++) { const m = (a + b) / 2; if (mid(m) === null) a = m; else b = m; }
  return { dist: b, cy: mid(b)! };
}

export default function AvatarStage({ onPlayer, onStatus, viewMode = "upper", expression = null, children }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const viewModeRef = useRef(viewMode);
  const resizeRef = useRef<(() => void) | null>(null);
  const expressionRef = useRef(expression);
  useEffect(() => { expressionRef.current = expression; }, [expression]);
  useEffect(() => {
    viewModeRef.current = viewMode;
    resizeRef.current?.();
  }, [viewMode]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    let raf = 0;
    let vrm: VRM | null = null;
    let player: MotionPlayer | null = null;
    const params = new URLSearchParams(window.location.search);
    // ?debug=1&skeleton=1: 원본 3D 키포인트를 아바타 위에 겹쳐 그리는 개발용 비교 화면
    const skeleton = process.env.NODE_ENV !== "production" && params.has("debug") && params.get("skeleton") === "1"
      ? new SkeletonOverlay() : null;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    } catch {
      const msg = "이 브라우저에서 3D 화면(WebGL)을 사용할 수 없습니다. 하드웨어 가속을 켜거나 다른 브라우저를 사용해 주세요.";
      setFailed(msg);
      onStatus({ kind: "error", message: msg });
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, window.innerWidth < 720 ? 1.5 : 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    // 원래 VRM 모델은 유지하되, 손형을 읽기 쉬운 상반신 구도로 촬영한다.
    const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 20);
    camera.position.set(0, 1.3, 2.2);
    camera.lookAt(0, 1.26, 0);

    scene.add(new THREE.HemisphereLight(0xffffff, 0x8a94a6, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(0.6, 1.8, 2.2);
    scene.add(key);
    if (skeleton) scene.add(skeleton.object);

    const resize = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      renderer.setSize(w, h, false);
      if (!w || !h) return;
      camera.aspect = w / h;
      // 세로 화면에서는 전신 대신 상반신을 보여 주고, 손 확대는 사용자에게 선택권을 준다.
      const narrow = w < 500;
      const middle = w >= 500 && w < 800;
      camera.updateProjectionMatrix();
      // 손 확대 모드에서는 다음 프레임에 followHands가 새 화면비로 구도를 다시 잡는다
      if (viewModeRef.current === "hands") { handCam.snap = true; return; }
      camera.position.set(0, 1.31, narrow ? 2.4 : middle ? 2.2 : 1.95);
      camera.lookAt(0, 1.27, 0);
    };
    // 손 확대: 손을 따라 카메라를 흔들지 않는다. 대신 문장을 넣을(또는 다시 재생할) 때마다 재생될 자세 전체를
    // 미리 그대로 따라 해 보고(MotionPlayer.measureTimeline), 손가락·손·팔꿈치·머리(꼭대기·턱·옆·이마)가
    // 화면 가장자리 여유 안에 들어오는 가장 가까운 구도를 단어마다 잡는다(HAND_VIEW_ADAPTIVE).
    // 단어 사이에는 앞 단어 끝 ~ 다음 단어 시작 동안 카메라를 천천히 옮긴다. 옮기는 동안 보이는 자세는
    // 앞뒤 두 구도에 모두 담기도록 계산하므로(담기는 구도의 모임이 볼록함) 옮기는 중에도 잘리지 않는다.
    // 몸 옆으로 늘어뜨린 손(손목이 엉덩이 높이보다 아래)만 구도 계산에서 뺀다.
    type HandSample = { u: number; pts: FitPoint[]; face: FitPoint[] };
    type HandWin = { s: number; e: number; from: HandFrame; to: HandFrame };
    const handCam = {
      snap: true, version: -1, adaptive: HAND_VIEW_ADAPTIVE, restBand: HAND_VIEW_REST_BAND,
      plan: null as null | { off: number[]; base: HandFrame; wins: HandWin[]; maxSpeed: number; frames: HandFrame[] },
    };
    const headUp = new THREE.Vector3();
    let headTopOffset = 0; // 머리 뼈 → 머리 꼭대기(머리카락 포함) 높이. 처음 한 번 잰다
    const buildHandPlan = (model: VRM, p: MotionPlayer) => {
      const node = (b: VRMHumanBoneName) => model.humanoid.getNormalizedBoneNode(b);
      const pos = (b: VRMHumanBoneName) => { const n = node(b); return n ? n.getWorldPosition(new THREE.Vector3()) : null; };
      if (!headTopOffset) {
        const top = new THREE.Box3().setFromObject(model.scene).max.y;
        const head = pos("head")?.y ?? 1.39;
        headTopOffset = Number.isFinite(top) && top > head ? top - head : 0.23;
      }
      // 점 = [x, y, z, 반지름(m)]. 반지름은 손끝·팔 두께·머리카락 여유
      const samples: (HandSample & { clip: number; local: number })[] = [];
      const measure = (clip: number, local: number) => {
        const pts: FitPoint[] = [], face: FitPoint[] = [];
        const add = (v: THREE.Vector3 | null, r: number, to = pts) => { if (v) to.push([v.x, v.y, v.z, r]); };
        const hipsY = pos("hips")?.y ?? 0.9;
        for (const side of ["left", "right"] as const) {
          const hand = pos(`${side}Hand`);
          add(pos(`${side}LowerArm`), 0.05); // 팔꿈치
          // 몸 옆으로 늘어뜨린 손(손목이 엉덩이 높이보다 아래)은 수어 공간이 아니므로 구도 계산에서 뺀다
          if (!hand || (HAND_VIEW_SKIP_HANGING && hand.y < hipsY + handCam.restBand)) continue;
          add(hand, 0.05);
          for (const f of ["Thumb", "Index", "Middle", "Ring", "Little"] as const) add(pos(`${side}${f}Distal`), 0.03);
        }
        // 머리: 꼭대기(머리카락 포함), 턱·얼굴 앞, 양옆. 고개 숙임·끄덕임·젓기(최대 약 20도)는 반지름 여유로 받는다
        const head = pos("head"), neck = pos("neck");
        if (head && neck) {
          headUp.subVectors(head, neck).normalize();
          add(head.clone().addScaledVector(headUp, headTopOffset), 0.04);
          add(head.clone().addScaledVector(headUp, -0.09).add(new THREE.Vector3(0, 0, 0.12)), 0.05);
          add(head.clone().add(new THREE.Vector3(0.1, 0.05, 0)), 0.03);
          add(head.clone().add(new THREE.Vector3(-0.1, 0.05, 0)), 0.03);
          // 이마: 눈(머리 뼈 위 약 6cm)과 눈썹 위로 6cm 더. 표정(눈썹)이 말풍선 아래에 오게 한다
          add(head.clone().addScaledVector(headUp, 0.12).add(new THREE.Vector3(0, 0, 0.1)), 0.02, face);
        }
        samples.push({ clip, local, u: 0, pts, face });
      };
      // 0.02초 간격: 쉬던 손이 빠르게 올라오는 순간(0.2초에 15cm 남짓)도 놓치지 않게
      const info = p.measureTimeline(0.02, measure);
      const n = info.clips.length;
      const off = [0];
      for (const c of info.clips) off.push(off[off.length - 1] + c.len);
      for (const smp of samples) smp.u = off[smp.clip] + smp.local;
      const fitOpt: HandFit = {
        fov: camera.fov, aspect: camera.aspect, margin: HAND_VIEW_MARGIN,
        topReserve: mount.clientHeight > 0 ? Math.min(0.25, HAND_VIEW_TOP_RESERVE_PX / mount.clientHeight) : 0,
      };
      const within = (lo: number, hi: number) => samples.filter((smp) => smp.u >= lo - 1e-6 && smp.u <= hi + 1e-6);
      const fitOf = (lo: number, hi: number) => {
        const sel = within(lo, hi);
        return fitHandView(sel.flatMap((x) => x.pts), fitOpt.fov, fitOpt.aspect, fitOpt.margin, fitOpt.topReserve, sel.flatMap((x) => x.face));
      };
      const fitsAll = (fr: HandFrame, lo: number, hi: number) => {
        const sel = within(lo, hi);
        return handFrameFits(fr, sel.flatMap((x) => x.pts), sel.flatMap((x) => x.face), fitOpt);
      };
      const old: HandFrame = { dist: camera.position.z, cy: camera.position.y };
      if (!handCam.adaptive || n <= 1) {
        const all = fitOf(-Infinity, Infinity);
        // 단어 하나(또는 고정 구도): 넣는 순간 지금 카메라가 처음 옮겨 가는 자세를 담으면 그동안 천천히 옮기고, 아니면 바로 바꾼다
        const e0 = n ? info.clips[0].inEnd + Math.min(HAND_VIEW_MOVE_PAD, (info.clips[0].len - info.clips[0].inEnd) / 2) : 0;
        const slow = e0 > 0 && (1.5 * Math.hypot(all.dist - old.dist, all.cy - old.cy)) / e0 <= HAND_VIEW_MAX_SPEED;
        const from = n && slow && fitsAll(old, 0, e0) ? old : all;
        return { off, base: from, wins: n ? [{ s: 0, e: e0, from, to: all }] : [], maxSpeed: 0, frames: [all] };
      }
      // 단어 k로 넘어가는 창: 앞 단어 끝 PAD초 + 옮겨 들어가기 + 다음 단어 시작 PAD초(핵심 구간 절반을 넘지 않게)
      const core = (i: number) => info.clips[i].len - info.clips[i].inEnd;
      const ws: number[] = [0], we: number[] = [info.clips[0].inEnd + Math.min(HAND_VIEW_MOVE_PAD, core(0) / 2)];
      for (let k = 1; k < n; k++) {
        ws.push(off[k] - Math.min(HAND_VIEW_MOVE_PAD, core(k - 1) / 2));
        we.push(off[k] + info.clips[k].inEnd + Math.min(HAND_VIEW_MOVE_PAD, core(k) / 2));
      }
      // 단어 묶음마다 구도 하나: 묶음 범위 = 첫 단어 창 시작 ~ 다음 묶음 창 끝(마지막은 돌아가기·기본 자세까지)
      let groups = Array.from({ length: n }, (_, i) => [i, i]);
      let frames: HandFrame[] = [];
      const speedOf = (k: number, a: HandFrame, b: HandFrame) => (1.5 * Math.hypot(b.dist - a.dist, b.cy - a.cy)) / (we[k] - ws[k]);
      for (;;) {
        frames = groups.map(([a, b]) => fitOf(ws[a], b === n - 1 ? Infinity : we[b + 1]));
        // 너무 빨리 옮겨야 하는 곳은 두 묶음을 합쳐 한 구도로 둔다
        const j = groups.findIndex((g, i) => i > 0 && speedOf(g[0], frames[i - 1], frames[i]) > HAND_VIEW_MAX_SPEED);
        if (j < 0) break;
        groups = [...groups.slice(0, j - 1), [groups[j - 1][0], groups[j][1]], ...groups.slice(j + 1)];
      }
      // 문장 시작: 지금 카메라가 첫 창의 자세를 모두 담고 너무 빠르지 않으면 천천히 옮기고, 아니면 바로 바꾼다
      const from0 = fitsAll(old, ws[0], we[0]) && speedOf(0, old, frames[0]) <= HAND_VIEW_MAX_SPEED ? old : frames[0];
      const wins: HandWin[] = [{ s: ws[0], e: we[0], from: from0, to: frames[0] }];
      let maxSpeed = 0;
      for (let i = 1; i < groups.length; i++) {
        const k = groups[i][0];
        wins.push({ s: ws[k], e: we[k], from: frames[i - 1], to: frames[i] });
        maxSpeed = Math.max(maxSpeed, speedOf(k, frames[i - 1], frames[i]));
      }
      return { off, base: from0, wins, maxSpeed, frames };
    };
    const followHands = () => {
      const model = vrm;
      if (!model || !player || viewModeRef.current !== "hands") return;
      const version = player.getQueueVersion();
      if (handCam.snap || version !== handCam.version || !handCam.plan) {
        handCam.plan = buildHandPlan(model, player);
        handCam.snap = false;
        handCam.version = version;
      }
      const plan = handCam.plan;
      const pr = player.getProgress();
      const u = plan.off[Math.min(pr.index, plan.off.length - 1)] + pr.local;
      let fr = plan.base;
      for (const w of plan.wins) {
        if (u >= w.e) { fr = w.to; continue; }
        if (u > w.s) {
          const k = (u - w.s) / (w.e - w.s), e = k * k * (3 - 2 * k);
          fr = { dist: w.from.dist + (w.to.dist - w.from.dist) * e, cy: w.from.cy + (w.to.cy - w.from.cy) * e };
        } else fr = w.from;
        break;
      }
      camera.position.set(0, fr.cy, fr.dist);
      camera.lookAt(0, fr.cy, 0);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    resizeRef.current = resize;
    resize();

    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    onStatus({ kind: "loading", progress: 0 });

    loader.load(
      AVATAR_URL,
      (gltf) => {
        if (disposed) return;
        const loaded = gltf.userData.vrm as VRM | undefined;
        if (!loaded) {
          const msg = "아바타 파일에서 VRM 정보를 찾지 못했습니다.";
          setFailed(msg);
          onStatus({ kind: "error", message: msg });
          return;
        }
        VRMUtils.removeUnnecessaryVertices(gltf.scene);
        VRMUtils.combineSkeletons(gltf.scene);
        loaded.scene.traverse((o) => (o.frustumCulled = false));
        vrm = loaded;
        registerExtraExpressions(vrm);
        scene.add(vrm.scene);

        player = new MotionPlayer(vrm);
        // ?poseSafety=0: 개발 환경에서 원본과 보정 결과를 비교하기 위한 옵션.
        if (process.env.NODE_ENV !== "production" &&
            new URLSearchParams(window.location.search).get("poseSafety") === "0") {
          player.setPoseSafetyEnabled(false);
        }
        if (process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).has("debug")) {
          installDebugHook(vrm, player, skeleton, camera);
          const hook = window.__SUEON__!, pl = player;
          /** 손 확대 구도 계획(단어별 구도·카메라 옮기기 창·최고 속도) */
          hook.handPlan = () => handCam.plan;
          /** 화면 그리기 없이 재생을 dt초 진행하고 손 확대 카메라를 갱신한다(자동 측정용) */
          hook.stepHands = (dt: number) => { pl.update(dt); followHands(); };
          hook.replay = () => pl.replay();
          /** 단어별 구도(true)와 문장 전체 한 구도(false)를 바꿔 비교 */
          hook.setHandAdaptive = (v: boolean) => { handCam.adaptive = v; handCam.snap = true; };
          hook.setHandRestBand = (v: number) => { handCam.restBand = v; handCam.snap = true; };
        }
        onPlayer(player);
        onStatus({ kind: "ready" });
      },
      (ev) => {
        if (ev.total) onStatus({ kind: "loading", progress: ev.loaded / ev.total });
      },
      (err) => {
        const msg = `아바타를 불러오지 못했습니다: ${err instanceof Error ? err.message : String(err)}`;
        setFailed(msg);
        onStatus({ kind: "error", message: msg });
      },
    );

    const clock = new THREE.Clock();
    // 표정 가중치: 재생(일시정지 포함) 중에만 목표값으로, 끝나면 0으로 서서히
    const faceWeights: Record<string, number> = { surprised: 0, angry: 0, aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, blink: 0, browDown: 0, browUp: 0, squint: 0, browSad: 0, pout: 0 };
    const headQ = new THREE.Quaternion();
    let headTouched = false;
    const updateFace = (dt: number) => {
      const em = vrm?.expressionManager;
      if (!em || !player) return;
      const state = player.getState();
      const active = state.status === "playing" || state.status === "paused";
      // 원본 얼굴 트랙이 있는 동작: 원본 영상의 얼굴 좌표에서 뽑은 표정 값을 쓴다(몸짓 동작의 눈썹·눈·입·고개, 감정 단어의 눈썹·눈·입)
      const clip = active ? player.getCurrentClip() : null;
      const face = clip?.face;
      const head = vrm?.humanoid.getNormalizedBoneNode("head");
      let targets: Record<string, number> | null = null;
      // 원본 문장 통째 동작(source_sentence 있음)은 눈썹·고개까지 원본 그대로.
      // 단어 동작은 그 단어가 원래 있던 문장의 질문/평서 표정을 따라가므로, 입 모양·눈 깜빡임만 원본에서 쓰고
      // 눈썹(질문 표시)은 지금 문장의 규칙 표정, 고개는 쓰지 않는다.
      const wholeSentence = !!clip?.retarget?.source_sentence;
      const wordFace = !!face?.channels && WORD_FACE_CHANNELS.every((c, i) => face.channels[i] === c);
      if (face?.frames.length && wordFace) {
        // 단어 표정 트랙: 그 단어 사전 영상의 눈썹·눈·입 표정.
        // 문장이 질문이면 눈썹과 눈은 질문 표지(규칙 표정: 눈썹 올림·눈 크게)를 따르고, 입만 단어 트랙을 쓴다
        // (12-09 사용자 결정: "질문은 보통 눈이 커지지 않나? 입만 단어 표정을 따르게"). 한 얼굴에 찡그림과 눈썹 올림이 섞이지 않게 한다.
        const fr = face.frames[Math.min(face.frames.length - 1, Math.max(0, Math.round(state.time * face.fps)))];
        const rule = expressionRef.current;
        const v: Record<string, number> = Object.fromEntries(face.channels.map((c, i) => [c, fr[i] ?? 0]));
        const mouthPart = { aa: v.aa, ee: v.ee, ou: v.ou, pout: v.pout ?? 0 };
        targets = rule
          ? { surprised: rule.name === "surprised" ? rule.weight : 0, angry: rule.name === "angry" ? rule.weight : 0, ...mouthPart }
          : { browDown: v.browDown, browUp: v.browUp, squint: v.squint, browSad: v.browSad ?? 0, ...mouthPart };
      } else if (face?.frames.length) {
        const fr = face.frames[Math.min(face.frames.length - 1, Math.max(0, Math.round(state.time * face.fps)))];
        const rule = expressionRef.current;
        targets = wholeSentence
          ? { surprised: fr[0] * 0.8, angry: 0, blink: fr[1], aa: fr[2] }
          : { surprised: rule?.name === "surprised" ? rule.weight : 0, angry: rule?.name === "angry" ? rule.weight : 0, blink: fr[1], aa: fr[2] };
        if (head && wholeSentence) { headQ.set(fr[3], fr[4], fr[5], fr[6]); head.quaternion.slerp(headQ, Math.min(1, dt * 12)); headTouched = true; }
      }
      // 규칙 표정의 턱 당김: 고개 몸짓 동작(원본 고개 트랙)이 없을 때만, 재생 중에 고개를 살짝 숙인다
      const chin = active && !(face?.frames.length && wholeSentence) ? expressionRef.current?.chin ?? 0 : 0;
      if (head && chin) {
        headQ.setFromAxisAngle(X_AXIS, THREE.MathUtils.degToRad(chin));
        head.quaternion.slerp(headQ, Math.min(1, dt * EXPRESSION_RATE * 2));
        headTouched = true;
      } else if (!(face?.frames.length && wholeSentence) && head && headTouched) {
        head.quaternion.slerp(headQ.identity(), Math.min(1, dt * 6));
        if (head.quaternion.angleTo(headQ) < 1e-3) { head.quaternion.identity(); headTouched = false; }
      }
      const want = !targets && expressionRef.current && active ? expressionRef.current : null;
      // 규칙형 입 모양(마우딩 근사): 원본 얼굴 트랙이 없는 단어 동작의 핵심 구간 동안 단어 글자의 모음 모양으로 입을 작게 연다
      const seg = clip?.retarget?.gloss_segments?.[0];
      const mouth = !targets && active && clip?.retarget?.gloss && seg
        ? mouthAt(clip.retarget.gloss, seg[1], seg[2], state.time) : null;
      for (const name of Object.keys(faceWeights)) {
        const target = targets ? targets[name] ?? 0
          : mouth && name in mouth ? mouth[name as Viseme]
          : want?.name === name ? want.weight : 0;
        const cur = faceWeights[name];
        // 원본 얼굴 트랙과 입 모양은 빠르게 따라가고(초당 10, 입 모양은 최대 0.35라 약 0.035초), 규칙 표정은 부드럽게(초당 3) 들어오고 빠진다
        const step = (targets || (mouth && name in mouth) ? 10 : EXPRESSION_RATE) * dt;
        const next = Math.abs(target - cur) <= step ? target : cur + Math.sign(target - cur) * step;
        if (next !== cur) { faceWeights[name] = next; em.setValue(name, next); }
      }
    };
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const dt = clock.getDelta();
      // 저사양 기기에서도 재생 시각은 실제 프레임 간격을 따른다.
      // 물리 갱신의 급격한 도약만 제한한다.
      if (document.visibilityState === "visible") {
        player?.update(dt);
        updateFace(Math.min(dt, 0.05));
        vrm?.update(Math.min(dt, 0.05));
        skeleton?.update(player);
        followHands();
      }
      renderer.render(scene, camera);
    };
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      resizeRef.current = null;
      onPlayer(null);
      if (vrm) VRMUtils.deepDispose(vrm.scene);
      skeleton?.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      delete window.__SUEON__;
    };
    // onPlayer/onStatus는 부모에서 안정된 함수로 전달된다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="stage">
      <div ref={mountRef} className="stage-canvas" aria-label="수어 아바타 3D 화면" role="img" />
      {failed && <p className="stage-error">{failed}</p>}
      {children}
    </div>
  );
}
