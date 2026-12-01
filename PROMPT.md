# Copy for AI

Paste this into your coding agent.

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
