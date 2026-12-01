// The contact-sheet labels are drawn in Node, so they work with any ffmpeg build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { labelPng, textWidth } from "../scripts/label.ts";

test("a label is a valid RGBA PNG sized to its text, with paper-coloured glyphs on the tag", () => {
  const png = labelPng("Push in");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  assert.equal(w, textWidth("Push in") + 14);
  assert.ok(h >= 15 && h <= 30, `height ${h}`);
  assert.ok(textWidth("Handheld") > textWidth("Orbit"));
  // Decode IDAT and check there is both tag (ink) and glyph (paper) colour.
  const idat = png.subarray(33 + 8, 33 + 8 + png.readUInt32BE(33));
  const raw = inflateSync(idat);
  let paper = 0;
  let ink = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (w * 4 + 1) + 1 + x * 4;
      if (raw[o]! > 0xe0) paper++;
      if (raw[o] === 0x1f) ink++;
    }
  }
  assert.ok(paper > 20 && ink > w * h * 0.5, `paper ${paper}, ink ${ink}`);
  // Characters outside the atlas draw as a space instead of failing.
  assert.equal(textWidth("é"), textWidth(" "));
});
