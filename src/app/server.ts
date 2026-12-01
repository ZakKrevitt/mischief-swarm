/**
 * The web app: a small node:http server with no framework, serving the contact sheet
 * page and a JSON API over the runs in media/runs/.
 *
 *   npm run dev          real runs (needs OPENROUTER_API_KEY in .env)
 *   npm run dev:mock     no key, no spend: fake camera moves cut from the still
 *
 * API
 *   GET  /api/config               moves, prices, mode
 *   GET  /api/runs                 earlier runs, newest first
 *   POST /api/runs                 { image: dataURL, sceneNote, duration, resolution, confirmed? }
 *   GET  /api/runs/:id             one run, polled by the page while clips generate
 *   POST /api/runs/:id/star        { moveId | null }
 *   POST /api/runs/:id/finish      { confirmed? }   Seedance final take of the starred clip
 *   GET  /media/runs/:id/:file     start image and clips (supports Range for video)
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DURATION,
  DEFAULT_RESOLUTION,
  DURATIONS,
  MischiefError,
  PRICE_PER_SECOND_USD,
  RESOLUTIONS,
  createBudget,
  type Duration,
  type Resolution,
} from "../mischief.ts";
import { MOVES } from "./moves.ts";
import { RunStore, billUsd, isSettled, recoverInterrupted, writtenElsewhere, type Run } from "./runs.ts";
import { CONCURRENCY, estimateSwarmUsd, startFinish, startSwarm, star, type FinishFn, type GenerateFn } from "./swarm.ts";
import { SEEDANCE_DURATION, SEEDANCE_RESOLUTION, estimateSeedanceUsd, seedanceModel } from "./seedance.ts";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "public");
const MAX_BODY = 20 * 1024 * 1024;

export interface ServerOptions {
  mediaRoot?: string;
  mock?: boolean;
  generate?: GenerateFn;
  finish?: FinishFn;
  confirmAboveUsd?: number;
  hardStopUsd?: number;
}

/** A spend guard failure the page can resolve by asking the user, as opposed to a hard stop. */
class NeedsConfirm extends Error {}

export function createApp(opts: ServerOptions = {}) {
  const mediaRoot = resolve(opts.mediaRoot ?? "media");
  const store = new RunStore(join(mediaRoot, "runs"));
  const confirmAbove = opts.confirmAboveUsd ?? 5;
  const hardStop = opts.hardStopUsd ?? 20;
  // One guard for the life of the server: every swarm and finish counts toward it.
  let confirmNext = false;
  // Mock mode spends nothing, so it gets no spend limits; the page still shows what runs would cost.
  const budget = createBudget({
    confirmAboveUsd: opts.mock ? Infinity : confirmAbove,
    hardStopUsd: opts.mock ? Infinity : hardStop,
    confirm: () => {
      if (confirmNext) return true;
      throw new NeedsConfirm();
    },
  });

  // Runs left generating by an earlier server process can never finish; settle them first.
  const ready = recoverInterrupted(store).catch((err) => console.error("Could not check earlier runs:", err));

  const view = (run: Run) => ({ ...run, bill: billUsd(run), settled: isSettled(run), writtenElsewhere: writtenElsewhere(run) });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    await ready;
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    // The API spends money, so only this machine's own page may call it. A Host check stops
    // DNS rebinding; on POST, an Origin from another site is refused, and the JSON content type
    // cannot be sent by a plain HTML form, so a cross-site form post never starts a paid run.
    if (!isLocalHost(req.headers.host)) return json(res, 403, { error: "Open the app at http://localhost." });
    if (method === "POST") {
      const origin = req.headers.origin;
      if (origin && originHost(origin) !== req.headers.host) {
        return json(res, 403, { error: "Requests from other sites are refused." });
      }
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
        return json(res, 415, { error: "Send JSON with Content-Type: application/json." });
      }
    }

    if (method === "GET" && (path === "/" || path === "/index.html")) return sendFile(res, join(PUBLIC, "index.html"));
    if (method === "GET" && /^\/(app\.js|styles\.css)$/.test(path)) return sendFile(res, join(PUBLIC, path.slice(1)));

    if (method === "GET" && path === "/api/config") {
      return json(res, 200, {
        mock: !!opts.mock,
        hasKey: !!process.env.OPENROUTER_API_KEY,
        moves: MOVES,
        durations: DURATIONS,
        defaults: { duration: DEFAULT_DURATION, resolution: DEFAULT_RESOLUTION },
        resolutions: RESOLUTIONS,
        pricePerSecondUsd: PRICE_PER_SECOND_USD,
        concurrency: CONCURRENCY,
        seedance: {
          model: seedanceModel(),
          duration: SEEDANCE_DURATION,
          resolution: SEEDANCE_RESOLUTION,
          estimatedUsd: estimateSeedanceUsd(),
        },
        budget: { confirmAboveUsd: confirmAbove, hardStopUsd: hardStop, spentUsd: budget.spentUsd },
      });
    }

    if (method === "GET" && path === "/api/runs") {
      const runs = await store.list();
      return json(res, 200, runs.map((r) => ({ id: r.id, createdAt: r.createdAt, image: r.image, mock: r.mock, bill: billUsd(r), starred: r.starred })));
    }

    if (method === "POST" && path === "/api/runs") {
      if (!opts.mock && !process.env.OPENROUTER_API_KEY) {
        return json(res, 400, { error: "OPENROUTER_API_KEY is not set. Copy .env.example to .env, add your key and restart, or run npm run dev:mock." });
      }
      const body = await readJson(req);
      const { mime, bytes } = parseDataUrl(body.image);
      const duration = Number(body.duration ?? DEFAULT_DURATION) as Duration;
      const resolution = (body.resolution ?? DEFAULT_RESOLUTION) as Resolution;
      const { run } = await guarded(body.confirmed, () =>
        startSwarm(
          { image: bytes, mime, sceneNote: String(body.sceneNote ?? ""), duration, resolution },
          { store, budget, mock: opts.mock, generate: opts.generate },
        ),
      );
      return json(res, 201, view(run));
    }

    const runMatch = path.match(/^\/api\/runs\/([^/]+)(\/star|\/finish)?$/);
    if (runMatch) {
      const run = await store.get(runMatch[1]!);
      if (!run) return json(res, 404, { error: "No such run." });
      if (method === "GET" && !runMatch[2]) return json(res, 200, view(run));
      if (method === "POST" && runMatch[2] === "/star") {
        const body = await readJson(req);
        await star(run, body.moveId ?? null, store);
        return json(res, 200, view(run));
      }
      if (method === "POST" && runMatch[2] === "/finish") {
        const body = await readJson(req);
        // The page prices the finish from run.mock, so a mock run must never reach a real finish (or the reverse).
        if (run.mock !== !!opts.mock) {
          return json(res, 409, {
            error: run.mock
              ? "This run was made in mock mode. Restart with npm run dev:mock to finish it, or make a real run."
              : "This is a real run. Restart with npm run dev to finish it in Seedance.",
          });
        }
        if (!opts.mock && !process.env.OPENROUTER_API_KEY) return json(res, 400, { error: "OPENROUTER_API_KEY is not set." });
        await guarded(body.confirmed, () => startFinish(run, { store, budget, finish: opts.finish }));
        return json(res, 202, view(run));
      }
    }

    const sampleMatch = path.match(/^\/samples\/([\w-]+(?:\.swarm\.txt|\.jpg|\.png|\.webp))$/);
    if (method === "GET" && sampleMatch) return sendFile(res, join(resolve("samples"), sampleMatch[1]!));

    const mediaMatch = path.match(/^\/media\/runs\/([^/]+)\/([^/]+)$/);
    if (method === "GET" && mediaMatch) {
      let dir: string;
      try {
        dir = store.dir(mediaMatch[1]!);
      } catch {
        return json(res, 404, { error: "Not found." });
      }
      const file = basename(decodeURIComponent(mediaMatch[2]!));
      if (!/\.(mp4|jpg|png|webp)$/.test(file)) return json(res, 404, { error: "Not found." });
      return sendFile(res, join(dir, file), req.headers.range);
    }

    return json(res, 404, { error: "Not found." });
  }

  /** Runs a step through the spend guard, letting one confirmed request past the confirm line. */
  async function guarded<T>(confirmed: unknown, fn: () => Promise<T>): Promise<T> {
    confirmNext = confirmed === true;
    try {
      return await fn();
    } finally {
      confirmNext = false;
    }
  }

  return createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof NeedsConfirm) {
        return json(res, 409, {
          error: `This would take spend this session past $${confirmAbove}. Confirm to go ahead.`,
          needsConfirm: true,
          spentUsd: budget.spentUsd,
        });
      }
      const status = err instanceof BadRequest || err instanceof MischiefError ? 400 : 500;
      if (status === 500) console.error(err);
      json(res, status, { error: (err as Error).message });
    });
  });
}

class BadRequest extends Error {}

/** The host:port of an Origin header, or null for "null" and anything unparseable. */
function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

/** localhost, 127.0.0.1 or [::1], on any port. */
function isLocalHost(host: string | undefined): boolean {
  return !!host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
}

function parseDataUrl(value: unknown): { mime: string; bytes: Uint8Array } {
  const m = typeof value === "string" ? value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/) : null;
  if (!m) throw new BadRequest("Send the start image as a JPEG, PNG or WebP data URL.");
  return { mime: m[1]!, bytes: new Uint8Array(Buffer.from(m[2]!, "base64")) };
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BadRequest("The image is too large: keep it under 15 MB.");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("The request body is not valid JSON.");
  }
}

function json(res: ServerResponse, status: number, data: unknown) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mp4": "video/mp4",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
};

async function sendFile(res: ServerResponse, file: string, range?: string) {
  if (!existsSync(file)) return json(res, 404, { error: "Not found." });
  const { size } = await stat(file);
  const type = TYPES[extname(file)] ?? "application/octet-stream";
  const m = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (m && size > 0) {
    // Safari will not play a video without byte ranges.
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (!m[1]) start = Math.max(0, start);
    if (start > end || start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
    return createReadStream(file, { start, end }).pipe(res);
  }
  if (type.startsWith("text/")) {
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
    return res.end(await readFile(file));
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
  createReadStream(file).pipe(res);
}
