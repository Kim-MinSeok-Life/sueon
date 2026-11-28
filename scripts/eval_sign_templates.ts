/**
 * 카메라 수어 인식 평가: 한 촬영자의 견본만으로 다른 촬영자의 수어를 맞히는지 (처음 보는 사람 정확도에 가까운 시험).
 * 앱과 같은 분류 코드(src/lib/signRecognition/classifier.ts)를 그대로 쓴다.
 * 실행: node --experimental-strip-types scripts/eval_sign_templates.ts [단어,단어,...]
 */
import { readFileSync } from "node:fs";
import { classify, type TemplateSet } from "../src/lib/signRecognition/classifier.ts";

const set = JSON.parse(readFileSync(new URL("../public/signs/ksl/templates.json", import.meta.url), "utf8")) as TemplateSet;
const only = process.argv[2]?.split(",").filter(Boolean);
const words = Object.keys(set.words).filter((w) => !only || only.includes(w));

function run(trainSigner: string, testSigner: string) {
  const train: TemplateSet = { ...set, words: {} };
  for (const w of words) {
    const t = set.words[w].filter((x) => x.signer === trainSigner);
    if (t.length) train.words[w] = t;
  }
  const vocab = Object.keys(train.words);
  let n = 0, top1 = 0, top3 = 0;
  const confusions: Record<string, string> = {};
  const dists: { ok: number[]; bad: number[] } = { ok: [], bad: [] };
  for (const w of vocab) {
    for (const t of set.words[w].filter((x) => x.signer === testSigner)) {
      const { ranked } = classify(t.frames, train, { vocabulary: vocab });
      n++;
      if (ranked[0]?.word === w) { top1++; dists.ok.push(ranked[0].distance); }
      else { dists.bad.push(ranked[0]?.distance ?? NaN); confusions[`${w}→${ranked[0]?.word}`] = (confusions[`${w}→${ranked[0]?.word}`] ?? "") + "·"; }
      if (ranked.slice(0, 3).some((r) => r.word === w)) top3++;
    }
  }
  const med = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(3) : "-");
  console.log(`견본 ${trainSigner} → 시험 ${testSigner}: 단어 ${vocab.length}개, 시험 ${n}건 | 1순위 정답 ${top1}/${n} (${((100 * top1) / Math.max(n, 1)).toFixed(0)}%) | 3순위 안 ${top3}/${n} (${((100 * top3) / Math.max(n, 1)).toFixed(0)}%) | 거리 중앙값 정답 ${med(dists.ok)} · 오답 ${med(dists.bad)}`);
  console.log("  혼동:", Object.entries(confusions).map(([k, v]) => `${k}×${v.length}`).join(", ") || "없음");
}
run("REAL02", "REAL01");
run("REAL01", "REAL02");
