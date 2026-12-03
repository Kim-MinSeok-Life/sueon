"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AvatarStage, { type StageStatus } from "@/components/AvatarStage";
import type { MotionPlayer } from "@/lib/MotionPlayer";
import { validateClip } from "@/lib/motion";
import type { MotionClip } from "@/lib/types";

// 수어온사전 대조 화면(검수용): 단어마다 아바타 동작, 국립국어원 한국수어사전 영상, 외부 데이터 수어 영상을 나란히 본다.
// - 아바타 동작과 대조 결과: public/motions/sueon_dict/index.json
// - 국립국어원 한국수어사전 영상: 복사하지 않고 그 서버의 영상을 바로 재생한다(안 되면 사전 화면 링크)
// - 외부 데이터 수어 영상: 배포 권한이 없어 이 PC의 개발 서버에서만 보인다
// 본 결과(같음·다름·애매, 메모)는 이 브라우저에만 저장되므로 "결과 내려받기"로 파일을 남긴다.

interface Check { result: string; note?: string }
interface DictItem {
  file: string; path: string; label: string; inputs: string[]; nikl: number[]; duration: number;
  source: { dataset: string; take: string; gloss: string; segment_sec: [number, number] };
  checks: { date?: string; status?: string; extsrc?: Check; nikl?: Check };
  /** 이 단어를 어떤 뜻으로 쓰는지, 다른 후보를 쓰지 않은 이유 */
  usage?: string;
}
type Verdict = "same" | "different" | "unsure";
// take·seg: 판정할 때 본 동작(촬영 이름과 구간). 그 뒤 동작을 다른 촬영으로 다시 만들면 "다시 볼 것"으로 표시한다
interface Review { verdict?: Verdict; memo?: string; at?: string; take?: string; seg?: [number, number] }

const STORE = "sueon-dict-review-v1";
const VERDICT_TEXT: Record<Verdict, string> = { same: "같음", different: "다름", unsure: "애매" };
const STATUS_CLASS: Record<string, string> = { 통과: "same", 다름: "different", 보류: "unsure", "항목 없음": "unsure" };
const niklPage = (id: number) => `https://sldict.korean.go.kr/front/sign/signContentsView.do?origin_no=${id}&top_category=CTE`;

function loadReviews(): Record<string, Review> {
  try { return JSON.parse(localStorage.getItem(STORE) ?? "{}"); } catch { return {}; }
}

/** 판정한 뒤에 그 단어의 동작(촬영·구간)이 바뀌었는가. 촬영 이름을 적지 않던 예전 판정은 알 수 없으므로 그대로 둔다 */
function isStale(r: Review | undefined, it: DictItem) {
  if (!r?.take) return false;
  return r.take !== it.source.take || (!!r.seg && (r.seg[0] !== it.source.segment_sec[0] || r.seg[1] !== it.source.segment_sec[1]));
}

export default function DictPage() {
  const [items, setItems] = useState<[string, DictItem][] | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(0);
  const [filter, setFilter] = useState<"all" | "통과" | "보류" | "다름" | "항목 없음">("all");
  const [speed, setSpeed] = useState(1);
  const [reviews, setReviews] = useState<Record<string, Review>>({});
  const [stage, setStage] = useState<StageStatus>({ kind: "loading", progress: 0 });
  const [clip, setClip] = useState<MotionClip | null>(null);
  const [niklNo, setNiklNo] = useState<number | null>(null);
  const [nikl, setNikl] = useState<{ video: string | null; error?: string } | null>(null);
  const [hasSource, setHasSource] = useState<boolean | null>(null);
  const playerRef = useRef<MotionPlayer | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const niklRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    setReviews(loadReviews());
    fetch("/motions/sueon_dict/index.json").then(async (r) => {
      if (!r.ok) throw new Error(r.status === 403 ? "이 서버에서는 수어온사전 동작을 볼 수 없습니다."
        : r.status === 404 ? "수어온사전 동작은 외부 데이터 수어 영상으로 만들어 이용 조건에 따라 데이터 신청자의 PC에만 있습니다." : `HTTP ${r.status}`);
      setItems(Object.entries((await r.json()).items as Record<string, DictItem>));
    }).catch((e: Error) => setError(e.message));
  }, []);

  const shown = useMemo(() => (items ?? []).map((row, i) => ({ row, i })).filter(({ row }) => filter === "all" || row[1].checks.status === filter), [items, filter]);
  const current = items?.[selected] ?? null;
  const id = current?.[0] ?? "";
  const item = current?.[1] ?? null;
  const review = reviews[id] ?? {};
  const stale = !!item && isStale(reviews[id], item);
  // 이전·다음은 지금 거른 목록 안에서 움직인다
  const pos = shown.findIndex(({ i }) => i === selected);
  const prevTarget = pos >= 0 ? shown[pos - 1] : shown.filter(({ i }) => i < selected).at(-1);
  const nextTarget = pos >= 0 ? shown[pos + 1] : shown.find(({ i }) => i > selected);

  // 동작 불러오기
  useEffect(() => {
    if (!item) return;
    let alive = true;
    setClip(null);
    fetch(item.path).then((r) => r.json()).then((raw) => { if (alive) setClip(validateClip(raw)); })
      .catch((e: Error) => alive && setError(`동작 파일을 불러오지 못했습니다: ${e.message}`));
    return () => { alive = false; };
  }, [item]);

  // 국립국어원 한국수어사전 영상 주소
  useEffect(() => { setNiklNo(item?.nikl[0] ?? null); }, [item]);
  useEffect(() => {
    setNikl(null);
    if (niklNo == null) return;
    let alive = true;
    fetch(`/api/nikl-video?id=${niklNo}`).then(async (r) => (r.ok ? r.json() : { video: null, error: "이 서버에서는 영상을 바로 재생할 수 없습니다. 아래 링크로 열어 주세요." }))
      .then((b) => { if (alive) setNikl(b); })
      .catch(() => alive && setNikl({ video: null, error: "국립국어원 한국수어사전에 연결하지 못했습니다. 아래 링크로 열어 주세요." }));
    return () => { alive = false; };
  }, [niklNo]);

  // 외부 데이터 수어 영상이 이 서버에 있는가(개발 서버에서만 있음)
  const take = item?.source.take ?? "";
  useEffect(() => {
    setHasSource(null);
    if (!take) return;
    let alive = true;
    fetch(`/api/extsrc-video/${take}`, { headers: { Range: "bytes=0-1" } }).then((r) => { if (alive) setHasSource(r.ok); }).catch(() => alive && setHasSource(false));
    return () => { alive = false; };
  }, [take]);

  // 동작을 만든 구간(영상 시각). 동작 파일에 적힌 원본 프레임 번호로 정한다
  const fps = clip?.retarget?.fps ?? 30;
  const frames = clip?.retarget?.source_frames;
  const range = useMemo((): [number, number] => (frames ? [frames[0] / fps, frames[1] / fps] : [0, 0]), [frames, fps]);

  // restartNikl=false: 외부 데이터 수어 영상 구간이 끝나 되풀이할 때는 국립국어원 한국수어사전 영상을 건드리지 않는다
  // (그 영상은 스스로 되풀이하고, 사용자가 멈추거나 옮겨 둔 위치를 지킨다)
  const playAll = useCallback((restartNikl = true) => {
    const n = niklRef.current;
    if (n && restartNikl) { n.playbackRate = speed; n.currentTime = 0; void n.play().catch(() => {}); }
    const v = videoRef.current;
    if (hasSource && v) { v.playbackRate = speed; v.currentTime = range[0]; void v.play().catch(() => {}); }
    else playerRef.current?.replay();
  }, [speed, hasSource, range]);

  // 재생 속도는 고르는 즉시, 그리고 단어를 바꿔 새 영상이 뜰 때도 국립국어원 한국수어사전 영상에 적용한다
  const niklVideo = nikl?.video ?? null;
  useEffect(() => {
    const n = niklRef.current;
    if (n) { n.defaultPlaybackRate = speed; n.playbackRate = speed; }
  }, [speed, niklVideo]);

  // 영상이 있으면 영상 시각에 아바타를 맞추고, 없으면 아바타만 되풀이 재생한다
  useEffect(() => {
    const player = playerRef.current;
    if (!clip || !player || stage.kind !== "ready" || hasSource == null) return;
    player.load([clip]);
    if (!hasSource) {
      player.replay();
      const timer = window.setInterval(() => player.replay(), (clip.duration + 0.8) * 1000);
      return () => window.clearInterval(timer);
    }
    let raf = 0;
    let last = -1;
    const tick = () => {
      const v = videoRef.current;
      if (v) {
        const t = Math.max(0, Math.min(clip.duration, v.currentTime - range[0]));
        if (Math.abs(t - last) > 1e-4) { player.seek(t); last = t; }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    playAll();
    return () => cancelAnimationFrame(raf);
  }, [clip, stage.kind, hasSource, range, playAll]);

  const onTime = () => {
    const v = videoRef.current;
    if (v && v.currentTime >= range[1]) playAll(false);
  };

  const save = (patch: Partial<Review>) => {
    if (!id || !item) return;
    // 동작이 바뀐 뒤 다시 판정하면 예전 판정은 버리고 새로 적는다(메모는 남긴다)
    const base = stale ? { memo: review.memo } : review;
    const next = { ...reviews, [id]: { ...base, ...patch, at: new Date().toISOString(), take: item.source.take, seg: item.source.segment_sec } };
    setReviews(next);
    try { localStorage.setItem(STORE, JSON.stringify(next)); } catch { /* 저장할 수 없는 환경: 화면에서만 유지 */ }
  };

  const exportReviews = () => {
    const rows = (items ?? []).filter(([k]) => reviews[k]).map(([k, it]) => ({
      word: k, motion: it.path, take: it.source.take, nikl: it.nikl, verdict: reviews[k].verdict ?? null, memo: reviews[k].memo ?? "", reviewed_at: reviews[k].at,
      // 판정한 뒤 동작이 바뀐 단어: 그 판정은 지금 동작을 본 것이 아니다
      ...(isStale(reviews[k], it) ? { stale: true, reviewed_take: reviews[k].take } : {}),
    }));
    const blob = new Blob([JSON.stringify({ format: "sueon-dict-review/v1", exported_at: new Date().toISOString(), rows }, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `sueon_dict_review_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const handlePlayer = useCallback((p: MotionPlayer | null) => { playerRef.current = p; }, []);
  const handleStatus = useCallback((s: StageStatus) => setStage(s), []);
  const count = (s: string) => (items ?? []).filter(([, it]) => it.checks.status === s).length;
  const seen = (items ?? []).filter(([k, it]) => reviews[k]?.verdict && !isStale(reviews[k], it)).length;
  const changeFilter = (f: typeof filter) => {
    setFilter(f);
    // 고른 결과에 지금 단어가 없으면 그 목록의 첫 단어로 옮긴다
    const list = (items ?? []).map((row, i) => ({ row, i })).filter(({ row }) => f === "all" || row[1].checks.status === f);
    if (list.length && !list.some(({ i }) => i === selected)) setSelected(list[0].i);
  };

  return (
    <main className="app compare">
      <header className="compare-head">
        <h1>수어온사전 대조</h1>
        <p className="muted">
          {items ? <>단어 {items.length}개 · 통과 {count("통과")}개 · 보류 {count("보류")}개 · 다름 {count("다름")}개 · 국립국어원 한국수어사전에 항목 없음 {count("항목 없음")}개 (자체 대조, 농인 전문가 감수 전)</> : error || "수어온사전 불러오는 중…"}
        </p>
      </header>
      {error && items && <p className="errors">{error}</p>}

      <div className="compare-grid">
        <aside className="panel compare-list">
          <select value={filter} onChange={(e) => changeFilter(e.target.value as typeof filter)} aria-label="대조 결과로 거르기">
            <option value="all">전체</option><option value="통과">통과</option><option value="보류">보류</option><option value="다름">다름</option><option value="항목 없음">국립국어원 한국수어사전에 항목 없음</option>
          </select>
          <span className="muted">내가 본 것 {seen}개</span>
          <ul>{shown.map(({ row: [k, it], i }) => {
            const mine = reviews[k]?.verdict;
            const old = isStale(reviews[k], it);
            return (
              <li key={k}><button type="button" aria-current={i === selected} onClick={() => setSelected(i)}>
                <span>{k}</span>
                <span className={`mini mini-${old ? "unsure" : mine ?? STATUS_CLASS[it.checks.status ?? ""] ?? "none"}`}>{old ? "동작 바뀜 · 다시 볼 것" : mine ? `내 판정 ${VERDICT_TEXT[mine]}` : it.checks.status ?? ""}</span>
              </button></li>
            );
          })}</ul>
        </aside>

        {item && <section className="compare-main">
          <div className="compare-pair">
            <figure>
              <figcaption>외부 데이터 수어 영상 · {take.replace("NIA_SL_", "")} · &apos;{item.source.gloss}&apos; 구간</figcaption>
              {hasSource
                ? <video ref={videoRef} key={take} src={`/api/extsrc-video/${take}`} muted playsInline preload="auto" onTimeUpdate={onTime} />
                : <p className="muted">{hasSource == null ? "영상 확인 중…" : process.env.NODE_ENV === "production"
                  ? "외부 데이터 수어 영상은 배포 권한이 없어 이 서버에 올리지 않았습니다. 영상이 있는 PC의 개발 서버에서 이 화면을 열면 여기에 함께 재생됩니다."
                  : "이 촬영의 외부 데이터 수어 영상 파일이 이 PC에 없습니다(좌표만 있는 촬영). 아바타와 국립국어원 한국수어사전 영상만 비교할 수 있습니다."}</p>}
            </figure>
            <figure>
              <figcaption>아바타 · 수어온사전 {id}</figcaption>
              <AvatarStage onPlayer={handlePlayer} onStatus={handleStatus} viewMode="upper">
                {stage.kind === "loading" && <p className="stage-loading">아바타 불러오는 중 {Math.round(stage.progress * 100)}%</p>}
              </AvatarStage>
            </figure>
            <figure>
              <figcaption>국립국어원 한국수어사전{niklNo != null ? ` · #${niklNo}` : ""}</figcaption>
              {nikl?.video
                ? <video ref={niklRef} key={nikl.video} src={nikl.video} muted playsInline autoPlay loop controls preload="auto" />
                : <p className="muted">{niklNo == null ? "대조할 국립국어원 한국수어사전 번호가 없습니다." : nikl ? (nikl.error ?? "영상이 없습니다.") : "영상 찾는 중…"}</p>}
              {item.nikl.map((no) => <p key={no} className="muted">
                {item.nikl.length > 1 && <><button type="button" aria-pressed={niklNo === no} onClick={() => setNiklNo(no)}>#{no} 보기</button>{" "}</>}
                <a href={niklPage(no)} target="_blank" rel="noreferrer">국립국어원 한국수어사전 #{no} 열기 ↗</a>
              </p>)}
            </figure>
          </div>
          <div className="controls">
            <div className="buttons">
              <button type="button" className="primary" onClick={() => playAll()} disabled={!clip || stage.kind !== "ready"}>↺ 같이 재생</button>
              <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="영상 재생 속도">
                <option value={1}>1배</option><option value={0.5}>0.5배</option><option value={0.25}>0.25배</option>
              </select>
            </div>
            <div className="buttons">
              <button type="button" disabled={!prevTarget} onClick={() => prevTarget && setSelected(prevTarget.i)}>← 이전</button>
              <button type="button" disabled={!nextTarget} onClick={() => nextTarget && setSelected(nextTarget.i)}>다음 →</button>
            </div>
          </div>

          <div className="panel compare-info">
            <h2>{id} <span className="muted">({item.label} · 받아들이는 말: {item.inputs.join(", ") || "없음"})</span></h2>
            <ul className="plan-notes">
              <li>자체 대조 결과: <b>{item.checks.status ?? "대조 전"}</b>{item.checks.date ? ` (${item.checks.date})` : ""}</li>
              <li>아바타 ↔ 외부 데이터 수어 영상: {item.checks.extsrc?.result ?? "대조 전"}{item.checks.extsrc?.note ? ` · ${item.checks.extsrc.note}` : ""}</li>
              <li>아바타 ↔ 국립국어원 한국수어사전: {item.checks.nikl?.result ?? "대조 전"}{item.checks.nikl?.note ? ` · ${item.checks.nikl.note}` : ""}</li>
              {item.usage && <li>쓰임: {item.usage}</li>}
              <li>동작 구간: {item.source.segment_sec[0].toFixed(2)}~{item.source.segment_sec[1].toFixed(2)}초 · 길이 {item.duration}초</li>
            </ul>
            <div className="verdicts">
              <span>내가 보기에 아바타와 영상이</span>
              {(["same", "different", "unsure"] as Verdict[]).map((v) => <button type="button" key={v} aria-pressed={!stale && review.verdict === v} onClick={() => save({ verdict: v })}>{VERDICT_TEXT[v]}</button>)}
            </div>
            {stale && <p className="muted">전에 판정한 뒤 이 단어의 동작이 다른 촬영으로 바뀌었습니다(전에 본 촬영: {review.take?.replace("NIA_SL_", "")}, 그때 판정: {review.verdict ? VERDICT_TEXT[review.verdict] : "없음"}). 다시 보고 판정해 주세요.</p>}
            <textarea placeholder="메모 (예: 오른손이 더 위에 있어야 함, 끝부분이 잘림)" value={review.memo ?? ""} onChange={(e) => save({ memo: e.target.value })} rows={2} />
            <div className="buttons"><button type="button" onClick={exportReviews} disabled={!Object.keys(reviews).length}>결과 내려받기 (JSON)</button></div>
          </div>
        </section>}
      </div>
    </main>
  );
}
