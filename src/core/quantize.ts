import type { RawImage } from './types.js';

/**
 * Palette quantizer for lossy PNG output.
 *
 * Colours are clustered in premultiplied-alpha space so that the RGB of
 * near-transparent pixels carries little weight:
 *   1. build a histogram of distinct colours, dropping low bits only when an
 *      image has too many of them (flat UI colours a few levels apart must
 *      stay distinct, so precision is never reduced up front),
 *   2. variance-based median cut over the histogram entries,
 *   3. a few k-means passes to settle the centroids, then snap each centroid
 *      onto the colour that dominates its cluster so flat areas stay exact,
 *   4. remap, optionally with serpentine Floyd–Steinberg error diffusion.
 */

export interface QuantizeOptions {
  /** Palette size, 2–256. */
  maxColors: number;
  /** Error-diffusion strength, 0 (off) – 1 (full Floyd–Steinberg). */
  dither: number;
}

export interface QuantizeResult {
  image: RawImage;
  /** Number of palette entries actually used. */
  colors: number;
}

const KMEANS_PASSES = 3;
/** Channel weights (R, G, B, A) applied to squared distances. */
const WEIGHTS = [0.6, 1.0, 0.45, 1.0] as const;
/** Histogram entries allowed before colour precision is reduced by one bit. */
const MAX_HISTOGRAM_ENTRIES = 1 << 15;
const HASH_BITS = 19;
/** Alpha below this is treated as fully transparent. */
const TRANSPARENT_BELOW = 8;
/** Palette entries with alpha above this are rounded up to fully opaque. */
const OPAQUE_ABOVE = 247;
/** A centroid snaps to a single source colour holding this share of its cluster. */
const SNAP_SHARE = 0.5;
/** Squared per-pixel error (summed over channels) too small to be worth diffusing. */
const DITHER_NOISE_FLOOR = 12;

const hash = (key: number): number => Math.imul(key, 0x9e3779b1) >>> (32 - HASH_BITS);

/** Packs a pixel into one integer; all fully transparent pixels share key 0. */
const pack = (r: number, g: number, b: number, a: number): number =>
  a < TRANSPARENT_BELOW ? 0 : ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;

/**
 * Histogram key of a pixel at reduced precision (`channelMask` keeps the high
 * bits of each channel).
 *
 * The alpha extremes keep buckets of their own at every precision: fully
 * transparent pixels share key 0, fully opaque ones keep alpha byte 255, and
 * translucent ones can collide with neither. Merging them with their
 * translucent neighbours would hide from the palette builder that the image
 * has exactly opaque or exactly transparent pixels to preserve.
 */
function bucketKey(r: number, g: number, b: number, a: number, channelMask: number): number {
  if (a < TRANSPARENT_BELOW) return 0;
  const rgb = ((b & channelMask) << 16) | ((g & channelMask) << 8) | (r & channelMask);
  // A translucent alpha is at most 254, so its masked value is never 255, and
  // `|| 1` keeps it off 0 (alpha byte 1 is otherwise unused: 1 < TRANSPARENT_BELOW).
  const alpha = a === 255 ? 255 : a & channelMask || 1;
  return ((alpha << 24) | rgb) >>> 0;
}

/** True when the image already fits in `limit` distinct RGBA values. */
export function hasAtMostColors(image: RawImage, limit: number): boolean {
  const { data } = image;
  const pixels = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
  const seen = new Set<number>();
  for (let i = 0; i < pixels.length; i++) {
    seen.add(pixels[i]);
    if (seen.size > limit) return false;
  }
  return true;
}

interface Histogram {
  /** Number of entries. */
  size: number;
  /** Pixel count per entry. */
  weight: Float64Array;
  /** Mean premultiplied colour per entry, 4 values each. */
  color: Float32Array;
}

/**
 * Counts distinct colours at `bits` of precision per channel. Returns
 * `undefined` when there are more than {@link MAX_HISTOGRAM_ENTRIES}.
 */
function tryBuildHistogram(data: Uint8ClampedArray, bits: number): Histogram | undefined {
  const channelMask = (0xff << (8 - bits)) & 0xff;
  const tableMask = (1 << HASH_BITS) - 1;
  const slots = new Int32Array(1 << HASH_BITS).fill(-1);
  const keys = new Uint32Array(MAX_HISTOGRAM_ENTRIES);
  const weight = new Float64Array(MAX_HISTOGRAM_ENTRIES);
  const sums = new Float64Array(MAX_HISTOGRAM_ENTRIES * 4);
  let size = 0;

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    const key = bucketKey(data[i], data[i + 1], data[i + 2], a, channelMask);
    let position = hash(key);
    let slot = slots[position];
    while (slot >= 0 && keys[slot] !== key) {
      position = (position + 1) & tableMask;
      slot = slots[position];
    }
    if (slot < 0) {
      if (size === MAX_HISTOGRAM_ENTRIES) return undefined;
      slot = size++;
      slots[position] = slot;
      keys[slot] = key;
    }
    weight[slot] += 1;
    if (a >= TRANSPARENT_BELOW) {
      const alpha = a / 255;
      const base = slot * 4;
      sums[base] += data[i] * alpha;
      sums[base + 1] += data[i + 1] * alpha;
      sums[base + 2] += data[i + 2] * alpha;
      sums[base + 3] += a;
    }
  }

  const color = new Float32Array(size * 4);
  for (let slot = 0; slot < size; slot++) {
    const count = weight[slot];
    for (let c = 0; c < 4; c++) color[slot * 4 + c] = sums[slot * 4 + c] / count;
  }
  return { size, weight: weight.subarray(0, size), color };
}

function buildHistogram(data: Uint8ClampedArray): Histogram {
  for (let bits = 8; bits > 1; bits--) {
    const histogram = tryBuildHistogram(data, bits);
    if (histogram) return histogram;
  }
  throw new Error('unreachable: a 1-bit histogram has at most 16 entries');
}

interface Box {
  start: number;
  end: number;
  /** Weighted squared error of the box around its mean. */
  error: number;
  /** Channel with the largest weighted variance. */
  axis: number;
  /** Weighted mean along `axis`. */
  pivot: number;
}

function measureBox(histogram: Histogram, order: Int32Array, start: number, end: number): Box {
  const { weight, color } = histogram;
  const sum = [0, 0, 0, 0];
  const sumSquares = [0, 0, 0, 0];
  let total = 0;
  for (let i = start; i < end; i++) {
    const slot = order[i];
    const w = weight[slot];
    total += w;
    for (let c = 0; c < 4; c++) {
      const value = color[slot * 4 + c];
      sum[c] += w * value;
      sumSquares[c] += w * value * value;
    }
  }
  let error = 0;
  let axis = 0;
  let axisVariance = -1;
  for (let c = 0; c < 4; c++) {
    const variance = (sumSquares[c] - (sum[c] * sum[c]) / total) * WEIGHTS[c];
    error += variance;
    if (variance > axisVariance) {
      axisVariance = variance;
      axis = c;
    }
  }
  return { start, end, error, axis, pivot: sum[axis] / total };
}

function medianCut(histogram: Histogram, maxColors: number): Float32Array {
  const { weight, color } = histogram;
  const order = new Int32Array(histogram.size);
  for (let i = 0; i < order.length; i++) order[i] = i;

  const boxes: Box[] = [measureBox(histogram, order, 0, order.length)];
  while (boxes.length < maxColors) {
    let worst = -1;
    let worstError = 1e-6;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      if (box.end - box.start > 1 && box.error > worstError) {
        worstError = box.error;
        worst = i;
      }
    }
    if (worst < 0) break;

    const box = boxes[worst];
    let lo = box.start;
    let hi = box.end - 1;
    while (lo <= hi) {
      if (color[order[lo] * 4 + box.axis] <= box.pivot) {
        lo++;
      } else {
        const swap = order[lo];
        order[lo] = order[hi];
        order[hi] = swap;
        hi--;
      }
    }
    // Every bucket landed on one side (all equal along the axis): unsplittable.
    if (lo === box.start || lo === box.end) {
      box.error = 0;
      continue;
    }
    boxes[worst] = measureBox(histogram, order, box.start, lo);
    boxes.push(measureBox(histogram, order, lo, box.end));
  }

  const palette = new Float32Array(boxes.length * 4);
  boxes.forEach((box, index) => {
    let total = 0;
    for (let i = box.start; i < box.end; i++) {
      const slot = order[i];
      const w = weight[slot];
      total += w;
      for (let c = 0; c < 4; c++) palette[index * 4 + c] += w * color[slot * 4 + c];
    }
    for (let c = 0; c < 4; c++) palette[index * 4 + c] /= total;
  });
  return palette;
}

function nearest(palette: Float32Array, r: number, g: number, b: number, a: number): number {
  let best = 0;
  let bestDistance = Infinity;
  for (let p = 0, index = 0; p < palette.length; p += 4, index++) {
    // Green carries the most weight, so it rules out most entries on its own.
    const dg = palette[p + 1] - g;
    let distance = dg * dg * WEIGHTS[1];
    if (distance >= bestDistance) continue;
    const dr = palette[p] - r;
    const db = palette[p + 2] - b;
    const da = palette[p + 3] - a;
    distance += dr * dr * WEIGHTS[0] + db * db * WEIGHTS[2] + da * da * WEIGHTS[3];
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}

function refine(histogram: Histogram, palette: Float32Array): void {
  const { size, weight, color } = histogram;
  const entries = palette.length / 4;
  const sums = new Float64Array(entries * 4);
  const totals = new Float64Array(entries);
  // Heaviest histogram entry assigned to each palette entry in the last pass.
  const heaviest = new Int32Array(entries);

  for (let pass = 0; pass < KMEANS_PASSES; pass++) {
    sums.fill(0);
    totals.fill(0);
    heaviest.fill(-1);
    for (let slot = 0; slot < size; slot++) {
      const base = slot * 4;
      const index = nearest(
        palette,
        color[base],
        color[base + 1],
        color[base + 2],
        color[base + 3],
      );
      const w = weight[slot];
      totals[index] += w;
      for (let c = 0; c < 4; c++) sums[index * 4 + c] += w * color[base + c];
      if (heaviest[index] < 0 || w > weight[heaviest[index]]) heaviest[index] = slot;
    }
    for (let index = 0; index < entries; index++) {
      if (totals[index] === 0) continue;
      for (let c = 0; c < 4; c++) palette[index * 4 + c] = sums[index * 4 + c] / totals[index];
    }
  }

  // A flat region reproduced one level off would be dithered into noise.
  for (let index = 0; index < entries; index++) {
    const slot = heaviest[index];
    if (slot < 0 || weight[slot] < totals[index] * SNAP_SHARE) continue;
    for (let c = 0; c < 4; c++) palette[index * 4 + c] = color[slot * 4 + c];
  }
}

/**
 * Makes nearly opaque palette entries fully opaque, so that opaque pixels
 * always have opaque entries to map to.
 */
function snapOpaque(palette: Float32Array): void {
  for (let p = 0; p < palette.length; p += 4) {
    const a = palette[p + 3];
    if (a <= OPAQUE_ABOVE || a === 255) continue;
    const scale = 255 / a;
    palette[p] *= scale;
    palette[p + 1] *= scale;
    palette[p + 2] *= scale;
    palette[p + 3] = 255;
  }
}

/**
 * Guarantees an opaque palette entry when the image has opaque pixels but
 * clustering produced none (a few opaque pixels among many translucent ones),
 * by turning the most opaque entry into the mean opaque colour.
 */
function reserveOpaque(histogram: Histogram, palette: Float32Array): void {
  for (let p = 3; p < palette.length; p += 4) if (palette[p] === 255) return;
  const { size, weight, color } = histogram;
  const sum = [0, 0, 0];
  let total = 0;
  for (let slot = 0; slot < size; slot++) {
    if (color[slot * 4 + 3] !== 255) continue;
    total += weight[slot];
    for (let c = 0; c < 3; c++) sum[c] += weight[slot] * color[slot * 4 + c];
  }
  if (total === 0) return;
  let index = 0;
  for (let p = 0; p < palette.length; p += 4)
    if (palette[p + 3] > palette[index * 4 + 3]) index = p / 4;
  palette.set([sum[0] / total, sum[1] / total, sum[2] / total, 255], index * 4);
}

/**
 * Guarantees an exactly transparent palette entry when the image needs one,
 * by clearing the least opaque entry. Returns its index, or -1.
 */
function reserveTransparent(histogram: Histogram, palette: Float32Array): number {
  const { size, color } = histogram;
  let needed = false;
  for (let slot = 0; slot < size && !needed; slot++) needed = color[slot * 4 + 3] === 0;
  if (!needed) return -1;
  // Take the least opaque entry, which is never the one `reserveOpaque` made.
  let index = 0;
  for (let p = 0; p < palette.length; p += 4)
    if (palette[p + 3] < palette[index * 4 + 3]) index = p / 4;
  palette.fill(0, index * 4, index * 4 + 4);
  return index;
}

/** Converts the premultiplied float palette to straight 8-bit RGBA. */
function toStraightPalette(palette: Float32Array): Uint8ClampedArray {
  const straight = new Uint8ClampedArray(palette.length);
  for (let p = 0; p < palette.length; p += 4) {
    const a = palette[p + 3];
    if (a < 0.5) continue;
    const scale = 255 / a;
    straight[p] = Math.round(palette[p] * scale);
    straight[p + 1] = Math.round(palette[p + 1] * scale);
    straight[p + 2] = Math.round(palette[p + 2] * scale);
    straight[p + 3] = Math.round(a);
  }
  return straight;
}

/**
 * Maps every pixel to its nearest palette entry.
 *
 * Alpha extremes are never approximated: fully transparent pixels map to the
 * reserved transparent entry, and fully opaque pixels only to opaque entries
 * (a slightly see-through "opaque" area is far more visible than a colour shift).
 */
function remap(
  image: RawImage,
  palette: Float32Array,
  transparentIndex: number,
  dither: number,
): QuantizeResult {
  const { data, width, height } = image;
  const straight = toStraightPalette(palette);
  const out = new Uint8ClampedArray(data.length);
  const used = new Uint8Array(palette.length / 4);

  // Opaque subset of the palette, with a map back to full-palette indices.
  const opaqueIndices: number[] = [];
  for (let index = 0; index < used.length; index++) {
    if (straight[index * 4 + 3] === 255) opaqueIndices.push(index);
  }
  const opaquePalette = new Float32Array(opaqueIndices.length * 4);
  opaqueIndices.forEach((index, i) => {
    opaquePalette.set(palette.subarray(index * 4, index * 4 + 4), i * 4);
  });

  // Direct-mapped cache of nearest-palette lookups, keyed by packed colour.
  const cacheKeys = new Uint32Array(1 << HASH_BITS);
  const cacheValues = new Int16Array(1 << HASH_BITS).fill(-1);

  const lookup = (r: number, g: number, b: number, a: number): number => {
    const key = pack(r, g, b, a);
    if (key === 0 && transparentIndex >= 0) return transparentIndex;
    const position = hash(key);
    if (cacheValues[position] >= 0 && cacheKeys[position] === key) return cacheValues[position];
    let index: number;
    if (a === 255 && opaqueIndices.length > 0) {
      index = opaqueIndices[nearest(opaquePalette, r, g, b, 255)];
    } else {
      const alpha = key === 0 ? 0 : a / 255;
      index = nearest(palette, r * alpha, g * alpha, b * alpha, key === 0 ? 0 : a);
    }
    cacheKeys[position] = key;
    cacheValues[position] = index;
    return index;
  };

  const write = (offset: number, index: number): void => {
    const p = index * 4;
    out[offset] = straight[p];
    out[offset + 1] = straight[p + 1];
    out[offset + 2] = straight[p + 2];
    out[offset + 3] = straight[p + 3];
    used[index] = 1;
  };

  if (dither <= 0) {
    for (let i = 0; i < data.length; i += 4) {
      write(i, lookup(data[i], data[i + 1], data[i + 2], data[i + 3]));
    }
  } else {
    // Two rows of diffused error, padded by one pixel on each side.
    const stride = (width + 2) * 4;
    let current = new Float32Array(stride);
    let next = new Float32Array(stride);
    const clamp = (value: number): number => (value < 0 ? 0 : value > 255 ? 255 : value);

    for (let y = 0; y < height; y++) {
      const forward = (y & 1) === 0;
      const step = forward ? 1 : -1;
      for (let n = 0, x = forward ? 0 : width - 1; n < width; n++, x += step) {
        const i = (y * width + x) * 4;
        const e = (x + 1) * 4;
        if (data[i + 3] < TRANSPARENT_BELOW) {
          write(i, lookup(0, 0, 0, 0));
          continue;
        }
        const r = clamp(data[i] + current[e]);
        const g = clamp(data[i + 1] + current[e + 1]);
        const b = clamp(data[i + 2] + current[e + 2]);
        // Opaque pixels stay opaque: diffused alpha error never applies to them.
        const a = data[i + 3] === 255 ? 255 : clamp(data[i + 3] + current[e + 3]);
        const index = lookup(Math.round(r), Math.round(g), Math.round(b), Math.round(a));
        write(i, index);

        const p = index * 4;
        const er = r - straight[p];
        const eg = g - straight[p + 1];
        const eb = b - straight[p + 2];
        const ea = a - straight[p + 3];
        if (er * er + eg * eg + eb * eb + ea * ea < DITHER_NOISE_FLOOR) continue;

        const ahead = e + step * 4;
        const behind = e - step * 4;
        for (let c = 0; c < 4; c++) {
          const error = (c === 0 ? er : c === 1 ? eg : c === 2 ? eb : ea) * dither;
          current[ahead + c] += error * (7 / 16);
          next[behind + c] += error * (3 / 16);
          next[e + c] += error * (5 / 16);
          next[ahead + c] += error * (1 / 16);
        }
      }
      const swap = current;
      current = next;
      next = swap;
      next.fill(0);
    }
  }

  let colors = 0;
  for (let i = 0; i < used.length; i++) colors += used[i];
  return { image: { data: out, width, height }, colors };
}

/** Reduces `image` to at most `maxColors` distinct RGBA values. */
export function quantize(image: RawImage, options: QuantizeOptions): QuantizeResult {
  const maxColors = Math.max(2, Math.min(256, Math.round(options.maxColors)));
  const histogram = buildHistogram(image.data);
  const palette = medianCut(histogram, maxColors);
  refine(histogram, palette);
  snapOpaque(palette);
  reserveOpaque(histogram, palette);
  const transparentIndex = reserveTransparent(histogram, palette);
  return remap(image, palette, transparentIndex, Math.max(0, Math.min(1, options.dither)));
}
