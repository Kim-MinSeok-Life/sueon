"""국립국어원 한국수어사전 영상의 얼굴 좌표(MediaPipe 얼굴 478점)에서 프레임마다 표정 비율값을 뽑아
아바타 표정 가중치(0~1) 트랙으로 만든다.

- 수어자 얼굴 점·영상은 저장하지 않는다. 남기는 것은 프레임마다 표정 숫자 몇 개(0~1)뿐이고, 이 숫자로 얼굴을 되살릴 수 없다.
- 기준 얼굴 = 손을 내리고 있는 앞부분(손목이 기준선 아래인 첫 프레임들)의 가운데값. 사람마다 얼굴이 달라 절대값이 아니라 기준 대비로 본다.
- 거리는 3D(x·z는 화면 너비, y는 화면 높이로 픽셀 단위로 바꿈)로 재고 두 눈 바깥 끝(33·263) 거리로 나눈다.
  고개를 숙이거나 들 때 2D 눈썹~눈 거리가 줄어드는 것을 줄이려고 눈썹 높이는 얼굴 위아래 축(눈 가운데→윗입술 13번 반대쪽)에 투영한다.
- 점 번호: MediaPipe face_mesh_connections.py(The MediaPipe Authors, 2021)의 눈썹·눈·입술 목록,
  https://github.com/google-ai-edge/mediapipe/blob/master/mediapipe/python/solutions/face_mesh_connections.py
  눈썹·눈 점은 앱 카메라 쪽(src/lib/signRecognition/face.ts)과 같다.
- 가중치로 바꾸는 기준(최대 변화량)은 사전 영상 6단어를 보고 정한 근사값이다. 수어로 맞는 표정인지는 사람이 확인한다.

사용: python scripts/face_track.py --landmarks <좌표 폴더> --ids 5621,7336 [--src public/motions/sueon_dict] [--out public/motions/_trial/face]
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

BROW_RIGHT = [105, 66, 52, 65]
BROW_LEFT = [334, 296, 282, 295]
EYE_RIGHT = [33, 133]
EYE_LEFT = [263, 362]
BROW_INNER = (55, 285)       # 두 눈썹 안쪽 끝(찌푸리면 가까워짐)
LID_RIGHT = (159, 145)       # 오른 눈 위·아래 눈꺼풀
LID_LEFT = (386, 374)
LIP_INNER = (13, 14)         # 입술 안쪽 가운데 위·아래
MOUTH_CORNERS = (61, 291)
CHANNELS = ['browDown', 'browUp', 'squint', 'aa', 'ee', 'ou']

# 기준 대비 이만큼 변하면 가중치 1(위 표 아래 주석 참고). cap은 최대 가중치(얼굴이 과하게 바뀌지 않게)
FULL = {'browDown': 0.20, 'browUp': 0.15, 'squint': 0.60, 'aa': 0.30, 'ee': 0.30, 'ou': 0.20}
CAP = {'browDown': 1.0, 'browUp': 1.0, 'squint': 0.6, 'aa': 0.6, 'ee': 0.5, 'ou': 0.5}
NOISE = 0.03  # 기준 대비 3% 미만 변화는 0(가만히 있는 얼굴이 떨리지 않게)


def _pts(face, W, H):
    a = np.asarray(face, float)[:, :3]
    return np.stack([a[:, 0] * W, a[:, 1] * H, a[:, 2] * W], axis=1)


def face_metrics(face, W, H) -> dict | None:
    """한 프레임의 표정 비율값. 얼굴 점이 모자라면 None"""
    if not face or len(face) < 468:
        return None
    p = _pts(face, W, H)
    eR, eL = p[EYE_RIGHT].mean(0), p[EYE_LEFT].mean(0)
    io = float(np.linalg.norm(eR - eL))
    if io <= 1e-6:
        return None
    eye_c = (eR + eL) / 2
    down = p[LIP_INNER[0]] - eye_c                       # 얼굴 아래쪽(눈 → 윗입술)
    across = (eL - eR) / io
    down = down - np.dot(down, across) * across
    down /= max(np.linalg.norm(down), 1e-6)
    brow = (np.dot(eR - p[BROW_RIGHT].mean(0), down) + np.dot(eL - p[BROW_LEFT].mean(0), down)) / 2 / io
    d = lambda ij: float(np.linalg.norm(p[ij[0]] - p[ij[1]])) / io
    return {'brow': float(brow), 'pinch': d(BROW_INNER), 'eye': (d(LID_RIGHT) + d(LID_LEFT)) / 2,
            'mouth': d(LIP_INNER), 'width': d(MOUTH_CORNERS)}


def _rest_frames(frames, fps) -> list[int]:
    """손을 내리고 있던 앞부분: 두 손목(몸 15·16)이 어깨-엉덩이 사이 아래쪽 1/3보다 아래인 첫 프레임들(최대 0.5초)"""
    out = []
    for i, f in enumerate(frames):
        pose = f.get('pose')
        if not pose:
            break
        sh = (pose[11][1] + pose[12][1]) / 2
        hip = (pose[23][1] + pose[24][1]) / 2
        line = sh + (hip - sh) * 0.67
        if pose[15][1] < line or pose[16][1] < line:
            break
        out.append(i)
        if len(out) >= int(0.5 * fps):
            break
    return out


def _median_filter(x: np.ndarray, k: int) -> np.ndarray:
    if k <= 1:
        return x
    h = k // 2
    pad = np.pad(x, h, mode='edge')
    return np.array([np.median(pad[i:i + k]) for i in range(len(x))])


def _smooth(x: np.ndarray, k: int) -> np.ndarray:
    if k <= 1:
        return x
    pad = np.pad(x, k // 2, mode='edge')
    return np.convolve(pad, np.ones(k) / k, mode='valid')[:len(x)]


def face_track(lm: dict, frame0: int, frame1: int, vid: str, date: str) -> dict | None:
    """좌표 파일 lm의 frame0~frame1(포함) 구간 얼굴 표정 트랙. 클립 시간 0 = frame0. 기준 얼굴을 못 정하면 None"""
    fps = float(lm['fps'])
    W, H = float(lm.get('width', 1)), float(lm.get('height', 1))
    frames = lm['frames']
    m = [face_metrics(f.get('face'), W, H) for f in frames]
    rest = [i for i in _rest_frames(frames, fps) if m[i]]
    if len(rest) < 3:
        rest = [i for i in range(min(len(m), int(0.3 * fps))) if m[i]]
    if len(rest) < 3:
        return None
    base = {k: float(np.median([m[i][k] for i in rest])) for k in m[rest[0]]}
    # 얼굴을 못 찾은 프레임은 앞 값(처음이면 기준)을 이어 쓴다
    series = {k: [] for k in base}
    last = base
    for v in m:
        last = v or last
        for k in base:
            series[k].append(last[k])
    s = {k: np.asarray(v) for k, v in series.items()}
    # 눈을 감은 프레임(눈 벌림이 기준의 절반 미만)은 MediaPipe 눈썹 점이 같이 끌려 내려가 찡그림처럼 재진다.
    # 그 프레임의 눈썹 높이·안쪽 끝 거리는 직전(처음이면 기준) 값을 이어 쓴다
    closed = s['eye'] < base['eye'] * 0.5
    for k in ('brow', 'pinch'):
        prev = base[k]
        for i in range(len(s[k])):
            if closed[i]:
                s[k][i] = prev
            else:
                prev = s[k][i]
    blink_k = max(1, int(round(0.25 * fps)) | 1)   # 0.25초보다 짧은 눈 깜빡임은 빼고 오래 가늘게 뜬 것만 남김
    s['eye'] = _median_filter(s['eye'], blink_k)
    rel = lambda k: (s[k] - base[k]) / max(abs(base[k]), 1e-6)
    brow_r, pinch_r, eye_r, width_r = rel('brow'), rel('pinch'), rel('eye'), rel('width')
    mouth_abs = s['mouth'] - base['mouth']             # 기준이 거의 0이라 비율이 아니라 눈 사이 거리 대비 값
    raw = {
        'browDown': np.maximum(-brow_r, -pinch_r * 2.0),  # 눈썹이 내려가거나 안쪽 끝이 모이면 찌푸림
        'browUp': brow_r,
        'squint': -eye_r,
        'aa': mouth_abs,
        'ee': width_r,
        'ou': -width_r,
    }
    sm = max(1, int(round(0.1 * fps)))
    out = {}
    for ch in CHANNELS:
        x = _smooth(raw[ch], sm)
        x = np.where(x < NOISE, 0.0, x)
        out[ch] = np.clip(x / FULL[ch], 0, 1) * CAP[ch]
    rows = [[round(float(out[ch][i]), 3) for ch in CHANNELS] for i in range(frame0, min(frame1, len(frames) - 1) + 1)]
    return {'fps': fps, 'channels': CHANNELS, 'frames': rows,
            'source': f'국립국어원 한국수어사전 영상 {vid}({date} 확인)의 얼굴 좌표에서 뽑은 표정 비율값'
                      '(scripts/face_track.py). 수어자 얼굴 점·영상은 저장하지 않음'}


def summarize(track: dict) -> dict:
    a = np.asarray(track['frames'])
    return {ch: round(float(a[:, i].max()), 2) for i, ch in enumerate(track['channels'])}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--landmarks', required=True)
    ap.add_argument('--ids', required=True)
    ap.add_argument('--src', default='public/motions/sueon_dict')
    ap.add_argument('--out', default='public/motions/_trial/face')
    ap.add_argument('--date', default='2026-12')
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for vid in args.ids.split(','):
        lm = json.loads((Path(args.landmarks) / f'{vid}.json').read_text(encoding='utf-8'))
        clip = json.loads((Path(args.src) / f'{vid}.json').read_text(encoding='utf-8'))
        f0, f1 = clip['retarget']['source_frames']
        tr = face_track(lm, f0, f1, vid, args.date)
        if tr is None:
            print(vid, '기준 얼굴 없음')
            continue
        clip['face'] = tr
        (out / f'{vid}.json').write_text(json.dumps(clip, ensure_ascii=False), encoding='utf-8')
        print(vid, clip['retarget'].get('gloss'), len(tr['frames']), summarize(tr))


if __name__ == '__main__':
    main()
