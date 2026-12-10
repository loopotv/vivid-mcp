import { describe, it, expect } from 'vitest';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { fitImageForAnalysis, exifOrientation, MAX_ANALYSIS_PIXELS } from './fit-image.js';
import { readImageDimensions } from './image-dimensions.js';

/** w×h JPEG: left half red, right half blue. */
function halves(w: number, h: number, quality = 60): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (x < w / 2) { data[i] = 255; } else { data[i + 2] = 255; }
    data[i + 3] = 255;
  }
  const enc = jpeg.encode({ data, width: w, height: h }, quality).data;
  return new Uint8Array(enc.buffer, enc.byteOffset, enc.byteLength);
}

/** Same JPEG with an EXIF APP1 carrying Orientation = o (big-endian TIFF). */
function withOrientation(j: Uint8Array, o: number): Uint8Array {
  const tiff = [0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0, 0, 0];
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const len = body.length + 2;
  const app1 = [0xff, 0xe1, len >> 8, len & 0xff, ...body];
  return new Uint8Array([0xff, 0xd8, ...app1, ...j.slice(2)]);
}

const dims = (b: Uint8Array) => readImageDimensions(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer)!;
const px = (b: Uint8Array, x: number, y: number) => {
  const d = jpeg.decode(b, { useTArray: true, maxMemoryUsageInMB: 1024 });
  const i = (y * d.width + x) * 4;
  return [d.data[i]!, d.data[i + 1]!, d.data[i + 2]!];
};

describe('fitImageForAnalysis', () => {
  it('leaves a photo under the caps untouched', () => {
    const j = halves(400, 300);
    const r = fitImageForAnalysis(j, 'image/jpeg', 'a.jpg');
    expect(r.bytes).toBe(j);
    expect(r.resized).toBeUndefined();
  });

  it('shrinks a 20 MP JPEG under the cap, keeping the aspect ratio', () => {
    const r = fitImageForAnalysis(halves(5000, 4000), 'image/jpeg', 'big.jpeg');
    const d = dims(r.bytes);
    expect(d.width * d.height).toBeLessThanOrEqual(MAX_ANALYSIS_PIXELS);
    expect(d.width / d.height).toBeCloseTo(1.25, 2);
    expect(r).toMatchObject({ contentType: 'image/jpeg', filename: 'big.jpg', resized: { from: [5000, 4000], to: [d.width, d.height] } });
    expect(px(r.bytes, 10, 10)[0]).toBeGreaterThan(200); // left still red
    expect(px(r.bytes, d.width - 10, 10)[2]).toBeGreaterThan(200); // right still blue
  }, 60000);

  it('applies EXIF orientation 6 (phone portrait) to the pixels', () => {
    const j = withOrientation(halves(5000, 4000), 6);
    expect(exifOrientation(j)).toBe(6);
    const r = fitImageForAnalysis(j, 'image/jpeg', 'portrait.jpg');
    const d = dims(r.bytes);
    expect(d.height).toBeGreaterThan(d.width); // upright portrait
    expect(r.resized!.from).toEqual([4000, 5000]);
    // 90° clockwise: the raw left (red) half becomes the top
    expect(px(r.bytes, 10, 10)[0]).toBeGreaterThan(200);
    expect(px(r.bytes, 10, d.height - 10)[2]).toBeGreaterThan(200);
  }, 60000);

  it('turns a huge PNG into a JPEG with transparency on white', () => {
    const png = new PNG({ width: 4500, height: 4000 }); // 18 MP, fully transparent
    const buf = PNG.sync.write(png);
    const r = fitImageForAnalysis(new Uint8Array(buf), 'image/png', 'cut.png');
    expect(r.contentType).toBe('image/jpeg');
    expect(r.filename).toBe('cut.jpg');
    expect(px(r.bytes, 5, 5).every((c) => c > 245)).toBe(true);
  }, 60000);

  it('reads orientation 1 when there is no EXIF', () => {
    expect(exifOrientation(halves(16, 16))).toBe(1);
  });
});
