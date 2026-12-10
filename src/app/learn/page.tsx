"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AvatarStage, { type StageStatus } from "@/components/AvatarStage";
import type { MotionPlayer } from "@/lib/MotionPlayer";
import { validateClip } from "@/lib/motion";
import type { MotionClip } from "@/lib/types";

// 단어 공부하기: 수어온사전의 단어를 하나씩 골라 아바타 동작으로 되풀이해 본다.
// - 동작 목록: public/motions/sueon_dict/index.json (통역 화면이 쓰는 것과 같은 단어 동작)
// - 사전 영상은 이 화면에 싣지 않는다. 단어마다 국립국어원 한국수어사전의 해당 항목으로 가는 링크만 둔다
// - 동작 경로가 막힌 서버(운영 모드)에서는 안내 문구만 보인다

interface WordItem { path: string; inputs: string[]; nikl: number[]; duration: number }
const SPEEDS = [1, 0.5, 0.25];
const niklPage = (id: number) => `https://sldict.korean.go.kr/front/sign/signContentsView.do?origin_no=${id}&top_category=CTE`;
const squash = (s: string) => s.replace(/\s+/g, "").toLowerCase();

export default function LearnPage() {
  const [items, setItems] = useState<[string, WordItem][] | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(0);
  const [query, setQuery] = useState("");
  const [speed, setSpeed] = useState(1);
  const [viewMode, setViewMode] = useState<"upper" | "hands">("upper");
  const [stage, setStage] = useState<StageStatus>({ kind: "loading", progress: 0 });
  const [clip, setClip] = useState<MotionClip | null>(null);
  const playerRef = useRef<MotionPlayer | null>(null);

  useEffect(() => {
    fetch("/motions/sueon_dict/index.json").then(async (r) => {
      if (!r.ok) throw new Error(r.status === 403 ? "이 서버에서는 단어 동작을 볼 수 없습니다." : r.status === 404 ? "단어 동작 데이터 없음" : `HTTP ${r.status}`);
      setItems(Object.entries((await r.json()).items as Record<string, WordItem>));
    }).catch((e: Error) => setError(e.message));
  }, []);

  // 단어 찾기: 단어 이름과 같은 뜻으로 받아들이는 말에서 찾는다(띄어쓰기·대소문자 무시)
  const shown = useMemo(() => (items ?? []).map((row, i) => ({ row, i }))
    .filter(({ row: [k, it] }) => !squash(query) || [k, ...it.inputs].some((s) => squash(s).includes(squash(query)))), [items, query]);
  const current = items?.[selected] ?? null;
  const word = current?.[0] ?? "";
  const item = current?.[1] ?? null;
  const pos = shown.findIndex(({ i }) => i === selected);
  const prevTarget = pos >= 0 ? shown[pos - 1] : undefined;
  const nextTarget = pos >= 0 ? shown[pos + 1] : shown[0];
  // 단어 이름과 다른, 같은 뜻으로 받아들이는 말(예: 돕다 → 도와주다)
  const others = (item?.inputs ?? []).filter((s) => s !== word);

  useEffect(() => {
    if (!item) return;
    let alive = true;
    setClip(null);
    fetch(item.path).then((r) => r.json()).then((raw) => { if (alive) setClip(validateClip(raw)); })
      .catch(() => alive && setError("동작 파일을 불러오지 못했습니다. 다시 시도해 주세요."));
    return () => { alive = false; };
  }, [item]);

  // 고른 단어를 되풀이 재생한다(느리게 볼 때는 그만큼 길게 기다린다)
  useEffect(() => {
    const player = playerRef.current;
    if (!clip || !player || stage.kind !== "ready") return;
    player.setSpeed(speed);
    player.load([clip]);
    player.replay();
    const timer = window.setInterval(() => player.replay(), (clip.duration / speed + 1) * 1000);
    return () => window.clearInterval(timer);
  }, [clip, stage.kind, speed]);

  const handlePlayer = useCallback((p: MotionPlayer | null) => { playerRef.current = p; }, []);
  const handleStatus = useCallback((s: StageStatus) => setStage(s), []);

  return (
    <main className="app compare learn">
      <header className="compare-head">
        <a className="learn-back" href="/">← 통역 화면으로</a>
        <h1>단어 공부하기</h1>
        <p className="muted">{items ? `단어 ${items.length}개 · 단어를 고르면 아바타가 그 수어를 되풀이해 보여 드려요.` : error || "단어 목록 불러오는 중…"}</p>
      </header>
      {error && items && <p className="errors">{error}</p>}

      {items && <div className="compare-grid">
        <aside className="panel compare-list learn-list">
          <input type="search" value={query} placeholder="단어 찾기 (예: 서울)" aria-label="단어 찾기"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && shown.length) setSelected(shown[0].i); }} />
          <span className="muted">{query.trim() ? `찾은 단어 ${shown.length}개` : "단어를 눌러 보세요"}</span>
          <ul>{shown.map(({ row: [k], i }) => (
            <li key={k}><button type="button" aria-current={i === selected} onClick={() => setSelected(i)}><span>{k}</span></button></li>
          ))}</ul>
        </aside>

        {item && <section className="compare-main">
          <div className="stage-heading">
            <h2 className="learn-word">{word}</h2>
            <button type="button" className="zoom-button" aria-pressed={viewMode === "hands"} onClick={() => setViewMode(viewMode === "hands" ? "upper" : "hands")}>
              {viewMode === "hands" ? "전체 보기" : "손동작 확대"}
            </button>
          </div>
          <AvatarStage onPlayer={handlePlayer} onStatus={handleStatus} viewMode={viewMode}>
            {stage.kind === "loading" && <p className="stage-loading">아바타 불러오는 중 {Math.round(stage.progress * 100)}%</p>}
          </AvatarStage>
          <div className="controls">
            <div className="buttons">
              <button type="button" className="primary" onClick={() => playerRef.current?.replay()} disabled={!clip || stage.kind !== "ready"}>↺ 다시 보기</button>
              <button type="button" disabled={!prevTarget} onClick={() => prevTarget && setSelected(prevTarget.i)}>← 이전 단어</button>
              <button type="button" disabled={!nextTarget} onClick={() => nextTarget && setSelected(nextTarget.i)}>다음 단어 →</button>
            </div>
            <div className="buttons learn-speed" role="group" aria-label="재생 속도">
              {SPEEDS.map((s) => <button type="button" key={s} aria-pressed={speed === s} onClick={() => setSpeed(s)}>{s}배</button>)}
            </div>
          </div>
          <div className="panel compare-info">
            <ul className="plan-notes">
              <li>한국어 뜻: <b>{word}</b>{others.length ? ` (같은 수어로 나타내는 말: ${others.join(", ")})` : ""}</li>
              {item.nikl.map((no) => <li key={no}><a href={niklPage(no)} target="_blank" rel="noreferrer">국립국어원 한국수어사전에서 이 단어 보기 (#{no}) ↗</a></li>)}
              <li className="muted">동작은 국립국어원 한국수어사전 영상의 손·몸 좌표를 아바타에 수학적으로 옮긴 것이며, 전문기관 감수 전입니다.</li>
            </ul>
          </div>
        </section>}
      </div>}
    </main>
  );
}
