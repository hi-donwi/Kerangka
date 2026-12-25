import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { compile, CompilerError } from "../src/index.js";

const examplesDir = resolve(__dirname, "../../../examples");
const commercePath = resolve(examplesDir, "commerce/kerangka.json");

describe("Workspace Compiler - Multi-Context Compilation", () => {
  it("compiles commerce multi-context workspace with all entities, events, and policies", () => {
    const raw = fs.readFileSync(commercePath, "utf8");
    const kir = compile(raw, { sourcePath: commercePath });

    expect(kir.app).toBe("commerce");
    expect(kir.kir).toBe("0.1");

    // All entities across contexts must be flattened
    expect(Object.keys(kir.entities).sort()).toEqual([
      "Invoice",
      "Order",
      "OrderLine",
      "StockReservation",
    ]);

    // Order entity checks
    expect(kir.entities.Order!.fields.orderNumber).toBeDefined();
    expect(kir.entities.Order!.fields.totalAmount).toBeDefined();
    expect(kir.entities.Order!.workflow?.transitions.place).toBeDefined();
    expect(kir.entities.Order!.workflow?.transitions.cancel).toBeDefined();

    // OrderLine entity checks
    expect(kir.entities.OrderLine!.embedded).toBe(true);

    // Invoice entity checks
    expect(kir.entities.Invoice!.fields.invoiceNumber).toBeDefined();
    expect(kir.entities.Invoice!.workflow?.transitions.markPaid).toBeDefined();

    // StockReservation entity checks
    expect(kir.entities.StockReservation!.fields.status).toBeDefined();

    // Events must be aggregated
    expect(kir.events).toBeDefined();
    expect(kir.events!.OrderPlaced).toBeDefined();
    expect(kir.events!.OrderCancelled).toBeDefined();
    expect(kir.events!.InvoicePaid).toBeDefined();

    // Policies must be aggregated; two contexts named theirs the same, so each keeps a
    // namespaced key instead of one overwriting the other.
    expect(kir.policies).toBeDefined();
    expect(Object.keys(kir.policies!).sort()).toEqual([
      "billing.onOrderPlaced",
      "inventory.onOrderPlaced",
    ]);
  });

  it("detects dependency cycles between contexts (DEPENDENCY_CYCLE)", () => {
    const tmpDir = fs.mkdtempSync(resolve(os.tmpdir(), "kerangka-cycle-"));
    try {
      const rootManifest = {
        kerangka: "0.1",
        app: "cycle-app",
        contexts: ["a", "b"],
      };
      fs.writeFileSync(resolve(tmpDir, "kerangka.json"), JSON.stringify(rootManifest));
      fs.mkdirSync(resolve(tmpDir, "contexts/a"), { recursive: true });
      fs.mkdirSync(resolve(tmpDir, "contexts/b"), { recursive: true });

      fs.writeFileSync(
        resolve(tmpDir, "contexts/a/context.kerangka.json"),
        JSON.stringify({
          context: "a",
          dependsOn: ["b"],
          entities: { EntityA: { fields: { name: "string!" } } },
        })
      );

      fs.writeFileSync(
        resolve(tmpDir, "contexts/b/context.kerangka.json"),
        JSON.stringify({
          context: "b",
          dependsOn: ["a"],
          entities: { EntityB: { fields: { title: "string!" } } },
        })
      );

      const rootPath = resolve(tmpDir, "kerangka.json");
      expect(() =>
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath })
      ).toThrowError(CompilerError);

      try {
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath });
      } catch (err) {
        expect(err).toBeInstanceOf(CompilerError);
        const diags = (err as CompilerError).diagnostics;
        expect(diags.some((d) => d.code === "DEPENDENCY_CYCLE")).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces boundary rule: foreign events consumed by policies must be exported (NOT_EXPORTED)", () => {
    const tmpDir = fs.mkdtempSync(resolve(os.tmpdir(), "kerangka-export-"));
    try {
      const rootManifest = {
        kerangka: "0.1",
        app: "export-app",
        contexts: ["producer", "consumer"],
      };
      fs.writeFileSync(resolve(tmpDir, "kerangka.json"), JSON.stringify(rootManifest));
      fs.mkdirSync(resolve(tmpDir, "contexts/producer"), { recursive: true });
      fs.mkdirSync(resolve(tmpDir, "contexts/consumer"), { recursive: true });

      // Producer has PrivateEvent but only exports PublicEvent
      fs.writeFileSync(
        resolve(tmpDir, "contexts/producer/context.kerangka.json"),
        JSON.stringify({
          context: "producer",
          exports: { events: ["PublicEvent"] },
          events: {
            PublicEvent: { id: "string!" },
            PrivateEvent: { secret: "string!" },
          },
          entities: { ProdEntity: { fields: { name: "string!" } } },
        })
      );

      // Consumer depends on producer but listens to PrivateEvent
      fs.writeFileSync(
        resolve(tmpDir, "contexts/consumer/context.kerangka.json"),
        JSON.stringify({
          context: "consumer",
          dependsOn: ["producer"],
          entities: { ConsEntity: { fields: { name: "string!" } } },
          policies: {
            onPrivate: {
              on: "producer.PrivateEvent",
              run: "ConsEntity.create",
            },
          },
        })
      );

      const rootPath = resolve(tmpDir, "kerangka.json");
      expect(() =>
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath })
      ).toThrowError(CompilerError);

      try {
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath });
      } catch (err) {
        expect(err).toBeInstanceOf(CompilerError);
        const diags = (err as CompilerError).diagnostics;
        expect(diags.some((d) => d.code === "NOT_EXPORTED")).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces boundary rule: emitted events must be declared (UNDECLARED_EVENT)", () => {
    const tmpDir = fs.mkdtempSync(resolve(os.tmpdir(), "kerangka-event-"));
    try {
      const rootManifest = {
        kerangka: "0.1",
        app: "event-app",
        contexts: ["main"],
      };
      fs.writeFileSync(resolve(tmpDir, "kerangka.json"), JSON.stringify(rootManifest));
      fs.mkdirSync(resolve(tmpDir, "contexts/main"), { recursive: true });

      fs.writeFileSync(
        resolve(tmpDir, "contexts/main/context.kerangka.json"),
        JSON.stringify({
          context: "main",
          entities: {
            Order: {
              fields: { status: "enum(draft, placed) = draft" },
              workflow: {
                field: "status",
                transitions: {
                  place: {
                    from: "draft",
                    to: "placed",
                    then: [{ emit: "GhostEvent", data: {} }],
                  },
                },
              },
            },
          },
          events: {},
        })
      );

      const rootPath = resolve(tmpDir, "kerangka.json");
      expect(() =>
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath })
      ).toThrowError(CompilerError);

      try {
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath });
      } catch (err) {
        expect(err).toBeInstanceOf(CompilerError);
        const diags = (err as CompilerError).diagnostics;
        expect(diags.some((d) => d.code === "UNDECLARED_EVENT")).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports error when declared context directory does not exist (CONTEXT_NOT_FOUND)", () => {
    const tmpDir = fs.mkdtempSync(resolve(os.tmpdir(), "kerangka-missing-ctx-"));
    try {
      const rootManifest = {
        kerangka: "0.1",
        app: "missing-ctx-app",
        contexts: ["ghost"],
      };
      fs.writeFileSync(resolve(tmpDir, "kerangka.json"), JSON.stringify(rootManifest));
      const rootPath = resolve(tmpDir, "kerangka.json");

      expect(() =>
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath })
      ).toThrowError(CompilerError);

      try {
        compile(fs.readFileSync(rootPath, "utf8"), { sourcePath: rootPath });
      } catch (err) {
        expect(err).toBeInstanceOf(CompilerError);
        const diags = (err as CompilerError).diagnostics;
        expect(diags.some((d) => d.code === "CONTEXT_NOT_FOUND")).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("the files of a context", () => {
  /** Writes a workspace of the given files and compiles it. */
  const inWorkspace = (files: Record<string, unknown>, root: Record<string, unknown> = {}) => {
    const dir = fs.mkdtempSync(resolve(os.tmpdir(), "kerangka-files-"));
    try {
      const contexts = [...new Set(Object.keys(files).map((file) => file.split("/")[0]!))];
      for (const [file, content] of Object.entries(files)) {
        const target = resolve(dir, "contexts", file);
        fs.mkdirSync(resolve(target, ".."), { recursive: true });
        fs.writeFileSync(target, JSON.stringify(content));
      }
      const source = JSON.stringify({ kerangka: "0.1", app: "files", contexts, ...root });
      try {
        return { kir: compile(source, { sourcePath: resolve(dir, "kerangka.json") }), problems: [] };
      } catch (error) {
        return { problems: (error as CompilerError).diagnostics };
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const reported = (...args: Parameters<typeof inWorkspace>) =>
    inWorkspace(...args).problems.map(({ code, path }) => `${code} ${path}`);

  const Note = { fields: { title: "string!" }, permissions: { read: ["admin"] } };

  it("are held to the shape of a model, and named in the report", () => {
    const { problems } = inWorkspace({
      "notes/context.kerangka.json": { context: "notes", entities: { Note: { fields: {}, permisions: {} } } },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      code: "UNKNOWN_KEY",
      message: "Unknown entity key 'permisions'. (in 'contexts/notes/context.kerangka.json')",
      path: "/contexts/notes/entities/Note/permisions",
      hint: "Did you mean 'permissions'?",
    });
  });

  it.each([
    ["an unknown key", { entites: {} }, "UNKNOWN_KEY /contexts/notes/entites"],
    ["what belongs to the root document", { views: {} }, "UNKNOWN_KEY /contexts/notes/views"],
    ["a map that is none", { entities: ["Note"] }, "SCHEMA_INVALID /contexts/notes/entities"],
    ["a trait that nothing would read", { traits: { owned: { workflow: {} } } }, "UNKNOWN_KEY /contexts/notes/traits/owned/workflow"],
    ["`dependsOn` as text", { dependsOn: "orders" }, "SCHEMA_INVALID /contexts/notes/dependsOn"],
    ["an unknown kind of export", { exports: { event: ["NoteMade"] } }, "UNKNOWN_KEY /contexts/notes/exports/event"],
  ])("are refused with %s", (_, more, expected) => {
    expect(reported({ "notes/context.kerangka.json": { context: "notes", ...more } })).toEqual([expected]);
  });

  it("hold one aggregate each, with the entities and events that belong to it", () => {
    const { kir, problems } = inWorkspace({
      "notes/context.kerangka.json": { context: "notes" },
      "notes/aggregates/Note.kerangka.json": {
        aggregate: "Note",
        ...Note,
        entities: { Line: { embedded: true, fields: { text: "string!" } } },
        events: { NoteMade: { title: "string!" } },
      },
      "notes/aggregates/parts.kerangka.json": { entities: { Tag: { fields: { name: "string! unique" } } } },
    });
    expect(problems).toEqual([]);
    expect(Object.keys(kir!.entities).sort()).toEqual(["Line", "Note", "Tag"]);
    expect(kir!.entities.Note).not.toHaveProperty("aggregate");
    expect(kir!.entities.Note!.permissions).toEqual({ read: ["admin"] });
    expect(kir!.events).toEqual({ NoteMade: { title: "string!" } });
  });

  it.each([
    ["a misspelled key", { aggregate: "Note", ...Note, permisions: {} }, "UNKNOWN_KEY /contexts/notes/entities/Note/permisions"],
    ["a name that is none", { aggregate: 7, ...Note }, "SCHEMA_INVALID /contexts/notes/aggregates/Note.kerangka.json"],
    ["a list", [Note], "SCHEMA_INVALID /contexts/notes"],
  ])("are refused with an aggregate with %s", (_, aggregate, expected) => {
    expect(reported({ "notes/aggregates/Note.kerangka.json": aggregate })).toEqual([expected]);
  });

  it("are refused where nothing reads them", () => {
    const files = { "notes/context.kerangka.json": { context: "notes" }, "notes/policies.kerangka.json": { policies: {} } };
    expect(reported(files)).toEqual(["CONTEXT_FILE_UNKNOWN /contexts/notes"]);
  });

  it("do not give one name two meanings", () => {
    const other = { ...Note, permissions: { read: ["viewer"] } };
    expect(
      reported({
        "a/context.kerangka.json": { context: "a", entities: { Note } },
        "b/context.kerangka.json": { context: "b", entities: { Note: other } },
      })
    ).toEqual(["DUPLICATE_DECLARATION /contexts/b/entities/Note"]);
    expect(reported({ "a/context.kerangka.json": { context: "a", entities: { Note } } }, { entities: { Note: other } })).toEqual([
      "DUPLICATE_DECLARATION /contexts/a/entities/Note",
    ]);
    expect(
      reported({
        "a/context.kerangka.json": { context: "a", entities: { Note } },
        "a/aggregates/Note.kerangka.json": other,
      })
    ).toEqual(["DUPLICATE_DECLARATION /contexts/a/entities/Note"]);
    // The same event is written down by both sides of a subscription; that is one meaning.
    const events = { NoteMade: { title: "string!" } };
    expect(reported({ "a/context.kerangka.json": { events }, "b/context.kerangka.json": { events } })).toEqual([]);
  });
});
