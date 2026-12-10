"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import AvatarStage, { type StageStatus } from "@/components/AvatarStage";
import type { MotionPlayer } from "@/lib/MotionPlayer";
import { validateClip } from "@/lib/motion";
import type { MotionClip } from "@/lib/types";

// 2D→3D 복원 방식 비교(개발 전용, 이 PC에서만).
// 국립국어원 사전 영상 1개와 같은 영상에서 만든 아바타 동작(A·B·C 보정 후 + 고른 방식의 보정 전)을 영상 재생 시각에 맞춰 나란히 보여 준다.
// 보정 = 관절 범위 제한·팔꿈치 돌림각·몸통/두 팔 관통 해소·손 내린 구간 기본 자세(scripts/arm_safety.py, retarget_vrm.py).
// 동작은 부품 시험 결과이며 수어 정확성은 검증하지 않았다. 판단은 눈으로 한다.

type Method = "A" | "B" | "C";
type Column = Method | "old";
const METHODS: Method[] = ["A", "B", "C"];
const COLUMNS: Column[] = ["A", "B", "C", "old"];
const METHOD_TEXT: Record<Method, string> = {
  A: "A · 2D + 아바타 팔 비율",
  B: "B · MediaPipe 자체 깊이",
  C: "C · 2D + 수어자 본인 팔 비율",
};

interface Prop { upper: number; fore: number; borrowed: string[]; cand: Record<string, number> }
type Sides = Record<"left" | "right", number>;
interface Safety {
  frames: number;
  arm_arm_frames: number;
  arm_arm_max_cm: number;
  torso_frames: Sides;
  torso_max_cm: Sides;
  joint_violation_frames: Record<"left" | "right", Record<string, number>>;
  world_ang_vel: Record<string, { vel_mean: number; acc_mean: number; acc_p95: number }>;
}
interface MethodSummary {
  frames: number;
  fps: number;
  bone_cv: Record<string, number>;
  ang_vel_deg_s_and_acc: Record<string, [number, number]>;
  source_wrist_forward_cm_and_pct: Record<"right" | "left", [number, number]>;
  hand_front_after_retarget: Record<"right" | "left", { "front%": number; "beside%": number; "behind%": number }>;
  penetration_before_cm: Record<string, number> | null;
  penetration_after_cm: Record<string, number> | null;
  proportions: { shoulder_px: number; rotated_frames_pct: number; right: Prop; left: Prop } | null;
  split: Record<string, number> | null;
  safety_after: Safety | null;
  safety_before: Safety | null;
  rest_frames: Sides | null;
}
interface WordSummary { id: string; word: string; methods: Partial<Record<Method, MethodSummary>> }

const f = (v: number | null | undefined, d = 2) => (v == null || Number.isNaN(v) ? "-" : v.toFixed(d));
const viol = (s: Safety | null) => {
  if (!s) return "-";
  const sum = (k: string) => s.joint_violation_frames.left[k] + s.joint_violation_frames.right[k];
  return `${sum("elbow")}/${sum("forearm_twist")}/${sum("wrist")}/${sum("shoulder")}`;
};
const torso = (s: Safety | null) => (s ? `${s.torso_frames.left + s.torso_frames.right} (${Math.max(s.torso_max_cm.left, s.torso_max_cm.right)})` : "-");
const accR = (s: Safety | null) => (s ? f(s.world_ang_vel.right_fore?.acc_mean, 0) : "-");

function MethodStage({ column, onPlayer }: { column: Column; onPlayer: (c: Column, p: MotionPlayer | null) => void }) {
  const [stage, setStage] = useState<StageStatus>({ kind: "loading", progress: 0 });
  const handlePlayer = useCallback((p: MotionPlayer | null) => onPlayer(column, p), [column, onPlayer]);
  const handleStatus = useCallback((s: StageStatus) => setStage(s), []);
  return (
    <AvatarStage onPlayer={handlePlayer} onStatus={handleStatus} viewMode="upper">
      {stage.kind === "loading" && <p className="stage-loading">아바타 불러오는 중 {Math.round(stage.progress * 100)}%</p>}
      {stage.kind === "error" && <p className="errors">{stage.message}</p>}
    </AvatarStage>
  );
}

export default function LiftComparePage() {
  const [words, setWords] = useState<WordSummary[]>([]);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [oldMethod, setOldMethod] = useState<Method>("C");
  const [clips, setClips] = useState<Partial<Record<Column, MotionClip>>>({});
  const players = useRef<Partial<Record<Column, MotionPlayer | null>>>({});
  const [readyCount, setReadyCount] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    fetch("/api/lift-compare").then(async (r) => {
      const body = await r.json();
      if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
      setWords(body.words as WordSummary[]);
    }).catch((e: Error) => setError(e.message));
  }, []);

  const word = words[selected] ?? null;

  useEffect(() => {
    if (!word) return;
    let alive = true;
    setClips({});
    for (const c of COLUMNS) {
      const m = c === "old" ? oldMethod : c;
      if (!word.methods[m]) continue;
      fetch(`/api/lift-compare?id=${word.id}&m=${m}${c === "old" ? "&old=1" : ""}`)
        // 수정 전 결과가 없는 단어(나중에 더한 단어)는 그 칸만 비워 둔다
        .then((r) => (r.ok ? r.json() : null))
        .then((raw) => { if (alive && raw) setClips((cl) => ({ ...cl, [c]: validateClip(raw) })); })
        .catch((e: Error) => alive && setError(`${c === "old" ? `${m} 보정 전` : m} 동작을 불러오지 못했습니다: ${e.message}`));
    }
    return () => { alive = false; };
  }, [word, oldMethod]);

  const onPlayer = useCallback((c: Column, p: MotionPlayer | null) => {
    players.current[c] = p;
    setReadyCount(Object.values(players.current).filter(Boolean).length);
  }, []);

  // 동작을 올려 두고, 영상 재생 시각에 맞춰 아바타 자세를 매 화면 맞춘다(부품 시험은 영상 첫 프레임부터 자르지 않음)
  useEffect(() => {
    const loaded: [MotionPlayer, MotionClip][] = [];
    for (const c of COLUMNS) {
      const p = players.current[c];
      const clip = clips[c];
      if (p && clip) { p.load([clip]); p.seek(0); loaded.push([p, clip]); }
    }
    if (!loaded.length) return;
    let raf = 0;
    let last = -1;
    const tick = () => {
      const v = videoRef.current;
      if (v && Math.abs(v.currentTime - last) > 1e-4) {
        last = v.currentTime;
        for (const [p, c] of loaded) {
          const start = (c.retarget?.source_frames?.[0] ?? 0) / (c.retarget?.fps ?? 30);
          p.seek(Math.max(0, Math.min(c.duration, v.currentTime - start)));
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clips, readyCount]);

  useEffect(() => { if (videoRef.current) videoRef.current.playbackRate = speed; }, [speed, word]);

  const replay = () => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = speed;
    v.currentTime = 0;
    void v.play().catch(() => {});
  };

  if (process.env.NODE_ENV === "production") return <main className="app"><p>개발 모드 전용 화면입니다.</p></main>;

  const caption = (c: Column) => (c === "old" ? `이번 수정 전 · ${METHOD_TEXT[oldMethod]}` : `수정 후 · ${METHOD_TEXT[c]}`);

  return (
    <main className="app compare">
      <header className="compare-head">
        <h1>2D→3D 복원 방식 비교 (국립국어원 사전 영상 ↔ 아바타 A·B·C, 보정 전후)</h1>
        <p className="muted">{error || (words.length ? `부품 시험 단어 ${words.length}개 · 개발 서버에서만 열림` : "불러오는 중…")}</p>
      </header>
      <p className="compare-warn">
        정확도 미검증 부품 시험입니다. 보정 = 관절 범위 제한(팔꿈치·아래팔 비틀림·손목·손가락), 팔꿈치 위치 조정, 몸통·두 팔 관통 해소,
        손을 내린 구간은 기본 자세. 눈으로 볼 것: 팔이 몸·다른 팔을 뚫는지, 관절이 꺾이거나 꼬이는지, 소매 밖으로 팔이 나오는지.
        수어자 얼굴 점(턱·입·코)은 손이 얼굴 어디에 닿는지 정하는 데만 쓰고 저장하지 않습니다. 표정이 뜻의 일부인 감정 단어(아프다·기다리다·화나다·피곤·좋다·놀라다)만 얼굴 좌표에서 뽑은 표정 숫자(0~1)를 아바타 표정에 쓰고, 얼굴 점·영상은 저장하지 않습니다.
      </p>

      <div className="compare-grid">
        <aside className="panel compare-list">
          <ul>{words.map((w, i) => (
            <li key={w.id}><button type="button" aria-current={i === selected} onClick={() => setSelected(i)}>
              <span>{w.word}</span><span className="mini mini-none">{w.id}</span>
            </button></li>
          ))}</ul>
        </aside>

        {word && <section className="compare-main">
          <div className="compare-pair" style={{ gridTemplateColumns: "repeat(5, minmax(0, 1fr))" }}>
            <figure>
              <figcaption>국립국어원 한국수어사전 영상 · {word.id} (로컬 파일)</figcaption>
              <video ref={videoRef} key={word.id} src={`/api/lift-compare?video=${word.id}`} muted playsInline autoPlay loop controls preload="auto" />
            </figure>
            {COLUMNS.map((c) => (
              <figure key={c}>
                {/* 이 단어에 그 방식 결과가 없으면(나중에 더한 단어 등) 불러오는 중이 아니라 결과 없음으로 적는다 */}
                <figcaption>{caption(c)}{clips[c] ? "" : word.methods[c === "old" ? oldMethod : c] ? " (불러오는 중)" : " (이 단어는 결과 없음)"}</figcaption>
                <MethodStage column={c} onPlayer={onPlayer} />
              </figure>
            ))}
          </div>
          <div className="controls">
            <div className="buttons">
              <button type="button" className="primary" onClick={replay}>↺ 처음부터</button>
              <button type="button" onClick={() => { const v = videoRef.current; if (v) { if (v.paused) void v.play().catch(() => {}); else v.pause(); } }}>Ⅱ / ▶</button>
              <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="재생 속도">
                <option value={1}>1배</option><option value={0.5}>0.5배</option><option value={0.25}>0.25배</option>
              </select>
              <select value={oldMethod} onChange={(e) => setOldMethod(e.target.value as Method)} aria-label="보정 전 비교 방식">
                {METHODS.map((m) => <option key={m} value={m}>보정 전: {m}</option>)}
              </select>
              <button type="button" disabled={selected <= 0} onClick={() => setSelected(selected - 1)}>← 이전</button>
              <button type="button" disabled={selected >= words.length - 1} onClick={() => setSelected(selected + 1)}>다음 →</button>
            </div>
          </div>

          <div className="panel compare-info">
            <h2>{word.word} <span className="muted">(수치 진단 · 정확성 판정 아님)</span></h2>
            <table className="lift-table" style={{ width: "100%", fontSize: ".82rem", borderCollapse: "collapse" }}>
              <thead><tr>
                <th align="left">방식</th>
                <th>두 팔 겹침 프레임 수정 전→후</th>
                <th>몸통 관통 프레임(최대 cm) 전→후</th>
                <th>관절 범위 위반 프레임 전→후<br />팔꿈치/아래팔 비틀림/손목/어깨</th>
                <th>R 아래팔 각가속도 °/s² 전→후</th>
                <th>쉼 자세 프레임 L/R</th>
              </tr></thead>
              <tbody>{METHODS.map((m) => {
                const s = word.methods[m];
                if (!s) return <tr key={m}><td>{m}</td><td colSpan={5}>결과 없음</td></tr>;
                const b = s.safety_before;
                const a = s.safety_after;
                return <tr key={m}>
                  <td>{METHOD_TEXT[m]}</td>
                  <td align="center">{b?.arm_arm_frames ?? "-"} → {a?.arm_arm_frames ?? "-"} / {s.frames}</td>
                  <td align="center">{torso(b)} → {torso(a)}</td>
                  <td align="center">{viol(b)} → {viol(a)}</td>
                  <td align="center">{accR(b)} → {accR(a)}</td>
                  <td align="center">{s.rest_frames ? `${s.rest_frames.left}/${s.rest_frames.right}` : "-"}</td>
                </tr>;
              })}</tbody>
            </table>
            <p className="muted">
              겹침·관통은 1cm 넘는 것만 셉니다(팔은 캡슐, 몸통은 아바타 메시 단면으로 근사). 관절 범위: 팔꿈치 굽힘 0~145°, 아래팔 엎침 80°·뒤침 85°,
              손목 굽힘 80°/폄 70°/노쪽 20°/자쪽 45°(엎침·뒤침한 아래팔 끝 기준), 위팔 돌림 ±90°, 어깨 폄 40°, 어깨 가로 모음 30°,
              손가락 MCP 0~90°·PIP 100°·DIP 80°(출처: 미국 보훈부 38 CFR §4.71·§4.71a, 국민연금공단 장애심사규정 별지 제5호서식
              소견서 운동범위 표 — 값·차이는 scripts/arm_safety.py 설명. 손가락 벌림 ±25°는 출처 없음).
              이 표의 숫자는 손목 자쪽 범위를 30°에서 45°로 바꾸기 전에 잰 값입니다. 위 아바타 화면의 &quot;수정 후 C&quot;는 앱이 쓰는 지금 동작,
              &quot;이번 수정 전&quot;은 자쪽 30° 때 동작입니다.
            </p>
            {word.methods.C?.proportions && (() => {
              const p = word.methods.C!.proportions!;
              const sp = word.methods.C!.split ?? {};
              return <p className="muted">
                C에서 쓴 수어자 팔 비율(어깨폭 = 1): 위팔 {f(p.right.upper, 3)}, 아래팔 {f(p.right.fore, 3)}
                {" "}(오른팔 화면 길이 95% 분위수 {f(p.right.cand.a_upper, 3)} / {f(p.right.cand.a_fore, 3)}, 왼팔 {f(p.left.cand.a_upper, 3)} / {f(p.left.cand.a_fore, 3)};
                {" "}참고 MediaPipe 3D 중앙값 오른팔 {f(p.right.cand.b_upper, 3)} / {f(p.right.cand.b_fore, 3)}, 왼팔 {f(p.left.cand.b_upper, 3)} / {f(p.left.cand.b_fore, 3)}).
                {" "}앞·뒤 절반 차이(오른팔) 위팔 {f(sp.right_upper, 3)}, 아래팔 {f(sp.right_fore, 3)}.
                {p.left.borrowed.length > 0 && <> 왼팔 {p.left.borrowed.join("·")}은 거의 안 보여 오른팔 값을 씀.</>}
                {" "}아바타 비율은 위팔 약 1.01, 아래팔 약 0.99.
              </p>;
            })()}
          </div>
        </section>}
      </div>
    </main>
  );
}
