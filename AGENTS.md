# AGENTS.md

Notes for coding agents working in this repo or copying the swarm into another project.

## What this repo is

A small web app on [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1): one start image, eight camera moves, a contact sheet with the prompt and bill on every clip, a star for the take you like, and "Finish in Seedance" for the final. No framework and no runtime dependencies: `node:http`, plain HTML, CSS and browser JavaScript.

```text
src/mischief.ts        the shared client, copied unchanged from mischief-template
src/app/moves.ts       the eight camera moves and how a prompt is built from move + scene note
src/app/swarm.ts       startSwarm (8 clips, 3 at a time, spend guard) and startFinish (Seedance)
src/app/runs.ts        Run and Clip types, the clip state machine, run.json on disk, the bill
src/app/seedance.ts    the Seedance submit body and cost estimate; poll/download reuse mischief.ts
src/app/mock.ts        fake clips cut from the still with ffmpeg, for npm run dev:mock
src/app/server.ts      the JSON API and static files
src/app/public/        the page: index.html, styles.css, app.js
scripts/test-run.ts    one swarm from the command line, plus contact sheet and cost log
scripts/contact-sheet.ts  the 4 x 2 grid as a GIF and a JPEG, kept under 10 MB
```

## The model, in short

The full table with sources is in [mischief-template's AGENTS.md](https://github.com/ZakKrevitt/mischief-template/blob/main/AGENTS.md). What matters here:

- Image and prompt are both required. Every clip sends a prompt: the move, then the optional scene note.
- 16:9 only. Other shapes are center-cropped by the model; the page crops in the browser first so the preview shows the real frame.
- 3 or 5 s, 480p (832x480) or 720p (1280x720), 16 fps, no audio. Default 3 s at 480p.
- 0.5 cents per second at 480p, 1 cent at 720p. A swarm of eight is $0.12 (3 s, 480p) to $0.40 (5 s, 720p).
- 16 to 27 s per clip. With three in flight, a swarm takes about a minute.
- The seed is accepted but not deterministic. The run records one seed for all eight clips as a label only. To keep a take, keep the MP4.
- Outputs expire after 24 hours; the app downloads each clip as soon as it finishes.

## How a run works

1. `POST /api/runs` with the start image as a data URL, the scene note, length and quality.
2. `startSwarm` validates, then calls `budget.approve(8 x per-clip estimate)` once. The returned approval commits the whole batch, each clip reserves from it (`reserve(estimate, batch)`), and `batch.close()` gives back what the run did not use, so a second swarm started meanwhile counts this one's queued clips. Above the confirm line the server answers 409 with `needsConfirm`, and the page asks before sending again with `confirmed: true`. Past the hard stop it refuses.
3. The run folder `media/runs/<id>/` gets `start.jpg` and `run.json`. Eight clips run through `mapWithConcurrency(…, 3, …)`. Each takes a budget hold before submit and settles it with `usage.cost`. On failure the hold follows `hold.fail(err)`, which uses the shared client's `billingOutcome` (it reads the phase every `MischiefError` is tagged with): a 4xx at submit or a job that ended failed, cancelled or expired is free, so the hold is released; a 5xx or network error at submit, a poll timeout or a download error may have been billed, so the hold keeps the estimate and the clip says to check openrouter.ai/activity. The run total follows the same rule. The batch stops (`createBatchGuard`) on a 401, 402 or 403 at submit (bad key, no credits, no access), after 3 server errors in a row at submit, or after 5 submit failures that may have been billed: the clips not yet sent are marked "Not sent" and cost nothing. Clips already in flight still finish, so up to two more failures can land after the third. `seedance.ts` tags its own submit errors with the same phases.
4. Each clip moves `queued -> generating -> done | failed`, and `run.json` is saved after every change. The page polls `GET /api/runs/:id` every 2 s.
5. A failed clip is shown with its error and is never retried automatically. On startup the server marks anything an earlier process left queued or generating as failed (`recoverInterrupted`), so the page stops waiting and the run can be finished again.
6. Starring (`POST /api/runs/:id/star`) only changes state. Only "Finish in Seedance" spends.
7. `POST /api/runs/:id/finish` sends the start frame and the starred clip's prompt to Seedance at 720p, 5 s, 16:9. Same API, same poll and download. The finish has its own state: `generating -> done | failed`. Finishing again moves the last finish to `pastFinishes` and writes `final-<move>-<n>.mp4`, so no paid take or charge is lost.

## Seedance

- Model: `bytedance/seedance-2.0` by default; set `SEEDANCE_MODEL` in `.env` (read when a finish starts, not at import) to use `-fast`, `-mini`, `2.5` or `2.5-flash`.
- Priced per video token, not per second. The estimate uses width x height x 24 x seconds / 1024 tokens, which is about $0.76 for 5 s at 720p on seedance-2.0. The page labels it "about"; the real `usage.cost` replaces it when the job finishes.
- Seedance takes minutes, not seconds, so it polls every 10 s with a 20 minute timeout.

## Rules

- Every submit is a paid generation. Never retry a submit automatically.
- Choosing is not doing: options and the star only change state; only the two labelled buttons spend, and both show the price.
- Show the cost and wall time of every clip, the run total, and the session spend. The run total counts every job OpenRouter accepted, including ones that failed afterwards (estimate when no cost came back); rejected submits are free and left out.
- Mock mode has no spend limits: it spends nothing, and the page shows what the run would have cost. A mock run can only be finished by a mock server, and a real run by a real one, so a button that says free never spends.
- Only this machine's page may call the API: the server checks Host (stops DNS rebinding), refuses a POST whose Origin is another site, and takes only `application/json`, which a plain HTML form cannot send. Keep all three if you add a route that spends.
- Runs this server started are served from memory; any other run (a CLI run still going) is re-read when its `run.json` changes. On startup the server settles runs left generating by a dead process, but skips any run whose `writerPid` is still alive. While another process is still writing a run, the app treats it as read-only (no star), since that process's next save would overwrite the change.
- The key comes from `OPENROUTER_API_KEY` in `.env`. Mock mode needs no key.
- `src/mischief.ts` is shared. Change it in mischief-template first, then copy it here.

## Extending

- Different moves: edit `MOVES` in `src/app/moves.ts`. The grid, the contact sheet and the mock follow it. Keep each prompt about motion, not about what the picture shows.
- More or fewer clips per run: pass `moves` to `startSwarm`. The spend check scales with the count.
- Another finisher: write a function with the `FinishFn` shape and pass it as `finish` in `createApp`.
- Run `npm test` (offline: generate and fetch are faked) and `npm run typecheck` before pushing.

## What broke or surprised

- Homebrew's ffmpeg has no `drawtext`, so the first real contact sheet came out unlabelled. Labels are now drawn as PNGs in Node from a pre-rendered glyph atlas (`scripts/label.ts`, `scripts/fonts/label-font.json`) and placed with `overlay`, which every ffmpeg has. Rebuild the atlas with `scripts/fonts/build-label-font.py` if you change the font or size.
- ffmpeg's `zoompan` has no frame-count constant, so the mock fills it in before building the filter.
- A contact sheet of eight 5 s clips passes GitHub's 10 MB inline GIF limit at 400 px tiles; `contact-sheet.ts` steps down tile size and frame rate until it fits.
