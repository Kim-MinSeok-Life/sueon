# 크레딧 및 라이선스

## 한눈에 보기

| 자료 | 출처 | 라이선스·조건 | Git | 공유 ZIP |
|---|---|---|:---:|:---:|
| 3D 아바타 `public/models/avatar.vrm` | pixiv Inc. VRM 샘플 | VRM Public License 1.0 (재배포·수정 허용) | ✅ | ✅ |
| 2D→3D 복원 기준값 `scripts/lift_ref_avatar.json` | 위 3D 아바타 `avatar.vrm`의 뼈 위치를 잰 값(`scripts/build_lift_ref_vrm.py`) | 아바타와 같음 (VRM Public License 1.0) | ✅ | ✅ |
| 특징 계산 시험 자료 `tests/fixtures/sign_feature_synthetic.json` | 직접 정한 가짜 몸·손 좌표(`scripts/build_feature_fixture.py`) | 팀 자체 제작 | ✅ | ✅ |
| 수어사전 `public/ksl/dictionary.json` | 국립국어원 한국수어사전 한국어대응표현정보(공공데이터포털 15135637) | 이용허락범위 제한 없음(공공데이터포털 표시). 형식만 JSON으로 바꿈 | ✅ | ✅ |
| 문법 기준 | 국립국어원 「한국수어 문법」(2021) | 공공누리 제4유형(출처표시·상업적 이용금지·변경금지). 책의 문장·표·그림은 싣지 않고, 책에 설명된 문법 규칙을 바탕으로 코드를 새로 작성함. 저작권은 표현을 보호하고 규칙·생각은 보호하지 않으므로 2차적 저작물(저작권법 제5조)에 해당하지 않음. 인용은 쪽수와 함께 짧게 | — | — |
| 손·몸·얼굴 관절 모델과 실행 파일 `public/models/mediapipe/`, `public/mediapipe/wasm/` | Google MediaPipe(`@mediapipe/tasks-vision` 1.2.2) | Apache License 2.0 (`public/mediapipe/NOTICE.txt`) | ✅ | ✅ |
| 국립국어원 한국수어사전 **영상** | 국립국어원 한국수어사전 | 영상별 저작권 정책(CC 미적용). 영상 확인 기간: 2026-11-29 ~ 2026-12-07. 저장소·앱에 넣지 않음. 영상 속 촬영자의 얼굴은 쓰지 않음. 아바타 동작용 관절 좌표 추출(로컬)과 개발용 검수 화면(국립국어원 서버 영상을 그대로 재생)에 씀 | ❌ | ❌ |
| 수어온사전 단어 동작 `public/motions/sueon_dict/` | 국립국어원 한국수어사전 영상의 관절 좌표(MediaPipe)를 아바타 뼈대로 수학적으로 옮김(`scripts/build_nikl_signs.py`). 파일 이름 = 사전 번호 | 영상·얼굴은 넣지 않고 좌표에서 계산한 뼈 회전만 담음. 비영리 이용, 국립국어원 이용 허락 확인 중 | ✅ | 확인 중 |
| 몸짓 동작 `public/motions/gesture/` | 직접 제작(끄덕임·고개 젓기, 숙임·쉼은 `scripts/build_gesture_motions.py`). 근거: 「한국수어 문법」(2021) 66~67쪽, 177~179쪽 | 팀 자체 제작 | ✅ | ✅ |
| 테스트 동작 `public/motions/test/` | 직접 제작(`scripts/build-test-motions.mjs`) | 팀 자체 제작 · **수어 아님** | ✅ | ✅ |

> **한국수어 전문가 검수: 0건.** 저장소에는 시나리오용 수어 단어 동작 28개가 있고(자체 대조만 함), 카메라 인식 견본 데이터는 없습니다. 웹 서비스 운영 빌드에서는 동작·견본 경로를 차단합니다(`src/proxy.ts`).

---

## 3D 아바타

| 항목 | 내용 |
|---|---|
| 원본 이름 | VRM1_Constraint_Twist_Sample |
| 저작권 | (c) 2022 pixiv Inc. |
| 라이선스 | VRM Public License 1.0 — https://vrm.dev/licenses/1.0/ |
| 출처 | https://github.com/vrm-c/vrm-specification/tree/master/samples/VRM1_Constraint_Twist_Sample |
| 가져온 시점 | 2026-10-29, 커밋 `94e82dd346fa6cf0337c4421728640e5252dd38e` |
| 변경 | 파일명만 `avatar.vrm`으로 변경. 내용 동일(SHA-256 `12c2b97e95e700783a6a550dc0eee2d7880aeedccef9ae67bc4c5a2f0f2631a2`) |

VRM 파일 안의 이용 조건(`VRMC_vrm.meta`, 파일에서 직접 읽은 값):

| 필드 | 값 | 의미 |
|---|---|---|
| avatarPermission | everyone | 누구나 아바타로 사용 가능 |
| commercialUsage | corporation | 기업의 상업 이용까지 허용 |
| creditNotation | unnecessary | 크레딧 표기 의무 없음(그래도 표기함) |
| allowRedistribution | true | 재배포 허용 |
| modification | allowModificationRedistribution | 수정·수정본 재배포 허용 |
| allowAntisocialOrHateUsage | false | 반사회적·혐오 목적 사용 금지 |

> 라이선스 전문은 작업 환경에서 vrm.dev 접속이 막혀 저장소에 넣지 못했습니다. 배포 전 위 주소에서 확인하세요.

---

## 오픈소스 의존성 (npm 설치, 저장소에는 미포함)

| 패키지 | 버전 | 라이선스 |
|---|---|---|
| next | 16.4.6 | MIT |
| react / react-dom | 19.2.9 | MIT |
| three | 0.186.1 | MIT |
| @pixiv/three-vrm | 3.5.5 | MIT |
| pretendard (글꼴) | 1.3.9 | SIL Open Font License 1.1 |
| @mediapipe/tasks-vision (카메라 인식) | 1.2.2 | Apache-2.0 |
