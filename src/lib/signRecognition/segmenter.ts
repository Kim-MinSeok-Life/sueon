/**
 * 카메라 수어 인식 — 수어 구간 나누기.
 * 손을 올려 수어를 시작하고 손을 내리면(또는 화면에서 사라지면) 한 단어가 끝난 것으로 본다.
 * 손목 높이는 몸 기준 좌표의 Y(어깨 가운데=0, 위가 +, 어깨너비 단위)로 판단한다.
 */
export interface SegmenterOptions {
  restY: number;       // 손목이 이 높이보다 위면 '수어 중' (기본 -1.2: 어깨에서 어깨너비 1.2배 아래)
  startFrames: number; // 연속 이만큼 '수어 중'이면 시작
  endFrames: number;   // 연속 이만큼 '쉼'이면 끝
  minFrames: number;   // 이보다 짧으면 버림(손 흔들림 등)
  maxFrames: number;   // 이보다 길면 강제로 끊음
}
// maxFrames 180(15fps로 12초): 대사 한 줄을 손을 내리지 않고 이어 하면 60프레임(4초)에서 단어 중간이 끊겼다.
// 시나리오 1의 수어 6개 줄은 사전 영상 구간만 이어도 147프레임이다
const DEFAULTS: SegmenterOptions = { restY: -1.2, startFrames: 2, endFrames: 6, minFrames: 4, maxFrames: 180 };

export class SignSegmenter {
  private opts: SegmenterOptions;
  private buf: number[][] = [];
  private active = false;
  private on = 0;
  private off = 0;
  constructor(opts: Partial<SegmenterOptions> = {}) { this.opts = { ...DEFAULTS, ...opts }; }

  get isSigning() { return this.active; }

  private raised(f: number[] | null) {
    if (!f) return false;
    return (f[0] === 1 && f[2] > this.opts.restY) || (f[22] === 1 && f[24] > this.opts.restY);
  }

  /** 프레임 특징(또는 null)을 넣으면, 한 구간이 끝났을 때 그 구간의 특징 열을 돌려준다.
   *  raised를 주면(화면 좌표로 판단한 '손 올림') 그것을 쓰고, 없으면 특징의 손목 높이로 판단한다 */
  push(f: number[] | null, raised?: boolean): number[][] | null {
    const up = raised ?? this.raised(f);
    if (!this.active) {
      this.on = up ? this.on + 1 : 0;
      if (up && f) this.buf.push(f); else this.buf = [];
      if (this.on >= this.opts.startFrames) { this.active = true; this.off = 0; }
      return null;
    }
    if (up && f) { this.buf.push(f); this.off = 0; }
    else this.off++;
    if (this.off >= this.opts.endFrames || this.buf.length >= this.opts.maxFrames) {
      const seg = this.buf;
      this.reset();
      return seg.length >= this.opts.minFrames ? seg : null;
    }
    return null;
  }

  /** 입력이 끝났을 때(영상 끝·카메라 끔) 진행 중인 구간을 마무리해 돌려준다 */
  flush(): number[][] | null {
    const seg = this.active ? this.buf : [];
    this.reset();
    return seg.length >= this.opts.minFrames ? seg : null;
  }

  reset() { this.buf = []; this.active = false; this.on = 0; this.off = 0; }
}
