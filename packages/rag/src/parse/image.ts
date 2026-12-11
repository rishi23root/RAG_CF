/** The longest side, in pixels, of an image sent to OCR. */
export const OCR_MAX_SIDE = 1600;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * Flattens RGBA over white and area-averages it to `width` x `height`, as PNG scanlines: one
 * filter byte (none) and then RGB per row.
 */
function scanlines(
  rgba: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): Uint8Array<ArrayBuffer> {
  const stride = 1 + width * 3;
  const out = new Uint8Array(stride * height);
  const scaleX = sourceWidth / width;
  const scaleY = sourceHeight / height;
  const sums = new Float64Array(width * 3);

  for (let y = 0; y < height; y += 1) {
    sums.fill(0);
    const top = y * scaleY;
    const bottom = (y + 1) * scaleY;
    for (let sy = Math.floor(top); sy < Math.min(sourceHeight, Math.ceil(bottom)); sy += 1) {
      const rowWeight = Math.min(bottom, sy + 1) - Math.max(top, sy);
      for (let x = 0; x < width; x += 1) {
        const left = x * scaleX;
        const right = (x + 1) * scaleX;
        for (let sx = Math.floor(left); sx < Math.min(sourceWidth, Math.ceil(right)); sx += 1) {
          const weight = rowWeight * (Math.min(right, sx + 1) - Math.max(left, sx));
          const at = (sy * sourceWidth + sx) * 4;
          const alpha = rgba[at + 3]! / 255;
          for (let channel = 0; channel < 3; channel += 1) {
            const value = rgba[at + channel]! * alpha + 255 * (1 - alpha);
            sums[x * 3 + channel]! += value * weight;
          }
        }
      }
    }
    for (let i = 0; i < sums.length; i += 1) out[y * stride + 1 + i] = Math.round(sums[i]! / (scaleX * scaleY));
  }
  return out;
}

/** Encodes RGBA pixels as an RGB PNG whose longest side is at most `OCR_MAX_SIDE`. */
export async function preparePng(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const scale = Math.min(1, OCR_MAX_SIDE / Math.max(width, height));
  const outWidth = Math.max(1, Math.round(width * scale));
  const outHeight = Math.max(1, Math.round(height * scale));
  const raw = scanlines(rgba, width, height, outWidth, outHeight);
  const deflated = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
  const compressed = new Uint8Array(await new Response(deflated).arrayBuffer());

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, outWidth);
  view.setUint32(4, outHeight);
  header.set([8, 2], 8); // 8 bits per channel, RGB

  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    png.set(part, at);
    at += part.length;
  }
  return png;
}
