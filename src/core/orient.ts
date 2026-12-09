import type { RawImage } from './types.js';

/**
 * Applies an EXIF orientation (1–8) to the pixels, returning the image as it
 * is meant to be displayed. Orientation 1, or any unknown value, is a no-op.
 */
export function applyOrientation(image: RawImage, orientation: number): RawImage {
  if (!Number.isInteger(orientation) || orientation < 2 || orientation > 8) return image;
  const { width: w, height: h } = image;
  const swapsAxes = orientation >= 5;
  const width = swapsAxes ? h : w;
  const height = swapsAxes ? w : h;
  const source = new Uint32Array(image.data.buffer, image.data.byteOffset, w * h);
  const data = new Uint8ClampedArray(w * h * 4);
  const target = new Uint32Array(data.buffer);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 2: // mirrored horizontally
          sx = w - 1 - x;
          sy = y;
          break;
        case 3: // rotated 180°
          sx = w - 1 - x;
          sy = h - 1 - y;
          break;
        case 4: // mirrored vertically
          sx = x;
          sy = h - 1 - y;
          break;
        case 5: // transposed
          sx = y;
          sy = x;
          break;
        case 6: // needs a 90° clockwise turn
          sx = y;
          sy = h - 1 - x;
          break;
        case 7: // transversed
          sx = w - 1 - y;
          sy = h - 1 - x;
          break;
        default: // 8: needs a 90° counter-clockwise turn
          sx = w - 1 - y;
          sy = x;
      }
      target[y * width + x] = source[sy * w + sx];
    }
  }
  return { data, width, height };
}
