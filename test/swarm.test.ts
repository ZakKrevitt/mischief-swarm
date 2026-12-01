// Offline tests for the swarm engine. generate() is faked, so nothing is billed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBudget, MischiefError, type MischiefRequest, type MischiefResult } from "../src/mischief.ts";
import { MOVES, promptFor } from "../src/app/moves.ts";
import { RunStore, billUsd, isSettled, recoverInterrupted } from "../src/app/runs.ts";
import { CONCURRENCY, estimateSwarmUsd, startFinish, startSwarm, star } from "../src/app/swarm.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

async function tempStore() {
  const dir = await mkdtemp(join(tmpdir(), "swarm-test-"));
  return { store: new RunStore(join(dir, "runs")), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function fakeGenerate(opts: { fail?: (req: MischiefRequest) => boolean; cost?: number | null; delayMs?: number; waitForInFlight?: number } = {}) {
  const calls: MischiefRequest[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  // Optional barrier: the first calls wait until this many are in flight at once, so a test of
  // the concurrency limit doesn't depend on timing (under load a 5 ms clip can end before the next starts).
  let releaseWave: () => void = () => {};
  const wave = new Promise<void>((r) => (releaseWave = r));
  const fn = async (req: MischiefRequest, client?: { onUpdate?: (job: any) => void }): Promise<MischiefResult> => {
    calls.push(req);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      const id = `job-${calls.length}`;
      client?.onUpdate?.({ id, polling_url: "", status: "pending" });
      if (opts.waitForInFlight) {
        if (inFlight >= opts.waitForInFlight) releaseWave();
        await wave;
      }
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
      if (opts.fail?.(req)) throw new MischiefError("provider error");
      return {
        job: { id, polling_url: "", status: "completed" },
        video: new Uint8Array([9, 9, 9]),
        costUsd: opts.cost === undefined ? 0.016 : opts.cost,
        estimatedCostUsd: 0.015,
        wallTimeMs: 20_000,
        request: { prompt: req.prompt, duration: req.duration ?? 3, resolution: req.resolution ?? "480p", seed: req.seed },
      };
    } finally {
      inFlight--;
    }
  };
  return { fn, calls, maxInFlight: () => maxInFlight };
}

test("a swarm runs all eight moves, three at a time, and saves every clip", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const gen = fakeGenerate({ waitForInFlight: CONCURRENCY });
    const { run, done } = await startSwarm(
      { image: JPEG, mime: "image/jpeg", sceneNote: "  the goat   chews ", duration: 3, resolution: "480p" },
      { store, budget: createBudget(), generate: gen.fn },
    );
    assert.equal(run.clips.length, 8);
    await done;
    assert.equal(gen.calls.length, 8);
    assert.equal(gen.maxInFlight(), CONCURRENCY);
    assert.ok(isSettled(run));
    assert.ok(run.clips.every((c) => c.status === "done" && c.file === `${c.moveId}.mp4`));
    // Same image, length and size for every clip: only the camera move changes.
    assert.deepEqual(new Set(gen.calls.map((c) => `${c.duration}/${c.resolution}/${c.seed}`)).size, 1);
    assert.equal(gen.calls[0]!.prompt, "Slow steady dolly push in toward the centre of the frame. the goat chews");
    const dir = store.dir(run.id);
    assert.deepEqual([...(await readFile(join(dir, "push-in.mp4")))], [9, 9, 9]);
    assert.deepEqual([...(await readFile(join(dir, "start.jpg")))], [...JPEG]);
    const saved = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
    assert.equal(saved.clips[7].status, "done");
    assert.deepEqual(billUsd(run), { clipsUsd: 0.128, finishUsd: 0, totalUsd: 0.128, estimated: false });
  } finally {
    await cleanup();
  }
});

test("a failed clip is recorded, not retried, and the rest still finish", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const gen = fakeGenerate({ fail: (req) => req.prompt.startsWith(MOVES[2]!.prompt) });
    const budget = createBudget();
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget, generate: gen.fn });
    await done;
    assert.equal(gen.calls.length, 8);
    const failed = run.clips.filter((c) => c.status === "failed");
    assert.deepEqual(failed.map((c) => c.moveId), ["pan-left"]);
    assert.match(failed[0]!.error!, /provider error/);
    // The failed job was accepted (it has a job id), so its estimate stays held.
    assert.equal(budget.spentUsd, 0.016 * 7 + 0.015);
    // It may have been billed, so the run total counts its estimate too.
    assert.deepEqual(billUsd(run), { clipsUsd: 0.127, finishUsd: 0, totalUsd: 0.127, estimated: true });
  } finally {
    await cleanup();
  }
});

test("unreported cost falls back to the estimate and says so", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget: createBudget(), generate: fakeGenerate({ cost: null }).fn });
    await done;
    assert.deepEqual(billUsd(run), { clipsUsd: 0.12, finishUsd: 0, totalUsd: 0.12, estimated: true });
  } finally {
    await cleanup();
  }
});

test("the spend guard is checked once for the whole swarm before anything runs", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const gen = fakeGenerate();
    const budget = createBudget({ confirmAboveUsd: 0.1, hardStopUsd: 20, confirm: () => false });
    await assert.rejects(startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget, generate: gen.fn }), /not confirmed/);
    assert.equal(gen.calls.length, 0);
    assert.deepEqual(await store.list(), []);

    const hard = createBudget({ hardStopUsd: 0.1 });
    await assert.rejects(startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget: hard, generate: gen.fn }), /hard stop/);
    assert.equal(gen.calls.length, 0);
  } finally {
    await cleanup();
  }
});

test("bad input fails before anything is saved or billed", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const gen = fakeGenerate();
    await assert.rejects(startSwarm({ image: JPEG, mime: "image/gif" }, { store, budget: createBudget(), generate: gen.fn }), /Unsupported image type/);
    await assert.rejects(startSwarm({ image: new Uint8Array(), mime: "image/jpeg" }, { store, budget: createBudget(), generate: gen.fn }), /empty/);
    await assert.rejects(startSwarm({ image: JPEG, mime: "image/jpeg", duration: 4 as any }, { store, budget: createBudget(), generate: gen.fn }), /duration/);
    assert.equal(gen.calls.length, 0);
  } finally {
    await cleanup();
  }
});

test("starring needs a finished clip; Seedance finishes the starred one", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const budget = createBudget();
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg", sceneNote: "leaves sway" }, { store, budget, generate: fakeGenerate().fn });
    await assert.rejects(startFinish(run, { store, budget }), /Star a clip first/);
    await done;
    await assert.rejects(star(run, "nope", store), /No clip/);
    await star(run, "orbit", store);
    assert.equal(run.starred, "orbit");

    const finishCalls: any[] = [];
    const finish = async (req: any) => {
      finishCalls.push(req);
      return { job: { id: "sd-1", polling_url: "", status: "completed" as const }, video: new Uint8Array([7]), costUsd: 0.7, estimatedCostUsd: 0.756, wallTimeMs: 90_000 };
    };
    const started = await startFinish(run, { store, budget, finish });
    assert.equal(run.finish?.status, "generating");
    await assert.rejects(startFinish(run, { store, budget, finish }), /already running/);
    await started.done;
    assert.equal(finishCalls.length, 1);
    assert.equal(finishCalls[0].prompt, promptFor(MOVES.find((m) => m.id === "orbit")!, "leaves sway"));
    assert.equal(finishCalls[0].image, join(store.dir(run.id), "start.jpg"));
    assert.equal(run.finish?.status, "done");
    assert.ok(existsSync(join(store.dir(run.id), "final-orbit-1.mp4")));
    assert.equal(billUsd(run).finishUsd, 0.7);

    // A second final keeps the first take and both charges.
    const again = await startFinish(run, { store, budget, finish });
    await again.done;
    assert.equal(run.pastFinishes?.length, 1);
    assert.ok(existsSync(join(store.dir(run.id), "final-orbit-1.mp4")));
    assert.ok(existsSync(join(store.dir(run.id), "final-orbit-2.mp4")));
    assert.equal(billUsd(run).finishUsd, 1.4);

    await star(run, null, store);
    assert.equal(run.starred, null);
  } finally {
    await cleanup();
  }
});

test("a rejected Seedance submit gives its budget hold back", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const budget = createBudget();
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget, generate: fakeGenerate().fn });
    await done;
    await star(run, "push-in", store);
    const before = budget.spentUsd;
    const { done: finished } = await startFinish(run, { store, budget, finish: async () => { throw new MischiefError("OpenRouter 400", 400, undefined, undefined, "submit"); } });
    await finished;
    assert.equal(run.finish?.status, "failed");
    assert.equal(budget.spentUsd, before);
  } finally {
    await cleanup();
  }
});

test("the swarm estimate matches the price table", () => {
  assert.equal(estimateSwarmUsd(3, "480p"), 0.12);
  assert.equal(estimateSwarmUsd(5, "720p"), 0.4);
});

test("run ids cannot escape the runs folder", async () => {
  const { store, cleanup } = await tempStore();
  try {
    assert.throws(() => store.dir("../../etc"), /Bad run id/);
    assert.equal(await store.get("../x"), undefined);
  } finally {
    await cleanup();
  }
});

test("an accepted clip that fails later still counts in the bill; a rejected one does not", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget: createBudget(), generate: fakeGenerate().fn });
    await done;
    run.clips[0]!.status = "failed"; // accepted (has a job id), cost reported
    run.clips[1]!.status = "failed"; // accepted, cost unknown
    run.clips[1]!.costUsd = null;
    run.clips[2]!.status = "failed"; // rejected at submit: free
    delete run.clips[2]!.jobId;
    run.clips[2]!.costUsd = undefined;
    const bill = billUsd(run);
    assert.equal(bill.clipsUsd, Math.round((0.016 * 6 + 0.015) * 10_000) / 10_000);
    assert.equal(bill.estimated, true);
  } finally {
    await cleanup();
  }
});

test("failures release or keep their budget hold the way OpenRouter bills them", async () => {
  const job = (status: string) => ({ id: "j", polling_url: "", status }) as any;
  const cases: { name: string; accepted: boolean; err: unknown; free: boolean }[] = [
    // Errors carry the phase the shared client tags them with; billingOutcome decides from it.
    { name: "400 at submit", accepted: false, err: new MischiefError("bad", 400, undefined, undefined, "submit"), free: true },
    { name: "429 at submit", accepted: false, err: new MischiefError("slow down", 429, undefined, undefined, "submit"), free: true },
    { name: "503 at submit", accepted: false, err: new MischiefError("busy", 503, undefined, undefined, "submit"), free: false },
    { name: "network error at submit", accepted: false, err: new MischiefError("fetch failed", undefined, undefined, undefined, "submit"), free: false },
    { name: "refused before sending", accepted: false, err: new MischiefError("bad image", undefined, undefined, undefined, "prepare"), free: true },
    { name: "unknown error", accepted: false, err: new TypeError("fetch failed"), free: false },
    { name: "job failed", accepted: true, err: new MischiefError("Job j failed", undefined, undefined, job("failed"), "job"), free: true },
    { name: "job cancelled", accepted: true, err: new MischiefError("Job j cancelled", undefined, undefined, job("cancelled"), "job"), free: true },
    { name: "poll timeout", accepted: true, err: new MischiefError("Timed out", undefined, undefined, job("in_progress"), "poll"), free: false },
    { name: "download error", accepted: true, err: new MischiefError("OpenRouter 500", 500, undefined, job("completed"), "download"), free: false },
  ];
  for (const c of cases) {
    const { store, cleanup } = await tempStore();
    try {
      const budget = createBudget();
      const generate = async (_req: MischiefRequest, client?: { onUpdate?: (job: any) => void }): Promise<MischiefResult> => {
        if (c.accepted) client?.onUpdate?.({ id: "j", polling_url: "", status: "pending" });
        throw c.err;
      };
      const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg", moves: [MOVES[0]!] }, { store, budget, generate });
      await done;
      const clip = run.clips[0]!;
      assert.equal(clip.status, "failed", c.name);
      assert.equal(budget.spentUsd, c.free ? 0 : 0.015, c.name);
      assert.equal(billUsd(run).clipsUsd, c.free ? 0 : 0.015, c.name);
      assert.equal(/openrouter\.ai\/activity/.test(clip.error!), !c.free, c.name);
    } finally {
      await cleanup();
    }
  }
});

test("after a restart, clips and finishes left generating are settled as failed", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget: createBudget(), generate: fakeGenerate().fn });
    await done;
    run.clips[0]!.status = "queued";
    run.clips[0]!.costUsd = undefined;
    run.clips[1]!.status = "generating";
    run.clips[1]!.costUsd = undefined;
    run.starred = "orbit";
    run.finish = { model: "m", moveId: "orbit", prompt: "p", status: "generating", duration: 5, resolution: "720p", estimatedCostUsd: 0.756, jobId: "sd" };
    await store.save(run);

    const fresh = new RunStore(store.root); // a new process reads run.json from disk
    assert.deepEqual(await recoverInterrupted(fresh), [run.id]);
    const after = (await fresh.get(run.id))!;
    assert.ok(isSettled(after));
    assert.equal(after.clips[0]!.status, "failed");
    assert.match(after.clips[1]!.error!, /openrouter\.ai\/activity/);
    assert.equal(after.finish!.status, "failed");
    // The queued clip was never sent (free); the generating ones may have been billed.
    assert.equal(billUsd(after).clipsUsd, Math.round((0.016 * 6 + 0.015) * 10_000) / 10_000);
    assert.equal(billUsd(after).finishUsd, 0.756);
    assert.deepEqual(await recoverInterrupted(fresh), []);
  } finally {
    await cleanup();
  }
});

test("a restart leaves alone a run another live process is still generating", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget: createBudget(), generate: fakeGenerate().fn });
    await done;
    run.clips[0]!.status = "generating";
    run.writerPid = process.ppid; // a process that is certainly running: npm run test-run, say
    await store.save(run);
    const fresh = new RunStore(store.root);
    assert.deepEqual(await recoverInterrupted(fresh), []);
    assert.equal((await fresh.get(run.id))!.clips[0]!.status, "generating");

    run.writerPid = 2 ** 22 + 1; // above Linux's pid_max, so no such process
    await store.save(run);
    const later = new RunStore(store.root);
    assert.deepEqual(await recoverInterrupted(later), [run.id]);
    assert.equal((await later.get(run.id))!.clips[0]!.status, "failed");
  } finally {
    await cleanup();
  }
});

test("a run another live process is still writing cannot be starred, so its next save cannot erase the star", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget: createBudget(), generate: fakeGenerate().fn });
    await done;
    run.clips[7]!.status = "generating";
    run.writerPid = process.ppid; // the CLI, still running
    await assert.rejects(star(run, "push-in", store), /another process/);
    run.writerPid = process.pid; // this process's own run: starring mid-run is fine
    assert.equal((await star(run, "push-in", store)).starred, "push-in");
  } finally {
    await cleanup();
  }
});

test("a bad key stops the rest of the swarm instead of failing every clip the same way", async () => {
  const { store, cleanup } = await tempStore();
  try {
    let calls = 0;
    const generate = async (): Promise<MischiefResult> => {
      calls++;
      throw new MischiefError("OpenRouter 401 on POST /api/v1/videos: bad key", 401, undefined, undefined, "submit");
    };
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget: createBudget(), generate });
    await done;
    assert.equal(calls, CONCURRENCY); // only the first wave was sent
    assert.ok(run.clips.every((c) => c.status === "failed"));
    assert.equal(run.clips.filter((c) => c.error!.startsWith("Not sent:")).length, 8 - CONCURRENCY);
    assert.equal(billUsd(run).clipsUsd, 0);
  } finally {
    await cleanup();
  }
});

test("a second swarm started while the first is queued counts the first, so no approved clip is refused later", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const budget = createBudget({ confirmAboveUsd: 0.2 }); // two $0.12 swarms cross it together
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const generate = async (req: MischiefRequest): Promise<MischiefResult> => {
      await gate;
      return fakeGenerate().fn(req);
    };
    const first = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget, generate });
    // Before, this passed (only in-flight holds counted) and both swarms lost clips later.
    await assert.rejects(startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget, generate }), /not confirmed/);
    release();
    await first.done;
    assert.equal(first.run.clips.filter((c) => c.status === "done").length, 8);
    assert.equal(budget.committedUsd, 0); // the batch gave back nothing it had not used
  } finally {
    await cleanup();
  }
});

test("the activity-page warning appears once, even when the client already gives it", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const generate = async (): Promise<MischiefResult> => {
      throw new MischiefError("OpenRouter 502 on POST /api/v1/videos. The job may have started: check https://openrouter.ai/activity.", 502, undefined, undefined, "submit");
    };
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg", moves: [MOVES[0]!] }, { store, budget: createBudget(), generate });
    await done;
    assert.equal(run.clips[0]!.error!.match(/openrouter\.ai\/activity/g)!.length, 1);
  } finally {
    await cleanup();
  }
});

test("if the run cannot be saved before a submit, the clip is not sent and its hold goes back", async () => {
  const { store, cleanup } = await tempStore();
  try {
    let failed = false;
    const realSave = store.save.bind(store);
    store.save = (run) => {
      if (!failed && run.clips[0]?.status === "generating") {
        failed = true;
        return Promise.reject(new Error("disk full"));
      }
      return realSave(run);
    };
    const budget = createBudget();
    const fake = fakeGenerate();
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg", moves: MOVES.slice(0, 2) }, { store, budget, generate: fake.fn });
    await done;
    assert.equal(run.clips[0]!.status, "failed");
    assert.match(run.clips[0]!.error!, /Not sent: could not save the run \(disk full\)/);
    assert.equal(run.clips[1]!.status, "done");
    assert.equal(budget.spentUsd, run.clips[1]!.costUsd); // only the clip that ran
    assert.equal(budget.committedUsd, 0);
  } finally {
    await cleanup();
  }
});

test("a failed save while a clip is generating is logged, not thrown, so the run still settles", async () => {
  const { store, cleanup } = await tempStore();
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  const realError = console.error;
  console.error = () => {}; // the expected "Could not save run" lines
  try {
    const realSave = store.save.bind(store);
    // Fail exactly the saves made from inside onUpdate (store.save is called synchronously there).
    let inUpdate = false;
    let failedSaves = 0;
    store.save = (run) => (inUpdate ? (failedSaves++, Promise.reject(new Error("EIO"))) : realSave(run));
    const update = (client: { onUpdate?: (job: any) => void } | undefined, id: string) => {
      inUpdate = true;
      try {
        client?.onUpdate?.({ id, polling_url: "", status: "pending" });
      } finally {
        inUpdate = false;
      }
    };
    const generate = async (req: MischiefRequest, client?: { onUpdate?: (job: any) => void }): Promise<MischiefResult> => {
      update(client, `job-${req.prompt.length}`);
      return fakeGenerate().fn(req);
    };
    const finish = async (_req: unknown, client?: { onUpdate?: (job: any) => void }) => {
      update(client, "sd");
      return { job: { id: "sd", polling_url: "", status: "completed" as const }, video: new Uint8Array([1]), costUsd: 0.75, estimatedCostUsd: 0.756, wallTimeMs: 1 };
    };
    const budget = createBudget();
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget, generate });
    await done;
    assert.ok(isSettled(run));
    assert.equal(run.clips.filter((c) => c.status === "done").length, 8);
    await star(run, "orbit", store);
    const f = await startFinish(run, { store, budget, finish: finish as any });
    await f.done;
    assert.equal(run.finish!.status, "done");
    await new Promise((r) => setImmediate(r));
    assert.equal(failedSaves, 9); // one per clip, one for the finish
    assert.deepEqual(unhandled, []);
    assert.equal(budget.committedUsd, 0);
  } finally {
    console.error = realError;
    process.off("unhandledRejection", onUnhandled);
    await cleanup();
  }
});

test("repeated server errors at submit stop the batch, so an outage can't keep billing failures", async () => {
  const { store, cleanup } = await tempStore();
  try {
    let calls = 0;
    const generate = async (): Promise<MischiefResult> => {
      calls++;
      throw new MischiefError("OpenRouter 502 on POST /api/v1/videos", 502, undefined, undefined, "submit");
    };
    const budget = createBudget();
    const { run, done } = await startSwarm({ image: JPEG, mime: "image/jpeg" }, { store, budget, generate });
    await done;
    // Three in a row stop it; clips already in flight may add up to CONCURRENCY - 1 more.
    assert.ok(calls >= 3 && calls <= 3 + CONCURRENCY - 1, `calls ${calls}`);
    const notSent = run.clips.filter((c) => c.error!.startsWith("Not sent:"));
    assert.equal(notSent.length, 8 - calls);
    assert.ok(notSent.every((c) => c.costUsd === 0 && /kept failing/.test(c.error!)));
    assert.equal(budget.spentUsd, Math.round(calls * 0.015 * 1000) / 1000); // each 5xx may have billed
    assert.equal(budget.committedUsd, 0);
  } finally {
    await cleanup();
  }
});
