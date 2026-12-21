/**
 * EXIF orientation for pictures sent to a vision model. Electron's `nativeImage` decodes a JPEG
 * exactly as stored and ignores its orientation tag, so a phone photo taken upright arrives on its
 * side. A pure helper (no Electron) so it can be tested: turn a decoded 4-byte-per-pixel bitmap
 * the way a viewer would; `image-meta.ts` reads the tag.
 */

/**
 * Turn a 4-byte-per-pixel bitmap (any channel order: pixels are moved whole) as EXIF `orientation`
 * says it should be displayed. Orientations 5–8 swap width and height. 1 or anything unknown
 * returns the input untouched.
 */
export function orientBitmap(data: Buffer, width: number, height: number, orientation: number): { data: Buffer; width: number; height: number } {
  if (orientation < 2 || orientation > 8 || !Number.isInteger(orientation)) return { data, width, height };
  const swap = orientation >= 5;
  const outW = swap ? height : width;
  const outH = swap ? width : height;
  const out = Buffer.alloc(outW * outH * 4);
  for (let dy = 0; dy < outH; dy++) {
    for (let dx = 0; dx < outW; dx++) {
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 2: sx = width - 1 - dx; sy = dy; break; // mirror horizontally
        case 3: sx = width - 1 - dx; sy = height - 1 - dy; break; // rotate 180
        case 4: sx = dx; sy = height - 1 - dy; break; // mirror vertically
        case 5: sx = dy; sy = dx; break; // transpose
        case 6: sx = dy; sy = height - 1 - dx; break; // rotate 90 clockwise
        case 7: sx = width - 1 - dy; sy = height - 1 - dx; break; // transverse
        default: sx = width - 1 - dy; sy = dx; break; // 8: rotate 90 counter-clockwise
      }
      data.copy(out, (dy * outW + dx) * 4, (sy * width + sx) * 4, (sy * width + sx) * 4 + 4);
    }
  }
  return { data: out, width: outW, height: outH };
}
