import { describe, expect, it } from "vitest";
import { studioCommandFor, studioNotRunningLine } from "../src/commands/studio-hint.js";

describe("studioCommandFor", () => {
  it("names the model file as given", () => {
    expect(studioCommandFor("hello.kerangka.json")).toBe("npx kerangka studio hello.kerangka.json");
    expect(studioCommandFor("models/app/kerangka.json")).toBe("npx kerangka studio models/app/kerangka.json");
  });

  it("quotes a path a shell would split or expand", () => {
    expect(studioCommandFor("my models/app.kerangka.json")).toBe("npx kerangka studio 'my models/app.kerangka.json'");
    expect(studioCommandFor("a;rm -rf x.json")).toBe("npx kerangka studio 'a;rm -rf x.json'");
    expect(studioCommandFor("it's.json")).toBe("npx kerangka studio 'it'\\''s.json'");
  });
});

describe("studioNotRunningLine", () => {
  const file = "hello.kerangka.json";
  const plain = "- Studio: not running. Add --studio to start it here, or run: npx kerangka studio hello.kerangka.json";
  const npmRun = (script: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    npm_command: "run-script",
    npm_lifecycle_event: script,
    npm_config_user_agent: "npm/10.9.9 node/v22.23.4 darwin arm64",
    ...extra,
  });

  it("is the plain line for a direct run", () => {
    expect(studioNotRunningLine(file, {})).toBe(plain);
  });

  it("is the plain line for npx and for the package managers that pass the flag on", () => {
    expect(studioNotRunningLine(file, { ...npmRun("npx"), npm_command: "exec" })).toBe(plain);
    expect(studioNotRunningLine(file, npmRun("dev", { npm_config_user_agent: "pnpm/9.15.0 npm/? node/v22.23.4" }))).toBe(plain);
    expect(studioNotRunningLine(file, npmRun("dev", { npm_config_user_agent: "yarn/4.9.1 npm/? node/v22.23.4" }))).toBe(plain);
  });

  it("names the command that reaches the server when started by npm run", () => {
    const line = studioNotRunningLine(file, npmRun("dev"));
    expect(line).toContain("npm run dev -- --studio");
    expect(line.startsWith("- Studio: not running.")).toBe(true);
    expect(line.endsWith("or run: npx kerangka studio hello.kerangka.json")).toBe(true);
  });

  it("says npm took the flag when it left npm_config_studio behind", () => {
    const line = studioNotRunningLine(file, npmRun("dev", { npm_config_studio: "true" }));
    expect(line).toContain("npm read --studio itself and did not pass it on");
    expect(line).toContain("npm run dev -- --studio");
  });

  it("keeps a script name such as dev:studio bare, and quotes one that is not a plain word", () => {
    expect(studioNotRunningLine(file, npmRun("dev:studio"))).toContain("npm run dev:studio -- --studio");
    expect(studioNotRunningLine(file, npmRun("dev server"))).toContain("npm run 'dev server' -- --studio");
  });
});
