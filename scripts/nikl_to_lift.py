#!/usr/bin/env python3
"""국립국어원 한국수어사전 영상의 MediaPipe Holistic 좌표 → lift_2d.py / retarget_vrm.py 입력으로 바꾸는 어댑터.

입력(로컬 전용, nikl_data/extract_mp.py 결과): {'id', 'fps', 'width', 'height', 'frames': [
    {'pose': 33×[x,y,z,가시도] 화면 정규화, 'pose_world': 33×[x,y,z,가시도] 엉덩이 중심 미터,
     'lh'/'rh': 21×[x,y,z] 화면 정규화(z는 손목 기준 상대 깊이, x와 비슷한 축척) 또는 null, 'face': 478점}]}
- Holistic의 lh/rh는 수어자 기준 왼손/오른손이다(lh 손목이 pose 15 '왼 손목'과 겹치는 것을 확인).
- 영상은 거울상이 아니다(수어자 왼어깨 pose 11이 화면 오른쪽).

두 가지 출력
1. to_lift_frames: lift_2d.lift_take가 받는 OpenPose 형식(BODY_25 + 손 21점, 점마다 x,y,신뢰도, 픽셀).
   신뢰도: 몸은 MediaPipe 가시도, 손은 검출되면 1, 없으면 0(→ lift_2d가 앞 프레임 손 모양 유지).
2. world_take: MediaPipe 자체 깊이로 만든 sueon-keypoints3d/v1(비교용).
   팔은 pose_world(미터), 손은 손 좌표의 z를 그대로 쓰고 아바타 손 크기로 축척해 pose_world 손목에 붙인다.

AI 생성·학습이 아니라 좌표 번호 대응과 축척 계산이다. 수어 정확성은 이 변환으로 판정할 수 없다.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

# 몸 관절 번호는 OpenPose BODY_25 순서
# 리타기팅에 쓰는 상체 관절 15개: 코, 목, 오른 어깨·팔꿈치·손목, 왼 어깨·팔꿈치·손목, 골반 중심, 오른·왼 골반, 눈·귀
UPPER_BODY = list(range(0, 10)) + [12, 15, 16, 17, 18]
# BODY_25 번호 → MediaPipe Pose 번호. 튜플은 두 점의 중점, None은 대응점 없음(신뢰도 0)
BODY25_FROM_MP = {
    0: 0,           # 코
    1: (11, 12),    # 목 = 두 어깨 중점
    2: 12, 3: 14, 4: 16,   # 오른 어깨·팔꿈치·손목
    5: 11, 6: 13, 7: 15,   # 왼 어깨·팔꿈치·손목
    8: (23, 24),    # 골반 중심 = 두 엉덩이 중점
    9: 24, 10: 26, 11: 28,  # 오른 엉덩이·무릎·발목
    12: 23, 13: 25, 14: 27,  # 왼 엉덩이·무릎·발목
    15: 5, 16: 2,   # 오른눈·왼눈(눈 중심)
    17: 8, 18: 7,   # 오른귀·왼귀
    19: 31, 20: None, 21: 29,  # 왼 엄지발가락·(새끼발가락 없음)·뒤꿈치
    22: 32, 23: None, 24: 30,  # 오른쪽 같음
}
DEPTH_M = 2.4   # world_take: lift_2d와 같게 카메라~몸통 거리를 더해 retarget_vrm의 카메라 기준 보정과 맞춘다
HAND_KEYS = {'left': 'lh', 'right': 'rh'}
WRIST_MP = {'left': 15, 'right': 16}
ELBOW_MP = {'left': 13, 'right': 14}
PALM_RAYS = [(0, 5), (0, 9), (0, 13), (0, 17)]


def load(path: str | Path) -> dict:
    return json.loads(Path(path).read_text(encoding='utf-8'))


def _body25(p: np.ndarray, scale) -> tuple[np.ndarray, np.ndarray]:
    """MediaPipe 33점(x,y,z,가시도) → BODY_25 좌표(축척 적용)와 신뢰도"""
    xyz, conf = np.zeros((25, 3)), np.zeros(25)
    for j, src in BODY25_FROM_MP.items():
        if src is None:
            continue
        idx = list(src) if isinstance(src, tuple) else [src]
        xyz[j] = p[idx, :3].mean(axis=0) * scale
        conf[j] = float(p[idx, 3].min())
    return xyz, conf


def _filled(frames: list, key: str) -> tuple[list, int]:
    """key가 없는(null) 프레임은 가장 가까운 앞 프레임(처음이면 뒤 프레임) 값으로 채운다. 반환: (목록, 채운 수)"""
    vals = [f.get(key) for f in frames]
    have = [i for i, v in enumerate(vals) if v is not None]
    if not have:
        raise ValueError(f'{key} 검출 프레임이 하나도 없음')
    out, filled, last = [], 0, vals[have[0]]
    for v in vals:
        if v is None:
            filled += 1
            out.append(last)
        else:
            last = v
            out.append(v)
    return out, filled


def hand_stats(lm: dict) -> dict:
    """손 검출 누락 통계: 없는 프레임 수, 가장 긴 연속 누락, 처음부터 없는 프레임 수"""
    res = {}
    for side, k in HAND_KEYS.items():
        miss = [f[k] is None for f in lm['frames']]
        run = best = 0
        for m in miss:
            run = run + 1 if m else 0
            best = max(best, run)
        lead = next((i for i, m in enumerate(miss) if not m), len(miss))
        res[side] = {'missing': int(sum(miss)), 'longest_gap': best, 'missing_from_start': lead, 'total': len(miss)}
    return res


# ---------------------------------------------------------------- 손 검출 누락 처리
SHORT_GAP_SEC = 0.25   # 이 길이 이하로 잠깐 못 찾은 손은 앞뒤 검출값 사이를 직선 보간
REST_SMOOTH_SEC = 0.08  # 쉼 자세 가중치 시간 평활(가우시안 sigma, 초) → 약 0.25초에 걸쳐 쉼↔동작 전환
DEPTH_SMOOTH_SEC = 0.07  # 2D→3D 복원 깊이(z) 시간 평활 sigma(초). 깊이 부호·크기 떨림 완화(방식 C에서 확인)


def hand_series(lm: dict, max_gap_sec: float = SHORT_GAP_SEC) -> tuple[dict, dict]:
    """손 21점 목록(프레임별 배열 또는 None). 앞뒤가 검출된 짧은 누락(max_gap_sec 이하)은 직선 보간으로 채운다.
    반환: ({'left': [...], 'right': [...]}, 보간한 프레임 수)"""
    fps = float(lm['fps'])
    max_gap = max(1, int(round(max_gap_sec * fps)))
    out, filled = {}, {}
    for side, k in HAND_KEYS.items():
        vals = [None if f[k] is None else np.asarray(f[k], float) for f in lm['frames']]
        have = [i for i, v in enumerate(vals) if v is not None]
        filled[side] = 0
        for a, b in zip(have, have[1:]):
            if 1 < b - a <= max_gap + 1:
                for i in range(a + 1, b):
                    t = (i - a) / (b - a)
                    vals[i] = vals[a] * (1 - t) + vals[b] * t
                    filled[side] += 1
        out[side] = vals
    return out, filled


def _gauss(x: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0 or len(x) < 3:
        return x
    r = int(np.ceil(sigma * 2.5))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    pad = np.concatenate([np.repeat(x[:1], r, 0), x, np.repeat(x[-1:], r, 0)])
    return np.array([np.tensordot(k, pad[i:i + 2 * r + 1], axes=(0, 0)) for i in range(len(x))])


def rest_weights(lm: dict) -> dict[str, np.ndarray]:
    """프레임별 '손을 내려 쉬는 중' 가중치(0=수어 동작, 1=쉼). 영상 2D만으로 판단하는 휴리스틱이다.
    - 손목 높이: 엉덩이선과의 높이 차 h(어깨폭 단위)가 0.18 이하면 쉼, 0.38 이상이면 동작, 사이는 선형
      (실측: 5개 단어 시작·끝의 쉬는 손목은 h≈0, '어디' 내내 내린 왼손 h≈0.16, 수어 중 손목은 h≈0.5~1.4.
       쉬는 손목은 화면 아래 끝에 걸려 가시도도 낮음)
    - 손을 못 찾았고 손목 가시도 < 0.5 이며 h < 0.7 이면 쉼(화면 밖·가려진 손을 '곧게 편 손'으로 붙잡지 않음)
    이후 5프레임 중앙값 + 가우시안(REST_SMOOTH_SEC) 평활. 허리 아래에서 하는 수어는 쉼으로 오판할 수 있다."""
    W, H = lm['width'], lm['height']
    poses, _ = _filled(lm['frames'], 'pose')
    P = np.array([np.asarray(p, float) for p in poses])  # (n, 33, 4)
    sw = np.median(np.hypot((P[:, 11, 0] - P[:, 12, 0]) * W, (P[:, 11, 1] - P[:, 12, 1]) * H))
    hip_y = (P[:, 23, 1] + P[:, 24, 1]) / 2 * H
    hands, _ = hand_series(lm)
    out = {}
    for side in ('left', 'right'):
        wy = P[:, WRIST_MP[side], 1] * H
        vis = P[:, WRIST_MP[side], 3]
        h = (hip_y - wy) / max(sw, 1e-6)
        w = np.clip((0.38 - h) / 0.2, 0, 1)  # h ≤ 0.18 쉼, h ≥ 0.38 동작('화장실'은 h≈0.5 높이에서 함)
        missing = np.array([v is None for v in hands[side]])
        w = np.where(missing & (vis < 0.5) & (h < 0.7), 1.0, w)
        med = np.array([np.median(w[max(0, i - 2):i + 3]) for i in range(len(w))])
        sm = _gauss(med, REST_SMOOTH_SEC * float(lm['fps']))
        out[side] = np.clip((sm - 0.1) / 0.8, 0, 1)  # 평활 꼬리(0.1 미만·0.9 초과)는 0·1로: 동작 중 손이 조금씩 내려가지 않게
    return out


# ---------------------------------------------------------------- 입력 좌표 떨림 줄이기
# MediaPipe 검출 좌표는 손이 멈춰 있어도 조금씩 일렁인다. 실측('어디'·'화장실'·'괜찮다' 방식 C, 멈춘 구간 손목, 아바타 축척):
# 6Hz 초과 성분은 화면 2D 0.2~0.3mm로 작지만 1.5~6Hz 성분이 0.96~2.12mm이고, 3D 복원 직후 2.7~7.5mm(깊이 = 제곱근이라 커짐),
# 깊이 평활 뒤에도 1.7~5.1mm로 남는다. 뒤 단계가 키우기 전에 맨 앞(검출 좌표)에서 줄이고, 깊이는 depth_denoise로 한 번 더 줄인다.
# 방식: One Euro 필터(Casiez 외, 2012, CHI '1€ Filter')처럼 느릴 때는 낮은 차단 주파수(강하게), 빠를 때는 높은 차단 주파수(약하게)를
# 쓰는 1차 저역 통과. 다만 실시간이 아니라 촬영본 전체를 한 번에 처리하므로 (1) 속도는 앞뒤 대칭 창으로 미리 구하고
# (2) 같은 차단 주파수 열로 앞→뒤, 뒤→앞 두 번 걸러 평균한다(지연 없음, 영 위상).
# 값을 고른 근거(시험 5단어, 화면 2D 단계에서 잼): 차단 1Hz면 멈춘 손목의 1.5~6Hz 일렁임이 '화장실' 0.96→0.54mm(아바타 축척)로 줄고,
# 속도 1당 30Hz·바닥 0.2면 '괜찮다' 턱 두드림(손 속도 대표값 0.8~1.1 어깨폭/초, 2.7Hz)의 왕복 폭이 그대로이고(18.3→18.5, 33.3→33.3mm)
# '화장실' 손 흔들기(3.7Hz)의 1.5~6Hz 성분은 7.5% 준다(5.97→5.52mm). 속도 1당 20Hz·바닥 0.1이면 10% 줄어(5.97→5.36) 더 약하게 잡았다.
JITTER_MIN_CUTOFF_HZ = 1.0    # 멈춘 구간의 차단 주파수
JITTER_BETA = 30.0            # 속도(어깨폭/초) 1당 차단 주파수 증가(Hz)
JITTER_SPEED_FLOOR = 0.2      # 이 속도(어깨폭/초, 아바타 축척 약 43mm/s)까지는 검출 흔들림으로 보고 차단 주파수를 올리지 않는다
JITTER_SPEED_SIGMA_SEC = 0.05  # 속도를 잴 때 좌표에 거는 가우시안 sigma(초)
JITTER_SPEED_HOLD_SEC = 0.1   # 속도 최댓값 유지 창(±초): 두드림처럼 방향이 바뀌는 순간(속도 0)에도 높은 차단 주파수 유지


def speed_envelope(x: np.ndarray, fps: float, unit_len: float) -> np.ndarray:
    """점 묶음 x (n, 점, 축)의 프레임별 속도 대표값(unit_len/초): 평활한 좌표의 차분 크기 → 점들 중 최댓값 →
    ±JITTER_SPEED_HOLD_SEC 최댓값 → 가우시안. 앞뒤 대칭이라 시간 밀림이 없다"""
    x = np.asarray(x, float)
    n = len(x)
    if n < 3:
        return np.zeros(n)
    sm = _gauss(x, JITTER_SPEED_SIGMA_SEC * fps)
    v = np.linalg.norm(np.gradient(sm, axis=0), axis=-1).max(axis=-1) * fps / max(unit_len, 1e-9)
    r = max(1, int(round(JITTER_SPEED_HOLD_SEC * fps)))
    mx = np.array([v[max(0, i - r):i + r + 1].max() for i in range(n)])
    return _gauss(mx, JITTER_SPEED_SIGMA_SEC * fps)


def adaptive_lowpass(x: np.ndarray, fps: float, cutoff_hz: np.ndarray) -> np.ndarray:
    """프레임마다 다른 차단 주파수(cutoff_hz, 길이 n)의 1차 저역 통과를 앞→뒤, 뒤→앞으로 걸러 평균(영 위상)"""
    x = np.asarray(x, float)
    n = len(x)
    if n < 3:
        return x.copy()
    alpha = 1.0 / (1.0 + fps / (2 * np.pi * np.maximum(np.asarray(cutoff_hz, float), 1e-3)))
    fwd, bwd = np.empty_like(x), np.empty_like(x)
    fwd[0], bwd[-1] = x[0], x[-1]
    for i in range(1, n):
        fwd[i] = fwd[i - 1] + alpha[i] * (x[i] - fwd[i - 1])
    for i in range(n - 2, -1, -1):
        bwd[i] = bwd[i + 1] + alpha[i] * (x[i] - bwd[i + 1])
    return (fwd + bwd) / 2


def denoise_points(x: np.ndarray, fps: float, unit_len: float, min_cutoff: float = JITTER_MIN_CUTOFF_HZ,
                   beta: float = JITTER_BETA) -> np.ndarray:
    """점 묶음 x (n, 점, 축)를 묶음 전체의 속도 대표값 하나로 정한 차단 주파수로 거른다(묶음 안 점들의 상대 모양이 어긋나지 않게).
    속도는 화면 평면(x, y)으로만 잰다: MediaPipe 깊이(z)는 흔들림이 커서 넣으면 멈춘 손도 빠른 것으로 보인다. z도 같은 차단 주파수로 거른다"""
    sp = speed_envelope(np.asarray(x, float)[..., :2], fps, unit_len)
    return adaptive_lowpass(x, fps, min_cutoff + beta * np.maximum(sp - JITTER_SPEED_FLOOR, 0.0))


def _runs(ok: np.ndarray) -> list[tuple[int, int]]:
    """참인 연속 구간 [시작, 끝) 목록"""
    out, start = [], None
    for i, v in enumerate(list(ok) + [False]):
        if v and start is None:
            start = i
        elif not v and start is not None:
            out.append((start, i))
            start = None
    return out


def denoise_landmarks(lm: dict, min_cutoff: float = JITTER_MIN_CUTOFF_HZ, beta: float = JITTER_BETA) -> dict:
    """MediaPipe 좌표의 프레임 간 흔들림을 줄인 사본을 돌려준다(원본 lm은 그대로).
    - 몸(pose, pose_world): 점마다 따로(어깨는 멈춰 있고 손목만 빠른 경우가 많다). 가시도는 그대로
    - 손(lh, rh): 손 21점을 한 묶음으로(짧은 누락은 hand_series와 같은 직선 보간으로 먼저 채움), 검출이 이어진 구간마다
    - 얼굴: 접촉 기준점(FACE_LANDMARKS)만
    속도 단위는 어깨폭(화면 좌표는 px 어깨폭 중앙값, pose_world는 미터 어깨폭 중앙값)"""
    W, H, fps = lm['width'], lm['height'], float(lm['fps'])
    frames = [dict(f) for f in lm['frames']]
    out = dict(lm)
    out['frames'] = frames
    n = len(frames)
    px = np.array([W, H, W], float)
    # 몸
    for key, to_unit in (('pose', px), ('pose_world', np.ones(3))):
        ok = np.array([f.get(key) is not None for f in frames])
        if ok.sum() < 3:
            continue
        P = np.array([np.asarray(f[key], float) for f in frames if f.get(key) is not None])   # (m, 33, 4)
        xyz = P[:, :, :3] * to_unit
        sw = float(np.median(np.linalg.norm((xyz[:, 11] - xyz[:, 12])[:, :2], axis=1)))
        for j in range(xyz.shape[1]):
            xyz[:, j] = denoise_points(xyz[:, j:j + 1], fps, sw, min_cutoff, beta)[:, 0]
        P[:, :, :3] = xyz / to_unit
        for f, v in zip([f for f in frames if f.get(key) is not None], P):
            f[key] = v.tolist()
    poses = [f.get('pose') for f in frames]
    sw_px = float(np.median([np.hypot((p[11][0] - p[12][0]) * W, (p[11][1] - p[12][1]) * H) for p in poses if p is not None]))
    # 손
    hands, _ = hand_series(lm)
    for side, k in HAND_KEYS.items():
        vals = hands[side]
        for a, b in _runs(np.array([v is not None for v in vals])):
            seg = np.array(vals[a:b], float) * px
            if b - a >= 3:
                seg = denoise_points(seg, fps, sw_px, min_cutoff, beta)
            for i in range(a, b):
                frames[i][k] = (seg[i - a] / px).tolist()
    # 얼굴 기준점
    idx = sorted({i for ix in FACE_LANDMARKS.values() for i in ix})
    for a, b in _runs(np.array([f.get('face') is not None for f in frames])):
        if b - a < 3:
            continue
        F = np.array([np.asarray(frames[i]['face'], float)[idx] for i in range(a, b)])   # (m, 기준점, 2 또는 3)
        d = F.shape[-1]
        G = F.copy()
        for j in range(len(idx)):
            G[:, j] = denoise_points(F[:, j:j + 1] * px[:d], fps, sw_px, min_cutoff, beta)[:, 0] / px[:d]
        for i in range(a, b):
            fc = [list(p) for p in frames[i]['face']]
            for j, ix in enumerate(idx):
                fc[ix] = G[i - a, j].tolist()
            frames[i]['face'] = fc
    return out


# ---------------------------------------------------------------- 몸 부위 기준 손 위치(얼굴 접촉)
# MediaPipe Face Mesh 번호: 턱 끝 아래 152, 입술 안쪽 가운데 13(위)·14(아래), 코끝 1. 아바타의 같은 점은
# arm_safety.avatar_face_landmarks()가 VRM 메시에서 잰다. 얼굴 좌표는 이 거리 계산에만 쓰고 저장하지 않는다.
FACE_LANDMARKS = {'chin': (152,), 'mouth': (13, 14), 'nose': (1,)}
ANCHOR_NEAR, ANCHOR_FAR = 0.15, 0.45   # 손~얼굴 점 화면 거리(어깨폭 단위): NEAR 안은 전부 얼굴 기준, FAR 밖은 몸 기준
TOUCH_NEAR, TOUCH_FAR = 0.04, 0.12     # 이 거리 안이면 '닿음'으로 보고 깊이도 얼굴 표면에 둔다(가정, 아래 설명)
ANCHOR_SMOOTH_SEC = 0.05


def _smoothstep_down(d, near, far):
    """d ≤ near → 1, d ≥ far → 0, 사이는 부드럽게(smoothstep)"""
    x = np.clip((np.asarray(d, float) - near) / (far - near), 0, 1)
    return 1 - x * x * (3 - 2 * x)


def face_anchors(lm: dict) -> list[dict]:
    """프레임별 손의 얼굴 기준 위치. {'right': [기준점 이름, 손 점 번호, dx, dy, 가중치, 닿음] 또는 None, 'left': ...}
    - 손 21점과 얼굴 기준점(턱·입·코) 사이 화면 거리가 가장 짧은 쌍을 고르고, 손 점 - 얼굴 점을 수어자 어깨폭 단위(dx 화면 오른쪽+, dy 아래+)로 적는다.
      retarget_vrm이 아바타의 같은 얼굴 점에서 같은 어깨폭 비율만큼 떨어진 곳에 그 손 점을 둔다.
    - 가중치: 거리 ANCHOR_NEAR 이하 1 ~ ANCHOR_FAR 이상 0(그 사이 부드럽게) → 몸 기준 위치와 섞어 튐이 없게 한다.
    - 닿음: 깊이는 2D 영상에서 알 수 없어, 화면 거리가 TOUCH_NEAR 이하면 얼굴에 닿았다고 가정한다
      (얼굴 바로 앞에서 닿지 않고 하는 동작도 닿음으로 볼 수 있는 한계가 있다).
    얼굴 좌표 자체는 반환·저장하지 않는다(손과 얼굴 점 사이 차이만)."""
    W, H, fps = lm['width'], lm['height'], float(lm['fps'])
    hands, _ = hand_series(lm)
    n = len(lm['frames'])
    raw = {s: [None] * n for s in HAND_KEYS}
    for i, f in enumerate(lm['frames']):
        if f.get('face') is None or f.get('pose') is None:
            continue
        p = np.asarray(f['pose'], float)[:, :2] * [W, H]
        sw = float(np.linalg.norm(p[11] - p[12]))
        if sw < 1e-6:
            continue
        fc = np.asarray(f['face'], float)[:, :2] * [W, H]
        pts = {k: fc[list(ix)].mean(axis=0) for k, ix in FACE_LANDMARKS.items()}
        for side in HAND_KEYS:
            h = hands[side][i]
            if h is None:
                continue
            h = np.asarray(h, float)[:, :2] * [W, H]
            best = None
            for k, q in pts.items():
                d = np.linalg.norm(h - q, axis=1) / sw
                j = int(d.argmin())
                if best is None or d[j] < best[2]:
                    best = (k, j, float(d[j]), (h[j] - q) / sw)
            raw[side][i] = best
    sig = ANCHOR_SMOOTH_SEC * fps
    out = [{} for _ in range(n)]
    for side in HAND_KEYS:
        d = np.array([r[2] if r else np.inf for r in raw[side]])
        w = _gauss(_smoothstep_down(np.where(np.isfinite(d), d, 9), ANCHOR_NEAR, ANCHOR_FAR), sig)
        t = _gauss(_smoothstep_down(np.where(np.isfinite(d), d, 9), TOUCH_NEAR, TOUCH_FAR), sig)
        for i, r in enumerate(raw[side]):
            out[i][side] = None if (r is None or w[i] < 1e-3) else \
                [r[0], r[1], round(float(r[3][0]), 4), round(float(r[3][1]), 4), round(float(w[i]), 3), round(float(t[i]), 3)]
    return out


def depth_denoise(body: np.ndarray, hands: dict[str, np.ndarray], fps: float) -> None:
    """복원한 깊이(z)의 느린 일렁임 줄이기(제자리에서 고침). 2D→3D 복원은 깊이 = √(뼈 길이² - 화면 길이²)라 팔이 화면과 나란할수록
    화면 길이의 작은 흔들림이 깊이에서 몇 배로 커진다(실측 '괜찮다' 멈춘 구간 1.5~6Hz: 화면 1.2·1.8mm → 깊이 4.5mm).
    입력 좌표와 같은 적응형 저역 통과를 깊이에만 한 번 더 건다: 그 점의 3D 속도가 느리면 강하게, 빠르면 약하게.
    손은 손목 깊이가 바뀐 만큼 21점을 함께 옮긴다(손 모양은 그대로). body: (n, 점, 3), hands: {'left'|'right': (n, 21, 3)}"""
    n = len(body)
    if n < 3:
        return
    idx = {name: i for i, name in enumerate(('nose', 'neck', 'rsho', 'relb', 'rwri', 'lsho', 'lelb', 'lwri'))}
    if body.shape[1] <= idx['lwri']:
        return
    sw = float(np.median(np.linalg.norm(body[:, idx['lsho']] - body[:, idx['rsho']], axis=1)))
    for j in range(body.shape[1]):
        sp = speed_envelope(body[:, j:j + 1], fps, sw)
        body[:, j, 2] = adaptive_lowpass(body[:, j, 2], fps, JITTER_MIN_CUTOFF_HZ + JITTER_BETA * np.maximum(sp - JITTER_SPEED_FLOOR, 0.0))
    for side, h in hands.items():
        sp = speed_envelope(h[:, :1], fps, sw)
        z = adaptive_lowpass(h[:, 0, 2], fps, JITTER_MIN_CUTOFF_HZ + JITTER_BETA * np.maximum(sp - JITTER_SPEED_FLOOR, 0.0))
        h[:, :, 2] += (z - h[:, 0, 2])[:, None]


# 두 손목이 화면에서 이 거리(어깨폭 단위) 안이면 두 손을 같은 깊이로 본다: NEAR 이하 전부, FAR 이상 안 함, 사이는 부드럽게.
# 기준값은 손 길이(어깨폭의 절반쯤)를 보고 정한 값이다(가정). 두 손이 앞뒤로 엇갈리는 동작에서는 틀릴 수 있다
HANDS_NEAR, HANDS_FAR = 0.6, 1.0


def join_hand_depth(body: np.ndarray, left: np.ndarray, right: np.ndarray) -> int:
    """두 손목이 화면에서 가까운 프레임은 두 손의 깊이(z)를 같게 맞춘다(제자리에서 고침). 고친 프레임 수를 돌려준다.
    2D→3D 복원은 손마다 깊이를 따로 정해서, 영상에서 맞닿은 두 손이 앞뒤로 떨어질 수 있다(실측 '돕다': 왼 손바닥에 붙은 오른 주먹의
    손목이 왼 손목보다 약 12cm 몸 쪽 → 오른손 목표가 가슴에 붙어 팔꿈치가 들리고 손이 왼손 쪽으로 돌아감).
    두 손목 깊이의 가운데로 양쪽을 똑같이 옮기고, 손 21점은 손목이 옮겨진 만큼 함께 옮긴다(손 모양은 그대로).
    body: (n, 점, 3) — 2 오른 어깨, 4 오른 손목, 5 왼 어깨, 7 왼 손목"""
    if body.shape[1] <= 7:
        return 0
    sw = np.linalg.norm(body[:, 2] - body[:, 5], axis=1)
    d = np.linalg.norm((right[:, 0] - left[:, 0])[:, :2], axis=1) / np.maximum(sw, 1e-6)
    x = np.clip((HANDS_FAR - d) / (HANDS_FAR - HANDS_NEAR), 0.0, 1.0)
    w = x * x * (3 - 2 * x)
    dz = (right[:, 0, 2] - left[:, 0, 2]) * w
    right[:, :, 2] -= dz[:, None] / 2
    left[:, :, 2] += dz[:, None] / 2
    body[:, 4, 2] -= dz / 2
    body[:, 7, 2] += dz / 2
    return int((w > 0).sum())


def finish_take(kp: dict, lm: dict, depth_sec: float = DEPTH_SMOOTH_SEC, denoise: bool = False) -> dict:
    """공통 후처리: 깊이(z) 시간 평활, 프레임별 쉼 가중치 'rest': [왼, 오른], 얼굴 기준 손 위치 'anchor' 기록(retarget_vrm이 읽음).
    denoise: 깊이 평활 뒤 깊이의 느린 일렁임 줄이기(depth_denoise)까지"""
    fps = float(lm['fps'])
    rw = rest_weights(lm)
    anchors = face_anchors(lm)
    arr = {}
    for key in ('body', 'left', 'right'):
        a = np.array([f[key] for f in kp['frames']], float)
        a[..., 2] = _gauss(a[..., 2], depth_sec * fps)
        arr[key] = a
    if denoise:
        depth_denoise(arr['body'], {'left': arr['left'], 'right': arr['right']}, fps)
    join_hand_depth(arr['body'], arr['left'], arr['right'])
    for key, a in arr.items():
        for f, v in zip(kp['frames'], a):
            f[key] = [[round(float(c), 5) for c in q] for q in v]
    n = len(lm['frames'])
    for idx, f in enumerate(kp['frames']):
        i = min(max(int(f.get('i', idx)), 0), n - 1)  # 원본 영상 프레임 번호
        f['rest'] = [round(float(rw['left'][i]), 3), round(float(rw['right'][i]), 3)]
        if any(anchors[i].values()):
            f['anchor'] = anchors[i]
    return kp


# ---------------------------------------------------------------- 1. lift_2d 입력(2D만)
def to_lift_frames(lm: dict) -> list[dict]:
    """프레임마다 {'_i', 'pose_keypoints_2d'(75), 'hand_left_keypoints_2d'(63), 'hand_right_keypoints_2d'(63)} (픽셀).
    MediaPipe z는 버린다(2D만 쓰는 방식 A). 짧은 손 누락은 hand_series로 보간한 값을 쓴다."""
    W, H = lm['width'], lm['height']
    poses, _ = _filled(lm['frames'], 'pose')
    hands, _ = hand_series(lm)
    out = []
    for i, (f, p) in enumerate(zip(lm['frames'], poses)):
        xyz, conf = _body25(np.asarray(p, float), np.array([W, H, W]))
        fr = {'_i': i, 'pose_keypoints_2d': np.c_[xyz[:, :2], conf].ravel().tolist()}
        for side, k in HAND_KEYS.items():
            h = hands[side][i]
            if h is None:   # 손 없음: 신뢰도 0 → lift_2d가 앞 프레임 손 모양을 유지
                fr[f'hand_{side}_keypoints_2d'] = [0.0] * 63
            else:
                a = np.asarray(h, float)[:, :2] * [W, H]
                fr[f'hand_{side}_keypoints_2d'] = np.c_[a, np.ones(21)].ravel().tolist()
        out.append(fr)
    return out


# ---------------------------------------------------------------- 2. MediaPipe 자체 깊이(비교용)
def world_take(lm: dict, ref: dict, take: str, upper_body: list[int], denoise: bool = True,
               hand_smooth: bool = False) -> tuple[dict, dict]:
    """sueon-keypoints3d/v1(카메라 축: x 오른쪽, y 아래, z 카메라에서 멀어짐, 미터).
    pose_world 축은 이미 같은 방향(x 화면 오른쪽, y 아래, z 멀어짐)이고 원점만 엉덩이 중심이라 z에 DEPTH_M을 더한다.
    손: 화면 정규화 좌표를 픽셀 비율로 되돌린 뒤(z는 x와 같은 축척) 손목 원점 3D로 만들고,
    손목→검지·중지·약지·소지 뿌리 길이 합이 아바타 값과 같도록 프레임마다 축척해 pose_world 손목에 붙인다.
    denoise: 입력 좌표 떨림 줄이기(denoise_landmarks). 끄면 검출값 그대로
    hand_smooth(기본 끔): 손목 기준 손 모양에 방식 A·C와 같은 시간 평활(HAND_SHAPE_SMOOTH_SEC). 이 방식만 손 모양 평활이 없어
    손 뼈 각가속도가 A·C의 2~5배다. 켜면 시험 5단어에서 그 값이 '어디' -55%, '화장실' -77%로 줄지만 손 모양 수치가 나빠져
    ('어디' 멈춘 손가락 범주 일치 96.8→90.4%, '화장실' 손바닥 법선 차이 19.1→22.4°, '괜찮다' 엄지 닿음 일치 82.6→78.3%) 기본은 끈다"""
    if denoise:
        lm = denoise_landmarks(lm)
    W, H = lm['width'], lm['height']
    worlds, filled_pose = _filled(lm['frames'], 'pose_world')
    hand_vals, _ = hand_series(lm)
    prev = {}
    held = {'left': 0, 'right': 0}
    bodies, wrists, locs = [], {s: [] for s in HAND_KEYS}, {s: [] for s in HAND_KEYS}
    for i, (f, pw) in enumerate(zip(lm['frames'], worlds)):
        P = np.asarray(pw, float)
        body, _ = _body25(P, 1.0)
        body[:, 2] += DEPTH_M
        bodies.append(body)
        for side, k in HAND_KEYS.items():
            r = ref[side]
            T = np.asarray(r['palm_local'])
            avatar_rays = sum(np.linalg.norm(T[j]) for j in range(1, 5))   # 손목→MCP 4개 길이 합(아바타)
            wrist = P[WRIST_MP[side], :3] + [0, 0, DEPTH_M]
            if hand_vals[side][i] is not None:
                h = np.asarray(hand_vals[side][i], float) * [W, H, W]
                loc = h - h[0]
                obs = sum(np.linalg.norm(loc[b] - loc[a]) for a, b in PALM_RAYS)
                loc = loc * (avatar_rays / obs if obs > 1e-9 else 0)
                prev[side] = loc
            elif side in prev:   # 손을 못 찾으면 앞 프레임 손 모양(손목 기준 상대 위치) 유지
                loc = prev[side]
                held[side] += 1
            else:                # 처음부터 없으면 아래팔 방향으로 곧게 편 손(lift_2d와 같은 방식)
                fore = P[WRIST_MP[side], :3] - P[ELBOW_MP[side], :3]
                fore = fore / (np.linalg.norm(fore) or 1)
                loc = np.array([fore * 0.02 * (1 + (j - 1) % 4) if j else np.zeros(3) for j in range(21)])
                held[side] += 1
            wrists[side].append(wrist)
            locs[side].append(loc)
    hands = {}
    for side in HAND_KEYS:
        rel = np.array(locs[side], float)
        if hand_smooth:
            rel = _gauss(rel, HAND_SHAPE_SMOOTH_SEC * float(lm['fps']))
        hands[side] = np.array(wrists[side], float)[:, None, :] + rel
    r5 = lambda a: [[round(float(v), 5) for v in q] for q in a]
    frames = [{'i': i, 'body': r5(bodies[i][upper_body]), 'left': r5(hands['left'][i]), 'right': r5(hands['right'][i])}
              for i in range(len(bodies))]
    kp = {'format': 'sueon-keypoints3d/v1', 'take': take, 'item': take, 'actor': 'NIKL', 'camera': 'F',
          'fps': float(lm['fps']), 'frames': frames}
    return finish_take(kp, lm, denoise=denoise), {'pose_filled_frames': filled_pose, 'hand_held_frames': held}


# ---------------------------------------------------------------- 손바닥 방향(방식 A·C)
# lift_2d.fit_palm은 손바닥 5점의 2D 모양을 기준 손바닥(아바타 값)에 맞춰 기울기를 구한다. 기준 손바닥과 수어자 손바닥의
# 비율이 달라 기울기가 체계적으로 커진다(실측 5단어: MediaPipe 손 상대 깊이로 잰 손바닥보다 법선이 중앙값 16~29° 더 기욺,
# '화장실' 오른손은 정면에서 54°로 '전' 범주 경계(45°)를 넘음). 그래서 손바닥 방향(손목→중지 뿌리, 엄지 쪽 가로축)은
# MediaPipe 손 좌표의 상대 깊이(z, x와 같은 축척 — 수어자 손을 직접 잰 값)로 정하고, 손가락 모양(손바닥 기준 굽힘)은
# lift_2d 값을 그대로 둔다(손 전체를 손목 기준으로 돌림). 손을 못 찾은 프레임은 lift_2d 값(앞 프레임 손 모양 유지)을 쓴다.
PALM_FIX_SMOOTH_SEC = 0.1                 # 손바닥 회전(회전 벡터) 시간 평활 sigma(초): MediaPipe 깊이 떨림·켜짐/꺼짐 튐 완화
# 두 방향 차이가 이보다 크면 한쪽이 앞뒤가 뒤집힌 해로 보고 그 프레임은 가까운 프레임 회전을 쓴다. 실측: 수어 중 차이는
# 16~33°(p90), 60°를 넘는 프레임은 손을 올리고 내리는 전환·쉼 구간(예: '화장실' 82~85, 177~183)에 몰려 있음
PALM_FIX_MAX_DEG = 60.0


def _palm_basis(h: np.ndarray) -> np.ndarray | None:
    """손 21점 → 열(손목→중지 뿌리, 엄지 쪽 가로축, 법선) 기저. 만들 수 없으면 None"""
    d = h[9] - h[0]
    s = h[5] - h[17]
    nd = np.linalg.norm(d)
    if nd < 1e-9:
        return None
    d = d / nd
    s = s - (s @ d) * d
    ns = np.linalg.norm(s)
    if ns < 1e-9:
        return None
    s = s / ns
    return np.column_stack([d, s, np.cross(d, s)])


def _rotvec(r: np.ndarray) -> np.ndarray:
    c = np.clip((np.trace(r) - 1) / 2, -1, 1)
    a = float(np.arccos(c))
    if a < 1e-9:
        return np.zeros(3)
    v = np.array([r[2, 1] - r[1, 2], r[0, 2] - r[2, 0], r[1, 0] - r[0, 1]])
    n = np.linalg.norm(v)
    return v / n * a if n > 1e-9 else np.zeros(3)


def _rotmat(v: np.ndarray) -> np.ndarray:
    a = float(np.linalg.norm(v))
    if a < 1e-9:
        return np.eye(3)
    k = v / a
    K = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
    return np.eye(3) + np.sin(a) * K + (1 - np.cos(a)) * K @ K


def palm_depth_fallback(frames: list, lm: dict) -> dict:
    """lift_2d 결과(frames, 카메라 축 미터)의 손을 손목 기준으로 돌려 손바닥 방향을 MediaPipe 손 상대 깊이로 잰 방향에 맞춘다.
    반환: 손별 맞춘 프레임 수와 최대 회전각(도). 방식 A·C는 hand_shape_from_mediapipe로 바꿨고(아래 설명), 비교용으로만 남긴다"""
    W, H, fps = lm['width'], lm['height'], float(lm['fps'])
    hands, _ = hand_series(lm)
    n = len(frames)
    info = {}
    for side in HAND_KEYS:
        rv, wt = np.zeros((n, 3)), np.zeros(n)
        for k, f in enumerate(frames):
            i = min(max(int(f.get('i', k)), 0), len(lm['frames']) - 1)
            mp = hands[side][i]
            if mp is None:
                continue
            bl = _palm_basis(np.asarray(f[side], float))
            bm = _palm_basis(np.asarray(mp, float) * [W, H, W])
            if bl is None or bm is None:
                continue
            r = _rotvec(bm @ bl.T)
            if np.linalg.norm(r) > np.radians(PALM_FIX_MAX_DEG):   # 둘 중 하나가 뒤집힌 해(손을 올리고 내리는 전환 구간)
                continue
            rv[k], wt[k] = r, 1.0
        ok = np.where(wt > 0)[0]
        if len(ok) == 0:
            info[side] = {'frames': 0, 'max_deg': 0.0}
            continue
        for k in np.where(wt <= 0)[0]:   # 손을 못 찾은 프레임은 가장 가까운 프레임의 회전(lift_2d도 앞 손 모양을 유지함)
            rv[k] = rv[ok[np.abs(ok - k).argmin()]]
        sm = _gauss(rv, PALM_FIX_SMOOTH_SEC * fps)
        for k, f in enumerate(frames):
            if np.linalg.norm(sm[k]) < 1e-4:
                continue
            h = np.asarray(f[side], float)
            f[side] = (h[0] + (h - h[0]) @ _rotmat(sm[k]).T).tolist()
        info[side] = {'frames': int((wt > 0).sum()),
                      'max_deg': round(float(np.degrees(np.linalg.norm(sm, axis=1).max())) if n else 0.0, 1)}
    return info


# 손 모양(손바닥 방향 + 손가락 굽힘)도 MediaPipe 손 상대 깊이로 정한다(방식 A·C). palm_depth_fallback은 lift_2d가 '틀린 손바닥
# 기울기 아래에서 2D에 맞춘' 손가락을 손 전체째 돌려, 돌린 뒤의 손가락은 2D 영상과도 실제 모양과도 어긋났다
# (실측 '감사' C: 원본 네 손가락 모두 펴짐(MCP+PIP 합 <40°)인 프레임에서 lift_2d 손가락 MCP 약 100° 굽힘, 손가락 범주 일치
#  84.7%→51.4%; '화장실' C: 원본 엄지는 떨어져 있는데 엄지 끝이 검지에 붙음). 2D만으로는 카메라 쪽으로 향한 손가락의 짧아짐을
# '굽힘'과 구별할 수 없다. 손목 위치(팔)는 lift_2d 값을 그대로 둔다.
HAND_SHAPE_SMOOTH_SEC = 0.05   # 손목 기준 손 모양(21점 상대 위치) 시간 평활 sigma(초): MediaPipe 손 깊이 프레임 떨림 완화


def hand_shape_from_mediapipe(frames: list, lm: dict, ref: dict) -> dict:
    """lift_2d 결과(frames, 카메라 축 미터)의 손 21점을 손목 위치는 그대로 두고, 손목 기준 상대 위치를 MediaPipe 손 좌표
    (화면 정규화 좌표를 픽셀 비율로, z는 x와 같은 축척)로 바꾼다. 크기는 손목→검지·중지·약지·소지 뿌리 길이 합이 아바타 값과
    같도록 프레임마다 맞춘다(world_take와 같은 방식). 손바닥이 lift_2d 손바닥과 PALM_FIX_MAX_DEG보다 다르게 놓인 프레임(앞뒤가
    뒤집힌 해, 손을 올리고 내리는 전환 구간)과 손을 못 찾은 프레임은 가장 가까운 유효 프레임의 손 모양을 쓴다.
    반환: 손별 바꾼 프레임 수, 뒤집힘으로 건너뛴 프레임 수"""
    W, H, fps = lm['width'], lm['height'], float(lm['fps'])
    hands, _ = hand_series(lm)
    n = len(frames)
    info = {}
    for side in HAND_KEYS:
        T = np.asarray(ref[side]['palm_local'])
        avatar_rays = sum(np.linalg.norm(T[j]) for j in range(1, 5))
        rel, ok, flipped = np.zeros((n, 21, 3)), np.zeros(n, bool), 0
        for k, f in enumerate(frames):
            i = min(max(int(f.get('i', k)), 0), len(lm['frames']) - 1)
            mp = hands[side][i]
            if mp is None:
                continue
            h = np.asarray(mp, float) * [W, H, W]
            loc = h - h[0]
            obs = sum(np.linalg.norm(loc[b] - loc[a]) for a, b in PALM_RAYS)
            if obs < 1e-9:
                continue
            loc = loc * (avatar_rays / obs)
            bl = _palm_basis(np.asarray(f[side], float))
            bm = _palm_basis(loc)
            if bl is None or bm is None:
                continue
            if np.linalg.norm(_rotvec(bm @ bl.T)) > np.radians(PALM_FIX_MAX_DEG):
                flipped += 1
                continue
            rel[k], ok[k] = loc, True
        idx = np.where(ok)[0]
        if len(idx) == 0:
            info[side] = {'frames': 0, 'flipped': flipped}
            continue
        for k in np.where(~ok)[0]:
            rel[k] = rel[idx[np.abs(idx - k).argmin()]]
        rel = _gauss(rel, HAND_SHAPE_SMOOTH_SEC * fps)
        for k, f in enumerate(frames):
            w = np.asarray(f[side], float)[0]
            f[side] = (w + rel[k]).tolist()
        info[side] = {'frames': int(ok.sum()), 'flipped': flipped}
    return info


def lift_take_nikl(lm: dict, ref: dict, take: str, upper_body: list[int], palm_fix: bool = True,
                   denoise: bool = True) -> tuple[dict, dict]:
    """방식 A: 2D(x,y)만 lift_2d로 3D 복원 → sueon-keypoints3d/v1. palm_fix: 손 모양(손바닥 방향·손가락)을 MediaPipe 손 상대 깊이로
    (hand_shape_from_mediapipe). 끄면 lift_2d 손(2D만). denoise: 입력 좌표 떨림 줄이기(denoise_landmarks). 끄면 검출값 그대로"""
    import lift_2d
    if denoise:
        lm = denoise_landmarks(lm)
    raw = to_lift_frames(lm)
    frames, m_per_px = lift_2d.lift_take(raw, ref, upper_body)
    pf = hand_shape_from_mediapipe(frames, lm, ref) if palm_fix else None
    kp = {'format': 'sueon-keypoints3d/v1', 'take': take, 'item': take, 'actor': 'NIKL', 'camera': 'F',
          'fps': float(lm['fps']), 'frames': frames}
    return finish_take(kp, lm, denoise=denoise), {'m_per_px': m_per_px, 'pose_filled_frames': sum(f['pose'] is None for f in lm['frames']),
                                 'palm_fix': pf}


def lift_take_signer(lm: dict, ref: dict, take: str, upper_body: list[int], palm_fix: bool = True,
                     denoise: bool = True, **est_kw) -> tuple[dict, dict]:
    """방식 C: 방식 A와 같은 2D 복원이지만, 뼈 길이 비율을 아바타 값 대신 이 영상의 수어자 본인 값으로 쓴다
    (scripts/body_proportions.py, 영상만으로 추정). 위팔 10% 축소(lift_2d 기본값)는 쓰지 않는다.
    미터 축척(shoulder_m)은 아바타 값을 그대로 둔다. 반환 info에 추정 비율·후보·잘린 프레임 비율을 담는다.
    denoise: 입력 좌표 떨림 줄이기(denoise_landmarks). 팔 비율 추정은 촬영본 전체 통계라 검출값 그대로 쓴다(비율이 달라지지 않게)"""
    import body_proportions as bp
    import lift_2d
    p2, cf, w3, hands = bp.from_mediapipe(lm)
    est = bp.estimate_proportions(p2, cf, w3, hand2d=hands, **est_kw)
    split = bp.split_stability(p2, cf, w3, **est_kw)['diff']
    if denoise:
        lm = denoise_landmarks(lm)
    ref_c = dict(ref)
    ref_c['body'] = bp.body_ref(est, ref['body'])
    raw = to_lift_frames(lm)
    frames, m_per_px = lift_2d.lift_take(raw, ref_c, upper_body, shoulder_px=est['shoulder_px'], upper_shrink=1.0)
    pf = hand_shape_from_mediapipe(frames, lm, ref) if palm_fix else None
    kp = {'format': 'sueon-keypoints3d/v1', 'take': take, 'item': take, 'actor': 'NIKL', 'camera': 'F',
          'fps': float(lm['fps']), 'frames': frames}
    return finish_take(kp, lm, denoise=denoise), {'m_per_px': m_per_px, 'pose_filled_frames': sum(f['pose'] is None for f in lm['frames']),
                'proportions': est, 'split': split, 'palm_fix': pf}
