import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { NextRequest } from "next/server";

export const runtime = "nodejs";

// 개발 전용: 2D→3D 복원 방식(A·B·C) 부품 시험 결과와 국립국어원 사전 영상을 이 PC에서만 보여 준다.
// 파일은 저장소 밖 로컬 작업 폴더(기본: 저장소 옆 nikl_data)에서 읽기만 하고 복사하지 않는다.
// 운영 모드(배포)에서는 항상 닫는다. 시험 서버(미리보기 배포)에도 이 파일들은 없으므로 열지 않는다.
const NIKL_DIR = process.env.SUEON_NIKL_DIR ?? path.join(process.cwd(), "..", "nikl_data");
const TEST_DIR = path.join(NIKL_DIR, "component_test");
const VIDEO_DIR = path.join(NIKL_DIR, "videos");
// '수정 후 C'는 앱이 쓰는 동작(public/motions/sueon_dict, scripts/build_nikl_signs.py로 만든 것)과 같은 파일이다.
// 가장 최근 수정(손목 자쪽 범위 30° → 45°) 전 결과(비교용, 읽기만 함). 그 앞 수정 전은 backup_before_fix7
const BACKUP_DIR = path.join(TEST_DIR, "backup_before_ulnar45");
const ID_RE = /^\d{1,6}$/;
const METHOD_RE = /^[ABC]$/;

type Diag = Record<string, Record<string, unknown>>;

async function summary() {
  // Python json.dumps는 값이 없을 때 NaN을 그대로 쓴다(JSON 표준 아님) → null로 바꿔 읽는다
  const text = (await readFile(path.join(TEST_DIR, "diagnostics.json"), "utf8")).replace(/\b(-?Infinity|NaN)\b/g, "null");
  const diag = JSON.parse(text) as Diag;
  // 단어 이름: 진단 파일에 이름이 없는 단어가 있어 수어온사전 목록(사전 번호 → 단어 이름)에서 먼저 찾는다
  const names = new Map<string, string>();
  try {
    const index = JSON.parse(await readFile(path.join(process.cwd(), "public", "motions", "sueon_dict", "index.json"), "utf8")) as { items: Record<string, { nikl: number[] }> };
    for (const [name, it] of Object.entries(index.items)) names.set(String(it.nikl?.[0]), name);
  } catch { /* 목록이 없으면 진단 파일의 이름이나 번호를 쓴다 */ }
  const words = new Map<string, { id: string; word: string; methods: Record<string, unknown> }>();
  for (const [key, rep] of Object.entries(diag)) {
    const [id, method] = key.split("_");
    if (!ID_RE.test(id) || !METHOD_RE.test(method)) continue;
    const w = words.get(id) ?? { id, word: names.get(id) ?? String(rep.word ?? id), methods: {} };
    const info = (rep.info ?? {}) as Record<string, unknown>;
    w.methods[method] = {
      frames: rep.frames,
      fps: rep.fps,
      bone_cv: rep.bone_cv,
      ang_vel_deg_s_and_acc: rep.ang_vel_deg_s_and_acc,
      source_wrist_forward_cm_and_pct: rep.source_wrist_forward_cm_and_pct,
      hand_front_after_retarget: rep.hand_front_after_retarget,
      penetration_before_cm: rep.penetration_before_cm,
      penetration_after_cm: rep.penetration_after_cm,
      safety_after: rep.safety_after ?? null,
      safety_before: rep.safety_before ?? null,
      safety_clamped: rep.safety_clamped ?? null,
      rest_frames: rep.rest_frames ?? null,
      proportions: info.proportions ?? null,
      split: info.split ?? null,
    };
    words.set(id, w);
  }
  return [...words.values()];
}

async function sendVideo(request: NextRequest, file: string) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return new Response("영상이 없습니다.", { status: 404 });
  const size = info.size;
  let start = 0;
  let end = size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (range) {
    if (range[1]) start = Number(range[1]);
    if (range[2]) end = Math.min(Number(range[2]), size - 1);
    if (!range[1] && range[2]) [start, end] = [Math.max(0, size - Number(range[2])), size - 1];
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  const headers: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
    "Cache-Control": "private, no-store",
  };
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  const stream = createReadStream(file, { start, end });
  return new Response(Readable.toWeb(stream) as ReadableStream, { status: range ? 206 : 200, headers });
}

// GET /api/lift-compare               → 단어 목록 + 방식별 진단 요약
// GET /api/lift-compare?id=2372&m=C    → 그 방식의 아바타 동작(sueon-keyframes/v1, 보정 후)
// GET /api/lift-compare?id=2372&m=C&old=1 → 같은 방식의 이번 수정 전 동작(backup_before_ulnar45)
// GET /api/lift-compare?video=2372     → 국립국어원 사전 영상(구간 요청 지원)
export async function GET(request: NextRequest) {
  if (process.env.NODE_ENV === "production") return new Response("개발 모드 전용입니다.", { status: 404 });
  const q = request.nextUrl.searchParams;
  const video = q.get("video");
  if (video !== null) {
    if (!ID_RE.test(video)) return new Response("잘못된 번호입니다.", { status: 400 });
    return sendVideo(request, path.join(VIDEO_DIR, `${video}.mp4`));
  }
  const id = q.get("id");
  const m = q.get("m");
  try {
    if (id !== null || m !== null) {
      if (!id || !m || !ID_RE.test(id) || !METHOD_RE.test(m)) return new Response("잘못된 요청입니다.", { status: 400 });
      const dir = q.get("old") === "1" ? BACKUP_DIR : TEST_DIR;
      const raw = await readFile(path.join(dir, `${id}_${m}.keyframes.json`), "utf8");
      return new Response(raw, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }
    return Response.json({ words: await summary() }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "부품 시험 결과가 없습니다. nikl_data/component_test/run_component_test.py를 먼저 실행해 주세요." }, { status: 404 });
  }
}
