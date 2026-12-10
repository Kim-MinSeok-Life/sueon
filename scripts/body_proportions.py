#!/usr/bin/env python3
"""영상 한 편(수어자 한 명)에서 그 사람의 팔 비율(위팔·아래팔 길이 / 어깨폭)을 영상만으로 추정한다.

AI 모델이 아니라 기하 계산이다. 고정된 '사람 평균값'은 쓰지 않는다.
쓰는 사실은 두 가지뿐이다.
1. 정면 카메라에 비친 뼈의 화면 길이(2D)는 실제 길이보다 길어질 수 없다(카메라 쪽·반대쪽으로 기울면 짧아짐).
   그러므로 영상 전체에서 화면 길이의 높은 분위수(기본 95%)는 실제 길이의 '아래 한계'에 가깝다.
   그 뼈가 영상 안에서 한 번이라도 화면과 거의 나란했다면 실제 길이와 거의 같다.
2. 어깨폭도 몸이 돌면(좌우로 비틀면) 화면에서 짧아진다. 그래서 프레임마다의 어깨폭으로 나누지 않고,
   영상 전체 어깨폭의 높은 분위수(기본 90%)를 '돌지 않았을 때 어깨폭'으로 보고 한 값으로 나눈다.
   어깨폭이 그 값의 85%보다 짧은 프레임은 '몸이 돈 프레임'으로 세어 보고만 한다.

후보
- a: 화면 길이 높은 분위수 / 어깨폭(위 1·2). 아래 한계. 짧은 영상에서 팔이 끝내 화면과 나란하지 않으면 실제보다 작다.
- b: MediaPipe pose_world(미터 3D) 뼈 길이 / 같은 프레임 3D 어깨폭의 중앙값. 몸이 돌아도 영향이 적지만
  깊이가 MediaPipe 모델 추정이다. 국립국어원 사전 영상 720편에서 b의 위팔은 오른쪽 중앙값 0.98, 왼쪽 0.69로
  같은 사람의 좌우가 30% 넘게 달라(몸 치수로는 있을 수 없는 차이) 몸 치수로 믿기 어렵다고 보고 참고값으로만 낸다.
- 최종(기본 combine='a'): a. 좌우 대칭(symmetric=True)이면 뼈마다 두 팔의 a 중 큰 값을 쓴다
  (같은 길이의 아래 한계를 두 번 관측한 것으로 보고, 거의 쓰지 않아 끝내 기울어 있던 팔의 값을 다른 팔이 보완).
  한쪽 팔이 min_frames보다 적게 보이면 보이는 팔 값만 쓴다(그 팔 값이 없을 때만 다른 팔 값을 빌린다 = 대칭 가정, 결과에 표시).
- combine='max'는 max(a, b)(a를 아래 한계로 둔 b), 'b'는 b만(비교용).

카메라 방향(수어 → 한국어 인식)에서도 같은 함수를 쓸 수 있도록 입력은 프레임 배열로만 받는다.
"""
from __future__ import annotations

import numpy as np

# 입력 점 순서(6점): 오른 어깨·팔꿈치·손목, 왼 어깨·팔꿈치·손목 (수어자 기준 좌우)
R_SHO, R_ELB, R_WRI, L_SHO, L_ELB, L_WRI = range(6)
SIDES = {'right': (R_SHO, R_ELB, R_WRI), 'left': (L_SHO, L_ELB, L_WRI)}
# MediaPipe Pose 33점 번호 → 위 6점 (12 오른 어깨, 14 오른 팔꿈치, 16 오른 손목, 11·13·15 왼쪽)
MP_POSE_6 = [12, 14, 16, 11, 13, 15]


def _pct(x, q):
    x = np.asarray(x, float)
    x = x[np.isfinite(x)]
    return float(np.percentile(x, q)) if len(x) else float('nan')


def _seg_len(p, a, b):
    return np.linalg.norm(p[:, b] - p[:, a], axis=-1)


def estimate_proportions(pts2d, conf=None, world=None, *, seg_pct: float = 95.0, shoulder_pct: float = 90.0,
                         min_conf: float = 0.5, rotated_ratio: float = 0.85, combine: str = 'a',
                         symmetric: bool = True, min_frames: int = 15,
                         hand2d: dict | None = None) -> dict:
    """수어자 한 명의 팔 비율을 영상(프레임 배열)만으로 추정한다.

    인자
    - pts2d: (T, 6, 2) 화면 좌표. 순서는 오른 어깨·팔꿈치·손목, 왼 어깨·팔꿈치·손목.
      가로·세로 축척이 같아야 한다(정규화 좌표면 x에 영상 너비, y에 높이를 곱한 픽셀).
    - conf: (T, 6) 점 신뢰도(MediaPipe 가시도). None이면 모두 1. min_conf보다 낮은 점이 낀 뼈는 그 프레임에서 뺀다.
    - world: (T, 6, 3) MediaPipe pose_world 같은 미터 3D(같은 순서). 없으면 후보 b 없이 a만 쓴다.
    - seg_pct: 후보 a의 뼈 화면 길이 분위수(%). shoulder_pct: 어깨폭 분위수(%).
    - combine: 'a'(기본), 'max'(max(a, b)), 'b'(b만, 없으면 a). 고른 까닭은 모듈 설명 참고.
    - symmetric: 뼈마다 두 팔 값 중 큰 값을 최종으로(아래 한계를 두 번 관측). min_frames: 한 팔 값을 쓰는 최소 유효 프레임 수.
    - hand2d: {'right'|'left': (T, 21, 2)} 손 21점 화면 좌표(없는 프레임은 NaN). 주면 손 길이(손목→중지 뿌리)
      / 아래팔 비율도 참고값으로 낸다(lift_2d는 손 크기를 손바닥 모양으로 프레임마다 맞추므로 복원에는 안 씀).

    반환(dict)
    - shoulder_px: 돌지 않았을 때 어깨폭(화면 단위), rotated_frames_pct: 몸이 돈 것으로 본 프레임 비율(%)
    - right/left: {'upper', 'fore'(최종 비율, 어깨폭=1), 'side_only': {'upper', 'fore'}(대칭 처리 전 그 팔 값),
      'valid_frames': {'upper', 'fore'}, 'borrowed': [다른 팔 값을 빌린 뼈 이름], 'cand': {'a_upper', 'a_fore', 'b_upper', 'b_fore',
      'median2d_upper', 'median2d_fore'}, 'clip_frames_pct': {'upper', 'fore'}(최종 길이보다 화면 길이가 긴 프레임 비율 →
      그 프레임은 깊이 0으로 잘림), 'hand_over_fore'(hand2d를 준 경우)}
    - n_frames, combine
    """
    p = np.asarray(pts2d, float)
    T = p.shape[0]
    c = np.ones((T, 6)) if conf is None else np.asarray(conf, float)
    ok = c >= min_conf
    sw = _seg_len(p, R_SHO, L_SHO)
    sw_ok = ok[:, R_SHO] & ok[:, L_SHO]
    if not sw_ok.any():
        raise ValueError('어깨 두 점이 함께 보이는 프레임이 없음')
    S = _pct(sw[sw_ok], shoulder_pct)
    out = {'shoulder_px': S, 'rotated_frames_pct': round(100 * float((sw[sw_ok] < rotated_ratio * S).mean()), 1),
           'n_frames': T, 'combine': combine}
    W = None
    if world is not None:
        W = np.asarray(world, float)
        wsw = _seg_len(W, R_SHO, L_SHO)
    l2s = {}
    for side, (sh, el, wr) in SIDES.items():
        res, cand, nvalid = {}, {}, {}
        for name, (a, b) in (('upper', (sh, el)), ('fore', (el, wr))):
            m = ok[:, a] & ok[:, b] & np.isfinite(p[:, a, 0]) & np.isfinite(p[:, b, 0])
            l2 = _seg_len(p, a, b)[m] / S
            l2s[(side, name)] = l2
            nvalid[name] = int(m.sum())
            ca = _pct(l2, seg_pct) if m.sum() >= min_frames else float('nan')
            cand[f'a_{name}'] = ca
            cand[f'median2d_{name}'] = _pct(l2, 50)
            cb = float('nan')
            if W is not None:
                r = _seg_len(W, a, b) / np.where(wsw > 1e-9, wsw, np.nan)
                cb = _pct(r[m] if m.any() else r, 50)
            cand[f'b_{name}'] = cb
            if combine == 'b' and np.isfinite(cb):
                v = cb
            elif combine == 'max' and np.isfinite(cb):
                v = max(ca, cb) if np.isfinite(ca) else cb
            else:
                v = ca
            res[name] = v
        res['side_only'] = {n: res[n] for n in ('upper', 'fore')}
        res['valid_frames'] = nvalid
        res['cand'] = cand
        res['borrowed'] = []
        out[side] = res
    for name in ('upper', 'fore'):
        vals = [out[s][name] for s in SIDES]
        fin = [v for v in vals if np.isfinite(v)]
        if not fin:
            raise ValueError(f'두 팔 모두 {name} 길이를 잴 프레임이 부족함(min_frames={min_frames})')
        for side in SIDES:
            if symmetric:
                out[side][name] = max(fin)
            elif not np.isfinite(out[side][name]):
                out[side][name] = fin[0]
            if not np.isfinite(out[side]['side_only'][name]):
                out[side]['borrowed'].append(name)
    for side in SIDES:
        # 최종 길이보다 화면 길이가 긴 프레임 → lift에서 깊이 0으로 잘리는 프레임 비율
        out[side]['clip_frames_pct'] = {n: (round(100 * float((l2s[(side, n)] > out[side][n]).mean()), 1)
                                            if len(l2s[(side, n)]) else float('nan')) for n in ('upper', 'fore')}
        if hand2d is not None and side in hand2d:
            h = np.asarray(hand2d[side], float)
            hl = np.linalg.norm(h[:, 9] - h[:, 0], axis=-1) / S
            out[side]['hand_over_fore'] = _pct(hl, seg_pct) / out[side]['fore']
    return out


def split_stability(pts2d, conf=None, world=None, **kw) -> dict:
    """앞 절반·뒤 절반을 따로 추정해 차이를 본다(값이 영상 길이·내용에 얼마나 흔들리는지).
    반환: {'first': 추정, 'second': 추정, 'diff': {side_name: 뒤−앞 (최종 비율 차)}}"""
    p = np.asarray(pts2d, float)
    h = len(p) // 2
    sl = lambda x, s: None if x is None else np.asarray(x)[s]
    hand = kw.pop('hand2d', None)
    kw['min_frames'] = max(5, kw.get('min_frames', 15) // 2)   # 절반 길이라 최소 프레임 수도 절반
    est = []
    for s in (slice(0, h), slice(h, None)):
        hk = {k: np.asarray(v)[s] for k, v in hand.items()} if hand else None
        try:
            est.append(estimate_proportions(p[s], sl(conf, s), sl(world, s), hand2d=hk, **kw))
        except ValueError:   # 그 절반에 팔이 거의 안 보임 → 비교 불가(NaN)
            est.append(None)
    nan = float('nan')
    diff = {f'{side}_{n}': (round(est[1][side][n] - est[0][side][n], 4) if est[0] and est[1] else nan)
            for side in SIDES for n in ('upper', 'fore')}
    return {'first': est[0], 'second': est[1], 'diff': diff}


def from_mediapipe(lm: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict]:
    """nikl_data/extract_mp.py 형식(MediaPipe Holistic 프레임 목록) → estimate_proportions 입력.
    pose가 없는 프레임은 NaN·신뢰도 0으로 둔다. 반환: (pts2d 픽셀, conf, world 미터, hand2d 픽셀)"""
    Wd, Hd = lm['width'], lm['height']
    T = len(lm['frames'])
    p2, cf, w3 = np.full((T, 6, 2), np.nan), np.zeros((T, 6)), np.full((T, 6, 3), np.nan)
    hands = {'right': np.full((T, 21, 2), np.nan), 'left': np.full((T, 21, 2), np.nan)}
    for i, f in enumerate(lm['frames']):
        if f.get('pose') is not None:
            a = np.asarray(f['pose'], float)[MP_POSE_6]
            p2[i] = a[:, :2] * [Wd, Hd]
            cf[i] = a[:, 3]
        if f.get('pose_world') is not None:
            w3[i] = np.asarray(f['pose_world'], float)[MP_POSE_6, :3]
        for side, k in (('right', 'rh'), ('left', 'lh')):
            if f.get(k) is not None:
                hands[side][i] = np.asarray(f[k], float)[:, :2] * [Wd, Hd]
    return p2, cf, w3, hands


def body_ref(est: dict, base_body: dict) -> dict:
    """추정 결과를 lift_2d 기준값 ref['body'] 모양으로 바꾼다. shoulder_m(미터 축척)은 base_body 값을 그대로 둔다
    (retarget_vrm은 어깨폭 비율로 전체 축척을 맞추므로 미터 절대값은 결과에 영향이 거의 없다)."""
    b = dict(base_body)
    b.update({'upper_r': est['right']['upper'], 'fore_r': est['right']['fore'],
              'upper_l': est['left']['upper'], 'fore_l': est['left']['fore']})
    return b
