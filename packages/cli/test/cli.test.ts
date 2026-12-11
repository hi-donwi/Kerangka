import { describe, expect, it, afterAll, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  checkCommand,
  buildCommand,
  ddlCommand,
  dbDiffCommand,
  openapiCommand,
  graphqlCommand,
  mcpCommand,
  uidlCommand,
  screensCommand,
  codegenCommand,
  diffCommand,
  composeCommand,
  emitCommand,
  lintCommand,
  graphCommand,
  expandCommand,
  pkgCommand,
  VERSION,
  serveCommand,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplePath = path.resolve(__dirname, "../../../examples/invoicing.kerangka.json");
const tmpDir = path.resolve(__dirname, "../../../.tmp-cli-test");

describe("Kerangka CLI version", () => {
  it("reports the version in the CLI package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf-8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("Kerangka CLI Commands", () => {
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("checkCommand succeeds on valid example", () => {
    const success = checkCommand(examplePath);
    expect(success).toBe(true);
  });

  it("buildCommand produces KIR file", () => {
    const outPath = path.join(tmpDir, "invoicing.kir.json");
    const success = buildCommand(examplePath, outPath);
    expect(success).toBe(true);
    expect(fs.existsSync(outPath)).toBe(true);
    const content = JSON.parse(fs.readFileSync(outPath, "utf-8"));
    expect(content.kir).toBe("0.1");
    expect(content.app).toBe("invoicing");
  });

  it("ddlCommand generates SQL file", () => {
    const outSql = path.join(tmpDir, "schema.sql");
    const success = ddlCommand(examplePath, { output: outSql, dialect: "postgres" });
    expect(success).toBe(true);
    expect(fs.existsSync(outSql)).toBe(true);
    const sql = fs.readFileSync(outSql, "utf-8");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "invoice"');
  });

  it("requires stdio for durable sessions and redacts Postgres URLs", async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((message?: unknown) => errors.push(String(message)));
    try {
      expect(await serveCommand(examplePath, {
        session: "postgresql://alice:very-secret@db.example.test/kerangka",
      })).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(errors.join("\n")).toContain("--stdio");
    expect(errors.join("\n")).not.toContain("very-secret");
  });

  it("openapiCommand generates OpenAPI spec file", () => {
    const outOpenApi = path.join(tmpDir, "openapi.json");
    const success = openapiCommand(examplePath, outOpenApi);
    expect(success).toBe(true);
    expect(fs.existsSync(outOpenApi)).toBe(true);
    const spec = JSON.parse(fs.readFileSync(outOpenApi, "utf-8"));
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.title).toBe("Invoicing");
  });

  it("openapiCommand includes the runtime operational routes when requested", () => {
    const outOpenApi = path.join(tmpDir, "openapi-operational.json");
    const success = openapiCommand(examplePath, outOpenApi, { includeOperationalRoutes: true });
    expect(success).toBe(true);
    const spec = JSON.parse(fs.readFileSync(outOpenApi, "utf-8"));
    expect(spec.paths["/api/events"].get).toBeDefined();
    expect(spec.paths["/api/effects/{id}/nack"].post).toBeDefined();
    expect(spec.paths["/api/mcp/tools"].get).toBeDefined();
    expect(spec.paths["/api/mcp/call"].post).toBeDefined();
    expect(spec.paths["/api/mcp"]).toBeUndefined();
    expect(spec.paths["/screens/{viewId}"].get).toBeDefined();
  });

  it("graphqlCommand generates GraphQL SDL file", () => {
    const outGql = path.join(tmpDir, "schema.graphql");
    const success = graphqlCommand(examplePath, outGql);
    expect(success).toBe(true);
    expect(fs.existsSync(outGql)).toBe(true);
    const gql = fs.readFileSync(outGql, "utf-8");
    expect(gql).toContain("type Invoice {");
  });

  it("mcpCommand generates MCP tool definitions file", () => {
    const outMcp = path.join(tmpDir, "mcp.json");
    const success = mcpCommand(examplePath, outMcp);
    expect(success).toBe(true);
    expect(fs.existsSync(outMcp)).toBe(true);
    const data = JSON.parse(fs.readFileSync(outMcp, "utf-8"));
    expect(Array.isArray(data.tools)).toBe(true);
  });

  it("uidlCommand generates UIDL screens directory and refuses a dashboard it cannot compute", () => {
    const outUidlDir = path.join(tmpDir, "uidl-screens");
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((msg?: unknown) => {
      errors.push(String(msg));
    });
    const success = uidlCommand(examplePath, outUidlDir);
    spy.mockRestore();
    expect(success).toBe(true);
    expect(fs.existsSync(outUidlDir)).toBe(true);
    expect(fs.existsSync(path.join(outUidlDir, "invoices.uidl.json"))).toBe(true);
    expect(fs.existsSync(path.join(outUidlDir, "home.uidl.json"))).toBe(false);
    expect(errors.some((line) => line.includes("GET /screens/home"))).toBe(true);
  });

  it("screensCommand generates UIDL screens via page recipes", () => {
    const outScreensDir = path.join(tmpDir, "recipe-screens");
    const success = screensCommand(examplePath, outScreensDir);
    expect(success).toBe(true);
    expect(fs.existsSync(outScreensDir)).toBe(true);
    expect(fs.existsSync(path.join(outScreensDir, "invoices.screen.json"))).toBe(true);
    expect(fs.existsSync(path.join(outScreensDir, "invoice.screen.json"))).toBe(true);
    expect(fs.existsSync(path.join(outScreensDir, "home.screen.json"))).toBe(true);
  });

  it("emitCommand supports 'screens' target", () => {
    const outEmitScreensDir = path.join(tmpDir, "emit-screens");
    const success = emitCommand("screens", examplePath, { output: outEmitScreensDir });
    expect(success).toBe(true);
    expect(fs.existsSync(outEmitScreensDir)).toBe(true);
    expect(fs.existsSync(path.join(outEmitScreensDir, "invoices.screen.json"))).toBe(true);
  });


  it("codegenCommand generates TypeScript code", () => {
    const outTs = path.join(tmpDir, "models.ts");
    const success = codegenCommand(examplePath, { target: "ts", output: outTs });
    expect(success).toBe(true);
    expect(fs.existsSync(outTs)).toBe(true);
    const content = fs.readFileSync(outTs, "utf-8");
    expect(content).toContain("export interface Invoice {");
  });

  it("codegenCommand generates Rust code", () => {
    const outRs = path.join(tmpDir, "models.rs");
    const success = codegenCommand(examplePath, { target: "rust", output: outRs });
    expect(success).toBe(true);
    expect(fs.existsSync(outRs)).toBe(true);
    const content = fs.readFileSync(outRs, "utf-8");
    expect(content).toContain("pub struct Invoice {");
    expect(content).toContain("use serde::{Deserialize, Serialize};");
  });

  it("codegenCommand generates Dart code", () => {
    const outDart = path.join(tmpDir, "models.dart");
    const success = codegenCommand(examplePath, { target: "dart", output: outDart });
    expect(success).toBe(true);
    expect(fs.existsSync(outDart)).toBe(true);
    const content = fs.readFileSync(outDart, "utf-8");
    expect(content).toContain("class Invoice {");
    expect(content).toContain("factory Invoice.fromJson(Map<String, dynamic> json)");
  });

  it("diffCommand analyzes differences between two models", () => {
    const success = diffCommand(examplePath, examplePath);
    expect(success).toBe(true);
  });

  it("composeCommand generates docker-compose.yml file", () => {
    const outCompose = path.join(tmpDir, "docker-compose.yml");
    const success = composeCommand(examplePath, { output: outCompose });
    expect(success).toBe(true);
    expect(fs.existsSync(outCompose)).toBe(true);
    const content = fs.readFileSync(outCompose, "utf-8");
    expect(content).toContain("postgres:16-alpine");
    expect(content).toContain("valkey/valkey:8-alpine");
  });

  it("emitCommand dispatches to targets", () => {
    const outEmit = path.join(tmpDir, "emitted-compose.yml");
    const success = emitCommand("compose", examplePath, { output: outEmit });
    expect(success).toBe(true);
    expect(fs.existsSync(outEmit)).toBe(true);

    const outRust = path.join(tmpDir, "emitted-types.rs");
    const successRust = emitCommand("types:rust", examplePath, { output: outRust });
    expect(successRust).toBe(true);
    expect(fs.existsSync(outRust)).toBe(true);
    expect(fs.readFileSync(outRust, "utf-8")).toContain("pub struct Invoice {");

    const outDart = path.join(tmpDir, "emitted-types.dart");
    const successDart = emitCommand("types:dart", examplePath, { output: outDart });
    expect(successDart).toBe(true);
    expect(fs.existsSync(outDart)).toBe(true);
    expect(fs.readFileSync(outDart, "utf-8")).toContain("class Invoice {");
  });


  it("lintCommand passes on every example with the recommended preset", () => {
    const examplesDir = path.resolve(__dirname, "../../../examples");
    for (const name of ["todo", "invoicing", "leave-request", "inventory"]) {
      expect(lintCommand(path.join(examplesDir, `${name}.kerangka.json`))).toBe(true);
    }
    // A workspace directory resolves to its manifest.
    expect(lintCommand(path.join(examplesDir, "commerce"))).toBe(true);
  });

  it("lintCommand reports a finding and fails", () => {
    const badPath = path.join(tmpDir, "bad.kerangka.json");
    fs.writeFileSync(
      badPath,
      JSON.stringify(
        {
          kerangka: "0.1",
          app: "Bad_App",
          entities: { order: { fields: { id: "uuid!" } } },
          events: { PlaceOrder: { id: "uuid!" } },
        },
        null,
        2
      )
    );
    expect(lintCommand(badPath, { failOn: "warning" })).toBe(false);
  });

  it("lintCommand emits a machine-readable report", () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
    try {
      lintCommand(examplePath, { format: "json" });
    } finally {
      console.log = original;
    }
    const report = JSON.parse(lines.join("\n"));
    expect(report.ok).toBe(true);
    expect(report.preset).toBe("kerangka:recommended");
    expect(report.diagnostics).toEqual([]);
    expect(report.counts.entities).toBe(3);
  });

  it("lintCommand honours the kerangka:off preset", () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
    try {
      lintCommand(examplePath, { format: "json", preset: "kerangka:off" });
    } finally {
      console.log = original;
    }
    expect(JSON.parse(lines.join("\n")).preset).toBe("kerangka:off");
  });

  it("graphCommand generates Mermaid flowchart for multi-context workspace", () => {
    const commercePath = path.resolve(__dirname, "../../../examples/commerce");
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
    try {
      const ok = graphCommand(commercePath);
      expect(ok).toBe(true);
    } finally {
      console.log = original;
    }
    const output = lines.join("\n");
    expect(output).toContain("flowchart TD");
    expect(output).toContain("orders");
    expect(output).toContain("billing");
    expect(output).toContain("inventory");
    expect(output).toContain("billing -->|depends on| orders");
    expect(output).toContain("orders -.->|on: OrderPlaced| billing");
  });

  it("graphCommand groups into services when topology is provided", () => {
    const commercePath = path.resolve(__dirname, "../../../examples/commerce");
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
    try {
      const ok = graphCommand(commercePath, { topology: "distributed" });
      expect(ok).toBe(true);
    } finally {
      console.log = original;
    }
    const output = lines.join("\n");
    expect(output).toContain("subgraph svc_orders_service");
    expect(output).toContain("subgraph svc_billing_service");
    expect(output).toContain("subgraph svc_inventory_service");
  });

  it("graphCommand generates JSON format and writes to file", () => {
    const commercePath = path.resolve(__dirname, "../../../examples/commerce");
    const outGraph = path.join(tmpDir, "graph.json");
    const ok = graphCommand(commercePath, { format: "json", output: outGraph });
    expect(ok).toBe(true);
    expect(fs.existsSync(outGraph)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(outGraph, "utf-8"));
    expect(parsed.app).toBe("commerce");
    expect(parsed.nodes.length).toBe(3);
    expect(parsed.edges.some((e: any) => e.type === "dependsOn")).toBe(true);
  });

  it("graphCommand renders single-file model entities", () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
    try {
      const ok = graphCommand(examplePath);
      expect(ok).toBe(true);
    } finally {
      console.log = original;
    }
    const output = lines.join("\n");
    expect(output).toContain("flowchart TD");
    expect(output).toContain("Invoice");
  });

  it("pkgCommand generates lockfile and lists packages", () => {
    const lockPath = path.join(tmpDir, "kerangka.lock");
    const ok = pkgCommand("lock", examplePath, { output: lockPath });
    expect(ok).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(true);

    const lock = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    expect(lock.lockfileVersion).toBe(1);
    expect(lock.packages["@kerangka/std"]).toBeDefined();

    const listOk = pkgCommand("list", examplePath);
    expect(listOk).toBe(true);
  });

  it("expandCommand resolves traits and prints expanded fields", () => {
    const testModel = path.join(tmpDir, "trait-test.kerangka.json");
    fs.writeFileSync(
      testModel,
      JSON.stringify({
        kerangka: "0.1",
        app: "expand-test",
        entities: {
          Document: {
            traits: ["std:auditable", "std:tenantScoped"],
            fields: {
              title: "string!",
            },
          },
        },
      })
    );

    const ok = expandCommand(testModel);
    expect(ok).toBe(true);
  });

  it("dbDiffCommand writes a SQL migration from two model versions", async () => {
    const oldModel = path.join(tmpDir, "db-old.kerangka.json");
    const newModel = path.join(tmpDir, "db-new.kerangka.json");
    fs.writeFileSync(
      oldModel,
      JSON.stringify({
        kerangka: "0.1",
        app: "dbdiff",
        entities: {
          Widget: { fields: { name: "string!" } },
        },
      })
    );
    fs.writeFileSync(
      newModel,
      JSON.stringify({
        kerangka: "0.1",
        app: "dbdiff",
        entities: {
          Widget: { fields: { name: "string!", kind: "string" } },
        },
      })
    );

    const outSql = path.join(tmpDir, "migration.sql");
    const ok = await dbDiffCommand(oldModel, newModel, { output: outSql, dialect: "postgres" });
    expect(ok).toBe(true);
    expect(fs.existsSync(outSql)).toBe(true);
    const sql = fs.readFileSync(outSql, "utf-8");
    expect(sql).toContain('ADD COLUMN "kind" TEXT');
  });

  it("dbDiffCommand refuses SQLite expression-default additions instead of writing a no-op", async () => {
    const oldModel = path.join(tmpDir, "sqlite-default-old.kerangka.json");
    const newModel = path.join(tmpDir, "sqlite-default-new.kerangka.json");
    const outSql = path.join(tmpDir, "sqlite-default-migration.sql");
    fs.writeFileSync(
      oldModel,
      JSON.stringify({
        kerangka: "0.1",
        app: "sqlite-default-migration",
        entities: { Widget: { fields: { name: "string!" } } },
      })
    );
    fs.writeFileSync(
      newModel,
      JSON.stringify({
        kerangka: "0.1",
        app: "sqlite-default-migration",
        entities: { Widget: { fields: { name: "string!", createdAt: "datetime! = now()" } } },
      })
    );

    const ok = await dbDiffCommand(oldModel, newModel, { dialect: "sqlite", output: outSql });
    expect(ok).toBe(false);
    expect(fs.existsSync(outSql)).toBe(false);
  });

  it("dbDiffCommand fails on invalid dialect, missing file, and bad phase", async () => {
    const model = path.join(tmpDir, "db-old.kerangka.json");

    const badDialect = await dbDiffCommand(model, model, { dialect: "oracle" });
    expect(badDialect).toBe(false);

    const missing = await dbDiffCommand(path.join(tmpDir, "nope.json"), model);
    expect(missing).toBe(false);

    const badPhase = await dbDiffCommand(model, model, { phase: "sideways" });
    expect(badPhase).toBe(false);
  });

  it("dbDiffCommand gates destructive steps behind --allow-destructive", async () => {
    const oldModel = path.join(tmpDir, "drop-old.kerangka.json");
    const newModel = path.join(tmpDir, "drop-new.kerangka.json");
    fs.writeFileSync(
      oldModel,
      JSON.stringify({
        kerangka: "0.1",
        app: "drop",
        entities: {
          Gadget: { fields: { name: "string!", legacy: "string" } },
        },
      })
    );
    fs.writeFileSync(
      newModel,
      JSON.stringify({
        kerangka: "0.1",
        app: "drop",
        entities: {
          Gadget: { fields: { name: "string!" } },
        },
      })
    );

    const gatedOutput = path.join(tmpDir, "drop-gated-migration.sql");
    const gated = await dbDiffCommand(oldModel, newModel, {
      checkDestructive: true,
      output: gatedOutput,
    });
    expect(gated).toBe(false);
    expect(fs.existsSync(gatedOutput)).toBe(false);

    const allowed = await dbDiffCommand(oldModel, newModel, {
      checkDestructive: true,
      allowDestructive: true,
    });
    expect(allowed).toBe(true);
  });

  it("dbDiffCommand diffs a SQLite database against a model", async () => {
    const dbPath = path.join(tmpDir, "legacy-cli.sqlite");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE widget (id TEXT PRIMARY KEY, name TEXT NOT NULL);");
    } finally {
      db.close();
    }

    const model = path.join(tmpDir, "db-old.kerangka.json");
    const outSql = path.join(tmpDir, "import-migration.sql");
    const ok = await dbDiffCommand(dbPath, model, { dialect: "sqlite", output: outSql });
    expect(ok).toBe(true);
    expect(fs.existsSync(outSql)).toBe(true);
    const sql = fs.readFileSync(outSql, "utf-8");
    expect(sql).toContain("DESTRUCTIVE OPERATIONS DETECTED");
  });

  it("dbDiffCommand accepts a compiled KIR build as a source", async () => {
    const kirPath = path.join(tmpDir, "db-old.kir.json");
    const raw = JSON.parse(fs.readFileSync(path.join(tmpDir, "db-old.kerangka.json"), "utf-8"));
    const { compile } = await import("@kerangka/compiler");
    fs.writeFileSync(kirPath, JSON.stringify(compile(raw)));

    const ok = await dbDiffCommand(kirPath, path.join(tmpDir, "db-old.kerangka.json"));
    expect(ok).toBe(true);
  });
});

