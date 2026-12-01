/**
 * Starts the web app.
 *
 *   npm run dev          real runs, needs OPENROUTER_API_KEY in .env
 *   npm run dev:mock     no key and no spend: fake moves cut from the still with ffmpeg
 *
 * PORT sets the port (default 3000).
 */

import { existsSync } from "node:fs";

// Load .env before the app modules, so anything they read from the environment sees it.
if (existsSync(".env")) process.loadEnvFile(".env");
const { createApp } = await import("./server.ts");
const { mockFinish, mockGenerate } = await import("./mock.ts");

const mock = process.argv.includes("--mock") || process.env.MISCHIEF_MOCK === "1";
if (!mock && !process.env.OPENROUTER_API_KEY) {
  console.warn("OPENROUTER_API_KEY is not set: copy .env.example to .env and add your key, or run npm run dev:mock.");
}

const port = Number(process.env.PORT ?? 3000);
const server = createApp(mock ? { mock, generate: mockGenerate, finish: mockFinish } : {});
server.listen(port, "127.0.0.1", () => {
  console.log(`mischief swarm${mock ? " (mock mode, no API calls)" : ""} on http://localhost:${port}`);
});
