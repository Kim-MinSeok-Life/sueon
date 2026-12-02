"""
카메라 수어 인식용 단어 견본 만들기 (외부 데이터 원본 영상 → MediaPipe 관절 → 몸 기준 특징 열).

앱(브라우저)과 똑같은 MediaPipe 모델 파일(public/models/mediapipe/*.task)과 똑같은 특징 계산
(src/lib/signRecognition/features.ts)을 써서, 카메라 입력과 견본 사이에 '측정 도구 차이'가 생기지 않게 한다.

준비: Python 3.10 + mediapipe==0.10.14 + opencv-python-headless (PYTHONPATH로 지정 가능)
실행: py -3.10 scripts/build_sign_templates.py --words 괜찮다,감사합니다,... [--max 6]
결과: public/signs/ksl/templates.json  (외부 데이터 파생 데이터 — 원본 영상·이미지는 저장하지 않음)
"""
import argparse, json, math, os, re, sys, tempfile
import numpy as np
import cv2
import mediapipe as mp
from mediapipe.tasks.python import vision, BaseOptions

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import extsrc_extracts as ax

sys.stdout.reconfigure(encoding='utf-8')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'extsrc_data', '수어 영상', '1.Training')
# 촬영자별 정면 문장 영상 zip(한 사람의 문장 2,000개가 zip 두 개로 나뉨). 받은 파일은 옮기지 않고 있는 자리에서 읽는다.
# zip이 없으면 뽑아 둔 추출물(scripts/extsrc_extracts.py)에서 읽는다
TOP = os.path.join(ROOT, 'extsrc_data')
VIDEO = {'REAL02': [os.path.join(DATA, '[원천]03_real_sen_video.zip')],
         'REAL01': [os.path.join(DATA, '[원천]02_real_sen_video.zip'), os.path.join(TOP, '[원천]01_real_sen_video.zip')]}
_vz = {}
def video_index(actor):
    """촬영자의 정면 문장 영상: {촬영 이름: (zip, 항목)} — 있는 zip만"""
    if actor not in _vz:
        idx = {}
        for p in VIDEO[actor]:
            if not ax.exists(p): continue
            z = ax.open_archive(p)
            for n in z.namelist():
                m = re.search(r'(NIA_SL_SEN\d+_' + actor + r'_F)\.mp4$', n)
                if m: idx[m.group(1)] = (z, n)
        _vz[actor] = idx
    return _vz[actor]
MORPH = os.path.join(DATA, '[라벨]01_real_sen_morpheme.zip')
MODELS = os.path.join(ROOT, 'public', 'models', 'mediapipe')
OUT = os.path.join(ROOT, 'public', 'signs', 'ksl', 'templates.json')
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

# ---------------------------------------------------------------- MediaPipe (앱과 같은 모델)
def landmarkers():
    hand = vision.HandLandmarker.create_from_options(vision.HandLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=os.path.join(MODELS, 'hand_landmarker.task')),
        running_mode=vision.RunningMode.VIDEO, num_hands=2, min_hand_detection_confidence=0.5))
    pose = vision.PoseLandmarker.create_from_options(vision.PoseLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=os.path.join(MODELS, 'pose_landmarker_lite.task')),
        running_mode=vision.RunningMode.VIDEO))
    return hand, pose

def to_px(lms, W, H):
    return np.array([[p.x * W, p.y * H, p.z * W] for p in lms])

def measure(path, a, b, hand, pose, ts0):
    cap = cv2.VideoCapture(path); fps = cap.get(cv2.CAP_PROP_FPS) or 30
    W = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)); H = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    step = max(1, round(fps / FPS_OUT)); seq = []; i = 0
    while True:
        ok, im = cap.read()
        if not ok: break
        t = i / fps
        if a - 0.05 <= t <= b + 0.05 and i % step == 0:
            img = mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(im, cv2.COLOR_BGR2RGB))
            ts = ts0 + int(t * 1000)
            pr = pose.detect_for_video(img, ts); hr = hand.detect_for_video(img, ts)
            P = to_px(pr.pose_landmarks[0], W, H) if pr.pose_landmarks else None
            hands = {'R': None, 'L': None}
            if P is not None:
                for hl in hr.hand_landmarks:
                    h = to_px(hl, W, H)
                    # 수어자 기준 오른손/왼손: 손 손목이 pose의 오른손목(16)·왼손목(15) 중 가까운 쪽.
                    # MediaPipe 손의 Left/Right 표시는 거울 영상 기준이라 카메라 방향에 따라 뒤바뀌므로 쓰지 않는다
                    # 화면 평면(x,y)에서만 잰다: 손 좌표의 깊이는 손목 기준 상대값이라 몸 깊이와 섞으면 엉뚱한 손으로 배정됨
                    side = 'R' if np.linalg.norm(h[0, :2] - P[16, :2]) < np.linalg.norm(h[0, :2] - P[15, :2]) else 'L'
                    if hands[side] is None: hands[side] = h
            f = frame_feature(P, hands)
            if f: seq.append(f)
        i += 1
        if t > b + 0.2: break
    cap.release()
    return seq

# ---------------------------------------------------------------- 데이터
def occurrences(words, actor, limit):
    z = ax.open_archive(MORPH); names = [n for n in z.namelist() if f'_{actor}_F_' in n]
    vids = video_index(actor)
    found = {w: [] for w in words}
    for n in sorted(names):
        take = re.search(r'(NIA_SL_SEN\d+_' + actor + '_F)', n).group(1)
        if take not in vids: continue
        for s in json.loads(z.read(n))['data']:
            g = s['attributes'][0]['name']
            if g in found and len(found[g]) < limit:
                found[g].append((take, vids[take], s['start'], s['end']))
    return vids, found

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--words', required=True, help='단어 목록(쉼표) 또는 @파일경로(한 줄에 하나)')
    ap.add_argument('--max', type=int, default=6)
    ap.add_argument('--sentences', default='', help='문장 견본: "SEN0175=여기 있다,SEN1771=맞다" — 문장 전체(첫 형태소~끝 형태소)를 한 견본으로')
    ap.add_argument('--append', action='store_true', help='기존 templates.json에 더한다')
    ap.add_argument('--segments', default='', help='고른 구간을 단어 견본으로 더함: "맞다=NIA_SL_SEN0755_REAL02_F@3.255-4.061;…" (국립국어원 사전과 눈으로 대조해 같은 형태인 구간만)')
    ap.add_argument('--word-videos', action='store_true', help='단어 영상(REAL01 정면)에서 견본: 아바타 단어 동작(index.json의 w…)과 같은 단어 번호')
    a = ap.parse_args()
    words = [l.strip() for l in open(a.words[1:], encoding='utf-8')] if a.words.startswith('@') else a.words.split(',')
    words = [w.strip() for w in words if w.strip()]
    if a.segments:
        return build_segments(a)
    if a.sentences:
        return build_sentences(a)
    if a.word_videos:
        return build_word_videos(a, words)
    hand, pose = landmarkers(); ts0 = 0
    prev = json.load(open(OUT, encoding='utf-8')) if a.append and os.path.exists(OUT) else None
    out = {'format': 'sueon-sign-templates/v1', 'sign_language': 'ksl', 'fps': FPS_OUT,
           'source': '외부 데이터 수어 영상(데이터셋 103) REAL01·REAL02 정면 문장 영상의 해당 형태소 구간을 MediaPipe(앱과 같은 모델)로 측정',
           'feature': 'per hand: present, wrist xyz(몸 기준, 어깨너비=1), 손가락 마디 굽힘 15(/180), 손바닥 법선 xyz — 오른손, 왼손 순',
           'words': {}}
    for actor in ('REAL02', 'REAL01'):
        vids, found = occurrences(words, actor, a.max)
        for w, occ in found.items():
            for take, (vz, entry), s0, s1 in occ:
                tmp = os.path.join(tempfile.gettempdir(), f'tpl_{take}.mp4')
                open(tmp, 'wb').write(vz.read(entry))
                try:
                    seq = measure(tmp, s0, s1, hand, pose, ts0)
                finally:
                    os.remove(tmp)
                ts0 += 100000
                if len(seq) >= 3:
                    out['words'].setdefault(w, []).append({'signer': actor, 'take': take, 'segment': [s0, s1], 'frames': seq})
                print(actor, w, take, len(seq), flush=True)
    if prev:  # --append: 기존 견본(문장 견본 포함)은 두고, 새로 만든 단어만 덮어쓴다
        merged = prev['words']
        for w, v in out['words'].items():
            merged[w] = [t for t in merged.get(w, []) if t.get('kind') == 'sentence'] + v
        out['words'] = merged
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    json.dump(out, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False)
    print('saved', OUT, {w: len(v) for w, v in out['words'].items()})

def build_segments(a):
    """같은 이름의 라벨 구간에 수어 형태가 둘 이상 섞인 단어(예: 외부 데이터 '맞다')는 자동으로 고르면 사전과 다른 형태가 견본이 될 수 있다.
    그래서 사람이 사전 영상과 대조해 고른 구간만 기존 견본 뒤에 더한다. 같은 촬영·구간이 이미 있으면 넣지 않는다."""
    out = json.load(open(OUT, encoding='utf-8'))
    for item in a.segments.split(';'):
        name, spec = item.split('=')
        take, rng = spec.split('@'); s0, s1 = (float(x) for x in rng.split('-'))
        actor = re.search(r'_(REAL\d+)_F$', take).group(1)
        vz, entry = video_index(actor).get(take, (None, None))
        if not entry: print(take, '영상 없음'); continue
        lst = out['words'].setdefault(name, [])
        if any(t['take'] == take and abs(t['segment'][0] - s0) < 1e-3 for t in lst): print(take, '이미 있음'); continue
        tmp = os.path.join(tempfile.gettempdir(), f'tpls_{take}.mp4'); open(tmp, 'wb').write(vz.read(entry))
        # 구간마다 인식기를 새로 만든다. 이어 쓰면 앞 구간의 손 추적 상태가 남아 두 번째 구간부터 값이 달라진다(추출본과도 어긋남)
        hand, pose = landmarkers()
        try:
            seq = measure(tmp, s0, s1, hand, pose, 0)
        finally:
            hand.close(); pose.close(); os.remove(tmp)
        if len(seq) >= 3:
            lst.append({'signer': actor, 'take': take, 'segment': [s0, s1], 'frames': seq})
        print(name, take, len(seq), flush=True)
    json.dump(out, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False)
    print('saved', {k: len(out['words'][k]) for k in {i.split('=')[0] for i in a.segments.split(';')}})

def build_sentences(a):
    """시나리오 농인 대사처럼 여러 단어를 손을 내리지 않고 이어 하는 경우를 위해, 문장 전체를 한 견본으로 만든다.
    견본 이름은 수어 순서(예: '여기 있다'). REAL02·REAL01 영상이 있으면 둘 다."""
    out = json.load(open(OUT, encoding='utf-8')) if a.append and os.path.exists(OUT) else {'format': 'sueon-sign-templates/v1', 'sign_language': 'ksl', 'fps': FPS_OUT, 'words': {}}
    hand, pose = landmarkers(); ts0 = 10 ** 9
    z = ax.open_archive(MORPH); mnames = z.namelist()
    items = [x.split('=') for x in a.sentences.split(',')]
    for name in {n for _, n in items}:  # 이름별로 한 번만: 이전에 만든 문장 견본을 지우고 새로 만든다
        out['words'][name] = [t for t in out['words'].get(name, []) if t.get('kind') != 'sentence']
    for sid, name in items:
        for actor in ('REAL02', 'REAL01'):
            take = f'NIA_SL_{sid}_{actor}_F'
            vz, entry = video_index(actor).get(take, (None, None))
            mn = next((n for n in mnames if f'{take}_morpheme' in n), None)
            if not entry or not mn: print(actor, sid, '영상·형태소 없음'); continue
            segs = json.loads(z.read(mn))['data']
            s0, s1 = min(s['start'] for s in segs), max(s['end'] for s in segs)
            tmp = os.path.join(tempfile.gettempdir(), f'tpl_{take}.mp4'); open(tmp, 'wb').write(vz.read(entry))
            try:
                seq = measure(tmp, s0, s1, hand, pose, ts0)
            finally:
                os.remove(tmp)
            ts0 += 100000
            # 같은 촬영·같은 구간 견본이 이미 있으면(한 단어 문장의 단어 견본 등) 다시 넣지 않는다: 같은 견본끼리 맞히는 착시 방지
            dup = any(t['take'] == take and abs(t['segment'][0] - s0) < 1e-3 and abs(t['segment'][1] - s1) < 1e-3 for t in out['words'][name])
            if len(seq) >= 3 and not dup:
                out['words'][name].append({'signer': actor, 'take': take, 'segment': [s0, s1], 'kind': 'sentence', 'frames': seq})
            print(actor, sid, name, len(seq), flush=True)
    json.dump(out, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False)
    print('saved', {k: len(v) for k, v in out['words'].items()})


WORD_ROOT = os.path.join(ROOT, 'extsrc_data', 'extsrc_download', '수어 영상', '1.Training')
WORD_VIDEO = os.path.join(DATA, '[원천]02_real_word_video.zip')
WORD_MORPH = os.path.join(WORD_ROOT, '[라벨]01_real_word_morpheme.zip')
INDEX = os.path.join(ROOT, 'public', 'motions', 'extsrc_gloss', 'index.json')

def build_word_videos(a, words):
    """단어 영상(촬영자 REAL01 정면)에서 단어 견본을 만든다. 단어 번호는 아바타 단어 동작의 원본(index.json source_take의 WORD번호)과 같다."""
    idx = json.load(open(INDEX, encoding='utf-8'))['items']
    out = json.load(open(OUT, encoding='utf-8')) if a.append and os.path.exists(OUT) else {'format': 'sueon-sign-templates/v1', 'sign_language': 'ksl', 'fps': FPS_OUT, 'words': {}}
    vz = ax.open_archive(WORD_VIDEO); vids = {re.search(r'(NIA_SL_WORD\d+_REAL01_F)', n).group(1): n for n in vz.namelist() if n.endswith('_REAL01_F.mp4')}
    mz = ax.open_archive(WORD_MORPH); mnames = {re.search(r'(NIA_SL_WORD\d+_REAL01_F)', n).group(1): n for n in mz.namelist() if '_REAL01_F_morpheme' in n}
    hand, pose = landmarkers(); ts0 = 2 * 10 ** 9
    for k, w in enumerate(words):
        it = idx.get(w)
        m = re.search(r'(WORD\d+)', it['source_take']) if it else None
        if not m: print(k + 1, len(words), w, '단어 영상 아님'); continue
        take = f'NIA_SL_{m.group(1)}_REAL01_F'
        if take not in vids or take not in mnames: print(k + 1, len(words), w, '영상·라벨 없음'); continue
        if any(t['take'] == take for t in out['words'].get(w, [])): print(k + 1, len(words), w, '이미 있음'); continue
        segs = json.loads(mz.read(mnames[take]))['data']
        if not segs: continue
        s0, s1 = segs[0]['start'], segs[-1]['end']
        tmp = os.path.join(tempfile.gettempdir(), f'tplw_{take}.mp4'); open(tmp, 'wb').write(vz.read(vids[take]))
        try:
            seq = measure(tmp, s0, s1, hand, pose, ts0)
        finally:
            os.remove(tmp)
        ts0 += 100000
        if len(seq) >= 3:
            out['words'].setdefault(w, []).append({'signer': 'REAL01', 'take': take, 'segment': [s0, s1], 'kind': 'word', 'frames': seq})
        print(k + 1, len(words), w, take, len(seq), flush=True)
        if (k + 1) % 50 == 0: json.dump(out, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False)  # 중간 저장
    json.dump(out, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False)
    print('saved', len(out['words']), 'words')


if __name__ == '__main__':
    main()
