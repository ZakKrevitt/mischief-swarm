/**
 * The eight camera moves a swarm runs. Each clip gets one move plus the optional
 * scene note ("what should move"), so the only thing that changes across the grid
 * is the camera.
 *
 * mischief reads the prompt as motion, not as a description of the picture: say how
 * the camera travels and what in the frame moves, not what the image already shows.
 */

export interface CameraMove {
  /** Stable id, used in file names and the API. */
  id: string;
  /** Short label for the contact sheet. */
  label: string;
  /** The motion prompt for this move. */
  prompt: string;
}

export const MOVES: readonly CameraMove[] = [
  { id: "push-in", label: "Push in", prompt: "Slow steady dolly push in toward the centre of the frame" },
  { id: "pull-out", label: "Pull out", prompt: "Slow steady dolly pull back, revealing more of the scene" },
  { id: "pan-left", label: "Pan left", prompt: "Smooth camera pan to the left, steady horizon" },
  { id: "pan-right", label: "Pan right", prompt: "Smooth camera pan to the right, steady horizon" },
  { id: "tilt-up", label: "Tilt up", prompt: "Camera tilts slowly upward toward the sky" },
  { id: "crane-up", label: "Crane up", prompt: "Camera cranes up and rises above the scene, looking down" },
  { id: "orbit", label: "Orbit", prompt: "Camera orbits slowly around the main subject, parallax in the background" },
  { id: "handheld", label: "Handheld", prompt: "Handheld camera, gentle natural sway and breathing, documentary feel" },
] as const;

/** The full prompt for one clip: the move, then the scene note if there is one. */
export function promptFor(move: CameraMove, sceneNote?: string): string {
  const note = sceneNote?.trim().replace(/\s+/g, " ");
  return note ? `${move.prompt}. ${note}` : move.prompt;
}

export function findMove(id: string): CameraMove | undefined {
  return MOVES.find((m) => m.id === id);
}
