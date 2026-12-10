import { test } from "node:test";
import assert from "node:assert/strict";
import { asksWithWhWord, collapseRepeats, punctuateSpeech } from "../src/lib/ksl/speechText.ts";

test("겹쳐 들은 대답은 하나로(네네네네 → 네)", () => {
  assert.equal(collapseRepeats("네네네네"), "네");
  assert.equal(collapseRepeats("네 네 알겠어요"), "네 알겠어요");
  assert.equal(collapseRepeats("네모"), "네모");
});

test("문장부호: 대답말 뒤 쉼표, 이어진 말 사이 마침표, 끝은 질문이면 물음표 아니면 마침표", () => {
  assert.equal(punctuateSpeech("아니요 괜찮아요", false), "아니요, 괜찮아요.");
  assert.equal(punctuateSpeech("네", false), "네.");
  assert.equal(punctuateSpeech("눈이 내려요 우산이 필요하세요", true), "눈이 내려요. 우산이 필요하세요?");
  assert.equal(punctuateSpeech("길 안내해 드릴까요 같이 가요", false), "길 안내해 드릴까요? 같이 가요.");
  assert.equal(punctuateSpeech("약국이 어디예요?", false), "약국이 어디예요?");
});

test("의문사 질문: '-지'로 끝나는 간접 의문은 질문이 아님", () => {
  assert.equal(asksWithWhWord("약국이 어디예요", true), true);
  assert.equal(asksWithWhWord("어디인지 몰라요", true), false);
  assert.equal(asksWithWhWord("약국 가요", false), false);
});
