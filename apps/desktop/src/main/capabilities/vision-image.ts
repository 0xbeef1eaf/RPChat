/** Electron-backed image preparation for `sdk.vision` (kept out of `vision.ts` so that stays testable). */
import * as fs from 'node:fs/promises';
import { nativeImage } from 'electron';
import { fitWithin } from '../capture.js';
import { hasTransparency } from '../editor/images.js';
import { exifOrientation } from './image-meta.js';
import { orientBitmap } from './image-orient.js';
import type { VisionImageReader } from './vision.js';

/** JPEG quality of what is sent: small enough for a local server, sharp enough to read text. */
export const VISION_JPEG_QUALITY = 85;

/**
 * Decode an image file in memory, scale its longest side down to `maxPx` (never up), turn it as
 * its EXIF orientation says, and re-encode it — JPEG, or PNG when it has transparency. Re-encoding
 * is what strips EXIF (GPS, camera, timestamps) and every other metadata block: nativeImage writes
 * none. The file on disk is only read. `undefined` when Electron cannot decode the format.
 */
export function electronVisionImageReader(): VisionImageReader {
  return async (absolutePath, maxPx) => {
    const bytes = await fs.readFile(absolutePath);
    let image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return undefined;
    const { width, height } = image.getSize();
    const target = fitWithin(width, height, maxPx);
    if (target.width !== width || target.height !== height) image = image.resize({ ...target, quality: 'best' });
    const orientation = exifOrientation(bytes);
    if (orientation > 1) {
      const size = image.getSize();
      const turned = orientBitmap(image.toBitmap(), size.width, size.height, orientation);
      image = nativeImage.createFromBitmap(turned.data, { width: turned.width, height: turned.height });
    }
    const png = hasTransparency(image);
    const out = image.getSize();
    return {
      mime: png ? 'image/png' : 'image/jpeg',
      data: (png ? image.toPNG() : image.toJPEG(VISION_JPEG_QUALITY)).toString('base64'),
      width: out.width,
      height: out.height,
    };
  };
}
