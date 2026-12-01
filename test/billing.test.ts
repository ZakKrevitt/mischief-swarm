// Offline tests for billing outcomes, outage handling, resume and download fallbacks.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MischiefError,
  billingOutcome,
  createBudget,
  download,
  generate,
  resumableJob,
  resume,
  shouldStopBatch,
} from "../src/mischief.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const fast = { apiKey: "test-key", pollIntervalMs: 1, timeoutMs: 5_000, retryBaseMs: 1 };
const ID = "gen-vid-1-abc";
const done = (extra: object = {}) => Response.json({ id: ID, polling_url: `https://openrouter.ai/api/v1/videos/${ID}`, status: "completed", usage: { cost: 0.015 }, unsigned_urls: [`https://openrouter.ai/api/v1/videos/${ID}/content?index=0`], ...extra });
const pending = () => Response.json({ id: ID, polling_url: `https://openrouter.ai/api/v1/videos/${ID}`, status: "pending" });

type Handler = (req: { method: string; url: URL; auth: string | null; n: number }) => Response | Promise<Response>;
function fake(handler: Handler) {
  const calls: { method: string; url: string; auth: string | null }[] = [];
  globalThis.fetch = (async (input: URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get("Authorization");
    calls.push({ method: init.method ?? "GET", url: url.href, auth });
    return handler({ method: init.method ?? "GET", url, auth, n: calls.length });
  }) as typeof fetch;
  return calls;
}
const submits = (calls: { method: string }[]) => calls.filter((c) => c.method === "POST").length;

async function failure(promise: Promise<unknown>): Promise<MischiefError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof MischiefError, `expected MischiefError, got ${err}`);
    return err;
  }
  throw new Error("expected a failure");
}

test("4xx on submit is not billed and releases the hold", async () => {
  fake(({ method }) => (method === "POST" ? new Response('{"error":{"message":"bad duration"}}', { status: 400 }) : pending()));
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(err.phase, "submit");
  assert.equal(billingOutcome(err), "not_billed");
  const budget = createBudget();
  assert.equal(budget.reserve(0.015).fail(err), "not_billed");
  assert.equal(budget.spentUsd, 0);
});

test("5xx on submit may be billed, keeps the hold, and says to check activity", async () => {
  const calls = fake(({ method }) => (method === "POST" ? new Response("upstream", { status: 502 }) : pending()));
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(submits(calls), 1, "a submit is never retried");
  assert.equal(billingOutcome(err), "may_be_billed");
  assert.match(err.message, /openrouter\.ai\/activity/);
  const budget = createBudget();
  budget.reserve(0.015).fail(err);
  assert.equal(budget.spentUsd, 0.015);
});

test("a network error on submit may be billed too", async () => {
  fake(({ method }) => {
    if (method === "POST") throw new TypeError("fetch failed");
    return pending();
  });
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(err.phase, "submit");
  assert.equal(billingOutcome(err), "may_be_billed");
});

test("a job that ends failed, cancelled or expired releases the hold", async () => {
  for (const status of ["failed", "cancelled", "expired"]) {
    fake(({ method }) => (method === "POST" ? pending() : Response.json({ id: ID, polling_url: `/api/v1/videos/${ID}`, status })));
    const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
    assert.equal(err.phase, "job");
    const budget = createBudget();
    assert.equal(budget.reserve(0.015).fail(err), "not_billed", status);
    assert.equal(budget.spentUsd, 0);
  }
});

test("a poll timeout keeps the hold and can be resumed without a new submit", async () => {
  const calls = fake(({ method }) => pending());
  const err = await failure(generate({ image: PNG, prompt: "drift" }, { ...fast, timeoutMs: 20 }));
  assert.equal(err.phase, "poll");
  assert.equal(billingOutcome(err), "may_be_billed");
  assert.equal(resumableJob(err)?.id, ID);
  assert.equal(submits(calls), 1);
});

test("a short outage while polling does not fail the clip", async () => {
  const calls = fake(({ method, url, n }) => {
    if (method === "POST") return pending();
    if (url.pathname.endsWith("/content")) return new Response(new Uint8Array([7]));
    return n < 12 ? new Response("bad gateway", { status: 502 }) : done();
  });
  const result = await generate({ image: PNG, prompt: "drift" }, fast);
  assert.equal(result.job.status, "completed");
  assert.equal(submits(calls), 1);
});

test("a download failure after completion keeps the hold and resumes without paying again", async () => {
  let outage = true;
  const calls = fake(({ method, url }) => {
    if (method === "POST") return pending();
    if (url.pathname.endsWith("/content")) return outage ? new Response("down", { status: 503 }) : new Response(new Uint8Array([1, 2]));
    return done();
  });
  const err = await failure(generate({ image: PNG, prompt: "drift" }, { ...fast }));
  assert.equal(err.phase, "download");
  assert.equal(billingOutcome(err), "may_be_billed");
  const job = resumableJob(err);
  assert.ok(job);
  outage = false;
  const resumed = await resume(job!.id, fast);
  assert.deepEqual([...resumed.video], [1, 2]);
  assert.equal(resumed.costUsd, 0.015);
  assert.equal(submits(calls), 1, "resume never submits");
});

test("401 on submit stops the batch; other failures do not", async () => {
  fake(({ method }) => (method === "POST" ? new Response('{"error":{"message":"No auth credentials found"}}', { status: 401 }) : pending()));
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(shouldStopBatch(err), true);
  assert.equal(billingOutcome(err), "not_billed");
  const missingKey = await failure(generate({ image: PNG, prompt: "drift" }, { pollIntervalMs: 1, apiKey: "" }));
  assert.equal(shouldStopBatch(missingKey), true);
  assert.equal(shouldStopBatch(new MischiefError("x", 400, undefined, undefined, "submit")), false);
});

test("download falls back to the base origin when a regional host refuses the key", async () => {
  const calls = fake(({ url }) => {
    if (url.hostname === "eu.openrouter.ai") return new Response("no", { status: 401 });
    return new Response(new Uint8Array([9]));
  });
  const video = await download({ id: ID, polling_url: "/x", status: "completed", unsigned_urls: [`https://eu.openrouter.ai/api/v1/videos/${ID}/content?index=0`] }, fast);
  assert.deepEqual([...video], [9]);
  assert.equal(calls[0]!.auth, "Bearer test-key", "subdomains of openrouter.ai get the key");
  assert.equal(calls[1]!.url, `https://openrouter.ai/api/v1/videos/${ID}/content?index=0`);
});

test("signed storage URLs are used last and never get the key", async () => {
  const calls = fake(({ url }) => (url.hostname === "storage.example.com" ? new Response(new Uint8Array([5])) : new Response("gone", { status: 404 })));
  const video = await download({ id: ID, polling_url: "/x", status: "completed", urls: ["https://storage.example.com/clip.mp4"] }, fast);
  assert.deepEqual([...video], [5]);
  const signed = calls.find((c) => c.url.startsWith("https://storage.example.com"));
  assert.equal(signed?.auth, null);
});

test("a lookalike host does not get the key", async () => {
  const calls = fake(() => new Response(new Uint8Array([1])));
  await download({ id: ID, polling_url: "/x", status: "completed", unsigned_urls: ["https://evilopenrouter.ai/x"] }, fast);
  assert.equal(calls[0]!.auth, null);
});
