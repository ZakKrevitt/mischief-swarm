/**
 * "Finish in Seedance": send the starred clip's start frame and motion prompt to a
 * Seedance model on OpenRouter for the final take.
 *
 * Seedance uses the same async video API as mischief, so this file only builds the
 * submit body; polling and downloading reuse poll() and download() from mischief.ts.
 *
 * Seedance is billed per video token, not per second. OpenRouter does not publish the
 * token formula on the model page, so the estimate below uses ByteDance's published one
 * (width x height x 24 fps x seconds / 1024) and is labelled as an estimate everywhere.
 * The real cost comes back on the finished job as usage.cost and replaces it.
 */

import {
  MischiefError,
  OPENROUTER_BASE_URL,
  download,
  poll,
  toImageUrl,
  type ClientOptions,
  type VideoJob,
} from "../mischief.ts";

export const DEFAULT_SEEDANCE_MODEL = "bytedance/seedance-2.0";
/** Read at call time, so SEEDANCE_MODEL in .env works however the modules were loaded. */
export function seedanceModel(): string {
  return process.env.SEEDANCE_MODEL || DEFAULT_SEEDANCE_MODEL;
}
export const SEEDANCE_DURATION = 5;
export const SEEDANCE_RESOLUTION = "720p";

/** USD per video token, from GET /api/v1/videos/models pricing_skus (video_tokens), 2026-12-01. */
const PRICE_PER_TOKEN: Record<string, number> = {
  "bytedance/seedance-2.0": 0.000007,
  "bytedance/seedance-2.0-fast": 0.0000056,
  "bytedance/seedance-2.0-mini": 0.0000035,
  "bytedance/seedance-2.5": 0.0000107,
  "bytedance/seedance-2.5-flash": 0.000007,
};

const SIZES: Record<string, [number, number]> = { "480p": [854, 480], "720p": [1280, 720], "1080p": [1920, 1080] };

export function estimateSeedanceUsd(model = seedanceModel(), seconds = SEEDANCE_DURATION, resolution = SEEDANCE_RESOLUTION): number {
  const price = PRICE_PER_TOKEN[model] ?? PRICE_PER_TOKEN[DEFAULT_SEEDANCE_MODEL]!;
  const [w, h] = SIZES[resolution] ?? SIZES["720p"]!;
  const tokens = (w * h * 24 * seconds) / 1024;
  return Math.round(tokens * price * 10_000) / 10_000;
}

export interface SeedanceRequest {
  image: string | Uint8Array;
  prompt: string;
  model?: string;
  duration?: number;
  resolution?: string;
  seed?: number;
}

export function seedanceBody(req: SeedanceRequest, imageUrl: string) {
  return {
    model: req.model ?? seedanceModel(),
    prompt: req.prompt,
    duration: req.duration ?? SEEDANCE_DURATION,
    resolution: req.resolution ?? SEEDANCE_RESOLUTION,
    aspect_ratio: "16:9",
    // Seedance 2.0 adds sound by default. The swarm's clips are silent, so the final is too;
    // the price is the same either way. Set it to true for a final with sound.
    generate_audio: false,
    seed: req.seed,
    frame_images: [{ type: "image_url", image_url: { url: imageUrl }, frame_type: "first_frame" }],
  };
}

/** Submits one Seedance job. Paid: never retried automatically. */
export async function submitSeedance(req: SeedanceRequest, opts: ClientOptions = {}): Promise<VideoJob> {
  if (!req.prompt.trim()) throw new MischiefError("Seedance needs a motion prompt.", undefined, undefined, undefined, "prepare");
  const apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new MischiefError("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.", undefined, undefined, undefined, "prepare");
  const url = new URL("/api/v1/videos", opts.baseUrl ?? OPENROUTER_BASE_URL);
  let imageUrl: string;
  try {
    imageUrl = await toImageUrl(req.image);
  } catch (err) {
    // A missing or unreadable start frame: nothing was sent, so nothing was billed.
    throw new MischiefError(`Could not read the start frame: ${(err as Error).message}`, undefined, undefined, undefined, "prepare", { cause: err });
  }
  const body = JSON.stringify(seedanceBody(req, imageUrl));
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-Title": "mischief-swarm" },
      body,
      signal: opts.signal,
    });
  } catch (err) {
    // The request may have reached OpenRouter, so this counts as possibly billed.
    throw new MischiefError(`Network error on POST /api/v1/videos: ${(err as Error).message}`, undefined, undefined, undefined, "submit", { cause: err });
  }
  if (!res.ok) {
    const text = await res.text();
    let message = text.slice(0, 500);
    try {
      message = JSON.parse(text)?.error?.message ?? message;
    } catch {}
    throw new MischiefError(`OpenRouter ${res.status} on POST /api/v1/videos: ${message}`, res.status, text, undefined, "submit");
  }
  return (await res.json()) as VideoJob;
}

export interface SeedanceResult {
  job: VideoJob;
  video: Uint8Array;
  costUsd: number | null;
  estimatedCostUsd: number;
  wallTimeMs: number;
}

/** Submit, poll and download one Seedance clip. */
export async function finishInSeedance(req: SeedanceRequest, opts: ClientOptions = {}): Promise<SeedanceResult> {
  const started = Date.now();
  const submitted = await submitSeedance(req, opts);
  // Seedance takes minutes, not seconds: poll less often and wait longer than for mischief.
  const done = await poll(submitted, { pollIntervalMs: 10_000, timeoutMs: 20 * 60_000, ...opts });
  const video = await download(done, opts);
  return {
    job: done,
    video,
    costUsd: typeof done.usage?.cost === "number" ? done.usage.cost : null,
    estimatedCostUsd: estimateSeedanceUsd(req.model, req.duration, req.resolution),
    wallTimeMs: Date.now() - started,
  };
}
