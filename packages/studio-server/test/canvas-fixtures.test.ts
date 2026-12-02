import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compile, generateDDL, generateOpenAPI } from "@kerangka/compiler";

// The Studio canvas tests read generator output from snapshots, because the browser
// package does not build the compiler. This test keeps those snapshots equal to what the
// generator emits today, so a generator change fails here instead of passing there.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const fixtures = "../../../apps/studio/src/model/fixtures/";

describe("Studio canvas fixtures", () => {
  const kir = compile(read("../../cli/test/fixtures/studio/approval.kerangka.json"));

  it("match the generated OpenAPI contract", () => {
    expect(JSON.parse(read(`${fixtures}approval.openapi.json`))).toEqual(JSON.parse(JSON.stringify(generateOpenAPI(kir))));
  });

  it("match the generated PostgreSQL DDL, header comments aside", () => {
    const ddl = generateDDL(kir, { dialect: "postgres" })
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();
    expect(read(`${fixtures}approval.postgres.sql`).trim()).toBe(ddl);
  });
});
