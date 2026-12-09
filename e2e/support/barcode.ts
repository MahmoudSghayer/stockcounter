import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Test support: draw an EAN-13 barcode and write it as a Y4M video, the format Chromium's fake camera plays
 * (`--use-file-for-fake-video-capture=<file>.y4m`). No images, no downloads: the barcode is built from its encoding rules.
 */

const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
const R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
/** Which of the six left digits use the G set, by the first digit. */
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

/** A valid EAN-13 from its first 12 digits (the GS1 check digit is appended). */
export function ean13(body12: string): string {
  if (!/^\d{12}$/.test(body12)) throw new Error('ean13 needs 12 digits');
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(body12[i]) * (i % 2 === 0 ? 1 : 3);
  return `${body12}${(10 - (sum % 10)) % 10}`;
}

/** The 95 modules (1 = bar) of an EAN-13. */
export function ean13Modules(code: string): number[] {
  if (!/^\d{13}$/.test(code)) throw new Error('an EAN-13 has 13 digits');
  const digits = [...code].map(Number);
  const parity = PARITY[digits[0] as number] as string;
  let bits = '101';
  for (let i = 0; i < 6; i += 1) bits += (parity[i] === 'L' ? L : G)[digits[i + 1] as number];
  bits += '01010';
  for (let i = 0; i < 6; i += 1) bits += R[digits[i + 7] as number];
  bits += '101';
  return [...bits].map(Number);
}

/**
 * Write `code` as a short Y4M video (a still frame repeated): white 640×480 picture, the bars about 380 px wide in the
 * middle, with the quiet zone a scanner needs. Returns the file path.
 */
export function writeBarcodeY4m(file: string, code: string, options: { frames?: number; width?: number; height?: number } = {}): string {
  const width = options.width ?? 640;
  const height = options.height ?? 480;
  // Chrome indexes the whole file when the fake camera starts: a handful of frames keeps the start-up instant.
  const frames = options.frames ?? 2;
  const modules = ean13Modules(code);
  const moduleWidth = 4;
  const left = Math.floor((width - modules.length * moduleWidth) / 2);
  const top = Math.floor(height * 0.28);
  const bottom = Math.floor(height * 0.72);

  const luma = Buffer.alloc(width * height, 255);
  for (let y = top; y < bottom; y += 1) {
    modules.forEach((bar, index) => {
      if (bar === 1) luma.fill(0, y * width + left + index * moduleWidth, y * width + left + (index + 1) * moduleWidth);
    });
  }
  const chroma = Buffer.alloc((width / 2) * (height / 2), 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, chroma, chroma]);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F30:1 Ip A1:1 C420jpeg\n`);

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.concat([header, ...Array.from({ length: frames }, () => frame)]));
  return file;
}
