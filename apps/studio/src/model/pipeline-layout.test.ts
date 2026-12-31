import { describe, expect, it } from "vitest";
import { refusalPosition, stepPosition } from "./pipeline-layout.js";

describe("pipeline layout", () => {
  it("keeps a short pipeline on one line", () => {
    expect([0, 1, 2, 3].map((index) => stepPosition(index, 4, 300).y)).toEqual([0, 0, 0, 0]);
  });

  it("continues a long pipeline on a second line, in order", () => {
    expect(stepPosition(2, 6, 300)).toEqual({ x: 600, y: 0 });
    expect(stepPosition(3, 6, 300)).toEqual({ x: 0, y: 340 });
  });

  it("puts a refusal under its step", () => {
    expect(refusalPosition({ x: 300, y: 340 })).toEqual({ x: 330, y: 540 });
  });
});
