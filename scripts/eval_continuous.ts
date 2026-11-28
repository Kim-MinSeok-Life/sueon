/**
 * 이어서 한 두 단어 나누기 평가 (합성): 촬영자 REAL01의 단어 견본 두 개를 이어 붙여, REAL02 견본만으로 [A, B]를 맞히는지.
 * 한 단어만 넣었을 때 잘못 쪼개지 않는지도 함께 본다. 실제 문장의 '옮겨 가는 동작'은 없어 실제보다 쉬운 시험이다.
 * 실행: node --experimental-strip-types scripts/eval_continuous.ts [벌점]
 */
import { readFileSync } from "node:fs";
import { classifyContinuous, type TemplateSet } from "../src/lib/signRecognition/classifier.ts";

const set = JSON.parse(readFileSync(new URL("../public/signs/ksl/templates.json", import.meta.url), "utf8")) as TemplateSet;
const penalty = Number(process.argv[2] ?? 1.5);
const words = ["맞다", "여기", "괜찮다", "무엇", "곳", "내리다"];
const train: TemplateSet = { ...set, words: {} };
for (const w of words) train.words[w] = set.words[w].filter((t) => t.signer === "REAL02");
const test = (w: string) => set.words[w].filter((t) => t.signer === "REAL01");
const opts = { vocabulary: words, maxDistance: 0.6, penalty };

let pairN = 0, pairOk = 0, singleN = 0, singleOk = 0;
const bad: string[] = [];
for (const a of words) for (const b of words) {
  if (a === b) continue;
  const ta = test(a)[0], tb = test(b)[0];
  if (!ta || !tb) continue;
  const r = classifyContinuous([...ta.frames, ...tb.frames], train, opts).words.map((x) => x.word);
  pairN++;
  if (r.join(" ") === `${a} ${b}`) pairOk++; else bad.push(`${a}+${b}→${r.join(" ") || "없음"}`);
}
for (const w of words) for (const t of test(w)) {
  const r = classifyContinuous(t.frames, train, opts).words.map((x) => x.word);
  singleN++;
  if (r.length === 1) singleOk++; else bad.push(`${w}(한 단어)→${r.join(" ")}`);
}
console.log(`벌점 ${penalty}: 두 단어 ${pairOk}/${pairN} 정답 · 한 단어 안 쪼갬 ${singleOk}/${singleN}`);
console.log("  틀림:", bad.slice(0, 20).join(", "));
