/**
 * Runs one swarm from the command line: the sample image through all eight camera
 * moves, then a contact sheet GIF and a line in media/runs.jsonl with the bill.
 *
 *   npm run test-run                                     samples/paper-path.jpg, 3 s at 480p
 *   npm run test-run -- samples/paper-path.jpg --duration 5 --resolution 720p
 *   npm run test-run -- --note "the goat chews, leaves sway"
 *   npm run test-run -- --mock                           no key, no spend
 *
 * The scene note comes from --note, else samples/<name>.swarm.txt, else none.
 * The run appears in the web app too (npm run dev), under Earlier runs.
 * media/runs/ is git-ignored; copy the run you want to publish into media/ (see README).
 */

import { appendFile, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { createBudget, estimateCostUsd, type Duration, type Resolution } from "../src/mischief.ts";
import { RunStore, billUsd } from "../src/app/runs.ts";
import { estimateSwarmUsd, startSwarm } from "../src/app/swarm.ts";
import { mockGenerate } from "../src/app/mock.ts";
import { buildContactSheet } from "./contact-sheet.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    note: { type: "string" },
    duration: { type: "string", default: "3" },
    resolution: { type: "string", default: "480p" },
    mock: { type: "boolean", default: false },
  },
});

const image = positionals[0] ?? "samples/paper-path.jpg";
const name = basename(image, extname(image));
const noteFile = join("samples", `${name}.swarm.txt`);
const sceneNote = values.note ?? (existsSync(noteFile) ? (await readFile(noteFile, "utf8")).trim() : "");
const duration = Number(values.duration) as Duration;
const resolution = values.resolution as Resolution;
const mime = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" }[extname(image).toLowerCase()];
if (!mime) throw new Error(`Use a .jpg, .png or .webp image, got ${image}.`);
if (!values.mock && !process.env.OPENROUTER_API_KEY) {
  throw new Error("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key, or pass --mock.");
}

console.log(`swarm: ${image}, 8 moves, ${duration} s at ${resolution}, about $${estimateSwarmUsd(duration, resolution)}${values.mock ? " (mock, nothing billed)" : ""}`);
if (sceneNote) console.log(`scene note: ${sceneNote}`);

const budget = createBudget({
  confirm: async (planned) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`This would spend $${planned} this session. Go ahead? [y/N] `);
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
  },
});
const store = new RunStore(join("media", "runs"));
const started = Date.now();
const { run, done } = await startSwarm(
  { image: new Uint8Array(await readFile(image)), mime, sceneNote, duration, resolution },
  {
    store,
    budget,
    mock: values.mock,
    generate: values.mock ? mockGenerate : undefined,
    onChange: (r) => {
      const counts = ["queued", "generating", "done", "failed"].map((s) => `${r.clips.filter((c) => c.status === s).length} ${s}`);
      process.stdout.write(`\r  ${counts.join(", ")}        `);
    },
  },
);
await done;
process.stdout.write("\n");

for (const c of run.clips) {
  const cost = c.status === "done" ? `$${c.costUsd ?? c.estimatedCostUsd}${c.costUsd == null ? " (est.)" : ""}, ${((c.wallTimeMs ?? 0) / 1000).toFixed(1)} s` : `failed: ${c.error}`;
  console.log(`  ${c.label.padEnd(10)} ${cost}`);
}

const bill = billUsd(run);
const wallS = Number(((Date.now() - started) / 1000).toFixed(1));
let sheet = "";
try {
  const { gif, labelled } = await buildContactSheet(run, store.dir(run.id));
  const mb = ((await stat(gif)).size / 1024 / 1024).toFixed(1);
  sheet = gif;
  console.log(`contact sheet: ${gif} (${mb} MB${labelled ? "" : ", unlabelled"})`);
} catch (err) {
  console.log(`contact sheet skipped: ${(err as Error).message.split("\n")[0]} (is ffmpeg installed?)`);
}

// Mock runs stay out of the cost log, which is for real spend.
if (!run.mock) await appendFile(
  join("media", "runs.jsonl"),
  JSON.stringify({
    at: new Date().toISOString(),
    run: run.id,
    mock: run.mock,
    image,
    scene_note: sceneNote,
    duration,
    resolution,
    clips_done: run.clips.filter((c) => c.status === "done").length,
    clips_failed: run.clips.filter((c) => c.status === "failed").length,
    cost_usd: bill.clipsUsd,
    cost_estimated: bill.estimated,
    estimated_cost_usd: estimateSwarmUsd(duration, resolution),
    per_clip_estimate_usd: estimateCostUsd(duration, resolution),
    wall_time_s: wallS,
    contact_sheet: sheet || null,
  }) + "\n",
);

console.log(`total ${run.mock ? "(mock, would cost) " : ""}$${bill.clipsUsd}${bill.estimated ? " (partly estimated)" : ""}, wall time ${wallS} s`);
console.log(`open it in the app: npm run dev${run.mock ? ":mock" : ""}, then http://localhost:3000/?run=${run.id}`);
