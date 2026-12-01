# DESIGN.md

## Surface brief: the swarm page

- Visitor mode: Operate. The visitor came to run eight moves, compare them and pick one.
- Visual direction: a photographer's contact sheet, drawn in the ink and flat colour of the sample art. Warm paper ground, an ink header, robot blue for the actions, grease-pencil orange for the one mark the visitor makes.
- Intensity: restrained. The clips are the colour on the page; the interface stays quiet around them.
- Signature move: starring a clip draws a grease-pencil loop around its frame, the way an editor circles a keeper on a contact sheet.

These were chosen by the builder from the brief, not picked by the owner. Change them here first if the direction changes.

## System

| Token | Value | Use |
| --- | --- | --- |
| `--paper` | `#f3ecdc` | Page ground |
| `--paper-2` | `#ebe2cd` | Drop zone, hover |
| `--ink` | `#1f1b16` | Text, header, selected segment |
| `--ink-2` | `#554c40` | Secondary text (6.9:1 on paper) |
| `--blue` | `#3a4fae` | Primary buttons, links, focus ring |
| `--pencil` | `#d0491f` | Star, starred loop, mock tag, selection |
| `--bad` | `#a3271c` | Errors |

- Type: Bricolage Grotesque from Google Fonts, upright only, 400 to 650. Tabular numerals for every cost and time. No monospace.
- Spacing: 8 px inside a group, 24 px between groups, 40 px between panel and sheet.
- Components: native HTML controls (button, radio inputs as a segmented control, select, textarea, file input, dialog). The kit has no framework and no runtime dependencies by design, so a component library would be the largest thing in it; native elements keep their built-in accessibility.

## Screen spec

- Goal: run eight camera moves on one image, compare them, keep one.
- Primary action (panel): "Run 8 camera moves · $0.12", the price follows Length and Quality.
- Primary action (sheet, after a run): "Finish in Seedance · about $0.76", enabled once a clip is starred.
- Decision order: Start image, What should move (optional), Length, Quality, Run. Earlier runs sit below, apart.
- Behind a step: the spend confirmation, a native dialog, only when a run would cross the session confirm line.
- Actions: panel primary right after the last input, full width. Dialog actions trailing, Cancel then the primary.
- States:
  - Empty: the eight frames show their move names and prompts before any spend, so the visitor can read what each clip will do. The bill says "Choose a start image to begin".
  - Image chosen: the frames show the still, the prompts include the scene note as it is typed.
  - Generating: each frame shows Queued or Generating over the dimmed still, with a slow light sweep.
  - Done: the clip loops in place, with cost and wall time under it. The bill shows clips done, total and the slowest clip.
  - Failed: the frame keeps the still, the error is in place of the cost, with "Not retried, so you are not billed twice."
  - No key: the error under Run says how to fix it.
  - Final: the Seedance clip plays under the sheet with its model, size, cost and time.
