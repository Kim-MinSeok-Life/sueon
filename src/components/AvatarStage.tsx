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
function installDebugHook(vrm: VRM, player: MotionPlayer, skeleton: SkeletonOverlay | null) {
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
    /** 마지막으로 그린 원본 관절 프레임 (?skeleton=1) */
    skeletonFrame: () => skeleton?.lastFrame ?? null,
  };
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
      // 손 확대 모드에서는 followHands가 상반신 수어 공간에 맞춰 카메라를 한 번 고정한다
      if (viewModeRef.current === "hands") { handCam.snap = true; return; }
      camera.position.set(0, 1.31, narrow ? 2.4 : middle ? 2.2 : 1.95);
      camera.lookAt(0, 1.27, 0);
    };
    // 손 확대: 손을 따라 카메라를 움직이지 않고, 수어 손이 움직이는 공간(허리~턱, 양 어깨 너비)에 고정해 가까이 보여 준다.
    // 손이 쉬고 있을 때도 하반신이 아니라 이 상반신 공간이 그대로 보이고, 화면이 흔들리지 않는다.
    const handCam = { snap: true };
    const tmpV = new THREE.Vector3();
    const followHands = () => {
      const model = vrm;
      if (!model || viewModeRef.current !== "hands" || !handCam.snap) return;
      const y = (bone: Parameters<typeof model.humanoid.getRawBoneNode>[0], d: number) => model.humanoid.getRawBoneNode(bone)?.getWorldPosition(tmpV).y ?? d;
      const hipsY = y("hips", 0.9), neckY = y("neck", 1.38);
      const shoulderX = Math.abs(model.humanoid.getRawBoneNode("leftUpperArm")?.getWorldPosition(tmpV).x ?? 0.18);
      // 머리 꼭대기: 모델 전체 경계 상자의 맨 위(머리카락 포함). 못 구하면 목 + 0.3
      const headTop = new THREE.Box3().setFromObject(model.scene).max.y;
      // 아래: 허리 조금 위, 위: 머리 꼭대기 조금 위(얼굴 표정이 잘리지 않게). 가로: 어깨 바깥으로 손이 나가는 여유
      const bottom = hipsY + 0.08, top = (Number.isFinite(headTop) && headTop > neckY ? headTop : neckY + 0.3) + 0.03;
      const halfH = (top - bottom) / 2, halfW = shoulderX + 0.16;
      const cy = (top + bottom) / 2;
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const dist = Math.max(halfH / tanHalf, halfW / (tanHalf * camera.aspect)) + 0.12;
      camera.position.set(0, cy + 0.02, dist);
      camera.lookAt(0, cy, 0);
      handCam.snap = false;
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
        if (process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).has("debug")) installDebugHook(vrm, player, skeleton);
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
    const faceWeights: Record<string, number> = { surprised: 0, angry: 0, aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, blink: 0, browDown: 0, browUp: 0, squint: 0 };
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
        // 단어 표정 트랙: 그 단어 사전 영상의 눈썹·눈·입 표정. 문장이 질문이면 눈썹은 질문 표지(규칙 표정)가 우선하고
        // 단어 눈썹은 쓰지 않는다(한 얼굴에 찡그림과 눈썹 올림이 섞이지 않게). 눈·입은 그대로 쓴다.
        const fr = face.frames[Math.min(face.frames.length - 1, Math.max(0, Math.round(state.time * face.fps)))];
        const rule = expressionRef.current;
        const v = Object.fromEntries(face.channels.map((c, i) => [c, fr[i] ?? 0]));
        targets = rule
          ? { surprised: rule.name === "surprised" ? rule.weight : 0, angry: rule.name === "angry" ? rule.weight : 0,
              squint: v.squint, aa: v.aa, ee: v.ee, ou: v.ou }
          : { browDown: v.browDown, browUp: v.browUp, squint: v.squint, aa: v.aa, ee: v.ee, ou: v.ou };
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
