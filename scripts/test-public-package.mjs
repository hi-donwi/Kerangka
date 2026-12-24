// Exercise the shipped artifact outside the workspace, with an empty, offline npm cache.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { version } = JSON.parse(readFileSync(new URL("../packages/cli/package.json", import.meta.url), "utf8"));
const tarball = resolve(process.argv[2] ?? `dist/kerangka-${version}.tgz`);
const consumer = mkdtempSync(join(tmpdir(), "kerangka-consumer-"));
function run(command, args) {
  execFileSync(command, args, { cwd: consumer, stdio: "inherit" });
}

try {
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "kerangka-consumer", private: true, type: "module" }));
  run("npm", [
    "install", "--cache", join(consumer, "empty-cache"), "--offline", "--ignore-scripts",
    "--install-strategy=nested", "--no-audit", "--no-fund", tarball,
  ]);
  const installed = JSON.parse(readFileSync(join(consumer, "node_modules", "kerangka", "package.json"), "utf8"));
  // Yarn Plug'n'Play would otherwise keep the package in a zip, and Studio's inspection could not start.
  assert.equal(installed.preferUnplugged, true, "The package must ask Yarn to unplug it");
  // Installers that ignore bundleDependencies resolve every declared name against the registry.
  const declared = Object.keys({ ...installed.dependencies, ...installed.peerDependencies, ...installed.optionalDependencies });
  assert.deepEqual(declared.filter((name) => name.startsWith("@kerangka/")), [], "Unpublished workspace names are declared");

  // The pages for the browser hold the runtime that the server's libraries come with.
  const inPackage = (...path) => join(consumer, "node_modules", "kerangka", ...path);
  const runtime = JSON.parse(readFileSync(inPackage("node_modules", "uidl-runtime", "package.json"), "utf8")).version;
  for (const assets of [["lib", "server", "dist", "app", "assets"], ["lib", "studio-server", "dist", "public", "assets"]]) {
    const scripts = readdirSync(inPackage(...assets)).filter((name) => name.endsWith(".js"));
    const built = scripts.some((name) => new RegExp(`(["'\`])${runtime.replaceAll(".", "\\.")}\\1`).test(readFileSync(inPackage(...assets, name), "utf8")));
    assert.ok(built, `${assets.join("/")} was not built with uidl-runtime ${runtime}`);
  }

  // The declarations must resolve too: a broken re-export leaves the module without its names.
  writeFileSync(join(consumer, "types.ts"), [
    'import { compile } from "kerangka/compiler";',
    'import { loadEngine } from "kerangka/engine-ts";',
    'const model: ReturnType<typeof compile> = compile("{}");',
    'export const engine: ReturnType<typeof loadEngine> = loadEngine(model);',
    "",
  ].join("\n"));
  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      module: "nodenext", moduleResolution: "nodenext", target: "es2023", strict: true, noEmit: true,
      // Library checking stays on: a declaration that imports a .d.ts path is only an error there.
      skipLibCheck: false, types: ["node"], typeRoots: [fileURLToPath(new URL("../node_modules/@types", import.meta.url))],
    },
    files: ["types.ts"],
  }));
  const tsc = spawnSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", "tsconfig.json"], { cwd: consumer, encoding: "utf8" });
  const own = tsc.stdout.split("\n").filter((line) => /^(types\.ts|node_modules\/kerangka\/)/.test(line));
  assert.deepEqual(own, [], "TypeScript cannot resolve the package declarations");
  assert.ok(tsc.status === 0 || tsc.stdout.includes("error TS"), tsc.stderr);

  const cli = join(consumer, "node_modules", ".bin", "kerangka");
  run(cli, ["init", "todo"]);
  run(cli, ["check", "todo.kerangka.json"]);
  run(cli, ["test", "todo.kerangka.json"]);
  const sdkCheck = ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { compile } from "kerangka/compiler";
    import { loadEngine } from "kerangka/engine-ts";
    import { inspectProject, openProject } from "kerangka/studio-server";
    import schema from "kerangka/compiler/model.schema.json" with { type: "json" };

    const { exports } = JSON.parse(readFileSync("node_modules/kerangka/package.json", "utf8"));
    for (const [key, target] of Object.entries(exports)) {
      // Test kits need the optional Vitest peer.
      if (typeof target === "object" && key !== "./ports/test-kits") await import("kerangka" + key.slice(1));
    }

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
    const { KerangkaServer } = await import("kerangka/server");
    const probe = (await import("node:net")).createServer();
    await new Promise((done) => probe.listen(0, "127.0.0.1", done));
    const { port } = probe.address();
    await new Promise((done) => probe.close(done));
    const server = new KerangkaServer(compile(readFileSync(model, "utf8")), { port, host: "127.0.0.1", appPage: true, quiet: true });
    await server.start();
    try {
      const page = await (await fetch("http://127.0.0.1:" + port + "/app")).text();
      const files = [...page.matchAll(/(?:src|href)="(\\/app\\/assets\\/[^"]+)"/g)].map((match) => match[1]);
      assert.ok(files.some((file) => file.endsWith(".js")), "The app page names no script: " + page.slice(0, 200));
      for (const file of files) assert.equal((await fetch("http://127.0.0.1:" + port + file)).status, 200, file);
    } finally {
      await server.stop();
    }
    console.log("Standalone SDK, app page and Studio inspection passed");
  `];
  run(process.execPath, sdkCheck);

  // Yarn hoists third-party modules above kerangka and leaves its own node_modules empty.
  const bundled = join(consumer, "node_modules", "kerangka", "node_modules");
  for (const name of readdirSync(bundled).filter((entry) => !entry.startsWith("."))) renameSync(join(bundled, name), join(consumer, "node_modules", name));
  run(process.execPath, sdkCheck);
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
