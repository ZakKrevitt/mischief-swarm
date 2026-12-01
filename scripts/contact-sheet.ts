/**
 * Builds a contact sheet from a finished run: the eight clips in a 4 x 2 grid,
 * each labelled with its move, as a looping GIF and a still JPEG.
 *
 *   npm run contact-sheet                  latest run in media/runs/
 *   npm run contact-sheet -- <run id>      a specific run
 *
 * Writes media/runs/<id>/contact-sheet.gif and contact-sheet.jpg. Needs ffmpeg, any build:
 * the labels are drawn as PNGs in Node (scripts/label.ts) and overlaid, not with drawtext.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore, type Run } from "../src/app/runs.ts";
import { labelPng } from "./label.ts";

/** GitHub renders GIFs up to 10 MB inline; each step down trades size for smoothness. */
const MAX_GIF_BYTES = 10 * 1024 * 1024;
const STEPS = [
  { w: 320, h: 180, fps: 10 },
  { w: 288, h: 162, fps: 8 },
  { w: 256, h: 144, fps: 7 },
];

export async function buildContactSheet(run: Run, dir: string): Promise<{ gif: string; jpg: string }> {
  for (const [i, step] of STEPS.entries()) {
    const out = await buildOnce(run, dir, step);
    if ((await stat(out.gif)).size <= MAX_GIF_BYTES || i === STEPS.length - 1) return out;
  }
  throw new Error("unreachable");
}

async function buildOnce(run: Run, dir: string, step: (typeof STEPS)[number]) {
  const tile = { w: step.w, h: step.h, pad: 5 };
  const n = run.clips.length;
  const tmp = await mkdtemp(join(tmpdir(), "contact-sheet-"));
  try {
    const inputs: string[] = [];
    for (const clip of run.clips) {
      const file = clip.file ? join(dir, clip.file) : undefined;
      if (file && existsSync(file)) inputs.push("-i", file);
      // A failed clip shows the still, so the grid keeps its shape.
      else inputs.push("-loop", "1", "-t", String(run.duration), "-i", join(dir, run.image));
    }
    // Inputs n..2n-1 are the label tags, one PNG per clip.
    for (const [i, clip] of run.clips.entries()) {
      const png = join(tmp, `label-${i}.png`);
      await writeFile(png, labelPng(clip.label));
      inputs.push("-i", png);
    }

    const parts = run.clips.map(
      (_, i) =>
        `[${i}:v]fps=${step.fps},scale=${tile.w}:${tile.h}:force_original_aspect_ratio=increase,crop=${tile.w}:${tile.h},setsar=1[c${i}];` +
        `[c${i}][${n + i}:v]overlay=x=8:y=H-h-8,pad=${tile.w + tile.pad * 2}:${tile.h + tile.pad * 2}:${tile.pad}:${tile.pad}:color=0xf3ecdc,trim=duration=${run.duration},setpts=PTS-STARTPTS[v${i}]`,
    );
    const w = tile.w + tile.pad * 2;
    const h = tile.h + tile.pad * 2;
    const layout = run.clips.map((_, i) => `${(i % 4) * w}_${Math.floor(i / 4) * h}`).join("|");
    const tiles = run.clips.map((_, i) => `[v${i}]`).join("");
    const graph = `${parts.join(";")};${tiles}xstack=inputs=${n}:layout=${layout}:fill=0xf3ecdc[grid]`;

    const gif = join(dir, "contact-sheet.gif");
    const jpg = join(dir, "contact-sheet.jpg");
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y", ...inputs,
      "-filter_complex", `${graph};[grid]split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
      "-loop", "0", gif,
    ]);
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y", ...inputs,
      "-filter_complex", `${graph};[grid]trim=start=${Math.max(0, run.duration - 1)},setpts=PTS-STARTPTS`,
      "-frames:v", "1", "-q:v", "3", jpg,
    ]);
    return { gif, jpg };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// CLI
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("contact-sheet.ts")) {
  const store = new RunStore(join("media", "runs"));
  const id = process.argv[2];
  const run = id ? await store.get(id) : (await store.list())[0];
  if (!run) throw new Error(id ? `No run ${id} in media/runs/.` : "No runs in media/runs/ yet. Run npm run test-run first.");
  const { gif, jpg } = await buildContactSheet(run, store.dir(run.id));
  const mb = ((await stat(gif)).size / 1024 / 1024).toFixed(1);
  console.log(`saved ${gif} (${mb} MB) and ${jpg}`);
}
