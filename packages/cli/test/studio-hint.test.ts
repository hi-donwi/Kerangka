import { describe, expect, it } from "vitest";
import { studioCommandFor } from "../src/commands/studio-hint.js";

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
