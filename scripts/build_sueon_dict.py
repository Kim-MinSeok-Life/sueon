#!/usr/bin/env python3
"""수어온사전 동작을 만든다: 단어 1개 = 수어 표현 1개.

- 단어 정의는 data/sueon_dict.json에 있다(단어 번호, 화면 글자, 받아들일 입력 말, 대응하는 국립국어원 한국수어사전 번호,
  동작을 잘라 올 외부 데이터 수어 영상 촬영 이름과 그 안의 수어 단어 이름. 필요하면 pad_before·pad_after로 앞뒤 여유(초)의 상한).
- 정의에 적힌 촬영의 3D 키포인트에서 그 단어 구간만 잘라 scripts/retarget_vrm.py로 아바타에 옮긴다(수학적 리타기팅. AI 학습·생성 아님).
- 결과: public/motions/sueon_dict/<파일>.json, public/motions/sueon_dict/index.json
- 대조 결과(checks)는 정의 파일에 적힌 것을 index.json으로 그대로 옮긴다. 이 스크립트가 대조를 하지는 않는다.

준비: 환경 변수 SUEON_KEYPOINTS(촬영별 .npz 폴더), SUEON_SEGMENTS(라벨 .jsonl 폴더)
사용: python scripts/build_sueon_dict.py [--only 돕다-1,필요-1] [--out-dir <폴더>] [--pad 0.15]
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import extsrc_keypoints as ak
import retarget_vrm as rv

ROOT = Path(__file__).resolve().parents[1]
DEFS = ROOT / 'data/sueon_dict.json'
OUT = ROOT / 'public/motions/sueon_dict'
LABELS = {'SEN': '[라벨]01_real_sen_morpheme.jsonl', 'WORD': '[라벨]01_real_word_morpheme.jsonl'}


def segment(label: dict, gloss: str, nth: int = 0):
    """라벨에서 수어 단어 이름이 gloss인 nth번째 구간."""
    hits = [s for s in label['data'] if s['attributes'][0]['name'] == gloss]
    return hits[nth] if len(hits) > nth else None


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--only', default='', help='쉼표로 나눈 단어 번호만 만든다')
    ap.add_argument('--out-dir', default=str(OUT))
    ap.add_argument('--pad', type=float, default=0.15, help='구간 앞뒤 여유(초)')
    a = ap.parse_args(argv)
    kp_dir, seg_dir = os.environ.get('SUEON_KEYPOINTS'), os.environ.get('SUEON_SEGMENTS')
    if not kp_dir or not seg_dir:
        print('환경 변수 SUEON_KEYPOINTS, SUEON_SEGMENTS가 필요합니다'); return 1
    defs = json.loads(DEFS.read_text(encoding='utf-8'))
    only = {x for x in a.only.split(',') if x}
    out = Path(a.out_dir); out.mkdir(parents=True, exist_ok=True)

    kp_src = ak.Source(kp_dir)
    takes, ids, _, _ = ak.scan(kp_src)
    label_src: dict[str, ak.Source] = {}
    rest, front = rv.load_rest(), rv.BodyFront()
    items, failed = {}, []
    for e in defs['entries']:
        src = e.get('source')
        if only and e['id'] not in only:
            continue
        if not src or src.get('dataset') != 'extsrc_sign_video':
            continue   # 다른 데이터에서 온 동작(재난 안전 수어 데이터 등)은 따로 만든 파일을 정의에서 가리킨다
        take = src['take']
        kind = 'WORD' if '_WORD' in take else 'SEN'
        ls = label_src.get(kind) or label_src.setdefault(kind, ak.Source(Path(seg_dir) / LABELS[kind]))
        name = next((n for n in ls.names if take in n), None)
        if take not in takes or not name:
            failed.append((e['id'], f'{take}: 키포인트 또는 라벨 없음')); continue
        label = ls.read_json(name)
        seg = segment(label, src['gloss'], src.get('nth', 0))
        if not seg:
            failed.append((e['id'], f"{take}: 라벨에 '{src['gloss']}' 구간 없음")); continue
        kp = ak.extract(kp_src, takes[take], ids[take])
        # 앞뒤 여유는 이웃 수어와의 간격의 절반을 넘지 않게 한다(이웃 수어의 시작·끝이 섞여 들어오지 않게).
        prev_end = max((s['end'] for s in label['data'] if s['end'] <= seg['start']), default=None)
        next_start = min((s['start'] for s in label['data'] if s['start'] >= seg['end']), default=None)
        pad0 = a.pad if prev_end is None else min(a.pad, max(0.0, (seg['start'] - prev_end) / 2))
        pad1 = a.pad if next_start is None else min(a.pad, max(0.0, (next_start - seg['end']) / 2))
        # 정의에 pad_before·pad_after(초)가 있으면 그 값을 넘지 않게 한다(이웃 수어로 넘어가는 손 모양이 일찍 시작되는 촬영에 쓴다).
        if 'pad_before' in src:
            pad0 = min(pad0, float(src['pad_before']))
        if 'pad_after' in src:
            pad1 = min(pad1, float(src['pad_after']))
        mm = {'metaData': {'duration': label['metaData']['duration']},
              'data': [{'start': max(0.0, seg['start'] - pad0), 'end': seg['end'] + pad1, 'attributes': [{'name': e['id']}]}]}
        frames, _, stats = rv.retarget(kp, rest, body_front=front, morpheme=mm, pad_sec=0.0)
        if not stats['trim'].startswith('morpheme'):
            failed.append((e['id'], f'{take}: 키포인트 길이가 라벨의 영상 길이와 맞지 않아 구간을 자를 수 없음')); continue
        clip = rv.build_clip(kp, frames, stats, f"[{e['label']}]")
        clip['motion_id'] = f"SUEON-DICT-{e['file']}"
        clip['label'] = f"[{e['label']}] 수어온사전 {e['id']} · 외부 데이터 수어 영상 {take}"
        clip['retarget']['gloss'] = e['id']
        clip['retarget']['segment_sec'] = [seg['start'], seg['end']]
        (out / f"{e['file']}.json").write_text(json.dumps(clip, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        items[e['id']] = {'file': e['file'], 'path': f"/motions/sueon_dict/{e['file']}.json", 'label': e['label'],
                          'inputs': e.get('inputs', []), 'nikl': e.get('nikl', []),
                          'source': {**src, 'segment_sec': [seg['start'], seg['end']]},
                          'duration': clip['duration'], 'checks': e.get('checks', {}),
                          **({'usage': e['usage']} if e.get('usage') else {})}
        print(f"{e['id']}: {e['file']} {take} '{src['gloss']}' {seg['start']:.2f}~{seg['end']:.2f}초 → {clip['duration']}초")
    if not only:
        idx = {'format': 'sueon-dict/v1',
               'description': '수어온사전: 단어 1개에 수어 표현 1개. 외부 데이터 수어 영상의 3D 키포인트에서 단어 구간을 잘라 아바타에 옮긴 동작과, '
                              '국립국어원 한국수어사전 번호·대조 결과. 대조는 자체 대조이며 농인 전문가 감수 전이다.',
               'pad_sec': a.pad, 'count': len(items), 'items': items}
        (out / 'index.json').write_text(json.dumps(idx, ensure_ascii=False, indent=1), encoding='utf-8')
    for i, why in failed:
        print(f'만들지 못함 {i}: {why}')
    print(f'만든 동작 {len(items)}개, 만들지 못한 것 {len(failed)}개')
    return 0


if __name__ == '__main__':
    sys.exit(main())
