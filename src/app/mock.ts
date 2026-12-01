/**
 * Mock mode (`npm run dev:mock`): the whole app works with no key and no spend.
 *
 * Instead of calling OpenRouter, each clip is a fake camera move cut from the still
 * with ffmpeg (a zoom or pan across the start image), after a short delay. It shows
 * the app and the contact sheet working; it says nothing about how mischief moves.
 * Without ffmpeg the clips are empty and the page shows the still instead.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { estimateCostUsd, toImageUrl, type MischiefRequest, type MischiefResult } from "../mischief.ts";
import type { SeedanceRequest, SeedanceResult } from "./seedance.ts";
import { estimateSeedanceUsd } from "./seedance.ts";
import { MOVES } from "./moves.ts";

const run = promisify(execFile);

/** ffmpeg zoompan expressions per move. `on` is the frame number, N the frame count (substituted). */
const PATHS: Record<string, { z: string; x: string; y: string }> = {
  "push-in": { z: "1+0.25*on/N", x: "(iw-iw/zoom)/2", y: "(ih-ih/zoom)/2" },
  "pull-out": { z: "1.25-0.25*on/N", x: "(iw-iw/zoom)/2", y: "(ih-ih/zoom)/2" },
  "pan-left": { z: "1.25", x: "(iw-iw/zoom)*(1-on/N)", y: "(ih-ih/zoom)/2" },
  "pan-right": { z: "1.25", x: "(iw-iw/zoom)*on/N", y: "(ih-ih/zoom)/2" },
  "tilt-up": { z: "1.25", x: "(iw-iw/zoom)/2", y: "(ih-ih/zoom)*(1-on/N)" },
  "crane-up": { z: "1.1+0.15*on/N", x: "(iw-iw/zoom)/2", y: "(ih-ih/zoom)*(1-on/N)" },
  orbit: { z: "1.2", x: "(iw-iw/zoom)*(0.5+0.5*sin(PI*on/N-PI/2))", y: "(ih-ih/zoom)/2" },
  handheld: { z: "1.12", x: "(iw-iw/zoom)/2+10*sin(on/6)", y: "(ih-ih/zoom)/2+7*sin(on/9)" },
};

function moveFromPrompt(prompt: string | undefined): string {
  return MOVES.find((m) => prompt?.startsWith(m.prompt))?.id ?? "push-in";
}

async function fakeClip(image: string | Uint8Array, moveId: string, seconds: number, size: string): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "swarm-mock-"));
  try {
    const src = join(dir, "start");
    if (typeof image === "string" && !/^(https?:|data:)/.test(image)) {
      await writeFile(src, await readFile(image));
    } else {
      const url = await toImageUrl(image);
      await writeFile(src, Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
    }
    const fps = 16;
    const frames = Math.round(seconds * fps);
    const path = PATHS[moveId] ?? PATHS["push-in"]!;
    // zoompan has no frame-count constant, so N is filled in here.
    const n = (e: string) => e.replace(/\bN\b/g, String(frames));
    const p = { z: n(path.z), x: n(path.x), y: n(path.y) };
    const out = join(dir, "clip.mp4");
    await run("ffmpeg", [
      "-loglevel", "error", "-y", "-i", src,
      "-vf", `scale=2560:-2,zoompan=z='${p.z}':x='${p.x}':y='${p.y}':d=${frames}:s=${size}:fps=${fps},format=yuv420p`,
      "-frames:v", String(frames), "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", out,
    ]);
    return new Uint8Array(await readFile(out));
  } catch {
    return new Uint8Array();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function mockGenerate(req: MischiefRequest): Promise<MischiefResult> {
  const started = Date.now();
  const duration = req.duration ?? 3;
  const resolution = req.resolution ?? "480p";
  await sleep(800 + Math.random() * 2500);
  const video = await fakeClip(req.image, moveFromPrompt(req.prompt), duration, resolution === "720p" ? "1280x720" : "832x480");
  const id = `mock-${Math.random().toString(36).slice(2, 10)}`;
  return {
    job: { id, polling_url: "", status: "completed" },
    video,
    costUsd: null,
    estimatedCostUsd: estimateCostUsd(duration, resolution),
    wallTimeMs: Date.now() - started,
    request: { duration, resolution, seed: req.seed, prompt: req.prompt },
  };
}

export async function mockFinish(req: SeedanceRequest): Promise<SeedanceResult> {
  const started = Date.now();
  await sleep(3000);
  const video = await fakeClip(req.image, moveFromPrompt(req.prompt), req.duration ?? 5, "1280x720");
  return {
    job: { id: `mock-${Math.random().toString(36).slice(2, 10)}`, polling_url: "", status: "completed" },
    video,
    costUsd: null,
    estimatedCostUsd: estimateSeedanceUsd(req.model, req.duration, req.resolution),
    wallTimeMs: Date.now() - started,
  };
}
