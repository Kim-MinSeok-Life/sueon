#!/usr/bin/env python3
"""외부 데이터 수어 영상(데이터셋 103) 원본 압축 파일에서 내용을 작은 파일로 다시 묶어 보관한다.

목적: 원본 압축 파일(수십 GB)을 지운 뒤에도 같은 작업(단어 구간 찾기, 아바타 동작 만들기)을 다시 할 수 있게 한다.
원본 압축 파일은 읽기만 한다. 결과물은 외부 데이터 파생 자료이므로 Git에 넣지 않는다(로컬 전용 폴더에 쓴다).

  segments  : 단어 구간(morpheme) 압축 파일 → 영상 하나당 한 줄(JSONL). 원본 JSON의 내용을 그대로 담는다
  keypoints : 좌표(keypoint) 압축 파일 → 영상 하나당 .npz 하나. 프레임마다 있던 좌표 배열을 그대로(32비트 실수) 쌓는다

사용 예:
  python scripts/extract_extsrc_archive.py segments "<morpheme.zip>" --out <추출 폴더>/segments
  python scripts/extract_extsrc_archive.py keypoints "<keypoint.zip>" --out <추출 폴더>/keypoints --cams F --takes-file takes.txt
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import zipfile
from collections import defaultdict

import numpy as np

sys.stdout.reconfigure(encoding='utf-8')
TAKE_RE = re.compile(r'(NIA_SL_(?:WORD|SEN|FS)\d+_(?:REAL|SYN|CROWD)\d+_[FUDLR])')
FRAME_RE = re.compile(r'_(\d{6,})_keypoints\.json$')
KEYS = ('pose_keypoints_2d', 'face_keypoints_2d', 'hand_left_keypoints_2d', 'hand_right_keypoints_2d',
        'pose_keypoints_3d', 'face_keypoints_3d', 'hand_left_keypoints_3d', 'hand_right_keypoints_3d')


def cmd_segments(a):
    os.makedirs(a.out, exist_ok=True)
    z = zipfile.ZipFile(a.archive)
    name = os.path.splitext(os.path.basename(a.archive))[0]
    parent = os.path.basename(os.path.dirname(os.path.dirname(a.archive))) if '2.Validation' in a.archive else ''
    out = os.path.join(a.out, f"{name}{'_validation' if parent else ''}.jsonl")
    n = bad = 0
    t0 = time.time()
    with open(out, 'w', encoding='utf-8') as f:
        for i in z.infolist():
            if i.is_dir() or not i.filename.endswith('.json'):
                continue
            m = TAKE_RE.search(i.filename)
            try:
                j = json.loads(z.read(i).decode('utf-8-sig'))
            except Exception as e:
                bad += 1
                f.write(json.dumps({'entry': i.filename, 'error': str(e)}, ensure_ascii=False) + '\n')
                continue
            f.write(json.dumps({'take': m.group(1) if m else None, 'entry': i.filename, 'json': j}, ensure_ascii=False) + '\n')
            n += 1
    print(f'{name}: {n}개 기록, 못 읽은 것 {bad}개, {time.time()-t0:.0f}초 → {out}', flush=True)


def cmd_keypoints(a):
    os.makedirs(a.out, exist_ok=True)
    cams = set(a.cams.split(',')) if a.cams else None
    want = None
    if a.takes_file:
        want = {l.strip() for l in open(a.takes_file, encoding='utf-8') if l.strip()}
    z = zipfile.ZipFile(a.archive)
    by_take = defaultdict(list)
    for i in z.infolist():
        if i.is_dir():
            continue
        m = TAKE_RE.search(i.filename); fm = FRAME_RE.search(i.filename)
        if not m or not fm:
            continue
        take = m.group(1)
        if cams and take[-1] not in cams:
            continue
        if want is not None and take not in want:
            continue
        by_take[take].append((int(fm.group(1)), i))
    takes = sorted(by_take)
    if a.limit:
        takes = takes[:a.limit]
    print(f'{os.path.basename(a.archive)}: 대상 영상 {len(takes)}개', flush=True)
    t0 = time.time(); done = skipped = 0; total_bytes = 0; problems = []
    for take in takes:
        dst = os.path.join(a.out, take + '.npz')
        frames = sorted(by_take[take])
        if os.path.exists(dst) and not a.force:
            skipped += 1
            continue
        arrs = {k: [] for k in KEYS}; nums = []; cam0 = None; cam_changed = False; people_n = set(); unreadable = []
        for num, info in frames:
            try:
                j = json.loads(z.read(info))
            except Exception:
                # 원본 압축 안의 프레임 파일이 비어 있거나(0바이트) 깨진 경우: 프레임 번호는 남기고 값은 비워 둔다(NaN)
                unreadable.append(num); nums.append(num)
                for k in KEYS:
                    arrs[k].append([])
                continue
            ppl = j.get('people')
            p = ppl[0] if isinstance(ppl, list) else ppl
            people_n.add(len(ppl) if isinstance(ppl, list) else 1)
            for k in KEYS:
                arrs[k].append(p.get(k) or [])
            nums.append(num)
            cp = j.get('camparam')
            if cam0 is None:
                cam0 = cp
            elif cp != cam0:
                cam_changed = True
        pack = {}
        for k in KEYS:
            lens = {len(v) for i, v in enumerate(arrs[k]) if nums[i] not in unreadable}
            width = max(lens) if lens else 0
            if len(lens) > 1:
                problems.append((take, k, sorted(lens)))
            arrs[k] = [v + [float('nan')] * (width - len(v)) for v in arrs[k]]
            pack[k] = np.asarray(arrs[k], dtype=np.float32)
        if unreadable:
            problems.append((take, '원본 프레임 파일이 비었거나 깨짐', unreadable))
        if cam_changed or people_n - {1}:
            problems.append((take, 'camparam 변함' if cam_changed else f'사람 수 {sorted(people_n)}'))
        np.savez_compressed(dst + '.part.npz', frame_numbers=np.asarray(nums, dtype=np.int32),
                            unreadable_frames=np.asarray(unreadable, dtype=np.int32),
                            camparam=np.array(json.dumps(cam0, ensure_ascii=False)),
                            source=np.array(json.dumps({'archive': os.path.basename(a.archive), 'take': take, 'frames': len(nums),
                                                        'first_entry': frames[0][1].filename}, ensure_ascii=False)), **pack)
        os.replace(dst + '.part.npz', dst)
        total_bytes += os.path.getsize(dst); done += 1
        if done % 200 == 0:
            print(f'  {done}/{len(takes)} {time.time()-t0:.0f}초 누적 {total_bytes/1e6:.0f}MB', flush=True)
    dt = time.time() - t0
    print(f'끝: 새로 {done}개, 이미 있음 {skipped}개, {dt:.0f}초, {total_bytes/1e6:.1f}MB'
          + (f', 영상당 {dt/done:.2f}초·{total_bytes/done/1e3:.0f}KB' if done else ''), flush=True)
    if problems:
        print('확인 필요', len(problems), problems[:10], flush=True)
        with open(os.path.join(a.out, '_problems.jsonl'), 'a', encoding='utf-8') as f:
            for p in problems:
                f.write(json.dumps(p, ensure_ascii=False) + '\n')


def cmd_verify_segments(a):
    """뽑아 둔 JSONL이 압축 파일의 모든 JSON과 내용이 같은지 전부 비교한다"""
    z = zipfile.ZipFile(a.archive)
    want = {i.filename for i in z.infolist() if not i.is_dir() and i.filename.endswith('.json')}
    seen = set(); diff = []
    with open(a.extracted, encoding='utf-8') as f:
        for line in f:
            r = json.loads(line)
            if 'error' in r:
                diff.append((r['entry'], '추출 때 못 읽음')); continue
            seen.add(r['entry'])
            if json.loads(z.read(r['entry']).decode('utf-8-sig')) != r['json']:
                diff.append((r['entry'], '내용 다름'))
    missing = want - seen
    ok = not diff and not missing and len(seen) == len(want)
    print(f"{'통과' if ok else '실패'}: 압축 안 {len(want)}개, 뽑은 것 {len(seen)}개, 빠진 것 {len(missing)}개, 다른 것 {len(diff)}개 {diff[:3]}", flush=True)
    return 0 if ok else 1


def cmd_verify_keypoints(a):
    """압축 파일의 모든 영상에 .npz가 있고 프레임 수가 같은지 전부 확인하고, 일부 영상은 값까지 비교한다"""
    import random
    cams = set(a.cams.split(',')) if a.cams else None
    z = zipfile.ZipFile(a.archive)
    by_take = defaultdict(list)
    for i in z.infolist():
        m = TAKE_RE.search(i.filename); fm = FRAME_RE.search(i.filename)
        if i.is_dir() or not m or not fm:
            continue
        if cams and m.group(1)[-1] not in cams:
            continue
        by_take[m.group(1)].append((int(fm.group(1)), i))
    missing = []; count_diff = []
    for take, frames in by_take.items():
        p = os.path.join(a.out, take + '.npz')
        if not os.path.exists(p):
            missing.append(take); continue
        try:
            nums = np.load(p)['frame_numbers']
        except Exception as e:
            count_diff.append((take, f'파일 읽기 실패 {e}')); continue
        if list(nums) != sorted(n for n, _ in frames):
            count_diff.append((take, len(nums), len(frames)))
    random.seed(a.seed)
    sample = random.sample(sorted(set(by_take) - set(missing)), min(a.sample, len(by_take) - len(missing)))
    worst = 0.0; value_bad = []
    for take in sample:
        d = np.load(os.path.join(a.out, take + '.npz')); frames = sorted(by_take[take])
        for idx in sorted({0, len(frames) // 2, len(frames) - 1}):
            try:
                ppl = json.loads(z.read(frames[idx][1]))['people']
            except Exception:
                # 원본 프레임이 비어 있으면 추출물에도 그 프레임이 '못 읽음'으로 적혀 있어야 한다
                if 'unreadable_frames' not in d.files or frames[idx][0] not in set(d['unreadable_frames'].tolist()):
                    value_bad.append((take, '원본이 빈 프레임인데 표시 없음', idx, 0.0))
                continue
            p = ppl[0] if isinstance(ppl, list) else ppl
            for k in KEYS:
                o = np.asarray(p.get(k) or [], dtype=np.float64); e = d[k][idx].astype(np.float64)[:len(o)]
                if len(o) == 0:
                    continue
                # 32비트 실수로 저장했으므로 값 크기에 비례한 반올림 차이만 허용
                err = float(np.max(np.abs(o - e) / np.maximum(1.0, np.abs(o))))
                worst = max(worst, err)
                if err > 1e-6:
                    value_bad.append((take, k, idx, err))
    ok = not missing and not count_diff and not value_bad
    print(f"{'통과' if ok else '실패'}: 영상 {len(by_take)}개, .npz 없는 것 {len(missing)}개 {missing[:3]}, 프레임 수 다른 것 {len(count_diff)}개 {count_diff[:3]}, "
          f"값 비교 {len(sample)}개 영상(상대 오차 최대 {worst:.2e}), 값이 다른 것 {len(value_bad)}개 {value_bad[:3]}", flush=True)
    return 0 if ok else 1


_ZIPS = {}


def _full_check_take(job):
    """영상 하나를 원본 압축 파일의 모든 프레임·모든 값과 비교한다(전수 점검용, 프로세스마다 압축 파일을 한 번만 연다)"""
    archive, out, take, entries = job
    z = _ZIPS.get(archive)
    if z is None:
        z = _ZIPS[archive] = zipfile.ZipFile(archive)
    res = {'take': take, 'problems': [], 'worst': 0.0, 'frames': len(entries), 'unreadable': [], 'versions': {}, 'person_ids': {}, 'extra_keys': []}
    p = os.path.join(out, take + '.npz')
    if not os.path.exists(p):
        res['problems'].append('npz 없음'); return res
    try:
        d = np.load(p); arr = {k: d[k] for k in KEYS}; nums = d['frame_numbers'].tolist()
        unread = set(d['unreadable_frames'].tolist()) if 'unreadable_frames' in d.files else set()
        cam0 = json.loads(str(d['camparam']))
    except Exception as e:
        res['problems'].append(f'npz 읽기 실패 {e}'); return res
    if nums != [n for n, _ in entries]:
        res['problems'].append(f'프레임 번호 다름(npz {len(nums)}개, 원본 {len(entries)}개)'); return res
    for k in KEYS:
        if arr[k].shape[0] != len(entries):
            res['problems'].append(f'{k} 줄 수 {arr[k].shape[0]} ≠ 프레임 수 {len(entries)}'); return res
    extra = set()
    for idx, (num, fn) in enumerate(entries):
        try:
            j = json.loads(z.read(fn))
        except Exception:
            res['unreadable'].append(num)
            if num not in unread:
                res['problems'].append(f'프레임 {num}: 원본을 못 읽는데 표시 없음')
            elif any(arr[k].shape[1] and not np.all(np.isnan(arr[k][idx])) for k in KEYS):
                res['problems'].append(f'프레임 {num}: 못 읽은 프레임인데 값이 들어 있음')
            continue
        if num in unread:
            res['problems'].append(f'프레임 {num}: 원본은 읽히는데 못 읽음으로 표시됨')
        extra |= set(j.keys()) - {'version', 'people', 'camparam'}
        v = json.dumps(j.get('version')); res['versions'][v] = res['versions'].get(v, 0) + 1
        ppl = j.get('people')
        if isinstance(ppl, list) and len(ppl) != 1:
            res['problems'].append(f'프레임 {num}: 사람 수 {len(ppl)}')
        pp = ppl[0] if isinstance(ppl, list) else ppl
        extra |= {'people.' + k for k in pp.keys() if k not in KEYS and k != 'person_id'}
        pid = json.dumps(pp.get('person_id')); res['person_ids'][pid] = res['person_ids'].get(pid, 0) + 1
        if j.get('camparam') != cam0:
            res['problems'].append(f'프레임 {num}: camparam이 저장된 값과 다름')
        for k in KEYS:
            o = np.asarray(pp.get(k) or [], dtype=np.float64); e = arr[k][idx].astype(np.float64)
            if len(o) > len(e):
                res['problems'].append(f'프레임 {num} {k}: 원본 {len(o)}개 > 저장 {len(e)}개'); continue
            if len(o) < len(e) and not np.all(np.isnan(e[len(o):])):
                res['problems'].append(f'프레임 {num} {k}: 채운 자리에 값이 있음')
            if len(o):
                if np.any(np.isnan(e[:len(o)]) != np.isnan(o)):
                    res['problems'].append(f'프레임 {num} {k}: 빈 값 위치 다름'); continue
                err = float(np.nanmax(np.abs(o - e[:len(o)]) / np.maximum(1.0, np.abs(o)))) if not np.all(np.isnan(o)) else 0.0
                res['worst'] = max(res['worst'], err)
                if err > 1e-6:
                    res['problems'].append(f'프레임 {num} {k}: 상대 오차 {err:.2e}')
        if len(res['problems']) > 20:
            break
    res['extra_keys'] = sorted(extra)
    return res


def cmd_verify_keypoints_full(a):
    """전수 점검: 압축 파일 안 모든 영상의 모든 프레임·모든 값을 뽑아 둔 .npz와 비교하고, 저장하지 않은 항목(version, person_id 등)이 한 값뿐인지 센다.
    결과는 --report 파일(JSON)에 남긴다. 문제가 하나도 없을 때만 통과."""
    from multiprocessing import Pool
    cams = set(a.cams.split(',')) if a.cams else None
    z = zipfile.ZipFile(a.archive)
    by_take = defaultdict(list); other = []
    for i in z.infolist():
        if i.is_dir():
            continue
        m = TAKE_RE.search(i.filename); fm = FRAME_RE.search(i.filename)
        if not m or not fm:
            other.append(i.filename); continue
        if cams and m.group(1)[-1] not in cams:
            continue
        by_take[m.group(1)].append((int(fm.group(1)), i.filename))
    jobs = [(a.archive, a.out, t, sorted(by_take[t])) for t in sorted(by_take)]
    print(f'{os.path.basename(a.archive)}: 전수 점검 대상 영상 {len(jobs)}개, 영상·프레임 형식이 아닌 파일 {len(other)}개 {other[:3]}', flush=True)
    t0 = time.time(); bad = []; worst = 0.0; frames = 0; versions = defaultdict(int); pids = defaultdict(int); extra = set(); unread = {}
    with Pool(a.workers) as pool:
        for n, r in enumerate(pool.imap_unordered(_full_check_take, jobs, chunksize=4), 1):
            frames += r['frames']; worst = max(worst, r['worst']); extra |= set(r['extra_keys'])
            for k, v in r['versions'].items():
                versions[k] += v
            for k, v in r['person_ids'].items():
                pids[k] += v
            if r['unreadable']:
                unread[r['take']] = r['unreadable']
            if r['problems']:
                bad.append((r['take'], r['problems'][:5]))
            if n % 500 == 0:
                print(f'  {n}/{len(jobs)} {time.time()-t0:.0f}초, 문제 {len(bad)}개', flush=True)
    ok = not bad and not other and not extra
    rep = {'archive': os.path.basename(a.archive), 'cams': sorted(cams) if cams else 'all', 'takes': len(jobs), 'frames': frames, 'ok': ok,
           'worst_relative_error': worst, 'not_stored_constant': {'version': dict(versions), 'person_id': dict(pids)},
           'keys_not_stored': sorted(extra), 'non_frame_files': other, 'unreadable_frames_in_original': unread, 'problems': bad,
           'checked_at': time.strftime('%Y-%m-%d %H:%M:%S'), 'seconds': round(time.time() - t0)}
    if a.report:
        with open(a.report, 'w', encoding='utf-8') as f:
            json.dump(rep, f, ensure_ascii=False, indent=1)
    print(f"{'통과' if ok else '실패'}: 영상 {len(jobs)}개·프레임 {frames}개 전부 비교, 문제 영상 {len(bad)}개 {bad[:3]}, 상대 오차 최대 {worst:.2e}, "
          f"원본이 빈 프레임이 있는 영상 {len(unread)}개, version {dict(versions)}, person_id {dict(pids)}, 저장 안 한 다른 항목 {sorted(extra)}, {time.time()-t0:.0f}초", flush=True)
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    vs = sub.add_parser('verify-segments'); vs.add_argument('archive'); vs.add_argument('extracted'); vs.set_defaults(fn=cmd_verify_segments)
    vk = sub.add_parser('verify-keypoints'); vk.add_argument('archive'); vk.add_argument('--out', required=True)
    vk.add_argument('--cams', default=''); vk.add_argument('--sample', type=int, default=300); vk.add_argument('--seed', type=int, default=1)
    vk.set_defaults(fn=cmd_verify_keypoints)
    vf = sub.add_parser('verify-keypoints-full'); vf.add_argument('archive'); vf.add_argument('--out', required=True)
    vf.add_argument('--cams', default=''); vf.add_argument('--workers', type=int, default=3); vf.add_argument('--report', default='')
    vf.set_defaults(fn=cmd_verify_keypoints_full)
    s = sub.add_parser('segments'); s.add_argument('archive'); s.add_argument('--out', required=True); s.set_defaults(fn=cmd_segments)
    k = sub.add_parser('keypoints'); k.add_argument('archive'); k.add_argument('--out', required=True)
    k.add_argument('--cams', default='', help='쉼표로 구분한 카메라(F,U,D,L,R). 비우면 전부')
    k.add_argument('--takes-file', default='', help='이 파일에 적힌 영상만(한 줄에 하나)')
    k.add_argument('--limit', type=int, default=0); k.add_argument('--force', action='store_true')
    k.set_defaults(fn=cmd_keypoints)
    a = ap.parse_args()
    return a.fn(a) or 0


if __name__ == '__main__':
    sys.exit(main())
