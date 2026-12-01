/**
 * Runs on disk. Each swarm is a folder under media/runs/<id>/ holding the start image,
 * the clips and run.json, so a run survives a restart and the files can be shared as-is.
 *
 * A clip moves through one explicit state machine:
 *   queued -> generating -> done
 *                        -> failed
 * The Seedance finish has its own: (none) -> generating -> done | failed.
 */

import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Duration, Resolution } from "../mischief.ts";

export type ClipStatus = "queued" | "generating" | "done" | "failed";
export type FinishStatus = "generating" | "done" | "failed";

export interface Clip {
  moveId: string;
  label: string;
  prompt: string;
  status: ClipStatus;
  jobId?: string;
  /** File name inside the run folder, once downloaded. */
  file?: string;
  /** Cost reported by OpenRouter, or null when it was not reported. */
  costUsd?: number | null;
  estimatedCostUsd: number;
  wallTimeMs?: number;
  error?: string;
}

export interface Finish {
  model: string;
  moveId: string;
  prompt: string;
  status: FinishStatus;
  duration: number;
  resolution: string;
  jobId?: string;
  file?: string;
  costUsd?: number | null;
  estimatedCostUsd: number;
  wallTimeMs?: number;
  error?: string;
}

export interface Run {
  id: string;
  createdAt: string;
  /** File name of the start image inside the run folder. */
  image: string;
  sceneNote: string;
  duration: Duration;
  resolution: Resolution;
  /** Sent with every clip. mischief does not promise the same clip for the same seed (probed), so it is a record, not a lock. */
  seed: number;
  /** True when the clips came from the offline mock, not from OpenRouter. */
  mock: boolean;
  clips: Clip[];
  starred: string | null;
  /** The process generating for this run (the server, or npm run test-run). A restart leaves its run alone while it lives. */
  writerPid?: number;
  /** The latest Seedance finish. */
  finish?: Finish;
  /** Earlier finishes, oldest first. Kept so their takes and charges are never lost. */
  pastFinishes?: Finish[];
}

/**
 * True while another live process (npm run test-run) is still writing this run. Its saves
 * would overwrite any change made here, so the app leaves such a run read-only until it settles.
 */
export function writtenElsewhere(run: Run): boolean {
  return !isSettled(run) && otherProcessAlive(run.writerPid);
}

/** A run is finished when no clip is still waiting or generating. */
export function isSettled(run: Run): boolean {
  return run.clips.every((c) => c.status === "done" || c.status === "failed");
}

/**
 * What the run has cost so far, matching the spend guard:
 *   done                  the reported cost, or the estimate when none came back
 *   failed, costUsd 0     free (refused at submit, or the job failed, was cancelled or expired)
 *   failed, costUsd null  may have been billed (server error, timeout, download error): the estimate
 *   failed, a number      billed before a later step failed
 * A clip still queued or generating counts nothing yet.
 */
export function billUsd(run: Run): { clipsUsd: number; finishUsd: number; totalUsd: number; estimated: boolean } {
  let estimated = false;
  const charge = (item: { status: string; costUsd?: number | null; estimatedCostUsd: number }): number => {
    if (item.status !== "done" && item.status !== "failed") return 0;
    if (typeof item.costUsd === "number") return item.costUsd;
    if (item.status === "failed" && item.costUsd === undefined) return 0; // never submitted
    estimated = true;
    return item.estimatedCostUsd;
  };
  const clipsUsd = run.clips.reduce((sum, c) => sum + charge(c), 0);
  const finishes = [...(run.pastFinishes ?? []), ...(run.finish ? [run.finish] : [])];
  const finishUsd = finishes.reduce((sum, f) => sum + charge(f), 0);
  return { clipsUsd: round(clipsUsd), finishUsd: round(finishUsd), totalUsd: round(clipsUsd + finishUsd), estimated };
}

export function newRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

/**
 * Stores runs as JSON next to their media. Writes are atomic (temp file, then rename).
 *
 * Runs this process created are live objects that its swarms update in place, so they are
 * always served from memory. Any other run (from npm run test-run, or an earlier server) is
 * re-read whenever its run.json changes on disk, so a run still going in the CLI keeps updating.
 */
export class RunStore {
  private cache = new Map<string, { run: Run; version: string }>();
  private owned = new Set<string>();
  private writes = new Map<string, Promise<void>>();

  constructor(readonly root: string) {}

  dir(id: string): string {
    if (!/^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/.test(id)) throw new Error(`Bad run id: ${id}`);
    return join(this.root, id);
  }

  async create(run: Run, image: Uint8Array): Promise<Run> {
    await mkdir(this.dir(run.id), { recursive: true });
    await writeFile(join(this.dir(run.id), run.image), image);
    run.writerPid = process.pid;
    this.owned.add(run.id);
    await this.save(run);
    return run;
  }

  async get(id: string): Promise<Run | undefined> {
    const cached = this.cache.get(id);
    if (cached && this.owned.has(id)) return cached.run;
    let file: string;
    try {
      file = join(this.dir(id), "run.json");
    } catch {
      return undefined;
    }
    if (!existsSync(file)) return cached?.run;
    const version = fileVersion(await stat(file));
    if (cached && cached.version === version) return cached.run;
    const run = JSON.parse(await readFile(file, "utf8")) as Run;
    this.cache.set(id, { run, version });
    return run;
  }

  async list(): Promise<Run[]> {
    if (!existsSync(this.root)) return [];
    const ids = (await readdir(this.root)).filter((n) => /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/.test(n));
    const runs = await Promise.all(ids.map((id) => this.get(id)));
    return runs.filter((r): r is Run => r !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Saves a run. Writes to the same run are queued so a slow write never lands after a newer one. */
  save(run: Run): Promise<void> {
    const entry = { run, version: this.cache.get(run.id)?.version ?? "" };
    this.cache.set(run.id, entry);
    const previous = this.writes.get(run.id) ?? Promise.resolve();
    const next = previous.then(async () => {
      const file = join(this.dir(run.id), "run.json");
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(run, null, 2));
      await rename(tmp, file);
      // Our own write is not a change from elsewhere: remember its time so get() keeps this object.
      entry.version = fileVersion(await stat(file));
    });
    this.writes.set(run.id, next.catch(() => {}));
    return next;
  }
}

/**
 * Identifies one write of run.json. mtime alone misses two writes in the same clock tick
 * (coarse on some filesystems), so the inode (new on every atomic rename) and size count too.
 */
function fileVersion(st: { ino: number; size: number; mtimeMs: number }): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}`;
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

/** True when another process with this pid is still running (EPERM means it exists but is not ours). */
export function otherProcessAlive(pid: number | undefined): boolean {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * After a restart, the process that was waiting on a run's jobs is gone. Mark them failed so
 * the page stops polling and the run can be finished again. A run whose writer is another
 * process that is still alive (npm run test-run going while the server starts) is left alone.
 * A queued clip was never sent, so it is free. A generating clip or finish may have been
 * submitted, so it keeps its estimate in the bill and says to check openrouter.ai/activity.
 */
export async function recoverInterrupted(store: RunStore): Promise<string[]> {
  const fixed: string[] = [];
  const note = "Interrupted by a server restart. It may still have been billed: check openrouter.ai/activity.";
  for (const run of await store.list()) {
    if (otherProcessAlive(run.writerPid)) continue;
    let changed = false;
    for (const clip of run.clips) {
      if (clip.status === "queued") {
        clip.status = "failed";
        clip.error = "Not sent: the server restarted first.";
        changed = true;
      } else if (clip.status === "generating") {
        clip.status = "failed";
        clip.costUsd ??= null;
        clip.error = note;
        changed = true;
      }
    }
    if (run.finish?.status === "generating") {
      run.finish.status = "failed";
      run.finish.costUsd ??= null;
      run.finish.error = note;
      changed = true;
    }
    if (changed) {
      await store.save(run);
      fixed.push(run.id);
    }
  }
  return fixed;
}
