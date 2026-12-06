"""
카메라 수어 인식 특징 계산(Python판). src/lib/signRecognition/features.ts와 같은 식이다.

예전에는 이 파일에서 촬영 영상으로 단어 견본(public/signs/ksl/templates.json)을 만들었지만,
그 촬영 자료를 쓰지 않게 되어 견본 만들기 부분은 지웠다. 지금 카메라 단어 견본 데이터는 없다.
남은 특징 계산은 시험 자료 만들기(scripts/build_feature_fixture.py)가 쓴다.
"""
import math
import numpy as np

FPS_OUT = 15          # 견본 프레임 간격(초당). 앱도 같은 간격으로 특징을 뽑는다
FINGERS = [(1, 2, 3, 4), (5, 6, 7, 8), (9, 10, 11, 12), (13, 14, 15, 16), (17, 18, 19, 20)]

# ---------------------------------------------------------------- 특징 (features.ts와 같은 식)
def body_frame(P):
    """P: pose 33점 (x,y,z 화면 정규화·픽셀 비율 보정). 원점=어깨 가운데, X=오른어깨→왼어깨, Y=어깨 가운데→코(직교화), Z=X×Y. 단위=어깨너비"""
    ls, rs, nose = P[11], P[12], P[0]
    O = (ls + rs) / 2; s = np.linalg.norm(ls - rs)
    X = (ls - rs) / s
    up = nose - O; Y = up - X * (up @ X); Y /= np.linalg.norm(Y)
    Z = np.cross(X, Y)
    return O, s, np.stack([X, Y, Z])

def finger_angles(h):
    out = []
    for f in FINGERS:
        c = [h[0]] + [h[i] for i in f]
        for j in range(1, 4):
            a = c[j] - c[j - 1]; b = c[j + 1] - c[j]
            out.append(math.degrees(math.acos(max(-1, min(1, (a @ b) / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-9))))))
    return out

def frame_feature(P, hands):
    """hands: {'R': 21x3 또는 None, 'L': ...} (수어자 기준 손). 반환: 특징 벡터(list) 또는 None"""
    if P is None or hands.get('R') is None and hands.get('L') is None:
        return None
    O, s, R = body_frame(P)
    to = lambda pts: ((pts - O) @ R.T) / s
    feat = []
    for side in ('R', 'L'):
        h = hands.get(side)
        if h is None:
            feat += [0.0] * (1 + 3 + 15 + 3)
            continue
        # 영점 맞춤: 손 좌표의 깊이는 '손목 기준 상대값'이라 몸 좌표의 깊이와 기준이 다르다 → 몸 좌표의 같은 손목 깊이로 옮겨 붙인다
        h = h.copy(); h[:, 2] += P[16 if side == 'R' else 15][2] - h[0, 2]
        hb = to(h)
        n = np.cross(hb[5] - hb[0], hb[17] - hb[0]); n = n / (np.linalg.norm(n) + 1e-9)
        if side == 'L': n = -n
        feat += [1.0] + hb[0].tolist() + [a / 180 for a in finger_angles(hb)] + n.tolist()
    return [round(float(v), 4) for v in feat]
