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
LIP_OUTER = (0, 17)          # 입술 바깥 가운데 위·아래(바깥 높이 − 안쪽 틈 = 입술 두께. 입을 내밀면 두꺼워 보임)
MOUTH_CORNERS = (61, 291)
EYE_CORNERS_R = (33, 133)    # 오른 눈 바깥·안쪽 끝(아래 눈꺼풀 높이의 기준선)
# 채널 순서는 앞 6개를 바꾸지 않는다(앱이 앞 6개 이름으로 단어 표정 트랙을 알아봄). 뒤 2개는 12-09 추가
CHANNELS = ['browDown', 'browUp', 'squint', 'aa', 'ee', 'ou', 'browSad', 'pout']

# 기준 대비 이만큼 변하면 가중치 1. cap은 최대 가중치(얼굴이 과하게 바뀌지 않게)
FULL = {'browDown': 0.20, 'browUp': 0.15, 'squint': 0.75, 'aa': 0.30, 'ee': 0.30, 'ou': 0.20, 'browSad': 0.20, 'pout': 0.30}
CAP = {'browDown': 1.0, 'browUp': 1.0, 'squint': 0.6, 'aa': 0.6, 'ee': 0.5, 'ou': 0.5, 'browSad': 0.7, 'pout': 1.0}
NOISE = 0.03  # 기준 대비 3% 미만 변화는 0(가만히 있는 얼굴이 떨리지 않게)
# 채널별 무시 구간(이 값까지는 0, 그 위부터 FULL까지 0→1). 수어 단어에서 표정이 아닌 움직임이 만드는 값을 뺀다.
#  - squint 0.25: 손을 내려다볼 때 아래 눈꺼풀이 조금(여기 8472: 기준 대비 최대 −20%) 올라가 보인다
#  - browUp 0.06: 손을 내려다볼 때 눈썹~눈 거리가 4~5% 늘어난다(여기 8472)
#  - pout 0.10: 입을 조금 벌리고 말할 때 입술 두께가 7%쯤 변한다(여기 8472)
DEADZONE = {'squint': 0.25, 'browUp': 0.06, 'pout': 0.10}

# 단어별 표정 모양 조정. 사전 영상 수치의 방향(언제 찡그리는지)은 그대로 두고, 아바타 모프로 옮길 때의 세기·모양만 바꾼다.
# 2026-12-09 사용자가 아바타 얼굴을 보고 준 의견과, 같은 날 모프 조합을 얼굴 확대 화면·사전 영상 같은 순간의 얼굴과 비교한 결과로
# 정한 근사값이다(사전 영상 얼굴은 비교할 때만 보고 저장하지 않음).
#  - 아프다: "눈은 좋은데 눈썹이 살짝 더 찡그려야" → 눈썹 내림에 아픈 눈썹(안쪽이 올라가며 모임, Fcl_BRW_Sorrow)을 더함
#  - 기다리다: "너무 찡그리면 화나 보임" → 사전 영상의 눈썹 내림(기준 대비 −16%)은 화나다(−21%)와 비슷해 그대로 옮기면
#    Fcl_BRW_Angry 0.9가 되어 화난 얼굴이 된다. 눈썹 내림 세기를 0.45배로 줄여 집중한 얼굴 정도로 둔다
#    눈은 "좋다"고 해서 아래 눈꺼풀로 바꾼 뒤에도 예전 세기(0.57)에 가깝게 1.25배
#  - 화나다: 사전 영상은 입을 다문 채 입술이 두꺼워짐(기준 대비 +27%) = 입을 내밂(사용자가 준 사전 영상 사진과 같음).
#    입술 두께 값은 손이 입 가까이 오거나 입을 조금 움직이는 단어(반대 0.9, 어떻게 1.0, 좋다 0.85)에서도 크게 나와
#    단어마다 따로 켠다(pout: True). 지금은 화나다만 켠다
WORD_STYLE = {
    '5621': {'browSad_from_browDown': 0.9, 'gain': {'squint': 1.25}},
    # 기다리다 사전 영상(2.2초)을 보면 손을 턱 밑에 댄 채 입술을 꾹 다물어 입꼬리가 내려가 있다. 좌표로도 입술 두께가
    # 기준 대비 −17%(입술을 눌러 얇아짐)라, 입을 다문 모양(pout 채널, Fcl_MTH_Angry)을 입술이 얇아지는 쪽으로도 켠다(press)
    '7336': {'press': True, 'gain': {'browDown': 0.45, 'pout': 1.0}},
    # 화나다 사진(사용자 제공): 눈썹은 "살짝" 모이고 눈은 "살짝" 가늘다 → 눈썹 내림 0.7배, 눈 가늘게는 아래 눈꺼풀 변화가 없어
    # (기준 대비 0~−8%) 눈 벌림(위·아래 눈꺼풀 사이, 기준 대비 −12~−18%)으로 잰다
    # 놀라다: 사전 영상에서 놀람은 두 손을 펴는 순간(2.0~2.5초) 입을 크게 벌리는 것으로 보인다(입 벌림 0.55).
    # 같은 구간 눈썹 높이는 기준 대비 약 −10%로 재지지만, 같은 순간 영상 얼굴에서는 찡그림으로 보이지 않고, 아바타에
    # Fcl_BRW_Angry로 옮기면 입을 벌린 채 화난 얼굴이 된다. 그래서 놀라다는 눈썹 내림을 쓰지 않는다
    '2336': {'gain': {'browDown': 0.0}},
    '1086': {'pout': True, 'squint_open': 1.0, 'gain': {'pout': 1.4, 'browDown': 0.85}},
    # 피곤: 12-09 오전 방식(눈 가늘게 = 눈 벌림 전체, 무시 구간 없음)으로 만든 얼굴을 사용자가 보고 괜찮다고 했다.
    # 새 방식으로 바꾸면 눈썹 올림·눈 가늘게가 0이 되어 확인받은 얼굴과 달라지므로, 이 단어만 예전 계산을 그대로 쓴다
    '12438': {'legacy_eye': True},
}
# legacy_eye 단어의 예전 계산값(12-09 오전): 눈 가늘게 = 눈 벌림 변화 ÷ 0.60, 눈썹 올림은 무시 구간 없이 3%부터
LEGACY_FULL_SQUINT = 0.60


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
    # 아래 눈꺼풀 높이: 오른 눈 아래 눈꺼풀(145)이 두 눈 끝을 잇는 선에서 얼마나 아래에 있는지(화면 2D).
    # 눈을 찡그리면(아픔·화남) 아래 눈꺼풀이 올라가 값이 줄고, 손을 내려다볼 때는 위 눈꺼풀만 내려와 거의 그대로다
    c0, c1 = p[EYE_CORNERS_R[0]], p[EYE_CORNERS_R[1]]
    u = (c1 - c0)[:2] / max(np.linalg.norm((c1 - c0)[:2]), 1e-6)
    q = (p[LID_RIGHT[1]] - c0)[:2]
    lower = abs(float(u[0] * q[1] - u[1] * q[0])) / io
    return {'brow': float(brow), 'pinch': d(BROW_INNER), 'eye': (d(LID_RIGHT) + d(LID_LEFT)) / 2,
            'mouth': d(LIP_INNER), 'width': d(MOUTH_CORNERS), 'lower': lower, 'lip': d(LIP_OUTER) - d(LIP_INNER)}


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
    # 그 프레임의 눈썹 높이·안쪽 끝 거리·아래 눈꺼풀은 직전(처음이면 기준) 값을 이어 쓴다
    closed = s['eye'] < base['eye'] * 0.5
    for k in ('brow', 'pinch', 'lower'):
        prev = base[k]
        for i in range(len(s[k])):
            if closed[i]:
                s[k][i] = prev
            else:
                prev = s[k][i]
    blink_k = max(1, int(round(0.25 * fps)) | 1)   # 0.25초보다 짧은 눈 깜빡임은 빼고 오래 가늘게 뜬 것만 남김
    s['eye'] = _median_filter(s['eye'], blink_k)
    s['lower'] = _median_filter(s['lower'], blink_k)
    rel = lambda k: (s[k] - base[k]) / max(abs(base[k]), 1e-6)
    brow_r, pinch_r, width_r, lower_r, lip_r, eye_r = rel('brow'), rel('pinch'), rel('width'), rel('lower'), rel('lip'), rel('eye')
    mouth_abs = s['mouth'] - base['mouth']             # 기준이 거의 0이라 비율이 아니라 눈 사이 거리 대비 값
    raw = {
        'browDown': np.maximum(-brow_r, -pinch_r * 2.0),  # 눈썹이 내려가거나 안쪽 끝이 모이면 찌푸림
        'browUp': brow_r,
        # 눈 가늘게 = 아래 눈꺼풀이 올라감. 예전(12-09 오전)에는 눈 벌림 전체를 썼는데, 손을 내려다볼 때 위 눈꺼풀이 내려와
        # 표정 없는 단어(여기 8472)도 −50~−70%가 되어 0.6이 나왔다. 그때 아래 눈꺼풀은 −20% 안쪽이라 이것으로 바꿈
        'squint': -lower_r,
        'aa': mouth_abs,
        'ee': width_r,
        'ou': -width_r,
        'browSad': np.zeros_like(brow_r),
        'pout': np.where(mouth_abs < 0.03, lip_r, 0.0),   # 입을 다문 채 입술이 두꺼워짐 = 입을 내밂
    }
    style = WORD_STYLE.get(str(vid), {})
    if style.get('press'):
        raw['pout'] = np.where(mouth_abs < 0.03, -lip_r, 0.0)
    elif not style.get('pout'):
        raw['pout'] = np.zeros_like(lip_r)
    sm = max(1, int(round(0.1 * fps)))
    out = {}
    for ch in CHANNELS:
        x = _smooth(raw[ch], sm)
        dz = DEADZONE.get(ch, NOISE)
        x = np.where(x < dz, 0.0, (x - dz) * FULL[ch] / max(FULL[ch] - dz, 1e-6)) if ch in DEADZONE else np.where(x < NOISE, 0.0, x)
        out[ch] = np.clip(x / FULL[ch] * style.get('gain', {}).get(ch, 1.0), 0, 1) * CAP[ch]
    if style.get('legacy_eye'):
        out['browUp'] = np.clip(np.where((b := _smooth(raw['browUp'], sm)) < NOISE, 0.0, b) / FULL['browUp'], 0, 1) * CAP['browUp']
        out['squint'] = np.clip(np.where((e := _smooth(-eye_r, sm)) < NOISE, 0.0, e) / LEGACY_FULL_SQUINT, 0, 1) * CAP['squint']
    if style.get('squint_open'):
        so = np.where(-eye_r < 0.08, 0.0, -eye_r - 0.08) / 0.30 * style['squint_open']
        out['squint'] = np.maximum(out['squint'], np.clip(_smooth(so, sm), 0, 1) * 0.3)  # "살짝"이라 최대 0.3
    if 'browSad_from_browDown' in style:
        out['browSad'] = np.clip(out['browDown'] * style['browSad_from_browDown'], 0, CAP['browSad'])
    if out['pout'].max() > 0:   # 입을 내밀거나 다물면 입꼬리가 넓어진 값(ee)은 입을 옆으로 당긴 것이 아니므로 줄인다
        out['ee'] = out['ee'] * (1 - out['pout'])
    if style.get('pout'):       # 입을 내밀 때는 입술도 둥글게 모은다(화나다 얼굴 확대 화면에서 Fcl_MTH_Angry만 쓰면 입이 덜 나와 보임)
        out['ou'] = np.maximum(out['ou'], out['pout'] * 0.4)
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
