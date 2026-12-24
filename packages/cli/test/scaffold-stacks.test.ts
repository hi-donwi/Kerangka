import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { scaffoldCommand, switchCommand } from "../src/index.js";

/**
 * What a scaffolded project needs so that its own tools accept it: packages that exist, every
 * import declared, and files that point at files that are there. Nothing here needs the network.
 */

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-stacks-"));
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), "utf-8");
const json = (...parts: string[]) => JSON.parse(read(...parts));

afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

/** The first group of a pattern that the text must match. */
function captured(text: string, pattern: RegExp): string {
  const match = text.match(pattern);
  expect(match, String(pattern)).not.toBeNull();
  return match![1]!;
}

/** The packages that the sources of a folder import, by the name npm knows them by. */
function importedPackages(dir: string): string[] {
  const names = new Set<string>();
  for (const entry of fs.readdirSync(dir, { recursive: true, encoding: "utf-8" })) {
    if (!/\.tsx?$/.test(entry) || entry.includes("node_modules")) continue;
    for (const match of read(dir, entry).matchAll(/^import\s(?:[^"']*\sfrom\s)?["']([^"']+)["']/gm)) {
      const specifier = match[1]!;
      if (specifier.startsWith(".")) {
        const target = path.resolve(dir, path.dirname(entry), specifier);
        const found = ["", ".ts", ".tsx"].some((extension) => fs.existsSync(target + extension));
        expect(found, `${entry} imports ${specifier}`).toBe(true);
        continue;
      }
      names.add(specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/"));
    }
  }
  return [...names].sort();
}

function expectInstallable(dir: string): Record<string, string> {
  const manifest = json(dir, "package.json");
  const declared: Record<string, string> = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const [name, range] of Object.entries(declared)) {
    // Only `kerangka` is published; the packages of this workspace are not.
    expect(name).not.toMatch(/^@(kerangka|hi-donwi)\//);
    expect(range, name).toMatch(/^\^\d+\.\d+\.\d+$/);
  }
  expect(Object.keys(declared)).toEqual(expect.arrayContaining(importedPackages(dir)));
  return declared;
}

/** The versions of `uidl_flutter` that a Flutter frontend asks for. */
const flutterRange = (dir: string) => captured(read(dir, "pubspec.yaml"), /^ {2}uidl_flutter: (\^\d+\.\d+\.\d+)$/m);

const runtimeRange = json(repo, "packages/uidl-projector/package.json").dependencies["uidl-runtime"];

describe("a scaffolded project", () => {
  const app = path.join(work, "my-app");

  beforeAll(() => {
    expect(scaffoldCommand("my-app", { output: app })).toBe(true);
  });

  it("has a React frontend with packages that npm has, and a page that starts it", () => {
    const declared = expectInstallable(path.join(app, "frontend"));
    expect(declared["uidl-runtime"]).toBe(runtimeRange);
    expect(json(app, "frontend/package.json").scripts.dev).toBe("vite");
    const entry = captured(read(app, "frontend/index.html"), /<script type="module" src="\/([^"]+)"/);
    expect(fs.existsSync(path.join(app, "frontend", entry))).toBe(true);
  });

  it("has a Node backend with packages that npm has, and it listens", () => {
    const declared = expectInstallable(path.join(app, "backend"));
    expect(declared.hono).toBe(json(repo, "packages/adapter-hono/package.json").dependencies.hono);
    expect(read(app, "backend/server.ts")).toContain("serve(");
  });

  it("has a Flutter frontend that renders with the widget uidl_flutter has", () => {
    const flutter = path.join(work, "my-flutter-app");
    expect(scaffoldCommand("my-flutter-app", { output: flutter, frontend: "flutter" })).toBe(true);
    const name = captured(read(flutter, "frontend/pubspec.yaml"), /^name: (.*)$/m);
    expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(flutterRange(path.join(flutter, "frontend"))).toBe(
      flutterRange(path.join(repo, "examples/polyglot/frontend-flutter"))
    );
    const main = read(flutter, "frontend/lib/main.dart");
    expect(main).toContain("UidlRenderer(");
    // A form can be higher than the window of a phone.
    expect(main).toContain("child: SingleChildScrollView(");
    const asset = captured(main, /'(screens\/[^']+)'/);
    expect(fs.existsSync(path.join(flutter, "frontend", asset))).toBe(true);
  });
});

describe("a frontend for a model of your own", () => {
  it.each(["react", "flutter"])("opens %s on a list of that model", (stack) => {
    const app = path.join(work, `own-${stack}`);
    fs.mkdirSync(app);
    fs.copyFileSync(path.join(repo, "examples/invoicing.kerangka.json"), path.join(app, "invoicing.kerangka.json"));
    expect(switchCommand("frontend", stack, { cwd: app })).toBe(true);
    const source = read(app, "frontend", stack === "react" ? "src/App.tsx" : "lib/main.dart");
    const screen = captured(source, /screens\/([\w-]+)\.uidl\.json/);
    expect(screen).toBe("invoices");
    expect(fs.existsSync(path.join(app, "frontend/screens", `${screen}.uidl.json`))).toBe(true);
  });
});

describe("the polyglot example", () => {
  it("has a React frontend with packages that npm has", () => {
    const declared = expectInstallable(path.join(repo, "examples/polyglot/frontend-react"));
    expect(declared["uidl-runtime"]).toBe(runtimeRange);
  });

  it("renders its Flutter frontend with the widget uidl_flutter has", () => {
    const main = read(repo, "examples/polyglot/frontend-flutter/lib/main.dart");
    expect(main).toContain("UidlRenderer(");
    expect(main).toContain("child: SingleChildScrollView(");
  });
});
