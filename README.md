# mischief-swarm

One start image, eight camera moves, one contact sheet. Each clip shows its prompt and what it cost, you star the take you like, and "Finish in Seedance" makes the final from the same start frame and prompt. Built on [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1) through OpenRouter.

![Eight papercraft clips in a 4 by 2 grid: a paper robot and a goat on a path past solar terraces, each clip a different camera move](media/paper-path-contact-sheet.gif)

One real run on `samples/paper-path.jpg`: 8 clips at 5 s, 480p, **$0.20 in total**, 56 s of wall time, no failures. Top row: push in, pull out, pan left, pan right. Bottom row: tilt up, crane up, orbit, handheld. The prompts and the bill are in `media/runs.jsonl`.

![The app: a start image on the left, eight camera-move clips in a 4 by 2 grid with prompt and cost under each, the orbit clip starred, shown in mock mode](media/app.jpg)

## Copy for AI

```text
Build a "camera move swarm" in this project using tbc/mischief-1 on OpenRouter: one start
image goes through eight camera moves (push in, pull out, pan left, pan right, tilt up,
crane up, orbit, handheld), the clips appear in a contact-sheet grid with the prompt and
the cost of each clip, the user stars a favourite, and a "Finish in Seedance" button sends
the starred clip's start frame and prompt to bytedance/seedance-2.0 for the final take.
Use https://github.com/ZakKrevitt/mischief-swarm as the reference implementation,
especially src/mischief.ts (copy it in as-is), src/app/swarm.ts and AGENTS.md.
mischief is image to video only: it needs a start image AND a prompt, is 16:9 only
(other shapes are center-cropped), and returns 3 or 5 second clips at 480p or 720p.
The API is async: POST /api/v1/videos, poll the polling_url until completed, then download
/api/v1/videos/{id}/content?index=0 within 24 hours. Read the key from OPENROUTER_API_KEY
in .env and never hardcode it. Run at most 3 clips at once. Check the planned total once
before the batch (confirm above $5, hard stop at $20). Show the cost and wall time of every
clip and the total. Never retry a submit automatically: each submit is a paid generation.
```

## Quickstart

Needs Node 20.12 or newer. ffmpeg is optional: it makes the contact sheet GIF and the mock clips.

```bash
git clone https://github.com/ZakKrevitt/mischief-swarm && cd mischief-swarm
npm install
cp .env.example .env        # then paste your key from openrouter.ai/settings/keys
npm run dev                 # open http://localhost:3000
```

Choose an image (or "Use the sample image"), optionally say what should move, and press Run. Eight clips come back in about a minute.

No key yet? `npm run dev:mock` runs the whole app with fake camera moves cut from the still. Nothing is sent to OpenRouter and nothing is billed.

From the command line:

```bash
npm run test-run                                        # samples/paper-path.jpg, 3 s at 480p
npm run test-run -- samples/paper-path.jpg --duration 5 --resolution 720p
npm run test-run -- --note "the goat chews, leaves sway"
npm run test-run -- --mock
```

`test-run` writes the clips and a labelled contact sheet (`contact-sheet.gif` and `.jpg`) to `media/runs/<id>/`, and appends the bill to `media/runs.jsonl`. The run also shows up in the app under Earlier runs.

## What it costs

| Swarm of 8 | Cost |
| --- | --- |
| 3 s at 480p (default) | $0.12 |
| 5 s at 480p | $0.20 |
| 3 s at 720p | $0.24 |
| 5 s at 720p | $0.40 |
| Seedance 2.0 final, 5 s at 720p | about $0.76 |

Every clip shows the cost OpenRouter reported and its wall time; the sheet shows the run total and the header shows what this session has spent. Spending past $5 in one session asks first, and $20 is a hard stop. Change both with `confirmAboveUsd` and `hardStopUsd` in `createApp`.

The Seedance final is silent like the drafts (`generate_audio: false` in `src/app/seedance.ts`; the price is the same with sound). The Seedance price is an estimate (Seedance is billed per video token) until the job reports its real cost. Set `SEEDANCE_MODEL=bytedance/seedance-2.0-fast` in `.env` for a cheaper final.

## How it works

The eight moves live in `src/app/moves.ts`. Each clip's prompt is the move, then your scene note, so the camera is the only thing that changes across the grid. Three clips run at a time. Each clip is saved the moment it finishes (mischief outputs expire after 24 hours), and a failed clip is shown with its error rather than retried, so you never pay twice by accident. [AGENTS.md](AGENTS.md) has the details and the API facts.

## When not to use it

mischief is for fast, cheap drafts: it is image to video only, 16:9 only, 3 or 5 seconds, 480p or 720p, no audio, and the same seed does not give the same clip. Use the swarm to choose a move, then make the take you keep in [Seedance](https://openrouter.ai/bytedance/seedance-2.0), which is what the Finish button does. For portrait output, longer clips, audio or 1080p, go straight to Seedance.

## Layout

```text
src/mischief.ts           the shared mischief client (from mischief-template)
src/app/                  the app: moves, swarm, runs, Seedance, mock, server, page
scripts/test-run.ts       one swarm from the command line, with contact sheet and cost log
scripts/contact-sheet.ts  the 4 x 2 grid as a GIF under 10 MB
scripts/label.ts          draws the move labels in Node, so any ffmpeg build works
scripts/fonts/            the label glyphs (Bricolage Grotesque, SIL Open Font License)
samples/                  start image and scene note
media/                    published results; media/runs/ holds your own runs (git-ignored)
AGENTS.md                 for coding agents: API facts, flow, rules, how to extend
PROMPT.md                 the Copy for AI prompt
DESIGN.md                 the page's design brief and screen spec
```

## Keys

The key lives only in `.env`, which git ignores. `npm install` turns on a pre-push hook that refuses to push anything that looks like a key, in the files or in history. Run it by hand with `npm run check-keys`.

## License

MIT. The label font in `scripts/fonts/` is Bricolage Grotesque under the SIL Open Font License (`scripts/fonts/OFL.txt`).
