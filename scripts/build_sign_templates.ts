// 카메라 수어 인식 견본 만들기·정확도 재기 (로컬 전용 자료로 돈다)
//
// 입력: 카메라 인식 시험(/?camtest=<영상>&debug=1)이 남긴 구간 파일 public/_check/camtrace/<이름>.json
//       (앱과 똑같은 브라우저 처리로 잘라 낸 구간의 프레임 특징. src/app/api/dev/camtrace/route.ts가 씀)
// 파일 이름 규칙: <단어>__<나머지>.json. 단어는 수어온사전 단어 이름(예: 감사__본인_01_옷A.json).
//                 '아님__...'은 아무 단어도 아닌 동작(머리 긁기 등), '문장__<대사번호>__...'는 대사를 이어서 한 영상
// 쓰는 법(Windows는 npm.cmd 대신 node 그대로):
//   견본 만들기: node --experimental-strip-types scripts/build_sign_templates.ts build [--only=본인,사전] [--out=public/signs/ksl/templates.json]
//                --only는 이름의 '나머지'에 그 글자가 들어간 파일만 쓴다(예: 학습용만)
//   정확도 재기: node --experimental-strip-types scripts/build_sign_templates.ts eval --train=학습 --test=평가
//                --train 글자가 든 파일로 견본을 만들고 --test 글자가 든 파일을 앱과 같은 방법(classify, 거리 기준 0.6)으로 맞힌다
//   한 개 빼고 재기: node --experimental-strip-types scripts/build_sign_templates.ts loo [--only=...]
//                한 파일씩 빼고 나머지로 견본을 만들어 뺀 파일을 맞힌다(자료가 적을 때 거리 기준·무게를 정하는 용도)
// 결과 숫자는 이 스크립트를 돌린 자료에 대한 것만이다. 처음 보는 사람·다른 날 촬영에서는 따로 재야 한다
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { classify, type SignTemplate, type TemplateSet } from "../src/lib/signRecognition/classifier.ts";

const DIR = path.join("public", "_check", "camtrace");
const MAX_DISTANCE = 0.6; // CameraSign.tsx와 같은 값
const NONE = "아님";

interface Trace { name: string; fps: number; segs: { frames: number[][] }[] }
interface Clip { file: string; word: string; rest: string; segs: number[][][] }

const args = Object.fromEntries(process.argv.slice(3).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? "1"]; }));
const has = (rest: string, key?: string) => !key || key.split(",").some((k) => rest.includes(k));

function loadClips(): Clip[] {
  let files: string[] = [];
  try { files = readdirSync(DIR).filter((f) => f.endsWith(".json")); } catch { /* 폴더 없음 */ }
  return files.flatMap((f) => {
    const t = JSON.parse(readFileSync(path.join(DIR, f), "utf-8")) as Trace;
    const [word, ...rest] = f.replace(/\.json$/, "").split("__");
    const segs = (t.segs ?? []).map((s) => s.frames).filter((x) => x?.length);
    const c = { file: f, word, rest: rest.join("__"), segs };
    // 이름에 '반복'이 들어간 영상: 한 영상에서 같은 단어를 손 내렸다 올리며 여러 번 함 → 구간 하나하나를 따로 친다
    if (c.rest.includes("반복") && word !== NONE) {
      console.warn(`${f}: 구간 ${segs.length}개(길이 ${segs.map((s) => s.length).join(",")})`);
      return segs.map((s, k) => ({ ...c, file: `${f}#${k + 1}`, segs: [s] }));
    }
    return [c];
  });
}

/** 단어 하나를 찍은 영상: 가장 긴 구간을 그 단어로 본다(앞뒤에 손을 잠깐 든 짧은 구간은 버림) */
function mainSeg(c: Clip) { return c.segs.reduce<number[][] | null>((a, s) => (!a || s.length > a.length ? s : a), null); }

function makeSet(clips: Clip[]): TemplateSet {
  const words: Record<string, SignTemplate[]> = {};
  for (const c of clips) {
    if (c.word === NONE || c.word === "문장") continue;
    const s = mainSeg(c);
    if (!s) { console.warn(`구간 없음: ${c.file}`); continue; }
    if (c.segs.length > 1) console.warn(`구간 ${c.segs.length}개 → 가장 긴 것(${s.length}프레임)만 씀: ${c.file}`);
    (words[c.word] ??= []).push({ signer: c.rest.split("_")[0] || "unknown", take: c.file.replace(/\.json$/, ""), frames: s });
  }
  return { format: "sueon-sign-templates-1", sign_language: "ksl", fps: 15, words };
}

/**
 * 앱이 내려받는 견본 파일에는 촬영자를 가리키는 말과 촬영 파일 이름을 남기지 않는다.
 * '사전'(한국수어사전 영상에서 뽑은 견본)은 그대로 두고, 나머지는 이름순으로 촬영자A·B·C…로 바꾼다.
 * 인식 계산은 frames만 쓰므로 결과는 바뀌지 않는다.
 */
function anonymize(set: TemplateSet): TemplateSet {
  const KEEP = "사전";
  const names = [...new Set(Object.values(set.words).flat().map((t) => t.signer))].filter((s) => s !== KEEP).sort();
  const code = new Map(names.map((s, k) => [s, `촬영자${String.fromCharCode(65 + k)}`]));
  const words: Record<string, SignTemplate[]> = {};
  for (const [w, list] of Object.entries(set.words)) {
    words[w] = list.map((t, k) => ({ signer: code.get(t.signer) ?? KEEP, take: `${w}#${k + 1}`, frames: t.frames }));
  }
  return { ...set, words };
}

type Row = { file: string; truth: string; got: string; dist: number; top3: string[] };

/** 맞히기: 단어 영상은 가장 긴 구간 1개, '아님' 영상은 모든 구간이 '모르겠음'이어야 맞음 */
function classifyRows(set: TemplateSet, tests: Clip[]): Row[] {
  const rows: Row[] = [];
  for (const c of tests) {
    if (c.word === "문장") continue;
    const segs = c.word === NONE ? c.segs : [mainSeg(c)].filter((x): x is number[][] => !!x);
    if (!segs.length) { rows.push({ file: c.file, truth: c.word, got: "(구간 없음)", dist: NaN, top3: [] }); continue; }
    for (const s of segs) {
      const r = classify(s, set, { maxDistance: MAX_DISTANCE });
      rows.push({ file: c.file, truth: c.word, got: r.best?.word ?? NONE, dist: r.ranked[0]?.distance ?? NaN, top3: r.ranked.slice(0, 3).map((x) => x.word) });
    }
  }
  return rows;
}

function report(rows: Row[]) {
  const words = [...new Set(rows.map((r) => r.truth))].sort();
  console.log("단어\t맞음/전체\t3순위 안");
  for (const w of words) {
    const rs = rows.filter((r) => r.truth === w);
    const ok = rs.filter((r) => r.got === w).length, t3 = rs.filter((r) => w === NONE ? r.got === NONE : r.top3.includes(w)).length;
    console.log(`${w}\t${ok}/${rs.length}\t${t3}/${rs.length}`);
  }
  const all = rows.length, ok = rows.filter((r) => r.got === r.truth).length;
  console.log(`전체 ${ok}/${all} (${all ? ((ok / all) * 100).toFixed(1) : "-"}%)`);
  for (const r of rows.filter((x) => x.got !== x.truth)) console.log(`틀림 ${r.file}: 정답 ${r.truth} → ${r.got} (차이 ${r.dist.toFixed(3)}, 순위 ${r.top3.join("·")})`);
}

const mode = process.argv[2];
const clips = loadClips();
if (mode === "build") {
  const set = anonymize(makeSet(clips.filter((c) => has(c.rest, args.only))));
  const out = args.out === undefined || args.out === "1" ? path.join("public", "signs", "ksl", "templates.json") : args.out;
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(set), "utf-8");
  console.log(`${out}: 단어 ${Object.keys(set.words).length}개, 견본 ${Object.values(set.words).reduce((a, v) => a + v.length, 0)}개`);
  for (const [w, v] of Object.entries(set.words)) console.log(`  ${w} ${v.length}개`);
} else if (mode === "eval") {
  if (!args.train || !args.test) { console.error("--train=글자 --test=글자 가 필요"); process.exit(1); }
  report(classifyRows(makeSet(clips.filter((c) => has(c.rest, args.train))), clips.filter((c) => has(c.rest, args.test))));
} else if (mode === "loo") {
  const use = clips.filter((c) => has(c.rest, args.only));
  report(use.flatMap((c) => classifyRows(makeSet(use.filter((x) => x !== c)), [c])));
} else {
  console.log("쓰는 법: build | eval --train= --test= | loo (파일 맨 위 설명 참고)");
}
