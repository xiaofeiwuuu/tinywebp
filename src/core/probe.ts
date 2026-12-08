import { TinyWebpError } from './errors.js';
import type { ImageInfo } from './types.js';

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

const uint24 = (bytes: Uint8Array, offset: number): number =>
  bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);

const invalid = (what: string): TinyWebpError =>
  new TinyWebpError('INVALID_IMAGE', `Corrupt or truncated ${what} file`);

function probePng(bytes: Uint8Array, view: DataView): ImageInfo {
  if (bytes.length < 33 || ascii(bytes, 12, 4) !== 'IHDR') throw invalid('PNG');
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  // An APNG declares itself with an `acTL` chunk before the first `IDAT`.
  let animated = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    if (type === 'acTL') animated = true;
    if (type === 'acTL' || type === 'IDAT' || type === 'IEND') break;
    offset += 12 + length;
  }
  return { format: 'png', width, height, animated };
}

function probeJpeg(bytes: Uint8Array, view: DataView): ImageInfo {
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
      if (offset + 9 > bytes.length) break;
      return {
        format: 'jpeg',
        width: view.getUint16(offset + 7),
        height: view.getUint16(offset + 5),
        animated: false,
      };
    }
    if (marker === 0xd9 || marker === 0xda) break;
    offset += 2 + view.getUint16(offset + 2);
  }
  throw invalid('JPEG');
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

/** Identifies the container and reads its dimensions without decoding pixels. */
export function probeBytes(bytes: Uint8Array): ImageInfo {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 8 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    return probePng(bytes, view);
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
