/**
 * Builds a contact sheet from a finished run: the eight clips in a 4 x 2 grid,
 * each labelled with its move, as a looping GIF and a still JPEG.
 *
 *   npm run contact-sheet                  latest run in media/runs/
 *   npm run contact-sheet -- <run id>      a specific run
 *
 * Writes media/runs/<id>/contact-sheet.gif and contact-sheet.jpg. Needs ffmpeg.
 * Labels need an ffmpeg built with drawtext; without it the grid is made unlabelled.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { RunStore, type Run } from "../src/app/runs.ts";

/** GitHub renders GIFs up to 10 MB inline; each step down trades size for smoothness. */
const MAX_GIF_BYTES = 10 * 1024 * 1024;
const STEPS = [
  { w: 320, h: 180, fps: 10 },
  { w: 288, h: 162, fps: 8 },
  { w: 256, h: 144, fps: 7 },
];

export async function buildContactSheet(run: Run, dir: string): Promise<{ gif: string; jpg: string; labelled: boolean }> {
  for (const [i, step] of STEPS.entries()) {
    const out = await buildOnce(run, dir, step);
    if ((await stat(out.gif)).size <= MAX_GIF_BYTES || i === STEPS.length - 1) return out;
  }
  throw new Error("unreachable");
}

async function buildOnce(run: Run, dir: string, step: (typeof STEPS)[number]) {
  const tile = { w: step.w, h: step.h, pad: 5 };
  const inputs: string[] = [];
  for (const clip of run.clips) {
    const file = clip.file ? join(dir, clip.file) : undefined;
    if (file && existsSync(file)) inputs.push("-i", file);
    // A failed clip shows the still, so the grid keeps its shape.
    else inputs.push("-loop", "1", "-t", String(run.duration), "-i", join(dir, run.image));
  }
  const font = findFont();
  const filters = (labelled: boolean) => {
    const parts = run.clips.map((clip, i) => {
      const label = labelled
        ? `,drawbox=x=8:y=ih-28:w=${clip.label.length * 8 + 14}:h=20:color=0x1f1b16@0.82:t=fill,drawtext=fontfile='${font}':text='${clip.label}':x=15:y=h-24:fontsize=13:fontcolor=0xf3ecdc`
        : "";
      return `[${i}:v]fps=${step.fps},scale=${tile.w}:${tile.h}:force_original_aspect_ratio=increase,crop=${tile.w}:${tile.h},setsar=1${label},pad=${tile.w + tile.pad * 2}:${tile.h + tile.pad * 2}:${tile.pad}:${tile.pad}:color=0xf3ecdc,trim=duration=${run.duration},setpts=PTS-STARTPTS[v${i}]`;
    });
    const w = tile.w + tile.pad * 2;
    const h = tile.h + tile.pad * 2;
    const layout = run.clips.map((_, i) => `${(i % 4) * w}_${Math.floor(i / 4) * h}`).join("|");
    const labels = run.clips.map((_, i) => `[v${i}]`).join("");
    return `${parts.join(";")};${labels}xstack=inputs=${run.clips.length}:layout=${layout}:fill=0xf3ecdc[grid]`;
  };

  const gif = join(dir, "contact-sheet.gif");
  const jpg = join(dir, "contact-sheet.jpg");
  const make = (labelled: boolean) => {
    const graph = filters(labelled);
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
  };

  let labelled = !!font;
  try {
    make(labelled);
  } catch (err) {
    if (!labelled) throw err;
    labelled = false; // ffmpeg without drawtext
    make(false);
  }
  return { gif, jpg, labelled };
}

function findFont(): string | undefined {
  const candidates = [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "C:/Windows/Fonts/arial.ttf",
  ];
  const found = candidates.find((f) => existsSync(f));
  if (found) return found.replace(/:/g, "\\:");
  try {
    const path = execFileSync("fc-match", ["-f", "%{file}", "sans"], { encoding: "utf8" }).trim();
    return path ? path.replace(/:/g, "\\:") : undefined;
  } catch {
    return undefined;
  }
}

// CLI
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("contact-sheet.ts")) {
  const store = new RunStore(join("media", "runs"));
  const id = process.argv[2];
  const run = id ? await store.get(id) : (await store.list())[0];
  if (!run) throw new Error(id ? `No run ${id} in media/runs/.` : "No runs in media/runs/ yet. Run npm run test-run first.");
  const { gif, jpg, labelled } = await buildContactSheet(run, store.dir(run.id));
  const mb = ((await stat(gif)).size / 1024 / 1024).toFixed(1);
  console.log(`saved ${gif} (${mb} MB) and ${jpg}${labelled ? "" : " (no labels: this ffmpeg has no drawtext)"}`);
}
