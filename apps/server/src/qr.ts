/**
 * Compact UTF-8 half-block QR code renderer for headless / SSH terminals.
 *
 * Packs two vertical QR rows per terminal line using `█`, `▀`, `▄`, and ` ` with a 2-module
 * quiet zone so phone cameras scan reliably on both dark and light terminal backgrounds.
 */
import qrcode from 'qrcode-generator';

export interface RenderQrOptions {
  /** Error correction level (default `'L'` — smallest matrix for JSON pairing payloads). */
  level?: 'L' | 'M' | 'Q' | 'H';
  /** Number of quiet-zone modules around the QR matrix (default 2). */
  quietZone?: number;
  /**
   * Invert dark/light modules. Default `true`: renders white background (`█`) with dark modules (` `)
   * so dark-background terminals (the default for SSH/systemd consoles) scan cleanly on phone cameras.
   */
  invert?: boolean;
}

/** Render `text` as a scannable multi-line UTF-8 half-block QR code string. */
export function renderTerminalQr(text: string, opts: RenderQrOptions = {}): string {
  const qr = qrcode(0, opts.level ?? 'L');
  qr.addData(text);
  qr.make();

  const count = qr.getModuleCount();
  const quiet = Math.max(1, opts.quietZone ?? 2);
  const invert = opts.invert ?? true;
  const size = count + quiet * 2;

  const isDark = (r: number, c: number): boolean => {
    const mr = r - quiet;
    const mc = c - quiet;
    const dark = mr >= 0 && mr < count && mc >= 0 && mc < count ? qr.isDark(mr, mc) : false;
    return invert ? !dark : dark;
  };

  const lines: string[] = [];
  for (let r = 0; r < size; r += 2) {
    let line = '';
    for (let c = 0; c < size; c++) {
      const top = isDark(r, c);
      const bottom = r + 1 < size ? isDark(r + 1, c) : invert;
      if (top && bottom) line += '█';
      else if (top && !bottom) line += '▀';
      else if (!top && bottom) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
