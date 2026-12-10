/**
 * 카메라 수어 인식 — 수어 구간 나누기.
 * 손을 올려 수어를 시작하고 손을 내리면(또는 화면에서 사라지면) 한 단어가 끝난 것으로 본다.
 * 손목 높이는 몸 기준 좌표의 Y(어깨 가운데=0, 위가 +, 어깨너비 단위)로 판단한다.
 * 프레임 시각을 같이 넣으면 끝·길이를 시간으로 판단한다: 기기가 느려 초당 처리 장수가 줄어도
 * "손을 0.4초 내리면 단어 끝"이 그대로 지켜진다(프레임 수로만 세면 초당 5장일 때 1.2초를 내려야 끊겨 단어들이 한 구간으로 붙었다).
 */
export interface SegmenterOptions {
  restY: number;       // 손목이 이 높이보다 위면 '수어 중' (기본 -1.2: 어깨에서 어깨너비 1.2배 아래)
  startFrames: number; // 연속 이만큼 '수어 중'이면 시작
  endFrames: number;   // 연속 이만큼 '쉼'이면 끝 (시각이 없을 때)
  minFrames: number;   // 이보다 짧으면 버림(손 흔들림 등) (시각이 없을 때)
  maxFrames: number;   // 이보다 길면 강제로 끊음 (시각이 없을 때)
  endMs: number;       // (1ms 여유: 1/15초 6칸이 부동소수로 399.99가 될 수 있음) 마지막 '수어 중' 프레임 뒤 이만큼 쉬면 끝 (시각이 있을 때). 15장/초의 6장 = 0.4초
  minMs: number;       // 구간 첫 프레임~끝 프레임이 이보다 짧으면 버림 (시각이 있을 때). 15장/초의 4장 = 0.2초
  maxMs: number;       // 구간이 이보다 길면 강제로 끊음 (시각이 있을 때). 15장/초의 180장 = 12초
}
// maxFrames 180(15fps로 12초): 대사 한 줄을 손을 내리지 않고 이어 하면 60프레임(4초)에서 단어 중간이 끊겼다.
// 시나리오 1의 수어 6개 줄은 사전 영상 구간만 이어도 147프레임이다
const DEFAULTS: SegmenterOptions = { restY: -1.2, startFrames: 2, endFrames: 6, minFrames: 4, maxFrames: 180, endMs: 400, minMs: 200, maxMs: 12000 };

export class SignSegmenter {
  private opts: SegmenterOptions;
  private buf: number[][] = [];
  private tbuf: number[] = [];
  private active = false;
  private on = 0;
  private off = 0;
  private lastUp = -Infinity;
  /** 마지막으로 돌려준 구간의 프레임별 시각(밀리초). push에 시각을 준 경우에만 프레임 수와 같다.
   *  기기가 느려 프레임 간격이 벌어졌을 때 시간 기준으로 다시 채우는 데 쓴다(lineDecoder.ts resampleByTime) */
  lastTimes: number[] = [];
  constructor(opts: Partial<SegmenterOptions> = {}) { this.opts = { ...DEFAULTS, ...opts }; }

  get isSigning() { return this.active; }

  private raised(f: number[] | null) {
    if (!f) return false;
    return (f[0] === 1 && f[2] > this.opts.restY) || (f[22] === 1 && f[24] > this.opts.restY);
  }

  /** 프레임 특징(또는 null)을 넣으면, 한 구간이 끝났을 때 그 구간의 특징 열을 돌려준다.
   *  raised를 주면(화면 좌표로 판단한 '손 올림') 그것을 쓰고, 없으면 특징의 손목 높이로 판단한다. t: 프레임 시각(밀리초) */
  push(f: number[] | null, raised?: boolean, t?: number): number[][] | null {
    const up = raised ?? this.raised(f);
    if (!this.active) {
      this.on = up ? this.on + 1 : 0;
      if (up && f) { this.buf.push(f); if (t !== undefined) this.tbuf.push(t); } else { this.buf = []; this.tbuf = []; }
      if (up && t !== undefined) this.lastUp = t;
      if (this.on >= this.opts.startFrames) { this.active = true; this.off = 0; }
      return null;
    }
    if (up && f) { this.buf.push(f); if (t !== undefined) { this.tbuf.push(t); this.lastUp = t; } this.off = 0; }
    else this.off++;
    const timed = t !== undefined && this.tbuf.length === this.buf.length && this.tbuf.length > 0;
    const ended = timed ? this.off > 0 && t! - this.lastUp >= this.opts.endMs - 1 : this.off >= this.opts.endFrames;
    const tooLong = timed ? this.tbuf[this.tbuf.length - 1] - this.tbuf[0] >= this.opts.maxMs : this.buf.length >= this.opts.maxFrames;
    if (ended || tooLong) return this.finish(this.buf, this.tbuf);
    return null;
  }

  /** 입력이 끝났을 때(영상 끝·카메라 끔) 진행 중인 구간을 마무리해 돌려준다 */
  flush(): number[][] | null {
    return this.finish(this.active ? this.buf : [], this.active ? this.tbuf : []);
  }

  private finish(seg: number[][], times: number[]): number[][] | null {
    this.reset();
    const timed = times.length === seg.length && seg.length > 1;
    const short = timed ? seg.length < 2 || times[times.length - 1] - times[0] < this.opts.minMs - 1 : seg.length < this.opts.minFrames;
    if (!seg.length || short) return null;
    this.lastTimes = timed ? times : [];
    return seg;
  }

  reset() { this.buf = []; this.tbuf = []; this.active = false; this.on = 0; this.off = 0; }
}
