#!/usr/bin/env python3
"""영상 압축 파일 안의 '정면이 아닌' 영상(위 U·아래 D·왼쪽 L·오른쪽 R)을 뽑아 보관한다.

원본 크기 그대로 꺼내면 용량이 줄지 않으므로(영상은 이미 압축돼 있음) 두 가지를 남긴다.
  1) 영상 전체를 가로 960으로 줄여 다시 저장(프레임 수 그대로) → 나중에 눈으로 보거나 다시 잴 수 있게
  2) 줄이기 전의 원본에서, 라벨에 적힌 모든 단어 구간의 카메라 인식 견본을 측정(구간마다 새 인식기)
정면(F) 영상은 원본 그대로 꺼내 두었으므로 여기서 다루지 않는다. 원본 압축 파일은 읽기만 한다.
결과물은 외부 데이터 파생 자료이므로 Git에 넣지 않는 폴더에 쓴다.

준비: Python 3.10 + mediapipe==0.10.14 + opencv-python-headless
실행: py -3.10 scripts/extract_side_videos.py --out <추출 폴더>/side --workers 4
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
import zipfile
from multiprocessing import Pool

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
A = os.path.join(ROOT, 'extsrc_data')
VIDEO_ZIPS = [os.path.join(A, '[원천]01_real_sen_video.zip'),
              os.path.join(A, '수어 영상', '1.Training', '[원천]02_real_sen_video.zip'),
              os.path.join(A, '수어 영상', '1.Training', '[원천]03_real_sen_video.zip'),
              os.path.join(A, '수어 영상', '1.Training', '[원천]02_real_word_video.zip')]
MORPH = [os.path.join(A, '수어 영상', '1.Training', '[라벨]01_real_sen_morpheme.zip'),
         os.path.join(A, 'extsrc_download', '수어 영상', '1.Training', '[라벨]01_real_word_morpheme.zip')]
TAKE_RE = re.compile(r'(NIA_SL_(?:WORD|SEN)\d+_REAL\d+_[UDLR])')
WIDTH = 960
_z = {}


def zopen(p):
    if p not in _z:
        _z[p] = zipfile.ZipFile(p)
    return _z[p]


def load_segments(takes):
    segs = {}
    for zp in MORPH:
        z = zipfile.ZipFile(zp)
        for n in z.namelist():
            m = TAKE_RE.search(n)
            if m and m.group(1) in takes and n.endswith('.json'):
                data = json.loads(z.read(n).decode('utf-8-sig')).get('data') or []
                segs[m.group(1)] = sorted((float(s['start']), float(s['end']), (s.get('attributes') or [{}])[0].get('name') or '') for s in data)
    return segs


def work(arg):
    take, zpath, entry, segs, out = arg
    sub = os.path.join(out, os.path.splitext(os.path.basename(zpath))[0])
    vdst = os.path.join(sub, take + f'_w{WIDTH}.mp4'); jdst = os.path.join(sub, take + '.json')
    if os.path.exists(jdst):
        if os.path.exists(vdst):
            return take, 'skip', 0
        with open(jdst, encoding='utf-8') as f:
            if json.load(f).get('unreadable'):
                return take, 'skip', 0
    import cv2
    sys.path.insert(0, os.path.join(ROOT, 'scripts'))
    import build_sign_templates as B
    os.makedirs(sub, exist_ok=True)
    t0 = time.time()
    info = zopen(zpath).getinfo(entry)
    tmp = os.path.join(tempfile.gettempdir(), f'side_{os.getpid()}_{take}.mp4')
    with open(tmp, 'wb') as f:
        f.write(zopen(zpath).read(info))  # zipfile이 읽으면서 CRC를 검사한다
    try:
        # 0) 원본이 영상으로 읽히지 않으면(받은 압축 안에 내용이 빈 파일이 있다) 그 사실만 기록하고 넘어간다
        cap = cv2.VideoCapture(tmp); opened = cap.isOpened(); first = cap.read()[0] if opened else False; cap.release()
        if not first:
            with open(tmp, 'rb') as f:
                head = f.read(64)
            rec = {'format': 'sueon-side-video/v1', 'take': take, 'source_zip': os.path.basename(zpath), 'source_entry': entry,
                   'source_bytes': info.file_size, 'source_crc': info.CRC, 'unreadable': True, 'frames': 0,
                   'source_head_hex': head.hex(), 'small_video': None,
                   'note': '원본 파일이 영상으로 읽히지 않음(압축의 CRC는 통과). 줄인 영상·견본 없음',
                   'label_segments': [[s0, s1, name] for s0, s1, name in segs]}
            with open(jdst + '.part', 'w', encoding='utf-8') as f:
                json.dump(rec, f, ensure_ascii=False)
            os.replace(jdst + '.part', jdst)
            return take, f'원본을 읽을 수 없음({info.file_size}바이트)', 0
        # 1) 견본: 원본 해상도에서 측정
        rows = []
        for s0, s1, name in segs:
            hand, pose = B.landmarkers()
            try:
                seq = B.measure(tmp, s0, s1, hand, pose, 0)
            finally:
                hand.close(); pose.close()
            rows.append({'gloss': name, 'segment': [s0, s1], 'frames': seq})
        # 2) 줄인 영상: 전체 프레임
        cap = cv2.VideoCapture(tmp); fps = cap.get(cv2.CAP_PROP_FPS) or 30
        W = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)); H = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        h2 = int(H * WIDTH / W) // 2 * 2
        vw = cv2.VideoWriter(vdst + '.part.mp4', cv2.VideoWriter_fourcc(*'mp4v'), fps, (WIDTH, h2)); n = 0
        while True:
            ok, im = cap.read()
            if not ok:
                break
            vw.write(cv2.resize(im, (WIDTH, h2), interpolation=cv2.INTER_AREA)); n += 1
        vw.release(); cap.release()
        chk = cv2.VideoCapture(vdst + '.part.mp4'); n2 = int(chk.get(cv2.CAP_PROP_FRAME_COUNT)); chk.release()
        if n == 0 or n2 != n:
            if os.path.exists(vdst + '.part.mp4'):
                os.remove(vdst + '.part.mp4')
            return take, f'영상 저장 실패(원본 {n}프레임, 저장 {n2}프레임)', 0
        os.replace(vdst + '.part.mp4', vdst)
        rec = {'format': 'sueon-side-video/v1', 'take': take, 'source_zip': os.path.basename(zpath), 'source_entry': entry,
               'source_bytes': info.file_size, 'source_crc': info.CRC, 'source_size': [W, H], 'fps': fps, 'frames': n,
               'small_video': os.path.basename(vdst), 'small_size': [WIDTH, h2],
               'templates': {'fps': B.FPS_OUT, 'measure': 'MediaPipe(앱과 같은 모델), 원본 해상도, 구간마다 새 인식기', 'segments': rows}}
        with open(jdst + '.part', 'w', encoding='utf-8') as f:
            json.dump(rec, f, ensure_ascii=False)
        os.replace(jdst + '.part', jdst)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return take, 'ok', time.time() - t0


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', required=True); ap.add_argument('--workers', type=int, default=4)
    ap.add_argument('--zips', default='', help='처리할 압축 파일 번호(0~3, 쉼표). 비우면 전부')
    ap.add_argument('--limit', type=int, default=0)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    idx = [int(x) for x in a.zips.split(',')] if a.zips else range(len(VIDEO_ZIPS))
    for zi in idx:
        zp = VIDEO_ZIPS[zi]
        if not os.path.exists(zp):
            print('없음(이미 지웠거나 경로 다름):', zp, flush=True); continue
        ents = {}
        for i in zipfile.ZipFile(zp).infolist():
            m = TAKE_RE.search(i.filename)
            if m and i.filename.endswith('.mp4'):
                ents[m.group(1)] = i.filename
        segs = load_segments(set(ents))
        takes = sorted(ents)
        if a.limit:
            takes = takes[:a.limit]
        print(f'{os.path.basename(zp)}: 정면이 아닌 영상 {len(ents)}개, 라벨과 짝지은 것 {len(segs)}개, 이번 실행 {len(takes)}개', flush=True)
        args = [(t, zp, ents[t], segs.get(t, []), a.out) for t in takes]
        t0 = time.time(); done = 0; bad = []
        with Pool(a.workers) as p:
            for take, st, dt in p.imap(work, args, chunksize=2):
                done += 1
                if st not in ('ok', 'skip'):
                    bad.append((take, st))
                if done % 100 == 0 or done == len(args):
                    print(f'  {done}/{len(args)} {time.time()-t0:.0f}초 실패 {len(bad)}', flush=True)
        print(f'끝: {os.path.basename(zp)} {done}개, 실패 {len(bad)} {bad[:5]}, {time.time()-t0:.0f}초', flush=True)


if __name__ == '__main__':
    main()
