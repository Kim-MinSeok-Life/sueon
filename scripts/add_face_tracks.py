#!/usr/bin/env python3
"""단어 동작에 원본 얼굴 표정·고개 트랙을 덧붙인다(시나리오 문장 동작과 같은 방식).

- 각 동작 파일의 retarget.take(원본 촬영)와 retarget.source_frames(사용한 프레임 범위)로,
  같은 촬영의 얼굴 좌표(OpenPose 70점)에서 눈썹·눈·입·고개 값을 뽑아 clip['face']에 넣는다.
- 얼굴 값 계산은 scripts/build_scenario_sentences.py의 face_track()을 그대로 쓴다(촬영 시작 자세 대비).
- 이미 face가 있는 파일은 건너뛴다. 원본 좌표가 없으면 건너뛴다.

사용: python scripts/add_face_tracks.py [동작 ID 접두어…]   예) g w  (기본: g w)
      원본 압축 대신 뽑아 둔 좌표 폴더(촬영별 .npz)를 쓰려면 환경 변수 SUEON_KEYPOINTS에 그 폴더를 넣는다.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import build_scenario_sentences as B

ROOT = Path(__file__).resolve().parents[1]
GLOSS = ROOT / 'public/motions/extsrc_gloss'
SEN_KP = ROOT / 'extsrc_data/수어 영상/1.Training/[라벨]02_real_sen_keypoint.zip'
WORD_KP = ROOT / 'extsrc_data/extsrc_download/수어 영상/1.Training/[라벨]02_real_word_keypoint.zip'
if os.environ.get('SUEON_KEYPOINTS'):   # 뽑아 둔 좌표 폴더(문장·단어가 한 폴더에 있음)
    SEN_KP = WORD_KP = Path(os.environ['SUEON_KEYPOINTS'])


def main(prefixes: list[str]) -> None:
    idx = json.loads((GLOSS / 'index.json').read_text(encoding='utf-8'))['items']
    done = skip = fail = 0
    for gloss, it in idx.items():
        if not any(it['id'].startswith(p) for p in prefixes):
            continue
        path = ROOT / 'public' / it['path'].lstrip('/')
        clip = json.loads(path.read_text(encoding='utf-8'))
        if clip.get('face'):
            skip += 1
            continue
        r = clip.get('retarget', {})
        take, fr = r.get('take'), r.get('source_frames')
        if not take or not fr:
            fail += 1
            continue
        kp = WORD_KP if '_WORD' in take else SEN_KP
        try:
            frames = list(range(fr[0], fr[1] + 1))
            # 동작 키프레임 수와 맞춘다(리타기팅이 프레임을 줄였으면 고르게 고른다)
            n = len(clip['keyframes'])
            if len(frames) != n:
                frames = [frames[round(i * (len(frames) - 1) / max(1, n - 1))] for i in range(n)]
            face = B.face_track(str(kp), take, frames)
            face['fps'] = round(n / max(clip['duration'], 1e-3))
            clip['face'] = face
            path.write_text(json.dumps(clip, ensure_ascii=False), encoding='utf-8')
            done += 1
        except Exception as e:  # 좌표 누락 등
            print(gloss, it['id'], 'fail', e, flush=True)
            fail += 1
        if (done + fail) % 50 == 0:
            print(f'{done} 완료 · {skip} 이미 있음 · {fail} 실패', flush=True)
    print(f'끝: {done} 완료 · {skip} 이미 있음 · {fail} 실패')


if __name__ == '__main__':
    main(sys.argv[1:] or ['g', 'w'])
