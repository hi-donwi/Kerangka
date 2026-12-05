// Exercise the shipped artifact outside the workspace, with an empty, offline npm cache.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { version } = JSON.parse(readFileSync(new URL("../packages/cli/package.json", import.meta.url), "utf8"));
const tarball = resolve(process.argv[2] ?? `dist/kerangka-${version}.tgz`);
const consumer = mkdtempSync(join(tmpdir(), "kerangka-consumer-"));
function run(command, args) {
  execFileSync(command, args, { cwd: consumer, stdio: "inherit" });
}

try {
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "kerangka-consumer", private: true }));
  run("npm", [
    "install", "--cache", join(consumer, "empty-cache"), "--offline", "--ignore-scripts",
    "--install-strategy=nested", "--no-audit", "--no-fund", tarball,
  ]);
  const cli = join(consumer, "node_modules", ".bin", "kerangka");
  run(cli, ["init", "todo"]);
  run(cli, ["check", "todo.kerangka.json"]);
  run(cli, ["test", "todo.kerangka.json"]);
  run(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { compile } from "kerangka/compiler";
    import { loadEngine } from "kerangka/engine-ts";
    import { inspectProject, openProject } from "kerangka/studio-server";
    import schema from "kerangka/compiler/model.schema.json" with { type: "json" };

    const model = "todo.kerangka.json";
    assert.ok(schema.$schema);
    const engine = loadEngine(compile(readFileSync(model, "utf8")));
    const task = engine.applyDefaults("Task", { title: "Complete a task" });
    const done = engine.run("Task", "complete", task);
    assert.equal(done.ok, true);
    assert.equal(engine.run("Task", "complete", done.record).code, "GUARD_FAILED");
    const project = await openProject(model);
    const result = await inspectProject(await project.read());
    assert.equal(result.inspection?.app, "todo", JSON.stringify(result.diagnostics));
    console.log("Standalone SDK and Studio inspection passed");
  `]);
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
