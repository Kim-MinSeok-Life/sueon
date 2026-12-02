#!/usr/bin/env python3
"""AI-Hub 재난안전 수어 데이터 압축 파일(이름은 .zip, 실제는 7z 통 압축)을 파일 하나씩 흘려 읽어 전부 뽑아 둔다.

원본 JSON 하나 → .npz 하나(압축 안의 폴더 구조 그대로):
  - landmarks 안의 좌표 배열(프레임 × 값)은 32비트 실수 배열로 저장한다(키 이름 그대로).
  - 좌표 배열을 뺀 나머지 전부(metadata, 한국어 문장, 수어 단어 구간, 비수지 기호, 카메라 값 등)는 JSON 글자 그대로 'meta'에 넣는다.
  - 숫자 배열로 바꿀 수 없는 landmarks 항목은 바꾸지 않고 meta에 그대로 둔다(잃는 것 없음).
압축을 디스크에 풀지 않는다(풀면 54GB). 원본 압축 파일은 읽기만 한다. 결과물은 AI-Hub 파생 자료이므로 Git에 넣지 않는 폴더에 쓴다.

준비: py7zr, numpy
실행:  python scripts/extract_disaster_archive.py extract <압축 파일> --out <추출 폴더>/disaster [--limit N]
점검:  python scripts/extract_disaster_archive.py verify  <압축 파일> --out <추출 폴더>/disaster --report <보고서.json>
        (모든 파일의 모든 값을 원본과 다시 비교한다. 문제가 하나도 없을 때만 통과)
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

import numpy as np


def split(d: dict):
    """원본 JSON → (좌표 배열들, 나머지 meta). 좌표 배열 자리에는 모양만 남긴다"""
    arrays = {}; meta = dict(d)
    lm = d.get('landmarks')
    if isinstance(lm, dict):
        keep = {}
        for k, v in lm.items():
            arr = None
            if isinstance(v, list) and v and all(isinstance(fr, list) for fr in v):
                widths = {len(fr) for fr in v}
                if len(widths) == 1 and widths != {0}:
                    try:
                        a64 = np.asarray(v, dtype=np.float64)
                        if a64.ndim == 2:
                            arr = a64
                    except (TypeError, ValueError):
                        arr = None
            if arr is None:
                keep[k] = v                     # 숫자 배열이 아니면 그대로 둔다
            else:
                arrays[k] = arr
                keep[k] = {'__array__': list(arr.shape)}
        meta['landmarks'] = keep
    return arrays, meta


def restore(npz_path: str) -> dict:
    """뽑아 둔 .npz → 원본 JSON과 같은 구조의 dict(좌표 배열은 숫자 목록으로 되돌린다. 32비트로 저장한 값은 그 정밀도까지)"""
    z = np.load(npz_path)
    d = json.loads(str(z['meta']))
    lm = d.get('landmarks')
    if isinstance(lm, dict):
        for k in list(lm):
            if 'lm__' + k in z.files:
                lm[k] = z['lm__' + k].astype(np.float64).tolist()
    return d


def dst_path(out: str, entry: str) -> str:
    return os.path.join(out, *entry.replace('\\', '/').split('/'))[:-5] + '.npz'


class Stream:
    """py7zr가 파일 하나를 다 풀 때마다 handle(이름, 바이트)을 부른다(메모리에 파일 하나만)"""

    def __init__(self, src, handle, targets=None):
        import py7zr
        from py7zr.io import Py7zIO, WriterFactory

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
                if self.buf is not None:
                    handle(self.name, bytes(self.buf))
                    self.buf = None

        class Factory(WriterFactory):
            def create(self, filename):
                return Mem(filename)

        with py7zr.SevenZipFile(src, 'r') as z:
            self.files = [f.filename for f in z.list() if not f.is_directory]
            if targets is None:
                z.extractall(factory=Factory())
            else:
                z.extract(targets=targets(self.files), factory=Factory())


def cmd_extract(a):
    os.makedirs(a.out, exist_ok=True)
    st = {'new': 0, 'skip': 0, 'bytes_in': 0, 'bytes_out': 0, 'worst': 0.0, 'problems': [], 't0': time.time(), 'kept_raw': 0}

    def handle(name, raw):
        if not name.lower().endswith('.json'):
            st['problems'].append((name, 'JSON이 아닌 파일')); return
        dst = dst_path(a.out, name)
        if os.path.exists(dst) and not a.force:
            st['skip'] += 1; return
        try:
            d = json.loads(raw.decode('utf-8-sig'))
        except Exception as e:
            st['problems'].append((name, f'JSON 읽기 실패 {e}')); return
        arrays, meta = split(d)
        pack = {}
        for k, a64 in arrays.items():
            a32 = a64.astype(np.float32)
            err = float(np.max(np.abs(a64 - a32.astype(np.float64)) / np.maximum(1.0, np.abs(a64)))) if a64.size else 0.0
            st['worst'] = max(st['worst'], err)
            if err > 1e-6 or not np.all(np.isfinite(a64)):
                # 32비트로 담으면 달라지는 값이 있으면 64비트 그대로 저장한다
                pack['lm__' + k] = a64; st['kept_raw'] += 1
            else:
                pack['lm__' + k] = a32
        if isinstance(d.get('landmarks'), dict):
            st['kept_raw'] += 0
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        np.savez_compressed(dst + '.part.npz', meta=np.array(json.dumps(meta, ensure_ascii=False)), entry=np.array(name),
                            source_bytes=np.array(len(raw)), **pack)
        os.replace(dst + '.part.npz', dst)
        st['new'] += 1; st['bytes_in'] += len(raw); st['bytes_out'] += os.path.getsize(dst)
        if st['new'] % 500 == 0:
            print(f"  {st['new']}개 {time.time()-st['t0']:.0f}초, 원본 {st['bytes_in']/1e9:.2f}GB → 저장 {st['bytes_out']/1e9:.2f}GB", flush=True)

    s = Stream(a.archive, handle, targets=(lambda files: files[:a.limit]) if a.limit else None)
    dt = time.time() - st['t0']
    print(f"끝: 압축 안 파일 {len(s.files)}개, 새로 {st['new']}개, 이미 있음 {st['skip']}개, {dt:.0f}초, 원본 {st['bytes_in']/1e9:.2f}GB → 저장 {st['bytes_out']/1e9:.2f}GB, "
          f"32비트 저장의 상대 오차 최대 {st['worst']:.2e}, 64비트로 둔 배열 {st['kept_raw']}개, 문제 {len(st['problems'])}개 {st['problems'][:5]}", flush=True)
    if st['problems']:
        with open(os.path.join(a.out, '_problems.jsonl'), 'a', encoding='utf-8') as f:
            for p in st['problems']:
                f.write(json.dumps(p, ensure_ascii=False) + '\n')
    return 0 if not st['problems'] else 1


def cmd_verify(a):
    st = {'n': 0, 'bad': [], 'worst': 0.0, 'frames': 0, 't0': time.time(), 'seen': set(), 'keys': {}}

    def handle(name, raw):
        st['n'] += 1; st['seen'].add(name)
        dst = dst_path(a.out, name)
        if not os.path.exists(dst):
            st['bad'].append((name, 'npz 없음')); return
        try:
            d = json.loads(raw.decode('utf-8-sig')); z = np.load(dst)
            arrays, meta = split(d)
            if json.loads(str(z['meta'])) != meta:
                st['bad'].append((name, 'meta가 원본과 다름')); return
            if str(z['entry']) != name or int(z['source_bytes']) != len(raw):
                st['bad'].append((name, '원본 경로·크기 기록이 다름')); return
            have = {k[4:] for k in z.files if k.startswith('lm__')}
            if have != set(arrays):
                st['bad'].append((name, f'배열 키 다름 {sorted(have ^ set(arrays))}')); return
            for k, a64 in arrays.items():
                e = z['lm__' + k].astype(np.float64)
                st['keys'][k] = st['keys'].get(k, 0) + 1
                if e.shape != a64.shape:
                    st['bad'].append((name, f'{k} 모양 다름')); return
                err = float(np.max(np.abs(a64 - e) / np.maximum(1.0, np.abs(a64)))) if a64.size else 0.0
                st['worst'] = max(st['worst'], err)
                if not (err <= 1e-6):
                    st['bad'].append((name, f'{k} 상대 오차 {err:.2e}')); return
            if arrays:
                st['frames'] += max(v.shape[0] for v in arrays.values())
        except Exception as e:
            st['bad'].append((name, f'비교 중 오류 {e}'))
        if st['n'] % 1000 == 0:
            print(f"  {st['n']}개 {time.time()-st['t0']:.0f}초, 문제 {len(st['bad'])}개", flush=True)

    s = Stream(a.archive, handle, targets=(lambda files: files[:a.limit]) if a.limit else None)
    if a.limit:   # 시험용: 앞의 몇 개만 비교
        print(f"시험 비교 {st['n']}개, 문제 {len(st['bad'])}개 {st['bad'][:3]}, 상대 오차 최대 {st['worst']:.2e}, 배열 종류 {st['keys']}", flush=True)
        return 0 if not st['bad'] else 1
    not_seen = sorted(set(s.files) - st['seen'])
    extra = []
    want = {os.path.normcase(dst_path(a.out, f)) for f in s.files}
    for dp, _, fns in os.walk(a.out):
        for f in fns:
            if f.endswith('.npz') and os.path.normcase(os.path.join(dp, f)) not in want:
                extra.append(os.path.join(dp, f))
    ok = not st['bad'] and not not_seen and not extra and st['n'] == len(s.files)
    rep = {'archive': os.path.basename(a.archive), 'ok': ok, 'files_in_archive': len(s.files), 'compared': st['n'], 'frames': st['frames'],
           'worst_relative_error': st['worst'], 'array_keys': st['keys'], 'problems': st['bad'], 'not_streamed': not_seen, 'extra_or_partial_files': extra,
           'checked_at': time.strftime('%Y-%m-%d %H:%M:%S'), 'seconds': round(time.time() - st['t0'])}
    if a.report:
        os.makedirs(os.path.dirname(os.path.abspath(a.report)), exist_ok=True)
        with open(a.report, 'w', encoding='utf-8') as f:
            json.dump(rep, f, ensure_ascii=False, indent=1)
    print(f"{'통과' if ok else '실패'}: 압축 안 {len(s.files)}개 중 {st['n']}개 전부 비교, 문제 {len(st['bad'])}개 {st['bad'][:3]}, 못 읽은 것 {len(not_seen)}개, 남거나 쓰다 만 파일 {len(extra)}개, "
          f"상대 오차 최대 {st['worst']:.2e}, 좌표 배열 종류 {st['keys']}, {time.time()-st['t0']:.0f}초", flush=True)
    return 0 if ok else 1


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    e = sub.add_parser('extract'); e.add_argument('archive'); e.add_argument('--out', required=True)
    e.add_argument('--limit', type=int, default=0); e.add_argument('--force', action='store_true'); e.set_defaults(fn=cmd_extract)
    v = sub.add_parser('verify'); v.add_argument('archive'); v.add_argument('--out', required=True); v.add_argument('--report', default=''); v.add_argument('--limit', type=int, default=0); v.set_defaults(fn=cmd_verify)
    a = ap.parse_args()
    return a.fn(a)


if __name__ == '__main__':
    sys.exit(main())
