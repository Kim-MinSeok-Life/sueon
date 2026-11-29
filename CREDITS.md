# 크레딧 및 라이선스

> 이 저장소의 수어 동작·인식 견본은 과학기술정보통신부와 한국지능정보사회진흥원의 「지능정보산업 인프라 조성」 사업으로 구축된 외부 데이터 「수어 영상」 데이터를 이용해 만들었습니다(한국지능정보사회진흥원 사업 결과).

## 한눈에 보기

| 자료 | 출처 | 라이선스·조건 | Git | 공유 ZIP |
|---|---|---|:---:|:---:|
| 3D 아바타 `public/models/avatar.vrm` | pixiv Inc. VRM 샘플 | VRM Public License 1.0 (재배포·수정 허용) | ✅ | ✅ |
| 수어 단어 동작 `public/motions/extsrc_gloss`, `extsrc_real02` | 외부 데이터 수어 영상(데이터셋 103) 파생 | 이용약관 동의 · AI 학습용. 재사용 조건은 **외부 데이터 이용약관**을 따름 | ✅ | ✅ |
| 뜻별 동작 `public/motions/extsrc_gloss/v*.json`, 문장 통째 동작 `public/motions/scenario/` | 외부 데이터 수어 영상(데이터셋 103) 파생(문장 동작은 원본 얼굴 좌표의 표정·고개 값 포함) | 위와 같음 | ✅ | ✅ |
| 카메라 인식 견본 `public/signs/ksl/templates.json`, 시험 자료 `tests/fixtures/*.json` | 외부 데이터 수어 영상을 MediaPipe로 측정한 특징 값(영상·이미지는 저장하지 않음) | 위와 같음 | ✅ | ✅ |
| 옛 근사 동작 `public/motions/sample`, `stabilized` | 외부 데이터 경량 샘플 파생(초기) | 위와 같음 | ✅ | ✅ |
| 발췌 키포인트 `data/keypoints/` | 외부 데이터 원본 좌표 발췌 | 원본 데이터로 취급 | ❌ | ✅(팀 내부만) |
| 형태소 원본 `data/morphemes/` (작은 JSON 몇 개) | 외부 데이터 형태소 라벨 | 권한 확인 때 함께 검토 | ✅ | ✅ |
| 수어사전 `public/ksl/dictionary.json` | 국립국어원 한국수어사전 한국어대응표현정보(공공데이터포털 15135637) | 이용허락범위 제한 없음(공공데이터포털 표시). 형식만 JSON으로 바꿈 | ✅ | ✅ |
| 문법 기준 | 국립국어원 「한국수어 문법」(2021) | 공공누리 제4유형(출처표시·상업적 이용금지·변경금지). 결과만 인용, 본문 미포함 | — | — |
| 손·몸 관절 모델과 실행 파일 `public/models/mediapipe/`, `public/mediapipe/wasm/` | Google MediaPipe(`@mediapipe/tasks-vision` 1.2.2) | Apache License 2.0 (`public/mediapipe/NOTICE.txt`) | ✅ | ✅ |
| 국립국어원 한국수어사전 **영상** | 국립국어원 | 영상별 저작권 정책(CC 미적용). 저장소·앱에 넣지 않고, 아바타 동작을 만드는 데 쓰지 않음. 동작이 사전과 같은지 팀 PC에서 눈으로 비교하는 기준으로만 사용(비교를 돕기 위해 일부 영상에서 관절 좌표를 뽑았으나 공개·배포·앱 탑재 없음). 개발용 검수 화면은 국립국어원 서버 영상을 그대로 재생하고 저장하지 않음(운영 빌드에서는 꺼짐). 대조 결과는 `public/motions/extsrc_gloss/senses.json`. 이용 허락을 국립국어원에 문의 중 | ❌ | ❌ |
| 테스트 동작 `public/motions/test/` | 직접 제작(`scripts/build-test-motions.mjs`) | 팀 자체 제작 · **수어 아님** | ✅ | ✅ |
| 외부 데이터 원본(약 95GB) | 외부 데이터 | 이용 신청자만 | ❌ | ❌ |

> **한국수어 전문가 검수: 0건.** 국립국어원 사전 영상과 대조한 동작 44개(일치 22 · 확인 부족 18 · 다름 4, 다름은 재생하지 않음, `public/motions/extsrc_gloss/senses.json`). 그 밖의 동작은 대조 전이며 실제 수어 번역으로 취급하지 않습니다.
> 외부 데이터 파생 동작은 팀 결정으로 GitHub 저장소에 포함합니다(2026-11-03 공개 저장소). 이 파일들을 다른 곳에서 쓰려면 외부 데이터 이용약관을 먼저 확인하세요. 원본과 발췌 키포인트는 Git에서 제외합니다(`.gitignore`). 웹 서비스 운영 빌드에서는 동작·견본 경로가 차단됩니다(`src/proxy.ts`). 시험 서버는 비밀번호 잠금(`SUEON_ACCESS_PASSWORD`)을 건 상태에서만 차단을 풀어 씁니다.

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

## 외부 데이터 파생 동작 — 만든 과정

| 시기 | 원본 | 처리 | 결과 |
|---|---|---|---|
| 1단계 | 경량 샘플 `New_sample.zip`(이용 신청 후 전달받음) | `import-extsrc-sample.py`로 근사 회전 변환 → `stabilize-sample-motions.py`로 급회전 완화 | `motions/sample`, `motions/stabilized` (8단어) |
| 2단계 | `[라벨]02_real_word_keypoint.zip`(촬영자 REAL02) | `extsrc_keypoints.py`(발췌·단위 정규화) → `retarget_vrm.py`(수학적 리타기팅) | `motions/extsrc_real02` (단어 9개) |
| 3단계 | `[라벨]02_real_sen_keypoint.zip` + `[라벨]01_real_sen_morpheme.zip`(REAL02 문장) | `build_gloss_library.py`로 형태소 구간을 잘라 리타기팅 | `motions/extsrc_gloss` 문장 속 단어 317개(g…) |
| 2026-11 | `[라벨]02_real_word_keypoint.zip` + `[라벨]01_real_word_morpheme.zip`(REAL02 단어) | `add_word_glosses.py`로 단어 구간을 잘라 리타기팅 | `motions/extsrc_gloss` 단어 영상 785개(w…) |
| 2026-11 | `[라벨]01_crowd_keypoint.zip` + `[라벨]01_crowd_morpheme.zip`(지문자, 일반인 CROWD01~10, **2D 좌표만**) | `lift_2d.py`로 2D → 3D 기하 복원(뼈 길이·손바닥 모양은 REAL02 3D 실측값) → `add_fingerspell_glosses.py`로 리타기팅 | `motions/extsrc_gloss` 숫자·역 이름 지문자 249개(f…) |

- 모두 **AI 모델 학습 결과가 아니라** 실제 촬영 좌표를 수학적으로 옮긴 것입니다.
- 지문자(f…)는 깊이를 추정했으므로 실제 농인 3D(g…, w…)보다 손 모양 정확도가 낮습니다. 검증 수치: `reports/lift_2d_validation_2026-11-05.json`.
- 초기 근사 동작은 촬영자(REAL01)와 라벨(REAL16)이 달랐습니다. 2단계부터는 같은 촬영자(REAL02)의 형태소를 씁니다.
- 원본 출처: [외부 데이터 수어 영상 (데이터셋 103)](https://extsrc.or.kr/extsrcdata/data/view.do?dataSetSn=103)
- 아바타 저작권과 외부 데이터 데이터 이용권은 별개입니다.

---

## 오픈소스 의존성 (npm 설치, 저장소에는 미포함)

| 패키지 | 버전 | 라이선스 |
|---|---|---|
| next | 16.4.1 | MIT |
| react / react-dom | 19.2.9 | MIT |
| three | 0.186.1 | MIT |
| @pixiv/three-vrm | 3.5.5 | MIT |
| @anthropic-ai/sdk (LLM 선택 기능) | 1.3.0 | Apache-2.0 |
| pretendard (글꼴) | 1.3.9 | SIL Open Font License 1.1 |
| @mediapipe/tasks-vision (카메라 인식) | 1.2.2 | Apache-2.0 |
