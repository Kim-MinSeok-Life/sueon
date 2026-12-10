# SUEO:N(수어온) 아키텍처

> 수어온의 공개 설계도다. 배포된 공개 서버를 기준으로 전체 구조, 데이터 흐름, 폴더, 데이터 형식, 공개·보안 규칙을 적는다.
> 구현이나 시험으로 구조가 바뀌면 이 문서도 같이 고친다. 설치·실행은 `docs/START_HERE.md`를 본다.

## 목차

| 절 | 내용 |
|---|---|
| 1 | 한눈에 보기 |
| 2 | 전체 구조 그림(배포 기준) |
| 3 | 정방향: 글·음성 → 아바타 수어 |
| 4 | 역방향: 카메라 → 글 |
| 5 | 모션 리타기팅 파이프라인(로컬, 배포 안 함) |
| 6 | 폴더 구조 |
| 7 | 데이터 형식 |
| 8 | 화면과 서버 경로 |
| 9 | 공개·보안·비용 규칙 |
| 10 | 기술 스택 |
| 11 | 한계와 검증 상태 |

---

## 1. 한눈에 보기

| 방향 | 입력 | 처리 | 출력 |
|---|---|---|---|
| 정방향 | 한국어 글·음성 | 시나리오 문장 맞춤 또는 규칙 분석(+Gemini 보조) → 한국수어 단어 순서 | 3D 아바타 수어 + 질문 표정 |
| 역방향 | 휴대폰 카메라 | MediaPipe 관절 좌표(기기 안) → 구간 자르기 → 단어 판정 → 문장 | 한국어 글 |

| 원칙 | 내용 |
|---|---|
| 한 뜻 = 한 단어 = 한 동작 | 수어온사전의 단어 하나는 국립국어원 한국수어사전 항목(번호) 하나와 그 영상 하나에 대응한다 |
| 동작은 옮긴 것 | 아바타 동작은 사전 영상의 관절 좌표를 수학적으로 옮긴 것이다. 영상과 촬영자 얼굴은 앱에 넣지 않는다 |
| AI는 보조 | AI는 Gemini(문장 분석 보조)와 브라우저 음성 인식뿐이다. 규칙·사전·리타기팅은 직접 만든 알고리즘이다 |
| 영상은 기기 안 | 카메라 영상은 서버로 보내지 않는다 |

## 2. 전체 구조 그림(배포 기준)

```mermaid
flowchart LR
  subgraph User["사용자 휴대폰 브라우저"]
    UI["화면<br/>SignTranslator · CameraSign"]
    STT["음성 인식·합성<br/>Web Speech API"]
    PLAN["문장 분석<br/>scenarios.ts · planner.ts"]
    PLAY["아바타 재생<br/>AvatarStage · MotionPlayer<br/>three.js + three-vrm"]
    CAM["카메라 인식<br/>MediaPipe tasks-vision(wasm)<br/>features · segmenter · classifier"]
  end

  subgraph Vercel["Vercel (Next.js 16)"]
    PROXY["proxy.ts<br/>선택: 비밀번호 잠금<br/>운영 모드 데이터 경로 차단"]
    STATIC["정적 파일 public/<br/>avatar.vrm · 사전 목록 · 시나리오<br/>수어온사전 동작 · 몸짓 동작<br/>MediaPipe 모델·wasm"]
    API["/api/analyze<br/>Gemini 호출(키는 서버에만)"]
    LIC["/licenses<br/>오픈소스 고지"]
  end

  GEM["Google Gemini API<br/>무료 등급"]

  UI --> STT
  UI --> PLAN
  PLAN -->|규칙으로 확실하지 않을 때| API
  API --> GEM
  PLAN --> PLAY
  UI --> CAM
  CAM -->|인식한 단어 순서| PLAN
  User -->|모든 요청| PROXY
  PROXY --> STATIC
  PROXY --> API
  PROXY --> LIC
```

| 상자 | 하는 일 |
|---|---|
| 브라우저 | 화면, 문장 분석 규칙, 아바타 재생, 카메라 인식을 모두 기기에서 한다 |
| proxy.ts | 모든 요청 앞에서 실행. 환경 변수로 비밀번호 잠금을 켤 수 있고, 운영 모드에서 검토 전 데이터 경로를 막는다 |
| 정적 파일 | 동작·시나리오·사전·모델 파일. 서버 계산 없이 그대로 내려준다 |
| /api/analyze | 규칙 분석으로 확실하지 않은 문장만 Gemini에 보낸다. 결과는 브라우저가 사전·동작 목록으로 다시 검증한다 |

## 3. 정방향: 글·음성 → 아바타 수어

```mermaid
flowchart LR
  A["글·음성"] --> B{"시나리오 줄?"}
  B -->|예| C["정해 둔 수어 순서"]
  B -->|아니요| D["규칙 분석"]
  D -->|애매함| E["Gemini 후보 검증"]
  D --> F["단어 → 동작 파일"]
  E --> F
  C --> G["이어 재생"]
  F --> G
  G --> H["아바타 + 질문 표정"]
```

| 그림의 상자 | 하는 일 |
|---|---|
| 시나리오 줄? | 띄어쓰기·문장부호를 무시하고 대사·변형 문장과 견준다. 안 맞으면 조사를 뗀 뒤 한 번 더 견준다 |
| 규칙 분석 | 군말 정리 → 조사·어미 떼기 → 오타 교정 → 부정 → 동의어 → 뜻 고르기 → 수어 어순 → 의문문 판단 |
| Gemini 후보 검증 | 규칙으로 확실하지 않은 문장만 Gemini에 보내고, 받은 후보를 사전·동작 목록으로 다시 검사한다 |
| 단어 → 동작 파일 | `gloss_index.json`(이름 → 파일), `senses.json`(같은 이름의 다른 뜻) |
| 이어 재생 | 여러 단어면 단어마다 핵심 구간(앞뒤 쉬는 자세를 뺀 구간)만 재생하고 0.25초로 잇는다. 뼈 회전은 쿼터니언 보간(slerp) |
| 아바타 + 질문 표정 | 질문이면 눈썹 올림·눈 크게, 예/아니요 질문은 턱 당김 |

| 요소 | 파일 | 설명 |
|---|---|---|
| 시나리오 맞춤 | `src/lib/scenarios.ts`, `public/scenarios/ksl/scenarios.json` | 정한 대사는 정해 둔 수어 순서로 바로 재생(LLM 호출 없음) |
| 규칙 분석 | `src/lib/ksl/planner.ts` | 국립국어원 한국수어사전 목록(`public/ksl/dictionary.json`)으로 뜻을 고르고 어순을 바꾼다 |
| LLM 보조 | `src/lib/ksl/llm.ts`, `llmProviders.ts`, `src/app/api/analyze/route.ts` | Gemini 무료 등급만. 키가 없으면 규칙만 쓴다 |
| 동작 목록 | `public/motions/sueon_dict/gloss_index.json`, `senses.json` | 단어 이름 → 동작 파일. 같은 이름의 다른 뜻(예: 눈 = 신체/날씨)은 사전 번호로 나눈다 |
| 몸짓 | `public/motions/gesture/` | 끄덕임(네), 고개 젓기(아니요), 숙임(정중함), 쉼(두 문장 사이). 근거는 국립국어원 「한국수어 문법」(2021) |
| 재생 | `src/lib/MotionPlayer.ts`, `src/components/AvatarStage.tsx` | 뼈 회전 키프레임을 보간해 VRM 아바타에 적용 |

## 4. 역방향: 카메라 → 글

```mermaid
flowchart LR
  A["카메라"] --> B["MediaPipe 좌표"]
  B --> C["숫자 44개"]
  C --> D["구간 자르기"]
  D --> E["단어 판정"]
  B --> F["고개·눈썹"]
  E --> G["문장 만들기"]
  F --> G
```

| 그림의 상자 | 하는 일 |
|---|---|
| 카메라 | 640×480, 초당 15프레임. 영상은 기기 밖으로 보내지 않는다 |
| MediaPipe 좌표 | 손 2개 · 몸 · 얼굴(눈썹) 관절 좌표 |
| 숫자 44개 | 프레임마다 손 하나에 22개(손목 위치, 손가락 굽힘, 손바닥 방향), 몸 기준으로 정규화 |
| 구간 자르기 | 손이 기준선 위로 올라가면 수어 시작, 내려오면 끝 |
| 단어 판정 | 견본 비교 또는 학습 모델 |
| 고개·눈썹 | 고개 끄덕임(네)·젓기(아니요), 눈썹 높이(질문) |
| 문장 만들기 | 단어 순서가 시나리오 줄과 같으면 그 줄의 문장, 아니면 단어를 잇고 질문이면 '?' |

| 요소 | 파일 | 설명 |
|---|---|---|
| 카메라·좌표 | `src/lib/signRecognition/camera.ts`, `src/components/CameraSign.tsx` | 브라우저 안에서만 처리 |
| 특징 | `features.ts` | 손목 위치, 손가락 굽힘, 손바닥 방향 |
| 구간 | `segmenter.ts` | 손을 올렸다 내리면 한 구간 |
| 판정 | `classifier.ts` | 지금은 견본 비교(DTW). 사용자 촬영으로 학습한 작은 모델로 바꿀 계획 |
| 질문 판단 | `face.ts` | 눈썹이 기준보다 올라가면 질문. 의문사(어디·어떻게 등)가 있으면 눈썹과 상관없이 '?' |
| 견본·모델 | `public/signs/ksl/` | 아직 없음(촬영 전) |

## 5. 모션 리타기팅 파이프라인(로컬, 배포 안 함)

사전 영상과 좌표는 저장소에 넣지 않는다. 결과인 키프레임 JSON만 저장소에 올린다.

| 단계 | 하는 일 | 코드 |
|---|---|---|
| 1. 좌표 추출 | 사전 영상에서 MediaPipe Holistic 관절 좌표(몸·손·얼굴) | 로컬 도구 |
| 2. 정리 | 떨림 줄이기, 짧은 누락 보간, 잘못 잡은 손 프레임 제외 | `scripts/nikl_to_lift.py` |
| 3. 2D → 3D | 뼈 길이(수어자 본인 팔 비율)로 깊이 계산: 깊이 = √(L² − l²) | `scripts/lift_2d.py`, `scripts/body_proportions.py` |
| 4. 리타기팅 | 뼈 방향 → 쿼터니언, 손목 목표에 맞춘 팔 역기구학(IK), 얼굴 접촉 기준점 | `scripts/retarget_vrm.py` |
| 5. 안전 | 관절 범위(ROM), 팔·몸통 관통 막기, 쉼 자세 섞기 | `scripts/arm_safety.py` |
| 6. 핵심 구간 | 사전 영상의 "쉬는 자세 → 수어 → 쉬는 자세"에서 손목이 처음·마지막 자세를 8cm 넘게 벗어난 구간 + 앞뒤 0.15초. 동작 파일 `retarget.gloss_segments`에 적어, 단어를 이어 재생할 때 그 구간만 쓴다(관절 값은 그대로) | `scripts/build_nikl_signs.py`, `retarget_vrm.active_range` |
| 7. 저장 | `sueon-keyframes/v1` JSON + 목록 세 개 | `scripts/build_nikl_signs.py` |

```powershell
python scripts/build_nikl_signs.py --landmarks <좌표 폴더>
```

| 단어별 설정 | 이유 |
|---|---|
| `WORD_FORWARD`, `NO_HEAD_SCALE`, `FACE_GAP`, `NO_FACE_CONTACT`, `BAD_HAND_FRAMES`, `SEG_OVERRIDE`(자동 핵심 구간이 틀린 단어의 시작·끝) | 정면 영상 하나로는 앞뒤 깊이와 얼굴 접촉을 확정할 수 없어, 사전 영상과 눈으로 견준 뒤 단어마다 보정한 값. 이유는 스크립트 주석에 적는다 |

## 6. 폴더 구조

| 경로 | 내용 |
|---|---|
| `src/app/` | 화면(`/`, `/dict`, `/licenses`, 개발용 `/lift-compare`)과 서버 경로(`/api/*`) |
| `src/components/` | 화면 부품: 번역 화면, 아바타 무대, 카메라 |
| `src/lib/ksl/` | 한국어 → 한국수어 규칙, LLM 연결 |
| `src/lib/signRecognition/` | 카메라 인식 |
| `src/lib/` | 동작 재생·검사, 시나리오, 수어 종류 목록 |
| `src/proxy.ts` | 접근 잠금·데이터 차단 |
| `public/models/` | 아바타(VRM), MediaPipe 모델 |
| `public/motions/sueon_dict/` | 수어온사전 단어 동작(사전 번호 이름) + 목록 |
| `public/motions/gesture/` | 몸짓 동작 |
| `public/scenarios/ksl/` | 시연 시나리오 |
| `public/ksl/dictionary.json` | 국립국어원 한국수어사전 낱말 목록(공공데이터, 형식만 바꿈) |
| `scripts/` | 동작 만들기(Python), 데이터 검사 |
| `tests/` | Node 테스트, Python 테스트 |
| `docs/` | 설치·작업 방식·출처 |

## 7. 데이터 형식

| 형식 | 파일 | 주요 칸 |
|---|---|---|
| `sueon-keyframes/v1` | 동작 하나 | `kind`, `duration`, `keyframes[{t, bones:{뼈 이름: 쿼터니언 [x,y,z,w]}}]`, 선택 `face`(고개·표정 트랙), `source`(출처) |
| `sueon-scenarios/v1` | 시나리오 | 줄마다 `speaker`, `korean`, `variants`, `glosses`, `question`(yesno/wh), `recognize`(역방향 다른 순서), `parts[{gloss, motion, dict, word}]`, `verification` |
| `sueon-gloss-index/v1` | 글 입력 목록 | `items{단어 이름: {id, path, duration}}` |
| 뜻 번호 | `senses.json` | `motions{id: {sense_id, verdict}}`, `variants`(같은 이름의 다른 뜻) |
| `sueon-dict-index/v1` | 대조 화면 목록 | `items{id: {label, inputs, nikl, duration, source, checks}}` |

## 8. 화면과 서버 경로

| 경로 | 공개 서버 | 설명 |
|---|---|---|
| `/` | 열림 | 번역 화면(글·음성 → 수어, 카메라로 답하기) |
| `/licenses` | 열림 | 오픈소스 고지 |
| `/dict` | 개발용 | 아바타 동작과 사전 영상을 나란히 보는 대조 화면 |
| `/lift-compare` | 닫힘 | 리타기팅 부품 시험(로컬 파일 필요) |
| `/api/analyze` | 설정에 따름 | Gemini 문장 분석 |
| `/api/nikl-video` | 개발용 | 대조 화면이 사전 영상을 사전 서버에서 바로 재생하도록 주소를 찾음(복사하지 않음) |

## 9. 공개·보안·비용 규칙

| 규칙 | 내용 |
|---|---|
| 비밀 | API 키는 배포 환경 변수·`.env.local`에만. 코드·문서에는 이름만 적는다(`GEMINI_API_KEY`, `SUEON_ACCESS_PASSWORD` 등) |
| 비용 | 유료 API를 쓰지 않는다. LLM은 Gemini 무료 등급뿐이다 |
| 데이터 차단 | 운영 모드에서 `/motions/sueon_dict/`, `/motions/gesture/`, `/signs/` 등은 `proxy.ts`가 막는다. 공개 범위는 배포 때 정한다 |
| 사전 영상 | 영상과 촬영자 얼굴은 저장소·배포에 넣지 않는다. 동작 파일에 출처(국립국어원 한국수어사전, 사전 번호)를 적는다 |
| 고지 | `/licenses`, `docs/CREDITS.md` |

## 10. 기술 스택

| 층 | 기술 | 라이선스 |
|---|---|---|
| 화면·서버 | Next.js 16, React 19, TypeScript | MIT, MIT, Apache-2.0 |
| 3D | three.js, @pixiv/three-vrm | MIT |
| 아바타 | VRM1_Constraint_Twist_Sample | VRM Public License 1.0 |
| 카메라 인식 | MediaPipe tasks-vision | Apache-2.0 |
| 동작 만들기 | Python, NumPy, MediaPipe Holistic | PSF, BSD-3, Apache-2.0 |
| 문장 분석 보조 | Google Gemini API 무료 등급 | Google 약관 |
| 음성 | Web Speech API | 브라우저 기능 |
| 글꼴 | Pretendard | SIL OFL 1.1 |
| 배포 | Vercel | Vercel 약관 |

## 11. 한계와 검증 상태

| 항목 | 상태 |
|---|---|
| 수어 정확성 | 사전 영상과 자체 대조만 했다. 농인 전문가 감수를 의뢰할 계획이다 |
| 깊이 | 정면 영상 하나라 앞뒤 깊이는 계산값이다. 손이 얼굴에 닿는지는 화면 겹침으로 추정한다 |
| 몸짓 각도 | 숙임·턱 당김·쉼 시간은 근사값이다 |
| 역방향 | 견본·모델 데이터가 아직 없어 인식하지 않는다 |
| 시험 | `npm test`, `npm run typecheck`, `npm run data:validate`, `npm run test:py`, `npm run build` |
