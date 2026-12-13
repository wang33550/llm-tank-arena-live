(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TankSkinSpec = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SKIN_SIZE = 64;
  const CHASSIS_PIXELS = 1280; // 40 x 32 (X:12..51, Y:16..47)
  const CUTOUT_PIXELS = 416;   // 32.5% mandatory cutout
  const DRAWABLE_PIXELS = 864; // 1280 - 416
  const MIN_OPAQUE_PIXELS = 216;
  const MIN_ALPHA_THRESHOLD = 128;

  function isChassisBox(x, y) {
    return x >= 12 && x <= 51 && y >= 16 && y <= 47;
  }

  function isSeatColorWindow(x, y) {
    return x >= 16 && x <= 23 && ((y >= 18 && y <= 21) || (y >= 42 && y <= 45));
  }

  function isBarrelChannel(x, y) {
    return x >= 40 && x <= 63 && y >= 28 && y <= 35;
  }

  function isDrawablePixel(x, y) {
    if (x < 14 || x > 49 || y < 18 || y > 45) return false;
    if (isSeatColorWindow(x, y)) return false;
    if (isBarrelChannel(x, y)) return false;
    return true;
  }

  function applyAndValidateSkinRgba(inputRgba) {
    const expectedLen = SKIN_SIZE * SKIN_SIZE * 4;
    if (!inputRgba || inputRgba.length !== expectedLen) {
      return { ok: false, error: '涂装像素尺寸须为标准 64×64 RGBA。' };
    }
    const out = new Uint8ClampedArray(expectedLen);
    let opaqueCount = 0;
    for (let y = 0; y < SKIN_SIZE; y++) {
      for (let x = 0; x < SKIN_SIZE; x++) {
        const idx = (y * SKIN_SIZE + x) * 4;
        if (!isDrawablePixel(x, y)) {
          out[idx] = 0;
          out[idx + 1] = 0;
          out[idx + 2] = 0;
          out[idx + 3] = 0;
          continue;
        }
        const a = inputRgba[idx + 3] | 0;
        if (a <= 0) {
          out[idx] = 0;
          out[idx + 1] = 0;
          out[idx + 2] = 0;
          out[idx + 3] = 0;
          continue;
        }
        out[idx] = inputRgba[idx] | 0;
        out[idx + 1] = inputRgba[idx + 1] | 0;
        out[idx + 2] = inputRgba[idx + 2] | 0;
        out[idx + 3] = a;
        if (a >= MIN_ALPHA_THRESHOLD) opaqueCount++;
      }
    }
    if (opaqueCount < MIN_OPAQUE_PIXELS) {
      return {
        ok: false,
        opaquePixels: opaqueCount,
        minRequired: MIN_OPAQUE_PIXELS,
        error: `有效不透明涂装像素不足 ${MIN_OPAQUE_PIXELS} 格（当前 ${opaqueCount} 格），请增大覆盖面积（禁止全透明隐身皮）。`,
      };
    }
    return {
      ok: true,
      rgba: out,
      opaquePixels: opaqueCount,
      drawablePixels: DRAWABLE_PIXELS,
    };
  }

  function generatePresetRgba(presetName) {
    const buf = new Uint8ClampedArray(SKIN_SIZE * SKIN_SIZE * 4);
    for (let y = 0; y < SKIN_SIZE; y++) {
      for (let x = 0; x < SKIN_SIZE; x++) {
        if (!isDrawablePixel(x, y)) continue;
        const idx = (y * SKIN_SIZE + x) * 4;
        const dx = x - 31.5;
        const dy = y - 31.5;
        if (presetName === 'neon-manta') {
          const wing = Math.abs(dy) <= 13 - Math.max(0, (x - 34) * 0.65);
          if (!wing) continue;
          const stripe = Math.abs(Math.abs(dy) - 6) < 1.8 || (x >= 26 && x <= 37 && Math.abs(dy) < 2.2);
          buf[idx] = stripe ? 34 : 88;
          buf[idx + 1] = stripe ? 232 : 42;
          buf[idx + 2] = stripe ? 245 : 178;
          buf[idx + 3] = 255;
        } else if (presetName === 'gold-cyber') {
          const edge = x <= 16 || x >= 47 || y <= 20 || y >= 43;
          const core = Math.hypot(dx + 2, dy) <= 6.2;
          buf[idx] = edge || core ? 245 : 28;
          buf[idx + 1] = edge || core ? 194 : 33;
          buf[idx + 2] = edge || core ? 48 : 46;
          buf[idx + 3] = 255;
        } else {
          // 'red-flash': crimson armor + central lightning bolt
          const bolt = Math.abs(dy - (x - 30) * 0.55) <= 2.4 && x >= 20 && x <= 42;
          const trim = y <= 19 || y >= 44 || x <= 15;
          buf[idx] = bolt ? 255 : trim ? 95 : 218;
          buf[idx + 1] = bolt ? 228 : trim ? 22 : 38;
          buf[idx + 2] = bolt ? 64 : trim ? 32 : 54;
          buf[idx + 3] = 255;
        }
      }
    }
    return buf;
  }

  return {
    SKIN_SIZE,
    CHASSIS_PIXELS,
    CUTOUT_PIXELS,
    DRAWABLE_PIXELS,
    MIN_OPAQUE_PIXELS,
    MIN_ALPHA_THRESHOLD,
    isChassisBox,
    isSeatColorWindow,
    isBarrelChannel,
    isDrawablePixel,
    applyAndValidateSkinRgba,
    generatePresetRgba,
  };
});
