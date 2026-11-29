#!/usr/bin/env python3
"""외부 데이터 「재난 안전 정보 전달을 위한 수어영상 데이터」 형태소·비수지 JSON에서 한국어 문장 ↔ 수어 글로스 짝을 뽑는다.

- 공식 설명(외부 데이터 데이터 페이지 '어노테이션 포맷'): 파일마다 한국어 문장(Korean text), 수지 스크립트
  sign_gestures_both / sign_gestures_strong / sign_gestures_weak(gloss_id, express, position, direction, start, end, sentence_loc),
  비수지 nms_script(Hno, Mo1, Ebf … start, end, descriptor), metaData(id, signer, translater …).
- 키 이름의 대소문자·띄어쓰기가 설명과 다를 수 있어, 비슷한 이름을 찾아 읽는다. 처음 몇 개 파일의 실제 키를 출력해 확인한다.
- 좌표(landmarks)는 읽지 않는다. 결과는 문법 근거·채점용 짝 목록(JSON Lines)이며 로컬 전용이다(외부 데이터 원본 파생, Git 금지).

사용: python scripts/extract_ksl_pairs.py "extsrc_data/재난안전_수어/2.형태소_비수지(json)_VL.zip" ../nikl_data/ksl_pairs_VL.jsonl
"""
from __future__ import annotations

import json
import sys
import zipfile


def find_key(d: dict, *cands: str):
    norm = {k.lower().replace(' ', '').replace('_', ''): k for k in d}
    for c in cands:
        k = norm.get(c.lower().replace(' ', '').replace('_', ''))
        if k is not None:
            return d[k]
    return None


def gestures(d: dict, name: str) -> list[dict]:
    g = find_key(d, name) or []
    out = []
    for x in g if isinstance(g, list) else []:
        if not isinstance(x, dict):
            continue
        out.append({
            'gloss': find_key(x, 'gloss_id', 'gloss'),
            'express': find_key(x, 'express'),
            'position': find_key(x, 'position'),
            'direction': find_key(x, 'direction'),
            'start': find_key(x, 'start'),
            'end': find_key(x, 'end'),
            'sentence_loc': find_key(x, 'sentence_loc'),
        })
    return sorted(out, key=lambda e: (e['start'] is None, e['start'] or 0))


def rows_from(d: dict, name: str):
    ko = find_key(d, 'korean_text', 'korean', 'koreantext', 'korean text')
    if not isinstance(ko, str):
        return None
    meta = find_key(d, 'metaData', 'metadata') or {}
    sc = find_key(d, 'sign_script') or d  # 실제 파일: 수지 스크립트가 sign_script 아래에 있음
    return {
        'file': name.rsplit('/', 1)[-1],
        'korean': ko.strip(),
        'both': gestures(sc, 'sign_gestures_both'),
        'strong': gestures(sc, 'sign_gestures_strong'),
        'weak': gestures(sc, 'sign_gestures_weak'),
        'nms': find_key(d, 'nms_script') or [],
        'signer': find_key(meta, 'signer') if isinstance(meta, dict) else None,
        'translater': find_key(meta, 'translater', 'translator') if isinstance(meta, dict) else None,
        'augment': find_key(meta, 'augment') if isinstance(meta, dict) else None,
    }


def main_7z(src: str, dst: str) -> None:
    """이름이 .zip이지만 실제로는 7z(통 압축)인 파일: 파일마다 메모리에서 읽어 짝만 뽑고 디스크에는 쓰지 않는다"""
    import py7zr
    from py7zr.io import Py7zIO, WriterFactory

    out = open(dst, 'w', encoding='utf-8')
    stat = {'ok': 0, 'skip': 0, 'shown': 0}

    class Mem(Py7zIO):
        def __init__(self, name):
            self.name, self.buf = name, bytearray()
        def write(self, b):
            self.buf += b
            return len(b)
        def read(self, size=None):
            return b''
        def seek(self, offset, whence=0):
            return 0
        def flush(self):
            pass
        def size(self):
            return len(self.buf)
        def close(self):
            if not self.name.lower().endswith('.json'):
                return
            try:
                d = json.loads(bytes(self.buf).decode('utf-8-sig'))
            except Exception as e:
                stat['skip'] += 1
                return
            if stat['shown'] < 3:
                print('키 확인:', self.name, list(d.keys()))
                stat['shown'] += 1
            row = rows_from(d, self.name)
            if row is None:
                stat['skip'] += 1
                return
            out.write(json.dumps(row, ensure_ascii=False) + chr(10))
            stat['ok'] += 1
            if stat['ok'] % 2000 == 0:
                print(stat['ok'], '짝', flush=True)
            self.buf = bytearray()

    class Factory(WriterFactory):
        def create(self, filename):
            return Mem(filename)

    with py7zr.SevenZipFile(src, 'r') as z:
        z.extractall(factory=Factory())
    out.close()
    print(f"끝: 짝 {stat['ok']}개, 건너뜀 {stat['skip']}개 → {dst}")


def main(src: str, dst: str) -> None:
    with open(src, 'rb') as f:
        if f.read(6) == bytes([0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]):
            return main_7z(src, dst)
    z = zipfile.ZipFile(src)
    names = [n for n in z.namelist() if n.lower().endswith('.json')]
    print('JSON 파일', len(names))
    n_ok = n_skip = 0
    with open(dst, 'w', encoding='utf-8') as f:
        for i, n in enumerate(names):
            try:
                d = json.loads(z.read(n).decode('utf-8-sig'))
            except Exception as e:
                n_skip += 1
                print('읽기 실패', n, e)
                continue
            if i < 3:
                print('키 확인:', n, list(d.keys()))
            ko = find_key(d, 'korean_text', 'korean', 'koreantext', 'korean text')
            if not isinstance(ko, str):
                n_skip += 1
                continue
            meta = find_key(d, 'metaData', 'metadata') or {}
            row = {
                'file': n.rsplit('/', 1)[-1],
                'korean': ko.strip(),
                'both': gestures(d, 'sign_gestures_both'),
                'strong': gestures(d, 'sign_gestures_strong'),
                'weak': gestures(d, 'sign_gestures_weak'),
                'nms': find_key(d, 'nms_script') or [],
                'signer': find_key(meta, 'signer') if isinstance(meta, dict) else None,
                'translater': find_key(meta, 'translater', 'translator') if isinstance(meta, dict) else None,
            }
            f.write(json.dumps(row, ensure_ascii=False) + '\n')
            n_ok += 1
            if n_ok % 5000 == 0:
                print(n_ok, '짝')
    print(f'끝: 짝 {n_ok}개, 건너뜀 {n_skip}개 → {dst}')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
