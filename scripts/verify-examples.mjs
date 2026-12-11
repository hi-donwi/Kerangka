/**
 * Verify every shipped example: compile it, verify it, run its declarative examples,
 * and emit every L0 contract from it.
 *
 * PLAN.md §23 task 10 requires kerangka check and kerangka test on every example
 * in CI. The default mode invokes the built CLI; --source loads the CLI and workspace
 * packages from TypeScript source through the same aliases used by Vitest, so local
 * verification cannot silently use a stale build.
 *
 * Usage: node scripts/verify-examples.mjs [examplesDir] [--source]
 * Default mode requires npm run build first.
 */

import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const sourceMode = args.includes("--source");
const positional = args.filter((arg) => arg !== "--source");
if (args.some((arg) => arg.startsWith("-") && arg !== "--source") || positional.length > 1) {
  console.error("Usage: node scripts/verify-examples.mjs [examplesDir] [--source]");
  process.exit(2);
}

const examplesDir = resolve(positional[0] ?? "examples");
const targets = [];
for (const entry of readdirSync(examplesDir).sort()) {
  const full = join(examplesDir, entry);
  if (statSync(full).isDirectory()) {
    targets.push(full);
  } else if (entry.endsWith(".kerangka.json")) {
    targets.push(full);
  }
}

if (targets.length === 0) {
  console.error("No examples found in " + examplesDir);
  process.exit(1);
}

/** Contracts a model must be able to emit. The output is discarded. */
const EMIT_TARGETS = ["openapi", "asyncapi", "json-schema", "sql:postgres", "sql:sqlite"];

let failures = 0;
let sourceServer;
const outputDir = mkdtempSync(join(tmpdir(), "kerangka-examples-verify-"));
try {
  let cli;
  if (sourceMode) {
    const { createServer } = await import("vite");
    const { default: testConfig } = await import(pathToFileURL(resolve(repoRoot, "vitest.config.ts")).href);
    sourceServer = await createServer({
      configFile: false,
      root: repoRoot,
      resolve: testConfig.resolve,
      server: { middlewareMode: true },
      appType: "custom",
      logLevel: "silent"
    });
    cli = await sourceServer.ssrLoadModule("/packages/cli/src/index.ts");
  } else {
    cli = await import(pathToFileURL(resolve(repoRoot, "packages/cli/dist/index.js")).href);
  }

  for (const [targetIndex, target] of targets.entries()) {
    const label = target.slice(examplesDir.length + 1);
    const checked = cli.checkCommand(target);
    const verified = cli.verifyCommand(target);
    const tested = cli.testCommand(target);
    const contracts = EMIT_TARGETS.map((emitter) => {
      const name = emitter.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
      const output = join(outputDir, targetIndex + "-" + name + ".out");
      return cli.emitCommand(emitter, target, { output });
    });
    // A model against itself must report no changes, and no breaking ones: it proves the
    // differ sees the same structure the compiler produced, for every shipped example.
    const selfDiff = cli.diffCommand(target, target, { checkBreaking: true });

    if (!checked || !verified || !tested || !selfDiff || contracts.some((ok) => !ok)) {
      failures += 1;
      console.error("FAIL " + label);
    } else {
      console.log("PASS " + label);
    }
  }

  console.log("\n" + (targets.length - failures) + "/" + targets.length + " examples verified" +
    (sourceMode ? " from source" : ""));
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error("ERROR examples:verify: " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  rmSync(outputDir, { recursive: true, force: true });
  await sourceServer?.close();
}
