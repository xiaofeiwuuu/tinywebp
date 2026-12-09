import { createCodecs } from '../src/core/codecs.js';
import type { RawImage } from '../src/core/types.js';
import { nodePlatform } from '../src/node/platform.js';

export const codecs = createCodecs(nodePlatform);

/** Encodes pixels as a byte-exact PNG fixture. */
export const toPng = (image: RawImage): Promise<Uint8Array> =>
  codecs.encodePng(image, { exact: true, level: 2 });

export const toJpeg = (image: RawImage, quality: number): Promise<Uint8Array> =>
  codecs.encodeJpeg(image, { quality, mode: 'progressive', thorough: false });

export const toWebp = (image: RawImage, quality: number): Promise<Uint8Array> =>
  codecs.encodeWebp(image, { quality, lossless: false, method: 4 });

export const toLosslessWebp = (image: RawImage): Promise<Uint8Array> =>
  codecs.encodeWebp(image, { quality: 100, lossless: true, method: 4 });

/** Deterministic pseudo-random generator so fixtures are stable across runs. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Soft gradients plus light grain: thousands of colours, like a photograph. */
export function photoLike(width: number, height: number): RawImage {
  const random = mulberry32(1);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const grain = (random() - 0.5) * 6;
      data[i] = 90 + (x / width) * 70 + grain;
      data[i + 1] = 110 + (y / height) * 70 + grain;
      data[i + 2] = 140 + 35 * Math.sin((x + y) / 20) + grain;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

/** Full-range gradients under heavy grain: more than a 256-colour palette can carry. */
export function hardForPalette(width: number, height: number): RawImage {
  const random = mulberry32(2);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const grain = (random() - 0.5) * 24;
      data[i] = (x / width) * 255 + grain;
      data[i + 1] = (y / height) * 255 + grain;
      data[i + 2] = 128 + 100 * Math.sin((x + y) / 20) + grain;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

/** A handful of flat colours, like a UI screenshot or an icon. */
export function flatColors(width: number, height: number): RawImage {
  const palette = [
    [19, 20, 22],
    [23, 23, 23],
    [240, 80, 60],
    [250, 250, 250],
  ] as const;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = palette[(Math.floor(x / 16) + Math.floor(y / 16)) % palette.length];
      data.set([...color, 255], (y * width + x) * 4);
    }
  }
  return { data, width, height };
}

/** `photoLike` with a horizontal alpha ramp from transparent to opaque. */
export function withAlphaRamp(image: RawImage): RawImage {
  const data = new Uint8ClampedArray(image.data);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      data[(y * image.width + x) * 4 + 3] = (x / (image.width - 1)) * 255;
    }
  }
  return { data, width: image.width, height: image.height };
}

export function countColors(image: RawImage): number {
  const { data } = image;
  return new Set(new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2)).size;
}

/** Inserts an EXIF APP1 segment carrying only the orientation tag after the SOI marker. */
export function withExifOrientation(jpeg: Uint8Array, orientation: number): Uint8Array {
  // prettier-ignore
  const app1 = new Uint8Array([
    0xff, 0xe1, 0x00, 0x22,                         // APP1, length 34
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,             // "Exif\0\0"
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF, IFD0 at 8
    0x00, 0x01,                                     // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, // Orientation, SHORT, count 1
    0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,                         // no next IFD
  ]);
  const out = new Uint8Array(jpeg.length + app1.length);
  out.set(jpeg.subarray(0, 2));
  out.set(app1, 2);
  out.set(jpeg.subarray(2), 2 + app1.length);
  return out;
}

/** Inserts an (empty) `acTL` chunk after IHDR, which is what marks a PNG as animated. */
export function withAnimationChunk(png: Uint8Array): Uint8Array {
  const chunk = new Uint8Array([0, 0, 0, 0, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 0]);
  const out = new Uint8Array(png.length + chunk.length);
  out.set(png.subarray(0, 33));
  out.set(chunk, 33);
  out.set(png.subarray(33), 33 + chunk.length);
  return out;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(Buffer.from(type, 'latin1'), 4);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** Inserts a chunk right after IHDR. */
export function withPngChunk(png: Uint8Array, type: string, body: Uint8Array): Uint8Array {
  const chunk = pngChunk(type, body);
  const out = new Uint8Array(png.length + chunk.length);
  out.set(png.subarray(0, 33));
  out.set(chunk, 33);
  out.set(png.subarray(33), 33 + chunk.length);
  return out;
}

/** Inserts an `eXIf` chunk carrying only the orientation tag. */
export function withPngOrientation(png: Uint8Array, orientation: number): Uint8Array {
  // prettier-ignore
  const exif = new Uint8Array([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF, IFD0 at 8
    0x00, 0x01,                                     // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, // Orientation, SHORT, count 1
    0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,                         // no next IFD
  ]);
  return withPngChunk(png, 'eXIf', exif);
}

/** A 16-bit-per-sample RGB PNG whose samples use the low byte too. */
export async function png16(width: number, height: number): Promise<Uint8Array> {
  const { deflateSync } = await import('node:zlib');
  const stride = 1 + width * 6;
  const raw = new Uint8Array(height * stride);
  const view = new DataView(raw.buffer);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = y * stride + 1 + x * 6;
      view.setUint16(o, (x * 731 + y * 17) & 0xffff);
      view.setUint16(o + 2, (y * 1093 + 77) & 0xffff);
      view.setUint16(o + 4, (x * y * 7 + 5) & 0xffff);
    }
  }
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 16; // bit depth
  header[9] = 2; // colour type: RGB
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  return Buffer.concat(parts);
}

/** Builds an image from a per-pixel function returning [r, g, b, a]. */
export function paint(
  width: number,
  height: number,
  pixel: (x: number, y: number) => readonly [number, number, number, number],
): RawImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { data, width, height };
}

export { mulberry32 };
