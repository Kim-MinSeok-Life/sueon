/**
 * 카메라 수어 인식 — 단어 견본 파일(templates.json) 받기.
 * 카메라를 바꾸거나 껐다 켤 때마다 다시 받지 않도록 한 번 받은 견본은 주소별로 기억해 둔다.
 * 받지 못하면(응답이 정상이 아님·내용이 비어 있음·통신 오류) 조금 기다렸다가 몇 번 더 시도하고,
 * 끝내 못 받으면 왜 못 받았는지(응답 번호 등)를 함께 돌려준다. 실패한 결과는 기억하지 않는다(다음에 다시 시도).
 */
import type { TemplateSet } from "./classifier.ts";

export interface TemplateLoad { set: TemplateSet | null; /** 못 받은 이유(받았으면 빈 글) */ reason: string }
type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const cache = new Map<string, TemplateSet>();

/** 시험용: 기억해 둔 견본을 지운다 */
export function clearTemplateCache() { cache.clear(); }

// 받는 중인 요청: 같은 주소를 동시에 두 번 부르면(화면이 뜰 때와 카메라를 켤 때) 한 번만 받는다
const pending = new Map<string, Promise<TemplateLoad>>();

export function loadTemplates(url: string, opts: { fetchImpl?: FetchLike; tries?: number; waitMs?: number } = {}): Promise<TemplateLoad> {
  const hit = cache.get(url);
  if (hit) return Promise.resolve({ set: hit, reason: "" });
  const going = pending.get(url);
  if (going) return going;
  const p = fetchTemplates(url, opts).finally(() => pending.delete(url));
  pending.set(url, p);
  return p;
}

async function fetchTemplates(url: string, opts: { fetchImpl?: FetchLike; tries?: number; waitMs?: number }): Promise<TemplateLoad> {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((u) => fetch(u));
  const tries = Math.max(1, opts.tries ?? 3), waitMs = opts.waitMs ?? 600;
  let reason = "";
  for (let i = 0; i < tries; i++) {
    if (i > 0 && waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    try {
      const res = await fetchImpl(url);
      if (!res.ok) { reason = `응답 ${res.status}`; continue; }
      const set = (await res.json()) as TemplateSet | null;
      if (!set || !Object.keys(set.words ?? {}).length) { reason = "내용이 비어 있음"; continue; }
      cache.set(url, set);
      return { set, reason: "" };
    } catch (e) {
      reason = e instanceof SyntaxError ? "내용을 읽지 못함" : "통신 오류";
    }
  }
  return { set: null, reason };
}
