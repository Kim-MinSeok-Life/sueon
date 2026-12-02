#!/usr/bin/env python3
"""시나리오 문장을 '원본 문장 통째' 동작으로 만든다 (단어를 이어 붙이지 않음).

- 실제 농인(외부 데이터 REAL02)이 한 번에 한 문장 촬영을 처음부터 끝까지 옮기므로, 단어 사이 이음새·속도·어순이 원본 그대로다.
- 만드는 방식은 기존 단어 동작과 같다(3D 키포인트 → 수학적 리타기팅, scripts/retarget_vrm.py).
- 결과: public/motions/scenario/{SEN번호}.json  (문장 시작~끝 형태소 구간 + 앞뒤 여유)

사용 예:
  python scripts/build_scenario_sentences.py "extsrc_data/수어 영상/1.Training/[라벨]02_real_sen_keypoint.zip" \\
         "extsrc_data/수어 영상/1.Training/[라벨]01_real_sen_morpheme.zip" SEN0788 SEN1771 ...
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import extsrc_keypoints as ak
import retarget_vrm as rv

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'public/motions/scenario'
_SOURCES: dict[str, ak.Source] = {}


def face_track(kp_zip: str, take: str, frame_ids: list[int]) -> dict:
    """원본 얼굴 좌표(OpenPose 70점 2D·3D)에서 프레임마다 표정·고개 값을 뽑는다.
    - 눈썹 올림: (눈 높이 − 눈썹 높이)/눈 사이 거리를, 촬영 시작(대기 자세) 값과 비교한 증가율. +35%를 1로
      (문법 보고서의 의문문 표지. 외부 데이터 판정의문 평균 +30%, 평서 +8%)
    - 눈 감음: 눈꺼풀 간격이 시작 값의 55% 아래로 내려간 정도
    - 입 벌림: 윗입술·아랫입술 안쪽 간격의 증가(눈 사이 거리 단위, 0.25를 1로, 최대 0.8)
    - 고개: 얼굴 축(두 눈·턱)을 몸통 축(어깨·목) 기준으로 잰 회전을, 촬영 시작 대비 쿼터니언으로(최대 30°)
    """
    src = _SOURCES.get(str(kp_zip)) or _SOURCES.setdefault(str(kp_zip), ak.Source(kp_zip))   # 압축 또는 뽑아 둔 .npz 폴더
    fs = src.take_names(take)

    def read(i):
        q = ak.person(src.read_json(fs[i]))
        F2 = np.array(q['face_keypoints_2d']).reshape(-1, 3)[:, :2]
        F3 = rv.to_avatar_axes(np.array(q['face_keypoints_3d']).reshape(-1, 4)[:, :3])
        P3 = rv.to_avatar_axes(np.array(q['pose_keypoints_3d']).reshape(-1, 4)[:, :3])
        io = np.linalg.norm(F2[36] - F2[45]) or 1.0
        brow = (F2[36:48, 1].mean() - F2[17:27, 1].mean()) / io
        eye = (np.linalg.norm(F2[37] - F2[41]) + np.linalg.norm(F2[38] - F2[40]) + np.linalg.norm(F2[43] - F2[47]) + np.linalg.norm(F2[44] - F2[46])) / 4 / io
        mouth = np.linalg.norm(F2[62] - F2[66]) / io
        X = rv.unit(F3[42:48].mean(0) - F3[36:42].mean(0))            # 수어자 왼눈 − 오른눈 = 아바타 +X
        up = F3[36:48].mean(0) - F3[8]; Y = rv.unit(up - X * (up @ X))
        M = np.stack([X, Y, np.cross(X, Y)], axis=1)
        Xt = rv.unit(P3[5] - P3[2]); upt = P3[1] - P3[8]; Yt = rv.unit(upt - Xt * (upt @ Xt))
        T = np.stack([Xt, Yt, np.cross(Xt, Yt)], axis=1)
        return brow, eye, mouth, T.T @ M

    base = [read(i) for i in range(min(6, len(fs)))]
    b0 = float(np.median([b[0] for b in base])); e0 = float(np.median([b[1] for b in base])); m0 = float(np.median([b[2] for b in base]))
    U, _, Vt = np.linalg.svd(sum(b[3] for b in base)); H0 = U @ Vt   # 시작 자세의 평균 회전
    raw = [read(i) for i in frame_ids]
    brow = np.clip(([r[0] / b0 - 1 for r in raw]), 0, None) / 0.35
    blink = (0.55 * e0 - np.array([r[1] for r in raw])) / (0.55 * e0)
    mouth = (np.array([r[2] for r in raw]) - m0) / 0.25 * 0.8
    sm = lambda a: rv.smooth(np.asarray(a, dtype=float)[:, None], 1.0)[:, 0]
    out = []
    for k, r in enumerate(raw):
        R = r[3] @ H0.T
        q = rv.quat_from_matrix(R)
        ang = 2 * np.degrees(np.arccos(min(1.0, abs(q[3]))))
        if ang > 30:   # 너무 큰 회전은 잡음으로 보고 30°로 줄인다
            q = rv.slerp(np.array([0, 0, 0, 1.0]), q, 30 / ang)
        out.append(q)
    qs = np.array(out)
    for k in range(1, len(qs)):
        if qs[k] @ qs[k - 1] < 0: qs[k] = -qs[k]
    qs = rv.smooth(qs, 1.0); qs /= np.linalg.norm(qs, axis=1, keepdims=True)
    frames = [[round(float(min(1, max(0, a))), 3), round(float(min(1, max(0, b))), 3), round(float(min(0.8, max(0, c))), 3), *[round(float(v), 4) for v in q]]
              for a, b, c, q in zip(sm(brow), sm(blink), sm(mouth), qs)]
    return {'fps': 30, 'channels': ['brow_raise', 'blink', 'mouth_open', 'head_qx', 'head_qy', 'head_qz', 'head_qw'],
            'frames': frames, 'source': f'{take} 얼굴 좌표(OpenPose 70점) — 촬영 시작 대비'}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('keypoints'); ap.add_argument('morphemes')
    ap.add_argument('sentences', nargs='+', help='SEN번호 (예: SEN0788)')
    ap.add_argument('--actor', default='REAL02')
    ap.add_argument('--pad', type=float, default=0.25, help='문장 앞뒤 여유(초)')
    a = ap.parse_args(argv)
    OUT.mkdir(parents=True, exist_ok=True)
    kp_src, mo_src = ak.Source(a.keypoints), ak.Source(a.morphemes)
    takes, ids, _, _ = ak.scan(kp_src)
    rest, body_front = rv.load_rest(), rv.BodyFront()
    for sid in a.sentences:
        take = f'NIA_SL_{sid}_{a.actor}_F'
        if take not in takes:
            print(f'{sid}: 키포인트 없음'); continue
        mname = next((n for n in mo_src.names if f'{take}_morpheme' in n), None)
        if not mname:
            print(f'{sid}: 형태소 없음'); continue
        morph = mo_src.read_json(mname)
        kp = ak.extract(kp_src, takes[take], ids[take])
        frames, _, stats = rv.retarget(kp, rest, body_front=body_front, morpheme=morph, pad_sec=a.pad)
        if not stats['trim'].startswith('morpheme'):
            print(f'{sid}: 형태소 구간과 시간축이 맞지 않아 만들지 않음'); continue
        glosses = stats.get('gloss') or []
        clip = rv.build_clip(kp, frames, stats, f"[{' '.join(glosses)}]")
        clip['motion_id'] = f'EXTSRC-{a.actor}-SENTENCE-{sid}'
        clip['label'] = f"[{' '.join(glosses)}] · {take} 문장 통째 (원본 촬영 그대로)"
        clip['retarget']['source_sentence'] = take
        clip['face'] = face_track(a.keypoints, take, [fr['i'] for fr in frames])
        (OUT / f'{sid}.json').write_text(json.dumps(clip, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        print(f"{sid}: {' '.join(glosses)} · {clip['duration']}초 · 키프레임 {len(clip['keyframes'])} · "
              f"전방 보정 {stats.get('forward_offset_cm')} · 관통 전 {stats.get('penetration_before_cm')} → 후 {stats.get('penetration_after_cm')}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
