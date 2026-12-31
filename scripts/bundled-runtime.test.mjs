import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { differingFiles, openRuntimeTarball, replaceRuntime, satisfies } from "./bundled-runtime.mjs";

const root = mkdtempSync(join(tmpdir(), "kerangka-runtime-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function packageDir(name, manifest, code) {
  const dir = join(root, name, "package");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "dist", "index.js"), code);
  return dir;
}

function tarballOf(name, manifest) {
  packageDir(name, manifest, "export const build = 'unreleased';\n");
  const file = join(root, `${name}.tgz`);
  execFileSync("tar", ["-czf", file, "-C", join(root, name), "package"]);
  return file;
}

const runtime = { name: "uidl-runtime", version: "0.4.2", dependencies: { zod: "^3.0.0" } };

describe("a supplied uidl-runtime build", () => {
  it("reads exact, caret and tilde ranges and refuses any other", () => {
    expect(satisfies("0.4.2", "^0.4.2")).toBe(true);
    expect(satisfies("0.4.9", "^0.4.2")).toBe(true);
    expect(satisfies("0.5.0", "^0.4.2")).toBe(false);
    expect(satisfies("0.4.1", "^0.4.2")).toBe(false);
    expect(satisfies("1.3.0", "^1.2.3")).toBe(true);
    expect(satisfies("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfies("0.4.2", "0.4.2")).toBe(true);
    expect(satisfies("0.4.2", ">=0.4.0")).toBe(false);
    expect(satisfies("0.4.3-rc.1", "^0.4.2")).toBe(false);
  });

  it("refuses another package and a version outside the declared range", () => {
    expect(() => openRuntimeTarball({ tarball: tarballOf("other", { ...runtime, name: "other" }), range: "^0.4.2" }))
      .toThrow(/is not a uidl-runtime package/);
    expect(() => openRuntimeTarball({ tarball: tarballOf("newer", { ...runtime, version: "0.5.0" }), range: "^0.4.2" }))
      .toThrow(/does not satisfy/);
  });

  it("replaces the locked copy with the supplied files", () => {
    const supplied = openRuntimeTarball({ tarball: tarballOf("good", runtime), range: "^0.4.2" });
    const installed = packageDir("locked", runtime, "export const build = 'published';\n");
    expect(differingFiles(supplied.path, installed)).toEqual(["dist/index.js"]);
    replaceRuntime({ supplied: supplied.path, installed });
    expect(differingFiles(supplied.path, installed)).toEqual([]);
    expect(readFileSync(join(installed, "dist", "index.js"), "utf8")).toContain("unreleased");
    supplied.close();
  });

  it("refuses a build with other dependencies than the locked one", () => {
    const supplied = packageDir("extra", { ...runtime, dependencies: { zod: "^4.0.0" } }, "");
    const installed = packageDir("locked-extra", runtime, "");
    expect(() => replaceRuntime({ supplied, installed })).toThrow(/other dependencies/);
  });
});
