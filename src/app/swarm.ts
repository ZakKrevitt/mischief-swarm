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
  shouldStopBatch,
  createBatchGuard,
  validateRequest,
  type ClientOptions,
  type Duration,
  type MischiefRequest,
  type MischiefResult,
  type Approval,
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
  // The approval commits the batch, so a second swarm started meanwhile counts this one's queued clips.
  const batch = await deps.budget.approve(estimateSwarmUsd(duration, resolution, moves.length));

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
  try {
    await deps.store.create(run, input.image);
  } catch (err) {
    batch.close();
    throw err;
  }
  deps.onChange?.(run);

  // Whatever the batch did not use (clips refused, or stopped early) goes back when it ends.
  const done = generateClips(run, input.image, deps, batch).finally(() => batch.close());
  return { run, done };
}

async function generateClips(run: Run, image: Uint8Array, deps: SwarmDeps, batch: Approval): Promise<Run> {
  const generate = deps.generate ?? mischiefGenerate;
  const dir = deps.store.dir(run.id);
  const save = async () => {
    await deps.store.save(run);
    deps.onChange?.(run);
  };
  // Saves after a submit are best effort: a failed write (disk full, EIO) is logged, not thrown,
  // so it can't reject the batch and crash the server with paid jobs in flight. The next save
  // writes the same state, and the page reads the live run from memory meanwhile.
  const saveOrLog = () => save().catch((err) => logSaveError(run, err));

  // Stop the batch on a bad key, no credits or no access (every later submit would fail the
  // same way), or after repeated server errors at submit, each of which may have been billed.
  const guard = createBatchGuard();
  let stopped: string | null = null;
  await mapWithConcurrency(run.clips, CONCURRENCY, async (clip) => {
    if (stopped) {
      clip.status = "failed";
      clip.costUsd = 0;
      clip.error = `Not sent: ${stopped}`;
      await saveOrLog();
      return;
    }
    let hold: Reservation;
    try {
      hold = deps.budget.reserve(clip.estimatedCostUsd, batch);
    } catch (err) {
      clip.status = "failed";
      clip.error = (err as Error).message;
      await saveOrLog();
      return;
    }
    clip.status = "generating";
    try {
      await save();
    } catch (err) {
      // Nothing was sent yet: give the hold back rather than leave it open and the clip stuck.
      hold.release();
      clip.status = "failed";
      clip.costUsd = 0;
      clip.error = `Not sent: could not save the run (${(err as Error).message}).`;
      return;
    }
    try {
      const result = await generate(
        { image, prompt: clip.prompt, duration: run.duration, resolution: run.resolution, seed: run.seed },
        {
          ...deps.clientOptions,
          onUpdate: (job) => {
            if (job.id && clip.jobId !== job.id) {
              clip.jobId = job.id;
              void saveOrLog();
            }
          },
        },
      );
      guard.succeeded();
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
      if (guard.failed(err)) {
        stopped ??= shouldStopBatch(err)
          ? (err as Error).message
          : "OpenRouter kept failing at submit, so the rest were held back rather than risk paying for more failures.";
      }
    }
    await saveOrLog();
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
  const approval = await deps.budget.approve(estimate);
  const hold = deps.budget.reserve(estimate, approval);
  approval.close(); // one clip: the hold now carries the whole amount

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
  try {
    await deps.store.save(run);
  } catch (err) {
    // Nothing was sent yet: give the hold back and say so, rather than leave it open.
    hold.release();
    finish.status = "failed";
    finish.costUsd = 0;
    finish.error = `Not sent: could not save the run (${(err as Error).message}).`;
    throw err;
  }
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
              void storeOrLog(deps.store, run);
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
    await storeOrLog(deps.store, run);
    deps.onChange?.(run);
    return run;
  })();
  return { run, done };
}

/**
 * Whether a failure was billed. The rules live in the shared client (billingOutcome in
 * src/mischief.ts, from OpenRouter's billing docs); this only maps them onto a clip:
 *   free     not_billed: refused before or at submit (4xx), or the job ended failed,
 *            cancelled or expired. The hold is released, cost 0.
 *   known    the job reported its cost before something later failed (writing the file).
 *   unknown  may_be_billed: a 5xx or network error on submit, a poll timeout, or a
 *            download error. The hold keeps the estimate, cost null (estimated).
 */
export type FailureOutcome = "free" | "known" | "unknown";

function recordFailure(item: { costUsd?: number | null }, err: unknown, hold: Reservation): FailureOutcome {
  if (typeof item.costUsd === "number") return "known";
  const outcome = hold.fail(err) === "not_billed" ? "free" : "unknown";
  item.costUsd = outcome === "free" ? 0 : null;
  return outcome;
}

/** A save whose failure must not stop the work: log it and carry on. */
function storeOrLog(store: RunStore, run: Run): Promise<void> {
  return store.save(run).catch((err) => logSaveError(run, err));
}

function logSaveError(run: Run, err: unknown): void {
  console.error(`Could not save run ${run.id}: ${(err as Error)?.message ?? err}`);
}

function failureMessage(err: unknown, outcome: FailureOutcome): string {
  const message = (err as Error)?.message ?? String(err);
  // The shared client already says so for some errors; say it once.
  if (outcome !== "unknown" || message.includes("openrouter.ai/activity")) return message;
  return `${message} It may still have been billed: check openrouter.ai/activity.`;
}
