import { test } from "node:test";
import { existsSync } from "node:fs";

// AI-Hub 수어 영상으로 만든 파일(동작·카메라 견본·라벨)은 이용 조건에 따라 저장소에 넣지 않고 데이터 신청자의 PC에만 둔다.
// 그 파일이 필요한 시험은 파일이 없는 사본에서는 이유를 적고 건너뛴다.
export function localDataTest(paths: string[]) {
  const missing = paths.filter((p) => !existsSync(new URL(`../${p}`, import.meta.url)));
  const skip: string | false = missing.length ? `AI-Hub 파생 파일이 없어 건너뜀(데이터 신청자 PC에서만 실행): ${missing.join(", ")}` : false;
  return {
    skip,
    test: (name: string, fn: () => void | Promise<void>) => test(name, { skip }, fn),
  };
}
