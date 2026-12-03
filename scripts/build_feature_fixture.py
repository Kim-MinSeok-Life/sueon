"""
특징 계산 일치 시험용 자료 만들기 (tests/fixtures/sign_feature_synthetic.json).

AI-Hub 영상 값은 쓰지 않고, 손으로 정한 가짜 몸·손 좌표에 Python 견본 도구의 특징 계산
(scripts/build_sign_templates.py frame_feature)을 적용해 정답 특징을 적는다.
Node 시험(tests/signRecognition.test.ts)은 같은 좌표로 TS 특징 계산(features.ts)을 돌려 이 값과 비교한다.

실행: python scripts/build_feature_fixture.py   (build_sign_templates.py와 같은 Python 환경)
"""
import json, math, os, sys
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
# 특징 계산(frame_feature)만 쓰므로 영상 도구(cv2·mediapipe)가 없는 환경이면 빈 모듈로 대신한다
import types
for name in ('cv2', 'mediapipe', 'mediapipe.tasks', 'mediapipe.tasks.python'):
    try:
        __import__(name)
    except ImportError:
        mod = types.ModuleType(name); mod.vision = mod.BaseOptions = None; sys.modules[name] = mod
import build_sign_templates as B

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'tests', 'fixtures', 'sign_feature_synthetic.json')


def body(dx=0.0, dy=0.0, scale=1.0, tilt=0.0):
    """정면에 선 사람의 몸 33점(화면 픽셀, 깊이는 x와 같은 단위). 11=왼어깨(화면 오른쪽), 12=오른어깨"""
    P = np.zeros((33, 3))
    base = {0: (320, 170, -40), 11: (380, 260, 0), 12: (260, 260, 0), 13: (400, 340, 10), 14: (240, 340, 10),
            15: (395, 420, -20), 16: (245, 420, -20), 23: (360, 440, 0), 24: (280, 440, 0)}
    for i in range(33):
        P[i] = base.get(i, (320, 300, 0))
    c, s = math.cos(tilt), math.sin(tilt)
    for i in range(33):
        x, y = P[i, 0] - 320, P[i, 1] - 300
        P[i, 0], P[i, 1] = 320 + (x * c - y * s) * scale + dx, 300 + (x * s + y * c) * scale + dy
        P[i, 2] *= scale
    return P


def hand(wrist, curl, spread=1.0, mirror=False):
    """손 21점: 손목에서 위로 뻗은 다섯 손가락. curl=손가락별 굽힘 정도(0~1)"""
    h = np.zeros((21, 3)); h[0] = wrist
    sign = -1 if mirror else 1
    for f, (a, b, c, d) in enumerate(B.FINGERS):
        ang = math.radians((f - 2) * 14 * spread) * sign
        base = np.array([math.sin(ang) * 28, -math.cos(ang) * 28, 0.0])
        h[a] = wrist + base * (0.6 if f == 0 else 1.0)
        direc = base / np.linalg.norm(base)
        bend = math.radians(70 * curl[f])
        p = h[a].copy()
        for k, j in enumerate((b, c, d)):
            t = bend * (k + 1)
            step = np.array([direc[0] * math.cos(t), direc[1] * math.cos(t), -18 * math.sin(t) / 14]) * 14
            p = p + step; h[j] = p
    return h


def case(P, hands):
    assigned = {'R': None, 'L': None}
    for h in hands:
        side = 'R' if np.linalg.norm(h[0, :2] - P[16, :2]) < np.linalg.norm(h[0, :2] - P[15, :2]) else 'L'
        if assigned[side] is None: assigned[side] = h
    return {'pose': np.round(P, 3).tolist(), 'hands': [np.round(h, 3).tolist() for h in hands],
            'expected': B.frame_feature(P, assigned)}


def main():
    cases = []
    P = body()
    cases.append(case(P, [hand(np.array([250, 300, 5.0]), [0, 0, 0, 0, 0]), hand(np.array([390, 330, 8.0]), [1, 1, 1, 1, 1], mirror=True)]))
    P = body(dx=40, dy=-10, scale=1.3)
    cases.append(case(P, [hand(P[16] + [0, -110, 0], [0.2, 0, 1, 1, 1])]))
    P = body(tilt=0.08)
    cases.append(case(P, [hand(P[15] + [-60, -150, 0], [0.5, 0.3, 0.2, 0.6, 0.9], spread=1.4, mirror=True)]))
    P = body(dx=-30, scale=0.8)
    cases.append(case(P, [hand(P[16] + [30, -90, 0], [1, 0, 0, 1, 1]), hand(P[15] + [-30, -90, 0], [1, 0, 0, 1, 1], mirror=True)]))
    P = body()
    cases.append(case(P, []))
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(cases, f, ensure_ascii=False)
    print('saved', OUT, len(cases))


if __name__ == '__main__':
    main()
