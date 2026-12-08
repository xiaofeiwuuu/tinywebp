import { beforeAll, describe, expect, it } from 'vitest';

import { TinyWebpError } from '../src/core/errors.js';
import { compress, probe } from '../src/node/index.js';
import {
  codecs,
  countColors,
  flatColors,
  hardForPalette,
  photoLike,
  toJpeg,
  toLosslessWebp,
  toPng,
  toWebp,
  withAlphaRamp,
  withAnimationChunk,
  withExifOrientation,
} from './helpers.js';

const WIDTH = 320;
const HEIGHT = 240;

let photoPng: Uint8Array;
let photoJpeg: Uint8Array;
let photoWebp: Uint8Array;
let flatPng: Uint8Array;

beforeAll(async () => {
  const photo = photoLike(WIDTH, HEIGHT);
  photoPng = await toPng(photo);
  photoJpeg = await toJpeg(photo, 98);
  photoWebp = await toWebp(photo, 98);
  flatPng = await toPng(flatColors(WIDTH, HEIGHT));
});

const rejectsWith = async (promise: Promise<unknown>, code: string): Promise<void> => {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TinyWebpError);
  expect((error as TinyWebpError).code).toBe(code);
};

describe('probe', () => {
  it('reads format and dimensions of every supported container', async () => {
    const expected = { width: WIDTH, height: HEIGHT, animated: false };
    expect(await probe(photoPng)).toEqual({ format: 'png', ...expected });
    expect(await probe(photoJpeg)).toEqual({ format: 'jpeg', ...expected });
    expect(await probe(photoWebp)).toEqual({ format: 'webp', ...expected });
    const losslessWebp = await toLosslessWebp(photoLike(WIDTH, HEIGHT));
    expect(await probe(losslessWebp)).toEqual({ format: 'webp', ...expected });
  });

  it('accepts ArrayBuffer and Blob inputs', async () => {
    const buffer = photoPng.slice().buffer;
    expect((await probe(buffer)).format).toBe('png');
    expect((await probe(new Blob([buffer]))).format).toBe('png');
  });

  it('names the format it refuses', async () => {
    const gif = new TextEncoder().encode('GIF89a' + '\0'.repeat(20));
    await expect(probe(gif)).rejects.toThrow(/GIF/);
    await rejectsWith(probe(gif), 'UNSUPPORTED_FORMAT');
  });

  it('rejects truncated files', async () => {
    await rejectsWith(probe(photoPng.subarray(0, 20)), 'INVALID_IMAGE');
    await rejectsWith(probe(photoJpeg.subarray(0, 4)), 'INVALID_IMAGE');
  });
});

describe('compress: PNG', () => {
  it('quantizes a many-colour PNG to a palette and shrinks it', async () => {
    const result = await compress(photoPng);
    expect(result.format).toBe('png');
    expect(result.optimized).toBe(true);
    expect(result.lossless).toBe(false);
    expect(result.size).toBeLessThan(result.originalSize * 0.6);
    expect(result.ratio).toBeCloseTo(result.size / result.originalSize);
    const decoded = await codecs.decodePng(result.data);
    expect([decoded.width, decoded.height]).toEqual([WIDTH, HEIGHT]);
    expect(countColors(decoded)).toBeLessThanOrEqual(256);
  });

  it('falls back to lossless when a palette would visibly degrade the image', async () => {
    const source = hardForPalette(160, 160);
    const webp = await toLosslessWebp(source);
    const result = await compress(webp, { format: 'png' });
    expect(result.lossless).toBe(true);
    expect((await codecs.decodePng(result.data)).data).toEqual(source.data);
    // ...but an explicit palette size is always honoured.
    const forced = await compress(webp, { format: 'png', colors: 64 });
    expect(forced.lossless).toBe(false);
    expect(countColors(await codecs.decodePng(forced.data))).toBeLessThanOrEqual(64);
  });

  it('dithers only on request', async () => {
    const plain = await compress(photoPng, { colors: 16 });
    const explicitOff = await compress(photoPng, { colors: 16, dither: false });
    const dithered = await compress(photoPng, { colors: 16, dither: true });
    expect(plain.data).toEqual(explicitOff.data);
    expect(dithered.data).not.toEqual(plain.data);
    expect(countColors(await codecs.decodePng(dithered.data))).toBeLessThanOrEqual(16);
  });

  it('honours the `colors` limit', async () => {
    const result = await compress(photoPng, { colors: 16 });
    expect(countColors(await codecs.decodePng(result.data))).toBeLessThanOrEqual(16);
  });

  it('keeps an image that already fits the palette pixel-exact', async () => {
    const source = flatColors(WIDTH, HEIGHT);
    const bloated = await toLosslessWebp(source);
    const result = await compress(bloated, { format: 'png' });
    expect(result.lossless).toBe(true);
    expect((await codecs.decodePng(result.data)).data).toEqual(source.data);
  });

  it('is pixel-exact when `lossless` is set', async () => {
    const result = await compress(photoWebp, { format: 'png', lossless: true });
    expect(result.lossless).toBe(true);
    const expected = await codecs.decodeWebp(photoWebp);
    expect((await codecs.decodePng(result.data)).data).toEqual(expected.data);
  });

  it('keeps the colour of fully transparent pixels when lossless', async () => {
    const source = photoLike(16, 16);
    for (let i = 3; i < source.data.length; i += 8) source.data[i] = 0;
    const png = await toPng(source);
    const viaPng = await compress(
      await compress(png, { format: 'webp', lossless: true }).then((r) => r.data),
      { format: 'png', lossless: true },
    );
    expect((await codecs.decodePng(viaPng.data)).data).toEqual(source.data);
    const direct = await compress(png, { lossless: true });
    expect((await codecs.decodePng(direct.data)).data).toEqual(source.data);
  });

  it('returns the original bytes when it cannot do better', async () => {
    const best = (await compress(flatPng, { lossless: true })).data;
    const result = await compress(best, { lossless: true });
    expect(result.optimized).toBe(false);
    expect(result.data).toBe(best);
    expect(result.size).toBe(best.byteLength);
    expect(result.ratio).toBe(1);
  });

  it('preserves transparency', async () => {
    const source = withAlphaRamp(photoLike(64, 64));
    const result = await compress(await toPng(source));
    const decoded = await codecs.decodePng(result.data);
    expect(decoded.data[3]).toBe(0);
    expect(decoded.data[63 * 4 + 3]).toBe(255);
    const middle = decoded.data[32 * 4 + 3];
    expect(Math.abs(middle - source.data[32 * 4 + 3])).toBeLessThan(24);
  });
});

describe('compress: JPEG and WebP', () => {
  it('searches a JPEG quality inside the allowed range', async () => {
    const result = await compress(photoJpeg);
    expect(result.format).toBe('jpeg');
    expect(result.extension).toBe('jpg');
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.quality).toBeGreaterThanOrEqual(60);
    expect(result.quality).toBeLessThanOrEqual(95);
    expect(result.size).toBeLessThan(result.originalSize);
  });

  it('asks for more quality when the SSIM target is stricter', async () => {
    const loose = await compress(photoJpeg, { targetSsim: 0.9 });
    const strict = await compress(photoJpeg, { targetSsim: 0.99 });
    expect(strict.quality!).toBeGreaterThan(loose.quality!);
    expect(strict.size).toBeGreaterThan(loose.size);
  });

  it('uses an explicit quality as given', async () => {
    const result = await compress(photoJpeg, { quality: 70 });
    expect(result.quality).toBe(70);
  });

  it('converts between formats', async () => {
    const result = await compress(photoPng, { format: 'webp' });
    expect(result.format).toBe('webp');
    expect(result.originalFormat).toBe('png');
    expect(result.optimized).toBe(true);
    expect((await probe(result.data)).format).toBe('webp');
  });

  it('round-trips lossless WebP exactly', async () => {
    const source = photoLike(WIDTH, HEIGHT);
    const result = await compress(photoPng, { format: 'webp', lossless: true });
    expect(result.lossless).toBe(true);
    expect((await codecs.decodeWebp(result.data)).data).toEqual(source.data);
  });

  it('flattens transparency onto the background for JPEG', async () => {
    const transparent = new Uint8ClampedArray(32 * 32 * 4);
    const png = await toPng({ data: transparent, width: 32, height: 32 });
    const onWhite = await codecs.decodeJpeg((await compress(png, { format: 'jpeg' })).data);
    expect(onWhite.data[0]).toBeGreaterThan(250);
    const onRed = await codecs.decodeJpeg(
      (await compress(png, { format: 'jpeg', background: [255, 0, 0] })).data,
    );
    expect(onRed.data[0]).toBeGreaterThan(240);
    expect(onRed.data[1]).toBeLessThan(15);
  });

  it('applies EXIF orientation before stripping metadata', async () => {
    const rotated = withExifOrientation(photoJpeg, 6);
    const result = await compress(rotated);
    expect([result.width, result.height]).toEqual([HEIGHT, WIDTH]);
  });
});

describe('compress: effort', () => {
  it('trades size for speed without changing the chosen quality much', async () => {
    const fast = await compress(photoJpeg, { effort: 'fast' });
    const balanced = await compress(photoJpeg);
    const best = await compress(photoJpeg, { effort: 'best' });
    expect(Math.abs(fast.quality! - balanced.quality!)).toBeLessThanOrEqual(2);
    expect(Math.abs(best.quality! - balanced.quality!)).toBeLessThanOrEqual(2);
    expect(await probe(fast.data)).toMatchObject({ format: 'jpeg', width: WIDTH, height: HEIGHT });
  });

  it('applies to every output format', async () => {
    for (const format of ['png', 'jpeg', 'webp'] as const) {
      for (const effort of ['fast', 'best'] as const) {
        const result = await compress(photoPng, { format, effort });
        const decoded = await probe(result.data);
        expect(decoded).toMatchObject({ format, width: WIDTH, height: HEIGHT });
      }
    }
  });

  it('writes a plain baseline JPEG when fast', async () => {
    const hasMarker = (bytes: Uint8Array, marker: number): boolean =>
      bytes.some((byte, i) => byte === 0xff && bytes[i + 1] === marker);
    const fast = await compress(photoJpeg, { effort: 'fast' });
    const balanced = await compress(photoJpeg);
    expect(hasMarker(fast.data, 0xc0)).toBe(true); // SOF0: baseline
    expect(hasMarker(balanced.data, 0xc2)).toBe(true); // SOF2: progressive
  });

  it('gives the same file whether or not the search could reuse a trial', async () => {
    // Small images are searched whole, so the WebP search hands back its
    // winning trial instead of encoding again; the bytes must be identical.
    const auto = await compress(photoPng, { format: 'webp' });
    const fixed = await compress(photoPng, { format: 'webp', quality: auto.quality! });
    expect(auto.data).toEqual(fixed.data);
    const autoJpeg = await compress(photoPng, { format: 'jpeg', effort: 'fast' });
    const fixedJpeg = await compress(photoPng, {
      format: 'jpeg',
      effort: 'fast',
      quality: autoJpeg.quality!,
    });
    expect(autoJpeg.data).toEqual(fixedJpeg.data);
  });

  it('rejects unknown levels', async () => {
    await rejectsWith(compress(photoPng, { effort: 'turbo' as 'fast' }), 'INVALID_OPTIONS');
  });
});

describe('compress: resizing', () => {
  it('fits within maxWidth / maxHeight keeping aspect ratio', async () => {
    const byWidth = await compress(photoPng, { maxWidth: 160 });
    expect([byWidth.width, byWidth.height]).toEqual([160, 120]);
    const byHeight = await compress(photoJpeg, { maxHeight: 60, maxWidth: 1000 });
    expect([byHeight.width, byHeight.height]).toEqual([80, 60]);
    expect(await probe(byHeight.data)).toMatchObject({ width: 80, height: 60 });
  });

  it('applies the limits to the upright image, not the stored one', async () => {
    // Stored 320×240 with a 90° EXIF rotation: displayed as 240×320.
    const portrait = withExifOrientation(photoJpeg, 6);
    const limited = await compress(portrait, { maxHeight: 160 });
    expect([limited.width, limited.height]).toEqual([120, 160]);
    // 240 px wide already fits: no resize, so the size check still applies.
    const untouched = await compress(portrait, { maxWidth: 300, quality: 100 });
    expect([untouched.width, untouched.height]).toEqual([240, 320]);
    expect(untouched.optimized).toBe(false);
    expect(untouched.data).toBe(portrait);
  });

  it('hits the exact target size for large reductions', async () => {
    const big = await toJpeg(photoLike(1203, 901), 90);
    const result = await compress(big, { maxWidth: 100 });
    expect([result.width, result.height]).toEqual([100, 75]);
    expect(await probe(result.data)).toMatchObject({ width: 100, height: 75 });
  });

  it('never upscales', async () => {
    const result = await compress(photoPng, { maxWidth: 4000 });
    expect([result.width, result.height]).toEqual([WIDTH, HEIGHT]);
  });
});

describe('compress: guards', () => {
  it('rejects invalid options', async () => {
    await rejectsWith(compress(photoPng, { quality: 0 }), 'INVALID_OPTIONS');
    await rejectsWith(compress(photoPng, { colors: 1 }), 'INVALID_OPTIONS');
    await rejectsWith(compress(photoPng, { targetSsim: 1.5 }), 'INVALID_OPTIONS');
    await rejectsWith(compress(photoPng, { maxWidth: 0 }), 'INVALID_OPTIONS');
    await rejectsWith(compress(photoPng, { format: 'jpeg', lossless: true }), 'INVALID_OPTIONS');
    await rejectsWith(compress(photoPng, { format: 'gif' as 'png' }), 'INVALID_OPTIONS');
    await rejectsWith(compress('nope' as unknown as Uint8Array), 'INVALID_OPTIONS');
  });

  it('rejects images above maxPixels without decoding them', async () => {
    await rejectsWith(compress(photoPng, { maxPixels: WIDTH * HEIGHT - 1 }), 'IMAGE_TOO_LARGE');
  });

  it('rejects animated images', async () => {
    await rejectsWith(compress(withAnimationChunk(photoPng)), 'UNSUPPORTED_ANIMATION');
  });

  it('reports undecodable pixel data as INVALID_IMAGE', async () => {
    const corrupt = photoPng.slice();
    corrupt.fill(0, 40);
    await rejectsWith(compress(corrupt), 'INVALID_IMAGE');
  });

  it('reports a corrupt PNG as INVALID_IMAGE on the lossless path too', async () => {
    const corrupt = photoPng.slice();
    corrupt.fill(0, 40);
    await rejectsWith(compress(corrupt, { lossless: true }), 'INVALID_IMAGE');
  });

  it('rejects option values that merely look valid', async () => {
    await rejectsWith(compress(photoPng, { format: 'constructor' as 'png' }), 'INVALID_OPTIONS');
    const badBackground = [255, Number.NaN, 0] as const;
    await rejectsWith(
      compress(photoPng, { format: 'jpeg', background: badBackground }),
      'INVALID_OPTIONS',
    );
  });

  it('handles images only a few pixels thin', async () => {
    const strip = photoLike(6000, 2);
    const png = await toPng(strip);
    const jpeg = await compress(png, { format: 'jpeg', targetSsim: 0 });
    expect(jpeg.quality).toBe(60);
    expect((await compress(png)).format).toBe('png');
  });

  it('stops when the signal is already aborted', async () => {
    await rejectsWith(compress(photoPng, { signal: AbortSignal.abort() }), 'ABORTED');
  });
});

describe('probe: WebP edge cases', () => {
  it('reads a VP8X header that ends right after the canvas size', async () => {
    const header = new Uint8Array(30);
    header.set(new TextEncoder().encode('RIFF'), 0);
    header.set(new TextEncoder().encode('WEBPVP8X'), 8);
    header.set([0x3f, 0x01, 0x00], 24); // width - 1 = 319
    header.set([0xef, 0x00, 0x00], 27); // height - 1 = 239
    expect(await probe(header)).toEqual({
      format: 'webp',
      width: 320,
      height: 240,
      animated: false,
    });
    await rejectsWith(probe(header.subarray(0, 29)), 'INVALID_IMAGE');
  });
});
