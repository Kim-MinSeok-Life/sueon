#!/usr/bin/env python3
"""꺼내 둔 정면 영상 전체에서, 라벨에 적힌 모든 단어 구간의 카메라 인식 견본을 만든다.

- 측정은 build_sign_templates.py와 같은 함수(앱과 같은 MediaPipe 모델·같은 특징 계산)를 쓴다.
- 구간마다 인식기를 새로 만든다. 인식기를 여러 영상에 이어 쓰면 앞 영상의 추적 상태가 다음 측정에 섞여
  같은 구간을 다시 재도 값이 달라지기 때문이다(시험: 이어 쓰면 20개 중 19개가 달라짐, 새로 만들면 8개 모두 같음).
- 결과는 영상 하나당 JSON 하나(이어 하기 가능). 외부 데이터 파생 자료이므로 Git에 넣지 않는 폴더에 쓴다.
- --first 에 적은 단어가 들어 있는 영상을 먼저 처리한다(시나리오 단어 우선).

준비: Python 3.10 + mediapipe==0.10.14 + opencv-python-headless
실행: py -3.10 scripts/extract_sign_templates_all.py --out <추출 폴더>/templates --workers 3 --first 필요,서울,...
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import zipfile
from multiprocessing import Pool

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONT = os.path.join(ROOT, 'extsrc_data', '정면영상')
MORPH = [os.path.join(ROOT, 'extsrc_data', '수어 영상', '1.Training', '[라벨]01_real_sen_morpheme.zip'),
         os.path.join(ROOT, 'extsrc_data', 'extsrc_download', '수어 영상', '1.Training', '[라벨]01_real_word_morpheme.zip')]
TAKE_RE = re.compile(r'(NIA_SL_(?:WORD|SEN)\d+_REAL\d+_F)')


def load_jobs():
    """정면 영상 파일과 같은 이름의 라벨을 짝지어 (영상 이름, 영상 경로, 구간 목록)을 만든다"""
    videos = {}
    for dp, _, fn in os.walk(FRONT):
        for f in fn:
            m = TAKE_RE.search(f)
            if m and f.endswith('.mp4'):
                videos[m.group(1)] = os.path.join(dp, f)
    jobs = {}
    for zp in MORPH:
        z = zipfile.ZipFile(zp)
        for n in z.namelist():
            m = TAKE_RE.search(n)
            if not m or m.group(1) not in videos or not n.endswith('.json'):
                continue
            data = json.loads(z.read(n).decode('utf-8-sig')).get('data') or []
            segs = [(float(s['start']), float(s['end']), (s.get('attributes') or [{}])[0].get('name') or '') for s in data]
            jobs[m.group(1)] = (videos[m.group(1)], sorted(segs))
    return videos, jobs


def work(arg):
    take, path, segs, out = arg
    dst = os.path.join(out, take + '.json')
    if os.path.exists(dst):
        return take, 0, 0.0, 'skip'
    sys.path.insert(0, os.path.join(ROOT, 'scripts'))
    import build_sign_templates as B
    t0 = time.time(); rows = []
    for s0, s1, name in segs:
        hand, pose = B.landmarkers()  # 구간마다 새 인식기
        try:
            seq = B.measure(path, s0, s1, hand, pose, 0)
        finally:
            hand.close(); pose.close()
        rows.append({'gloss': name, 'segment': [s0, s1], 'frames': seq})
    rec = {'format': 'sueon-sign-templates-raw/v1', 'take': take, 'fps': B.FPS_OUT,
           'measure': 'MediaPipe hand_landmarker + pose_landmarker_lite(앱과 같은 모델 파일), 구간마다 새 인식기',
           'feature': 'per hand: present, wrist xyz(몸 기준, 어깨너비=1), 손가락 마디 굽힘 15(/180), 손바닥 법선 xyz — 오른손, 왼손 순',
           'segments': rows}
    with open(dst + '.part', 'w', encoding='utf-8') as f:
        json.dump(rec, f, ensure_ascii=False)
    os.replace(dst + '.part', dst)
    return take, len(rows), time.time() - t0, 'ok'


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', required=True); ap.add_argument('--workers', type=int, default=3)
    ap.add_argument('--first', default='', help='먼저 처리할 단어(쉼표). 이 단어가 든 영상부터')
    ap.add_argument('--only-first', action='store_true', help='--first 단어가 든 영상만 처리')
    ap.add_argument('--limit', type=int, default=0)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    videos, jobs = load_jobs()
    first = {w.strip() for w in a.first.split(',') if w.strip()}
    strip = lambda g: re.sub(r'\d+$', '', g)
    pri = [t for t, (_, segs) in jobs.items() if any(strip(n) in first for _, _, n in segs)]
    rest = [t for t in jobs if t not in set(pri)]
    order = sorted(pri) + ([] if a.only_first else sorted(rest))
    if a.limit:
        order = order[:a.limit]
    print(f'정면 영상 {len(videos)}개, 라벨과 짝지은 것 {len(jobs)}개, 구간 {sum(len(s) for _, s in jobs.values())}개 / 먼저 처리 {len(pri)}개 / 이번 실행 {len(order)}개', flush=True)
    missing = sorted(set(videos) - set(jobs))
    if missing:
        print('라벨이 없는 영상', len(missing), missing[:5], flush=True)
    args = [(t, jobs[t][0], jobs[t][1], a.out) for t in order]
    t0 = time.time(); done = segs = 0
    with Pool(a.workers) as p:
        for take, n, dt, st in p.imap(work, args, chunksize=1):
            done += 1; segs += n
            if done % 50 == 0 or done == len(args):
                print(f'{done}/{len(args)} 영상, 새 구간 {segs}개, {time.time()-t0:.0f}초', flush=True)
    print('끝', done, '영상', f'{time.time()-t0:.0f}초', flush=True)


if __name__ == '__main__':
    main()
