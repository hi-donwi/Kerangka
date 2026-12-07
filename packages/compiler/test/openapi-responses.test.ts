import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile, generateOpenAPI } from "../src/index.js";

type Operation = { responses: Record<string, { $ref?: string }> };

describe("OpenAPI projection: the answers an operation can give", () => {
  const examplesDir = resolve(__dirname, "../../../examples");
  const kir = compile(readFileSync(resolve(examplesDir, "invoicing.kerangka.json"), "utf8"));
  const paths = generateOpenAPI(kir).paths as Record<string, Record<string, Operation>>;
  const statuses = (route: string, method: string) => Object.keys(paths[route]![method]!.responses);

  it("declares the validation failure of a create as 422 and a repeated key or unique value as 409", () => {
    expect(statuses("/api/invoice", "post")).toEqual(expect.arrayContaining(["201", "400", "403", "409", "422"]));
  });

  it("declares the refusals of an update: forbidden, version conflict and invalid input", () => {
    expect(statuses("/api/invoice/{id}", "put")).toEqual(
      expect.arrayContaining(["200", "400", "403", "404", "409", "422"])
    );
  });

  it("declares a delete that is forbidden or refused because the record is still referenced", () => {
    expect(statuses("/api/invoice/{id}", "delete")).toEqual(expect.arrayContaining(["204", "403", "404", "409"]));
  });

  it("declares a failed action as 422 and a missing record as 404", () => {
    const actionRoutes = Object.keys(paths).filter((route) => route.includes("/actions/"));
    expect(actionRoutes.length).toBeGreaterThan(0);
    for (const route of actionRoutes) {
      expect(statuses(route, "post")).toEqual(expect.arrayContaining(["200", "400", "403", "404", "422"]));
    }
  });

  it("points every declared problem at the shared Problem Details response", () => {
    for (const route of ["/api/invoice", "/api/invoice/{id}"]) {
      for (const operation of Object.values(paths[route]!)) {
        if (!operation.responses) continue;
        for (const [status, response] of Object.entries(operation.responses)) {
          if (Number(status) >= 400) expect(response.$ref).toBe("#/components/responses/ProblemResponse");
        }
      }
    }
  });
});
