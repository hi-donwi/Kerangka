import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pkgCommand } from "../src/commands/pkg.js";

let dir: string;
let printed: string[];
const said = () => printed.join("\n");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-pkg-"));
  printed = [];
  for (const stream of ["log", "error"] as const) {
    vi.spyOn(console, stream).mockImplementation((...parts) => void printed.push(parts.join(" ")));
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (file: string, value: unknown): void => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value));
};
const model = (packages: Record<string, string>) => write("kerangka.json", { kerangka: "0.1", app: "shop", packages });
const MANIFEST = {
  package: "@acme/shop",
  version: "1.2.0",
  defs: { flat: "10" },
  decisions: { fee: { inputs: [{ name: "total", type: "decimal" }], outputs: [{ name: "fee", type: "decimal" }], rows: [{ fee: 1 }] } },
  templates: { notify: { template: "notify", type: "policy", on: "Placed", run: "Note.create" } },
};
/** What npm would leave behind. */
const install = () => {
  write("node_modules/@acme/shop/package.json", { name: "@acme/shop", version: "1.2.0" });
  write("node_modules/@acme/shop/kerangka.json", MANIFEST);
};
const lockPath = () => path.join(dir, "kerangka.lock");

describe("kerangka pkg install", () => {
  it("lets npm fetch what is missing, without scripts, and then locks", () => {
    model({ "@acme/shop": "^1.0.0", "@kerangka/identity": "^0.1" });
    const calls: [string[], string][] = [];
    const npm = (args: string[], cwd: string) => (calls.push([args, cwd]), install(), 0);
    expect(pkgCommand("install", dir, { npm })).toBe(true);
    expect(calls).toEqual([[["install", "--save-exact", "--ignore-scripts", "--", "@acme/shop@^1.0.0"], dir]]);
    expect(JSON.parse(fs.readFileSync(lockPath(), "utf8")).packages["@acme/shop"]).toMatchObject({
      version: "1.2.0",
      defs: ["flat"],
      decisions: ["fee"],
    });

    expect(pkgCommand("install", dir, { npm })).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("writes no lock when npm fails", () => {
    model({ "@acme/shop": "^1.0.0" });
    expect(pkgCommand("install", dir, { npm: () => 1 })).toBe(false);
    expect(fs.existsSync(lockPath())).toBe(false);
    expect(said()).toContain("npm ended with code 1");
  });

  it("runs nothing for a name or a range that is refused", () => {
    model({ "@acme/shop": "--registry=http://example.com" });
    const npm = vi.fn(() => 0);
    expect(pkgCommand("install", dir, { npm })).toBe(false);
    expect(npm).not.toHaveBeenCalled();
    expect(said()).toContain("PACKAGE_SPEC_INVALID");
  });

  it("only says what it would do with --dry-run", () => {
    model({ "@acme/shop": ">=1.0.0 <2" });
    const npm = vi.fn(() => 0);
    expect(pkgCommand("install", dir, { npm, dryRun: true })).toBe(true);
    expect(npm).not.toHaveBeenCalled();
    expect(said()).toContain('npm install --save-exact --ignore-scripts -- "@acme/shop@>=1.0.0 <2"');
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it("writes nothing with --frozen, and fails unless the lock matches", () => {
    model({ "@acme/shop": "^1.0.0" });
    const npm = vi.fn(() => 0);
    const frozen = () => pkgCommand("install", dir, { npm, frozen: true });
    expect(frozen()).toBe(false);
    expect(said()).toContain("PACKAGE_NOT_FOUND");

    install();
    expect(frozen()).toBe(false);
    expect(said()).toContain("There is no");
    expect(fs.existsSync(lockPath())).toBe(false);

    expect(pkgCommand("lock", dir)).toBe(true);
    const locked = fs.readFileSync(lockPath(), "utf8");
    expect(frozen()).toBe(true);

    write("node_modules/@acme/shop/kerangka.json", { ...MANIFEST, defs: { flat: "11" } });
    expect(frozen()).toBe(false);
    expect(said()).toContain("LOCKFILE_INTEGRITY_MISMATCH");

    model({});
    expect(frozen()).toBe(false);
    expect(said()).toContain("LOCKFILE_EXTRA_PACKAGE");
    expect(fs.readFileSync(lockPath(), "utf8")).toBe(locked);
    expect(npm).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("starts the npm of the PATH, with each package as one argument", () => {
    model({ "@acme/shop": "^1.0.0 || ^2" });
    const record = path.join(dir, "npm-args.txt");
    write("bin/.keep", "");
    fs.writeFileSync(path.join(dir, "bin", "npm"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\nexit 3\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`);
    expect(pkgCommand("install", dir)).toBe(false);
    expect(fs.readFileSync(record, "utf8").split("\n")).toEqual([
      "install",
      "--save-exact",
      "--ignore-scripts",
      "--",
      "@acme/shop@^1.0.0 || ^2",
      "",
    ]);
  });
});

describe("kerangka pkg", () => {
  it("lock downloads nothing", () => {
    model({ "@acme/shop": "^1.0.0" });
    const npm = vi.fn(() => 0);
    expect(pkgCommand("lock", dir, { npm })).toBe(false);
    expect(npm).not.toHaveBeenCalled();
  });

  it("list shows defs, decisions and policies", () => {
    model({ "@acme/shop": "^1.0.0" });
    install();
    expect(pkgCommand("list", dir)).toBe(true);
    expect(said()).toContain("  Policies: notify\n  Defs: flat\n  Decisions: fee");
  });

  it("refuses a model that is not there", () => {
    expect(pkgCommand("lock", path.join(dir, "nope.json"))).toBe(false);
    expect(fs.existsSync(lockPath())).toBe(false);
  });
});
