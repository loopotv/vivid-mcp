/**
 * Shrink a local product photo the API would refuse.
 *
 * The analysis rejects images over 15 MP or 15 MB (Photon-WASM on the Worker
 * crashes on bigger bitmaps — see image-dimensions.ts). Recent phones shoot
 * 12–48 MP: a 3468×4624 photo of a dress (16 MP) was refused on 10/12/2026
 * and the user had to resize it by hand. This runs on the user's machine,
 * before the upload, for vivid_analyze_product only (retouch and upscale want
 * every pixel).
 *
 * Pure JS (jpeg-js + pngjs): vivid-mcp runs under `npx` and inside VIVID Desk
 * (Electron, no asar), where a native module like sharp would need a build
 * per platform. Node only — imported by tools-local.ts, never by the Worker.
 *
 * JPEG and PNG are re-encoded as JPEG (quality 90, PNG alpha on white), with
 * the EXIF orientation applied to the pixels (the EXIF itself is dropped, so
 * a portrait phone photo stays upright). Other formats pass through.
 */
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { readImageDimensions } from './image-dimensions.js';

export const MAX_ANALYSIS_PIXELS = 15_000_000;
export const MAX_ANALYSIS_BYTES = 15 * 1024 * 1024;
/** Target after a resize: comfortably under the cap, still plenty of detail. */
const TARGET_PIXELS = 12_000_000;
const MAX_SIDE = 4096;

export interface FitResult {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  /** Present when the image was shrunk. */
  resized?: { from: [number, number]; to: [number, number] };
}

export function fitImageForAnalysis(bytes: Uint8Array, contentType: string, filename: string): FitResult {
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const dims = readImageDimensions(ab);
  if (!dims || (dims.format !== 'jpeg' && dims.format !== 'png')) return { bytes, contentType, filename };
  const tooMany = dims.width * dims.height > MAX_ANALYSIS_PIXELS;
  const tooHeavy = bytes.byteLength > MAX_ANALYSIS_BYTES;
  if (!tooMany && !tooHeavy) return { bytes, contentType, filename };

  // Decode to RGBA.
  let src: { width: number; height: number; data: Uint8Array };
  let orientation = 1;
  if (dims.format === 'jpeg') {
    src = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1536, maxResolutionInMP: 200 });
    orientation = exifOrientation(bytes);
  } else {
    const png = PNG.sync.read(Buffer.from(bytes));
    src = { width: png.width, height: png.height, data: new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.byteLength) };
  }

  // Output size: under TARGET_PIXELS and MAX_SIDE (only shrinks; a file too
  // heavy but not too big is just re-encoded at quality 90).
  const swap = orientation >= 5;
  const ow = swap ? src.height : src.width;
  const oh = swap ? src.width : src.height;
  const scale = Math.min(1, Math.sqrt(TARGET_PIXELS / (ow * oh)), MAX_SIDE / Math.max(ow, oh));
  const tw = Math.max(1, Math.round(ow * scale));
  const th = Math.max(1, Math.round(oh * scale));

  const out = resample(src, orientation, tw, th);
  const encoded = jpeg.encode({ data: out, width: tw, height: th }, 90).data;
  return {
    bytes: new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength),
    contentType: 'image/jpeg',
    filename: filename.replace(/\.(jpe?g|png)$/i, '') + '.jpg',
    resized: { from: [ow, oh], to: [tw, th] },
  };
}

/**
 * Area-average resample (good for downscaling by any factor) with the EXIF
 * orientation folded in: each output pixel averages the source box it covers,
 * mapped through the orientation. PNG alpha is composited on white.
 */
function resample(src: { width: number; height: number; data: Uint8Array }, orientation: number, tw: number, th: number): Uint8Array {
  const { width: sw, height: sh, data } = src;
  const swap = orientation >= 5;
  const ow = swap ? sh : sw; // oriented source size
  const oh = swap ? sw : sh;
  const fx = ow / tw;
  const fy = oh / th;
  const out = new Uint8Array(tw * th * 4);
  // oriented (x, y) → raw source index
  const at = (x: number, y: number): number => {
    let rx: number; let ry: number;
    switch (orientation) {
      case 2: rx = sw - 1 - x; ry = y; break;
      case 3: rx = sw - 1 - x; ry = sh - 1 - y; break;
      case 4: rx = x; ry = sh - 1 - y; break;
      case 5: rx = y; ry = x; break;
      case 6: rx = y; ry = sh - 1 - x; break;
      case 7: rx = sw - 1 - y; ry = sh - 1 - x; break;
      case 8: rx = sw - 1 - y; ry = x; break;
      default: rx = x; ry = y;
    }
    return (ry * sw + rx) * 4;
  };
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * fy);
    const y1 = Math.max(y0 + 1, Math.min(oh, Math.floor((ty + 1) * fy)));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * fx);
      const x1 = Math.max(x0 + 1, Math.min(ow, Math.floor((tx + 1) * fx)));
      let r = 0; let g = 0; let b = 0; let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = at(x, y);
          const a = data[i + 3]! / 255;
          r += data[i]! * a + 255 * (1 - a);
          g += data[i + 1]! * a + 255 * (1 - a);
          b += data[i + 2]! * a + 255 * (1 - a);
          n++;
        }
      }
      const o = (ty * tw + tx) * 4;
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = 255;
    }
  }
  return out;
}

/** EXIF Orientation (tag 0x0112) of a JPEG, 1 when absent or unreadable. */
export function exifOrientation(bytes: Uint8Array): number {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 2;
  while (p + 4 <= v.byteLength) {
    if (v.getUint8(p) !== 0xff) return 1;
    const marker = v.getUint8(p + 1);
    if (marker === 0xda || marker === 0xd9) return 1; // image data: no EXIF before it
    const len = v.getUint16(p + 2);
    if (marker === 0xe1 && p + 10 <= v.byteLength && v.getUint32(p + 4) === 0x45786966 /* "Exif" */) {
      const t = p + 10; // TIFF header
      if (t + 8 > v.byteLength) return 1;
      const le = v.getUint16(t) === 0x4949;
      const ifd = t + v.getUint32(t + 4, le);
      if (ifd + 2 > v.byteLength) return 1;
      const count = v.getUint16(ifd, le);
      for (let i = 0; i < count; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > v.byteLength) return 1;
        if (v.getUint16(e, le) === 0x0112) {
          const o = v.getUint16(e + 8, le);
          return o >= 1 && o <= 8 ? o : 1;
        }
      }
      return 1;
    }
    p += 2 + len;
  }
  return 1;
}
