// Build first. Package the CLI and its workspace SDKs as one public npm artifact.
//
// The workspace libraries are not published under their own names. They ship inside this
// package as lib/<name>, and every import of one by another is rewritten to a relative path.
// An installer that ignores bundled dependencies (Yarn) or enforces declared ones
// (Plug'n'Play) therefore never looks up an unpublished @kerangka name.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { differingFiles, openRuntimeTarball, replaceRuntime } from "./bundled-runtime.mjs";
import { readWorkspacePackages } from "./build-order.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
// `pack:public [output] [--uidl-runtime <tarball>]`: the option bundles that build, not the registry's.
const { values, positionals } = parseArgs({ allowPositionals: true, options: { "uidl-runtime": { type: "string" } } });
const output = resolve(positionals[0] ?? join(root, "dist"));
const workspaces = readWorkspacePackages(root).filter((pkg) => !pkg.private);
const byName = new Map(workspaces.map((pkg) => [pkg.name, pkg]));
const cli = byName.get("kerangka");
const stage = mkdtempSync(join(tmpdir(), "kerangka-npm-"));

// `from "@kerangka/x"`, `import "@kerangka/x"`, `import("@kerangka/x")` and `import("@kerangka/x").T`.
const workspaceImport = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])@kerangka\/([a-z0-9-]+)((?:\/[^"'\s]*)?)\2/g;

function pack(args, cwd) {
  const result = execFileSync("npm", ["pack", "--json", "--ignore-scripts", ...args], {
    cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(result);
}

function copyFile(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function toImportPath(from, target) {
  const path = relative(dirname(from), target).split(sep).join("/");
  return path.startsWith(".") ? path : "./" + path;
}

// The app page and Studio are built from what is installed here, while the libraries of the package come
// from the lock. An installation behind the lock would ship pages with another runtime than the server's.
function assertInstalledAsLocked() {
  const { packages } = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const behind = [];
  for (const [path, locked] of Object.entries(packages)) {
    if (!path.includes("node_modules/") || locked.link) continue;
    let installed;
    try {
      installed = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8")).version;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (locked.optional || locked.peer) continue;
    }
    if (installed !== locked.version) behind.push(`${path}: ${installed ?? "missing"}, locked ${locked.version}`);
  }
  assert.deepEqual(behind, [], "Run `npm ci` and build again: the installed packages are not the locked ones");
}

let supplied;

try {
  assertInstalledAsLocked();
  const manifest = JSON.parse(readFileSync(join(cli.dir, "package.json"), "utf8"));
  delete manifest.scripts;
  manifest.description = "Kerangka model compiler, runtime SDKs, and CLI";
  manifest.repository = { type: "git", url: "git+https://github.com/hi-donwi/Kerangka.git" };
  manifest.homepage = "https://github.com/hi-donwi/Kerangka#readme";
  manifest.bugs = { url: "https://github.com/hi-donwi/Kerangka/issues" };
  manifest.files.push("sdk", "lib");
  manifest.bundleDependencies = [];
  // Studio inspects a model in a child `node` process whose working directory and worker script sit
  // inside this package, and that process reads files by path. Yarn Plug'n'Play keeps a package in
  // a zip, where neither exists (`spawn ENOTDIR`), so ask Yarn to unpack it. npm and pnpm ignore this.
  manifest.preferUnplugged = true;
  // Workspace names are not on the registry; their code ships under lib/.
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (byName.has(name)) delete manifest.dependencies[name];
  }
  const external = {};
  const libs = new Map();
  const args = workspaces.flatMap((pkg) => ["--workspace", pkg.name]);

  for (const entry of pack(["--dry-run", ...args], root)) {
    const pkg = byName.get(entry.name);
    const dest = pkg === cli ? stage : join(stage, "lib", pkg.name.split("/")[1]);
    assert.ok(entry.files.some((f) => f.path === "dist/index.js"), `Build ${pkg.name} before packing`);
    for (const file of entry.files) copyFile(join(pkg.dir, file.path), join(dest, file.path));
    if (pkg === cli) continue;

    const lib = JSON.parse(readFileSync(join(dest, "package.json"), "utf8"));
    libs.set(pkg.name.split("/")[1], { name: pkg.name, dir: dest, exports: lib.exports });
    // Collect the third-party runtime tree independently from workspace dev dependencies.
    for (const [name, range] of Object.entries(lib.dependencies ?? {})) {
      if (byName.has(name)) continue;
      assert.ok(!manifest.dependencies[name] || manifest.dependencies[name] === range, `Conflicting ranges for ${name}`);
      manifest.dependencies[name] = range;
      external[name] = range;
    }
  }

  // The file that a workspace import resolves to, for JavaScript or for declarations.
  function libFile(module, subpath, kind) {
    const lib = libs.get(module);
    assert.ok(lib, `Import of unknown workspace package @kerangka/${module}`);
    const target = lib.exports["." + subpath];
    assert.ok(target, `@kerangka/${module} does not export "${"." + subpath}"`);
    const file = typeof target === "string" ? target : kind === "types" ? target.types : target.default;
    assert.ok(file, `@kerangka/${module}"${"." + subpath}" has no ${kind} target`);
    // TypeScript refuses to import a .d.ts path; it maps the .js path to its declarations.
    return join(lib.dir, kind === "types" ? file.replace(/\.d\.ts$/, ".js") : file);
  }

  const shipped = [join(stage, "dist"), ...[...libs.values()].map((lib) => lib.dir)];
  for (const file of shipped.flatMap(walk)) {
    const kind = file.endsWith(".d.ts") ? "types" : /\.m?js$/.test(file) ? "default" : null;
    if (!kind) continue;
    const source = readFileSync(file, "utf8");
    const rewritten = source.replace(workspaceImport, (_match, lead, quote, module, subpath) =>
      lead + quote + toImportPath(file, libFile(module, subpath, kind)) + quote);
    if (rewritten !== source) writeFileSync(file, rewritten);
    // A specifier built at run time cannot be rewritten; it has to go through a relative path in the source.
    assert.ok(!/(?:require\.resolve|import\.meta\.resolve|createRequire)[^\n]*@kerangka\//.test(rewritten), `Run-time lookup of a workspace name in ${file}`);
    assert.ok(!/`@kerangka\/\$\{/.test(rewritten), `Computed workspace specifier in ${file}`);
    assert.ok(!new RegExp(workspaceImport.source).test(rewritten), `Workspace import left in ${file}`);
  }

  // Public entry points: kerangka/<module>[/<subpath>] forwards to the library file.
  for (const [module, lib] of libs) {
    for (const [subpath, target] of Object.entries(lib.exports)) {
      const suffix = subpath.slice(1);
      const key = "./" + module + suffix;
      const file = "./sdk/" + module + suffix;
      mkdirSync(dirname(join(stage, file)), { recursive: true });
      if (typeof target === "string" && target.endsWith(".json")) {
        copyFile(join(lib.dir, target), join(stage, file));
        manifest.exports[key] = file;
        continue;
      }
      assert.ok(target.types && target.default, `Missing typed export for ${lib.name}${suffix}`);
      const js = join(stage, file + ".js");
      const dts = join(stage, file + ".d.ts");
      writeFileSync(js, `export * from ${JSON.stringify(toImportPath(js, libFile(module, suffix, "default")))};\n`);
      writeFileSync(dts, `export * from ${JSON.stringify(toImportPath(dts, libFile(module, suffix, "types")))};\n`);
      manifest.exports[key] = { types: file + ".d.ts", default: file + ".js" };
    }
  }

  // Install the external runtime tree from the repository lock. npm builds a bundle
  // by traversing installed modules, including dependencies of every bundled library.
  const depsDir = mkdtempSync(join(stage, "runtime-"));
  const depsManifest = { name: "kerangka-runtime-dependencies", version: manifest.version, dependencies: external };
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  lock.name = depsManifest.name;
  lock.version = depsManifest.version;
  lock.packages = Object.fromEntries(Object.entries(lock.packages).filter(
    ([path, pkg]) => path.startsWith("node_modules/") && !pkg.link && !pkg.dev && !pkg.devOptional,
  ));
  lock.packages[""] = depsManifest;
  writeFileSync(join(depsDir, "package.json"), JSON.stringify(depsManifest));
  writeFileSync(join(depsDir, "package-lock.json"), JSON.stringify(lock));
  execFileSync("npm", ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline"], {
    cwd: depsDir, stdio: ["ignore", "ignore", "inherit"],
  });
  if (values["uidl-runtime"]) {
    supplied = openRuntimeTarball({ tarball: resolve(values["uidl-runtime"]), range: external["uidl-runtime"] });
    // The app page and Studio were built from the installed runtime, so it has to be this same build.
    assert.deepEqual(differingFiles(supplied.path, join(root, "node_modules", "uidl-runtime")), [],
      "Install the supplied uidl-runtime in node_modules and build again before packing");
    replaceRuntime({ supplied: supplied.path, installed: join(depsDir, "node_modules", "uidl-runtime") });
  }
  mkdirSync(join(stage, "node_modules"), { recursive: true });
  for (const name of readdirSync(join(depsDir, "node_modules"))) {
    if (name.startsWith(".")) continue;
    renameSync(join(depsDir, "node_modules", name), join(stage, "node_modules", name));
  }
  manifest.bundleDependencies.push(...Object.keys(external));
  for (const name of ["README.md", "LICENSE-APACHE", "LICENSE-CC-BY", "NOTICE"]) {
    copyFile(join(root, name), join(stage, name));
    if (name !== "README.md") manifest.files.push(name);
  }
  assert.deepEqual(Object.keys(manifest.dependencies).filter((name) => name.startsWith("@kerangka/")), [], "Unpublished workspace names are declared");
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  mkdirSync(output, { recursive: true });
  const [result] = pack(["--pack-destination", output], stage);
  for (const name of manifest.bundleDependencies) assert.ok(result.bundled.includes(name), `Missing bundled dependency: ${name}`);
  assert.ok(result.files.some((f) => f.path === "lib/compiler/dist/index.js"), "Workspace libraries are missing from the tarball");
  if (supplied) {
    const unpacked = mkdtempSync(join(stage, "check-"));
    execFileSync("tar", ["-xzf", join(output, result.filename), "-C", unpacked, "package/node_modules/uidl-runtime"]);
    assert.deepEqual(differingFiles(supplied.path, join(unpacked, "package", "node_modules", "uidl-runtime")), [],
      "The bundled uidl-runtime is not the supplied one");
  }
  console.log(join(output, result.filename));
} finally {
  supplied?.close();
  rmSync(stage, { recursive: true, force: true });
}
