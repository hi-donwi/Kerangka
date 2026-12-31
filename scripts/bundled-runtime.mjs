// An unreleased uidl-runtime build can carry the same version as the published one, so the lock
// cannot name it. `pack:public --uidl-runtime <tarball>` bundles such a build instead.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const NAME = "uidl-runtime";

/** Exact versions, `^` and `~` only; any other range is refused rather than guessed. */
export function satisfies(version, range) {
  const parts = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const have = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!parts || !have) return false;
  const [, operator, ...floorText] = parts;
  const floor = floorText.map(Number);
  const given = have.slice(1).map(Number);
  const fixed = operator === "" ? 3 : operator === "~" ? 2 : Math.min(floor.findIndex((part) => part > 0) + 1 || 3, 3);
  if (floor.slice(0, fixed).some((part, at) => given[at] !== part)) return false;
  const differs = given.findIndex((part, at) => part !== floor[at]);
  return differs < 0 || given[differs] > floor[differs];
}

function filesOf(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    // Its installed dependencies are not part of a package's own files.
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : filesOf(path);
    return [path];
  });
}

/** The files of `expected` that `actual` lacks or holds with other bytes. */
export function differingFiles(expected, actual) {
  return filesOf(expected).map((path) => relative(expected, path)).filter((path) => {
    try {
      return !readFileSync(join(expected, path)).equals(readFileSync(join(actual, path)));
    } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
  });
}

const manifestOf = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const needs = (manifest) => JSON.stringify([manifest.dependencies ?? {}, manifest.peerDependencies ?? {}].map(
  (group) => Object.entries(group).sort(([a], [b]) => a.localeCompare(b)),
));

/** Unpacks a runtime tarball and refuses one that cannot stand for the declared dependency. */
export function openRuntimeTarball({ tarball, range }) {
  const dir = mkdtempSync(join(tmpdir(), "kerangka-runtime-tarball-"));
  execFileSync("tar", ["-xzf", tarball, "-C", dir]);
  const path = join(dir, "package");
  const manifest = manifestOf(path);
  assert.equal(manifest.name, NAME, `${tarball} is not a ${NAME} package`);
  assert.ok(range && satisfies(manifest.version, range), `${NAME} ${manifest.version} does not satisfy the declared range ${range}`);
  return { path, version: manifest.version, close: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Puts the supplied build where the lock installed the published one. */
export function replaceRuntime({ supplied, installed }) {
  assert.equal(
    needs(manifestOf(supplied)), needs(manifestOf(installed)),
    `The supplied ${NAME} declares other dependencies than the locked one; release it and update the lock`,
  );
  const nested = join(installed, "node_modules");
  const kept = `${installed}-nested`;
  let hasNested = true;
  try {
    renameSync(nested, kept);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    hasNested = false;
  }
  rmSync(installed, { recursive: true, force: true });
  mkdirSync(installed, { recursive: true });
  execFileSync("cp", ["-R", `${supplied}/.`, installed]);
  if (hasNested) renameSync(kept, nested);
}
