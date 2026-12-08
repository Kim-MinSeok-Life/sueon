# 국립국어원 한국수어사전 영상 좌표 → 수어온사전 아바타 동작(public/motions/sueon_dict/)
# 모션 리타기팅 파이프라인: MediaPipe 좌표(로컬) → nikl_to_lift(정리·2D→3D, 수어자 본인 팔 비율) → retarget_vrm(관절 회전·안전)
# → 키프레임 JSON. 사전 영상과 좌표 파일은 저장소에 넣지 않는다(좌표 폴더는 실행할 때 인자로 준다).
# 동작은 실제 촬영 데이터를 수학적으로 옮긴 것이고, 수어로서의 정확성은 사람이 사전 영상과 견주어 확인한다.
# 사용: python scripts/build_nikl_signs.py --landmarks <좌표 폴더> [--only=5447,1420]
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'scripts'))
import arm_safety as AS  # noqa: E402
import lift_2d  # noqa: E402
import nikl_to_lift as nl  # noqa: E402
import retarget_vrm as rv  # noqa: E402

# 사전 번호 → 수어온사전 단어
WORDS = {
    '5447': '돕다', '1420': '필요', '5407': '서울', '2760': '기차역', '4623': '곳', '8472': '여기',
    '11077': '맞다', '7790': '반대', '12710': '꼭', '11219': '건너다', '7256': '어떻게', '6724': '길',
    '11012': '안내', '9855': '지하철', '2372': '감사(고맙다)', '8799': '어디', '11796': '가다', '971': '화장실',
    '9466': '괜찮다', '5397': '눈(신체)', '5621': '아프다', '11990': '약', '7016': '약국', '5398': '눈(날씨)',
    '12059': '우산', '7000': '안경', '10964': '병원', '6177': '차에서 내리다',
}

# ── 단어별 설정(사전 영상과 눈으로 견주어 정함) ──
# 얼굴에 닿지 않는 단어: 사전 영상이 정면 한 방향이라 손이 화면에서 얼굴과 겹치면 닿은 것으로 가정하는데,
# 이 단어는 얼굴 앞에 떨어져 있는 동작이라 얼굴 기준 손 위치를 쓰지 않는다
NO_FACE_CONTACT = {'11077'}  # 맞다
# 손 좌표를 잘못 잡은 프레임: 영상을 확대하면 엄지가 펴져 있는데 좌표는 엄지 끝을 손바닥 반대쪽에 찍은 프레임.
# '못 찾음'으로 바꿔 앞뒤 프레임 사이를 잇는다(nikl_to_lift.hand_series의 짧은 누락 보간, 0.25초 이하)
BAD_HAND_FRAMES = {'6724': {'lh': [108, 112, 114, 115, 116, 117, 148, 149, 150, 151, 152, 153]}}  # 길 왼손
# 손목 목표 앞 이동(m, 기본 0.05). 돕다는 0.05에서 팔꿈치가 바깥으로 들려 아래팔이 눕는다. 0.10이면 아래팔 방향 차가
# 약 30도에서 22~24도로 줄고 두 손목 간격이 수어자와 1.1cm 차(0.15는 2.3cm 차라 주먹이 손바닥에서 떨어져 보임)
WORD_FORWARD = {'5447': 0.10}
# 머리 비율 보정을 끄는 단어. 맞다는 보정을 켜면 손목이 내려가 손이 눕고 손끝이 옷깃 높이에 머문다
NO_HEAD_SCALE = {'11077'}
# 얼굴 접촉 동작에서 손끝을 얼굴 표면에서 띄우는 간격(m, 기본 retarget_vrm.HEAD_CLEARANCE). 서울은 아바타 턱이
# 가슴 앞면보다 뒤에 있어 손끝을 턱에 붙이면 손이 뒤로 젖혀진다. 0.05면 손이 더 선다
FACE_GAP = {'5407': 0.05}
# 핵심 구간(설계서 정방향 단계 3 '구간 자르기'): 사전 영상은 "쉬는 자세 → 수어 → 쉬는 자세"라 단어를 이어 붙일 때
# 앞뒤 쉬는 자세가 들어가면 단어마다 손을 내렸다 올린다. 손목이 처음·마지막 자세에서 SEG_MOVE_M 넘게 벗어난 구간을
# 자동으로 찾고(retarget_vrm.active_range) 앞뒤 SEG_PAD_SEC 여유를 둔다. 재생기(MotionPlayer.playRange)는 여러 단어를
# 이어 재생할 때만 이 구간을 쓰고, 단어 하나만 재생할 때는 처음부터 끝까지 재생한다. 동작(관절 값)은 바꾸지 않는다
SEG_MOVE_M = 0.08
SEG_PAD_SEC = 0.15
# 자동 구간이 틀린 단어는 사람이 사전 영상을 보고 시작·끝(초)을 적어 덮어쓴다. 예: {'5447': (0.6, 3.2)}
SEG_OVERRIDE: dict[str, tuple[float, float]] = {}

# 글 입력 분석(planner)이 찾는 단어 이름(사전 번호 → 이름들). 같은 이름에 뜻이 둘인 '눈'은 senses.json의 다른 뜻 동작으로 나눈다.
# 차에서 내리다(6177)는 '눈이 내리다'와 섞이지 않게 글 입력 목록에 넣지 않는다(시나리오 밖 기록용)
LEMMAS = {
    '5447': ['돕다', '도와주다'], '1420': ['필요', '필요하다'], '5407': ['서울'], '2760': ['기차역', '역'], '4623': ['곳'],
    '8472': ['여기'], '11077': ['맞다'], '7790': ['반대'], '12710': ['꼭'], '11219': ['건너다', '건너가다'],
    '7256': ['어떻게'], '6724': ['길'], '11012': ['안내', '안내하다'], '9855': ['지하철'],
    '2372': ['감사', '감사하다', '고맙다', '감사합니다'], '8799': ['어디'], '11796': ['가다'], '971': ['화장실'],
    '9466': ['괜찮다'], '5621': ['아프다'], '11990': ['약'], '7016': ['약국'], '12059': ['우산'], '7000': ['안경'],
    '10964': ['병원'], '5398': ['눈'],
}
SENSE_VARIANTS = {'5397': '눈'}  # 같은 이름의 다른 뜻 동작: 눈(신체). 기본 '눈'은 날씨(5398)

OUT = ROOT / 'public' / 'motions' / 'sueon_dict'
DICT_DATE = '2026-12'  # 국립국어원 한국수어사전 영상 좌표를 뽑은 때(출처 표기용)


def build_one(vid: str, lm_dir: Path, ref, rest, bf, torso, rest_pose):
    word = WORDS[vid]
    lm = nl.load(lm_dir / f'{vid}.json')
    for key, bad in BAD_HAND_FRAMES.get(vid, {}).items():
        for i in bad:
            lm['frames'][i][key] = None
    kp, _ = nl.lift_take_signer(lm, ref, f'NIKL{vid}', nl.UPPER_BODY)
    if vid in NO_FACE_CONTACT:
        for f in kp['frames']:
            f['anchor'] = {}
    h0 = rv.HEAD_CLEARANCE
    rv.HEAD_CLEARANCE = FACE_GAP.get(vid, h0)
    try:
        frames, (body, left, right), stats = rv.retarget(kp, rest, trim=False, body_front=bf, torso=torso, rest_pose=rest_pose,
                                                         forward=WORD_FORWARD.get(vid, 0.05), head=vid not in NO_HEAD_SCALE)
    finally:
        rv.HEAD_CLEARANCE = h0
    fps = stats['fps']
    if vid in SEG_OVERRIDE:
        seg = list(SEG_OVERRIDE[vid])
    else:
        a, b = rv.active_range(body, left, right, fps, threshold=SEG_MOVE_M, pad_sec=SEG_PAD_SEC)
        t0 = frames[0]['i']
        seg = [(frames[a]['i'] - t0) / fps, (frames[b]['i'] - t0) / fps]
    stats['gloss_segments'] = [[word, round(seg[0], 3), round(seg[1], 3)]]
    clip = rv.build_clip(kp, frames, stats, word)
    clip['retarget']['gloss'] = word
    clip['retarget']['segment_auto'] = vid not in SEG_OVERRIDE
    clip['motion_id'] = f'NIKL-{vid}'
    clip['label'] = f'{word} · 국립국어원 한국수어사전 {vid} (정확도 미검증)'
    clip['source'] = (f'국립국어원 한국수어사전 영상 {vid}({DICT_DATE} 확인)의 MediaPipe 좌표 → scripts/nikl_to_lift.py'
                      '(수어자 본인 팔 비율, 2D→3D) → scripts/retarget_vrm.py(관절 범위·충돌 보정). 영상과 수어자 얼굴은 쓰지 않음')
    return clip


def write_indexes(out: Path):
    """폴더에 있는 동작 파일로 목록 세 개를 만든다: 글 입력용 gloss_index.json, 뜻 번호용 senses.json, 대조 화면용 index.json.
    판정(verdict)은 비워 둔다: 사람이 사전 영상과 눈으로 견준 뒤에만 적는다.
    index.json의 키는 대조 화면 목록에 보이는 이름이라 단어 이름(예: 눈(신체))을 쓴다"""
    clips = {}
    for vid in WORDS:
        f = out / f'{vid}.json'
        if f.exists():
            clips[vid] = json.loads(f.read_text(encoding='utf-8'))
    path = lambda v: f'/motions/sueon_dict/{v}.json'
    items = {name: {'id': vid, 'path': path(vid), 'duration': clips[vid]['duration']}
             for vid, names in LEMMAS.items() if vid in clips for name in names}
    senses = {'motions': {vid: {'sense_id': int(vid), 'verdict': ''} for vid in clips},
              'variants': [{'gloss': g, 'id': vid, 'path': path(vid), 'sense_id': int(vid), 'verdict': '',
                            'duration': clips[vid]['duration']} for vid, g in SENSE_VARIANTS.items() if vid in clips]}
    index = {'format': 'sueon-dict-index/v1',
             'source': f'국립국어원 한국수어사전 영상 좌표({DICT_DATE} 확인)를 scripts/build_nikl_signs.py로 옮긴 동작',
             'items': {WORDS[vid]: {'file': f'{vid}.json', 'path': path(vid), 'label': f'국립국어원 한국수어사전 #{vid}', 'inputs': LEMMAS.get(vid, [WORDS[vid]]),
                        'nikl': [int(vid)], 'duration': c['duration'],
                        'source': {'dataset': '국립국어원 한국수어사전', 'take': f'NIKL{vid}', 'gloss': WORDS[vid],
                                   'segment_sec': c['retarget'].get('gloss_segments', [[None, 0, c['duration']]])[0][1:]},
                        'checks': {}} for vid, c in clips.items()}}
    for name, obj in (('gloss_index.json', {'format': 'sueon-gloss-index/v1', 'items': items}),
                      ('senses.json', senses), ('index.json', index)):
        (out / name).write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding='utf-8')
    return len(clips)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--landmarks', required=True, type=Path, help='사전 영상 MediaPipe 좌표 폴더(<번호>.json)')
    ap.add_argument('--out', type=Path, default=OUT)
    ap.add_argument('--only', default='', help='쉼표로 나눈 사전 번호')
    ap.add_argument('--index-only', action='store_true', help='동작은 다시 만들지 않고 목록만')
    a = ap.parse_args()
    if a.index_only:
        print('목록', write_indexes(a.out))
        return
    ids = [x for x in a.only.split(',') if x] or list(WORDS)
    ref = lift_2d.load_ref()
    rest, bf = rv.load_rest(), rv.BodyFront()
    torso, rest_pose = AS.Torso.from_vrm(), AS.load_rest_pose()
    a.out.mkdir(parents=True, exist_ok=True)
    for vid in ids:
        clip = build_one(vid, a.landmarks, ref, rest, bf, torso, rest_pose)
        (a.out / f'{vid}.json').write_text(json.dumps(clip, ensure_ascii=False), encoding='utf-8')
        print(vid, WORDS[vid], len(clip['keyframes']), clip['duration'], flush=True)
    print('목록', write_indexes(a.out))


if __name__ == '__main__':
    main()
