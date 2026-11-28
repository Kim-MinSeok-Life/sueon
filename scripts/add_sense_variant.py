#!/usr/bin/env python3
"""같은 단어의 '다른 뜻' 동작을 하나 추가한다 (예: 눈(신체) — 기존 '눈' 동작은 눈(날씨)).

- 기존 동작 파일(g…, w…)과 index.json은 건드리지 않는다. 결과는 v0001.json … 과 senses.json의 variants 목록.
- 동작 만드는 방식은 add_word_glosses.py와 같다(외부 데이터 REAL 단어 영상 3D 키포인트 → 수학적 리타기팅).
- sense_id는 국립국어원 한국수어사전 표제어 번호. 사전 영상과 원본을 대조해 '일치'로 판정한 것만 넣는다.

사용 예:
  python scripts/add_sense_variant.py "extsrc_data/extsrc_download/수어 영상/1.Training/[라벨]02_real_word_keypoint.zip" \\
         "extsrc_data/extsrc_download/수어 영상/1.Training/[라벨]01_real_word_morpheme.zip" \\
         --take NIA_SL_WORD1372_REAL02_F --gloss 눈 --sense 5397 --evidence "검지로 눈을 가리킴, 사전 #5397과 같음"
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import extsrc_keypoints as ak
import retarget_vrm as rv

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'public/motions/extsrc_gloss'
SENSES = OUT / 'senses.json'


def load_senses() -> dict:
    if SENSES.exists():
        return json.loads(SENSES.read_text(encoding='utf-8'))
    return {'format': 'sueon-motion-senses/v1', 'motions': {}, 'variants': []}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('keypoints'); ap.add_argument('morphemes')
    ap.add_argument('--take', required=True, help='예: NIA_SL_WORD1372_REAL02_F')
    ap.add_argument('--gloss', required=True, help='앱에서 쓰는 단어(예: 눈)')
    ap.add_argument('--sense', type=int, required=True, help='국립국어원 한국수어사전 표제어 번호')
    ap.add_argument('--evidence', required=True, help='대조 근거 한 줄')
    ap.add_argument('--pad', type=float, default=0.15)
    ap.add_argument('--segment-gloss', default=None, help='문장 촬영본일 때 쓸 단어 구간의 형태소 이름(예: 있다)')
    a = ap.parse_args(argv)

    kp_src, mo_src = ak.Source(a.keypoints), ak.Source(a.morphemes)
    takes, ids, _, _ = ak.scan(kp_src)
    if a.take not in takes:
        print(f'키포인트에 {a.take} 없음'); return 1
    mname = next((n for n in mo_src.names if a.take in n and 'morpheme' in n), None)
    if not mname:
        print(f'형태소에 {a.take} 없음'); return 1
    m = mo_src.read_json(mname)
    seg = m['data'][0]
    if a.segment_gloss:  # 문장 촬영본: 해당 단어 구간만
        seg = next((s for s in m['data'] if s['attributes'][0]['name'] == a.segment_gloss), None)
        if not seg:
            print(f'{a.take}에 {a.segment_gloss} 구간 없음'); return 1
    kp = ak.extract(kp_src, takes[a.take], ids[a.take])
    mm = {'metaData': {'duration': m['metaData']['duration']},
          'data': [{'start': seg['start'], 'end': seg['end'], 'attributes': [{'name': a.gloss}]}]}
    frames, _, stats = rv.retarget(kp, rv.load_rest(), body_front=rv.BodyFront(), morpheme=mm, pad_sec=a.pad)
    if not stats['trim'].startswith('morpheme'):
        print('형태소 구간과 시간축이 맞지 않아 만들지 않음'); return 1

    senses = load_senses()
    used = {v['id'] for v in senses['variants']}
    vid = next(f'v{i:04d}' for i in range(1, 10000) if f'v{i:04d}' not in used and not (OUT / f'v{i:04d}.json').exists())
    clip = rv.build_clip(kp, frames, stats, f'[{a.gloss}]')
    clip['motion_id'] = f"EXTSRC-{kp['actor']}-WORD-{vid}"
    clip['label'] = f"[{a.gloss}] 사전 #{a.sense} · {a.take} 단어 영상"
    clip['retarget']['source_sentence'] = a.take
    clip['retarget']['gloss'] = a.gloss
    (OUT / f'{vid}.json').write_text(json.dumps(clip, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    senses['variants'] = [v for v in senses['variants'] if not (v['gloss'] == a.gloss and v['sense_id'] == a.sense)]
    senses['variants'].append({'gloss': a.gloss, 'id': vid, 'path': f'/motions/extsrc_gloss/{vid}.json', 'sense_id': a.sense,
                               'verdict': '일치', 'source_take': a.take, 'segment_sec': [seg['start'], seg['end']],
                               'duration': clip['duration'], 'evidence': a.evidence})
    SENSES.write_text(json.dumps(senses, ensure_ascii=False, indent=1), encoding='utf-8')
    print(f'추가: {vid} ({a.gloss}, 사전 #{a.sense}) 길이 {clip["duration"]}초')
    return 0


if __name__ == '__main__':
    sys.exit(main())
