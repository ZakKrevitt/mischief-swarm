/**
 * Draws a contact-sheet label (the move name on a dark tag) as a PNG, in plain Node.
 *
 * The glyphs come from scripts/fonts/label-font.json, a pre-rendered atlas of Bricolage
 * Grotesque, so labels look the same on every machine and never need ffmpeg's drawtext,
 * which many ffmpeg builds (Homebrew's included) leave out. ffmpeg only overlays the PNG.
 */

import { readFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";

interface Glyph {
  x: number;
  w: number;
  left: number;
  advance: number;
}
interface Atlas {
  height: number;
  atlasWidth: number;
  glyphs: Record<string, Glyph>;
  alpha: string;
}

const atlas = JSON.parse(readFileSync(new URL("./fonts/label-font.json", import.meta.url), "utf8")) as Atlas;
const alpha = inflateSync(Buffer.from(atlas.alpha, "base64"));

const INK: [number, number, number] = [0x1f, 0x1b, 0x16];
const PAPER: [number, number, number] = [0xf3, 0xec, 0xdc];
const TAG_OPACITY = 0.82;
const PAD_X = 7;
const PAD_Y = 2;

/** Width in pixels the label's text takes up. */
export function textWidth(text: string): number {
  let pen = 0;
  let right = 0;
  for (const ch of text) {
    const g = atlas.glyphs[ch] ?? atlas.glyphs[" "]!;
    right = Math.max(right, Math.round(pen) + g.left + g.w);
    pen += g.advance;
  }
  return Math.max(right, Math.round(pen));
}

/** A PNG of the text in paper colour on a translucent ink tag. */
export function labelPng(text: string): Buffer {
  const w = textWidth(text) + PAD_X * 2;
  const h = atlas.height + PAD_Y * 2;
  const rgba = Buffer.alloc(w * h * 4);
  const bg = Math.round(TAG_OPACITY * 255);
  for (let i = 0; i < w * h; i++) rgba.set([...INK, bg], i * 4);

  let pen = 0;
  for (const ch of text) {
    const g = atlas.glyphs[ch] ?? atlas.glyphs[" "]!;
    const ox = PAD_X + Math.round(pen) + g.left;
    for (let y = 0; y < atlas.height; y++) {
      for (let x = 0; x < g.w; x++) {
        const a = alpha[y * atlas.atlasWidth + g.x + x]! / 255;
        if (a === 0) continue;
        const px = ox + x;
        const py = PAD_Y + y;
        if (px < 0 || px >= w) continue;
        const o = (py * w + px) * 4;
        // Paper text over the tag: mix colour and opacity by the glyph's coverage.
        for (let c = 0; c < 3; c++) rgba[o + c] = Math.round(PAPER[c]! * a + rgba[o + c]! * (1 - a));
        rgba[o + 3] = Math.round(255 * a + rgba[o + 3]! * (1 - a));
      }
    }
    pen += g.advance;
  }
  return encodePng(w, h, rgba);
}

function encodePng(w: number, h: number, rgba: Buffer): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
