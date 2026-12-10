/**
 * 수어 종류(국가 키) 목록. 입력 언어 → 수어 종류 → 단어 → 동작의 모든 연결에 이 키가 붙는다.
 *
 * - 나라마다 수어가 다르다(한국수어 KSL, 미국수어 ASL, 일본수어 JSL …). 같은 한국어라도 수어 종류가 바뀌면
 *   사전·동작·인식 견본이 통째로 바뀌어야 하므로, 데이터 경로를 수어 종류별로 묶어 둔다.
 * - 지금 데이터와 검증이 있는 것은 한국수어뿐이다. 나머지는 화면에서 '미지원'으로만 보인다.
 */
export type SignLanguageCode = "ksl" | "asl" | "jsl";

export interface SignLanguage {
  code: SignLanguageCode;
  country: string;        // 화면 표시용 나라 이름
  countryCode: string;    // ISO 3166-1
  name: string;           // 수어 이름(그 나라 말)
  nameKo: string;         // 수어 이름(한국어)
  speechLang: string;     // 음성 인식·읽어주기 언어 (BCP 47)
  available: boolean;     // 데이터·검증이 준비됐는지
  data?: {
    glossIndex?: string;   // 수어 단어 → 동작 목록
    motionSenses?: string; // 동작별 표준 사전 뜻 번호·대조 판정, 같은 단어의 다른 뜻 동작
    dictionary: string;   // 표준 사전(뜻 구분용)
    signs: string;        // 카메라 인식 견본·인식 단어 목록 폴더
    scenarios: string;    // 시연 시나리오 문장표
  };
  standard?: string;      // 표준으로 삼는 자료 (검증 기준)
}

export const SIGN_LANGUAGES: SignLanguage[] = [
  {
    code: "ksl", country: "대한민국", countryCode: "KR", name: "한국수어", nameKo: "한국수어", speechLang: "ko-KR", available: true,
    data: {
      // 수어온사전: 국립국어원 한국수어사전 영상 좌표를 옮긴 단어 동작(scripts/build_nikl_signs.py)
      glossIndex: "/motions/sueon_dict/gloss_index.json", motionSenses: "/motions/sueon_dict/senses.json",
      dictionary: "/ksl/dictionary.json", signs: "/signs/ksl", scenarios: "/scenarios/ksl/scenarios.json",
    },
    standard: "국립국어원 한국수어사전 · 「한국수어 문법」(2021)",
  },
  { code: "asl", country: "미국", countryCode: "US", name: "American Sign Language", nameKo: "미국수어", speechLang: "en-US", available: false },
  { code: "jsl", country: "일본", countryCode: "JP", name: "日本手話", nameKo: "일본수어", speechLang: "ja-JP", available: false },
];

export const DEFAULT_SIGN_LANGUAGE: SignLanguageCode = "ksl";
const STORAGE_KEY = "sueon.signLanguage";

export function getSignLanguage(code: string | null | undefined): SignLanguage {
  return SIGN_LANGUAGES.find((l) => l.code === code && l.available) ?? SIGN_LANGUAGES.find((l) => l.code === DEFAULT_SIGN_LANGUAGE)!;
}

/** 저장된 선택(없으면 null = 처음 방문). 사생활 보호 모드 등 저장소가 막혀도 기본값으로 동작한다 */
export function loadSignLanguageChoice(): SignLanguageCode | null {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    return SIGN_LANGUAGES.some((l) => l.code === v && l.available) ? (v as SignLanguageCode) : null;
  } catch {
    return null;
  }
}

export function saveSignLanguageChoice(code: SignLanguageCode) {
  try { window.localStorage.setItem(STORAGE_KEY, code); } catch { /* 저장 실패해도 이번 화면에서는 선택이 유지된다 */ }
}
