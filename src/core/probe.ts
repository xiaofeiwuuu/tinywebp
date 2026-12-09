import { TinyWebpError } from './errors.js';
import type { ImageInfo } from './types.js';

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

const uint24 = (bytes: Uint8Array, offset: number): number =>
  bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);

const invalid = (what: string): TinyWebpError =>
  new TinyWebpError('INVALID_IMAGE', `Corrupt or truncated ${what} file`);

function probePng(bytes: Uint8Array, view: DataView, complete: boolean): ImageInfo {
  if (bytes.length < 33 || ascii(bytes, 12, 4) !== 'IHDR') throw invalid('PNG');
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  // An APNG declares itself with an `acTL` chunk before the first `IDAT`.
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    if (type === 'acTL') return { format: 'png', width, height, animated: true };
    if (type === 'IDAT' || type === 'IEND')
      return { format: 'png', width, height, animated: false };
    offset += 12 + length;
  }
  // Ran out of bytes before the image data: with only the head of a file in
  // hand that says nothing, and the caller must come back with more.
  if (!complete) throw invalid('PNG');
  return { format: 'png', width, height, animated: false };
}

interface JpegFrame {
  width: number;
  height: number;
  /** Colour components: 1 grey, 3 YCbCr / RGB, 4 CMYK / YCCK. */
  components: number;
}

function jpegFrame(bytes: Uint8Array, view: DataView): JpegFrame {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) throw invalid('JPEG');
    const marker = bytes[offset + 1];
    // Padding bytes and standalone markers carry no length field.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      if (offset + 10 > bytes.length) break;
      return {
        width: view.getUint16(offset + 7),
        height: view.getUint16(offset + 5),
        components: bytes[offset + 9],
      };
    }
    if (marker === 0xd9 || marker === 0xda) break;
    offset += 2 + view.getUint16(offset + 2);
  }
  throw invalid('JPEG');
}

function probeJpeg(bytes: Uint8Array, view: DataView): ImageInfo {
  const { width, height } = jpegFrame(bytes, view);
  return { format: 'jpeg', width, height, animated: false };
}

/** Number of colour components of a JPEG that {@link probeBytes} accepted. */
export function jpegComponents(bytes: Uint8Array): number {
  return jpegFrame(bytes, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    .components;
}

function probeWebp(bytes: Uint8Array, view: DataView): ImageInfo {
  if (bytes.length < 30) throw invalid('WebP');
  const chunk = ascii(bytes, 12, 4);
  if (chunk === 'VP8X') {
    return {
      format: 'webp',
      width: 1 + uint24(bytes, 24),
      height: 1 + uint24(bytes, 27),
      animated: (bytes[20] & 0x02) !== 0,
    };
  }
  if (chunk === 'VP8 ') {
    return {
      format: 'webp',
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
      animated: false,
    };
  }
  if (chunk === 'VP8L') {
    const bits = view.getUint32(21, true);
    return {
      format: 'webp',
      width: 1 + (bits & 0x3fff),
      height: 1 + ((bits >>> 14) & 0x3fff),
      animated: false,
    };
  }
  throw invalid('WebP');
}

/** PNG properties that decide how the pixels must be handled. */
export interface PngDetails {
  /** Bits per sample: 1, 2, 4, 8 or 16. */
  bitDepth: number;
  /** EXIF orientation from an `eXIf` chunk, 1 (upright) when absent. */
  orientation: number;
}

/** Reads the orientation tag (0x0112) from a TIFF-structured EXIF block. */
function exifOrientation(view: DataView, start: number, length: number): number {
  if (length < 14) return 1;
  const order = view.getUint16(start);
  if (order !== 0x4949 && order !== 0x4d4d) return 1;
  const little = order === 0x4949;
  const directory = start + view.getUint32(start + 4, little);
  if (directory + 2 > start + length) return 1;
  const entries = view.getUint16(directory, little);
  for (let n = 0; n < entries; n++) {
    const entry = directory + 2 + n * 12;
    if (entry + 12 > start + length) break;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    const value = view.getUint16(entry + 8, little);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** Reads {@link PngDetails} from a PNG file that {@link probeBytes} accepted. */
export function pngDetails(bytes: Uint8Array): PngDetails {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let orientation = 1;
  let offset = 8;
  // `eXIf` may sit on either side of the image data, so walk every chunk.
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    if (type === 'IEND') break;
    if (type === 'eXIf' && offset + 8 + length <= bytes.length) {
      orientation = exifOrientation(view, offset + 8, length);
      break;
    }
    offset += 12 + length;
  }
  return { bitDepth: bytes[24], orientation };
}

/**
 * Identifies the container and reads its dimensions without decoding pixels.
 *
 * Pass `complete = false` when `bytes` is only the head of a file: an answer
 * that the missing part could change is then refused with `INVALID_IMAGE`,
 * exactly as a truncated file would be, instead of being guessed.
 */
export function probeBytes(bytes: Uint8Array, complete = true): ImageInfo {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 8 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    return probePng(bytes, view, complete);
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return probeJpeg(bytes, view);
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return probeWebp(bytes, view);
  }

  let detected = 'unknown';
  if (bytes.length >= 12) {
    if (ascii(bytes, 0, 3) === 'GIF') detected = 'GIF';
    else if (ascii(bytes, 4, 4) === 'ftyp') detected = `ISO-BMFF (${ascii(bytes, 8, 4).trim()})`;
    else if (ascii(bytes, 0, 2) === 'BM') detected = 'BMP';
  }
  throw new TinyWebpError(
    'UNSUPPORTED_FORMAT',
    `Unsupported input format: ${detected}. Supported inputs are PNG, JPEG and WebP.`,
  );
}
