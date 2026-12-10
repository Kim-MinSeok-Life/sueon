/**
 * 카메라 수어 인식 — 계산 쪽 연결.
 * 웹 워커를 쓸 수 있으면 워커(recognizer.worker.ts)에서 계산해 카메라 처리가 멈추지 않게 한다.
 * 워커를 만들 수 없거나 워커가 오류로 멈추면, 지금까지 넣은 구간을 화면 쪽 계산(같은 handleMessage)에 다시 넣어 이어 간다
 * (이때는 구간 판정 동안 카메라 처리가 잠깐 멈출 수 있다).
 */
import { handleMessage, type EngineHost, type EngineInit, type PushItem, type WorkerIn, type WorkerOut } from "./utterance.ts";

export interface Recognizer { push(id: number, item: PushItem): void; pop(): void; clear(): void; close(): void }

export function createRecognizer(init: EngineInit, on: (m: WorkerOut) => void, opts: { forceLocal?: boolean } = {}): Recognizer {
  const kept: { id: number; item: PushItem }[] = []; // 워커가 멈추면 화면 쪽 계산에 다시 넣기 위해 보관
  let worker: Worker | null = null;
  let local: EngineHost | null = null;
  let closed = false;
  const runLocal = (m: WorkerIn) => { if (local) handleMessage(local, m, (o) => { if (!closed) on(o); }); };
  const toLocal = () => {
    worker?.terminate(); worker = null;
    local = { engine: null, ids: [], where: "local" };
    runLocal({ type: "init", init });
    for (const k of kept) runLocal({ type: "push", id: k.id, item: k.item });
  };
  if (!opts.forceLocal && typeof Worker !== "undefined") {
    try {
      worker = new Worker(new URL("./recognizer.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<WorkerOut>) => { if (!closed) on(e.data); };
      worker.onerror = (e) => { e.preventDefault(); if (!closed) toLocal(); };
      worker.postMessage({ type: "init", init } satisfies WorkerIn);
    } catch { worker = null; }
  }
  if (!worker) toLocal();
  const send = (m: WorkerIn) => {
    if (m.type === "push") kept.push({ id: m.id, item: m.item });
    else if (m.type === "pop") kept.pop();
    else if (m.type === "clear") kept.length = 0;
    if (worker) worker.postMessage(m); else runLocal(m);
  };
  return {
    push: (id, item) => send({ type: "push", id, item }),
    pop: () => send({ type: "pop" }),
    clear: () => send({ type: "clear" }),
    close: () => { closed = true; worker?.terminate(); worker = null; local = null; },
  };
}
