# 몸짓 동작 만들기: 고개·상체 숙임(bow), 쉼(pause)
# 수어 단어가 아니라 문법 표지·문장 사이 쉼이다. 촬영 데이터가 아니라 각도를 직접 정한 절차 동작이다.
# 팔·손 자세는 기존 몸짓(nod.json)의 쉬는 자세를 그대로 쓴다.
# - 숙임: 「한국수어 문법」(국립국어원, 2021) 177~179쪽 — 윗사람에게 상대를 보며 고개와 상체를 숙여 대우를 나타냄.
#   각도(고개 15°, 윗가슴 10°)와 시간(1.2초)은 출처 없는 근사값이다(눈으로 확인할 것)
# - 쉼: 두 문장(예: "눈이 내려요. 우산이 필요하세요?") 사이에 손을 쉬는 자세로 0.5초 둠. 시간은 근사값
# 사용: python scripts/build_gesture_motions.py
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GEST = ROOT / 'public' / 'motions' / 'gesture'


def qmul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz]


def pitch(deg):
    """x축 회전. VRM 정규화 뼈에서 +x 회전은 앞(아래)으로 숙임"""
    h = math.radians(deg) / 2
    return [math.sin(h), 0.0, 0.0, math.cos(h)]


def bow_curve(t, down=0.35, hold=0.75, end=1.2):
    """0→1(숙임)→유지→0. 부드러운 시작·끝(smoothstep)"""
    s = lambda x: x * x * (3 - 2 * x)
    if t <= down:
        return s(t / down)
    if t <= hold:
        return 1.0
    return s(max(0.0, (end - t) / (end - hold)))


def main():
    nod = json.loads((GEST / 'nod.json').read_text(encoding='utf-8'))
    rest = nod['keyframes'][0]['bones']
    r5 = lambda q: [round(float(x), 5) for x in q]

    # 숙임
    dur, fps = 1.2, 30
    kfs, face = [], []
    for i in range(int(dur * 10) + 1):
        t = round(i / 10, 2)
        w = bow_curve(t)
        bones = dict(rest)
        bones['upperChest'] = r5(qmul(rest['upperChest'], pitch(10 * w)))
        kfs.append({'t': t, 'bones': bones})
    for i in range(int(dur * fps) + 1):
        q = pitch(15 * bow_curve(i / fps))
        face.append([0.0, 0.0, 0.0, round(q[0], 4), 0, 0, round(q[3], 4)])
    bow = {
        'format': 'sueon-keyframes/v1', 'motion_id': 'bow', 'kind': 'test', 'label': '숙임(고개·상체)',
        'space': 'vrm-normalized-humanoid', 'duration': dur,
        'source': "몸짓(수어 단어 아님): 「한국수어 문법」(2021) 177~179쪽 — 상대를 보며 고개와 상체를 숙여 대우를 나타냄. 각도는 근사값",
        'retarget': {'method': 'procedural head gesture', 'source_sentence': 'GESTURE-bow',
                     'gloss_segments': [['숙임', 0.0, dur]]},
        'keyframes': kfs,
        'face': {'fps': fps, 'channels': ['brow', 'blink', 'aa', 'qx', 'qy', 'qz', 'qw'], 'frames': face,
                 'source': '고개 회전만'},
    }
    (GEST / 'bow.json').write_text(json.dumps(bow, ensure_ascii=False), encoding='utf-8')

    # 쉼
    pdur = 0.5
    pause = {
        'format': 'sueon-keyframes/v1', 'motion_id': 'pause', 'kind': 'test', 'label': '쉼',
        'space': 'vrm-normalized-humanoid', 'duration': pdur,
        'source': '몸짓(수어 단어 아님): 두 문장 사이에 손을 쉬는 자세로 둠. 시간은 근사값',
        'retarget': {'method': 'procedural rest', 'gloss_segments': [['쉼', 0.0, pdur]]},
        'keyframes': [{'t': 0.0, 'bones': dict(rest)}, {'t': pdur, 'bones': dict(rest)}],
    }
    (GEST / 'pause.json').write_text(json.dumps(pause, ensure_ascii=False), encoding='utf-8')
    print('bow', len(kfs), 'pause 2')


if __name__ == '__main__':
    main()
