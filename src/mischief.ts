/**
 * mischief.ts: a small, dependency-free client for tbc/mischief-1 on OpenRouter.
 *
 * Copy this one file into any project. It needs Node 20.12+ (global fetch) and
 * an OPENROUTER_API_KEY in the environment.
 *
 * The OpenRouter video API is asynchronous:
 *   1. submit()   POST /api/v1/videos               returns a job with a polling_url
 *   2. poll()     GET  <polling_url> until done     status: pending, in_progress, completed, failed, cancelled, expired
 *   3. download() GET  /api/v1/videos/{id}/content  returns the MP4 bytes
 *
 * generate() does all three and reports cost and wall time.
 *
 * Model limits (from GET /api/v1/videos/models and the probe in scripts/probe.ts, see AGENTS.md):
 *   image to video only: one first_frame image AND a text prompt, both required.
 *   16:9 output only: 480p is 832x480, 720p is 1280x720, 16 fps. Other image shapes are
 *   center-cropped to 16:9. 3 or 5 seconds (3.06 s or 5.06 s of video). No audio.
 *   seed is accepted but not deterministic. No provider passthrough options.
 *   A clip takes about 16 to 27 s. Outputs can be downloaded for 24 hours.
 */

import { readFile } from "node:fs/promises";
import { extname } from "node:path";

export const MISCHIEF_MODEL = "tbc/mischief-1";
export const OPENROUTER_BASE_URL = "https://openrouter.ai";

export const RESOLUTIONS = ["480p", "720p"] as const;
export const DURATIONS = [3, 5] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export type Duration = (typeof DURATIONS)[number];

/** Price per output second in USD, from the model's pricing_skus. */
export const PRICE_PER_SECOND_USD: Record<Resolution, number> = {
  "480p": 0.005,
  "720p": 0.01,
};

export type JobStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

/** The job object returned by submit and by every poll. */
export interface VideoJob {
  id: string;
  polling_url: string;
  status: JobStatus;
  status_detail?: "submitting" | "queued_at_provider" | "generating" | "finalizing";
  progress?: number;
  generation_id?: string;
  unsigned_urls?: string[];
  urls?: string[];
  expires_at?: number;
  usage?: { cost?: number | null; is_byok?: boolean };
  error?: string;
}

export interface MischiefRequest {
  /** Start image: a local file path, an https URL, a data: URL, or raw bytes. */
  image: string | Uint8Array;
  /** Motion prompt, required. Describe the camera move and what moves, not what the image already shows. */
  prompt: string;
  duration?: Duration;
  resolution?: Resolution;
  /** Accepted, but the probe found the same seed and inputs give different clips. Use it as a label, not for reproducibility. */
  seed?: number;
}

export interface ClientOptions {
  /** Defaults to process.env.OPENROUTER_API_KEY. */
  apiKey?: string;
  baseUrl?: string;
  /** Time between polls. Default 5 s. */
  pollIntervalMs?: number;
  /** Give up waiting after this long. Default 10 min. The job keeps running at OpenRouter. */
  timeoutMs?: number;
  /** Called on every poll, for progress bars and logs. */
  onUpdate?: (job: VideoJob) => void;
  signal?: AbortSignal;
}

export interface MischiefResult {
  job: VideoJob;
  /** The MP4 bytes. */
  video: Uint8Array;
  /** Cost reported by OpenRouter in USD, or null if it was not reported. */
  costUsd: number | null;
  /** Cost from the price table, for when costUsd is null and for budgeting before a run. */
  estimatedCostUsd: number;
  /** Submit to downloaded, in milliseconds. */
  wallTimeMs: number;
  request: Required<Omit<MischiefRequest, "image" | "seed">> & Pick<MischiefRequest, "seed">;
}

/** An error from OpenRouter, with the HTTP status and response body kept for debugging. */
export class MischiefError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
    readonly job?: VideoJob,
  ) {
    super(message);
    this.name = "MischiefError";
  }
}

/** Same defaults as the API: 3 s at 480p. */
export const DEFAULT_DURATION: Duration = 3;
export const DEFAULT_RESOLUTION: Resolution = "480p";

export function estimateCostUsd(duration: Duration = DEFAULT_DURATION, resolution: Resolution = DEFAULT_RESOLUTION): number {
  return round(duration * PRICE_PER_SECOND_USD[resolution]);
}

/** Validates a request locally, so a bad value fails before it reaches the API. */
export function validateRequest(req: MischiefRequest): void {
  if (req.image === undefined || req.image === "") {
    throw new MischiefError("mischief needs a start image: it is image to video only.");
  }
  if (typeof req.prompt !== "string" || req.prompt.trim() === "") {
    throw new MischiefError("mischief needs a prompt: the API returns 400 without one. Describe the motion.");
  }
  if (req.duration !== undefined && !DURATIONS.includes(req.duration)) {
    throw new MischiefError(`duration must be one of ${DURATIONS.join(", ")} seconds, got ${req.duration}.`);
  }
  if (req.resolution !== undefined && !RESOLUTIONS.includes(req.resolution)) {
    throw new MischiefError(`resolution must be one of ${RESOLUTIONS.join(", ")}, got ${req.resolution}.`);
  }
}

/** Turns a file path, URL or bytes into something the API accepts as an image_url. */
export async function toImageUrl(image: string | Uint8Array): Promise<string> {
  if (typeof image !== "string") return bytesToDataUrl(image, sniffMime(image));
  if (/^(https?:|data:)/i.test(image)) return image;
  const bytes = await readFile(image);
  return bytesToDataUrl(bytes, mimeFromPath(image));
}

/** Step 1: submit a job. This starts a paid generation; it is never retried automatically. */
export async function submit(req: MischiefRequest, opts: ClientOptions = {}): Promise<VideoJob> {
  validateRequest(req);
  const body = {
    model: MISCHIEF_MODEL,
    prompt: req.prompt,
    duration: req.duration ?? DEFAULT_DURATION,
    resolution: req.resolution ?? DEFAULT_RESOLUTION,
    aspect_ratio: "16:9",
    seed: req.seed,
    frame_images: [
      {
        type: "image_url",
        image_url: { url: await toImageUrl(req.image) },
        frame_type: "first_frame",
      },
    ],
  };
  const res = await request(opts, "/api/v1/videos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as VideoJob;
}

/** Step 2: poll until the job finishes. Throws on failed, cancelled, expired or timeout. */
export async function poll(job: VideoJob, opts: ClientOptions = {}): Promise<VideoJob> {
  const interval = opts.pollIntervalMs ?? 5_000;
  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
  let current = job;
  opts.onUpdate?.(current);
  while (current.status === "pending" || current.status === "in_progress") {
    if (Date.now() > deadline) {
      throw new MischiefError(`Timed out waiting for job ${current.id}. It may still finish; poll ${current.polling_url}.`, undefined, undefined, current);
    }
    await sleep(interval, opts.signal);
    current = await withRetry(async () => {
      const res = await request(opts, current.polling_url);
      return (await res.json()) as VideoJob;
    }, opts.signal);
    opts.onUpdate?.(current);
  }
  if (current.status !== "completed") {
    throw new MischiefError(`Job ${current.id} ${current.status}: ${current.error ?? "no reason given"}`, undefined, undefined, current);
  }
  return current;
}

/** Step 3: download the finished MP4. Outputs stay available for about 24 hours after completion. */
export async function download(job: VideoJob, opts: ClientOptions = {}): Promise<Uint8Array> {
  if (job.expires_at !== undefined && job.expires_at * 1000 < Date.now()) {
    throw new MischiefError(`Job ${job.id} expired at ${new Date(job.expires_at * 1000).toISOString()}. Generating it again is a new paid run.`, 410, undefined, job);
  }
  // unsigned_urls are on openrouter.ai (seen in the probe), so request() adds the key.
  // If one ever pointed elsewhere, request() would fetch it without the key.
  const url = job.unsigned_urls?.[0] ?? `/api/v1/videos/${job.id}/content?index=0`;
  return withRetry(async () => {
    const res = await request(opts, url);
    return new Uint8Array(await res.arrayBuffer());
  }, opts.signal);
}

/** Submit, poll and download one clip, and report what it cost and how long it took. */
export async function generate(req: MischiefRequest, opts: ClientOptions = {}): Promise<MischiefResult> {
  const started = Date.now();
  const duration = req.duration ?? DEFAULT_DURATION;
  const resolution = req.resolution ?? DEFAULT_RESOLUTION;
  const submitted = await submit({ ...req, duration, resolution }, opts);
  const done = await poll(submitted, opts);
  const video = await download(done, opts);
  return {
    job: done,
    video,
    costUsd: typeof done.usage?.cost === "number" ? done.usage.cost : null,
    estimatedCostUsd: estimateCostUsd(duration, resolution),
    wallTimeMs: Date.now() - started,
    request: { duration, resolution, seed: req.seed, prompt: req.prompt },
  };
}

/** One clip's hold on the budget. Settle it with the real cost, or release it if nothing was billed. */
export interface Reservation {
  /** The clip finished: replace the estimate with the reported cost (null keeps the estimate). */
  settle(actualUsd: number | null): void;
  /** The submit was rejected or the job failed unbilled: give the estimate back. */
  release(): void;
}

/**
 * A spend guard for kits that run many clips.
 *
 *   const budget = createBudget({ confirm: askUser });
 *   await budget.approve(clips.length * estimateCostUsd(5, "480p"));   // asks once above $5
 *   const hold = budget.reserve(estimate);                             // before each submit
 *   try { const r = await generate(req); hold.settle(r.costUsd); }
 *   catch (err) { hold.release(); throw err; }
 *
 * reserve() refuses anything past hardStopUsd, and refuses to cross confirmAboveUsd
 * unless approve() was confirmed first, so a kit cannot skip the question by accident.
 */
export function createBudget(opts: {
  confirmAboveUsd?: number;
  hardStopUsd?: number;
  confirm?: (plannedUsd: number) => Promise<boolean> | boolean;
} = {}) {
  const confirmAbove = opts.confirmAboveUsd ?? 5;
  const hardStop = opts.hardStopUsd ?? 20;
  let spent = 0;
  let confirmed = false;
  return {
    /** Check a planned batch up front, so the user is asked once, not mid-run. */
    async approve(plannedUsd: number): Promise<void> {
      if (spent + plannedUsd > hardStop) {
        throw new MischiefError(`Planned spend $${round(spent + plannedUsd)} is over the $${hardStop} hard stop.`);
      }
      if (!confirmed && spent + plannedUsd > confirmAbove) {
        if (!opts.confirm || !(await opts.confirm(round(spent + plannedUsd)))) {
          throw new MischiefError(`Planned spend $${round(spent + plannedUsd)} is over $${confirmAbove} and was not confirmed.`);
        }
        confirmed = true;
      }
    },
    /** Hold the estimate for one clip before submitting it. */
    reserve(estimateUsd: number): Reservation {
      if (spent + estimateUsd > hardStop) {
        throw new MischiefError(`Stopping: the next clip would take spend past the $${hardStop} hard stop.`);
      }
      if (!confirmed && spent + estimateUsd > confirmAbove) {
        throw new MischiefError(`Stopping: the next clip would take spend past $${confirmAbove}. Call approve() with the planned total first.`);
      }
      spent = round(spent + estimateUsd);
      let open = true;
      const close = (actualUsd: number) => {
        if (!open) return;
        open = false;
        spent = round(spent - estimateUsd + actualUsd);
      };
      return {
        settle: (actualUsd) => close(actualUsd ?? estimateUsd),
        release: () => close(0),
      };
    },
    get spentUsd() {
      return spent;
    },
  };
}

/** Runs fn over items with at most `limit` in flight. Results keep input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i]!, i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Internals

async function request(opts: ClientOptions, pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
  const apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new MischiefError("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.");
  const url = new URL(pathOrUrl, opts.baseUrl ?? OPENROUTER_BASE_URL);
  const headers = new Headers(init.headers);
  // Only send the key to OpenRouter, never to a third-party download URL.
  if (url.origin === new URL(opts.baseUrl ?? OPENROUTER_BASE_URL).origin) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  headers.set("X-Title", "mischief-template");
  const res = await fetch(url, { ...init, headers, signal: opts.signal });
  if (!res.ok) {
    const text = await res.text();
    throw new MischiefError(`OpenRouter ${res.status} on ${init.method ?? "GET"} ${url.pathname}: ${errorMessage(text)}`, res.status, text);
  }
  return res;
}

/** Retries reads (poll, download) on 429, 5xx and network errors. Never used for submit, which costs money. */
async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const status = err instanceof MischiefError ? err.status : undefined;
      const retryable = status === undefined ? !(err instanceof MischiefError) : status === 429 || status >= 500;
      if (!retryable || i >= attempts) throw err;
      await sleep(1_000 * 2 ** (i - 1), signal);
    }
  }
}

function errorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text);
    return parsed?.error?.message ?? text;
  } catch {
    return text.slice(0, 500);
  }
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** Detects JPEG, PNG and WebP from the first bytes. */
export function sniffMime(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  throw new MischiefError("Unrecognized image bytes: use JPEG, PNG or WebP.");
}

function mimeFromPath(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".png") return "image/png";
  throw new MischiefError(`Unsupported image type ${ext || "(none)"}: use .jpg, .png or .webp.`);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}
