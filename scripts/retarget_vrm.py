#!/usr/bin/env python3
"""3D 키포인트(sueon-keypoints3d/v1) → VRM 정규화 본 회전(sueon-keyframes/v1) 리타기팅.

AI 학습 모델이 아니라 벡터·회전 수학(좌표계 변환, 직교 기저 정렬, 쿼터니언)으로 처리한다.

계산 방식
1. 뼈 방향만 맞추는 최소 회전(from_to)이 아니라 '방향 + 보조축'으로 전체 회전을 구한다.
   - 위팔: 팔꿈치가 굽는 방향(아래팔 방향)으로 비틀림 결정
   - 아래팔·손: 검지 MCP→새끼 MCP 축(엄지 쪽 방향)으로 손바닥 방향(회내/회외) 결정
2. 손가락은 단일 Z축 굽힘이 아니라 각 마디 방향을 부모 뼈 좌표계로 옮겨 3D 회전(굽힘+벌림)을 구한다.
   엄지도 실제 엄지 축으로 계산한다.
3. 아바타의 실제 T-포즈 뼈 방향을 avatar.vrm(glTF 노드)에서 직접 읽는다(추정 상수 사용 안 함).
4. 촬영자 몸통 기준 좌표계로 정규화하고, 어깨선 회전은 upperChest에 소폭 반영한다.
5. 입력 좌표 단위는 미터다. 30fps 전 프레임 사용 + 약한 시간 평활.

한계: 뼈 길이 비율이 달라 손의 절대 위치(얼굴·몸 접촉점)는 촬영자와 다를 수 있다(IK 미적용).
      표정·입모양(비수지)은 변환하지 않는다. 한국수어 의미 정확성은 이 스크립트로 판정할 수 없다.

사용 예:
  python scripts/retarget_vrm.py <keypoints3d.json> --out-dir <결과 폴더>
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import arm_safety as AS  # noqa: E402  관절 범위·충돌 검사(해부학 제한, 몸통 단면, 캡슐)

ROOT = Path(__file__).resolve().parents[1]
AVATAR = ROOT / 'public/models/avatar.vrm'
BODY_FRONT = ROOT / 'data/avatar_body_front.json'  # 아바타 몸 앞면 깊이(관통 방지 기준)
LATERAL_MAX_Y = 0.98  # 이 높이보다 낮은 손만 몸 바깥쪽(옆)으로 피할 수 있음
HEAD_LATERAL_MIN_Y = 1.32  # 이 높이보다 높은 손(얼굴·머리 옆)도 옆으로 피할 수 있음(귀·옆머리 접촉 동작)
# 얼굴 근처 손 위치를 머리 비율로 다시 맞추는 범위(촬영자 기준 m): 머리 기준점에서 이 거리 안은 전부, 바깥은 서서히 몸 비율
HEAD_NEAR, HEAD_FAR = 0.14, 0.26
HEAD_CLEARANCE = 0.008  # 얼굴에 닿는 동작은 몸통(2.5cm)보다 얼굴 표면에 가깝게 둔다

# sueon-keypoints3d/v1 의 body 배열 순서(nikl_to_lift.UPPER_BODY = BODY_25 0..9,12,15..18)
B_NOSE, B_NECK, B_RSHO, B_RELB, B_RWRI, B_LSHO, B_LELB, B_LWRI, B_MIDHIP = range(9)
ARM_LEN_HANDS_FAR = 1.0  # 팔 길이를 재는 프레임의 조건: 두 손목의 화면 거리 ÷ 어깨폭. nikl_to_lift.HANDS_FAR와 같은 값으로 둔다
ARM_PUSH_CAP_GAIN = 1.0  # 두 팔 겹침 해소 누적 이동의 한도 = 한 번에 필요했던 이동량 최댓값 × 이 값
B_REYE, B_LEYE, B_REAR, B_LEAR = 11, 12, 13, 14

FINGERS = {  # VRM 손가락 이름 → OpenPose hand21 관절 번호(뿌리→끝)
    'Thumb': (1, 2, 3, 4), 'Index': (5, 6, 7, 8), 'Middle': (9, 10, 11, 12),
    'Ring': (13, 14, 15, 16), 'Little': (17, 18, 19, 20),
}
SEGMENTS = {'Thumb': ('Metacarpal', 'Proximal', 'Distal')}
DEFAULT_SEGMENTS = ('Proximal', 'Intermediate', 'Distal')


# ---------------------------------------------------------------- 수학 유틸
def unit(v):
    n = np.linalg.norm(v)
    return v / n if n > 1e-9 else v * 0


def quat_from_matrix(m) -> np.ndarray:
    """회전 행렬 → [x,y,z,w]"""
    t = np.trace(m)
    if t > 0:
        s = np.sqrt(t + 1.0) * 2
        q = [(m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s, 0.25 * s]
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = np.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2]) * 2
        q = [0.25 * s, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s, (m[2, 1] - m[1, 2]) / s]
    elif m[1, 1] > m[2, 2]:
        s = np.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2]) * 2
        q = [(m[0, 1] + m[1, 0]) / s, 0.25 * s, (m[1, 2] + m[2, 1]) / s, (m[0, 2] - m[2, 0]) / s]
    else:
        s = np.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1]) * 2
        q = [(m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, 0.25 * s, (m[1, 0] - m[0, 1]) / s]
    q = np.array(q)
    return q / np.linalg.norm(q)


def matrix_from_quat(q) -> np.ndarray:
    x, y, z, w = q
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])


def from_to(a, b) -> np.ndarray:
    """a 방향을 b 방향으로 돌리는 최소 회전 행렬"""
    a, b = unit(a), unit(b)
    v = np.cross(a, b)
    c = float(np.dot(a, b))
    if c < -0.999999:
        axis = unit(np.cross(a, [1, 0, 0]))
        if np.linalg.norm(axis) < 0.1:
            axis = unit(np.cross(a, [0, 1, 0]))
        return 2 * np.outer(axis, axis) - np.eye(3)
    k = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + k + k @ k / (1 + c)


def basis(d, s) -> np.ndarray | None:
    """주축 d, 보조축 s(직교화)로 오른손 좌표 기저 행렬. s가 d와 거의 평행하면 None"""
    d = unit(d)
    s = s - np.dot(s, d) * d
    if np.linalg.norm(s) < 1e-4:
        return None
    s = unit(s)
    return np.column_stack([d, s, np.cross(d, s)])


def align(d0, s0, d, s) -> np.ndarray | None:
    """기본자세 (d0,s0) 프레임을 목표 (d,s) 프레임으로 옮기는 회전"""
    b0, b = basis(d0, s0), basis(d, s)
    if b0 is None or b is None:
        return None
    return b @ b0.T


# ---------------------------------------------------------------- 아바타 기본자세
def load_rest(path: Path = AVATAR) -> dict[str, np.ndarray]:
    """VRM(glb)에서 휴머노이드 본의 T-포즈 월드 위치를 읽는다. 손가락 끝은 '<distal>_tip'으로 저장.
    three-vrm 정규화 본은 이 위치에 놓이고 회전 단위(identity)=T-포즈, 축은 월드 정렬이다."""
    with path.open('rb') as f:
        f.read(12)
        size, _ = struct.unpack('<I4s', f.read(8))
        gltf = json.loads(f.read(size).decode('utf-8').strip(' \0'))
    nodes = gltf['nodes']
    parent = {c: i for i, n in enumerate(nodes) for c in n.get('children', [])}
    cache: dict[int, np.ndarray] = {}

    def world(i: int) -> np.ndarray:
        if i in cache:
            return cache[i]
        n = nodes[i]
        m = np.eye(4)
        m[:3, :3] = matrix_from_quat(n.get('rotation', [0, 0, 0, 1])) * np.array(n.get('scale', [1, 1, 1]))
        m[:3, 3] = n.get('translation', [0, 0, 0])
        cache[i] = world(parent[i]) @ m if i in parent else m
        return cache[i]

    rest = {}
    for name, b in gltf['extensions']['VRMC_vrm']['humanoid']['humanBones'].items():
        rest[name] = world(b['node'])[:3, 3].copy()
        if name.endswith('Distal'):
            kids = nodes[b['node']].get('children', [])
            if kids:
                rest[name + '_tip'] = world(kids[0])[:3, 3].copy()
    for side in ('left', 'right'):  # 끝 노드가 없는 모델 대비: 직전 마디 방향으로 연장
        for f in FINGERS:
            d = f'{side}{f}Distal'
            if d in rest and d + '_tip' not in rest:
                prev = rest[f'{side}{f}{(SEGMENTS.get(f) or DEFAULT_SEGMENTS)[1]}']
                rest[d + '_tip'] = rest[d] + (rest[d] - prev)
    return rest


# ---------------------------------------------------------------- 좌표 준비
def to_avatar_axes(p) -> np.ndarray:
    """정면 카메라 좌표(x 오른쪽, y 아래, z 깊이) → VRM 월드(x 아바타 왼쪽, y 위, z 정면).
    촬영자는 카메라를 바라보므로 촬영자 왼손(영상 오른쪽 +x)이 아바타 왼손(+X)이 된다.
    (x,-y,-z)는 X축 180° 회전으로 거울상 반전이 아니다(det=+1)."""
    p = np.asarray(p, dtype=float)
    return p * np.array([1.0, -1.0, -1.0])


def smooth(arr: np.ndarray, sigma: float) -> np.ndarray:
    """시간축 가우시안 평활(관절 떨림 완화). sigma는 프레임 단위, 0이면 미적용"""
    if sigma <= 0 or len(arr) < 3:
        return arr
    r = int(np.ceil(sigma * 2.5))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    pad = np.concatenate([np.repeat(arr[:1], r, 0), arr, np.repeat(arr[-1:], r, 0)])
    out = np.empty_like(arr)
    for i in range(len(arr)):
        out[i] = np.tensordot(k, pad[i:i + 2 * r + 1], axes=(0, 0))
    return out


# 돌림각·위팔 밀어내기·손 방향 우선 보정량의 시간 평활 sigma(초)
SWIVEL_SMOOTH_SEC = 0.1


def smooth_keep(need: np.ndarray, sigma: float, win: int = 3) -> np.ndarray:
    """보정량 시간 평활: 성분별 ±win 프레임 최대 크기 필터 후 가우시안. 필요량보다 작아지지 않게(크기 기준) 둔다.
    프레임마다 켜졌다 꺼지는 보정(밀어내기·돌림각 재선택·손 방향 우선)이 튀지 않게 하면서 필요한 양은 지킨다."""
    a = np.asarray(need, float)
    flat = a.reshape(len(a), -1)
    m = np.empty_like(flat)
    for k in range(len(flat)):
        w = flat[max(0, k - win):k + win + 1]
        m[k] = w[np.abs(w).argmax(axis=0), np.arange(flat.shape[1])]
    sm = smooth(m, sigma)
    return np.where(np.abs(sm) >= np.abs(flat), sm, flat).reshape(a.shape)


def rotvec_from_matrix(r) -> np.ndarray:
    """회전 행렬 → 회전 벡터(축 × 각, 라디안)"""
    q = quat_from_matrix(r)
    if q[3] < 0:
        q = -q
    s = float(np.linalg.norm(q[:3]))
    if s < 1e-9:
        return np.zeros(3)
    return q[:3] / s * 2 * np.arctan2(s, q[3])


def matrix_from_rotvec(v) -> np.ndarray:
    a = float(np.linalg.norm(v))
    if a < 1e-9:
        return np.eye(3)
    return AS.axis_angle(np.asarray(v, float) / a, a)


def fix_hand_depth(hand: np.ndarray, cam: np.ndarray, half_width: float, torso_len: float, z_min=0.03) -> bool:
    """손목이 몸통 기둥 안쪽이면서 몸통 뒤(z<z_min)에 있는 물리적으로 불가능한 3D 깊이를 보정한다.
    실측: 한 촬영에서 왼손 36/105프레임이 목 기준 최대 20cm 뒤. 2D 검출은 맞고 깊이만 틀린 경우로 보고,
    손 21점 전체를 F 카메라 중심 기준으로 균일 축척해 카메라 광선을 따라 앞으로 옮긴다.
    → 영상(2D) 투영과 손 내부 뼈 방향은 그대로 유지, 손 크기만 약간 변한다. 휴리스틱 보정이다."""
    w = hand[0]
    if not (abs(w[0]) < half_width and -torso_len < w[1] < 0.02 and w[2] < z_min):
        return False
    s = (z_min - cam[2]) / (w[2] - cam[2])
    hand[:] = cam + s * (hand - cam)
    return True


def prepare(kp: dict, sigma: float):
    """프레임 배열을 아바타 축으로 바꾸고 촬영자 기준 몸통 좌표계로 정규화한다."""
    body = to_avatar_axes([f['body'] for f in kp['frames']])
    left = to_avatar_axes([f['left'] for f in kp['frames']])
    right = to_avatar_axes([f['right'] for f in kp['frames']])
    # 기준 몸통 좌표계: 전체 프레임 중앙값의 어깨선(x)·목-골반(y). 하체 키포인트는 품질이 낮아 골반 중심만 사용
    med = np.median(body, axis=0)
    x = unit(med[B_LSHO] - med[B_RSHO])
    r0 = basis(x, med[B_NECK] - med[B_MIDHIP])
    if r0 is None:
        raise ValueError('몸통 기준축을 만들 수 없습니다')
    # r0 열: 왼쪽(+X), 위(+Y), 정면(+Z)
    origin = med[B_NECK]
    tf = lambda a: (a - origin) @ r0  # 월드 → 몸통 좌표 (행벡터 기준 r0^T 적용)
    body, left, right = tf(body), tf(left), tf(right)
    cam = tf(np.zeros(3))  # F 카메라 중심(원본 좌표 원점)
    half_w = float(np.linalg.norm(med[B_LSHO] - med[B_RSHO])) / 2
    torso = float(np.linalg.norm(med[B_NECK] - med[B_MIDHIP]))
    fixed = {'left': 0, 'right': 0}
    for side, arr in (('left', left), ('right', right)):
        for i in range(len(arr)):
            fixed[side] += fix_hand_depth(arr[i], cam, half_w, torso)
    body, left, right = smooth(body, sigma), smooth(left, sigma), smooth(right, sigma)
    # 프레임별 쉼 가중치(nikl_to_lift.rest_weights가 기록, 없으면 0 = 항상 동작). '_'로 시작하는 값은 보고서에 쓰지 않음
    rest_w = np.array([f.get('rest', [0.0, 0.0]) for f in kp['frames']], dtype=float)
    return body, left, right, {
        'shoulder_width_m': half_w * 2,
        'neck_to_midhip_m': torso,
        'depth_corrected_frames': fixed,
        '_rest_w': rest_w,
    }


# ---------------------------------------------------------------- 리타기팅
class Retargeter:
    def __init__(self, rest: dict[str, np.ndarray], chest_weight: float = 0.6,
                 ik_origin: np.ndarray | None = None, ik_scale: float = 1.0,
                 safety: bool = False, torso: 'AS.Torso | None' = None, rest_pose: dict | None = None):
        """ik_origin이 주어지면 손목 '위치'를 목표로 2-본 IK를 푼다(얼굴·몸 접촉 위치 보존).
        ik_origin: 촬영자 어깨 중점(몸통 좌표), ik_scale: 아바타 어깨폭 / 촬영자 어깨폭(safety일 때 어깨→손목 거리는 reach_scale로 따로 맞춤)
        safety: 해부학 관절 범위(팔꿈치 굽힘 145°, 아래팔 비틀림은 손 뼈로 옮겨 엎침 80°·뒤침 85°, 손목·손가락 범위),
                팔꿈치 돌림각(swivel) 선택(수어자 정면 2D 팔꿈치 방향 우선, 위팔 돌림·어깨 범위·위팔-몸통 관통을 피할 때만 벗어남),
                쉼 가중치로 기본 자세 섞기(섞는 중 관통은 위팔을 바깥으로 밀어냄), 몸 부위(얼굴) 기준 손목 목표.
        torso: 위팔·팔꿈치 관통 검사용 몸통 단면. rest_pose: 쉼 자세 로컬 회전(앱 기본 자세)"""
        self.rest = rest
        self.safety = safety
        self.torso = torso
        self.rest_pose = rest_pose or {}
        self.rest_w = {'left': 0.0, 'right': 0.0}  # 프레임별 쉼 가중치(retarget()이 매 프레임 설정)
        self.k = 0  # 현재 프레임 번호(돌림각 고정값 조회용)
        self.swivel_fixed: dict[str, np.ndarray] | None = None  # 평활한 돌림각(라디안)을 쓰는 두 번째 패스
        self.swivel_log = {'left': [], 'right': []}
        self.prev_phi = {'left': 0.0, 'right': 0.0}
        self.prev_twist: dict[str, float] = {}
        self.clamped = {'elbow': 0, 'twist': 0, 'wrist': 0, 'finger': 0, 'blend_push': 0, 'upper_push': 0, 'hand_priority': 0}  # 범위 제한·밀어내기가 작동한 횟수
        self.reach_scale: dict[str, float] = {}  # 아바타 팔 길이 / 수어자 팔 길이(팔별). safety일 때 손목 거리 축척
        self.head_w = {'left': 0.0, 'right': 0.0}  # 얼굴 근처 가중치(retarget()이 매 프레임 설정)
        self.base_forward = {'left': np.zeros(3), 'right': np.zeros(3)}  # forward 중 기본 앞 이동 몫
        self.chest_weight = chest_weight
        self.prev_bend = {}
        self.ik_origin = ik_origin
        self.ik_scale = ik_scale
        self.avatar_origin = (rest['leftUpperArm'] + rest['rightUpperArm']) / 2
        self.targets: dict[str, np.ndarray] = {}
        # 프레임별 손 이동 벡터(m, 주로 +Z 전방 또는 바깥쪽 X). retarget()이 몸 앞면 간격 계산 후 매 프레임 설정
        self.forward = {'left': np.zeros(3), 'right': np.zeros(3)}
        # 프레임별 얼굴 근처 보정 벡터(m). head_offsets()가 계산해 retarget()이 매 프레임 설정
        self.head = {'left': np.zeros(3), 'right': np.zeros(3)}
        # 몸 부위 기준 손 위치(contact_override). retarget()이 매 프레임 설정
        # aim[side] = (손 점 j, 아바타 얼굴 기준 목표 m, 가중치, 닿음)
        self.aim: dict[str, tuple] = {}
        # 손 방향 우선으로 아래팔을 돌린 각(라디안, 프레임 번호 → 값). hand_priority가 기록
        self.hp_log = {'left': {}, 'right': {}}
        self.ov_fixed: dict | None = None  # side → (손목 목표, 가중치). 있으면 contact_override가 그대로 씀
        # 세 번째 패스용 기록·고정값(retarget().run이 설정): 두 번째 패스에서 실제 쓴 돌림각, 위팔 밀어내기 회전 벡터
        self.swivel_used = {'left': {}, 'right': {}}
        self.push_log = {'left': {}, 'right': {}}
        self.swivel_strict = False  # True면 swivel_fixed를 그대로 씀(다시 고르지 않음)
        self.push_fixed: dict | None = None  # side → (n,3) 위팔 밀어내기 회전 벡터(시간 평활)
        # 손 방향 우선을 쓰는 정도(0~1, 프레임마다 retarget()이 넣는다). 두 손이 가까이 모인 프레임은 0에 가깝다
        self.hp_gate = {'left': 1.0, 'right': 1.0}
        self.hp_fixed: dict | None = None  # side → (n,) 손 방향 우선 아래팔 회전각(시간 평활)
        self.override_log = {'frames': 0}
        self.cur_h: dict[str, np.ndarray] = {}  # 현재 프레임 수어자 손 21점(contact_wrist_cost용, frame()이 설정)
        self.cur_parent = np.eye(3)

    def wrist_target(self, p):
        """촬영자 몸통 좌표의 점 → 아바타 월드 좌표 (어깨 중점 기준 균일 축척)"""
        return self.avatar_origin + (p - self.ik_origin) * self.ik_scale

    def solve_arm(self, side, rc, p_sho, p_elb, p_wri, override=None):
        """2-본 IK: 손목 목표에 닿도록 팔꿈치 위치를 정하고, 팔꿈치가 굽는 면은 원본 팔꿈치 방향을 따른다.
        override = (손목 목표 m, 가중치): 몸 부위 기준 손목 목표(contact_override)를 가중치만큼 섞는다(관통 해소 추가 이동은 그대로 더함)"""
        up, low, hand = (self.rest[f'{side}{b}'] for b in ('UpperArm', 'LowerArm', 'Hand'))
        chest = self.rest['upperChest']
        s = chest + rc @ (up - chest)  # 어깨 관절의 현재 월드 위치(upperChest 회전 반영)
        t = self.wrist_target(p_wri)
        lu, lf = np.linalg.norm(low - up), np.linalg.norm(hand - low)
        if self.safety and self.reach_scale.get(side):
            # 기본 앞 이동(base_forward, 5cm)은 방향에만 반영하고 거리는 굽힘각 기준으로 둔다(거리에 더하면 기본 이동만으로
            # 팔이 펴진다: '화장실' 팔꿈치 60°→38° 확인). 관통·두 팔 겹침 해소용 추가 이동은 아래에서 그대로 더한다
            base = self.base_forward[side]
            extra = self.forward[side] - base
            t = t + base
            # 팔 길이 비율 보정: 방향은 어깨폭 축척 목표(몸 기준 위치·두 손 맞닿음 유지) 쪽, 어깨에서의 거리는
            # 수어자 '어깨→손목 거리 ÷ 팔 길이'를 아바타 팔 길이에 곱한 값 → 팔꿈치 굽힘각이 수어자와 같아진다.
            # (팔이 짧은 수어자를 어깨폭으로만 줄이면 팔이 긴 아바타는 팔꿈치를 과하게 접는다.)
            # 얼굴 근처(head_w=1)는 머리 비율 보정이 우선이라 예전 목표를 쓴다.
            reach = float(np.linalg.norm(p_wri - p_sho)) * self.reach_scale[side]
            t_r = s + unit(t - s) * reach
            hw = float(self.head_w.get(side, 0.0))
            t = t_r * (1 - hw) + t * hw + self.head[side] + extra
        else:
            t = t + self.head[side] + self.forward[side]
        if override is not None and override[1] > 1e-3:
            ow = float(override[1])
            t = t * (1 - ow) + (override[0] + self.forward[side] - self.base_forward[side]) * ow
        # 팔꿈치 최대 굽힘(ROM elbow_flex_max)보다 더 접어야 닿는 목표는 그 굽힘까지만(손목이 조금 덜 닿음)
        dmin = (np.sqrt(lu * lu + lf * lf - 2 * lu * lf * np.cos(np.pi - np.radians(AS.ROM['elbow_flex_max'])))
                if self.safety else abs(lu - lf) + 1e-4)
        dist = float(np.clip(np.linalg.norm(t - s), dmin, lu + lf - 1e-4))
        u = unit(t - s)
        reach = unit(p_wri - p_sho)
        pole = (p_elb - p_sho) - np.dot(p_elb - p_sho, reach) * reach
        v = pole - np.dot(pole, u) * u
        if np.linalg.norm(v) < 1e-5:  # 원본 팔이 일직선이면 직전 굽힘면 사용
            v = self.prev_bend.get(side + '_ik', np.array([0, -1.0, 0]))
            v = v - np.dot(v, u) * u
        v = unit(v)
        self.prev_bend[side + '_ik'] = v
        cos_a = (lu * lu + dist * dist - lf * lf) / (2 * lu * dist)
        a = np.arccos(np.clip(cos_a, -1, 1))
        if self.safety:  # 팔꿈치를 어깨-손목 축 둘레로 돌려(손목 위치는 그대로) 수어자 팔꿈치 방향을 따르고 관통을 피한다
            phi = self.pick_swivel(side, s, u, v, a, lu, dist, p_elb - p_sho)
            v = np.cos(phi) * v + np.sin(phi) * np.cross(u, v)
        e = s + lu * (np.cos(a) * u + np.sin(a) * v)
        self.targets[side] = t
        return e - s, (s + u * dist) - e

    # 돌림각 후보(라디안, 5° 간격 한 바퀴). 0 = 원본 3D 팔꿈치 쪽 굽힘면
    SWIVEL_CANDIDATES = np.radians(np.arange(-180, 180, 5))
    SWIVEL_MISMATCH_W = 0.3   # 정면 2D 팔꿈치 방향 차이 0.1(약 6°)당 비용. 관통 1cm(비용 약 1)보다 작게 둬 관통 회피가 우선
    SWIVEL_POLE_W = 0.05      # 원본 3D 굽힘면에서 30° 벗어날 때 비용(정면에서 같아 보이는 앞·뒤 두 해 중 고르는 용도)
    SWIVEL_SMOOTH_W = 0.5     # 직전 프레임과 20° 차이당 비용

    def swivel_mismatch(self, u, v, a, lu, sig_up):
        """후보 돌림각별로 아바타 위팔(어깨→팔꿈치)과 수어자 위팔의 정면(x·y, 화면 평면) 방향 차이.
        각 위팔을 자기 길이로 나눈 2D 성분의 차이 크기(0이면 정면에서 같은 방향). 수어자 2D 팔꿈치는 영상에서 직접 보여
        깊이 복원 오차가 없다."""
        c = self.SWIVEL_CANDIDATES
        w_ = np.cross(u, v)
        E = np.cos(a) * u[None] + np.sin(a) * (np.cos(c)[:, None] * v[None] + np.sin(c)[:, None] * w_[None])
        L = float(np.linalg.norm(sig_up))
        if L < 1e-6:
            return np.zeros(len(c))
        return np.linalg.norm(E[:, :2] - sig_up[None, :2] / L, axis=1)

    def swivel_cost(self, side, s, u, v, a, lu, dist, phi):
        """돌림각 phi의 비용 = 어깨 범위 초과²(도) + 위팔·팔꿈치·아래팔 앞쪽의 몸통 관통²(cm). 위반이 없으면 0"""
        vp = np.cos(phi) * v + np.sin(phi) * np.cross(u, v)
        e = s + lu * (np.cos(a) * u + np.sin(a) * vp)
        w = s + u * dist
        sv = AS.shoulder_violation(e - s, w - e, side)
        cost = sum(x * x for x in sv.values()) / 100
        if self.torso is not None:
            for p, r in ((s + 0.6 * (e - s), AS.R_UPPER - AS.UPPER_ROOT_ALLOW), (s + 0.8 * (e - s), AS.R_UPPER),
                         (e, AS.R_UPPER), (e + 0.25 * (w - e), AS.R_FORE), (e + 0.5 * (w - e), AS.R_FORE)):
                d, _ = self.torso.depth(p, r)
                if d > AS.CONTACT_TOL * 0.5:
                    cost += ((d - AS.CONTACT_TOL * 0.5) * 100) ** 2
        cost += self.contact_wrist_cost(side, e - s, w - e)
        return cost

    def contact_wrist_cost(self, side, d_up, d_low) -> float:
        """얼굴 접촉 프레임(닿음 가중치 t)에서 이 팔꿈치 위치일 때 수어자 손 방향을 만들려면 손목이 범위를 넘는 정도의 비용.
        손목 범위 제한(limit_arm)이 손 방향을 자르면 접촉점이 목표에서 벗어난다(실측 '괜찮다' C: 계획한 손 방향과 35° 차이,
        새끼손가락 끝이 턱 앞 11cm). 접촉 위치를 지키도록 팔꿈치 돌림각을 손목이 범위 안에 드는 쪽으로 고르게 한다.
        비용 = (넘친 각, 도)² / 100 × t (어깨 범위 초과와 같은 축척). 접촉이 아닌 프레임은 0"""
        aim = self.aim.get(side)
        h = self.cur_h.get(side)
        if aim is None or h is None or aim[3] < 0.05:
            return 0.0
        tmp_l, tmp_w = {}, {}
        prev = dict(self.prev_bend)
        self.set_arm(side, self.cur_parent, d_up, d_low, h, tmp_l, tmp_w)
        self.prev_bend = prev
        m, ratio, _ = self.wrist_swing(side, tmp_l)
        if ratio <= 1.0:
            return 0.0
        ex = np.degrees(m) * (1 - 1 / ratio)
        return float(ex * ex / 100 * aim[3])

    def pick_swivel(self, side, s, u, v, a, lu, dist, sig_up=None) -> float:
        """첫 패스: 관통·어깨 범위 비용(swivel_cost)이 0인 후보 가운데 싼 비용(정면 2D 팔꿈치 방향 차이(수어자 영상 기준)
        + 원본 3D 굽힘면에서 벗어난 정도 + 직전 프레임과 차이)이 가장 작은 것을 고른다.
        즉 수어자 팔꿈치 방향을 따르고, 관통·범위 위반을 피할 때만 벗어난다(위반 회피가 항상 우선).
        싼 비용 순으로 보다가 위반 없는 첫 후보에서 멈춘다. 위반 없는 후보가 없으면 위반 비용 + 싼 비용이 가장 작은 것
        (그래도 남는 위팔 관통은 frame()의 push_out_of_torso가 처리).
        두 번째 패스(swivel_fixed): 시간 평활한 값을 쓰되, 그 값에서 위반이 생기면 ±30° 안에서 같은 규칙으로 다시 고른다."""
        c = self.SWIVEL_CANDIDATES
        if self.swivel_fixed is not None:
            phi = float(self.swivel_fixed[side][self.k])
            if self.swivel_strict:
                return phi
            best = None
            for dphi in sorted(np.radians(np.arange(-30, 31, 5)), key=abs):  # 평활 값에서 가까운 순
                sc = self.swivel_cost(side, s, u, v, a, lu, dist, phi + dphi)
                if sc <= 0:
                    best = (0.0, phi + dphi)
                    break
                if best is None or sc < best[0]:
                    best = (sc, phi + dphi)
            self.swivel_used[side][self.k] = float(best[1])
            return float(best[1])
        mis = self.swivel_mismatch(u, v, a, lu, sig_up) if sig_up is not None else np.zeros(len(c))
        prev = self.prev_phi[side]
        cheap = (self.SWIVEL_MISMATCH_W * (mis / 0.1) ** 2 + self.SWIVEL_POLE_W * (np.degrees(c) / 30) ** 2
                 + self.SWIVEL_SMOOTH_W * (np.degrees(AS.wrap(c - prev)) / 20) ** 2)
        best = None
        for idx in np.argsort(cheap):
            sc = self.swivel_cost(side, s, u, v, a, lu, dist, c[idx])
            if sc <= 0:
                best = (0.0, float(c[idx]))
                break
            # 위반 없는 후보가 하나도 없을 때는 위반 비용만 보지 않고 싼 비용(수어자 팔꿈치 방향과의 차이)을 더해 고른다.
            # 위반 비용만 보면 몸 앞을 가로지르는 팔(아래팔이 가슴 앞)에서 관통이 조금 덜하다는 이유로 팔꿈치를 어깨 높이까지
            # 올린 자세가 뽑혔다(실측 '건너다' 왼팔: 수어자 팔꿈치는 어깨 아래 0.9 어깨폭, 고른 자세는 어깨 높이).
            # 남는 관통은 뒤 단계(위팔 밀어내기, 손목 목표 앞 이동)가 맡는다
            tot = sc + float(cheap[idx])
            if best is None or tot < best[0]:
                best = (tot, float(c[idx]))
        phi = prev + float(AS.wrap(best[1] - prev))  # 이어지게 펼친 값(평활용)
        self.prev_phi[side] = phi
        self.swivel_log[side].append(phi)
        return phi

    def limit_arm(self, side, local):
        """해부학 관절 범위 적용(local 직접 수정). 손가락 로컬 회전(손 모양)은 손 기준으로 유지한다.
        1) LowerArm: 스윙-비틀림 분해 → 비틀림은 Hand로 옮기고(메시의 롤 보조 뼈가 아래팔에 나눠 줌),
           남은 경첩 굽힘을 0~145°로, 옆꺾임 제거
        2) Hand: 아래팔 비틀림(엎침·뒤침)을 직전 프레임에 이어지게 펼친 뒤 엎침 80°·뒤침 85°, 손목 굽힘·치우침 타원 범위
           (범위 밖 방향은 같은 비율로 줄여 경계로 옮기되, 얼굴 기준 프레임은 그 가중치만큼 경계의 가장 가까운 점 쪽으로 옮김)
        3) 손가락(엄지 제외): 뿌리 마디 굽힘 0~90°·벌림 ±25°, 중간 0~100°, 끝 0~80° 경첩(출처는 arm_safety.py)"""
        R = AS.ROM
        # 비틀림 축은 아바타 아래팔 실제 방향(X에서 약 0.3° 기욺): 이 축으로 나눠야 손목 위치가 정확히 그대로다
        d_f0 = unit(self.rest_dir(f'{side}LowerArm', f'{side}Hand'))
        S, tw = AS.split_twist(local[f'{side}LowerArm'], d_f0)
        S, _, hit = AS.limit_hinge(S, d_f0, AS.Z, R['elbow_flex_min'], R['elbow_flex_max'])
        self.clamped['elbow'] += hit
        H = AS.axis_angle(d_f0, tw) @ local[f'{side}Hand']
        S_h, tw_h = AS.split_twist(H, AS.X)
        prev = self.prev_twist.get(side)
        if prev is not None:
            tw_h = prev + AS.wrap(tw_h - prev)
        self.prev_twist[side] = tw_h
        # 두 팔 모두 X축 둘레 + 비틀림 = 엎침(손바닥이 뒤로), - = 뒤침. 엎침 80°·뒤침 85°(arm_safety ROM 출처)
        lo, hi = -np.radians(R['supination']), np.radians(R['pronation'])
        tw_c = float(np.clip(tw_h, lo, hi))
        self.clamped['twist'] += tw_c != tw_h
        d_h0 = unit(self.rest_dir(f'{side}Hand', f'{side}MiddleProximal'))
        hand = S_h @ AS.axis_angle(AS.X, tw_c)
        aim = self.aim.get(side)
        near_w = float(np.clip(aim[2], 0.0, 1.0)) if aim is not None else 0.0  # 얼굴 기준 가중치(face_anchor_targets의 w)
        for it in range(3):  # 원뿔 제한 회전이 X축 비틀림을 조금 섞으므로 다시 분해해 2~3번 반복
            S_h, tw_now = AS.split_twist(hand, AS.X)
            tw_now = float(np.clip(tw_now, lo, hi))
            # 손목 굽힘·치우침은 엎침·뒤침한 아래팔 끝 기준으로 잰다: hand = T(비틀림) @ S2 (비틀림 먼저, 그다음 손목 스윙).
            # S_h(비틀림 전 아래팔 기준 스윙)로 재면 엎침 70°일 때 손목 폄이 옆 치우침으로 섞여 좁은 치우침 범위에 잘린다('화장실')
            S2 = AS.axis_angle(AS.X, -tw_now) @ S_h @ AS.axis_angle(AS.X, tw_now)
            S2_in = S2
            S2, ratio = AS.limit_cone(S2_in, d_h0, -AS.Y, AS.Z, (-R['wrist_ext'], R['wrist_flex']),
                                      (-R['wrist_ulnar'], R['wrist_radial']))
            if ratio > 1 and near_w > 1e-3:
                # 얼굴 기준 프레임(가중치 near_w)은 범위 밖 방향을 타원 위 가장 가까운 점으로 옮긴다(limit_cone_nearest 설명:
                # 같은 비율로 줄이면 범위 안인 굽힘까지 줄어, 턱에 대려고 젖힌 손이 다시 서고 접촉점이 벗어남). 두 결과 모두 범위 경계
                # 위라 가중치로 섞어도 범위 안이다. 그 밖의 프레임은 limit_cone 그대로 둔다(모든 프레임에 쓰면 시험 5단어에서
                # 손바닥 법선 차이는 줄었지만 손목 각가속도가 1~6% 늘어, 따로 확인하기 전에는 넓히지 않음)
                S2n, _ = AS.limit_cone_nearest(S2_in, d_h0, -AS.Y, AS.Z, (-R['wrist_ext'], R['wrist_flex']),
                                               (-R['wrist_ulnar'], R['wrist_radial']))
                S2 = AS.slerp_mat(S2, S2n, near_w)
            if it == 0:
                self.clamped['wrist'] += ratio > 1
            hand = AS.axis_angle(AS.X, tw_now) @ S2
            if ratio <= 1.0001:
                break
        local[f'{side}LowerArm'] = S
        local[f'{side}Hand'] = hand
        for finger in ('Index', 'Middle', 'Ring', 'Little'):
            segs = DEFAULT_SEGMENTS
            for k, seg in enumerate(segs):
                bone = f'{side}{finger}{seg}'
                child = f'{side}{finger}{segs[k + 1]}' if k + 1 < len(segs) else bone + '_tip'
                d0 = unit(self.rest_dir(bone, child))
                if seg == 'Proximal':  # 굽힘·벌림을 따로 자름(타원으로 자르면 젖힘 0° 쪽에서 벌림까지 없어짐, limit_flex_side 설명)
                    m, hit = AS.limit_flex_side(local[bone], d0, -AS.Y, AS.Z, (-R['mcp_ext'], R['mcp_flex']),
                                                (-R['mcp_abd'], R['mcp_abd']))
                elif seg == 'Intermediate':
                    m, _, hit = AS.limit_hinge(local[bone], d0, -AS.Y, -R['pip_ext'], R['pip_flex'])
                else:
                    m, _, hit = AS.limit_hinge(local[bone], d0, -AS.Y, -R['dip_ext'], R['dip_flex'])
                self.clamped['finger'] += bool(hit)
                local[bone] = m

    def avatar_hand_offsets(self, side, h, rh) -> np.ndarray:
        """수어자 손 21점 h의 방향(손 회전 rh·손가락 마디 방향)대로 아바타 손을 놓았을 때 손목 기준 21점 위치(m).
        frame()의 손·손가락 회전 계산과 같은 식이다(손가락 범위 제한 전)."""
        out = np.zeros((21, 3))
        hand = self.rest[f'{side}Hand']
        for finger, ids in FINGERS.items():
            segs = SEGMENTS.get(finger, DEFAULT_SEGMENTS)
            parent_w = rh
            p = rh @ (self.rest[f'{side}{finger}{segs[0]}'] - hand)
            out[ids[0]] = p
            for k, seg in enumerate(segs):
                bone = f'{side}{finger}{seg}'
                child = f'{side}{finger}{segs[k + 1]}' if k + 1 < len(segs) else bone + '_tip'
                parent_w = parent_w @ from_to(self.rest_dir(bone, child), parent_w.T @ (h[ids[k + 1]] - h[ids[k]]))
                p = p + parent_w @ (self.rest[child] - self.rest[bone])
                out[ids[k + 1]] = p
        return out

    def contact_override(self, side, h, local, world):
        """몸 부위 기준 손목 목표. 반환 (손목 목표 m, 가중치) 또는 None.
        1) 얼굴(self.aim): 접촉 손 점 j의 목표 T(아바타 얼굴 기준점 + 수어자 어깨폭 비율 차이)
           (두 손 접촉을 왼손 기준으로 두는 방식도 시험했으나, 손목 범위 제한 뒤 손 방향이 바뀌고 접촉점이 프레임마다 바뀌어
            감사 두 손 간격이 오히려 벌어져 뺐다)
        2) 수어자 손 방향 그대로 아바타 손을 놓았을 때 손목→j 벡터 v(아바타 손 크기)로 손목 목표 W = T - v.
           (아바타 손은 어깨폭 대비 수어자보다 약 1.6배 커서, 몸 비율로 옮긴 손목에 그대로 두면 손끝이 목표를 지나친다)
        한계: 손목 관절 범위·몸통 관통 해소가 손 방향·손목 위치를 바꾸면 접촉점이 목표에서 벗어난다(괜찮다 턱 약 8~12cm 남음).
        아바타 턱(z≈0.06m)이 가슴 앞면(z≈0.10~0.13m)보다 뒤에 있어, 수어자처럼 손끝이 위·앞을 향한 채로는 손목이 가슴 속에 들어가기 때문"""
        if self.ov_fixed is not None:  # retarget()이 미리 계산해 시간 평활한 (손목 목표, 가중치)
            W, w = self.ov_fixed[side]
            if w <= 1e-3:
                return None
            self.override_log['frames'] += w > 0.5
            return np.asarray(W, float), float(w)
        if side not in self.aim or self.aim[side][2] <= 1e-3:
            return None
        j, T, w, _ = self.aim[side]
        rh = align(self.rest_dir(f'{side}Hand', f'{side}MiddleProximal'), self.thumb_side_rest(side), h[9] - h[0], h[5] - h[17])
        if rh is None:
            return None
        W = T - self.avatar_hand_offsets(side, h, rh)[j]
        self.override_log['frames'] += w > 0.5
        return W, w

    def push_out_of_torso(self, side, local, step_deg=2.0, max_steps=30, parts=('upper', 'fore', 'hand')) -> int:
        """팔(위팔 60% 지점~손끝 표본점)이 몸통 단면을 CONTACT_TOL/2 넘게 뚫으면, 가장 깊은 점이 몸 바깥 방향으로
        나가도록 어깨를 중심으로 위팔을 step_deg씩 돌린다(팔 전체가 함께 움직임, 팔꿈치·손목 각은 그대로).
        반환: 돌린 횟수(0이면 관통 없음)"""
        eye = np.eye(3)
        rc = local.get('upperChest', eye)
        for it in range(max_steps):
            c = AS.chain(local, self.rest, side)
            pts, rad, part = AS.arm_samples(c)
            best, best_p, best_o = 0.0, None, None
            for p, r, pa in zip(pts, rad, part):
                if pa not in parts:
                    continue
                d, o = self.torso.depth(p, r)
                if d > best:
                    best, best_p, best_o = d, p, o
            if best <= AS.CONTACT_TOL * 0.5 or best_o is None:
                return it
            axis = unit(np.cross(best_p - c['sho'], best_o))
            if np.linalg.norm(axis) < 0.5:
                return it
            local[f'{side}UpperArm'] = rc.T @ AS.axis_angle(axis, np.radians(step_deg)) @ c['wu']
        return max_steps

    def side_world(self, side, local, world):
        """한 팔의 월드 회전을 로컬 회전에서 다시 계산(범위 제한·쉼 섞기 뒤)"""
        wu = world['upperChest'] @ local[f'{side}UpperArm']
        wl = wu @ local[f'{side}LowerArm']
        wh = wl @ local[f'{side}Hand']
        world[f'{side}UpperArm'], world[f'{side}LowerArm'], world[f'{side}Hand'] = wu, wl, wh
        for finger in FINGERS:
            p = wh
            for seg in SEGMENTS.get(finger, DEFAULT_SEGMENTS):
                bone = f'{side}{finger}{seg}'
                p = p @ local[bone]
                world[bone] = p

    def rest_dir(self, a: str, b: str):
        return self.rest[b] - self.rest[a]

    def thumb_side_rest(self, side: str):
        return self.rest_dir(f'{side}LittleProximal', f'{side}IndexProximal')

    def shoulder_pos(self, rc, side):
        """어깨 관절의 현재 월드 위치(upperChest 회전 반영)"""
        chest = self.rest['upperChest']
        return chest + rc @ (self.rest[f'{side}UpperArm'] - chest)

    def set_arm(self, side, parent, d_up, d_low, h, local, world):
        """위팔·아래팔 방향(d_up, d_low)과 수어자 손 21점 h로 위팔·아래팔·손 회전을 정해 local·world에 쓴다. 반환 (ru, rl, rh)"""
        # 위팔: 방향 + 팔꿈치 굽힘 방향(기본자세에서 아래팔이 굽는 쪽 = 정면 +Z)
        ru = align(self.rest_dir(f'{side}UpperArm', f'{side}LowerArm'), np.array([0, 0, 1.0]), d_up, d_low)
        if ru is None:  # 팔이 거의 펴져 굽힘면이 없으면 직전 굽힘 방향 사용
            ru = align(self.rest_dir(f'{side}UpperArm', f'{side}LowerArm'), np.array([0, 0, 1.0]), d_up,
                       self.prev_bend.get(side, np.array([0, 0, 1.0])))
        else:
            self.prev_bend[side] = d_low - np.dot(d_low, unit(d_up)) * unit(d_up)
        local[f'{side}UpperArm'] = parent.T @ ru
        world[f'{side}UpperArm'] = ru
        # 아래팔: 방향 + 엄지 쪽 축(회내/회외)
        thumb_side = h[5] - h[17]
        rl = align(self.rest_dir(f'{side}LowerArm', f'{side}Hand'), self.thumb_side_rest(side), d_low, thumb_side)
        if rl is None:
            rl = from_to(self.rest_dir(f'{side}LowerArm', f'{side}Hand'), d_low) @ ru
        local[f'{side}LowerArm'] = ru.T @ rl
        world[f'{side}LowerArm'] = rl
        # 손: 손목→중지 MCP + 엄지 쪽 축
        rh = align(self.rest_dir(f'{side}Hand', f'{side}MiddleProximal'), self.thumb_side_rest(side),
                   h[9] - h[0], thumb_side)
        if rh is None:
            rh = rl
        local[f'{side}Hand'] = rl.T @ rh
        world[f'{side}Hand'] = rh
        return ru, rl, rh

    def wrist_swing(self, side, local):
        """limit_arm과 같은 분해(아래팔 비틀림을 손으로 옮기고 엎침·뒤침 범위 적용)로 본 손목 스윙 크기 m(라디안)과
        그 방향의 타원 한계 대비 비율(1 넘으면 범위 밖), 굽힘 성분(라디안, +굽힘 / -폄)"""
        R = AS.ROM
        d_f0 = unit(self.rest_dir(f'{side}LowerArm', f'{side}Hand'))
        _, tw = AS.split_twist(local[f'{side}LowerArm'], d_f0)
        H = AS.axis_angle(d_f0, tw) @ local[f'{side}Hand']
        S_h, tw_h = AS.split_twist(H, AS.X)
        tw_c = float(np.clip(tw_h, -np.radians(R['supination']), np.radians(R['pronation'])))
        S_h = AS.axis_angle(AS.X, -tw_c) @ S_h @ AS.axis_angle(AS.X, tw_c)  # 엎침·뒤침한 아래팔 끝 기준(limit_arm과 같음)
        d_h0 = unit(self.rest_dir(f'{side}Hand', f'{side}MiddleProximal'))
        v = unit(S_h @ d_h0)
        m = float(np.arccos(np.clip(np.dot(v, d_h0), -1, 1)))
        n_flex = unit(-AS.Y - np.dot(-AS.Y, d_h0) * d_h0)  # limit_cone과 같은 굽힘 방향
        t = v - np.dot(v, d_h0) * d_h0
        flex = m * float(np.dot(unit(t), n_flex)) if np.linalg.norm(t) > 1e-9 else 0.0
        _, ratio = AS.limit_cone(S_h, d_h0, -AS.Y, AS.Z, (-R['wrist_ext'], R['wrist_flex']),
                                 (-R['wrist_ulnar'], R['wrist_radial']))
        return m, float(ratio), flex

    HAND_PRIORITY_MAX_DEG = 60.0  # 손 방향 우선으로 아래팔을 돌리는 최대 각(이보다 크면 손목 범위 제한이 나머지를 자른다)

    def hand_priority(self, side, parent, d_up, d_low, h, local):
        """손 방향 우선(손목 범위 안에서 수어자 손 방향 유지): 손목을 폄 한계(70°)보다 더 젖혀야 하면 팔꿈치는 그대로 두고
        아래팔을 손목 굽힘 축(수어자 손의 엄지 쪽 가로축) 둘레로 넘친 폄 각만큼 돌린다(아래팔이 서고 손목 위치가 바뀜).
        옆 치우침 초과는 고치지 않는다(limit_arm이 자름). 팔꿈치 최대 굽힘 145°, 최대 HAND_PRIORITY_MAX_DEG까지.
        바꿀 필요가 없으면 None, 있으면 새 아래팔 벡터(길이 같음)."""
        hd = unit(h[9] - h[0])
        ts = h[5] - h[17]
        axis = unit(ts - np.dot(ts, hd) * hd)
        if not np.all(np.isfinite(axis)) or np.linalg.norm(axis) < 0.5:
            return None
        if self.hp_fixed is not None:  # 세 번째 패스: 두 번째 패스 회전(회전 벡터)을 시간 평활한 값을 그대로 쓴다(축 떨림도 평활)
            rvec = np.asarray(self.hp_fixed[side][self.k], float)
            if np.linalg.norm(rvec) < 1e-4:
                return None
            d = matrix_from_rotvec(rvec) @ d_low
            if np.arccos(np.clip(np.dot(unit(d_up), unit(d)), -1, 1)) > np.radians(AS.ROM['elbow_flex_max']):
                return None
            self.clamped['hand_priority'] = self.clamped.get('hand_priority', 0) + 1
            return d
        # 두 손이 모인 프레임은 손목 위치(두 손의 위치 관계)를 지키는 쪽을 택해 손 방향 우선을 줄인다. 한 손만 손목이 옮겨지면
        # 두 손이 벌어진다(실측 '돕다': 왼 손목만 옮겨져 두 손 중지 뿌리 사이가 옆으로 8cm → 11~14cm)
        gate = float(self.hp_gate.get(side, 1.0))
        if gate <= 1e-3:
            return None
        ext_lim = np.radians(AS.ROM['wrist_ext'])
        _, _, flex = self.wrist_swing(side, local)
        if -flex <= ext_lim + np.radians(0.5):
            return None
        lf = float(np.linalg.norm(d_low))
        d0 = unit(d_low)
        tmp_l, tmp_w = dict(local), {}
        max_flex = np.radians(AS.ROM['elbow_flex_max'])
        lim = np.radians(self.HAND_PRIORITY_MAX_DEG) * gate

        def ext_after(beta):
            d = AS.axis_angle(axis, beta) @ d0
            self.set_arm(side, parent, d_up, d * lf, h, tmp_l, tmp_w)
            return -self.wrist_swing(side, tmp_l)[2], d
        # 폄을 줄이는 회전 방향을 작은 시험 회전으로 정한다
        sgn = 1.0 if ext_after(np.radians(3))[0] < ext_after(-np.radians(3))[0] else -1.0
        beta, ext = 0.0, -flex
        for _ in range(5):
            step = ext - ext_lim + np.radians(1.0)
            nb = float(np.clip(beta + sgn * step, -lim, lim))
            ext_n, d = ext_after(nb)
            if np.arccos(np.clip(np.dot(unit(d_up), d), -1, 1)) > max_flex:  # 팔꿈치 굽힘 범위 밖이면 그만
                break
            beta, ext = nb, ext_n
            if ext <= ext_lim + np.radians(0.5) or abs(beta) >= lim:
                break
        if beta == 0.0:
            return None
        self.hp_log[side][self.k] = axis * beta  # 회전 벡터(월드)
        self.set_arm(side, parent, d_up, d_low, h, tmp_l, tmp_w)  # prev_bend를 원래 값으로
        total = beta
        self.clamped['hand_priority'] = self.clamped.get('hand_priority', 0) + 1
        return AS.axis_angle(axis, total) @ d0 * lf

    def frame(self, body, hands: dict[str, np.ndarray], base_shoulder) -> tuple[dict[str, np.ndarray], dict]:
        """한 프레임의 정규화 본 로컬 회전(행렬)과 월드 회전을 반환"""
        local, world = {}, {}
        # 1) upperChest: 기준 대비 어깨선 회전(기울기·비틀기)만 일부 반영
        cur = body[B_LSHO] - body[B_RSHO]
        rc = from_to(base_shoulder, cur)
        q = quat_from_matrix(rc)
        q = slerp(np.array([0, 0, 0, 1.0]), q, self.chest_weight)
        rc = matrix_from_quat(q)
        local['upperChest'] = rc
        world['upperChest'] = rc
        for side, (sho, elb) in (('left', (B_LSHO, B_LELB)), ('right', (B_RSHO, B_RELB))):
            h = hands[side]
            ov = None
            if self.safety and self.ik_origin is not None:
                ov = self.contact_override(side, h, local, world)

            p_sho, p_elb, p_wri = body[sho], body[elb], h[0]
            parent = world['upperChest']  # shoulder(쇄골) 본은 기본자세 유지
            d_up, d_low = p_elb - p_sho, p_wri - p_elb
            if self.ik_origin is not None:
                self.cur_h[side], self.cur_parent = h, parent
                d_up, d_low = self.solve_arm(side, rc, p_sho, p_elb, p_wri, ov)
            ru, rl, rh = self.set_arm(side, parent, d_up, d_low, h, local, world)
            if self.safety and self.ik_origin is not None:
                # 손 방향 우선: 손목을 범위 밖으로 젖혀야 하는 프레임은 팔꿈치를 더 굽혀 아래팔을 손 쪽으로 세운다(손목 위치가 바뀜)
                d_low2 = self.hand_priority(side, parent, d_up, d_low, h, local)
                if d_low2 is not None:
                    d_low = d_low2
                    ru, rl, rh = self.set_arm(side, parent, d_up, d_low, h, local, world)
                    self.targets[side] = self.shoulder_pos(rc, side) + d_up + d_low
            # 손가락: 각 마디 방향을 부모 좌표계로 옮겨 최소 회전(굽힘+벌림)
            for finger, ids in FINGERS.items():
                parent_w = rh
                segs = SEGMENTS.get(finger, DEFAULT_SEGMENTS)
                for k, seg in enumerate(segs):
                    bone = f'{side}{finger}{seg}'
                    child = f'{side}{finger}{segs[k + 1]}' if k + 1 < len(segs) else bone + '_tip'
                    target = h[ids[k + 1]] - h[ids[k]]
                    lq = from_to(self.rest_dir(bone, child), parent_w.T @ target)
                    local[bone] = lq
                    parent_w = parent_w @ lq
                    world[bone] = parent_w
            if self.safety:
                self.limit_arm(side, local)
                if self.torso is not None:
                    # 돌림각을 골라도 위팔(팔꿈치 쪽)이 몸통을 뚫는 프레임(B '화장실' 89프레임, 모두 위팔): 위팔을 바깥으로 민다.
                    # 아래팔·손 관통은 retarget()의 손목 이동 반복이 맡으므로 여기서는 위팔 표본만 본다.
                    # 세 번째 패스는 두 번째 패스의 밀어내기 회전을 시간 평활한 값(push_fixed)을 먼저 적용하고 남은 관통만 더 민다
                    wu0 = rc @ local[f'{side}UpperArm']
                    if self.push_fixed is not None:
                        local[f'{side}UpperArm'] = rc.T @ matrix_from_rotvec(self.push_fixed[side][self.k]) @ wu0
                    self.clamped['upper_push'] += self.push_out_of_torso(side, local, parts=('upper',)) > 0
                    self.push_log[side][self.k] = rotvec_from_matrix(rc @ local[f'{side}UpperArm'] @ wu0.T)
            w = float(self.rest_w.get(side, 0.0))
            if w > 1e-3 and self.rest_pose:  # 손을 내려 쉬는 구간: 앱 기본 자세(팔 내림)로 섞는다
                for name in [n for n in local if n.startswith(side)]:
                    local[name] = AS.slerp_mat(local[name], self.rest_pose.get(name, np.eye(3)), w)
                if self.safety and self.torso is not None and w < 1 - 1e-3:
                    # 섞는 중간 자세는 손목 목표·돌림각 선택을 거치지 않아 팔꿈치 안쪽이 몸통을 뚫을 수 있다 → 따로 검사
                    self.clamped['blend_push'] += self.push_out_of_torso(side, local) > 0
            if self.safety or w > 1e-3:
                self.side_world(side, local, world)
        return local, world


def slerp(a, b, t):
    if np.dot(a, b) < 0:
        b = -b
    d = float(np.clip(np.dot(a, b), -1, 1))
    if d > 0.9995:
        q = a + t * (b - a)
        return q / np.linalg.norm(q)
    th = np.arccos(d)
    return (np.sin((1 - t) * th) * a + np.sin(t * th) * b) / np.sin(th)


def active_range(body, left, right, fps: float, threshold=0.08, pad_sec=0.25):
    """손이 시작 자세에서 threshold(m) 이상 움직인 구간만 남기는 휴리스틱 절단.
    형태소 시간 구간이 없는 촬영본용 임시 방법이며 수어 의미 구간 판정이 아니다."""
    n = len(body)
    start_pose = np.concatenate([left[:5, 0], right[:5, 0]]).reshape(2, 5, 3).mean(axis=1)
    end_pose = np.concatenate([left[-5:, 0], right[-5:, 0]]).reshape(2, 5, 3).mean(axis=1)
    disp = np.maximum(
        np.linalg.norm(np.stack([left[:, 0], right[:, 0]], 1) - start_pose, axis=2).max(1),
        0)
    disp_end = np.linalg.norm(np.stack([left[:, 0], right[:, 0]], 1) - end_pose, axis=2).max(1)
    act = np.where((disp > threshold) & (disp_end > threshold))[0]
    if len(act) == 0:
        return 0, n - 1
    pad = int(round(pad_sec * fps))
    return max(0, int(act[0]) - pad), min(n - 1, int(act[-1]) + pad)


class BodyFront:
    """아바타 몸 앞면 깊이 격자(data/avatar_body_front.json). front(x,y)=그 위치의 몸 표면 z, 없으면 -inf"""

    def __init__(self, path: Path = BODY_FRONT):
        d = json.loads(Path(path).read_text(encoding='utf-8'))
        grid = lambda g: (np.array(g['xs']), np.array(g['ys']),
                          np.array([[np.nan if v is None else v for v in row] for row in g['front_z']], dtype=float))
        self.grids = [grid(d)]
        self.head = d.get('head', {}).get('landmarks')
        if 'head' in d:  # 얼굴·머리카락 앞면(2cm 격자). 몸 격자보다 촘촘해 얼굴 앞 손 관통을 막는다
            self.grids.append(grid(d['head']))

    def front(self, x: float, y: float) -> float:
        return max(self._sample(*g, x, y) for g in self.grids)

    @staticmethod
    def _sample(xs, ys, z, x: float, y: float) -> float:
        if not (xs[0] <= x <= xs[-1] and ys[0] <= y <= ys[-1]):
            return -np.inf
        i = min(int(np.searchsorted(ys, y, side='right')) - 1, len(ys) - 2)
        j = min(int(np.searchsorted(xs, x, side='right')) - 1, len(xs) - 2)
        cell = z[i:i + 2, j:j + 2]
        ty = (y - ys[i]) / (ys[i + 1] - ys[i])
        tx = (x - xs[j]) / (xs[j + 1] - xs[j])
        # 가장 가까운 모서리에 측정면이 없으면 몸 바깥(옆구리 너머)으로 본다
        if not np.isfinite(cell[int(round(ty)), int(round(tx))]):
            return -np.inf
        w = np.array([[(1 - ty) * (1 - tx), (1 - ty) * tx], [ty * (1 - tx), ty * tx]])
        ok = np.isfinite(cell)
        return float((w * np.where(ok, cell, 0)).sum() / w[ok].sum())  # 측정된 모서리만으로 쌍선형 보간


def arm_points(local: dict, world: dict, rest: dict, side: str) -> np.ndarray:
    """순기구학: 아래팔 위 표본점(팔꿈치→손목 50/75/100%) + 손가락 마디·끝 위치"""
    chest_p = rest['upperChest']
    rc = local.get('upperChest', np.eye(3))
    up, low, hand = (rest[f'{side}{b}'] for b in ('UpperArm', 'LowerArm', 'Hand'))
    wu = rc @ local[f'{side}UpperArm']
    wl = wu @ local[f'{side}LowerArm']
    elbow = chest_p + rc @ (up - chest_p) + wu @ (low - up)
    wrist = elbow + wl @ (hand - low)
    pts = [elbow + t * (wrist - elbow) for t in (0.5, 0.75, 1.0)]
    for finger in FINGERS:
        segs = SEGMENTS.get(finger, DEFAULT_SEGMENTS)
        first = f'{side}{finger}{segs[0]}'
        p = wrist + world[f'{side}Hand'] @ (rest[first] - hand)
        pts.append(p)
        for k, seg in enumerate(segs):
            bone = f'{side}{finger}{seg}'
            child = f'{side}{finger}{segs[k + 1]}' if k + 1 < len(segs) else bone + '_tip'
            p = p + world[bone] @ (rest[child] - rest[bone])
            pts.append(p)
    return np.array(pts)


def penetration(points: np.ndarray, body_front: BodyFront) -> float:
    """몸 앞면보다 뒤(안쪽)에 있는 최대 깊이(m). 0이면 관통 없음"""
    return max(0.0, max(body_front.front(p[0], p[1]) - p[2] for p in points))


def head_offsets(body, hands: dict[str, np.ndarray], rest: dict, landmarks: dict, signer_origin, scale: float):
    """얼굴 근처 손 위치 보정(촬영자 머리 비율 → 아바타 머리 비율).
    몸 비율(어깨폭, 약 0.7배)로만 줄이면 머리가 큰 아바타에서 귀·옆머리·이마를 가리키는 손이
    볼·눈·입 앞에 떨어진다(실측: 귀 반폭 촬영자 약 8cm, 아바타 10cm / 코 돌출 7~9cm, 12cm).
    손 21점 중 머리 기준점에 가장 가까운 점이 아바타 머리의 같은 상대 위치에 오도록 손 전체를 옮기는 벡터를 돌려준다.
    머리 기준점에서 HEAD_NEAR 안은 전부 보정, HEAD_FAR 밖은 보정 없음(그 사이 부드럽게). 학습이 아닌 비율 계산이다."""
    eye = (body[:, B_REYE] + body[:, B_LEYE]) / 2
    ear = (body[:, B_REAR] + body[:, B_LEAR]) / 2
    nose = body[:, B_NOSE]
    # 머리 기준점: 좌우·앞뒤는 두 귀의 중점, 높이는 눈
    center = np.stack([ear[:, 0], eye[:, 1], ear[:, 2]], axis=1)
    ear_half = np.median(np.linalg.norm(body[:, B_LEAR] - body[:, B_REAR], axis=1)) / 2
    nose_fwd = np.median(nose[:, 2] - ear[:, 2])
    lm = landmarks
    # 높이 배율은 좌우(머리 폭) 배율과 같게 둔다. 눈-코 높이로 재면 코가 낮게 그려진 아바타에서 1.4배 이상으로 커져
    # 머리 위 동작('왜', '까먹다')이 원본보다 6cm 가량 높아짐
    kx = lm['ear_half_width'] / ear_half
    k = np.array([kx, kx, (lm['nose_tip'][2] - lm['ear_z']) / nose_fwd])
    k = np.clip(np.nan_to_num(k, nan=1.0), 0.8, 1.8)  # 키포인트 이상치 대비
    av_center = np.array([0.0, lm['eye_y'], lm['ear_z']])
    av_origin = (rest['leftUpperArm'] + rest['rightUpperArm']) / 2
    out, weight = {}, {}
    for side, h in hands.items():
        d = np.linalg.norm(h - center[:, None], axis=2)  # (프레임, 21)
        j = d.argmin(axis=1)
        q = h[np.arange(len(h)), j]
        dist = d[np.arange(len(h)), j]
        x = np.clip((dist - HEAD_NEAR) / (HEAD_FAR - HEAD_NEAR), 0, 1)
        w = 1 - x * x * (3 - 2 * x)
        body_map = av_origin + (q - signer_origin) * scale
        rel = q - center
        # 앞뒤: 얼굴 표면(코끝)까지는 얼굴 돌출 비율 k[2], 그보다 앞(얼굴에서 떨어진 손)은 머리 폭 비율 k[0]
        # (전부 k[2]로 늘리면 얼굴 앞 15cm 손이 24cm까지 멀어짐 — '시청'·'안되다'에서 확인)
        front = np.maximum(rel[:, 2] - nose_fwd, 0)
        mz = (rel[:, 2] - front) * k[2] + front * k[0]
        head_map = av_center + np.stack([rel[:, 0] * k[0], rel[:, 1] * k[1], mz], axis=1)
        out[side] = smooth(w[:, None] * (head_map - body_map), 1.5)
        weight[side] = w
    return out, weight, k


def face_anchor_targets(frames_kp: list, body, hands: dict, rest: dict, face_lm: dict, signer_origin, scale: float,
                        rest_w=None) -> dict:
    """몸 부위(얼굴) 기준 손 위치. nikl_to_lift.face_anchors가 프레임마다 적은 [기준점, 손 점 j, dx, dy, 가중치, 닿음]으로
    아바타 얼굴의 같은 기준점(arm_safety.avatar_face_landmarks, VRM 메시에서 잼)에서 같은 어깨폭 비율만큼 떨어진 목표를 만든다.
    - x·y: 아바타 기준점 + (dx, -dy) × 아바타 어깨폭 (영상 y는 아래가 +, 아바타 y는 위가 +)
    - 깊이: 닿음이면 아바타 얼굴 표면(기준점 z + HEAD_CLEARANCE), 아니면 수어자 손 점의 코 대비 깊이를 몸 비율로 옮긴 값. 그 사이는 닿음 값으로 섞음
    반환: side → {'w': (n,), 'j': (n,), 'target': (n,3), 'move': (n,3) 몸 비율 위치에서 목표까지 이동(초기값)}"""
    asw = float(np.linalg.norm(rest['leftUpperArm'] - rest['rightUpperArm']))
    av_origin = (rest['leftUpperArm'] + rest['rightUpperArm']) / 2
    n = len(frames_kp)
    out = {}
    for si, side in enumerate(('left', 'right')):
        w, t, j = np.zeros(n), np.zeros(n), np.zeros(n, int)
        tgt, move = np.zeros((n, 3)), np.zeros((n, 3))
        for k, f in enumerate(frames_kp):
            a = (f.get('anchor') or {}).get(side)
            if not a or a[0] not in face_lm:
                continue
            name, jj, dx, dy, ww, tt = a
            A = face_lm[name]
            q = hands[side][k][int(jj)]
            z_body = face_lm['nose'][2] + (q[2] - body[k][B_NOSE][2]) * scale
            T = np.array([A[0] + dx * asw, A[1] - dy * asw, tt * (A[2] + HEAD_CLEARANCE) + (1 - tt) * z_body])
            w[k] = ww * (1.0 - (float(rest_w[k, si]) if rest_w is not None else 0.0))
            t[k] = tt * w[k]
            j[k], tgt[k] = int(jj), T
            move[k] = T - (av_origin + (q - signer_origin) * scale)
        out[side] = {'w': w, 't': t, 'j': j, 'target': tgt, 'move': move}
    return out


CONTACT_PIVOT_MAX_DEG = 75.0  # 접촉점 둘레로 손을 세우는 최대 각(넘는 몫은 예전처럼 손 전체를 앞으로 옮김)
CONTACT_PIVOT_STEP_DEG = 2.5


def contact_pivot(rt: 'Retargeter', anchor: dict, hands: dict, a: int, b: int, body_front: 'BodyFront',
                  clearance: float, sigma: float) -> dict:
    """얼굴 접촉 동작에서 손목이 몸 안에 들어가는 프레임은 접촉점(손 점 j)을 축으로 손을 뒤로 젖혀 손목을 몸 앞으로 뺀다.
    아바타 턱(z≈0.055m)이 가슴 앞면(z≈0.10~0.13m)보다 뒤에 있어, 수어자 손 방향 그대로 접촉점을 턱에 두면 손목이 가슴 속에
    들어간다(실측 '괜찮다' C: 손목 목표 z 0.01~0.05m). 예전에는 escape()가 손 전체를 앞으로 약 14.5cm 옮겨 손가락 끝이 턱 앞
    16~21cm에 떠 있었고, 두드림마다 앞뒤·옆 이동량이 달라 빗겨 치는 것처럼 보였다.
    접촉 위치(수위)는 엄격히 지키고 손 기울기(수향의 사선 각도)는 덜 엄격하다는 판단(「한국수어 문법」(2021) p.44, p.59)에 따라,
    위치를 지키고 기울기를 바꾼다. 수어자 손 21점을 손목 기준으로 돌린다(손가락 모양은 그대로, 손 방향만 바뀜).
    - 축: 손목→접촉점 벡터 v와 뒤쪽(-Z)이 이루는 면의 법선 → v가 뒤로 젖혀져 손목 W = T - Rv가 앞으로 나온다
    - 각: 손목과 손 점이 몸 앞면 + clearance + 아래팔 반지름 앞에 오는 가장 작은 각(최대 CONTACT_PIVOT_MAX_DEG)
    - 시간: 회전 벡터를 smooth_keep으로 평활(필요량보다 작아지지 않게) → 두드림마다 손 기울기가 바뀌지 않음
    hands(촬영자 몸통 좌표, (전체 프레임,21,3))를 제자리에서 고친다. 반환: 손별 최대 각(도)과 젖힌 프레임 수"""
    margin = clearance + AS.R_FORE  # 손목 둘레(아래팔 반지름)까지 escape() 간격 밖에 두어야 escape가 손을 다시 밀지 않음
    n = b - a + 1
    out = {}
    for s in ('left', 'right'):
        need = np.zeros((n, 3))
        an = anchor[s]
        for k in range(n):
            w = float(an['w'][k])
            if w <= 1e-3:
                continue
            h = hands[s][a + k]
            rh = align(rt.rest_dir(f'{s}Hand', f'{s}MiddleProximal'), rt.thumb_side_rest(s), h[9] - h[0], h[5] - h[17])
            if rh is None:
                continue
            off = rt.avatar_hand_offsets(s, h, rh)
            j = int(an['j'][k])
            T = an['target'][k]
            v = off[j]
            # 축은 손목 굽힘·폄 축(손의 엄지 쪽 가로축). 뒤쪽(-Z)으로 젖히는 축을 쓰면 손 방향에 따라 손목 옆 치우침(노뼈 쪽 20°)이
            # 되어 limit_arm이 잘라 버렸다(실측 '괜찮다' C: 계획한 기울기가 잘려 손끝이 턱 앞 11~15cm에 남음)
            hd = unit(h[9] - h[0])
            ts = h[5] - h[17]
            axis = unit(ts - np.dot(ts, hd) * hd)
            if np.linalg.norm(axis) < 0.5:
                continue
            # 손목이 앞(+Z)으로 나오는 쪽으로 돈다
            if (T - AS.axis_angle(axis, 0.1) @ v)[2] < (T - AS.axis_angle(axis, -0.1) @ v)[2]:
                axis = -axis

            def deficit(th):
                R = AS.axis_angle(axis, th)
                W = T - R @ v
                # 손목과 손바닥 가운데(손목→중지 뿌리 절반)만 본다. 손가락은 얼굴에 닿아야 하므로 검사하지 않는다
                pts = (W, W + 0.5 * R @ off[9])
                return max(body_front.front(p[0], p[1]) + margin - p[2] for p in pts)
            if deficit(0.0) <= 0:
                continue
            th = 0.0
            lim = np.radians(CONTACT_PIVOT_MAX_DEG)
            while th < lim and deficit(th) > 0:
                th = min(lim, th + np.radians(CONTACT_PIVOT_STEP_DEG))
            need[k] = axis * th * w
        sm = smooth_keep(need, sigma) if need.any() else need
        for k in range(n):
            if np.linalg.norm(sm[k]) < 1e-4:
                continue
            h = hands[s][a + k]
            hands[s][a + k] = h[0] + (h - h[0]) @ matrix_from_rotvec(sm[k]).T
        out[s] = {'max_deg': round(float(np.degrees(np.linalg.norm(sm, axis=1).max())), 1),
                  'frames': int((np.linalg.norm(sm, axis=1) > np.radians(1)).sum())}
    return out


def morpheme_range(kp: dict, morpheme: dict | None, fps: float, pad_sec=0.2, max_len_diff=0.1):
    """같은 촬영본(단어ID+촬영자+카메라) 형태소의 수어 구간으로 자를 프레임 범위.
    키포인트 길이와 형태소 영상 길이 차이가 max_len_diff초를 넘으면 시간축이 어긋났다고 보고 None.
    실측: 촬영본 3000개 중 751개가 0.1초 넘게 달라 그대로 쓰면 안 됨."""
    if not morpheme or not morpheme.get('data'):
        return None
    n = len(kp['frames'])
    dur = morpheme.get('metaData', {}).get('duration')
    if not dur or abs(n / fps - dur) > max_len_diff:
        return None
    seg = morpheme['data']
    start, end = min(x['start'] for x in seg), max(x['end'] for x in seg)
    idx = [f['i'] for f in kp['frames']]
    a = max(0, int(np.searchsorted(idx, round((start - pad_sec) * fps))))
    b = min(n - 1, int(np.searchsorted(idx, round((end + pad_sec) * fps), side='right')) - 1)
    return (a, b) if b > a else None


def retarget(kp: dict, rest: dict, sigma=1.0, trim=True, chest_weight=0.6, ik=True,
             forward=0.05, clearance=0.025, body_front: BodyFront | None = None, morpheme: dict | None = None,
             pad_sec: float = 0.2, head: bool = True, safety: bool = True,
             torso: 'AS.Torso | None' = None, rest_pose: dict | None = None):
    """forward: 손 목표를 항상 앞(+Z)으로 미는 기본량(m). clearance: 몸 앞면과 최소 간격(m).
    촬영자 손 깊이를 어깨폭 비율로 줄이면 셔츠를 포함해 두꺼운 아바타 몸통(앞면 z≈0.13) 안에 손이 들어가므로
    손 목표를 카메라 쪽으로 옮겨 아래팔·손가락이 몸 앞면 + clearance 앞에 오도록 한다.
    safety(기본 켬, IK일 때): 관절 범위·팔꿈치 돌림각·쉼 자세 섞기, 팔 길이 비율로 어깨→손목 거리 축척,
    몸통 단면(옆·뒤 포함)·두 팔 사이 관통을 손목 목표 이동으로 해소. torso·rest_pose는 없으면 아바타에서 읽는다."""
    body, left, right, stats = prepare(kp, sigma)
    rest_w_all = stats.pop('_rest_w')
    safety = bool(safety and ik)
    if safety:
        torso = torso or AS.Torso.from_vrm()
        rest_pose = rest_pose if rest_pose is not None else AS.load_rest_pose()
    fps = float(kp.get('fps', 30))
    mr = morpheme_range(kp, morpheme, fps, pad_sec=pad_sec) if trim else None
    if mr:  # 같은 촬영본의 형태소 구간(앞뒤 0.2초 여유)
        a, b = mr
        stats['trim'] = f"morpheme {kp['take']} (앞뒤 {pad_sec:g}초 여유)"
        stats['gloss'] = [x.get('name') for seg in morpheme['data'] for x in seg.get('attributes', [])]
        # 문장(SEN)용: 클립 시작 기준 gloss별 구간(초). 연속 재생 중 현재 수어 단어 표시·분할에 사용
        t0 = kp['frames'][a]['i'] / fps
        stats['gloss_segments'] = [[x.get('name'), round(seg['start'] - t0, 3), round(seg['end'] - t0, 3)]
                                   for seg in sorted(morpheme['data'], key=lambda s: s['start']) for x in seg.get('attributes', [])]
    else:  # 형태소가 없거나 시간축이 어긋나면 손 움직임 기반 추정
        a, b = active_range(body, left, right, fps) if trim else (0, len(body) - 1)
        stats['trim'] = 'auto-motion-energy (형태소 구간 아님)' if trim else 'none'
    base_shoulder = np.median(body[:, B_LSHO] - body[:, B_RSHO], axis=0)
    origin = np.median((body[:, B_LSHO] + body[:, B_RSHO]) / 2, axis=0)
    scale = float(np.linalg.norm(rest['leftUpperArm'] - rest['rightUpperArm'])) / stats['shoulder_width_m']
    rest_w = rest_w_all[a:b + 1]
    reach_scale = {}
    if safety:
        # 팔별 거리 축척(아바타 팔 길이 / 수어자 팔 길이): Retargeter.solve_arm이 어깨→손목 '거리'에만 쓴다.
        # 팔이 짧은 수어자를 어깨폭으로만 줄이면 팔이 긴 아바타는 손목이 어깨에 너무 가까워 팔꿈치를 과하게 접는다
        # (팔꿈치가 들리고 위팔이 소매 밖으로 나오는 원인). 방향·두 손 위치 관계는 어깨폭 축척 그대로 둔다.
        av_arm = float(np.linalg.norm(rest['leftLowerArm'] - rest['leftUpperArm'])
                       + np.linalg.norm(rest['leftHand'] - rest['leftLowerArm']))
        # 두 손 깊이 맞춤(nikl_to_lift.join_hand_depth)은 손목의 깊이만 옮기므로 그 프레임에서는 팔꿈치→손목 길이가
        # 실제와 달라진다(한쪽은 짧게, 다른 쪽은 길게). 팔 길이는 두 손목이 화면에서 어깨폭(ARM_LEN_HANDS_FAR배) 넘게
        # 떨어져 그 맞춤이 걸리지 않은 프레임에서만 잰다. 그런 프레임이 10개가 안 되면 예전처럼 잰다.
        raw = [(np.asarray(f['body'], float), np.asarray(f['left'], float), np.asarray(f['right'], float)) for f in kp['frames']]
        far = np.array([np.linalg.norm((r[0] - l[0])[:2]) >= ARM_LEN_HANDS_FAR * np.linalg.norm(bb[B_RSHO] - bb[B_LSHO])
                        for bb, l, r in raw], dtype=bool)
        lens = []
        for k_s, (sho, elb), h in ((0, (B_LSHO, B_LELB), left), (1, (B_RSHO, B_RELB), right)):
            act = (rest_w_all[:, k_s] < 0.5) & far
            if act.sum() < 10:
                act = far if far.sum() >= 10 else rest_w_all[:, k_s] < 0.5
            if act.sum() < 10:
                act = np.ones(len(body), bool)
            L = np.linalg.norm(body[act, elb] - body[act, sho], axis=1) + np.linalg.norm(h[act, 0] - body[act, elb], axis=1)
            lens.append(float(np.median(L)))
        reach_scale = {s: float(av_arm / L) for s, L in zip(('left', 'right'), lens)}
        stats.update({'shoulder_scale': round(scale, 4), 'signer_arm_m': [round(x, 3) for x in lens],
                      'reach_scale': {s: round(v, 4) for s, v in reach_scale.items()}})
    stats.update({'ik': ik, 'avatar_scale': round(scale, 4), 'signer_origin': origin, 'safety': safety})
    n = b - a + 1
    offsets = {s: np.zeros((n, 3)) for s in ('left', 'right')}
    head_off = {s: np.zeros((n, 3)) for s in ('left', 'right')}
    head_w = {s: np.zeros(n) for s in ('left', 'right')}
    # 얼굴 근처 손: 머리 비율 보정(IK와 머리 기준점이 있을 때만)
    if ik and head and body_front is not None and body_front.head:
        sl = slice(a, b + 1)
        head_off, head_w, hk = head_offsets(body[sl], {'left': left[sl], 'right': right[sl]}, rest, body_front.head,
                                        origin, scale)
        stats['head_scale'] = [round(float(v), 3) for v in hk]
        stats['head_offset_cm'] = {s: round(float(np.linalg.norm(v, axis=1).max()) * 100, 1) for s, v in head_off.items()}
        stats['head_frames'] = {s: int((v > 0.5).sum()) for s, v in head_w.items()}
    # 몸 부위 기준 손 위치(얼굴 접촉): safety일 때만. Retargeter.contact_override가 프레임마다 손목 목표를 정한다.
    # 얼굴 기준 가중치만큼 기본 앞 이동을 빼고 얼굴 근처 간격(HEAD_CLEARANCE)을 쓴다(head_w와 같은 취급)
    sl = slice(a, b + 1)
    anchor = None
    if safety:
        face_lm = AS.avatar_face_landmarks()
        anchor = face_anchor_targets(kp['frames'][a:b + 1], body[sl], {'left': left[sl], 'right': right[sl]}, rest,
                                     face_lm, origin, scale, rest_w)
        for s in ('left', 'right'):
            head_w[s] = np.maximum(head_w[s], anchor[s]['w'])
        stats['anchor_frames'] = {s: int((anchor[s]['w'] > 0.5).sum()) for s in ('left', 'right')}
        # 얼굴 기준 손목 목표를 미리 프레임마다 계산해 시간 평활한다. 접촉 손 점(j)·기준점이 프레임마다 바뀌면
        # 아바타 손 크기 차이 때문에 손목 목표가 튀어 아래팔 각가속도가 커졌다('괜찮다' C 895→1353°/s²)
        rt0 = Retargeter(rest, chest_weight, origin, scale, safety=True)
        ov_sig = max(1.0, SWIVEL_SMOOTH_SEC * fps)
        if body_front is not None:
            left, right = left.copy(), right.copy()
            pivot = contact_pivot(rt0, anchor, {'left': left, 'right': right}, a, b, body_front, clearance, ov_sig)
            stats['contact_pivot_deg'] = pivot
        for s in ('left', 'right'):
            Wk, wk = np.zeros((n, 3)), np.zeros(n)
            hs = left if s == 'left' else right
            for k, i in enumerate(range(a, b + 1)):
                rt0.aim = {s: (int(anchor[s]['j'][k]), anchor[s]['target'][k], float(anchor[s]['w'][k]), 0.0)}
                r = rt0.contact_override(s, hs[i], {}, {})
                if r is not None:
                    Wk[k], wk[k] = r
            if (wk > 1e-3).any():
                ok = np.where(wk > 1e-3)[0]
                for k in range(n):  # 가중치 0인 프레임은 가장 가까운 유효 목표로 채워 평활이 끌려가지 않게
                    if wk[k] <= 1e-3:
                        Wk[k] = Wk[ok[np.abs(ok - k).argmin()]]
                Wk = smooth(Wk, ov_sig)
            anchor[s]['W'], anchor[s]['w_ov'] = Wk, wk
    outward ={'left': 1.0, 'right': -1.0}  # 아바타 왼손은 +X, 오른손은 -X가 몸 바깥쪽

    fps_sig = max(1.0, SWIVEL_SMOOTH_SEC * fps)  # 돌림각·보정량 시간 평활 sigma(프레임)
    base_fwd = {s: np.zeros((n, 3)) for s in ('left', 'right')}  # 기본 앞 이동(아래 몸 앞면 보정 때 채움)
    clamp_stats = {}

    def run():
        rt = Retargeter(rest, chest_weight, origin if ik else None, scale, safety=safety, torso=torso,
                        rest_pose=rest_pose)
        rt.reach_scale = reach_scale
        out = one(rt)
        if safety:  # 첫 패스에서 고른 돌림각(이어지게 펼친 값)을 가우시안 평활 후 고정해 다시 푼다(튐 방지).
            # 평활 때문에 관통이 다시 생기는 프레임은 pick_swivel 두 번째 패스가 ±30° 안에서 다시 고른다
            fixed = {}
            for s in ('left', 'right'):
                ph = np.array(rt.swivel_log[s] or [0.0] * n)
                fixed[s] = smooth(ph[:, None], fps_sig)[:, 0]
            rt2 = Retargeter(rest, chest_weight, origin, scale, safety=True, torso=torso, rest_pose=rest_pose)
            rt2.swivel_fixed = fixed
            rt2.reach_scale = reach_scale
            out = one(rt2)
            # 세 번째 패스: 두 번째 패스에서 프레임마다 켜졌다 꺼진 보정(돌림각 재선택, 위팔 밀어내기, 손 방향 우선)을
            # smooth_keep으로 시간 평활해 고정하고 다시 푼다(아래팔 각가속도 튐 방지). 남은 위팔 관통만 프레임별로 더 민다
            nb = len(fixed['left'])
            sw3, pr3, hp3 = {}, {}, {}
            for s in ('left', 'right'):
                used = np.array([rt2.swivel_used[s].get(k, fixed[s][k]) for k in range(nb)])
                sw3[s] = fixed[s] + smooth_keep(used - fixed[s], fps_sig)
                pr3[s] = smooth_keep(np.array([rt2.push_log[s].get(k, np.zeros(3)) for k in range(nb)]), fps_sig)
                hp3[s] = smooth_keep(np.array([rt2.hp_log[s].get(k, np.zeros(3)) for k in range(nb)]), fps_sig)
            rt3 = Retargeter(rest, chest_weight, origin, scale, safety=True, torso=torso, rest_pose=rest_pose)
            rt3.swivel_fixed, rt3.swivel_strict, rt3.push_fixed, rt3.hp_fixed = sw3, True, pr3, hp3
            rt3.reach_scale = reach_scale
            out = one(rt3)
            clamp_stats.clear()
            clamp_stats.update(rt3.clamped)
            clamp_stats['override_frames'] = int(rt3.override_log['frames'])
            # 돌림각 범위(원본 3D 굽힘면 기준, 도). 0에서 멀수록 원본 3D 팔꿈치와 다르게(정면 2D·관통 회피 쪽으로) 놓음
            clamp_stats['swivel_range_deg'] = {s: [round(float(np.degrees(v.min())), 1), round(float(np.degrees(v.max())), 1)]
                                               for s, v in sw3.items()}
            clamp_stats['hand_priority_max_deg'] = {s: round(float(np.degrees(np.linalg.norm(v, axis=1).max())), 1)
                                                    for s, v in hp3.items()}
        return out

    # 두 손목 사이 거리(수어자 어깨폭 단위)로 정하는 손 방향 우선 정도: HP_NEAR 이하 0, HP_FAR 이상 1, 사이는 부드럽게.
    # 기준값은 손 길이(어깨폭의 절반쯤)를 보고 정한 값이다(nikl_to_lift의 HANDS_NEAR·HANDS_FAR와 같은 값)
    HP_NEAR, HP_FAR = 0.6, 1.0
    wd = np.linalg.norm(left[a:b + 1, 0] - right[a:b + 1, 0], axis=1) / stats['shoulder_width_m']
    hp_x = np.clip((wd - HP_NEAR) / (HP_FAR - HP_NEAR), 0.0, 1.0)
    hp_gate = hp_x * hp_x * (3 - 2 * hp_x)

    def one(rt):
        out, prev_q = [], {}
        for k, i in enumerate(range(a, b + 1)):
            rt.k = k
            rt.hp_gate = {'left': float(hp_gate[k]), 'right': float(hp_gate[k])}
            rt.rest_w = {'left': float(rest_w[k, 0]), 'right': float(rest_w[k, 1])}
            rt.forward = {s: offsets[s][k].copy() for s in offsets}
            rt.head = {s: head_off[s][k] for s in head_off}
            if anchor is not None:
                rt.aim = {s: (int(anchor[s]['j'][k]), anchor[s]['target'][k], float(anchor[s]['w'][k]), float(anchor[s]['t'][k]))
                          for s in ('left', 'right')}
                rt.ov_fixed = {s: (anchor[s]['W'][k], float(anchor[s]['w_ov'][k])) for s in ('left', 'right')}
            rt.head_w = {s: float(head_w[s][k]) for s in head_w}
            rt.base_forward = {s: base_fwd[s][k] for s in base_fwd}
            local, world = rt.frame(body[i], {'left': left[i], 'right': right[i]}, base_shoulder)
            bones = {}
            for name, m in local.items():
                q = quat_from_matrix(m)
                if name in prev_q and np.dot(prev_q[name], q) < 0:
                    q = -q  # 쿼터니언 부호 연속성
                prev_q[name] = q
                bones[name] = q
            out.append({'i': kp['frames'][i]['i'], 'local': local, 'world': world, 'bones': bones,
                        'targets': dict(rt.targets), 'forward': {s: rt.forward[s].tolist() for s in rt.forward},
                        'head_weight': {s: float(head_w[s][k]) for s in head_w}})
        return out

    def points(frames, s):
        return [arm_points(f['local'], f['world'], rest, s) for f in frames]

    def escape(pts, s, k):
        """현재 점들을 몸 앞면 + clearance 밖으로 빼는 추가 이동 벡터. 앞(+Z)과 바깥(±X) 중 작은 쪽 선택.
        팔을 몸 옆에 늘어뜨린 손(어깨폭 축척으로 엉덩이 앞에 들어감)은 옆으로 빼는 편이 자연스럽다."""
        pen = penetration(pts, body_front)
        if pen <= 0:
            return np.zeros(3)
        c = clearance + (HEAD_CLEARANCE - clearance) * head_w[s][k]  # 얼굴 근처일수록 표면에 가깝게
        dz = pen + c
        # 옆으로 빼기는 손목이 배꼽(약 y=0.98m) 아래인 '늘어뜨린 손'과 얼굴·머리 옆 손에만 허용, 가슴 높이는 항상 앞으로
        lateral_ok = pts[2][1] < LATERAL_MAX_Y or pts[2][1] > HEAD_LATERAL_MIN_Y  # pts[2] = 손목
        for dx in (np.arange(0.01, dz, 0.01) if lateral_ok else []):
            moved = pts + np.array([outward[s] * dx, 0, 0])
            if max(body_front.front(p[0], p[1]) - p[2] for p in moved) <= -c:
                return np.array([outward[s] * dx, 0, 0])
        return np.array([0, 0, dz])

    # arm_points() 결과에서 손 점 번호(hand21) → 표본 번호
    hand_pt = {ids[0]: 3 + 4 * fi for fi, ids in enumerate(FINGERS.values())}
    hand_pt.update({ids[k + 1]: 3 + 4 * fi + k + 1 for fi, ids in enumerate(FINGERS.values()) for k in range(3)})
    # 접촉점이 손목(hand21의 0번)인 프레임: arm_points의 2번(아래팔 100% = 손목). 없으면 찾다(8119)처럼
    # 손목이 얼굴에 가장 가까운 동작에서 KeyError로 멈췄다
    hand_pt[0] = 2
    CONTACT_ITERS = 3

    # 되먹임으로 W를 처음 값에서 옮길 수 있는 최대량(m, x·y·z). 관통 해소(escape)와 맞서 둘 다 커지는 것을 막는다
    # (제한 없이 번갈아 맞추면 '괜찮다' C에서 W가 뒤로 43cm, 앞 이동이 55cm까지 커지며 발산함을 확인)
    CONTACT_SHIFT_MAX = np.array([0.06, 0.06, 0.12])

    def contact_step(frames, mask=(1.0, 1.0, 1.0)) -> bool:
        """close_contact의 한 걸음: 접촉점 오차(mask 성분만)만큼 W를 옮긴다(다시 풀지는 않음). 옮겼으면 True"""
        moved = False
        for s in ('left', 'right'):
            an = anchor[s]
            tt = an['t']
            if not (tt > 0.05).any():
                continue
            an.setdefault('W0', an['W'].copy())
            err = np.zeros((n, 3))
            for k, fr in enumerate(frames):
                if tt[k] <= 0.05:
                    continue
                p = arm_points(fr['local'], fr['world'], rest, s)[hand_pt[int(an['j'][k])]]
                err[k] = (an['target'][k] - p) * tt[k] * np.asarray(mask)
            W = an['W'] + smooth(err, ov_sig)
            an['W'] = an['W0'] + np.clip(W - an['W0'], -CONTACT_SHIFT_MAX, CONTACT_SHIFT_MAX)
            moved = True
        return moved

    def close_contact(frames):
        """얼굴 접촉 되먹임: 손목 범위 제한·손가락 범위 제한 뒤 실제 접촉점(손 점 j)이 목표 T에서 벗어난 만큼 손목 목표(W)를
        닿음 가중치(t)만큼 옮겨 다시 푼다(CONTACT_ITERS번). 미리 계산한 W는 수어자 손 방향 그대로를 가정해, 손목 범위가 손 방향을
        자르면 접촉점이 턱 앞에 떠 있었다. 오차는 시간 평활해 두드림마다 같은 양으로 옮긴다. 남는 관통은 뒤의 escape()가 맡는다"""
        for _ in range(CONTACT_ITERS):
            if not contact_step(frames):
                return frames
            frames = run()
        return frames

    def contact_xy_error(frames) -> float:
        """닿음 가중치 0.5 넘는 프레임에서 접촉점(손 점 j)의 옆·위아래 오차 최댓값(m)"""
        worst = 0.0
        for s in ('left', 'right'):
            an = anchor[s]
            for k, fr in enumerate(frames):
                if an['t'][k] > 0.5:
                    p = arm_points(fr['local'], fr['world'], rest, s)[hand_pt[int(an['j'][k])]]
                    worst = max(worst, float(np.abs((an['target'][k] - p)[:2]).max()))
        return worst

    def push_needed(frames) -> float:
        """이 결과에 관통 해소 이동이 더 필요한 양(m, 0이면 관통 없음). 관통 반복의 resid와 같은 식"""
        extra = extra_push(frames, commit=False) if safety else {s: np.zeros((n, 3)) for s in offsets}
        return max(float(np.abs(np.array([escape(p, s, k) for k, p in enumerate(points(frames, s))]) + extra[s]).max())
                   for s in offsets)

    CONTACT_POLISH_ITERS = 4
    CONTACT_POLISH_PUSH_ITERS = 3
    CONTACT_XY_OK = 0.005

    def push_step(frames) -> float:
        """관통 반복의 한 걸음: 이 결과에 필요한 손목 이동(offsets)을 구해 시간 평활해 넣는다(다시 풀지는 않음).
        반환: 더 필요한 이동량 최댓값(m). 1e-6 이하면 offsets를 바꾸지 않는다"""
        extra = extra_push(frames) if safety else {s: np.zeros((n, 3)) for s in offsets}
        need = {s: offsets[s] + np.array([escape(p, s, k) for k, p in enumerate(points(frames, s))]) + extra[s]
                for s in offsets}
        resid = max(float(np.abs(need[s] - offsets[s]).max()) for s in offsets)
        if resid <= 1e-6:
            return resid
        for s in offsets:
            # 급격한 튐 방지: 성분별 최대 크기 필터(±3프레임) 후 가우시안 평활(필요량보다 작아지지 않게)
            m = np.array([need[s][max(0, k - 3):k + 4][np.abs(need[s][max(0, k - 3):k + 4]).argmax(axis=0), [0, 1, 2]]
                          for k in range(n)])
            sm = smooth(m, 2.0)
            offsets[s] = np.where(np.abs(sm) >= np.abs(need[s]), sm, need[s])
        return resid

    def polish_contact(frames):
        """관통 반복이 끝난 결과는 마지막 관통 해소 이동만큼 접촉점이 옆·위아래로 밀린 채일 수 있다(되먹임이 한 걸음 늦음).
        접촉점 옆·위아래 오차가 CONTACT_XY_OK보다 크면 그 오차만큼 손목 목표를 더 옮겨 다시 푼다. 옮긴 탓에 관통이 새로 생기면
        관통 해소 이동을 CONTACT_POLISH_PUSH_ITERS번까지 더 구해 푼 뒤(예전에는 관통이 조금이라도 생기면 바로 버려, 입력이 조금만
        달라져도 마무리가 되다 말다 했다: '괜찮다' C 접촉점 옆 오차 0.6cm ↔ 1.4cm), 관통이 없고 오차가 줄어든 결과만 받아들인다
        (앞뒤 거리는 관통 해소가 정한 그대로)."""
        for _ in range(CONTACT_POLISH_ITERS):
            e0 = contact_xy_error(frames)
            if e0 <= CONTACT_XY_OK:
                break
            keep_W = {s: anchor[s]['W'].copy() for s in offsets}
            keep_off = {s: offsets[s].copy() for s in offsets}
            keep_clamp = dict(clamp_stats)
            keep_arm = ({s: v.copy() for s, v in arm_acc.items()}, {s: v.copy() for s, v in arm_cap.items()})
            contact_step(frames, (1.0, 1.0, 0.0))
            cand = run()
            for _ in range(CONTACT_POLISH_PUSH_ITERS):
                if push_step(cand) <= 1e-6:
                    break
                cand = run()
            if push_needed(cand) > 1e-6 or contact_xy_error(cand) >= e0:
                for s in offsets:
                    anchor[s]['W'] = keep_W[s]
                    offsets[s] = keep_off[s]
                    arm_acc[s], arm_cap[s] = keep_arm[0][s], keep_arm[1][s]
                clamp_stats.clear()
                clamp_stats.update(keep_clamp)
                break
            frames = cand
        return frames

    mover_memo: dict[int, str] = {}
    # 두 팔 겹침 해소로 지금까지 더한 손목 이동(m)과 그 한도(프레임별). 한도 = 그 프레임에서 한 번에 필요했던 이동량의 최댓값.
    # 한도가 없으면 두 팔이 맞닿는 동작에서 반복마다 이동이 쌓여 손이 엉뚱한 높이로 갔다
    # (실측 '건너다': 겹침 최대 4.4cm인데 손목 이동이 위로 32cm·15cm까지 커짐)
    arm_acc = {s: np.zeros((n, 3)) for s in ('left', 'right')}
    arm_cap = {s: np.zeros(n) for s in ('left', 'right')}

    def extra_push(frames, commit=True):
        """safety 전용 추가 손목 이동(m): (1) 몸 앞면 격자가 못 보는 옆·뒤 몸통 관통(아래팔·손),
        (2) 두 팔 캡슐 겹침(앞쪽에 있는 팔을 겹친 방향으로 밀어냄). 쉼 가중치만큼 줄인다.
        commit=False면 필요한 양만 재고 두 팔 겹침 누적 기록(arm_acc)은 바꾸지 않는다."""
        out = {s: np.zeros((n, 3)) for s in ('left', 'right')}
        acc = arm_acc if commit else {s: v.copy() for s, v in arm_acc.items()}
        cap = arm_cap if commit else {s: v.copy() for s, v in arm_cap.items()}
        for k, fr in enumerate(frames):
            ch = {s: AS.chain(fr['local'], rest, s) for s in ('left', 'right')}
            for s in ('left', 'right'):
                if rest_w[k, 0 if s == 'left' else 1] > 0.95:
                    continue
                pts, rad, part = AS.arm_samples(ch[s])
                sel = [j for j, p_ in enumerate(part) if p_ != 'upper']
                fp = [pts[j] for j in sel]
                if body_front is not None and penetration(np.array(fp), body_front) > 0:
                    continue  # 앞면 관통은 escape()가 처리
                d, o = torso.max_depth(fp, [rad[j] for j in sel])
                if d > AS.CONTACT_TOL * 0.5 and o is not None:
                    push = o * (d - AS.CONTACT_TOL * 0.5 + 0.005)
                    # 얼굴 접촉 프레임(닿음 tc)은 접촉점의 옆·위아래를 되먹임(contact_step)이 지키므로 옆으로 민 몫은 되먹임이
                    # 되돌리고, 둘이 맞서다 되먹임 한도(CONTACT_SHIFT_MAX)에서 멈춰 접촉점이 옆으로 벗어난 채 남았다
                    # (실측 '괜찮다' C: 옆 밀기 11~13cm ↔ 되먹임 6cm 한도, 새끼손가락 끝이 턱 옆 5~6cm). 몸 앞쪽 절반에서 난
                    # 관통이면 닿음 가중치만큼 같은 양을 앞(+Z)으로 민다(앞뒤는 관통 해소가 정하고 옆·위아래는 접촉이 정함)
                    tc = float(anchor[s]['t'][k]) if anchor is not None else 0.0
                    if tc > 0.05 and o[2] > 0.2:
                        push = (1 - tc) * push + tc * np.array([0.0, 0.0, float(np.linalg.norm(push))])
                    out[s][k] += push
            pen, info = AS.arm_arm(ch['left'], ch['right'])
            if pen > AS.CONTACT_TOL * 0.5 and info:
                # 앞(+Z)에 있는 쪽 팔을 상대 팔에서 멀어지는 방향으로. 그 쪽 겹친 부위가 위팔이면 반대 팔을 민다
                # 반복 보정 중 미는 팔이 번갈아 바뀌면 수렴하지 않으므로 프레임별로 처음 고른 팔을 기억한다
                mover = mover_memo.setdefault(k, 'left' if info['cl'][2] >= info['cr'][2] else 'right')
                if info[mover] == 'upper':
                    mover = 'right' if mover == 'left' else 'left'
                if info[mover] == 'upper':
                    continue
                nrm = unit(info['cl' if mover == 'left' else 'cr'] - info['cr' if mover == 'left' else 'cl'])
                if np.linalg.norm(nrm) < 0.5:
                    nrm = np.array([0, 0, 1.0])
                par = info['s'] if mover == 'left' else info['t']  # 겹친 점의 선분 위치(0=시작)
                lever = 1.0 if info[mover] == 'hand' else max(par, 0.4)
                w_m = 1 - rest_w[k, 0 if mover == 'left' else 1]
                step = nrm * (pen - AS.CONTACT_TOL * 0.5 + 0.006) / lever * w_m
                cap[mover][k] = max(cap[mover][k], float(np.linalg.norm(step)))
                tot = acc[mover][k] + step
                size = float(np.linalg.norm(tot))
                lim = cap[mover][k] * ARM_PUSH_CAP_GAIN
                if size > lim > 0:
                    tot = tot * (lim / size)
                out[mover][k] += tot - acc[mover][k]
                acc[mover][k] = tot
        return out

    frames = run()
    if ik and body_front is not None:
        before = {s: np.array([penetration(p, body_front) for p in points(frames, s)]) for s in offsets}
        stats['penetration_before_cm'] = {s: round(float(v.max()) * 100, 2) for s, v in before.items()}
        for s in offsets:
            # 손·팔을 기본적으로 조금 더 앞으로. 얼굴 근처 손은 얼굴에 닿아야 하므로 빼지 않음(관통은 아래에서 별도 방지)
            offsets[s][:, 2] = forward * (1 - head_w[s])
            base_fwd[s][:, 2] = offsets[s][:, 2]
        frames = run()
        if anchor is not None:
            frames = close_contact(frames)
        # 손을 옮기면 아래팔 각도·돌림각 선택도 바뀌므로 남은 관통을 반복 보정.
        # 돌림각 선택이 바뀌며 두 팔 겹침 보정이 진동할 수 있어(합성 X자 교차에서 확인), 남은 보정량이 가장 작았던 결과를 쓴다
        best = None
        n_iter = 12 if safety else 4
        for it in range(n_iter + 1):
            # 이 결과(frames)를 만든 시점의 두 팔 겹침 누적 기록(아래 extra_push가 바꾸기 전 값)
            pre_arm = ({s: v.copy() for s, v in arm_acc.items()}, {s: v.copy() for s, v in arm_cap.items()})
            extra = extra_push(frames) if safety else {s: np.zeros((n, 3)) for s in offsets}
            need = {s: offsets[s] + np.array([escape(p, s, k) for k, p in enumerate(points(frames, s))]) + extra[s]
                    for s in offsets}
            resid = max(float(np.abs(need[s] - offsets[s]).max()) for s in offsets)
            if best is None or resid < best[0]:
                best = (resid, frames, {s: v.copy() for s, v in offsets.items()}, dict(clamp_stats),
                        {s: anchor[s]['W'].copy() for s in offsets} if anchor is not None else None,
                        pre_arm[0], pre_arm[1])
            if resid <= 1e-6 or it == n_iter:
                break
            for s in offsets:
                # 급격한 튐 방지: 성분별 최대 크기 필터(±3프레임) 후 가우시안 평활(필요량보다 작아지지 않게)
                m = np.array([need[s][max(0, k - 3):k + 4][np.abs(need[s][max(0, k - 3):k + 4]).argmax(axis=0), [0, 1, 2]]
                              for k in range(n)])
                sm = smooth(m, 2.0)
                offsets[s] = np.where(np.abs(sm) >= np.abs(need[s]), sm, need[s])
            if anchor is not None:  # 관통 해소 이동이 접촉점을 옆·위아래로 옮긴 만큼 다시 되먹임(앞뒤는 escape가 정함)
                contact_step(frames, (1.0, 1.0, 0.0))
            frames = run()
        _, frames, best_off, best_clamp, best_W, best_acc, best_cap = best
        offsets.update(best_off)
        arm_acc.update(best_acc)
        arm_cap.update(best_cap)
        clamp_stats.clear()
        clamp_stats.update(best_clamp)
        if best_W is not None:
            for s in offsets:
                anchor[s]['W'] = best_W[s]
            frames = polish_contact(frames)
        after = {s: np.array([penetration(p, body_front) for p in points(frames, s)]) for s in offsets}
        stats['penetration_after_cm'] = {s: round(float(v.max()) * 100, 2) for s, v in after.items()}
        stats['forward_offset_cm'] = {s: [round(float(v[:, 2].min()) * 100, 1), round(float(v[:, 2].max()) * 100, 1)]
                                      for s, v in offsets.items()}
        stats['outward_offset_cm'] = {s: round(float(np.abs(v[:, 0]).max()) * 100, 1) for s, v in offsets.items()}
    if safety:
        stats['safety_clamped'] = dict(clamp_stats)
        stats['rest_frames'] = {s: int((rest_w[:, j] > 0.5).sum()) for j, s in enumerate(('left', 'right'))}
    stats.update({'trim_frames': [kp['frames'][a]['i'], kp['frames'][b]['i']], 'total_frames': len(body), 'fps': fps})
    return frames, (body[a:b + 1], left[a:b + 1], right[a:b + 1]), stats


# ---------------------------------------------------------------- 정량 검사(순기구학)
def fk_world_dirs(local: dict[str, np.ndarray], rest: dict) -> dict[str, np.ndarray]:
    """로컬 회전으로 순기구학을 돌려 주요 뼈의 월드 방향을 계산(검증용)"""
    out = {}
    chest = local.get('upperChest', np.eye(3))
    for side in ('left', 'right'):
        wu = chest @ local.get(f'{side}UpperArm', np.eye(3))
        wl = wu @ local.get(f'{side}LowerArm', np.eye(3))
        wh = wl @ local.get(f'{side}Hand', np.eye(3))
        out[f'{side}UpperArm'] = wu @ unit(rest[f'{side}LowerArm'] - rest[f'{side}UpperArm'])
        out[f'{side}LowerArm'] = wl @ unit(rest[f'{side}Hand'] - rest[f'{side}LowerArm'])
        out[f'{side}Hand'] = wh @ unit(rest[f'{side}MiddleProximal'] - rest[f'{side}Hand'])
        # 손바닥 법선 = 손 방향 × 엄지쪽 축 (좌우 동일 규칙으로 비교)
        ts = wh @ unit(rest[f'{side}IndexProximal'] - rest[f'{side}LittleProximal'])
        out[f'{side}PalmNormal'] = unit(np.cross(out[f'{side}Hand'], ts))
        for finger in FINGERS:
            w = wh
            segs = SEGMENTS.get(finger, DEFAULT_SEGMENTS)
            for k, seg in enumerate(segs):
                bone = f'{side}{finger}{seg}'
                child = f'{side}{finger}{segs[k + 1]}' if k + 1 < len(segs) else bone + '_tip'
                w = w @ local.get(bone, np.eye(3))
                out[bone] = w @ unit(rest[child] - rest[bone])
    return out


def fk_wrist(local: dict[str, np.ndarray], rest: dict, side: str) -> np.ndarray:
    """순기구학으로 아바타 손목의 월드 위치 계산(검증용)"""
    chest_p = rest['upperChest']
    rc = local.get('upperChest', np.eye(3))
    up, low, hand = (rest[f'{side}{b}'] for b in ('UpperArm', 'LowerArm', 'Hand'))
    wu = rc @ local[f'{side}UpperArm']
    wl = wu @ local[f'{side}LowerArm']
    return chest_p + rc @ (up - chest_p) + wu @ (low - up) + wl @ (hand - low)


def rest_target(rest, stats, p):
    """촬영자 몸통 좌표 → 아바타 월드 좌표(어깨 중점 기준, 어깨폭 비율 축척)"""
    origin = (rest['leftUpperArm'] + rest['rightUpperArm']) / 2
    return origin + (p - stats['signer_origin']) * stats['avatar_scale']


def source_dirs(body, left, right) -> dict[str, np.ndarray]:
    out = {}
    for side, (sho, elb), h in (('left', (B_LSHO, B_LELB), left), ('right', (B_RSHO, B_RELB), right)):
        out[f'{side}UpperArm'] = unit(body[elb] - body[sho])
        out[f'{side}LowerArm'] = unit(h[0] - body[elb])
        out[f'{side}Hand'] = unit(h[9] - h[0])
        out[f'{side}PalmNormal'] = unit(np.cross(out[f'{side}Hand'], unit(h[5] - h[17])))
        for finger, ids in FINGERS.items():
            for k, seg in enumerate(SEGMENTS.get(finger, DEFAULT_SEGMENTS)):
                out[f'{side}{finger}{seg}'] = unit(h[ids[k + 1]] - h[ids[k]])
    return out


def angle_deg(a, b):
    return float(np.degrees(np.arccos(np.clip(np.dot(unit(a), unit(b)), -1, 1))))


def error_summary(per_frame: list[dict[str, float]]) -> dict:
    groups = {'arm': ('UpperArm', 'LowerArm'), 'hand_dir': ('Hand',), 'palm_normal': ('PalmNormal',),
              'thumb': ('Thumb',), 'fingers': ('Index', 'Middle', 'Ring', 'Little')}
    res = {}
    for g, keys in groups.items():
        vals = [v for fr in per_frame for k, v in fr.items() if any(x in k for x in keys)]
        if vals:
            res[g] = {'mean_deg': round(float(np.mean(vals)), 2), 'p95_deg': round(float(np.percentile(vals, 95)), 2),
                      'max_deg': round(float(np.max(vals)), 2)}
    return res


def evaluate(frames, src, rest, stats=None) -> dict:
    body, left, right = src
    per, wrist = [], []
    for k, fr in enumerate(frames):
        fk = fk_world_dirs(fr['local'], rest)
        sd = source_dirs(body[k], left[k], right[k])
        per.append({n: angle_deg(fk[n], sd[n]) for n in sd})
        if stats is not None:
            for side, h in (('left', left[k]), ('right', right[k])):
                fwd = np.array(fr.get('forward', {}).get(side, [0.0, 0.0, 0.0]))  # 몸통 관통 방지용 이동 포함
                wrist.append(float(np.linalg.norm(fk_wrist(fr['local'], rest, side) - rest_target(rest, stats, h[0]) - fwd)))
    res = error_summary(per)
    if wrist:
        res['wrist_position_cm'] = {'mean': round(float(np.mean(wrist)) * 100, 2), 'max': round(float(np.max(wrist)) * 100, 2),
                                    'note': '어깨 중점 기준으로 축척한 원본 손목 위치와 아바타 손목 사이 거리'}
    return res


# ---------------------------------------------------------------- 출력
def build_clip(kp: dict, frames, stats, label: str | None, step: int = 1, skeleton_url: str | None = None) -> dict:
    fps = stats['fps']
    t0 = frames[0]['i']
    keyframes = []
    for fr in frames[::step] if frames[-1] is frames[::step][-1] else [*frames[::step], frames[-1]]:
        keyframes.append({'t': round((fr['i'] - t0) / fps, 4),
                          'bones': {k: [round(float(x), 5) for x in q] for k, q in fr['bones'].items()}})
    item = kp['item']
    return {
        'format': 'sueon-keyframes/v1',
        'motion_id': f"RETARGET-{kp['actor']}-{item}",
        'kind': 'test',
        'label': f"{label or item} · {kp['take']} 3D 키포인트 리타기팅 (정확도 미검증)",
        'space': 'vrm-normalized-humanoid',
        'duration': keyframes[-1]['t'],
        'source': (f"{kp['take']} 3D 키포인트 → scripts/retarget_vrm.py 수학적 리타기팅. "
                   '한국수어 의미·손형 정확성 미검증'),
        'keyframes': keyframes,
        'retarget': {
            'method': 'sueon-retarget/v2 (방향+보조축 정렬, 손가락 3D, 몸통 정규화)',
            'take': kp['take'], 'source_frames': stats['trim_frames'], 'source_total_frames': stats['total_frames'],
            'trim': stats['trim'], 'fps': fps,
            'depth_corrected_frames': stats['depth_corrected_frames'],
            'wrist_ik': bool(stats.get('ik')),
            **({'gloss_segments': stats['gloss_segments']} if stats.get('gloss_segments') else {}),
            **{k: stats[k] for k in ('forward_offset_cm', 'outward_offset_cm', 'penetration_before_cm', 'penetration_after_cm', 'head_scale', 'head_offset_cm', 'head_frames') if k in stats},
            **({'skeleton': skeleton_url} if skeleton_url else {}),
        },
    }


def skeleton_overlay(src, stats, rest, frame_ids, fps, offsets=None) -> dict:
    """개발용 원본 관절 비교 화면 데이터: 촬영자 몸통 좌표를 아바타 어깨폭에 맞춰 축척"""
    body, left, right = src
    scale = stats['avatar_scale']
    r = lambda a: [[round(float(v), 4) for v in rest_target(rest, stats, p)] for p in a]
    t0 = frame_ids[0]
    return {
        'format': 'sueon-skeleton/v1',
        'note': '원본 3D 키포인트(몸통 정규화·축척). 아바타 비교용, 한국수어 정확성 판정 근거 아님',
        'fps': fps, 'scale': round(scale, 4),
        'body_ids': ['nose', 'neck', 'rShoulder', 'rElbow', 'rWrist', 'lShoulder', 'lElbow', 'lWrist', 'midHip'],
        'hand_forward_note': '손(손목·손가락)은 몸통 관통 방지용 이동 벡터(fwd, m)를 반영해 그림. 팔꿈치·어깨는 원본 위치',
        'frames': [_skel_frame(r, body[k], left[k], right[k], (frame_ids[k] - t0) / fps,
                               offsets[k] if offsets else {'left': [0.0] * 3, 'right': [0.0] * 3})
                   for k in range(len(frame_ids))],
    }


def _skel_frame(r, body, left, right, t, fwd):
    shift = lambda pts, side: [[round(x + fwd[side][0], 4), y, round(z + fwd[side][2], 4)] for x, y, z in pts]
    b = r(body[:9])
    b[B_LWRI] = shift([b[B_LWRI]], 'left')[0]
    b[B_RWRI] = shift([b[B_RWRI]], 'right')[0]
    return {'t': round(t, 4), 'body': b, 'left': shift(r(left), 'left'), 'right': shift(r(right), 'right'),
            'fwd': [[round(v, 4) for v in fwd['left']], [round(v, 4) for v in fwd['right']]]}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('inputs', nargs='+', help='sueon-keypoints3d/v1 JSON 파일')
    ap.add_argument('--out-dir', required=True, help='결과 폴더')
    ap.add_argument('--labels', default='', help='단어 ID 표제어 색인(선택)')
    ap.add_argument('--sigma', type=float, default=1.0, help='시간 평활 가우시안 sigma(프레임)')
    ap.add_argument('--no-trim', action='store_true')
    ap.add_argument('--no-ik', action='store_true', help='손목 위치 IK 끄기(관절 방향만 복사)')
    ap.add_argument('--forward', type=float, default=0.05, help='손을 항상 앞으로 미는 기본량(m)')
    ap.add_argument('--clearance', type=float, default=0.025, help='몸 앞면과 아래팔·손가락의 최소 간격(m)')
    ap.add_argument('--step', type=int, default=1, help='키프레임 간격(1=30fps 전 프레임)')
    ap.add_argument('--report', default=str(ROOT / 'reports/retarget_report.json'))
    a = ap.parse_args(argv)

    rest = load_rest()
    body_front = BodyFront()
    labels = {}
    if a.labels and Path(a.labels).is_file():
        labels = {i['word_id']: i['korean'] for i in json.loads(Path(a.labels).read_text(encoding='utf-8'))['items']}
    out_dir = Path(a.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    report = {}
    for path in a.inputs:
        kp = json.loads(Path(path).read_text(encoding='utf-8'))
        if kp.get('format') != 'sueon-keypoints3d/v1':
            print(f'건너뜀(형식 아님): {path}', file=sys.stderr)
            continue
        frames, src, stats = retarget(kp, rest, sigma=a.sigma, trim=not a.no_trim, ik=not a.no_ik,
                                      forward=a.forward, clearance=a.clearance, body_front=body_front)
        name = f"{kp['item'].lower()}_{kp['actor'].lower()}"
        url = f"/motions/{out_dir.name}/{name}.skeleton.json" if out_dir.parent.name == 'motions' else None
        # 문장은 한국어 원문이 없어 수어 gloss 순서를 라벨로 사용(한국어 번역 아님)
        label = labels.get(kp['item']) or (f"[{' '.join(stats['gloss'])}]" if stats.get('gloss') else None)
        clip = build_clip(kp, frames, stats, label, a.step, url)
        (out_dir / f'{name}.json').write_text(json.dumps(clip, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        ids = [fr['i'] for fr in frames]
        skel = skeleton_overlay(src, stats, rest, ids, stats['fps'], [fr['forward'] for fr in frames])
        (out_dir / f'{name}.skeleton.json').write_text(json.dumps(skel, separators=(',', ':')), encoding='utf-8')
        rep = {'clip': f'{out_dir.name}/{name}.json', 'label_from_other_actor': labels.get(kp['item']),
               'frames': len(frames), 'duration_sec': clip['duration'],
               **{k: v for k, v in stats.items() if k != 'signer_origin'},
               'retarget_error_v2': evaluate(frames, src, rest, stats)}
        # 비교: IK 없이 관절 방향만 복사했을 때(손목 위치 오차가 커짐)
        f0, s0, st0 = retarget(kp, rest, sigma=a.sigma, trim=not a.no_trim, ik=False)
        rep['retarget_error_direction_only'] = evaluate(f0, s0, rest, st0)
        report[kp['take']] = rep
        v2 = rep['retarget_error_v2']
        wr = (v2['wrist_position_cm']['mean'], rep['retarget_error_direction_only']['wrist_position_cm']['mean'])
        line = (f"{kp['take']}: {len(frames)}프레임 {clip['duration']}s 깊이보정 {stats['depth_corrected_frames']} "
                f"손목위치오차 {'IK' if stats['ik'] else '방향복사'} {wr[0]}cm / 방향복사 {wr[1]}cm · "
                f"손바닥법선 v2 {v2['palm_normal']['mean_deg']}° · 몸통관통(cm) 전 {stats.get('penetration_before_cm')} "
                f"→ 후 {stats.get('penetration_after_cm')} 전방(cm) {stats.get('forward_offset_cm')} 바깥(cm) {stats.get('outward_offset_cm')}")
        print(line)
    if a.report:
        Path(a.report).parent.mkdir(parents=True, exist_ok=True)
        Path(a.report).write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print(f'리포트: {a.report}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
