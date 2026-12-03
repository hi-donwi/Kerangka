import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { applyDraftOperations, sourceRevision, type DraftOperation, type SourceSnapshot } from "../src/index.js";

// Route by role is edited as the model's whole `navigation` list (ADR-0052). The edit
// changes only that value, and the compiler decides whether its views and roles exist.
const model = `{
  "kerangka": "0.1",
  "app": "navigation-probe",
  "roles": ["employee", "manager"],
  "entities": {
    "Request": { "fields": { "id": "string!", "title": "string!" }, "permissions": { "read": ["employee", "manager"] } }
  },
  "views": {
    "requests": { "list": "Request" },
    "request": { "form": "Request" }
  }
}
`;

const entry = "app.kerangka.json";

function run(operations: Record<string, unknown>[], text = model, format: "json" | "yaml" = "json") {
  const sources = { [entry]: { format, text } };
  const snapshot: SourceSnapshot = { entry, sources, revision: sourceRevision(sources), excluded: 0 };
  const result = applyDraftOperations(snapshot, {
    expectedRevision: snapshot.revision,
    operations: operations as unknown as DraftOperation[],
  });
  const after = result.sources[entry]!.text;
  return { result, text: after, errors: result.diagnostics.filter((item) => item.severity === "error") };
}

describe("setNavigation", () => {
  it("adds a navigation list of view ids on one line, keeping every other byte", () => {
    const { result, text, errors } = run([{ op: "setNavigation", entries: ["requests"] }]);
    expect(errors).toEqual([]);
    expect(result.applied).toEqual(["setNavigation"]);
    expect(text).toBe(model.replace('    "request": { "form": "Request" }\n  }\n}', '    "request": { "form": "Request" }\n  },\n  "navigation": ["requests"]\n}'));
    expect(compile(text).navigation).toEqual(["requests"]);
  });

  it("writes a filtered entry on its own line and replaces the list in place", () => {
    const first = run([{ op: "setNavigation", entries: ["requests"] }]).text;
    const { text, errors } = run(
      [{ op: "setNavigation", entries: [{ view: "request", roles: ["employee"] }, { view: "requests" }] }],
      first,
    );
    expect(errors).toEqual([]);
    expect(text).toContain('  "navigation": [\n    { "view": "request", "roles": ["employee"] },\n    { "view": "requests" }\n  ]\n}');
    expect(text.slice(0, text.indexOf('  "navigation"'))).toBe(first.slice(0, first.indexOf('  "navigation"')));
    expect(compile(text).navigation).toEqual([{ view: "request", roles: ["employee"] }, { view: "requests" }]);
  });

  it("writes a navigation that names an unknown role, and the draft reports the compiler's refusal", () => {
    const { result, text, errors } = run([{ op: "setNavigation", entries: [{ view: "requests", roles: ["auditor"] }] }]);
    expect(result.applied).toEqual(["setNavigation"]);
    expect(text).toContain('"roles": ["auditor"]');
    expect(errors).toEqual([
      expect.objectContaining({ code: "NAVIGATION_UNKNOWN_ROLE", path: "/navigation/0/roles/0", source: entry, line: 13 }),
    ]);
  });

  it("refuses a YAML source, which stays source-only", () => {
    const yaml = "kerangka: '0.1'\napp: probe\n";
    const { text, errors } = run([{ op: "setNavigation", entries: [] }], yaml, "yaml");
    expect(text).toBe(yaml);
    expect(errors.map((item) => item.code)).toEqual(["STUDIO_WRITE_UNSUPPORTED"]);
  });
});
