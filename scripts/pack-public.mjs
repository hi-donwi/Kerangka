// Build first. Package the CLI and its workspace SDKs as one public npm artifact.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkspacePackages } from "./build-order.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = resolve(process.argv[2] ?? join(root, "dist"));
const workspaces = readWorkspacePackages(root).filter((pkg) => !pkg.private);
const byName = new Map(workspaces.map((pkg) => [pkg.name, pkg]));
const cli = byName.get("kerangka");
const stage = mkdtempSync(join(tmpdir(), "kerangka-npm-"));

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

try {
  const manifest = JSON.parse(readFileSync(join(cli.dir, "package.json"), "utf8"));
  delete manifest.scripts;
  manifest.description = "Kerangka model compiler, runtime SDKs, and CLI";
  manifest.repository = { type: "git", url: "git+https://github.com/hi-donwi/Kerangka.git" };
  manifest.homepage = "https://github.com/hi-donwi/Kerangka#readme";
  manifest.bugs = { url: "https://github.com/hi-donwi/Kerangka/issues" };
  manifest.files.push("sdk");
  manifest.bundleDependencies = [];
  const external = {};
  const args = workspaces.flatMap((pkg) => ["--workspace", pkg.name]);

  for (const entry of pack(["--dry-run", ...args], root)) {
    const pkg = byName.get(entry.name);
    const dest = pkg === cli ? stage : join(stage, "node_modules", pkg.name);
    assert.ok(entry.files.some((f) => f.path === "dist/index.js"), `Build ${pkg.name} before packing`);
    for (const file of entry.files) copyFile(join(pkg.dir, file.path), join(dest, file.path));
    if (pkg === cli) continue;

    const lib = JSON.parse(readFileSync(join(dest, "package.json"), "utf8"));
    manifest.dependencies[pkg.name] = lib.version;
    manifest.bundleDependencies.push(pkg.name);
    // Collect the third-party runtime tree independently from workspace dev dependencies.
    for (const [name, range] of Object.entries(lib.dependencies ?? {})) {
      if (byName.has(name)) continue;
      assert.ok(!manifest.dependencies[name] || manifest.dependencies[name] === range, `Conflicting ranges for ${name}`);
      manifest.dependencies[name] = range;
      external[name] = range;
    }

    const module = pkg.name.split("/")[1];
    for (const [subpath, target] of Object.entries(lib.exports)) {
      const suffix = subpath.slice(1);
      const key = "./" + module + suffix;
      const file = "./sdk/" + module + suffix;
      mkdirSync(dirname(join(stage, file)), { recursive: true });
      if (typeof target === "string" && target.endsWith(".json")) {
        copyFile(join(pkg.dir, target), join(stage, file));
        manifest.exports[key] = file;
        continue;
      }
      assert.ok(target.types && target.default, `Missing typed export for ${pkg.name}${suffix}`);
      const statement = `export * from ${JSON.stringify(pkg.name + suffix)};\n`;
      writeFileSync(join(stage, file + ".js"), statement);
      writeFileSync(join(stage, file + ".d.ts"), statement);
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
  for (const name of readdirSync(join(depsDir, "node_modules"))) {
    if (name.startsWith(".")) continue;
    renameSync(join(depsDir, "node_modules", name), join(stage, "node_modules", name));
  }
  manifest.bundleDependencies.push(...Object.keys(external));
  for (const name of ["README.md", "LICENSE-APACHE", "LICENSE-CC-BY", "NOTICE"]) {
    copyFile(join(root, name), join(stage, name));
    if (name !== "README.md") manifest.files.push(name);
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  mkdirSync(output, { recursive: true });
  const [result] = pack(["--pack-destination", output], stage);
  for (const name of manifest.bundleDependencies) assert.ok(result.bundled.includes(name), `Missing bundled dependency: ${name}`);
  console.log(join(output, result.filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
