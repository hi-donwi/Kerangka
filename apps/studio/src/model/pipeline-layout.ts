/**
 * Where the steps of a request are drawn. A long pipeline on one line is zoomed out until
 * nothing can be read, so past four steps it continues on a second line.
 */

export interface Point {
  x: number;
  y: number;
}

const ONE_LINE = 4;
const PER_LINE = 3;
const LINE_HEIGHT = 340;
const REFUSAL_OFFSET = { x: 30, y: 200 };

export function stepPosition(index: number, total: number, stepWidth: number): Point {
  const perLine = total > ONE_LINE ? PER_LINE : ONE_LINE;
  return { x: (index % perLine) * stepWidth, y: Math.floor(index / perLine) * LINE_HEIGHT };
}

export function refusalPosition(step: Point): Point {
  return { x: step.x + REFUSAL_OFFSET.x, y: step.y + REFUSAL_OFFSET.y };
}
