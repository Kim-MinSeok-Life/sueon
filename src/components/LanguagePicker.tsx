"use client";

import { SIGN_LANGUAGES, type SignLanguageCode } from "@/lib/signLanguages";

/**
 * 나라·수어 선택 화면. 처음 방문할 때 한 번 뜨고, 머리글의 나라 버튼으로 다시 열 수 있다.
 * 데이터와 검증이 준비되지 않은 수어는 '준비 중'으로 보이며 고를 수 없다.
 */
export default function LanguagePicker({ current, onPick, onClose }: {
  current: SignLanguageCode | null;
  onPick: (code: SignLanguageCode) => void;
  onClose?: () => void;
}) {
  return (
    <div className="lang-backdrop" role="dialog" aria-modal="true" aria-labelledby="lang-title">
      <div className="lang-sheet">
        <h2 id="lang-title">어느 나라 수어로 볼까요?</h2>
        <p className="lang-hint">나라마다 수어가 다릅니다. 고른 수어의 사전과 동작으로 바꿔 보여 드려요.</p>
        <ul className="lang-list">
          {SIGN_LANGUAGES.map((l) => (
            <li key={l.code}>
              <button
                type="button"
                className={`lang-option${current === l.code ? " is-current" : ""}`}
                disabled={!l.available}
                aria-pressed={current === l.code}
                onClick={() => onPick(l.code)}
              >
                <span className="lang-country">{l.country}</span>
                <span className="lang-name">{l.nameKo}{l.name !== l.nameKo ? ` · ${l.name}` : ""}</span>
                <span className="lang-state">{l.available ? (current === l.code ? "사용 중" : "선택") : "준비 중"}</span>
              </button>
            </li>
          ))}
        </ul>
        {onClose && current && <button type="button" className="lang-close" onClick={onClose}>닫기</button>}
      </div>
    </div>
  );
}
