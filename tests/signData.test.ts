import { test } from "node:test";
import assert from "node:assert/strict";
import { clearTemplateCache, loadTemplates } from "../src/lib/signRecognition/signData.ts";

const good = { words: { 화장실: [[[0]]] } };
const res = (ok: boolean, status: number, body: unknown) => ({ ok, status, json: async () => body });

test("견본을 한 번 받으면 다음에는 다시 요청하지 않는다(카메라를 바꿔도 그대로)", async () => {
  clearTemplateCache();
  let calls = 0;
  const fetchImpl = async () => { calls++; return res(true, 200, good); };
  const a = await loadTemplates("/signs/ksl/templates.json", { fetchImpl, waitMs: 0 });
  const b = await loadTemplates("/signs/ksl/templates.json", { fetchImpl: async () => { calls++; return res(false, 401, null); }, waitMs: 0 });
  assert.equal(calls, 1);
  assert.ok(a.set && b.set === a.set);
  assert.equal(b.reason, "");
});

test("처음 응답이 정상이 아니면 다시 시도해서 받는다", async () => {
  clearTemplateCache();
  let calls = 0;
  const fetchImpl = async () => (++calls < 3 ? res(false, 401, null) : res(true, 200, good));
  const r = await loadTemplates("/t.json", { fetchImpl, waitMs: 0 });
  assert.equal(calls, 3);
  assert.ok(r.set);
});

test("끝내 못 받으면 이유를 돌려주고, 실패는 기억하지 않는다", async () => {
  clearTemplateCache();
  const bad = await loadTemplates("/t.json", { fetchImpl: async () => res(false, 403, null), waitMs: 0 });
  assert.equal(bad.set, null);
  assert.equal(bad.reason, "응답 403");
  const again = await loadTemplates("/t.json", { fetchImpl: async () => res(true, 200, good), waitMs: 0 });
  assert.ok(again.set);
});

test("내용이 비어 있거나 통신 오류면 이유가 다르게 나온다", async () => {
  clearTemplateCache();
  const empty = await loadTemplates("/e.json", { fetchImpl: async () => res(true, 200, { words: {} }), waitMs: 0, tries: 2 });
  assert.deepEqual(empty, { set: null, reason: "내용이 비어 있음" });
  const net = await loadTemplates("/n.json", { fetchImpl: async () => { throw new TypeError("network"); }, waitMs: 0, tries: 2 });
  assert.deepEqual(net, { set: null, reason: "통신 오류" });
});

test("같은 주소를 동시에 두 번 불러도 요청은 한 번만 나간다", async () => {
  clearTemplateCache();
  let calls = 0;
  const fetchImpl = async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return res(true, 200, good); };
  const [a, b] = await Promise.all([loadTemplates("/same.json", { fetchImpl, waitMs: 0 }), loadTemplates("/same.json", { fetchImpl, waitMs: 0 })]);
  assert.equal(calls, 1);
  assert.equal(a.set, b.set);
});

test("주소가 다르면 따로 기억한다", async () => {
  clearTemplateCache();
  const other = { words: { 감사: [[[1]]] } };
  const a = await loadTemplates("/a.json", { fetchImpl: async () => res(true, 200, good), waitMs: 0 });
  const b = await loadTemplates("/b.json", { fetchImpl: async () => res(true, 200, other), waitMs: 0 });
  assert.notEqual(a.set, b.set);
});
