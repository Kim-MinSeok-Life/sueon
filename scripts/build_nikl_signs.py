# 국립국어원 한국수어사전 영상 좌표 → 수어온사전 아바타 동작(public/motions/sueon_dict/)
# 모션 리타기팅 파이프라인: MediaPipe 좌표(로컬) → nikl_to_lift(정리·2D→3D, 수어자 본인 팔 비율) → retarget_vrm(관절 회전·안전)
# → 키프레임 JSON. 사전 영상과 좌표 파일은 저장소에 넣지 않는다(좌표 폴더는 실행할 때 인자로 준다).
# 동작은 실제 촬영 데이터를 수학적으로 옮긴 것이고, 수어로서의 정확성은 사람이 사전 영상과 견주어 확인한다.
# 사용: python scripts/build_nikl_signs.py --landmarks <좌표 폴더> [--only=5447,1420]
import argparse
import json
import sys
from pathlib import Path

import numpy as np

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
    # 시나리오 밖 자유 입력 단어(역·길 안내·도움 상황에서 쓰일 말부터). 고른 번호는 표제어가 같은 일상생활 수어 항목
    '6036': '오른쪽', '12035': '왼쪽', '7336': '기다리다', '11931': '모르다', '11656': '버스', '120': '택시',
    '6929': '계단', '8119': '찾다', '12458': '잃어버리다', '11087': '지갑', '10794': '신호등',
    '4463': '타다(탑승)', '10772': '엘리베이터', '2647': '표', '4399': '핸드폰', '6891': '경찰',
    '9962': '카드', '10336': '도착', '7868': '열쇠', '6361': '가방', '12165': '만나다', '4631': '공항',
    '11575': '가깝다', '11085': '짐', '10720': '설명', '6979': '주차', '1352': '학교',
    '11785': '혼자', '10793': '조심', '8169': '영수증', '6990': '지금', '10887': '의자', '6970': '식당',
    '7277': '다음', '7254': '시청', '6146': '백화점', '15759': '카페', '3787': '보건소', '6044': '신고',
    '8198': '커피', '12027': '시계', '11964': '아파트', '4178': '힘들다', '9670': '춥다', '23875': '받다',
    '12052': '신용카드', '6670': '급행', '10979': '마스크', '11290': '수어', '11016': '농인', '8355': '실수',
    '48': '원하다', '9636': '체온',
    '14436': '보청기', '4185': '통역사', '6197': '붕대', '9694': '우유', '7273': '콜라',
    '3743': '강아지', '12293': '하늘', '483': '평일', '9038': '축하', '10315': '경비실', '3206': '여행사',
    '7776': '아까', '9115': '발견', '1086': '화나다', '11921': '고민', '8848': '침착', '11467': '심하다',
    '835': '사라지다', '12080': '언덕', '1309': '회원', '2773': '예전', '7777': '아끼다', '1719': '반지',
    '12508': '혹시', '8384': '복잡하다', '1276': '막히다', '13988': '차도', '9376': '마지막', '12438': '피곤',
    '6376': '다행', '2336': '놀라다', '10967': '무섭다', '7372': '당황', '11237': '회사', '6241': '생각',
    '10826': '예쁘다', '10223': '행복', '9351': '조용하다', '9360': '기분', '10420': '시작', '12007': '웃다',
    '6574': '쉽다', '11031': '남자', '4751': '아기', '8407': '얼굴', '6492': '덥다',
    # 보류: 매표소(1308)는 사전 영상 좌표에서 오른손으로 잡힌 손의 손목이 몸 가운데보다 왼쪽(화면 오른쪽)에 있고 1.7초 뒤 왼손을
    # 대부분 못 찾아, 만든 동작의 오른손이 턱 옆으로 가고 왼손이 몸 옆으로 벌어졌다(사전 영상은 두 손이 가슴 가운데에서 만남)
    # 보류: 사다(11478)는 수어 구간 1.55~2.92초 중 오른손을 2프레임만 찾았고, 왼손으로 잡힌 손은 손목↔중지 끝이 0.8 어깨너비(손 길이의
    # 약 1.5배)라 좌표가 맞지 않는다. 만든 동작은 두 손이 가슴 앞에 멈춰 있다
    # 보류: 번호(5670)는 손목 길은 사전 영상과 같지만 2.0~2.45초 손끝 방향이 다르다(사전 영상 위로 약 65°, 아바타는 아바타 왼쪽으로 약 20°).
    # 손 돌리기(rotate z축 +40°·-40°·-80°)를 시험했으나 손끝이 위로 서지 않았다
    # 보류(정면 화면 대조): 수고(6096) 사전 영상은 오른손이 배 앞에 든 왼 아래팔을 쓸어내리는데 아바타 왼손은 몸 옆에 내려가 있다.
    # 소개(10533) 사전 영상은 세운 검지를 입술 앞에 대는데 아바타는 손이 턱 아래에서 옆으로 눕는다.
    # 터미널(23986) 사전 영상은 오른손 아래에 왼손이 있는데 왼손을 3프레임만 찾아 아바타 왼손이 내려가 있다.
    # 주차장(255) 오른손이 사전 영상보다 높고 손가락이 아래로 굽지 않는다
    # 사진기(10158) 사전 영상은 두 손을 턱 앞에 띄워 사진기 모양을 하는데 아바타는 왼손이 입을 덮고 오른손이 얼굴 옆에 붙는다.
    # 얼굴 기준을 끈 시험도 손이 사전 영상보다 손 하나 높이만큼 위였다
}

# ── 단어별 설정(사전 영상과 눈으로 견주어 정함) ──
# 얼굴에 닿지 않는 단어: 사전 영상이 정면 한 방향이라 손이 화면에서 얼굴과 겹치면 닿은 것으로 가정하는데,
# 이 단어는 얼굴 앞에 떨어져 있는 동작이라 얼굴 기준 손 위치를 쓰지 않는다
# 차에서 내리다(6177): 1.7~2.0초에 오른손에 얼굴 기준점이 붙어 손을 턱 앞(검지 끝↔턱 10.9cm)에 묶어 두었다. 사전 영상은
# 이때 오른 1·2지 끝이 위로 편 왼 손바닥에 닿는다. 얼굴 기준을 끄자 오른 손목이 왼손과 같은 깊이(z 0.26)로 오고
# 아래 WORD_ADJUST가 먹었다(얼굴 기준이 켜져 있으면 shift를 넣어도 손목 y 1.337 그대로)
# 타다(탑승, 4463): 오른손이 화면에서 턱과 겹쳐 얼굴 기준점이 붙고 손이 턱 앞에 떠 있었다(두 손가락 끝↔왼손 0.5 어깨너비)
# 식당(6970): 두 손끝을 맞댄 지붕 모양이 화면에서 턱과 겹쳐, 2.1~2.3초 왼손이 몸 쪽(깊이 0.37 어깨너비)으로 붙고 바깥·위로 0.48 어깨너비 벗어났다
# 신고(6044): 2.45~2.76초 오른손이 사전 영상보다 0.35~0.4 어깨너비 위·몸 쪽(깊이 0.75)에 붙었다
NO_FACE_CONTACT = {'11077', '6177', '4463', '6970', '6044'}  # 맞다, 차에서 내리다, 타다(탑승), 식당, 신고
# 손 좌표를 잘못 잡은 프레임: 영상을 확대하면 엄지가 펴져 있는데 좌표는 엄지 끝을 손바닥 반대쪽에 찍은 프레임.
# '못 찾음'으로 바꿔 앞뒤 프레임 사이를 잇는다(nikl_to_lift.hand_series의 짧은 누락 보간, 0.25초 이하)
BAD_HAND_FRAMES = {'6724': {'lh': [108, 112, 114, 115, 116, 117, 148, 149, 150, 151, 152, 153]}}  # 길 왼손
# 한 손을 오래(0.25초 넘게) 못 찾아 보간되지 않는 구간을, 좌우 대칭인 수어에 한해 반대 손을 몸 가운데(두 어깨 중점) 기준으로
# 좌우 뒤집어 채운다. 병원(10964): 2.00~2.72초 오른손 검출 없음(28단어 중 수어 동작 구간 안의 긴 누락은 이것 하나).
# 이 구간은 사전 설명 '두손의 손끝을 맞대어 좌우로 비스듬히 세운다'의 대칭 부분이다. 채우기 전에는 오른손이 기본 손으로 대체돼
# 두 손이 지붕(^) 모양이 아니라 입 앞에서 수평으로 엇갈렸다
MIRROR_FILL = {'10964': {'rh': ('lh', 2.0, 2.72)}}
# 손목 목표 앞 이동(m, 기본 0.05). 돕다는 0.05에서 팔꿈치가 바깥으로 들려 아래팔이 눕는다. 0.10이면 아래팔 방향 차가
# 약 30도에서 22~24도로 줄고 두 손목 간격이 수어자와 1.1cm 차(0.15는 2.3cm 차라 주먹이 손바닥에서 떨어져 보임)
WORD_FORWARD = {'5447': 0.10}
# 머리 비율 보정을 끄는 단어. 맞다는 보정을 켜면 손목이 내려가 손이 눕고 손끝이 옷깃 높이에 머문다
NO_HEAD_SCALE = {'11077'}
# 얼굴 접촉 동작에서 손끝을 얼굴 표면에서 띄우는 간격(m, 기본 retarget_vrm.HEAD_CLEARANCE). 서울은 아바타 턱이
# 가슴 앞면보다 뒤에 있어 손끝을 턱에 붙이면 손이 뒤로 젖혀진다. 0.05면 손이 더 선다
FACE_GAP = {'5407': 0.05}
# 핵심 구간(설계서 정방향 단계 3 '구간 자르기'): 사전 영상은 "쉬는 자세 → 손 올리기 → 수어 → 손 내리기 → 쉬는 자세"다.
# 여러 단어를 이어 재생할 때 손 올리기·내리기가 남으면 단어마다 손을 내렸다 올린다.
# 1) 아바타 손목 위치(동작 파일의 관절 회전으로 순기구학)가 처음·마지막 자세 둘 다에서 SEG_MOVE_M 넘게 벗어난 첫·마지막 프레임을 찾는다
# 2) 그 지점은 아직 손을 올리는(내리는) 중이라, 손목 속도가 SEG_ARRIVE_MPS 아래로 떨어질 때까지(손이 수어 위치에 도착할 때까지)
#    시작은 뒤로, 끝은 앞으로 옮긴다. 수어 안의 빠른 움직임을 깎지 않도록 옮기는 시간은 SEG_TRIM_MAX_SEC까지만
# 앞뒤 여유(예전 SEG_PAD_SEC 0.15초)는 없앴다. 여유를 두면 28개 단어 모두 구간의 시작·끝 프레임 손목 높이가 0.863~0.871m로
# 쉬는 자세(0.863m)에 놓여, 단어 사이에 손이 다 내려갔다. 새 규칙에서는 시작·끝 프레임의 높은 쪽 손목이 1.02~1.30m다.
# 수어자 좌표 대신 아바타 손목을 쓰는 까닭: 두 좌표는 축·원점이 달라 곳(4623)에서 최대 129cm 차가 났고, 관절 회전으로 계산한
# 손목은 화면(three-vrm)의 손목 위치와 0.00cm 차로 같았다(4623·5398·2760 모든 프레임).
# 재생기(MotionPlayer.playRange)는 여러 단어를 이어 재생할 때만 이 구간을 쓰고, 단어 하나만 재생할 때는 처음부터 끝까지 재생한다.
# 동작(관절 값)은 바꾸지 않는다. 문턱 값은 28개 단어의 손목 곡선과 사전 영상 프레임을 견주어 정했다
SEG_MOVE_M = 0.08        # 처음·끝 자세에서 이만큼(m) 벗어나야 '움직임 시작'
# 손 올리기·내리기 속도 문턱(m/s). 사전 영상의 손 올리기 최고 속도는 2.18~3.57m/s(중앙 2.69), 수어 안 움직임은 대개 1m/s 아래.
# 0.5m/s로 낮추면 감사(2372)의 마지막 두드림(약 2.6초) 부근까지 깎였다
SEG_ARRIVE_MPS = 1.0
SEG_TRIM_MAX_SEC = 0.3   # 1)의 지점에서 더 잘라 낼 수 있는 최대 시간(초)
# 자동 구간이 틀린 단어는 사람이 사전 영상을 보고 시작·끝(초)을 적어 덮어쓴다. 예: {'5447': (0.6, 3.2)}
# 꼭(12710)은 자동 끝 2.80초 뒤(영상 2.90~3.00초) 두 손이 붙은 채 내려가는 것이 누르는 끝 동작일 수 있다. 사람이 사전 영상으로
# 확인하기 전이라 덮어쓰지 않았다(덮어쓴다면 끝 약 2.95초가 후보)
SEG_OVERRIDE: dict[str, tuple[float, float]] = {}


def gloss_segment(frames, rest, fps: float) -> tuple[float, float]:
    """최종 프레임(관절 회전)으로 핵심 구간 [시작, 끝](클립 시작 기준 초)을 정한다"""
    t = np.array([(f['i'] - frames[0]['i']) / fps for f in frames])
    # 손목 월드 위치(n, 손 2개, 3). 동작 파일에 쓰는 회전(bones)으로 계산해 화면(three-vrm)과 같은 값을 쓴다
    wrist = np.array([[rv.fk_wrist({k: rv.matrix_from_quat(q) for k, q in f['bones'].items()}, rest, side)
                       for side in ('left', 'right')] for f in frames])
    start_pose, end_pose = wrist[:5].mean(0), wrist[-5:].mean(0)
    # 두 손 중 더 크게 벗어난 손 기준. 처음 자세와 끝 자세 중 가까운 쪽과의 거리
    moved = np.minimum(np.linalg.norm(wrist - start_pose, axis=2), np.linalg.norm(wrist - end_pose, axis=2)).max(1)
    speed = np.linalg.norm(np.gradient(wrist, t, axis=0), axis=2).max(1)
    act = np.where(moved > SEG_MOVE_M)[0]
    if len(act) == 0:
        return 0.0, float(t[-1])
    a, b = int(act[0]), int(act[-1])
    i = a  # 시작: 손이 아직 빠르게 올라가는 중이면 뒤로
    while i < b and speed[i] > SEG_ARRIVE_MPS and t[i] - t[a] < SEG_TRIM_MAX_SEC:
        i += 1
    j = b  # 끝: 손이 이미 빠르게 내려가는 중이면 앞으로
    while j > i and speed[j] > SEG_ARRIVE_MPS and t[b] - t[j] < SEG_TRIM_MAX_SEC:
        j -= 1
    return float(t[i]), float(t[j])

# 단어별 손 위치·모양 고치기(사람이 사전 영상과 아바타를 견주어 정함). 리타기팅 전에 수어자 3D 좌표(kp)를 고친다.
# 동작은 여전히 촬영 좌표에서 나오고, 여기 적은 만큼만 옮긴다.
# 축 방향은 아바타 기준(x = 아바타 왼쪽, y = 위, z = 앞). span = 클립 시작 기준 초(없으면 전체), ramp = 앞뒤로 서서히 넣는 시간(초)
# span의 시작·끝이 같으면 그 시각에 꼭짓점이 있는 삼각형 가중이 되고, 같은 손의 연산은 겹치면 더해진다
#   shift: 손 전체(21점)를 d만큼 옮김. d는 수어자 좌표 단위(m)에 그대로 더하고 아바타 축척(avatar_scale)으로 나누지 않는다.
#          그 뒤 IK·안전 보정을 거치므로 아바타 손목이 실제로 옮겨지는 양은 d와 같지 않다(시험 빌드에서 잰 값: 0.87~1.1배, 얼굴·몸 보정에
#          막히면 거의 0). 값을 정할 때는 시험 빌드에서 아바타 손목 이동을 재어 맞춘다
#   extend: 손가락 하나를 amount(0~1)만큼 폄(둘째·셋째 마디만, 뿌리 마디 굽힘은 그대로)
#   curl: 네 손가락 끝·끝 마디를 amount만큼 손바닥 쪽으로 굽힘(중간 마디는 그대로라 갈고리 모양까지만)
#   rotate: 손 전체(21점)를 손목 둘레로 axis·deg만큼 돌림(아바타 축, 오른손을 z축 -각도로 돌리면 손끝이 아바타 왼쪽=얼굴 가운데 쪽으로 기욺)
#   align: 손가락(finger)을 기준 손가락(ref)의 뿌리→끝 방향으로 곧게(마디 길이 유지) amount만큼. 뿌리 마디째 굽은 손가락을 세울 때
#   fist: 네 손가락을 마디 각도 angles(뿌리·중간·끝, 도)로 직접 굽혀 주먹. 마디 길이 유지, 엄지는 그대로
# 아래 값은 단어마다 사전 영상과 시험 빌드(손목·손끝 수치, 정면 렌더)를 견주어 정했다. 수어로 맞는지는 사람이 /dict에서 확인한다
WORD_ADJUST: dict[str, list[dict]] = {
    # 맞다: 손이 세워진 채 아바타 오른쪽 볼·턱 옆에 있었다(손을 댄 2.0~2.8초 오른 검지 끝 x -0.089~-0.067m).
    # 사전 설명은 '1지 옆면을 턱 중앙에'. 사전 영상은 손목이 수어자 오른쪽 아래에 있고 손만 기울어 검지가 입·턱 가운데에 온다.
    # 손 전체를 x +0.075 옮기면 아래팔이 수평이 되고 팔꿈치가 어깨 높이로 들려(사전 영상에 없음) 손목은 조금만 옮기고 손을 15° 기울였다.
    # 시험 빌드에서 검지 끝 x -0.020~0.002m(가운데 ±2cm). 앞뒤로는 검지가 입·턱 앞 약 10~14cm에 떠 있는 채다
    # (아바타 턱 z 0.055가 손목 높이 가슴 앞면 z 0.12보다 뒤라 손을 뒤로 당기면 몸 관통 보정이 다시 민다)
    '11077': [
        {'op': 'shift', 'hand': 'right', 'd': [0.04, 0, 0], 'span': [1.9, 2.85], 'ramp': 0.3},
        {'op': 'rotate', 'hand': 'right', 'axis': [0, 0, 1], 'deg': -15, 'span': [1.9, 2.85], 'ramp': 0.3},
    ],
    # 반대: 두 손 손가락이 서로 엇갈려 통과한 채 있었다(2.0~2.7초 뼈대 간격 0.2~0.9cm, 최소 0.17cm, 좌우로 넘어간 양 최대 +5.6cm).
    # 사전 영상은 2.0초에 손가락 등이 한 번 맞닿고 2.1초 뒤 조금 벌어졌다가(2.4~2.5초 어림 4cm) 내린다.
    # 두 손을 각 3cm(2.3~2.55초에는 0.7cm 더) 벌려 시험 빌드에서 최소 간격 1.98cm(2.04초, 맞닿음), 1.2cm 미만 0프레임
    '7790': [
        {'op': 'shift', 'hand': 'right', 'd': [-0.03, 0, 0], 'span': [2.0, 2.72], 'ramp': 0.12},
        {'op': 'shift', 'hand': 'left', 'd': [0.03, 0, 0], 'span': [2.0, 2.72], 'ramp': 0.12},
        {'op': 'shift', 'hand': 'right', 'd': [-0.007, 0, 0], 'span': [2.3, 2.55], 'ramp': 0.15},
        {'op': 'shift', 'hand': 'left', 'd': [0.007, 0, 0], 'span': [2.3, 2.55], 'ramp': 0.15},
    ],
    # 꼭: 왼손이 낮아 오른 새끼가 왼 주먹 안쪽으로 파고들었다(새끼 끝 높이 차 -0.23 어깨폭, 1.2cm 미만 겹침 42프레임).
    # 사전 영상은 왼 주먹이 위, 오른 주먹이 아래이고 두 새끼가 가운데에서 서로 건다(두 손목 높이 차 0.68~0.69 어깨폭).
    # 왼손을 올려 시험 빌드에서 왼 손목 +2.0cm, 높이 차 0.70~0.72 어깨폭, 겹침 3프레임(1.47~1.53초 엇갈리는 순간, 원래도 있던 것)
    '12710': [
        {'op': 'shift', 'hand': 'left', 'd': [0, 0.018, 0], 'span': [1.6, 2.75], 'ramp': 0.2},
    ],
    # 건너다: 1.75~1.80초에 오른 손가락이 왼 손목을 뚫고 올라왔다(오른손↔왼 아래팔 최소 0.64cm, 두 손 최소 0.02cm).
    # 사전 영상은 오른손이 왼 아래팔 뒤(몸 쪽)로 내려갔다가 왼 손목 뒤로 올라와 넘어간다.
    # 오른손을 몸 쪽으로 6cm 옮겨 시험 빌드에서 오른손↔왼 아래팔 최소 4.4cm, 두 손 최소 1.81cm, 겹침 0프레임.
    # 리타기팅이 두 손을 함께 다뤄 왼 손목도 1.4~2.0초에 최대 약 4.8cm 달라진다(2.2초 뒤는 같음)
    # 남은 차이(2D 대조): 2.1~2.9초 사전 영상 왼 손목은 몸 가운데보다 수어자 오른쪽 0.68 어깨폭(손끝 1.32)인데 아바타는 가운데(0)라
    # 왼손이 오른손 아래까지 건너오지 못한다(약 15cm). 왼손 x ±0.10~0.12 옮긴 시험은 좌우로 거의 안 움직이고 아래·몸 쪽으로만 가서 넣지 않았다
    '11219': [
        {'op': 'shift', 'hand': 'right', 'd': [0, 0, -0.06], 'span': [1.42, 1.82], 'ramp': 0.15},
    ],
    # 어떻게: 수어자 좌표 자체에서 두 손이 엇갈려 손가락이 상대 손 위로 지나갔다(최소 0.02cm, 1.2cm 미만 74/268프레임).
    # 사전 영상은 두 손이 가운데에서 옆면끼리 닿을 뿐 엇갈리지 않는다. 두 손을 바깥으로 각 2.75cm(겹침이 남은 3.45~3.6초 0.4cm,
    # 2.74~2.8초 0.2cm 더) 벌려 시험 빌드에서 최소 1.44cm, 겹침 0프레임. 두드리는 리듬은 남는다(2.6초 7.7cm)
    '7256': [
        {'op': 'shift', 'hand': 'right', 'd': [-0.0275, 0, 0], 'span': [2.3, 3.75], 'ramp': 0.15},
        {'op': 'shift', 'hand': 'left', 'd': [0.0275, 0, 0], 'span': [2.3, 3.75], 'ramp': 0.15},
        {'op': 'shift', 'hand': 'right', 'd': [-0.004, 0, 0], 'span': [3.45, 3.6], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'left', 'd': [0.004, 0, 0], 'span': [3.45, 3.6], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'right', 'd': [-0.002, 0, 0], 'span': [2.74, 2.8], 'ramp': 0.06},
        {'op': 'shift', 'hand': 'left', 'd': [0.002, 0, 0], 'span': [2.74, 2.8], 'ramp': 0.06},
    ],
    # 안내: 1.5~2.1초에 오른손이 왼손 손가락을 뚫고 지나갔고, 앞을 덮는 모습은 끝(2.4~2.7초)에만 나왔다
    # (오른 손목 z - 왼 손목 z: 1.6초 0, 1.8초 -1.7, 2.0초 -1.5cm). 사전 영상은 1.6초부터 오른손이 왼손 손가락 앞을 덮는다.
    # 손목 높이는 원래 맞아 앞뒤만 고쳤다. 시험 빌드에서 1.6~2.0초 앞뒤 차 +7.7~+8.1cm, 겹침 77→20프레임.
    # 2.19~2.44초 겹침(최소 0.0cm)은 남았다
    '11012': [
        {'op': 'shift', 'hand': 'right', 'd': [0, 0.01, 0.05], 'span': [1.4, 2.3], 'ramp': 0.25},
    ],
    # 약: 오른 새끼가 뿌리 마디째 굽어 가려졌다(1.6초 굽힘 109°, 같은 때 약지 60°). 사전 영상은 새끼가 약지 옆에서 살짝 펴져 보인다.
    # extend는 뿌리 마디를 펴지 못해 새끼 끝이 0.2cm만 움직였다. 약지 방향으로 60% 세워 시험 빌드에서 1.6초 66°,
    # 1.9초 그림에서 아래로 향한 손가락이 2개에서 3개로 보였다. 다른 손가락·팔은 0.00cm 그대로
    '11990': [
        {'op': 'align', 'hand': 'right', 'finger': 'little', 'ref': 'ring', 'amount': 0.6, 'span': [1.4, 3.0], 'ramp': 0.2},
    ],
    # 약국: 문지르는 구간에 오른 중지 끝이 왼손 위에 떠 있었다(왼 손바닥 면에서 4.9~7.2cm, 손바닥 중심까지 최소 6.6cm).
    # 사전 영상은 1.4~1.6초에 오른 중지 끝이 왼 손바닥에 닿아 문지른다. 오른손을 내려 시험 빌드에서 면 거리 1.33~1.4초 2.4~3.8cm,
    # 1.43~1.6초 3.4~4.7cm, 손바닥 중심까지 최소 3.9cm. 두 번째 연산은 리타기팅에서 거의 막혔다(손목 y -0.1~-0.3cm)
    '7016': [
        {'op': 'shift', 'hand': 'right', 'd': [0.0045, -0.058, -0.011], 'span': [1.34, 1.62], 'ramp': 0.12},
        {'op': 'shift', 'hand': 'right', 'd': [0.012, -0.016, -0.008], 'span': [1.43, 1.6], 'ramp': 0.06},
    ],
    # 우산: 1.5~3.0초에 두 손이 검지가 펴진 반쯤 쥔 손이었다(검지 끝↔손바닥 중심 9~10cm). 사전 영상은 두 손 다 꽉 쥔 주먹이다.
    # curl은 중간 마디를 그대로 둬 갈고리 모양까지만 됐다. 마디 각도 80/100/65°(arm_safety.ROM 한계 안)로 쥐어
    # 시험 빌드에서 검지 끝↔손바닥 중심 3.2~3.6cm, 중지 1.6cm
    '12059': [
        {'op': 'fist', 'hand': 'right', 'angles': [80, 100, 65], 'span': [1.1, 3.2], 'ramp': 0.2},
        {'op': 'fist', 'hand': 'left', 'angles': [80, 100, 65], 'span': [1.1, 3.2], 'ramp': 0.2},
    ],
    # 병원: 두드리는 1.3~1.65초에 오른손이 왼손 뒤(몸 쪽)에 있어 왼 손바닥 평면을 뚫었다(검지 끝↔왼 손등 평면 -0.8cm).
    # 사전 영상은 오른 검지·중지가 왼 손등 위 앞쪽에서 닿는다. 오른손을 앞으로 3cm 옮겨 시험 빌드에서 손등 평면 앞 +3.8~+6.6cm.
    # 1.32~1.50초 오른 엄지↔왼 중지·약지 끝 겹침(0.2~0.6cm)이 남고, 리타기팅 전체 보정 때문에 2.0~3.0초 왼손도 최대 3.8cm 바뀐다
    '10964': [
        {'op': 'shift', 'hand': 'right', 'd': [0, 0, 0.03], 'span': [1.25, 1.65], 'ramp': 0.15},
    ],
    # 차에서 내리다: 오른손이 턱 앞 높이에 떠 있었다(오른 검지 끝↔왼 손바닥 중심 1.8초 20.7, 2.0초 14.8cm).
    # 사전 영상은 1.8~2.2초에 오른 1·2지 끝이 위로 편 왼 손바닥에 닿는다. NO_FACE_CONTACT와 함께 0.1초마다 옮길 양을 정해
    # 시험 빌드에서 1.8초 3.4, 2.0초 5.2, 2.2초 4.8cm. 왼 손바닥이 위가 아니라 약 45~50° 기울어 있어 손바닥 가운데에는 닿지 않는다
    '6177': [
        {'op': 'shift', 'hand': 'right', 'd': [0.013, -0.039, 0.009], 'span': [1.7, 1.7], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'right', 'd': [0.027, -0.078, 0.018], 'span': [1.8, 1.8], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'right', 'd': [0.03, -0.07, 0.015], 'span': [1.9, 1.9], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'right', 'd': [0.027, -0.065, 0.011], 'span': [2.0, 2.0], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'right', 'd': [0.04, -0.079, -0.001], 'span': [2.1, 2.1], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'right', 'd': [0.074, -0.078, -0.042], 'span': [2.2, 2.2], 'ramp': 0.1},
        {'op': 'shift', 'hand': 'right', 'd': [0.037, -0.039, -0.021], 'span': [2.3, 2.3], 'ramp': 0.1},
    ],
    # 감사: 두 번 대는 1.65~1.70·2.15초에 오른 새끼 중간 마디 중심이 왼 손등 면에서 4.3~4.4·3.7cm 위에 떠 있었다.
    # 사전 설명은 '오른손 4지 옆면을 왼 손등에 두 번 댄다', 사전 영상도 두 번 다 닿는다.
    # 오른손을 아래로 1.8cm 옮겨 시험 빌드에서 첫 번째(1.65초) 오른 새끼 중간 마디 4.3→3.0cm. 손등 법선 쪽(뒤로 포함)으로 옮기면
    # 몸 관통 보정이 오른손을 앞으로 다시 밀어(앞 이동 최대 8.2cm) 효과가 없었다. 두 번째(2.15초)는 4cm를 옮겨도 3.7→3.5cm로
    # 거의 안 움직여 1.8cm만 둔다. 남은 간격은 두 손 충돌 규칙(arm_safety.R_HAND 1.5 + R_FINGER 1.0cm)이 막는 몫이 크고,
    # 이 규칙은 모든 단어에 걸려 여기서 바꾸지 않았다
    # 타다(탑승): 사전 영상은 오른 2지·3지 끝(다리)이 위로 편 왼 손바닥에 선다. 얼굴 기준을 끈 뒤에도 2.0~2.35초 오른 2지 끝마디가
    # 왼 손바닥 가운데보다 약 9cm 위에 있어 오른손을 내린다. 시험 빌드: -0.07은 9cm 그대로(왼손도 같이 내려감), -0.13은 1.94초에 끝마디가
    # 손바닥보다 3.4cm 아래(뚫음), -0.09는 1.95~2.35초 끝마디가 손바닥 위 0.1~3.2cm·앞 3.5~7cm
    '4463': [
        {'op': 'shift', 'hand': 'right', 'd': [0, -0.09, 0], 'span': [1.9, 2.4], 'ramp': 0.15},
    ],
    # 짐: 사전 영상은 오른손으로 오른 어깨(가방끈 자리)를 잡는다. 2.1~2.45초 아바타 손목이 사전 영상보다 0.32 어깨너비(약 7cm),
    # 중지 끝이 0.17 어깨너비 낮아 가슴 앞에 있었다
    '11085': [
        {'op': 'shift', 'hand': 'right', 'd': [0.015, 0.06, 0], 'span': [1.85, 2.75], 'ramp': 0.2},
    ],
    # 화나다: 1.9~2.6초 아바타 오른손이 사전 영상보다 0.25 어깨폭 낮고 0.24 어깨폭 바깥(오른쪽)에 있었다
    # 시험 빌드: [-0.05, 0.06]은 더 바깥(차 0.52), [0.05, 0.06]은 볼 높이까지 올라감(차 0.28), [0.05, 0.02]에서 2.05~2.74초 차 0.11~0.16
    '1086': [
        {'op': 'shift', 'hand': 'right', 'd': [0.05, 0.02, 0], 'span': [1.9, 2.65], 'ramp': 0.2},
    ],
    # 여자(24034) 보류: 사전 영상은 팔뚝을 세우고 주먹에서 새끼손가락만 위로 세우는데, 손 좌표 추출이 검지·중지·약지를
    # 편 것으로 잡아 아바타가 손바닥을 가슴에 댔다. fist(검지·중지·약지만)로 손모양은 맞췄지만 손이 옆으로 누워
    # 새끼손가락이 위가 아니라 옆을 향하고 가슴에 붙어 있어 목록에서 뺐다
    '2372': [
        {'op': 'shift', 'hand': 'right', 'd': [0, -0.018, 0], 'span': [1.62, 1.78], 'ramp': 0.08},
        {'op': 'shift', 'hand': 'right', 'd': [0, -0.018, 0], 'span': [2.07, 2.23], 'ramp': 0.08},
    ],
    # 화장실(971): 손이 사전 영상보다 약 9cm 높다(손목 높이: 사전 영상 어깨 아래 1.17 어깨폭, 아바타 0.75 어깨폭).
    # 사전 영상은 위팔이 거의 수직으로 내려오고 아래팔이 수평보다 약 23° 아래로 앞을 향하는데, 아바타는 아래팔이 조금 위를 향한다.
    # 손을 아래로 6cm, 또는 아래·앞으로 7cm씩 옮긴 시험 빌드 모두 2.0~2.6초 아바타 손목 높이가 0.1 어깨폭(약 2cm) 안쪽으로만 바뀌어 넣지 않았다. 원인(관절 범위나 몸 보정 중 어느 것)은 찾지 못했다
    # 화장실은 얼굴 기준(NO_FACE_CONTACT)을 꺼도 손 위치가 그대로였다(10프레임 차 0.38~0.48 어깨폭 같음)
    # 신호등(10794): 사전 영상은 두 손이 몸 가운데에 위아래로 붙어(오른손이 0.15 어깨폭 위) 함께 내려가는데, 아바타는 오른손이 0.3~0.4 어깨폭
    # 높고 1.7~2.3초 왼손이 0.3 어깨폭 낮아 위아래로 벌어진다. 얼굴 기준 끄기는 효과 없음. 오른손 -6cm·왼손 +5cm 옮긴 시험은 두 손 위아래가
    # 뒤바뀌어(왼손이 위) 넣지 않았다. 두 손이 붙는 자세를 겹침 보정이 떼어 놓는 것으로 추측(확인 안 함)
    # 괜찮다(9466): 아래팔이 약 26° 기운 문제(사전 영상 약 14°)는 아바타 비율(턱이 어깨보다 7.8cm만 높고 가슴 앞면보다 뒤) 때문에
    # 관통 없이 세울 자세가 없었다(가장 세운 것 17°, 그때 손 62°). 손목을 바깥으로 3cm 옮긴 시험은 턱 접촉 보정이 덮어써 효과가 없어 넣지 않았다
}

# 두 손이 서로 파고드는 단어: 두 손 손가락·손바닥 뼈대 선 사이 최소 간격(m). 손가락 굵기(약 1.6cm)보다 좁으면 겹쳐 보인다.
# 맞닿는 동작도 겉면이 닿는 데서 멈추게 한다. 리타기팅 결과를 재어 모자란 만큼 두 손을 반씩 벌린 좌표로 다시 푼다(separate_hands)
HAND_GAP: dict[str, float] = {
    '12710': 0.014,  # 꼭: 위 WORD_ADJUST와 함께 걸린 구간(1.6~2.8초) 두 손 간격 1.6~2.2cm, 새끼끼리 1.52~1.86cm(겉면이 닿는 정도)
    '11219': 0.014,  # 건너다: shift만으로 1.57초에 0.72cm 겹침 1프레임이 남아 더함. 시험 빌드 최소 1.81cm, 겹침 0프레임
    '11012': 0.016,  # 안내: 벌리기 전 최소 0.01cm. 시험 빌드에서도 2.19~2.44초는 0.0cm로 풀리지 않았다
    '12059': 0.014,  # 우산: 주먹을 쥐자 두 주먹을 맞대는 1.6~1.84초가 0.62cm로 파고들어 더함. 시험 빌드 최소 1.29cm, 겹침 0프레임
}


def _hand_segments(p):
    """arm_points 결과에서 손 뼈대 선분들(손목→손가락 뿌리, 손가락 마디)"""
    out = []
    for r0 in (3, 7, 11, 15, 19):  # 엄지·검지·중지·약지·새끼 뿌리
        out.append((p[2], p[r0]))
        out += [(p[r0 + k], p[r0 + k + 1]) for k in range(3)]
    return out


def hand_gaps(frames, rest, gap):
    """프레임마다 두 손 사이 최소 간격과, 그 간격을 gap으로 만들려면 오른손을 옮길 벡터(왼손은 반대)"""
    n = len(frames)
    md, push = np.full(n, 9.0), np.zeros((n, 3))
    for k, f in enumerate(frames):
        L = rv.arm_points(f['local'], f['world'], rest, 'left')
        R = rv.arm_points(f['local'], f['world'], rest, 'right')
        best = (9.0, None, None)
        for a1, b1 in _hand_segments(L):
            for a2, b2 in _hand_segments(R):
                d, _, _, c1, c2 = AS.seg_closest(a1, b1, a2, b2)
                if d < best[0]:
                    best = (d, c1, c2)
        md[k] = best[0]
        if best[0] < gap:
            push[k] = rv.unit(best[2] - best[1]) * (gap - best[0])
    return md, push


def separate_hands(kp, frames, stats, rest, run, gap, iters=3):
    """두 손 겹침 풀기: 모자란 간격을 시간 평활(겹친 앞뒤로 부드럽게)한 뒤 두 손 좌표를 반씩 벌려 다시 푼다(최대 iters번)"""
    fps = float(kp['fps'])
    base = {s: np.array([f[s] for f in kp['frames']], float) for s in ('left', 'right')}
    total = np.zeros((len(kp['frames']), 3))
    to_kp = np.array([1.0, -1.0, -1.0]) / stats['avatar_scale']  # 아바타 축·축척 → 수어자 카메라 축
    out = frames, None, stats
    md0 = None
    for _ in range(iters):
        md, push = hand_gaps(out[0], rest, gap)
        md0 = md if md0 is None else md0
        if md.min() >= gap * 0.9:
            break
        total += rv.smooth_keep(push, max(1.0, 0.08 * fps))
        for k, f in enumerate(kp['frames']):
            f['right'] = (base['right'][k] + total[k] / 2 * to_kp).round(5).tolist()
            f['left'] = (base['left'][k] - total[k] / 2 * to_kp).round(5).tolist()
        out = run()
    if out[1] is None:
        out = run()
    md, _ = hand_gaps(out[0], rest, gap)
    out[2]['hand_gap_cm'] = {'target': round(gap * 100, 1), 'before_min': round(float(md0.min()) * 100, 2),
                             'after_min': round(float(md.min()) * 100, 2), 'shift_max': round(float(np.linalg.norm(total, axis=1).max()) * 100, 1)}
    return out


# hand21 손가락 번호(뿌리→끝). retarget_vrm.FINGERS와 같은 순서
HAND_FINGERS = {'index': (5, 6, 7, 8), 'middle': (9, 10, 11, 12), 'ring': (13, 14, 15, 16), 'little': (17, 18, 19, 20)}


def _ramp_weights(times, span, ramp):
    t = np.asarray(times, float)
    if not span:
        return np.ones(len(t))
    a, b = span
    w = np.clip(np.minimum((t - (a - ramp)) / max(ramp, 1e-6), ((b + ramp) - t) / max(ramp, 1e-6)), 0, 1)
    return w * w * (3 - 2 * w)


def adjust_kp(kp: dict, ops: list[dict]) -> None:
    """WORD_ADJUST 적용. kp 좌표는 정면 카메라 축(x 오른쪽, y 아래, z 깊이)이라 아바타 축 값을 (x, -y, -z)로 바꿔 쓴다"""
    fps = float(kp['fps'])
    i0 = kp['frames'][0]['i']
    times = [(f['i'] - i0) / fps for f in kp['frames']]
    flip = np.array([1.0, -1.0, -1.0])  # 아바타 축 ↔ 수어자 카메라 축
    for op in ops:
        w = _ramp_weights(times, op.get('span'), op.get('ramp', 0.2))
        live = [(f, wk) for f, wk in zip(kp['frames'], w) if wk > 0 and f.get(op['hand'])]
        if op['op'] == 'fist':
            # 손바닥 쪽 부호: 구간 안 프레임에서 손바닥 법선(검지 뿌리×새끼 뿌리)과 원래 손가락이 굽은 쪽(뿌리→끝)의 내적 합
            sgn = 0.0
            for f, _ in live:
                p = np.asarray(f[op['hand']], float)
                n = np.cross(p[5] - p[0], p[17] - p[0])
                sgn += sum(float(np.dot(n, p[tip] - p[mcp])) for mcp, _, _, tip in HAND_FINGERS.values())
            sgn = 1.0 if sgn >= 0 else -1.0
            a1, a2, a3 = np.radians(op.get('angles', [80, 100, 65]))
        for f, wk in live:
            p = np.asarray(f[op['hand']], float)
            if op['op'] == 'shift':
                p = p + wk * np.asarray(op['d'], float) * np.array([1.0, -1.0, -1.0])
            elif op['op'] == 'extend':  # 뿌리 마디 방향으로 곧게 편 위치 쪽으로
                ids = HAND_FINGERS[op['finger']]
                d = rv.unit(p[ids[1]] - p[ids[0]])
                prev = p[ids[0]]
                straight = []
                for j in ids[1:]:
                    prev = prev + d * np.linalg.norm(p[j] - p[ids[ids.index(j) - 1]])
                    straight.append(prev)
                for j, s in zip(ids[1:], straight):
                    p[j] = p[j] + wk * op['amount'] * (s - p[j])
            elif op['op'] == 'curl':  # 손끝을 손바닥 아래쪽(뿌리 마디와 손목 사이)으로, 끝 마디는 그 사이로
                wrist = p[0]
                for mcp, pip, dip, tip in HAND_FINGERS.values():
                    t_goal = p[mcp] + 0.35 * (wrist - p[mcp]) + 0.3 * (p[pip] - p[mcp])
                    d_goal = (p[pip] + t_goal) / 2 + 0.3 * (p[pip] - (p[mcp] + t_goal) / 2)
                    a = wk * op['amount']
                    p[tip] = p[tip] + a * (t_goal - p[tip])
                    p[dip] = p[dip] + a * (d_goal - p[dip])
            elif op['op'] == 'rotate':  # 손 21점을 손목(점 0) 둘레로 axis(아바타 축)·deg(도)만큼 돌림. 손 모양은 그대로
                ax = rv.unit(np.asarray(op['axis'], float))
                th = np.radians(op['deg']) * wk
                K = np.array([[0, -ax[2], ax[1]], [ax[2], 0, -ax[0]], [-ax[1], ax[0], 0]])
                R = np.eye(3) + np.sin(th) * K + (1 - np.cos(th)) * K @ K  # 로드리게스 회전 행렬
                q = p * flip
                p = (q[0] + (q - q[0]) @ R.T) * flip
            elif op['op'] == 'align':  # 손가락을 기준 손가락(ref)의 뿌리→끝 방향으로 곧게(마디 길이 유지) amount만큼
                ids, rid = HAND_FINGERS[op['finger']], HAND_FINGERS[op['ref']]
                d = rv.unit(p[rid[3]] - p[rid[0]])
                prev, goal = p[ids[0]], []
                for a, b in zip(ids[:-1], ids[1:]):  # 목표점을 모두 원래 좌표로 구한 뒤 한꺼번에 옮긴다
                    prev = prev + d * np.linalg.norm(p[b] - p[a])
                    goal.append(prev)
                for j, g in zip(ids[1:], goal):
                    p[j] = p[j] + wk * op['amount'] * (g - p[j])
            elif op['op'] == 'fist':  # 네 손가락을 뿌리·중간·끝 마디 각도로 굽혀 주먹. 손목→뿌리 방향 u와 손바닥 쪽 v가 이루는 면에서
                v = rv.unit(sgn * np.cross(p[5] - p[0], p[17] - p[0]))
                for mcp, pip, dip, tip in HAND_FINGERS.values():
                    u = p[mcp] - p[0]
                    u = rv.unit(u - np.dot(u, v) * v)
                    L = [np.linalg.norm(p[pip] - p[mcp]), np.linalg.norm(p[dip] - p[pip]), np.linalg.norm(p[tip] - p[dip])]
                    q, ang, goal = p[mcp].copy(), 0.0, []
                    for a, l in zip((a1, a2, a3), L):
                        ang += a
                        q = q + l * (np.cos(ang) * u + np.sin(ang) * v)
                        goal.append(q)
                    for j, g in zip((pip, dip, tip), goal):
                        p[j] = p[j] + wk * op.get('amount', 1.0) * (g - p[j])
            else:
                raise ValueError(f"모르는 WORD_ADJUST 연산: {op['op']}")
            f[op['hand']] =[[round(float(c), 5) for c in q] for q in p]

# 글 입력 분석(planner)이 찾는 단어 이름(사전 번호 → 이름들). 같은 이름에 뜻이 둘인 '눈'은 senses.json의 다른 뜻 동작으로 나눈다.
# 차에서 내리다(6177)는 '눈이 내리다'와 섞이지 않게 글 입력 목록에 넣지 않는다(시나리오 밖 기록용)
LEMMAS = {
    '5447': ['돕다', '도와주다'], '1420': ['필요', '필요하다'], '5407': ['서울'], '2760': ['기차역', '역'], '4623': ['곳'],
    '8472': ['여기'], '11077': ['맞다'], '7790': ['반대'], '12710': ['꼭'], '11219': ['건너다', '건너가다'],
    '7256': ['어떻게'], '6724': ['길'], '11012': ['안내', '안내하다'], '9855': ['지하철'],
    '2372': ['감사', '감사하다', '고맙다', '감사합니다'], '8799': ['어디'], '11796': ['가다'], '971': ['화장실'],
    '9466': ['괜찮다'], '5621': ['아프다'], '11990': ['약'], '7016': ['약국'], '12059': ['우산'], '7000': ['안경'],
    '10964': ['병원'], '5398': ['눈'],
    '6036': ['오른쪽', '우측', '오른편'], '12035': ['왼쪽', '좌측', '왼편'], '7336': ['기다리다', '대기'], '11931': ['모르다'],
    '11656': ['버스'], '120': ['택시'], '6929': ['계단', '층계'], '8119': ['찾다'], '12458': ['잃어버리다', '분실', '잃다'],
    '11087': ['지갑'], '10794': ['신호등'],
    # 가방(6361)의 다른 표제어 '들다'는 뜻이 여럿이라 넣지 않는다
    '4463': ['타다', '탑승', '올라타다'], '10772': ['엘리베이터', '승강기'], '2647': ['표', '승차권', '차표'],
    '4399': ['핸드폰', '휴대폰', '휴대전화'], '6891': ['경찰', '경찰관'], '9962': ['카드'],
    '10336': ['도착', '도착하다'], '7868': ['열쇠'], '6361': ['가방'], '12165': ['만나다'], '4631': ['공항'],
    '11575': ['가깝다'], '11085': ['짐'], '10720': ['설명', '설명하다'], '6979': ['주차', '주차하다'],
    '1352': ['학교'], '11785': ['혼자'], '10793': ['조심', '조심하다'], '8169': ['영수증'], '6990': ['지금'], '10887': ['의자'],
    '6970': ['식당'],
    '7277': ['다음'], '7254': ['시청'], '6146': ['백화점'], '15759': ['카페'], '3787': ['보건소'], '6044': ['신고', '신고하다'],
    '8198': ['커피'], '12027': ['시계'], '11964': ['아파트'], '4178': ['힘들다'], '9670': ['춥다'], '23875': ['받다'],
    '12052': ['신용카드'], '6670': ['급행'], '10979': ['마스크'], '11290': ['수어'], '11016': ['농인'], '8355': ['실수'],
    '48': ['원하다'], '9636': ['체온'],
    '14436': ['보청기'], '4185': ['통역사'], '6197': ['붕대'], '9694': ['우유'], '7273': ['콜라'],
    '3743': ['강아지'], '12293': ['하늘'], '483': ['평일'], '9038': ['축하', '축하하다'], '10315': ['경비실'], '3206': ['여행사'],
    # 사라지다(835)의 다른 표제어 '가시다'는 '가다'의 높임말과 글자가 같아 넣지 않는다. 아까(7776)의 '전'은 뜻이 여럿이라 넣지 않는다
    '7776': ['아까'], '9115': ['발견', '발견하다'], '1086': ['화나다', '화내다'], '11921': ['고민', '고민하다'], '8848': ['침착', '침착하다', '차분하다'],
    '11467': ['심하다', '굉장하다'], '835': ['사라지다'], '12080': ['언덕'], '1309': ['회원'], '2773': ['예전', '옛날'], '7777': ['아끼다'],
    '1719': ['반지', '가락지'],
    # 막히다(1276)의 다른 표제어 '먹다'는 뜻이 달라 넣지 않는다
    '12508': ['혹시', '혹'], '8384': ['복잡하다'], '1276': ['막히다', '막다'], '13988': ['차도'], '9376': ['마지막', '결과'],
    '12438': ['피곤', '피곤하다', '피로'], '6376': ['다행', '다행이다'], '2336': ['놀라다', '깜짝'], '10967': ['무섭다', '겁나다'],
    '7372': ['당황', '당황하다'], '11237': ['회사', '기업'], '6241': ['생각', '생각하다'],
    '10826': ['예쁘다', '곱다'], '10223': ['행복', '행복하다'], '9351': ['조용하다', '가만히'], '9360': ['기분', '감정'],
    '10420': ['시작', '시작하다', '처음'], '12007': ['웃다', '웃음'], '6574': ['쉽다'], '11031': ['남자', '남성'],
    '4751': ['아기', '갓난아기'], '8407': ['얼굴'], '6492': ['덥다', '더위'],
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
    for key, (src, t0, t1) in MIRROR_FILL.get(vid, {}).items():
        fps = float(lm['fps'])
        for i, f in enumerate(lm['frames']):
            if f.get(key) or not f.get(src) or not (t0 - 1e-6 <= i / fps <= t1 + 1e-6):
                continue
            cx = (f['pose'][11][0] + f['pose'][12][0]) / 2  # 정규화 화면 좌표의 몸 가운데
            f[key] = [[round(2 * cx - p[0], 5), *p[1:]] for p in f[src]]
    kp, _ = nl.lift_take_signer(lm, ref, f'NIKL{vid}', nl.UPPER_BODY)
    if vid in WORD_ADJUST:
        adjust_kp(kp, WORD_ADJUST[vid])
    if vid in NO_FACE_CONTACT:
        for f in kp['frames']:
            f['anchor'] = {}
    def run():
        h0 = rv.HEAD_CLEARANCE
        rv.HEAD_CLEARANCE = FACE_GAP.get(vid, h0)
        try:
            return rv.retarget(kp, rest, trim=False, body_front=bf, torso=torso, rest_pose=rest_pose,
                               forward=WORD_FORWARD.get(vid, 0.05), head=vid not in NO_HEAD_SCALE)
        finally:
            rv.HEAD_CLEARANCE = h0

    frames, (body, left, right), stats = run()
    if vid in HAND_GAP:
        frames, (body, left, right), stats = separate_hands(kp, frames, stats, rest, run, HAND_GAP[vid])
    fps = stats['fps']
    if vid in SEG_OVERRIDE:
        seg = list(SEG_OVERRIDE[vid])
    else:  # 손 올리기·내리기를 뺀 핵심 구간(앞뒤 여유 없음). HAND_GAP·WORD_ADJUST 뒤의 최종 프레임으로 계산한다
        seg = list(gloss_segment(frames, rest, fps))
    stats['gloss_segments'] = [[word, round(seg[0], 3), round(seg[1], 3)]]
    clip = rv.build_clip(kp, frames, stats, word)
    clip['retarget']['gloss'] = word
    if 'hand_gap_cm' in stats:
        clip['retarget']['hand_gap_cm'] = stats['hand_gap_cm']
    if vid in WORD_ADJUST:
        clip['retarget']['word_adjust'] = WORD_ADJUST[vid]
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
