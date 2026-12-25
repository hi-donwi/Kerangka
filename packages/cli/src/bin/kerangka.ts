#!/usr/bin/env node
/**
 * Kerangka CLI Entrypoint
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { parseArgs } from "node:util";
import { VERSION } from "../index.js";
import { checkCommand } from "../commands/check.js";
import { lintCommand } from "../commands/lint.js";
import { buildCommand } from "../commands/build.js";
import { expandCommand } from "../commands/expand.js";
import { statsCommand } from "../commands/stats.js";
import { testCommand } from "../commands/test.js";
import { ddlCommand } from "../commands/ddl.js";
import { dbDiffCommand } from "../commands/db.js";
import { openapiCommand } from "../commands/openapi.js";
import { graphqlCommand } from "../commands/graphql.js";
import { mcpCommand } from "../commands/mcp.js";
import { uidlCommand } from "../commands/uidl.js";
import { screensCommand } from "../commands/screens.js";
import { devCommand } from "../commands/dev.js";
import { codegenCommand } from "../commands/codegen.js";
import { diffCommand } from "../commands/diff.js";
import { composeCommand } from "../commands/compose.js";
import { emitCommand } from "../commands/emit.js";
import { accessCommand } from "../commands/access.js";
import { graphCommand } from "../commands/graph.js";
import { initCommand, listStartersCommand } from "../commands/init.js";
import { addCommand } from "../commands/add.js";
import { serveCommand } from "../commands/serve.js";
import { runCommand } from "../commands/run.js";
import { verifyCommand } from "../commands/verify.js";
import { decisionsExportCommand, decisionsImportCommand } from "../commands/decisions.js";
import { pkgCommand } from "../commands/pkg.js";
import { scaffoldCommand, type BackendStack, type FrontendStack, type DatabaseDialect } from "../commands/scaffold.js";
import { switchCommand } from "../commands/switch.js";


function printHelp(): void {
  console.log(`
Kerangka CLI v${VERSION}
One JSON skeleton. Every stack.

USAGE:
  kerangka <command> <file> [options]
  kerangka emit <target> <file> [options]

COMMANDS:
  init [starter]          Write a starter into a new project; --list shows every starter
  scaffold [name]         Scaffold polyglot starter with backend (go|python|rust|node) and frontend (react|flutter)
  switch <type> <stack>   Switch stack in current project (switch backend <go|python|rust|node> | switch frontend <react|flutter>)
  add <type> <name>       Generate files in standard structure (context, aggregate, action, policy, query, view)

  check <file>            Verify model syntax, references, and expressions
  lint <path>             Report boundaries, naming rules, and complexity budgets
  build <file>            Compile model into canonical KIR JSON
  pkg <subcommand>        Manage packages and lockfile (pkg lock | install | list)
  ddl <file>              Generate SQL DDL schema statements (PostgreSQL or SQLite)
  db <subcommand>         Database migration tools (db diff <old> <new>: plain SQL migration)
  openapi <file>          Generate OpenAPI 3.1 specification JSON
  graphql <file>          Generate GraphQL Schema Definition Language (SDL)
  mcp <file>              Generate Model Context Protocol (MCP) tool declarations
  uidl <file>             Generate UIDL screen documents for UIDL-Runtime
  screens <file>          Generate UIDL screens via page recipes (ADR-0045)
  compose <file>          Generate production-ready Docker Compose infrastructure
  emit <target> <file>    Unified projector (compose, openapi, asyncapi, json-schema, graphql, mcp,
                           uidl, sql:*, types:*)
  dev <file>              Run zero-config dev server with REST, MCP, and UIDL playground
                           (--studio also starts Studio on its own loopback port)
  studio <file|dir>       Inspect one local project in the read-only Studio (default port: 8080)
  serve <file>            Run the sidecar: REST and metadata endpoints, or --stdio JSON-RPC
                           (--session <file|postgresql-url> keeps the session across a restart)
  verify <file>           Static analysis of workflows, permissions, decision tables, and events
  decisions <subcommand>  Import or export decision tables (decisions export | decisions import)
  codegen <file>          Generate typed models (TypeScript, Java 21, Python, Go, Rust, Dart)
  diff <file1> <file2>    Analyze structural and breaking changes between two model versions
  graph <file>            Draw the architecture / context map as Mermaid
  access <file>           Show who may do what: each role against each operation, per entity
                           (--format text|json|markdown, --entity, --role)
  expand <file>           Print entities and views with shorthands, traits, and templates expanded
  stats <file>            Display architectural metrics and complexity analysis
  test <file>             Execute declarative examples against the reference engine
  run <file> <action>     Execute one action and print the result (--record, --input, --actor)

OPTIONS:
  -d, --dialect <name>    SQL dialect for 'ddl' and 'db diff' (postgres | sqlite, default: postgres)
  -t, --target <lang>     Target language for 'codegen' (ts | java | python | go | rust | dart, default: ts)

  --package <name>        Package namespace for generated Java or Go code
  --check-breaking        Exit with error code if breaking changes are detected in 'diff'
  --check-destructive     Exit with error code if unapproved destructive steps are detected in 'db diff'
  --allow-destructive     Approve the destructive steps listed by 'db diff' (use after review)
  --dry-run               Print what 'pkg install' would run and write, and do neither
  --frozen                'pkg': write nothing, and fail unless kerangka.lock matches (for CI)
  --phase <name>          Restrict 'db diff' to a migration phase (all | expand | contract, default: all)
  --format <text|json>    Diagnostics format for 'check', 'lint', and 'db diff' (default: text);
                          'access' takes markdown too
  --entity <name>         Narrow 'access' or 'emit json-schema' to one entity
  --role <name>           Narrow 'access' to one role ('none' is a caller without a role)
  --preset <name>         Lint preset for 'lint' (kerangka:recommended | kerangka:off)
  --topology <name>       Deployment topology for 'lint' and 'graph'
  --direction <TD|LR>     Layout direction for 'graph' (default: TD)
  --context <name>        Target bounded context for 'add'
  --on <event>            Event trigger for 'add policy' (e.g. orders.OrderPlaced)
  --run <action>          Target action for 'add policy' (e.g. Invoice.create)
  --name <id>             Application name for 'init'
  --fail-on <severity>    Lowest severity that fails 'lint' (error | warning, default: error)
  --stdio                 Serve JSON-RPC 2.0 over stdin/stdout instead of HTTP
  --record <path>         Initial record JSON file for 'run' (inline JSON also accepted)
  --input <path>          Action input JSON file for 'run' (inline JSON also accepted)
  --actor <path>          Actor JSON file for 'run', e.g. {"id":"u1","roles":["billing"]}
  --now <iso>             Fixed clock for 'run' (deterministic traces and timers)
  --trace                 Include the evaluation trace in the 'run' result
  --include-operational-routes  Add MCP, host-queue, UIDL, and screen routes to OpenAPI output
  -o, --output <path>     Output file or directory path (use '-' for stdout)
  -p, --port <number>     Port for 'dev' and 'serve' (default: 3000; 0 picks a free port)
  --host <name>           Address for 'dev' and 'serve' (default: localhost). The actor comes from a
                          header, so put a login in front of an address that others can reach
  --base-path <path>      Serve everything under a path such as /v1 ('dev', 'serve'), or say so in
                          the 'openapi' output
  --studio                Start Studio next to the dev server ('dev' only; its launch link prints here)
  --studio-port <number>  Studio port with 'dev --studio' (default: 8080; 0 picks a free port)
  --studio-prefix <path> Studio mount prefix (default: /studio; loopback only)
  --studio-writable     Allow Studio to save model edits back to the file (CAS-guarded)
  --drop                  Include DROP TABLE IF EXISTS statements in DDL
  --no-audit              Exclude audit columns (created_at, updated_at, etc.) in DDL
  -h, --help              Show help information
  -v, --version           Show version information

EXAMPLES:
  kerangka check examples/invoicing.kerangka.json
  kerangka check examples/invoicing.kerangka.json --format json
  kerangka lint examples/invoicing.kerangka.json
  kerangka lint examples/commerce --topology distributed --fail-on warning
  kerangka build examples/invoicing.kerangka.json -o build/invoicing.kir.json
  kerangka codegen examples/invoicing.kerangka.json --target java -o InvoiceModel.java
  kerangka codegen examples/invoicing.kerangka.json --target python -o models.py
  kerangka codegen examples/invoicing.kerangka.json --target go -o models.go
  kerangka codegen examples/invoicing.kerangka.json --target rust -o models.rs
  kerangka codegen examples/invoicing.kerangka.json --target dart -o models.dart


  kerangka diff old.json new.json --check-breaking
  kerangka db diff build/invoicing.kir.json examples/invoicing.kerangka.json
  kerangka db diff db.sqlite model.json --dialect sqlite --phase expand
  kerangka db diff old.json new.json --allow-destructive -o migrations/002_contract.sql
  kerangka graph examples/commerce
  kerangka access examples/invoicing.kerangka.json --role billing
  kerangka access examples/invoicing.kerangka.json --format markdown -o ACCESS.md
  kerangka graph examples/commerce --topology distributed
  kerangka dev examples/invoicing.kerangka.json --port 3000
  kerangka dev examples/invoicing.kerangka.json --studio
  kerangka run examples/invoicing.kerangka.json Invoice.send --record invoice.json --actor actor.json
  kerangka serve examples/todo.kerangka.json --stdio
  kerangka serve examples/todo.kerangka.json --stdio --session postgresql://user:pass@localhost/kerangka
`);
}

async function main(): Promise<void> {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        output: { type: "string", short: "o" },
        "include-operational-routes": { type: "boolean" },
        dialect: { type: "string", short: "d" },
        target: { type: "string", short: "t" },
        package: { type: "string" },
        port: { type: "string", short: "p" },
        host: { type: "string" },
        "base-path": { type: "string" },
        studio: { type: "boolean" },
        "studio-port": { type: "string" },
        "studio-prefix": { type: "string" },
        "studio-writable": { type: "boolean" },
        drop: { type: "boolean" },
        audit: { type: "boolean", default: true },
        "check-breaking": { type: "boolean" },
        entity: { type: "string" },
        role: { type: "string" },
        event: { type: "string" },
        strict: { type: "boolean" },
        id: { type: "string" },
        session: { type: "string" },
        "check-destructive": { type: "boolean" },
        "dry-run": { type: "boolean" },
        frozen: { type: "boolean" },
        "allow-destructive": { type: "boolean" },
        phase: { type: "string" },
        format: { type: "string" },
        preset: { type: "string" },
        topology: { type: "string" },
        direction: { type: "string" },
        context: { type: "string" },
        on: { type: "string" },
        run: { type: "string" },
        name: { type: "string" },
        "fail-on": { type: "string" },
        from: { type: "string" },
        into: { type: "string" },
        "hit-policy": { type: "string" },
        stdio: { type: "boolean" },
        list: { type: "boolean" },
        record: { type: "string" },
        input: { type: "string" },
        actor: { type: "string" },
        now: { type: "string" },
        trace: { type: "boolean" },
        backend: { type: "string" },
        frontend: { type: "string" },
        database: { type: "string" },
        db: { type: "string" },
        model: { type: "string" },
        cwd: { type: "string" },
      },
      allowPositionals: true,
    });


    if (values.version) {
      console.log(`kerangka v${VERSION}`);
      process.exit(0);
    }

    if (values.help || positionals.length === 0) {
      printHelp();
      process.exit(0);
    }

    const command = positionals[0]!;
    const file = positionals[1];

    if (!file && command !== "help" && command !== "version" && command !== "init" && command !== "scaffold" && command !== "decisions" && command !== "pkg" && command !== "db") {
      console.error(`Error: Missing argument for command '${command}'`);
      printHelp();
      process.exit(1);
    }

    let success = false;
    switch (command) {
      case "studio": {
        const { studioCommand } = await import("../commands/studio.js");
        success = await studioCommand(file!, {
          port: values.port === undefined ? undefined : Number(values.port),
          prefix: values["studio-prefix"],
          writable: values["studio-writable"] === true,
        });
        break;
      }
      case "init": {
        if (values.list) {
          success = listStartersCommand();
          break;
        }
        success = initCommand(positionals[1], {
          output: values.output,
          name: values.name,
          format: values.format === "yaml" ? "yaml" : "json",
        });
        break;
      }
      case "scaffold": {
        success = scaffoldCommand(positionals[1] || values.name || "my-polyglot-app", {
          output: values.output,
          backend: values.backend as BackendStack,
          frontend: values.frontend as FrontendStack,
          database: (values.db || values.database) as DatabaseDialect,
        });
        break;
      }
      case "switch": {
        const type = positionals[1];
        const target = positionals[2];
        if (!type || !target) {
          console.error("Error: 'switch' requires both target type and stack: kerangka switch <backend|frontend> <target>");
          process.exit(1);
        }
        success = switchCommand(type, target, {
          model: values.model,
          database: (values.db || values.database) as string,
          cwd: values.cwd,
        });
        break;
      }


      case "add": {
        const type = positionals[1];
        const name = positionals[2];
        if (!type || !name) {
          console.error("Error: 'add' requires both a component type and a name: kerangka add <context|aggregate|action|policy|query|view> <name>");
          process.exit(1);
        }
        success = addCommand(type, name, {
          context: values.context,
          on: values.on,
          run: values.run,
          format: values.format === "yaml" ? "yaml" : "json",
        });
        break;
      }
      case "check": {
        const format = values.format ?? "text";
        if (format !== "text" && format !== "json") {
          console.error(`Error: --format must be 'text' or 'json', got '${format}'`);
          process.exit(1);
        }
        success = checkCommand(file!, { format });
        break;
      }
      case "lint": {
        const failOn = values["fail-on"] ?? "error";
        if (failOn !== "error" && failOn !== "warning") {
          console.error(`Error: --fail-on must be 'error' or 'warning', got '${failOn}'`);
          process.exit(1);
        }
        success = lintCommand(file!, {
          format: values.format === "json" ? "json" : "text",
          preset: values.preset,
          topology: values.topology,
          failOn,
        });
        break;
      }
      case "build":
        success = buildCommand(file!, values.output);
        break;
      case "ddl":
        success = ddlCommand(file!, {
          dialect: values.dialect,
          output: values.output,
          audit: values.audit,
          drop: values.drop,
        });
        break;
      case "db": {
        const sub = positionals[1];
        if (sub === "diff") {
          const oldSource = positionals[2];
          const newSource = positionals[3];
          if (!oldSource || !newSource) {
            console.error("Error: 'db diff' requires two sources to compare: kerangka db diff <old-model|kir|schema.sql|db.sqlite> <new-model|kir|schema.sql|db.sqlite>");
            process.exit(1);
          }
          const format = values.format ?? "text";
          if (format !== "text" && format !== "json") {
            console.error(`Error: --format must be 'text' or 'json', got '${format}'`);
            process.exit(1);
          }
          success = await dbDiffCommand(oldSource, newSource, {
            dialect: values.dialect,
            phase: values.phase,
            allowDestructive: values["allow-destructive"],
            checkDestructive: values["check-destructive"],
            format,
            output: values.output,
          });
        } else {
          console.error(`Error: Unknown db subcommand '${sub}'. Use 'db diff'.`);
          process.exit(1);
        }
        break;
      }
      case "openapi":
        success = openapiCommand(file!, values.output, {
          includeOperationalRoutes: values["include-operational-routes"],
          basePath: values["base-path"],
        });
        break;
      case "graphql":
        success = graphqlCommand(file!, values.output);
        break;
      case "mcp":
        success = mcpCommand(file!, values.output);
        break;
      case "uidl":
        success = uidlCommand(file!, values.output);
        break;
      case "screens":
        success = screensCommand(file!, values.output);
        break;
      case "compose":
        success = composeCommand(file!, { output: values.output });
        break;
      case "emit": {
        const target = positionals[1];
        const targetFile = positionals[2];
        if (!target || !targetFile) {
          console.error("Error: 'emit' requires a target and file: kerangka emit <target> <file>");
          process.exit(1);
        }
        success = emitCommand(target, targetFile, {
          output: values.output,
          includeOperationalRoutes: values["include-operational-routes"],
          dialect: values.dialect,
          packageName: values.package,
          entity: values.entity,
          event: values.event,
          strict: values.strict,
          id: values.id,
          basePath: values["base-path"],
        });
        break;
      }
      case "codegen":
        success = codegenCommand(file!, {
          target: values.target,
          output: values.output,
          packageName: values.package,
        });
        break;
      case "diff":
        const secondFile = positionals[2];
        if (!secondFile) {
          console.error("Error: 'diff' requires two model files to compare: kerangka diff <old> <new>");
          process.exit(1);
        }
        success = diffCommand(file!, secondFile, {
          checkBreaking: values["check-breaking"],
        });
        break;
      case "dev":
        success = await devCommand(file!, {
          port: values.port === undefined ? undefined : Number(values.port),
          host: values.host,
          basePath: values["base-path"],
          studio: values.studio === true,
          studioPort: values["studio-port"] === undefined ? undefined : Number(values["studio-port"]),
          studioPrefix: values["studio-prefix"],
          studioWritable: values["studio-writable"] === true,
        });
        break;
      case "run": {
        const action = positionals[2];
        if (!action) {
          console.error("Error: 'run' requires an action: kerangka run <file> <Entity.action> [--record r.json]");
          process.exit(1);
        }
        success = runCommand(file!, action, {
          record: values.record,
          input: values.input,
          actor: values.actor,
          now: values.now,
          trace: values.trace,
        });
        break;
      }
      case "serve":
        success = await serveCommand(file!, {
          port: values.port === undefined ? undefined : Number(values.port),
          host: values.host,
          basePath: values["base-path"],
          stdio: values.stdio,
          session: values.session,
        });
        break;
      case "verify":
        success = verifyCommand(file!, {
          format: values.format as "text" | "json",
        });
        break;
      case "decisions": {
        const sub = positionals[1];
        if (sub === "export") {
          const tableName = positionals[2];
          if (!tableName) {
            console.error("Error: 'decisions export' requires a table name: kerangka decisions export <tableName> --from <doc>");
            process.exit(1);
          }
          const fromDoc = values.from || positionals[3];
          if (!fromDoc) {
            console.error("Error: 'decisions export' requires a source document: --from <doc.json>");
            process.exit(1);
          }
          success = decisionsExportCommand(tableName, {
            from: fromDoc,
            output: values.output,
          });
        } else if (sub === "import") {
          const tableName = positionals[2];
          const csvFile = positionals[3];
          if (!tableName || !csvFile) {
            console.error("Error: 'decisions import' requires table name and CSV file: kerangka decisions import <tableName> <csvFile> --into <doc>");
            process.exit(1);
          }
          const intoDoc = values.into || positionals[4];
          if (!intoDoc) {
            console.error("Error: 'decisions import' requires a target document: --into <doc.json>");
            process.exit(1);
          }
          success = decisionsImportCommand(tableName, csvFile, {
            into: intoDoc,
            hitPolicy: values["hit-policy"],
          });
        } else {
          console.error(`Error: Unknown decisions subcommand '${sub}'. Use 'export' or 'import'.`);
          process.exit(1);
        }
        break;
      }
      case "graph": {
        const format = values.format === "json" ? "json" : "mermaid";
        const direction = values.direction === "LR" ? "LR" : "TD";
        success = graphCommand(file!, {
          format,
          direction,
          output: values.output,
          topology: values.topology,
        });
        break;
      }
      case "expand":
        success = expandCommand(file!);
        break;
      case "pkg": {
        const sub = positionals[1] ?? "lock";
        const targetDoc = positionals[2];
        success = pkgCommand(sub, targetDoc, {
          output: values.output,
          dryRun: values["dry-run"] === true,
          frozen: values.frozen === true,
        });
        break;
      }
      case "access":
        success = accessCommand(file!, {
          format: values.format,
          output: values.output,
          entity: values.entity,
          role: values.role,
        });
        break;
      case "stats":
        success = statsCommand(file!);
        break;
      case "test":
        success = testCommand(file!);
        break;
      default:
        console.error(`Error: Unknown command '${command}'`);
        printHelp();
        process.exit(1);
    }

    process.exit(success ? 0 : 1);
  } catch (err) {
    console.error(`Fatal error: ${(err as Error).message}`);
    process.exit(1);
  }
}

main();
