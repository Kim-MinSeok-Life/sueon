/**
 * 카메라 수어 인식 — 계산 전용 웹 워커. 화면(카메라 처리)과 따로 돌아 구간 판정 중에도 프레임을 놓치지 않게 한다.
 * 받는 말·보내는 말과 처리 내용은 utterance.ts(WorkerIn·WorkerOut·handleMessage)에 있다. 워커를 못 쓰면 화면 쪽이 같은 처리를 부른다(recognizer.ts)
 */
import { handleMessage, type EngineHost, type WorkerIn, type WorkerOut } from "./utterance.ts";

// 워커 전용 타입(webworker lib)을 프로젝트 전체에 넣으면 화면용 타입(dom)과 겹쳐서, 쓰는 두 가지만 적는다
const scope = self as unknown as { onmessage: ((e: MessageEvent<WorkerIn>) => void) | null; postMessage: (m: WorkerOut) => void };
const host: EngineHost = { engine: null, ids: [], where: "worker" };
scope.onmessage = (e) => handleMessage(host, e.data, (o) => scope.postMessage(o));
