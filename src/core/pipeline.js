import { LuminaImageCore } from './lumina-core.js';
import { LTrueColorEngine } from '../engines/l-truecolor.js';
import { LToneMapEngine } from '../engines/l-tonemap.js';
import { LClearDetailEngine } from '../engines/l-cleardetail.js';

function yieldThread(ms = 15) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function detectDeviceProfile() {
  const memGb = typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : null;
  const isMobile = /Android|iPhone|iPad|Mobi/i.test(navigator.userAgent);
  const lowMemory = (memGb !== null && memGb <= 4) || isMobile;

  return {
    deviceMemoryGb: memGb,
    isMobile,
    lowMemory,
    maxWidth: lowMemory ? 1920 : 2560,
    maxHeight: lowMemory ? 1440 : 1920,
    pixelRatio: 1.0,
  };
}

export class LuminaPipeline {
  constructor(videoEl) {
    this.deviceProfile = detectDeviceProfile();
    this.core = new LuminaImageCore(videoEl, { lowMemory: this.deviceProfile.lowMemory });

    const gl = this.core.gl;
    this.engines = {
      trueColor: new LTrueColorEngine(gl),
      toneMap: new LToneMapEngine(gl),
      clearDetail: new LClearDetailEngine(gl),
    };
  }

  verifyEngines() {
    return {
      webgl2: true,
      deviceProfile: this.deviceProfile,
      engines: [
        { name: 'L-TrueColor', linked: this.engines.trueColor.isLinked() },
        { name: 'L-ToneMap', linked: this.engines.toneMap.isLinked() },
        { name: 'L-ClearDetail', linked: this.engines.clearDetail.isLinked() },
      ],
    };
  }

  /**
   * Executes: L-ImageCore -> L-TrueColor -> L-ToneMap -> L-ClearDetail
   * Records exact millisecond timings per engine in frame.metadata.processingLog.
   */
  async process(rawBitmap, { profile = 'natural', onStage = () => {} } = {}) {
    onStage('L-ImageCore');
    const frame = await this.core.createLuminaFrame(rawBitmap, {
      maxWidth: this.deviceProfile.maxWidth,
      maxHeight: this.deviceProfile.maxHeight,
    });

    await yieldThread(15);

    onStage('L-TrueColor');
    this.engines.trueColor.run(this.core, frame, this.core.pool.rtA, { profile });

    onStage('L-ToneMap');
    this.engines.toneMap.run(this.core, frame, this.core.pool.rtB);

    await yieldThread(15);

    onStage('L-ClearDetail');
    this.engines.clearDetail.run(this.core, frame, null);

    return {
      frame,
      outputCanvas: this.core.canvas,
      deviceProfile: this.deviceProfile,
    };
  }

  dispose() {
    this.engines.trueColor.dispose();
    this.engines.toneMap.dispose();
    this.engines.clearDetail.dispose();
    this.core.dispose();
  }
}
