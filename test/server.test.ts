// Offline tests for the web app's HTTP API. generate() and the Seedance call are faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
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
  const dir = await mkdtemp(join(tmpdir(), "swarm-server-"));
  const server = createApp({ mediaRoot: dir, mock: true, generate, finish, ...opts });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(base);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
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
