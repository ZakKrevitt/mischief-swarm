/**
 * The swarm: one start image, eight camera moves, three clips in flight at a time.
 *
 * startSwarm() saves the run, checks the spend guard once for all eight clips, then
 * generates in the background and saves run.json after every change, so the web page
 * (or a script) can watch it by reading the run.
 */

import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import {
  createBudget,
  estimateCostUsd,
  generate as mischiefGenerate,
  mapWithConcurrency,
  MischiefError,
  validateRequest,
  type ClientOptions,
  type Duration,
  type MischiefRequest,
  type MischiefResult,
  type Reservation,
  type Resolution,
  DEFAULT_DURATION,
  DEFAULT_RESOLUTION,
} from "../mischief.ts";
import { MOVES, promptFor, type CameraMove } from "./moves.ts";
import { newRunId, writtenElsewhere, type Run, type RunStore } from "./runs.ts";
import {
  SEEDANCE_DURATION,
  SEEDANCE_RESOLUTION,
  estimateSeedanceUsd,
  seedanceModel,
  finishInSeedance,
  type SeedanceRequest,
  type SeedanceResult,
} from "./seedance.ts";

export const CONCURRENCY = 3;

export type GenerateFn = (req: MischiefRequest, opts?: ClientOptions) => Promise<MischiefResult>;
export type Budget = ReturnType<typeof createBudget>;

export interface SwarmInput {
  image: Uint8Array;
  /** image/jpeg, image/png or image/webp. */
  mime: string;
  sceneNote?: string;
  duration?: Duration;
  resolution?: Resolution;
  seed?: number;
  /** Which moves to run. Default: all eight. */
  moves?: readonly CameraMove[];
}

export interface SwarmDeps {
  store: RunStore;
  budget: Budget;
  /** Defaults to the real mischief client. Tests and mock mode pass their own. */
  generate?: GenerateFn;
  clientOptions?: ClientOptions;
  mock?: boolean;
  /** Called after every saved change. */
  onChange?: (run: Run) => void;
}

/** What a swarm will cost before it runs. */
export function estimateSwarmUsd(duration: Duration = DEFAULT_DURATION, resolution: Resolution = DEFAULT_RESOLUTION, count = MOVES.length): number {
  return Math.round(count * estimateCostUsd(duration, resolution) * 10_000) / 10_000;
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/**
 * Creates the run and starts generating. Resolves once the run is saved and the spend
 * guard has passed; `done` resolves when every clip has finished or failed.
 */
export async function startSwarm(input: SwarmInput, deps: SwarmDeps): Promise<{ run: Run; done: Promise<Run> }> {
  const duration = input.duration ?? DEFAULT_DURATION;
  const resolution = input.resolution ?? DEFAULT_RESOLUTION;
  const ext = EXT[input.mime];
  if (!ext) throw new MischiefError(`Unsupported image type ${input.mime}: use JPEG, PNG or WebP.`);
  if (input.image.byteLength === 0) throw new MischiefError("The start image is empty.");
  validateRequest({ image: input.image, prompt: "camera move", duration, resolution });

  const moves = input.moves ?? MOVES;
  const perClip = estimateCostUsd(duration, resolution);
  // One check for the whole batch, so the user is asked once, before anything is billed.
  await deps.budget.approve(estimateSwarmUsd(duration, resolution, moves.length));

  const sceneNote = (input.sceneNote ?? "").trim().slice(0, 400);
  const run: Run = {
    id: newRunId(),
    createdAt: new Date().toISOString(),
    image: `start.${ext}`,
    sceneNote,
    duration,
    resolution,
    seed: input.seed ?? Math.floor(Math.random() * 2 ** 31),
    mock: deps.mock ?? false,
    clips: moves.map((m) => ({
      moveId: m.id,
      label: m.label,
      prompt: promptFor(m, sceneNote),
      status: "queued",
      estimatedCostUsd: perClip,
    })),
    starred: null,
  };
  await deps.store.create(run, input.image);
  deps.onChange?.(run);

  const done = generateClips(run, input.image, deps);
  return { run, done };
}

async function generateClips(run: Run, image: Uint8Array, deps: SwarmDeps): Promise<Run> {
  const generate = deps.generate ?? mischiefGenerate;
  const dir = deps.store.dir(run.id);
  const save = async () => {
    await deps.store.save(run);
    deps.onChange?.(run);
  };

  await mapWithConcurrency(run.clips, CONCURRENCY, async (clip) => {
    let hold: Reservation;
    try {
      hold = deps.budget.reserve(clip.estimatedCostUsd);
    } catch (err) {
      clip.status = "failed";
      clip.error = (err as Error).message;
      await save();
      return;
    }
    clip.status = "generating";
    await save();
    try {
      const result = await generate(
        { image, prompt: clip.prompt, duration: run.duration, resolution: run.resolution, seed: run.seed },
        {
          ...deps.clientOptions,
          onUpdate: (job) => {
            if (job.id && clip.jobId !== job.id) {
              clip.jobId = job.id;
              void save();
            }
          },
        },
      );
      // Record the charge before writing the file, so a failed write still shows what was billed.
      hold.settle(result.costUsd);
      clip.jobId = result.job.id;
      clip.costUsd = result.costUsd;
      clip.wallTimeMs = result.wallTimeMs;
      if (result.video.byteLength > 0) {
        clip.file = `${clip.moveId}.mp4`;
        await writeFile(join(dir, clip.file), result.video);
      }
      clip.status = "done";
    } catch (err) {
      // Nothing is retried: every submit is a paid generation.
      const outcome = recordFailure(clip, err, hold);
      clip.status = "failed";
      clip.error = failureMessage(err, outcome);
    }
    await save();
  });
  return run;
}

/** Stars one clip, or clears the star with null. Only finished clips can be starred. */
export async function star(run: Run, moveId: string | null, store: RunStore): Promise<Run> {
  if (writtenElsewhere(run)) throw new MischiefError("This run is still generating in another process (npm run test-run). Star a take once it finishes.");
  if (moveId !== null) {
    const clip = run.clips.find((c) => c.moveId === moveId);
    if (!clip) throw new MischiefError(`No clip ${moveId} in run ${run.id}.`);
    if (clip.status !== "done") throw new MischiefError(`Clip ${moveId} has not finished, so it cannot be starred yet.`);
  }
  run.starred = moveId;
  await store.save(run);
  return run;
}

export type FinishFn = (req: SeedanceRequest, opts?: ClientOptions) => Promise<SeedanceResult>;

export interface FinishDeps {
  store: RunStore;
  budget: Budget;
  /** Defaults to the real Seedance call. Tests and mock mode pass their own. */
  finish?: FinishFn;
  clientOptions?: ClientOptions;
  model?: string;
  onChange?: (run: Run) => void;
}

/**
 * Sends the starred clip's start frame and prompt to Seedance. Resolves once the job is
 * recorded as generating; `done` resolves when the final clip is saved or has failed.
 */
export async function startFinish(run: Run, deps: FinishDeps): Promise<{ run: Run; done: Promise<Run> }> {
  if (!run.starred) throw new MischiefError("Star a clip first: Seedance finishes the starred one.");
  if (run.finish?.status === "generating") throw new MischiefError("A Seedance finish is already running for this run.");
  const clip = run.clips.find((c) => c.moveId === run.starred);
  if (!clip || clip.status !== "done") throw new MischiefError("The starred clip has not finished.");

  const model = deps.model ?? seedanceModel();
  const estimate = estimateSeedanceUsd(model, SEEDANCE_DURATION, SEEDANCE_RESOLUTION);
  await deps.budget.approve(estimate);
  const hold = deps.budget.reserve(estimate);

  // Keep an earlier finish (its take and its charge) instead of replacing it.
  if (run.finish) run.pastFinishes = [...(run.pastFinishes ?? []), run.finish];
  const attempt = (run.pastFinishes?.length ?? 0) + 1;

  run.finish = {
    model,
    moveId: clip.moveId,
    prompt: clip.prompt,
    status: "generating",
    duration: SEEDANCE_DURATION,
    resolution: SEEDANCE_RESOLUTION,
    estimatedCostUsd: estimate,
  };
  const finish = run.finish;
  run.writerPid = process.pid; // this process now owns the finish; see recoverInterrupted
  await deps.store.save(run);
  deps.onChange?.(run);

  const call = deps.finish ?? finishInSeedance;
  const dir = deps.store.dir(run.id);
  const done = (async () => {
    try {
      const result = await call(
        {
          image: join(dir, run.image),
          prompt: finish.prompt,
          model,
          duration: SEEDANCE_DURATION,
          resolution: SEEDANCE_RESOLUTION,
          seed: run.seed,
        },
        {
          ...deps.clientOptions,
          onUpdate: (job) => {
            if (job.id && finish.jobId !== job.id) {
              finish.jobId = job.id;
              void deps.store.save(run);
            }
          },
        },
      );
      hold.settle(result.costUsd);
      finish.jobId = result.job.id;
      finish.costUsd = result.costUsd;
      finish.wallTimeMs = result.wallTimeMs;
      await deps.store.save(run);
      if (result.video.byteLength > 0) {
        finish.file = `final-${clip.moveId}-${attempt}.mp4`;
        await writeFile(join(dir, finish.file), result.video);
      }
      finish.status = "done";
    } catch (err) {
      const outcome = recordFailure(finish, err, hold);
      finish.status = "failed";
      finish.error = failureMessage(err, outcome);
    }
    await deps.store.save(run);
    deps.onChange?.(run);
    return run;
  })();
  return { run, done };
}

/**
 * Whether a failure was billed, following OpenRouter's billing rules:
 *   free     a submit OpenRouter refused (4xx, or a local error before sending), or a job
 *            that ended failed, cancelled or expired. The hold is released, cost 0.
 *   known    the job completed and reported its cost before something later failed
 *            (writing the file). The hold was already settled with that cost.
 *   unknown  a 5xx or network error on submit, a poll timeout, or a download error: the job
 *            may have run and been billed. The hold keeps the estimate, cost null (estimated).
 */
export type FailureOutcome = "free" | "known" | "unknown";

const UNBILLED_JOB_STATES = new Set(["failed", "cancelled", "expired"]);

export function classifyFailure(err: unknown, accepted: boolean): FailureOutcome {
  if (err instanceof MischiefError) {
    if (err.job && UNBILLED_JOB_STATES.has(err.job.status)) return "free";
    if (!accepted && err.status !== undefined && err.status >= 400 && err.status < 500) return "free";
    if (!accepted && err.status === undefined && !err.job) return "free"; // refused locally, never sent
  }
  return "unknown";
}

function recordFailure(item: { jobId?: string; costUsd?: number | null }, err: unknown, hold: Reservation): FailureOutcome {
  if (typeof item.costUsd === "number") return "known";
  const outcome = classifyFailure(err, !!item.jobId);
  if (outcome === "free") {
    hold.release();
    item.costUsd = 0;
  } else {
    hold.settle(null);
    item.costUsd = null;
  }
  return outcome;
}

function failureMessage(err: unknown, outcome: FailureOutcome): string {
  const message = (err as Error)?.message ?? String(err);
  return outcome === "unknown" ? `${message} It may still have been billed: check openrouter.ai/activity.` : message;
}
