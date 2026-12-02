#!/usr/bin/env python3
"""외부 데이터 「재난 안전 정보 전달을 위한 수어영상 데이터」(2D 키포인트)에서 단어 동작을 만들어 동작 사전에 더한다.

- 이 데이터는 농인 번역자·농인 수어 화자가 찍은 문장 영상이고, 형태소 JSON 안에 단어(글로스) 구간과 2D 관절 좌표가 있다.
- 3D 좌표가 없어서 scripts/lift_2d.py(기하 계산)로 2D → 3D를 복원한 뒤 scripts/retarget_vrm.py로 아바타에 옮긴다(AI 학습·생성 아님).
- 같은 단어가 여러 문장에 나오면, 구간 길이가 적당한 후보 중 손 검출 신뢰도가 가장 높은 것을 쓴다.
- 국립국어원 사전 영상과의 대조는 따로 한다. 사전에 없는 단어(예: 방향, ~보다)는 '농인 번역자가 실제로 쓴 수어'가 근거다.

사용:
  python scripts/add_disaster_glosses.py "<형태소_비수지(json)_VL.zip 또는 뽑아 둔 .npz 폴더>" <짝 목록.jsonl> 방향 직접 더 ~보다
  (짝 목록은 scripts/extract_ksl_pairs.py 결과. 원본 파일 이름과 단어 구간을 찾는 데 쓴다)
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import numpy as np

import extsrc_keypoints as ak
import lift_2d
import retarget_vrm as rv

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'public/motions/extsrc_gloss'
allow_crowd = False
base = lambda g: re.sub(r'\d+#?$', '', str(g or ''))


def hand_conf(p: dict) -> float:
    return max(float(np.mean(p[f'hand_{s}_keypoints_2d'][2::3])) for s in ('left', 'right'))


def read_files(src: str, targets: list[str]) -> dict[str, dict]:
    """필요한 JSON만 메모리로 읽는다. src가 폴더면 뽑아 둔 .npz(scripts/extract_disaster_archive.py 결과)에서,
    파일이면 7z(이름만 .zip)에서 읽는다(디스크에 풀지 않음)"""
    if Path(src).is_dir():
        from extract_disaster_archive import restore
        want = {t[:-5] + '.npz': t for t in targets if t.endswith('.json')}
        out = {}
        for p in Path(src).rglob('*.npz'):
            if p.name in want:
                out[want[p.name]] = restore(str(p))
        return out
    import py7zr
    from py7zr.io import BytesIOFactory
    out = {}
    with py7zr.SevenZipFile(src, 'r') as z:
        names = {n.rsplit('/', 1)[-1]: n for n in z.getnames() if n.endswith('.json')}
        want = [names[t] for t in targets if t in names]
        f = BytesIOFactory(400_000_000)
        z.extract(targets=want, factory=f)
        for n in want:
            out[n.rsplit('/', 1)[-1]] = json.loads(f.products[n].read().decode('utf-8-sig'))
    return out


def make_clip(g, fname, s0, s1, ko, raw, fps, dim, ref, rest, body_front, pad, did):
    """원본 좌표의 단어 구간을 아바타 동작(clip)으로 만든다. 반환: (clip, 원본 이름)"""
    if dim == '2d':
        for i, p in enumerate(raw):
            p['_i'] = i
        lifted, _ = lift_2d.lift_take(raw, ref, ak.UPPER_BODY)
    else:
        # 이 데이터의 3D는 점마다 x,y,z 3개(수어 영상 데이터는 4개). 단위는 몸통 크기로 미터 여부를 판단
        def pts3(arr, k):
            st = 3 if len(arr) == 3 * k else 4
            return [[float(arr[j * st]), float(arr[j * st + 1]), float(arr[j * st + 2])] for j in range(k)]
        lifted = []
        for i, p in enumerate(raw):
            body = pts3(p['pose_keypoints_3d'], 25)
            sh = np.linalg.norm(np.array(body[2]) - np.array(body[5])) or 1
            scale = 0.001 if sh > 10 else 1.0  # 어깨너비가 10보다 크면 mm로 보고 m로
            sc = lambda q: [[v * scale for v in pt] for pt in q]
            lifted.append({'i': i, 'body': sc([body[j] for j in ak.UPPER_BODY]),
                           'left': sc(pts3(p['hand_left_keypoints_3d'], 21)), 'right': sc(pts3(p['hand_right_keypoints_3d'], 21))})
    take = fname.replace('.json', '')
    kp = {'format': 'sueon-keypoints3d/v1', 'take': take, 'item': take, 'actor': 'DISASTER', 'camera': 'F', 'fps': fps, 'frames': lifted}
    mm = {'metaData': {'duration': len(raw) / fps}, 'data': [{'start': s0, 'end': s1, 'attributes': [{'name': g}]}]}
    frames, _, stats = rv.retarget(kp, rest, sigma=1.5, body_front=body_front, morpheme=mm, pad_sec=pad)
    clip = rv.build_clip(kp, frames, stats, f'[{g}]', step=2)
    how = '2D 키포인트 → scripts/lift_2d.py 기하 복원' if dim == '2d' else '원본 3D 키포인트'
    clip['motion_id'] = f'EXTSRC-DISASTER-{did}'
    clip['label'] = f'[{g}] · 재난안전 수어 {take} ({"2D→3D 복원" if dim == "2d" else "원본 3D"})'
    clip['source'] = (f'외부 데이터 재난 안전 정보 전달을 위한 수어영상 데이터 {take}(농인 번역) {how} → '
                      f'scripts/retarget_vrm.py 수학적 리타기팅. 원문: {ko[:60]}')
    clip['retarget']['gloss'] = g
    clip['retarget']['gloss_segments'] = [[g, 0.0, clip['duration']]]
    clip['retarget']['lift'] = '2d-geometric (scripts/lift_2d.py)' if dim == '2d' else '3d (원본 3D 좌표)'
    if not clip['retarget'].get('penetration_after_cm') and stats.get('penetration_after_cm'):
        clip['retarget']['penetration_after_cm'] = stats['penetration_after_cm']
    return clip, take


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('archive'); ap.add_argument('pairs'); ap.add_argument('glosses', nargs='+')
    ap.add_argument('--candidates', type=int, default=20)
    ap.add_argument('--pad', type=float, default=0.15)
    ap.add_argument('--allow-crowd', action='store_true', help='스튜디오 촬영이 없을 때만: 일반 참여자(CROWD) 촬영도 후보로')
    ap.add_argument('--check-dir', default='', help='확인용: 동작 사전(index.json)을 건드리지 않고 이 폴더에 후보 동작만 만든다')
    ap.add_argument('--pick', type=int, default=1, help='--check-dir와 함께: 단어마다 순위가 높은 후보를 이 개수만큼 만든다')
    a = ap.parse_args(argv)
    global allow_crowd
    allow_crowd = a.allow_crowd

    # 1) 짝 목록에서 단어마다 후보(파일, 구간) 찾기: 너무 짧거나 긴 구간은 뺀다
    cands: dict[str, list] = {g: [] for g in a.glosses}
    for line in open(a.pairs, encoding='utf-8'):
        try:
            r = json.loads(line)
        except Exception:
            continue
        for s in r['strong'] + r['both']:
            g = base(s['gloss'])
            # CROWD(일반 참여자) 촬영은 빼고 스튜디오 촬영(농인 수어 화자·번역)만 쓴다
            if g in cands and 'CROWD' not in r['file'] and s['start'] is not None and s['end'] is not None and 0.25 <= s['end'] - s['start'] <= 1.6:
                cands[g].append((r['file'], float(s['start']), float(s['end']), r['korean']))
    for g in cands:
        cands[g] = cands[g][:a.candidates]
        print(g, '후보', len(cands[g]), flush=True)
    files = sorted({c[0] for v in cands.values() for c in v})
    print('원본 JSON 읽는 중…', len(files), '개', flush=True)
    data = read_files(a.archive, files)

    meta = json.loads((OUT / 'index.json').read_text(encoding='utf-8'))
    items = meta['items']
    ref = lift_2d.load_ref()
    rest, body_front = rv.load_rest(), rv.BodyFront()
    n_exist = len(list(OUT.glob('d*.json')))
    added = []
    check_dir = Path(a.check_dir) if a.check_dir else None
    if check_dir:
        check_dir.mkdir(parents=True, exist_ok=True)
    for g, cs in cands.items():
        # 후보 고르기.
        #  - 2D 파일: 점마다 (x, y, 신뢰도) → 구간의 손 신뢰도 평균이 높은 후보.
        #  - 3D 파일: 점마다 (x, y, z)뿐이고 신뢰도 값이 없다 → 신뢰도로 고를 수 없다.
        #    대신 ① 구간 안 모든 프레임에 손 좌표가 있는 후보만 남기고 ② 구간 길이가 후보들의 가운데값에 가장 가까운 것을 고른다
        #    (너무 짧거나 긴 예외적인 구간을 피하기 위함). 고른 뒤 사람이 동작을 보고 확인해야 한다.
        usable = []
        for fname, s0, s1, ko in cs:
            d = data.get(fname)
            if not d:
                continue
            L = d['landmarks']; fps = float(d['metadata'].get('video_fps') or 30)
            dim = '2d' if 'pose_keypoints_2d' in L else '3d'
            n = len(L[f'pose_keypoints_{dim}'])
            i0, i1 = int(s0 * fps), min(n - 1, int(s1 * fps))
            raw = [{f'{k}_keypoints_{dim}': L[f'{k}_keypoints_{dim}'][i] for k in ('pose', 'face', 'hand_left', 'hand_right')} for i in range(n)]
            if dim == '2d':
                score = float(np.mean([hand_conf(raw[i]) for i in range(i0, i1 + 1)]))
            else:
                has = lambda p: all(len(p[f'hand_{s}_keypoints_3d']) >= 63 and any(abs(v) > 1e-9 for v in p[f'hand_{s}_keypoints_3d']) for s in ('left', 'right'))
                if not all(has(raw[i]) for i in range(i0, i1 + 1)):
                    continue
                score = None  # 3D에는 신뢰도 값이 없음
            usable.append([score, fname, s0, s1, ko, raw, fps, dim])
        if not usable:
            print(g, '후보 없음'); continue
        if any(u[7] == '3d' for u in usable):
            usable = [u for u in usable if u[7] == '3d']  # 실측 3D가 있으면 2D 복원보다 우선
            med = float(np.median([u[3] - u[2] for u in usable]))
            usable.sort(key=lambda u: abs((u[3] - u[2]) - med))
        else:
            usable.sort(key=lambda u: -u[0])
        if check_dir:
            # 확인용: 서로 다른 원본 파일에서 순위대로 여러 개를 만들어 사람이 비교할 수 있게 한다(사전은 건드리지 않음)
            seen = set(); k = 0
            for score, fname, s0, s1, ko, raw, fps, dim in usable:
                if fname in seen or k >= a.pick:
                    continue
                seen.add(fname); k += 1
                clip, take = make_clip(g, fname, s0, s1, ko, raw, fps, dim, ref, rest, body_front, a.pad, f'check-{k}')
                p = check_dir / f'{g}_{k}.json'
                p.write_text(json.dumps(clip, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
                print('확인용', g, k, take, f'{s0:.2f}-{s1:.2f}s', dim, '|', ko[:50], '→', p, flush=True)
            continue
        score, fname, s0, s1, ko, raw, fps, dim = usable[0]
        n_exist += 1
        did = f'd{n_exist:04d}'
        clip, take = make_clip(g, fname, s0, s1, ko, raw, fps, dim, ref, rest, body_front, a.pad, did)
        (OUT / f'{did}.json').write_text(json.dumps(clip, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        conf_note = round(score, 3) if score is not None else None  # 3D 원본에는 신뢰도 값이 없다
        if g not in items:
            items[g] = {'id': did, 'path': f'/motions/extsrc_gloss/{did}.json', 'source_take': take, 'segment_sec': [s0, s1],
                        'position': '1/1', 'duration': clip['duration'], 'occurrences': 1, 'nonmanual': [],
                        'hand_confidence': conf_note, 'penetration_after_cm': clip['retarget'].get('penetration_after_cm') or {'left': 0.0, 'right': 0.0},
                        'context': [], 'from': 'disaster'}
        added.append((g, did, take, conf_note, s0, s1))
        print(g, did, take, f'손 신뢰도 {conf_note}', f'{s0:.2f}-{s1:.2f}s', flush=True)
    if check_dir:
        print('확인용 실행: 동작 사전(index.json)은 바꾸지 않음')
        return 0
    meta['items'] = items
    meta['glosses'] = len(items)
    (OUT / 'index.json').write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding='utf-8')
    print('끝:', added)
    return 0


if __name__ == '__main__':
    sys.exit(main())
