/** sRGB transfer-function lookup tables shared by scoring and resizing. */

/** sRGB byte → linear light (0–1). */
export const TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  TO_LINEAR[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

const FROM_LINEAR_STEPS = 4095;
const FROM_LINEAR = new Uint8Array(FROM_LINEAR_STEPS + 1);
for (let i = 0; i <= FROM_LINEAR_STEPS; i++) {
  const v = i / FROM_LINEAR_STEPS;
  FROM_LINEAR[i] = Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
}

/** Linear light (0–1) → sRGB byte, accurate to within one level. */
export const fromLinear = (value: number): number =>
  FROM_LINEAR[Math.round(value * FROM_LINEAR_STEPS)];
