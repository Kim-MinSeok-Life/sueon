#!/usr/bin/env python3
"""lift_2d.py가 쓰는 손·몸 기준값을 우리 아바타(public/models/avatar.vrm) T-포즈에서 잰다.

- 결과 파일(scripts/lift_ref_avatar.json)에는 아바타에서 잰 값만 들어간다.
- 학습·추정이 아니라 glTF 노드 계층(이동·회전·축척)을 따라 휴머노이드 본의 월드 위치를 계산하는 기하 계산이다.
- 키·형식·단위(미터)·좌표계는 lift_2d.build_ref와 같다.
  * 좌표계: 카메라 축(x 화면 오른쪽, y 아래, z 카메라에서 멀어짐). 아바타 정면(+Z)이 카메라를 본다고 두고
    VRM 월드(x 아바타 왼쪽, y 위, z 정면) → (x, -y, -z)로 바꾼다(X축 180° 회전, det=+1이라 거울상 아님).
  * 손 관절 번호(OpenPose hand21) ↔ VRM 본: 0 손목=Hand, 1~4 엄지=ThumbMetacarpal·ThumbProximal·ThumbDistal·끝,
    검지·중지·약지·소지 = Proximal(MCP)·Intermediate(PIP)·Distal(DIP)·끝. 끝은 Distal의 자식 노드(*_end).
  * 몸 BODY_25: 2·5 어깨 = right/leftUpperArm, 3·6 팔꿈치 = LowerArm, 4·7 손목 = Hand.

사용: python scripts/build_lift_ref_vrm.py [--vrm public/models/avatar.vrm] [--out scripts/lift_ref_avatar.json]
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from lift_2d import BONES, PALM, palm_frame  # noqa: E402  같은 정의를 그대로 쓴다

AVATAR = ROOT / 'public/models/avatar.vrm'
OUT = Path(__file__).resolve().parent / 'lift_ref_avatar.json'
# OpenPose hand21 번호 → VRM 휴머노이드 본 이름(왼/오 접두사 제외). 'tip'은 Distal 본의 자식(끝) 노드
HAND21 = {0: 'Hand',
          1: 'ThumbMetacarpal', 2: 'ThumbProximal', 3: 'ThumbDistal', 4: 'ThumbDistal:tip',
          5: 'IndexProximal', 6: 'IndexIntermediate', 7: 'IndexDistal', 8: 'IndexDistal:tip',
          9: 'MiddleProximal', 10: 'MiddleIntermediate', 11: 'MiddleDistal', 12: 'MiddleDistal:tip',
          13: 'RingProximal', 14: 'RingIntermediate', 15: 'RingDistal', 16: 'RingDistal:tip',
          17: 'LittleProximal', 18: 'LittleIntermediate', 19: 'LittleDistal', 20: 'LittleDistal:tip'}
TIPS = [8, 12, 16, 20]


def quat_to_mat(q) -> np.ndarray:
    x, y, z, w = q
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])


def read_gltf(path: Path) -> dict:
    """GLB(VRM) 앞부분의 JSON 청크만 읽는다."""
    with path.open('rb') as f:
        magic, _ver, _len = struct.unpack('<4sII', f.read(12))
        if magic != b'glTF':
            raise ValueError(f'GLB 파일이 아님: {path}')
        size, kind = struct.unpack('<I4s', f.read(8))
        if kind != b'JSON':
            raise ValueError('첫 청크가 JSON이 아님')
        return json.loads(f.read(size).decode('utf-8').strip(' \0'))


def node_world(gltf: dict):
    """노드 번호 → 월드 4x4 행렬. matrix가 있으면 그것을, 없으면 T·R·S를 쓴다(glTF 2.0 규칙)."""
    nodes = gltf['nodes']
    parent = {c: i for i, n in enumerate(nodes) for c in n.get('children', [])}
    cache: dict[int, np.ndarray] = {}

    def world(i: int) -> np.ndarray:
        if i in cache:
            return cache[i]
        n = nodes[i]
        if 'matrix' in n:
            m = np.asarray(n['matrix'], float).reshape(4, 4).T   # glTF는 열 우선
        else:
            m = np.eye(4)
            m[:3, :3] = quat_to_mat(n.get('rotation', [0, 0, 0, 1])) @ np.diag(n.get('scale', [1, 1, 1]))
            m[:3, 3] = n.get('translation', [0, 0, 0])
        cache[i] = world(parent[i]) @ m if i in parent else m
        return cache[i]
    return world


def bone_positions(gltf: dict) -> dict[str, np.ndarray]:
    """휴머노이드 본 이름 → VRM 월드 위치(m). Distal 본은 첫 자식 노드 위치를 '<본>:tip'으로 함께 저장."""
    vrm = gltf['extensions']['VRMC_vrm']
    nodes = gltf['nodes']
    world = node_world(gltf)
    out = {}
    for name, b in vrm['humanoid']['humanBones'].items():
        out[name] = world(b['node'])[:3, 3].copy()
        if name.endswith('Distal'):
            kids = nodes[b['node']].get('children', [])
            if not kids:
                raise ValueError(f'{name}에 끝 노드가 없음(끝 위치를 잴 수 없음)')
            out[name + ':tip'] = world(kids[0])[:3, 3].copy()
    return out


def to_cam(p) -> np.ndarray:
    """VRM 월드(x 아바타 왼쪽, y 위, z 정면) → 카메라 축(x 오른쪽, y 아래, z 깊이). retarget_vrm.to_avatar_axes의 역(같은 식)."""
    return np.asarray(p, float) * np.array([1.0, -1.0, -1.0])


def hand21(pos: dict, side: str) -> np.ndarray:
    """한 손 21점(OpenPose 번호 순서), 카메라 축 미터"""
    return np.array([to_cam(pos[side + HAND21[j]]) for j in range(21)])


def build(gltf: dict) -> tuple[dict, dict]:
    """반환: (lift_ref 형식 dict, 근거 수치 dict)"""
    pos = bone_positions(gltf)
    ref, why = {}, {}
    for side in ('left', 'right'):
        h3 = hand21(pos, side)                     # 카메라 축, 미터
        R = palm_frame(h3)                         # 열: 손가락 방향 x, 옆 y, 법선 n (lift_2d와 같은 함수)
        loc = (h3 - h3[0]) @ R                     # 손바닥 좌표(손목 원점)
        # flex_sign: 손가락이 굽을 때 끝이 손바닥 법선의 +/- 어느 쪽으로 가는지 = 손바닥(바닥면)이 법선 어느 쪽인지.
        # VRM 1.0 T-포즈 규약은 손바닥이 아래(VRM 월드 -Y)를 본다. 카메라 축에서 아래는 +y.
        palm_dir = to_cam([0.0, -1.0, 0.0])
        n = R[:, 2]
        cue_palm = float(n @ palm_dir)
        # 보조 단서 1: 엄지 CMC는 해부학적으로 손바닥 쪽(평면보다 앞)에 있다
        cue_thumb = float(loc[1, 2])
        # 보조 단서 2: 기본자세에서 살짝 굽은 손가락 끝의 법선 성분(0에 가까우면 판단 근거 약함)
        cue_tips = float(np.median(loc[TIPS, 2]))
        flex = float(np.sign(cue_palm)) or 1.0
        ref[side] = {
            'palm_local': loc[PALM].tolist(),
            'thumb_cmc_local': loc[1].tolist(),
            'bone_len': {f'{a}-{b}': float(np.linalg.norm(h3[b] - h3[a])) for a, b in BONES},
            'hand_len_m': float(np.linalg.norm(loc[9])),
            'flex_sign': flex,
        }
        why[side] = {'normal_dot_palm_down': round(cue_palm, 4), 'thumb_cmc_normal_m': round(cue_thumb, 4),
                     'tips_normal_median_m': round(cue_tips, 4),
                     'agree': bool(np.sign(cue_thumb) == flex), 'tips_agree': bool(np.sign(cue_tips) == flex)}
    sh = {s: to_cam(pos[f'{s}UpperArm']) for s in ('left', 'right')}
    el = {s: to_cam(pos[f'{s}LowerArm']) for s in ('left', 'right')}
    wr = {s: to_cam(pos[f'{s}Hand']) for s in ('left', 'right')}
    sw = float(np.linalg.norm(sh['right'] - sh['left']))
    ref['body'] = {'shoulder_m': sw,
                   'upper_r': float(np.linalg.norm(el['right'] - sh['right']) / sw),
                   'fore_r': float(np.linalg.norm(wr['right'] - el['right']) / sw),
                   'upper_l': float(np.linalg.norm(el['left'] - sh['left']) / sw),
                   'fore_l': float(np.linalg.norm(wr['left'] - el['left']) / sw)}
    return ref, why


def rounded(v, nd=6):
    """보기 좋게 소수 6자리(마이크로미터)로 자른다. -0.0은 0.0으로"""
    if isinstance(v, float):
        return round(v, nd) + 0.0
    if isinstance(v, dict):
        return {k: rounded(x, nd) for k, x in v.items()}
    if isinstance(v, list):
        return [rounded(x, nd) for x in v]
    return v


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--vrm', default=str(AVATAR))
    ap.add_argument('--out', default=str(OUT))
    a = ap.parse_args(argv)
    gltf = read_gltf(Path(a.vrm))
    ref, why = build(gltf)
    meta = gltf['extensions']['VRMC_vrm']['meta']
    ref['note'] = (f"public/models/avatar.vrm(pixiv VRM 1.0 샘플 '{meta.get('name')}', {meta.get('licenseUrl')}) "
                   'T-포즈 본 위치에서 scripts/build_lift_ref_vrm.py로 잰 값. 아바타에서 잰 값만 들어 있다.')
    ref['flex_sign_basis'] = ('VRM 1.0 T-포즈는 손바닥이 아래(-Y)를 본다. palm_frame 법선 n과 아래 방향의 내적 부호. '
                              '보조 단서(엄지 CMC가 손바닥 쪽인지)와 일치 여부는 flex_sign_check에 기록')
    ref['flex_sign_check'] = why
    Path(a.out).write_text(json.dumps(rounded(ref), ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print('저장:', a.out)
    for s in ('left', 'right'):
        print(s, 'flex_sign', ref[s]['flex_sign'], why[s])
    return 0


if __name__ == '__main__':
    sys.exit(main())
