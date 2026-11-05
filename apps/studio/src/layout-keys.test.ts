import { describe, expect, it } from "vitest";
import { journeyKey, workflowKey } from "./layout-keys.js";

describe("canvas layout keys", () => {
  it("keeps the same state id distinct across entities", () => {
    expect(workflowKey("Request", "draft")).not.toBe(workflowKey("Invoice", "draft"));
  });

  it("keeps the same step id distinct across journeys", () => {
    expect(journeyKey("approval", "form")).not.toBe(journeyKey("onboarding", "form"));
  });

  it("does not collide a workflow card with a journey card", () => {
    expect(workflowKey("Request", "draft")).not.toBe(journeyKey("Request", "draft"));
  });

  it("stays inside the server's key budget for a normal identifier", () => {
    expect(workflowKey("Request", "draft").length).toBeLessThanOrEqual(256);
    expect(journeyKey("request-approval", "request-form").length).toBeLessThanOrEqual(256);
  });
});
