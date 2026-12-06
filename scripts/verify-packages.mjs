import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkspacePackages } from "./build-order.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const packages = readWorkspacePackages(root).filter((pkg) => !pkg.private);
const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
for (const pkg of packages) args.push("--workspace", pkg.name);
const packed = JSON.parse(execFileSync("npm", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }));
const filesByPackage = new Map(packed.map((pkg) => [pkg.name, new Set(pkg.files.map((file) => file.path))]));

// Exports may be conditioned on the module system or on TypeScript declaration resolution.
function exportPaths(value) {
  return typeof value === "string" ? [value] : Object.values(value).flatMap(exportPaths);
}

const requiredAssets = {
  kerangka: ["starters/todo/starter.json", "starters/todo/model.json"],
  "@kerangka/server": ["dist/app/index.html", "dist/app/assets/licenses.md"],
  "@kerangka/std": ["kerangka.json"],
  "@kerangka/studio-server": ["dist/public/index.html", "dist/public/preview.html", "dist/public/editor-metadata.json"],
};

for (const pkg of packages) {
  const manifest = JSON.parse(readFileSync(join(pkg.dir, "package.json"), "utf8"));
  const files = filesByPackage.get(pkg.name);
  assert.ok(files, `npm did not pack ${pkg.name}`);
  const required = [
    ...exportPaths(manifest.exports),
    ...Object.values(manifest.bin ?? {}),
    ...(requiredAssets[pkg.name] ?? []),
    "dist/LICENSE-APACHE",
    "dist/LICENSE-CC-BY",
    "dist/NOTICE",
  ];
  for (const path of required) {
    assert.ok(files.has(path.replace(/^\.\//, "")), `${pkg.name} is missing ${path}`);
  }
  console.log(`OK ${pkg.name}`);
}
