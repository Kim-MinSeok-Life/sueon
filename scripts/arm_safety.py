#!/usr/bin/env python3
"""아바타 팔 동작의 해부학적 관절 범위 제한과 팔·몸통 충돌 검사(retarget_vrm.py가 가져다 씀).

AI 학습이 아니라 회전 분해(스윙-비틀림)와 단순 도형(캡슐·몸통 단면) 거리 계산이다.
수어 의미가 맞는지는 이 모듈로 판정할 수 없다. 여기서는 '사람 팔로 불가능한 모양'과 '몸·팔 관통'만 줄인다.

관절 범위 출처(값은 아래 ROM 표, 여유 각도는 이유와 함께 적음)
1. 미국 보훈부 장애 평가 기준 38 CFR §4.71 Plate I·II (2023-07-01판, 426쪽)
   https://www.govinfo.gov/content/pkg/CFR-2023-title38-vol1/pdf/CFR-2023-title38-vol1-sec4-71.pdf
   팔꿈치 굽힘 145°, 엎침 80°, 뒤침 85°, 손목 굽힘 80°/폄 70°/노쪽 20°/자쪽 45°, 어깨 안쪽·바깥 돌림 90°/90°.
2. 38 CFR §4.71a 손가락 평가 Note (1) https://www.law.cornell.edu/cfr/text/38/4.71a
   MCP 0~90°, PIP 0~100°, DIP 0~70° 또는 80°.
3. 국민연금공단 「국민연금 장애심사규정」 [별지 제5호서식] 국민연금(팔, 다리 장애) 소견서 6쪽
   '운동범위(A.M.A.식) 정상범위' 표 (PDF 메타데이터 2022-12-20)
   https://fund.nps.or.kr/html/download/easy/new_rule_no4_01.pdf
   어깨 굴곡 150·신전 40·외전 150·내전 30·내회전 40·외회전 90 / 팔꿈치 굴곡 150·신전 0·회내 80·회외 80 /
   손목 굴곡 70·신전 60·요사위 20·척사위 30 / 2~5지 MCP 굴곡 90·신전 0, PIP 굴곡 100·신전 0 / 엄지 MP 60·IP 80.
값 선택: 출처가 다르면 이유를 ROM 표 주석에 적는다. 출처가 없는 값은 '근사, 출처 없음'으로 적는다.
(이전 판에 적었던 Ryu 외 1991은 일상 동작에 쓰는 '기능적' 범위 논문이라, AAOS(1965)는 원문 표를 직접 확인하지 못하고
 2차 자료로만 확인해 출처에서 뺐다.)

아바타 메시(public/models/avatar.vrm, VRoid)의 보조 뼈(VRMC_node_constraint)
- J_Roll_*_LowerArm 이 손(Hand) 뼈 X축 비틀림의 50%를, J_Roll_*_Hand 가 100%를 따라간다.
  → 아래팔 엎침·뒤침은 Hand 뼈의 X축 비틀림으로 주어야 아래팔 피부가 고르게 꼬인다.
  LowerArm 뼈에 비틀림을 주면 팔꿈치에서 한 번에 꺾여 '뼈가 꼬인' 모양이 된다(사용자 지적 3).
- J_Aim_*_TopsUpperArm(소매)은 팔꿈치 방향만 따라가고 위팔 비틀림은 따라가지 않는다.
  → 위팔 비틀림이 크면 피부가 소매 밖으로 나온다(사용자 지적 1). 위팔 회전 범위를 제한한다.
"""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
AVATAR = ROOT / 'public/models/avatar.vrm'
REST_POSE_JSON = ROOT / 'src/lib/restPose.generated.json'  # 앱 기본 자세(팔을 내린 자세). 손 미검출 구간의 목표

# 관절 범위(도). 출처는 모듈 설명. 'margin' 주석은 출처 값보다 넓힌 이유
ROM = {
    'elbow_flex_max': 145.0,   # VA 145°(국내 150°). 작은 값을 씀(아바타 위팔·아래팔 메시도 145° 넘으면 서로 파고듦)
    'elbow_flex_min': 0.0,     # 과신전 없음(VA·국내 신전 0°)
    'pronation': 80.0,         # 엎침: VA 80°, 국내 80° 일치
    'supination': 85.0,        # 뒤침: VA 85°(국내 80°). VA 값을 씀
    'forearm_rot': 85.0,       # 검사용 대칭 한계(엎침·뒤침 중 큰 값). 실제 제한은 위 두 값으로 방향별
    # 손목: VA 굽힘 80°/폄 70°(국내 70°/60°). 국내 값으로 줄이면 '화장실'처럼 손바닥을 세우는 동작에서
    # 손목 폄이 더 잘려 손바닥 방향이 더 틀어질 수 있어 VA 값을 씀. 노쪽 20°(VA·국내 일치),
    # 자쪽 45°(VA 45°, 38 CFR §4.71 Plate I). 2026-12-08에 국내 척사위 30°에서 바꿈: '여기'처럼 손목을
    # 새끼손가락 쪽으로 꺾는 동작이 30°에서 잘려 손 방향이 사전 영상과 달라짐
    'wrist_flex': 80.0, 'wrist_ext': 70.0, 'wrist_radial': 20.0, 'wrist_ulnar': 45.0,
    # 위팔 안쪽·바깥 돌림: VA 90°/90°(국내 내회전 40°/외회전 90°). 표 값은 어깨를 벌리고 잰 측정 자세 기준이고,
    # 팔을 내린 자세에서 손을 배 앞에 두면 안쪽 돌림이 90° 가까이 필요해(측정 자세 차이) VA 값을 씀
    'humeral_int': 90.0, 'humeral_ext': 90.0,
    'shoulder_ext': 40.0,      # 팔을 몸 뒤로(폄) 40°: 국내 표 어깨 신전 40°(2026-12-07에 50°에서 바꿈)
    'shoulder_cross': 30.0,    # 몸 앞을 가로지르는 모음 30°: 국내 표 어깨 내전 30°
    # 손가락(2~5지): MCP 굽힘 90°(VA·국내 일치), MCP 젖힘 0°(국내 2~5지 MCP 신전 0°).
    # PIP 굽힘 100°/폄 0°(VA·국내 일치), DIP 굽힘 80°(VA)/폄 0°(VA 0~80° 범위). 벌림 ±25°는 근사, 출처 없음
    # 엄지는 이 표로 제한하지 않는다(limit_arm이 엄지를 건너뜀)
    'mcp_flex': 90.0, 'mcp_ext': 0.0, 'mcp_abd': 25.0,
    'pip_flex': 100.0, 'pip_ext': 0.0, 'dip_flex': 80.0, 'dip_ext': 0.0,
}

# 아바타 메시에서 잰 팔 굵기(m): 위팔 피부 반지름 중앙값 0.030·최대 0.039, 아래팔 0.029·0.033, 손 두께 약 0.015
R_UPPER, R_FORE, R_HAND, R_FINGER = 0.030, 0.030, 0.015, 0.010
CONTACT_TOL = 0.010  # 이 깊이(1cm) 미만의 겹침은 '닿음'으로 본다(피부·옷 두께, 몸 접촉 수어)
UPPER_ROOT_ALLOW = 0.025 # 위팔 60% 지점 허용 겹침(앱 기본 자세 기준으로 맞춘 값, arm_samples 설명)

X = np.array([1.0, 0, 0])
Y = np.array([0, 1.0, 0])
Z = np.array([0, 0, 1.0])
SIDE_SIGN = {'left': 1.0, 'right': -1.0}  # 아바타 왼팔은 +X 쪽


# ---------------------------------------------------------------- 회전 기초
def unit(v):
    v = np.asarray(v, float)
    n = np.linalg.norm(v)
    return v / n if n > 1e-9 else v * 0


def axis_angle(axis, ang) -> np.ndarray:
    """축·각(라디안) → 회전 행렬(로드리게스)"""
    a = unit(axis)
    k = np.array([[0, -a[2], a[1]], [a[2], 0, -a[0]], [-a[1], a[0], 0]])
    return np.eye(3) + np.sin(ang) * k + (1 - np.cos(ang)) * (k @ k)


def from_to(a, b) -> np.ndarray:
    a, b = unit(a), unit(b)
    v = np.cross(a, b)
    c = float(np.dot(a, b))
    if c < -0.999999:
        ax = unit(np.cross(a, X)) if abs(a[0]) < 0.9 else unit(np.cross(a, Y))
        return axis_angle(ax, np.pi)
    k = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + k + k @ k / (1 + c)


def quat(m) -> np.ndarray:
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


def mat(q) -> np.ndarray:
    x, y, z, w = q
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])


def slerp_mat(a, b, t) -> np.ndarray:
    """회전 행렬 a→b 사이를 t(0~1)만큼 구면 보간"""
    if t <= 0:
        return a
    if t >= 1:
        return b
    qa, qb = quat(a), quat(b)
    if np.dot(qa, qb) < 0:
        qb = -qb
    d = float(np.clip(np.dot(qa, qb), -1, 1))
    if d > 0.9995:
        q = qa + t * (qb - qa)
    else:
        th = np.arccos(d)
        q = (np.sin((1 - t) * th) * qa + np.sin(t * th) * qb) / np.sin(th)
    return mat(q / np.linalg.norm(q))


def wrap(a):
    return (a + np.pi) % (2 * np.pi) - np.pi


def twist_angle(r, axis=X) -> float:
    """스윙-비틀림 분해 r = 스윙 · 비틀림(axis 둘레)에서 비틀림 각(라디안, -π~π).
    three-vrm 롤 제약(VRMC_node_constraint roll)과 같은 분해다."""
    q = quat(r)
    p = float(np.dot(q[:3], unit(axis)))
    return float(wrap(2 * np.arctan2(p, q[3])))


def split_twist(r, axis=X):
    """r = S @ T (T: axis 둘레 비틀림). (S, 비틀림 각) 반환"""
    a = twist_angle(r, axis)
    return r @ axis_angle(axis, a).T, a


# ---------------------------------------------------------------- 관절 범위 제한
def limit_hinge(s, d0, n_flex, lo_deg, hi_deg):
    """경첩 관절(팔꿈치·손가락 중간/끝 마디): 뼈 방향을 굽힘면(d0, n_flex)으로 투영하고 굽힘각을 [lo, hi]로 자른다.
    옆으로 꺾임(굽힘면 밖 성분)은 없앤다. (새 스윙 행렬, 원래 굽힘각°, 잘렸는지) 반환"""
    d0 = unit(d0)
    n_flex = unit(n_flex - np.dot(n_flex, d0) * d0)  # 뼈 방향이 축에서 조금 기울어도 직교 기저로
    v = s @ d0
    th = np.degrees(np.arctan2(np.dot(v, n_flex), np.dot(v, d0)))
    side = abs(float(np.dot(v, unit(np.cross(d0, n_flex)))))
    thc = float(np.clip(th, lo_deg, hi_deg))
    if thc == th and side < 1e-3:
        return s, float(th), False
    r = np.radians(thc)
    v2 = np.cos(r) * d0 + np.sin(r) * n_flex
    # '잘림'은 각을 실제로 자르거나 옆꺾임이 2° 넘을 때만 센다(아주 작은 투영은 세지 않음)
    return from_to(v, v2) @ s, float(th), bool(thc != th or side > np.sin(np.radians(2)))


def swing_angles(v, d0, n_flex, n_side):
    """뼈 방향 v의 굽힘(n_flex 쪽 +)·옆 치우침(n_side 쪽 +) 각(도)"""
    a = np.dot(v, d0)
    return float(np.degrees(np.arctan2(np.dot(v, n_flex), a))), float(np.degrees(np.arctan2(np.dot(v, n_side), a)))


def limit_cone(s, d0, n_flex, n_side, flex_rng, side_rng):
    """두 축 관절(손목·손가락 뿌리): 뼈 방향 v를 타원 원뿔(굽힘 flex_rng=(-폄, 굽힘), 옆 side_rng=(-, +)) 안으로 자른다.
    v가 d0에서 벗어난 크기 m과 방향 φ로 보고, 방향별 한계 = 사분면별 타원 반지름. (새 스윙, 초과 비율) 반환"""
    d0 = unit(d0)
    n_flex = unit(n_flex - np.dot(n_flex, d0) * d0)
    n_side = unit(n_side - np.dot(n_side, d0) * d0 - np.dot(n_side, n_flex) * n_flex)
    v = unit(s @ d0)
    m = np.arccos(np.clip(np.dot(v, d0), -1, 1))
    if m < 1e-6:
        return s, 0.0
    t = unit(v - np.dot(v, d0) * d0)
    phi = np.arctan2(np.dot(t, n_side), np.dot(t, n_flex))
    fb = np.radians(flex_rng[1] if np.cos(phi) >= 0 else -flex_rng[0])
    sb = np.radians(side_rng[1] if np.sin(phi) >= 0 else -side_rng[0])
    bound = 1 / np.sqrt((np.cos(phi) / max(fb, 1e-6)) ** 2 + (np.sin(phi) / max(sb, 1e-6)) ** 2)
    if m <= bound:
        return s, float(m / bound)
    v2 = np.cos(bound) * d0 + np.sin(bound) * (np.cos(phi) * n_flex + np.sin(phi) * n_side)
    return from_to(v, v2) @ s, float(m / bound)


def limit_cone_nearest(s, d0, n_flex, n_side, flex_rng, side_rng):
    """limit_cone과 같은 타원 원뿔(범위 값도 같음)이지만, 범위 밖 방향을 타원 위 '가장 가까운 점'으로 옮긴다(손목용).
    limit_cone은 (굽힘, 옆 치우침)을 같은 비율로 줄여(기본 방향 쪽으로 당김) 옆 치우침만 넘쳐도 범위 안인 굽힘까지 줄었다
    (실측 '괜찮다' C: 요청 굽힘 60°·노쪽 34° → 굽힘 32°·노쪽 18°. 턱에 대려고 뒤로 젖힌 손이 28° 넘게 다시 서서
    새끼손가락 끝이 턱 앞으로 나가고, 접촉 되먹임이 손목을 몸 쪽으로 7.5cm 당겨 아래팔이 몸통에 들어갔다).
    가장 가까운 점은 같은 요청을 굽힘 약 57°·노쪽 약 14°로 옮긴다(방향 변화가 가장 작음). 축 위 요청은 limit_cone과 결과가 같다.
    네 사분면의 반지름이 달라도 축에서 접선이 이어지는 볼록 영역이라 가장 가까운 점은 하나이고 요청이 조금 바뀌면 결과도
    조금만 바뀐다. (새 스윙, 초과 비율 — limit_cone과 같은 정의) 반환"""
    d0 = unit(d0)
    n_flex = unit(n_flex - np.dot(n_flex, d0) * d0)
    n_side = unit(n_side - np.dot(n_side, d0) * d0 - np.dot(n_side, n_flex) * n_flex)
    v = unit(s @ d0)
    m = np.arccos(np.clip(np.dot(v, d0), -1, 1))
    if m < 1e-6:
        return s, 0.0
    t = unit(v - np.dot(v, d0) * d0)
    phi = np.arctan2(np.dot(t, n_side), np.dot(t, n_flex))
    fb = max(np.radians(flex_rng[1] if np.cos(phi) >= 0 else -flex_rng[0]), 1e-6)
    sb = max(np.radians(side_rng[1] if np.sin(phi) >= 0 else -side_rng[0]), 1e-6)
    bound = 1 / np.sqrt((np.cos(phi) / fb) ** 2 + (np.sin(phi) / sb) ** 2)
    if m <= bound:
        return s, float(m / bound)
    # 같은 사분면의 타원 호 (fb·cos a, sb·sin a), a ∈ [0, 90°]에서 요청 점까지 거리가 가장 짧은 a(삼분 탐색: 호 위에서 골이 하나)
    pf, ps = m * abs(np.cos(phi)), m * abs(np.sin(phi))
    lo, hi = 0.0, np.pi / 2
    for _ in range(40):
        a1, a2 = lo + (hi - lo) / 3, hi - (hi - lo) / 3
        if (fb * np.cos(a1) - pf) ** 2 + (sb * np.sin(a1) - ps) ** 2 < (fb * np.cos(a2) - pf) ** 2 + (sb * np.sin(a2) - ps) ** 2:
            hi = a2
        else:
            lo = a1
    a = (lo + hi) / 2
    qf = fb * np.cos(a) * (1.0 if np.cos(phi) >= 0 else -1.0)
    qs = sb * np.sin(a) * (1.0 if np.sin(phi) >= 0 else -1.0)
    m2, phi2 = np.hypot(qf, qs), np.arctan2(qs, qf)
    v2 = np.cos(m2) * d0 + np.sin(m2) * (np.cos(phi2) * n_flex + np.sin(phi2) * n_side)
    return from_to(v, v2) @ s, float(m / bound)


def limit_flex_side(s, d0, n_flex, n_side, flex_rng, side_rng):
    """두 축 관절을 굽힘·옆 벌림 따로 자른다(손가락 뿌리 마디용). 뼈 방향 v = cos(벌림)·(cos(굽힘)·d0 + sin(굽힘)·n_flex)
    + sin(벌림)·n_side로 나눠 굽힘을 flex_rng=(-젖힘, 굽힘), 벌림을 side_rng=(-, +) 안으로 각각 자른다.
    limit_cone(타원)은 한 방향 한계가 0°(MCP 젖힘 0°)이면 그 쪽 성분이 조금만 있어도 타원 반지름이 0이 되어
    옆 벌림까지 모두 없앴다(실측 '화장실' C: 원본 검지~소지 벌림 약 35°가 아바타에서 약 1°). (새 스윙, 잘렸는지) 반환"""
    d0 = unit(d0)
    n_flex = unit(n_flex - np.dot(n_flex, d0) * d0)
    n_side = unit(n_side - np.dot(n_side, d0) * d0 - np.dot(n_side, n_flex) * n_flex)
    v = unit(s @ d0)
    sd = float(np.arcsin(np.clip(np.dot(v, n_side), -1, 1)))
    f = float(np.arctan2(np.dot(v, n_flex), np.dot(v, d0)))
    fc = float(np.clip(f, np.radians(flex_rng[0]), np.radians(flex_rng[1])))
    sc = float(np.clip(sd, np.radians(side_rng[0]), np.radians(side_rng[1])))
    if fc == f and sc == sd:
        return s, False
    v2 = np.cos(sc) * (np.cos(fc) * d0 + np.sin(fc) * n_flex) + np.sin(sc) * n_side
    return from_to(v, v2) @ s, True


def humeral_rotation(d_up, d_low, side) -> float | None:
    """위팔 안쪽(+)·바깥(-) 돌림(도), 해부학 기준.
    기준(0°): 팔을 내리고 아래팔을 앞으로 든 자세를 위팔이 지금 방향으로 최소 회전시켰을 때의 굽힘 방향.
    (T-포즈 기준 스윙-비틀림은 팔을 앞으로 들면 90° 틀어져 해부학 각과 다르다.)
    팔꿈치가 거의 펴졌거나(굽힘면 없음) 팔이 거의 똑바로 위면(기준 특이점) None."""
    d = unit(d_up)
    bend = d_low - np.dot(d_low, d) * d
    if np.linalg.norm(bend) < 0.25 * np.linalg.norm(d_low) or d[1] > 0.9:
        return None
    bend = unit(bend)
    n0 = from_to(-Y, d) @ Z
    n0 = unit(n0 - np.dot(n0, d) * d)
    th = np.degrees(np.arctan2(np.dot(np.cross(n0, bend), d), np.dot(n0, bend)))
    return float(th * SIDE_SIGN[side])


def shoulder_violation(d_up, d_low, side) -> dict[str, float]:
    """어깨 관절 범위 초과량(도, 0이면 정상): 위팔 돌림, 몸 뒤로 폄, 몸 앞 가로지름"""
    d = unit(d_up)
    out = {'humeral': 0.0, 'ext': 0.0, 'cross': 0.0}
    hr = humeral_rotation(d_up, d_low, side)
    if hr is not None:
        out['humeral'] = max(0.0, hr - ROM['humeral_int'], -hr - ROM['humeral_ext'])
    out['ext'] = max(0.0, float(np.degrees(np.arcsin(np.clip(-d[2], 0, 1)))) - ROM['shoulder_ext'])
    horiz = np.hypot(d[0], d[2])
    if horiz > 0.3:  # 팔이 어느 정도 수평일 때만 '가로지름'을 따진다
        across = np.degrees(np.arctan2(-SIDE_SIGN[side] * d[0], d[2]))  # 정면(+Z) 기준 반대쪽(+)으로 몇 도
        out['cross'] = max(0.0, float(across) - ROM['shoulder_cross'])
    return out


# ---------------------------------------------------------------- 몸통 단면 모형(아바타 메시에서 직접 측정)
_CT = {5126: np.float32, 5123: np.uint16, 5121: np.uint8, 5125: np.uint32}
_NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
# 몸통으로 볼 스킨 뼈(가장 큰 가중치 기준). 팔·어깨·머리 뼈는 제외(위팔 뿌리는 원래 몸통에 붙어 있음)
_TORSO_JOINTS = ('J_Bip_C_Hips', 'J_Bip_C_Spine', 'J_Bip_C_Chest', 'J_Bip_C_UpperChest', 'J_Bip_C_Neck', 'Bust',
                 'UpperLeg')


def _accessor(g, b, i):
    a = g['accessors'][i]
    bv = g['bufferViews'][a['bufferView']]
    dt, nc = _CT[a['componentType']], _NC[a['type']]
    off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    size = np.dtype(dt).itemsize * nc
    stride = bv.get('byteStride', 0) or size
    raw = np.frombuffer(b, np.uint8, count=stride * (a['count'] - 1) + size, offset=off)
    rows = np.lib.stride_tricks.as_strided(raw, (a['count'], size), (stride, 1))
    arr = np.frombuffer(rows.tobytes(), dt).reshape(a['count'], nc)
    if a.get('normalized'):
        return arr / np.iinfo(dt).max
    return arr


class Torso:
    """몸통(가슴~허벅지 윗부분)을 높이 2cm 단면마다 극좌표 반지름 r(θ)로 나타낸 모형.
    아바타 T-포즈 메시 꼭짓점(피부·상의·하의)을 가장 큰 스킨 가중치 뼈로 골라 만든다(팔·어깨·머리 제외)."""

    def __init__(self, ys, zc, radii):
        self.ys, self.zc, self.r = np.asarray(ys, float), np.asarray(zc, float), np.asarray(radii, float)
        self.nb = self.r.shape[1]

    @classmethod
    def from_vrm(cls, path: Path = AVATAR, y0=0.62, y1=1.34, step=0.02, bins=36):
        with Path(path).open('rb') as f:
            f.read(12)
            n, _ = struct.unpack('<I4s', f.read(8))
            g = json.loads(f.read(n).decode('utf-8').strip(' \0'))
            m, _ = struct.unpack('<I4s', f.read(8))
            b = f.read(m)
        skin = g['skins'][0]
        names = [g['nodes'][j]['name'] for j in skin['joints']]
        pts = []
        for p in g['meshes'][0]['primitives']:  # 0번 메시 = Body(피부·상의·하의·신발)
            pos = _accessor(g, b, p['attributes']['POSITION']).astype(float)
            jo = _accessor(g, b, p['attributes']['JOINTS_0']).astype(int)
            w = _accessor(g, b, p['attributes']['WEIGHTS_0']).astype(float)
            dom = jo[np.arange(len(pos)), w.argmax(1)]
            keep = np.array([any(k in names[d] for k in _TORSO_JOINTS) for d in dom])
            # 겨드랑이 높이(y>1.10)에서 |x|>0.15는 소매 꼭짓점(상의 소매 일부가 UpperChest 가중치)이라 뺀다
            keep &= ~((pos[:, 1] > 1.10) & (np.abs(pos[:, 0]) > 0.15))
            pts.append(pos[keep])
        pts = np.concatenate(pts)
        ys = np.arange(y0, y1 + 1e-9, step)
        zc, radii = [], []
        for y in ys:
            s = pts[np.abs(pts[:, 1] - y) <= step * 1.25]
            if len(s) < 8:
                zc.append(zc[-1] if zc else 0.0)
                radii.append(np.zeros(bins))
                continue
            c = (s[:, 2].min() + s[:, 2].max()) / 2
            ang = np.arctan2(s[:, 2] - c, s[:, 0])
            dist = np.hypot(s[:, 0], s[:, 2] - c)
            k = ((ang + np.pi) / (2 * np.pi) * bins).astype(int) % bins
            r = np.zeros(bins)
            for i in range(bins):
                if (k == i).any():
                    r[i] = dist[k == i].max()
            # 빈 칸은 양옆 값으로 채움
            idx = np.where(r > 0)[0]
            if len(idx):
                r = np.interp(np.arange(bins), np.r_[idx - bins, idx, idx + bins], np.r_[r[idx], r[idx], r[idx]])
            zc.append(float(c))
            radii.append(r)
        # 저폴리 메시라 단면마다 들쭉날쭉하므로 높이 방향으로 [1,2,1]/4 평활
        zc, radii = np.array(zc), np.array(radii)
        k = lambda a: np.concatenate([a[:1], (a[:-2] + 2 * a[1:-1] + a[2:]) / 4, a[-1:]])
        return cls(ys, k(zc), k(radii))

    def depth(self, p, radius=0.0):
        """점 p(반지름 radius 구)가 몸통 안으로 들어간 깊이(m, 양수=관통)와 바깥 방향(수평 단위벡터).
        단면 범위 밖 높이는 (0, None)."""
        y = p[1]
        if not (self.ys[0] <= y <= self.ys[-1]):
            return 0.0, None
        i = min(int((y - self.ys[0]) / (self.ys[1] - self.ys[0])), len(self.ys) - 2)
        t = (y - self.ys[i]) / (self.ys[1] - self.ys[0])
        zc = self.zc[i] * (1 - t) + self.zc[i + 1] * t
        dx, dz = p[0], p[2] - zc
        dist = np.hypot(dx, dz)
        ang = np.arctan2(dz, dx)
        f = (ang + np.pi) / (2 * np.pi) * self.nb - 0.5
        j0 = int(np.floor(f)) % self.nb
        u = f - np.floor(f)
        rr = self.r[[i, i + 1]][:, [j0, (j0 + 1) % self.nb]]
        r = (rr[0, 0] * (1 - u) + rr[0, 1] * u) * (1 - t) + (rr[1, 0] * (1 - u) + rr[1, 1] * u) * t
        if r <= 0:
            return 0.0, None
        d = r + radius - dist
        out = np.array([dx, 0.0, dz]) / dist if dist > 1e-6 else np.array([0.0, 0.0, 1.0])
        return float(d), out

    def max_depth(self, pts, radii):
        best, best_dir = 0.0, None
        for p, r in zip(pts, radii):
            d, o = self.depth(p, r)
            if d > best:
                best, best_dir = d, o
        return best, best_dir


def _read_glb(path: Path):
    with Path(path).open('rb') as f:
        f.read(12)
        n, _ = struct.unpack('<I4s', f.read(8))
        g = json.loads(f.read(n).decode('utf-8').strip(' \0'))
        m, _ = struct.unpack('<I4s', f.read(8))
        b = f.read(m)
    return g, b


def avatar_face_landmarks(path: Path = AVATAR) -> dict[str, np.ndarray]:
    """아바타 얼굴 기준점(VRM 월드 m, T-포즈 메시에서 직접 잼). MediaPipe Face Mesh 번호와 같은 뜻으로 고른다.
    - chin(152, 턱 끝 아래): 얼굴 피부(Face_00_SKIN) 중 가운데(|x|<6mm)·앞쪽(z>0)에서 가장 낮은 점
    - mouth(13·14 입술 안쪽 가운데의 중점): 입 메시(FaceMouth_00_FACE) 높이 평균, 그 높이 가운데에서 가장 앞쪽 z
    - nose(1, 코끝): 얼굴 피부에서 가장 앞쪽(z 최대) 점
    측정 결과(2026-12-06): chin ≈ (0, 1.352, 0.055), mouth ≈ (0, 1.388, 0.080), nose ≈ (0, 1.408, 0.089)"""
    g, b = _read_glb(path)
    mats = {i: m['name'] for i, m in enumerate(g['materials'])}
    face = next(m for m in g['meshes'] if m.get('name') == 'Face')
    pos = {mats[p['material']]: _accessor(g, b, p['attributes']['POSITION']).astype(float) for p in face['primitives']}
    skin, mouth = pos['Face_00_SKIN'], pos['FaceMouth_00_FACE']
    mid = skin[(np.abs(skin[:, 0]) < 0.006) & (skin[:, 2] > 0)]
    chin = mid[mid[:, 1].argmin()].copy()
    my = float(mouth[:, 1].mean())
    near = np.concatenate([mouth, skin])
    near = near[(np.abs(near[:, 0]) < 0.006) & (np.abs(near[:, 1] - my) < 0.004)]
    nose = skin[skin[:, 2].argmax()].copy()
    out = {'chin': chin, 'mouth': np.array([0.0, my, float(near[:, 2].max())]), 'nose': nose}
    for k in out:
        out[k][0] = 0.0  # 좌우 대칭 가운데
    return out


# ---------------------------------------------------------------- 캡슐 거리
def seg_closest(p1, q1, p2, q2):
    """두 선분 사이 최단 거리 점. (거리, s, t, c1, c2) — c1 = p1 + s(q1-p1)"""
    d1, d2, r = q1 - p1, q2 - p2, p1 - p2
    a, e, f = np.dot(d1, d1), np.dot(d2, d2), np.dot(d2, r)
    if a < 1e-12 and e < 1e-12:
        return float(np.linalg.norm(r)), 0.0, 0.0, p1, p2
    if a < 1e-12:
        s, t = 0.0, float(np.clip(f / e, 0, 1))
    else:
        c = np.dot(d1, r)
        if e < 1e-12:
            t, s = 0.0, float(np.clip(-c / a, 0, 1))
        else:
            b = np.dot(d1, d2)
            den = a * e - b * b
            s = float(np.clip((b * f - c * e) / den, 0, 1)) if den > 1e-12 else 0.0
            t = (b * s + f) / e
            if t < 0:
                t, s = 0.0, float(np.clip(-c / a, 0, 1))
            elif t > 1:
                t, s = 1.0, float(np.clip((b - c) / a, 0, 1))
    c1, c2 = p1 + d1 * s, p2 + d2 * t
    return float(np.linalg.norm(c1 - c2)), s, float(t), c1, c2


# ---------------------------------------------------------------- 순기구학(검사용)
FINGER_SEGS = {'Thumb': ('Metacarpal', 'Proximal', 'Distal'), 'Index': ('Proximal', 'Intermediate', 'Distal'),
               'Middle': ('Proximal', 'Intermediate', 'Distal'), 'Ring': ('Proximal', 'Intermediate', 'Distal'),
               'Little': ('Proximal', 'Intermediate', 'Distal')}


def chain(local: dict, rest: dict, side: str) -> dict:
    """로컬 회전(행렬) → 어깨·팔꿈치·손목·중지 뿌리·중지 끝 월드 위치와 위팔·아래팔·손 월드 회전"""
    eye = np.eye(3)
    chest = rest['upperChest']
    rc = local.get('upperChest', eye)
    up, low, hand = (rest[f'{side}{b}'] for b in ('UpperArm', 'LowerArm', 'Hand'))
    wu = rc @ local.get(f'{side}UpperArm', eye)
    wl = wu @ local.get(f'{side}LowerArm', eye)
    wh = wl @ local.get(f'{side}Hand', eye)
    s = chest + rc @ (up - chest)
    e = s + wu @ (low - up)
    w = e + wl @ (hand - low)
    m = w + wh @ (rest[f'{side}MiddleProximal'] - hand)
    p, wf = m, wh
    segs = FINGER_SEGS['Middle']
    for k, seg in enumerate(segs):
        bone = f'{side}Middle{seg}'
        child = f'{side}Middle{segs[k + 1]}' if k + 1 < len(segs) else bone + '_tip'
        wf = wf @ local.get(bone, eye)
        p = p + wf @ (rest[child] - rest[bone])
    return {'sho': s, 'elb': e, 'wri': w, 'mcp': m, 'tip': p, 'wu': wu, 'wl': wl, 'wh': wh}


def arm_samples(c: dict):
    """몸통 검사용 표본점과 반지름. 위팔은 어깨 쪽 60% 지점부터 본다(뿌리는 원래 몸통·소매에 붙어 있음).
    위팔 60% 지점은 앱 기본 자세(팔 내림)에서도 셔츠 몸판 단면과 약 3cm 겹치므로(겨드랑이 아래 팔이 몸에 닿음)
    반지름을 UPPER_ROOT_ALLOW만큼 줄여 기본 자세가 '겹침 없음'이 되게 맞춘다."""
    pts, rad, part = [], [], []
    for t, r in ((0.6, R_UPPER - UPPER_ROOT_ALLOW), (0.8, R_UPPER), (1.0, R_UPPER)):
        pts.append(c['sho'] + t * (c['elb'] - c['sho'])); rad.append(r); part.append('upper')
    for t in (0.25, 0.5, 0.75, 1.0):
        pts.append(c['elb'] + t * (c['wri'] - c['elb'])); rad.append(R_FORE); part.append('fore')
    for t in (0.5, 1.0):
        pts.append(c['wri'] + t * (c['mcp'] - c['wri'])); rad.append(R_HAND); part.append('hand')
    pts.append(c['mcp'] + 0.5 * (c['tip'] - c['mcp'])); rad.append(R_FINGER); part.append('hand')
    pts.append(c['tip']); rad.append(R_FINGER); part.append('hand')
    return pts, rad, part


def capsules(c: dict):
    return {'upper': (c['sho'], c['elb'], R_UPPER), 'fore': (c['elb'], c['wri'], R_FORE),
            'hand': (c['wri'], c['tip'], R_HAND)}


ARM_PAIRS = [('fore', 'fore'), ('fore', 'upper'), ('upper', 'fore'), ('hand', 'fore'), ('fore', 'hand'),
             ('hand', 'upper'), ('upper', 'hand'), ('hand', 'hand'), ('upper', 'upper')]


def arm_arm(cl: dict, cr: dict):
    """두 팔 캡슐 겹침. (최대 겹침 깊이 m, 그 쌍 정보) — 깊이 = 반지름 합 - 축 사이 거리"""
    kl, kr = capsules(cl), capsules(cr)
    best = (0.0, None)
    for a, b in ARM_PAIRS:
        p1, q1, r1 = kl[a]
        p2, q2, r2 = kr[b]
        d, s, t, c1, c2 = seg_closest(p1, q1, p2, q2)
        pen = r1 + r2 - d
        if pen > best[0]:
            best = (pen, {'left': a, 'right': b, 's': s, 't': t, 'cl': c1, 'cr': c2})
    return best


# ---------------------------------------------------------------- 관절 각 측정(검사용)
def joint_report(local: dict, rest: dict, side: str) -> dict:
    """한 팔의 관절 각(도): 팔꿈치 굽힘·옆꺾임, 아래팔 총 비틀림(LowerArm+Hand), LowerArm 자체 비틀림,
    손목 굽힘·치우침과 초과 비율, 어깨 초과량"""
    eye = np.eye(3)
    sgn = SIDE_SIGN[side]
    d_fore0 = unit(rest[f'{side}Hand'] - rest[f'{side}LowerArm'])
    c = chain(local, rest, side)
    d_up, d_low = c['elb'] - c['sho'], c['wri'] - c['elb']
    flex = float(np.degrees(np.arccos(np.clip(np.dot(unit(d_up), unit(d_low)), -1, 1))))
    ll = local.get(f'{side}LowerArm', eye)
    lh = local.get(f'{side}Hand', eye)
    s_low, tw_low = split_twist(ll, X)
    v = s_low @ d_fore0
    side_bend = float(np.degrees(np.arcsin(np.clip(abs(np.dot(v, Y)), 0, 1))))  # 굽힘면(XZ) 밖 = 옆꺾임
    s_h, tw_h = split_twist(lh, X)
    # 손목 각은 엎침·뒤침한 아래팔 끝 기준: lh = T(비틀림) @ s_h' (retarget_vrm.limit_arm과 같은 분해)
    s_h = axis_angle(X, -tw_h) @ s_h @ axis_angle(X, tw_h)
    d_hand0 = unit(rest[f'{side}MiddleProximal'] - rest[f'{side}Hand'])
    _, ratio = limit_cone(s_h, d_hand0, -Y, Z * 1.0, (-ROM['wrist_ext'], ROM['wrist_flex']),
                          (-ROM['wrist_ulnar'], ROM['wrist_radial']))
    wf, wd = swing_angles(s_h @ d_hand0, d_hand0, -Y, Z)
    sh = shoulder_violation(d_up, d_low, side)
    hr = humeral_rotation(d_up, d_low, side)
    # 비틀림 부호: 두 팔 모두 X축 둘레 + 회전이면 손바닥(-Y)이 뒤(-Z)로 돈다 = 엎침(T-포즈 손바닥 아래·엄지 앞이 중립)
    return {'elbow_flex': flex, 'elbow_side': side_bend, 'forearm_twist': float(np.degrees(wrap(tw_low + tw_h))),
            'lowerarm_twist': float(np.degrees(tw_low)) * sgn, 'wrist_flex': wf, 'wrist_dev': wd,
            'wrist_ratio': ratio, 'humeral': hr, 'shoulder': sh}


def violations(rep: dict) -> dict[str, bool]:
    """관절 범위 위반 여부(측정 오차 2° 여유). forearm_twist 양수 = 엎침, 음수 = 뒤침"""
    return {
        'elbow': rep['elbow_flex'] > ROM['elbow_flex_max'] + 2 or rep['elbow_side'] > 10,
        'forearm_twist': rep['forearm_twist'] > ROM['pronation'] + 2 or -rep['forearm_twist'] > ROM['supination'] + 2,
        'wrist': rep['wrist_ratio'] > 1.05,
        'shoulder': max(rep['shoulder'].values()) > 2,
    }


def load_rest_pose(path: Path = REST_POSE_JSON) -> dict[str, np.ndarray]:
    """앱 기본 자세(src/lib/restPose.generated.json) → 본 이름: 로컬 회전 행렬"""
    raw = json.loads(Path(path).read_text(encoding='utf-8'))
    return {k: mat(np.asarray(v, float) / np.linalg.norm(v)) for k, v in raw.items()}


def pose_metrics(frames_local: list[dict], rest: dict, torso: Torso, fps: float) -> dict:
    """프레임별 로컬 회전 목록 → 충돌·관절 범위·각속도 요약(보정 전후 비교용, 같은 기준).
    겹침은 CONTACT_TOL(1cm) 넘는 것만 센다."""
    n = len(frames_local)
    cnt = {'arm_arm_frames': 0, 'torso_frames': {'left': 0, 'right': 0}}
    arm_arm_max, torso_max = 0.0, {'left': 0.0, 'right': 0.0}
    torso_part = {'left': {'upper': 0, 'fore': 0, 'hand': 0}, 'right': {'upper': 0, 'fore': 0, 'hand': 0}}
    viol = {s: {'elbow': 0, 'forearm_twist': 0, 'wrist': 0, 'shoulder': 0, 'lowerarm_twist_gt20': 0}
            for s in ('left', 'right')}
    world = {s: {'wu': [], 'wl': [], 'wh': []} for s in ('left', 'right')}
    for loc in frames_local:
        ch = {s: chain(loc, rest, s) for s in ('left', 'right')}
        pen, _ = arm_arm(ch['left'], ch['right'])
        arm_arm_max = max(arm_arm_max, pen)
        cnt['arm_arm_frames'] += pen > CONTACT_TOL
        for s in ('left', 'right'):
            pts, rad, part = arm_samples(ch[s])
            worst = 0.0
            for p, r, pa in zip(pts, rad, part):
                d, _ = torso.depth(p, r)
                worst = max(worst, d)
                if d > CONTACT_TOL:
                    torso_part[s][pa] += 1
            torso_max[s] = max(torso_max[s], worst)
            cnt['torso_frames'][s] += worst > CONTACT_TOL
            rep = joint_report(loc, rest, s)
            for k, v in violations(rep).items():
                viol[s][k] += v
            viol[s]['lowerarm_twist_gt20'] += abs(rep['lowerarm_twist']) > 20
            for k in ('wu', 'wl', 'wh'):
                world[s][k].append(ch[s][k])
    vel = {}
    for s in ('left', 'right'):
        for k, name in (('wu', 'upper'), ('wl', 'fore'), ('wh', 'hand')):
            r = world[s][k]
            if len(r) < 3:
                continue
            w = np.array([np.degrees(np.arccos(np.clip((np.trace(r[i].T @ r[i + 1]) - 1) / 2, -1, 1)))
                          for i in range(len(r) - 1)]) * fps
            acc = np.abs(np.diff(w)) * fps
            vel[f'{s}_{name}'] = {'vel_mean': round(float(w.mean()), 1), 'vel_p95': round(float(np.percentile(w, 95)), 1),
                                  'acc_mean': round(float(acc.mean()), 0), 'acc_p95': round(float(np.percentile(acc, 95)), 0)}
    return {'frames': n, 'arm_arm_frames': int(cnt['arm_arm_frames']), 'arm_arm_max_cm': round(arm_arm_max * 100, 1),
            'torso_frames': {s: int(v) for s, v in cnt['torso_frames'].items()},
            'torso_max_cm': {s: round(v * 100, 1) for s, v in torso_max.items()},
            'torso_sample_hits': torso_part, 'joint_violation_frames': viol, 'world_ang_vel': vel}
