# Neon audit fixes, 2 December 2026

These fixes preserve the committed demo media and existing saved outputs. No paid provider calls were made during verification.

| Finding | Frequency (1–10) | Impact (1–10) | Score | Finding addressed |
| --- | --- | --- | --- | --- |
| 95 | 3 | 4 | 12 | AGENTS.md states that the run total counts every job OpenRouter accepted, including ones that failed afterwards, which contradicts the code. |

Verification: 57 offline tests passed; TypeScript typecheck passed. Tests use local fixtures or mocked provider responses. Existing demo artifacts are unchanged.
