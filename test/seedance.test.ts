// Offline tests for the Seedance finish. fetch is faked, so nothing is billed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateSeedanceUsd, finishInSeedance, seedanceBody, seedanceModel } from "../src/app/seedance.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

test("the Seedance body keeps the start frame, prompt and 16:9", () => {
  const body = seedanceBody({ image: JPEG, prompt: "orbit", model: "bytedance/seedance-2.0", seed: 4 }, "data:image/jpeg;base64,AA==");
  assert.equal(body.model, "bytedance/seedance-2.0");
  assert.equal(body.prompt, "orbit");
  assert.equal(body.aspect_ratio, "16:9");
  assert.equal(body.duration, 5);
  assert.equal(body.resolution, "720p");
  assert.equal(body.generate_audio, false);
  assert.equal(body.frame_images[0]!.frame_type, "first_frame");
});

test("the estimate follows the token formula", () => {
  // 1280 x 720 x 24 fps x 5 s / 1024 = 108,000 tokens at $0.000007
  assert.equal(estimateSeedanceUsd("bytedance/seedance-2.0", 5, "720p"), 0.756);
  assert.equal(estimateSeedanceUsd("bytedance/seedance-2.0-fast", 5, "480p"), 0.269);
});

test("finishInSeedance submits once, polls, downloads and reports cost", async () => {
  const calls: { method: string; url: string; body?: any; auth: string | null }[] = [];
  let polls = 0;
  globalThis.fetch = (async (input: URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("Authorization") });
    if (init.method === "POST") return Response.json({ id: "sd-1", polling_url: "/api/v1/videos/sd-1", status: "pending" });
    if (url.includes("/content")) return new Response(new Uint8Array([5, 6]));
    return Response.json({ id: "sd-1", polling_url: "/api/v1/videos/sd-1", status: polls++ ? "completed" : "in_progress", usage: { cost: 0.74 } });
  }) as typeof fetch;
  const result = await finishInSeedance({ image: JPEG, prompt: "orbit" }, { apiKey: "k", pollIntervalMs: 1 });
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  assert.equal(calls[0]!.body.model, "bytedance/seedance-2.0");
  assert.match(calls[0]!.body.frame_images[0].image_url.url, /^data:image\/jpeg;base64,/);
  assert.ok(calls.every((c) => c.auth === "Bearer k"));
  assert.deepEqual([...result.video], [5, 6]);
  assert.equal(result.costUsd, 0.74);
});

test("a rejected Seedance submit is not retried", async () => {
  let posts = 0;
  globalThis.fetch = (async () => {
    posts++;
    return new Response(JSON.stringify({ error: { message: "bad duration" } }), { status: 400 });
  }) as typeof fetch;
  await assert.rejects(finishInSeedance({ image: JPEG, prompt: "orbit" }, { apiKey: "k" }), /400.*bad duration/);
  assert.equal(posts, 1);
});

test("SEEDANCE_MODEL is read when it is used, not when the module loads", () => {
  const saved = process.env.SEEDANCE_MODEL;
  process.env.SEEDANCE_MODEL = "bytedance/seedance-2.0-fast";
  try {
    assert.equal(seedanceModel(), "bytedance/seedance-2.0-fast");
    assert.equal(seedanceBody({ image: JPEG, prompt: "orbit" }, "data:,").model, "bytedance/seedance-2.0-fast");
    assert.equal(estimateSeedanceUsd(), 0.6048);
  } finally {
    if (saved === undefined) delete process.env.SEEDANCE_MODEL;
    else process.env.SEEDANCE_MODEL = saved;
  }
});

test("an unreadable start frame is refused before anything is sent, so it counts as not billed", async () => {
  const { billingOutcome, MischiefError } = await import("../src/mischief.ts");
  const saved = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test-key"; // nothing is sent: the frame fails first
  let sent = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ((sent = true), new Response("{}"))) as typeof fetch;
  try {
    const err = await finishInSeedance({ image: "/no/such/start.jpg", prompt: "orbit" }).catch((e) => e);
    assert.ok(err instanceof MischiefError);
    assert.match(err.message, /start frame/);
    assert.equal(billingOutcome(err), "not_billed");
    assert.equal(sent, false);
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = saved;
  }
});
