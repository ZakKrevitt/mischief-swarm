// Offline tests for the web app's HTTP API. generate() and the Seedance call are faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { createApp, type ServerOptions } from "../src/app/server.ts";
import type { MischiefRequest, MischiefResult } from "../src/mischief.ts";

// generate() is faked, so this key is never sent anywhere; real mode just needs one to be set.
process.env.OPENROUTER_API_KEY ||= "test-key";

const JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString("base64")}`;

const generate = async (req: MischiefRequest): Promise<MischiefResult> => ({
  job: { id: "j", polling_url: "", status: "completed" },
  video: new Uint8Array(Array.from({ length: 100 }, (_, i) => i)),
  costUsd: 0.015,
  estimatedCostUsd: 0.015,
  wallTimeMs: 18_000,
  request: { prompt: req.prompt, duration: 3, resolution: "480p" },
});
const finish = async () => ({ job: { id: "s", polling_url: "", status: "completed" as const }, video: new Uint8Array([1]), costUsd: 0.75, estimatedCostUsd: 0.756, wallTimeMs: 60_000 });

async function withServer(opts: ServerOptions, fn: (base: string) => Promise<void>) {
  const dir = opts.mediaRoot ?? (await mkdtemp(join(tmpdir(), "swarm-server-")));
  const server = createApp({ mediaRoot: dir, mock: true, generate, finish, ...opts });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(base);
  } finally {
    server.close();
    if (!opts.mediaRoot) await rm(dir, { recursive: true, force: true });
  }
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function settled(base: string, id: string) {
  for (let i = 0; i < 200; i++) {
    const run = await (await fetch(`${base}/api/runs/${id}`)).json();
    if (run.settled && run.finish?.status !== "generating") return run;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("run did not settle");
}

test("the page, config and a full run: create, poll, star, finish, play", async () => {
  await withServer({}, async (base) => {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Contact sheet/);
    const config = await (await fetch(`${base}/api/config`)).json();
    assert.equal(config.moves.length, 8);
    assert.deepEqual(config.defaults, { duration: 3, resolution: "480p" });

    const created = await post(`${base}/api/runs`, { image: JPEG_DATA_URL, sceneNote: "leaves sway", duration: 3, resolution: "480p" });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    let run = await settled(base, id);
    assert.equal(run.clips.filter((c: any) => c.status === "done").length, 8);
    assert.equal(run.bill.clipsUsd, 0.12);

    const starred = await (await post(`${base}/api/runs/${id}/star`, { moveId: "tilt-up" })).json();
    assert.equal(starred.starred, "tilt-up");
    assert.equal((await post(`${base}/api/runs/${id}/finish`, {})).status, 202);
    run = await settled(base, id);
    assert.equal(run.finish.status, "done");
    assert.equal(run.bill.totalUsd, 0.87);

    // Video with byte ranges, which Safari needs.
    const partial = await fetch(`${base}/media/runs/${id}/push-in.mp4`, { headers: { Range: "bytes=10-19" } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 10-19/100");
    assert.deepEqual([...new Uint8Array(await partial.arrayBuffer())], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);

    const list = await (await fetch(`${base}/api/runs`)).json();
    assert.equal(list[0].id, id);
  });
});

test("bad requests get a clear 400 and paths cannot escape", async () => {
  await withServer({}, async (base) => {
    const noImage = await post(`${base}/api/runs`, { image: "data:image/gif;base64,R0lG" });
    assert.equal(noImage.status, 400);
    assert.match((await noImage.json()).error, /JPEG, PNG or WebP/);
    const badDuration = await post(`${base}/api/runs`, { image: JPEG_DATA_URL, duration: 10 });
    assert.equal(badDuration.status, 400);
    assert.equal((await fetch(`${base}/api/runs/nope`)).status, 404);
    assert.equal((await fetch(`${base}/media/runs/..%2F..%2Fetc/passwd`)).status, 404);
    assert.equal((await fetch(`${base}/media/runs/20261201-000000-abcd/run.json`)).status, 404);
  });
});

test("above the confirm line the page must confirm, and the hard stop holds", async () => {
  await withServer({ mock: false, confirmAboveUsd: 0.1, hardStopUsd: 0.2 }, async (base) => {
    const first = await post(`${base}/api/runs`, { image: JPEG_DATA_URL });
    assert.equal(first.status, 409);
    assert.equal((await first.json()).needsConfirm, true);
    const confirmed = await post(`${base}/api/runs`, { image: JPEG_DATA_URL, confirmed: true });
    assert.equal(confirmed.status, 201);
    await settled(base, (await confirmed.json()).id);
    const second = await post(`${base}/api/runs`, { image: JPEG_DATA_URL, confirmed: true });
    assert.equal(second.status, 400);
    assert.match((await second.json()).error, /hard stop/);
  });
});

test("without a key, real mode refuses to run and says how to fix it", async () => {
  const saved = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    await withServer({ mock: false }, async (base) => {
      const res = await post(`${base}/api/runs`, { image: JPEG_DATA_URL });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /OPENROUTER_API_KEY/);
    });
  } finally {
    if (saved !== undefined) process.env.OPENROUTER_API_KEY = saved;
  }
});

test("mock mode has no spend limits, since it spends nothing", async () => {
  await withServer({ mock: true, confirmAboveUsd: 0.1, hardStopUsd: 0.2 }, async (base) => {
    for (let i = 0; i < 3; i++) {
      const res = await post(`${base}/api/runs`, { image: JPEG_DATA_URL });
      assert.equal(res.status, 201);
      await settled(base, (await res.json()).id);
    }
  });
});

/** A raw request, so the test can set Host and Origin the way a browser on another site would. */
function raw(base: string, path: string, headers: Record<string, string>, body = ""): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { method: "POST", headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("another website cannot start a paid run", async () => {
  let calls = 0;
  const counting = async (req: MischiefRequest) => (calls++, generate(req));
  await withServer({ mock: false, generate: counting }, async (base) => {
    const host = new URL(base).host;
    const body = JSON.stringify({ image: JPEG_DATA_URL, confirmed: true });
    // A plain HTML form can send text/plain, and its Origin is the other site.
    assert.equal(await raw(base, "/api/runs", { Host: host, Origin: "https://evil.example", "Content-Type": "text/plain" }, body), 403);
    assert.equal(await raw(base, "/api/runs", { Host: host, Origin: "null", "Content-Type": "application/json" }, body), 403);
    // No Origin, but not JSON either: a form post from a browser that leaves Origin off.
    assert.equal(await raw(base, "/api/runs", { Host: host, "Content-Type": "text/plain" }, body), 415);
    // DNS rebinding: the attacker's name pointed at 127.0.0.1.
    assert.equal(await raw(base, "/api/runs", { Host: "evil.example:3000", Origin: "http://evil.example:3000", "Content-Type": "application/json" }, body), 403);
    assert.equal(calls, 0);
    // The app's own page still works.
    assert.equal(await raw(base, "/api/runs", { Host: host, Origin: base, "Content-Type": "application/json" }, body), 201);
    const [latest] = await (await fetch(`${base}/api/runs`)).json();
    await settled(base, latest.id);
  });
});

test("a mock run cannot be finished by a real server, so a 'free' button never spends", async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-server-"));
  try {
    let id = "";
    await withServer({ mediaRoot: dir, mock: true }, async (base) => {
      id = (await (await post(`${base}/api/runs`, { image: JPEG_DATA_URL })).json()).id;
      await settled(base, id);
      await post(`${base}/api/runs/${id}/star`, { moveId: "orbit" });
    });
    let finishes = 0;
    await withServer({ mediaRoot: dir, mock: false, finish: async () => (finishes++, finish()) }, async (base) => {
      const res = await post(`${base}/api/runs/${id}/finish`, { confirmed: true });
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /mock mode/);
    });
    assert.equal(finishes, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a run written by another process (npm run test-run) keeps updating in the app", async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-server-"));
  try {
    let id = "";
    await withServer({ mediaRoot: dir }, async (base) => {
      id = (await (await post(`${base}/api/runs`, { image: JPEG_DATA_URL })).json()).id;
      await settled(base, id);
    });
    const file = join(dir, "runs", id, "run.json");
    // The API reports settled from memory; wait until the last save has reached the disk too.
    let onDisk = JSON.parse(await readFile(file, "utf8"));
    for (let i = 0; i < 100 && !onDisk.clips.every((c: any) => c.status === "done"); i++) {
      await new Promise((r) => setTimeout(r, 10));
      onDisk = JSON.parse(await readFile(file, "utf8"));
    }
    onDisk.clips[0].status = "generating";
    await writeFile(file, JSON.stringify(onDisk));
    await withServer({ mediaRoot: dir }, async (base) => {
      // This server restarted mid-run, so recovery marks the clip failed; the "CLI" then finishes it.
      assert.equal((await (await fetch(`${base}/api/runs/${id}`)).json()).clips[0].status, "failed");
      onDisk.clips[0].status = "done";
      // No wait: a write in the same clock tick as the server's own must still be noticed.
      await writeFile(file, JSON.stringify(onDisk));
      const run = await (await fetch(`${base}/api/runs/${id}`)).json();
      assert.equal(run.clips[0].status, "done");
      assert.equal(run.settled, true);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
