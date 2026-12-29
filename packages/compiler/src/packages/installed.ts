/**
 * Installed Packages
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Where a package of `packages` is installed, and which ones a package manager still has to
 * fetch (ADR-0013, ADR-0078). Nothing here downloads anything.
 */

import { OFFICIAL_PACKS, STD_PACKAGE } from "@kerangka/std";
import { fs, hasFilesystem, path } from "../node-runtime.js";
import { pointer } from "../diagnostics.js";
import type { CompilerDiagnostic, RawKerangkaDocument } from "../types.js";
import { isVersionRange, satisfiesRange } from "./semver.js";

export interface InstalledPackage {
  dir: string;
  /** The version of its `package.json`, which is the one a range speaks of. */
  version?: string;
}

/** The package as Node finds it: in `node_modules` of this folder or of one above. */
export function findInstalledPackage(name: string, baseDir: string): InstalledPackage | undefined {
  if (!hasFilesystem()) return undefined;
  for (let dir = path.resolve(baseDir); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(candidate)) {
      let version: unknown;
      try {
        version = (JSON.parse(fs.readFileSync(path.join(candidate, "package.json"), "utf8")) as { version?: unknown }).version;
      } catch {
        // A package folder need not have a package.json.
      }
      return { dir: candidate, ...(typeof version === "string" ? { version } : {}) };
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** A package that the model reads from a folder, which no package manager fetches. */
export function isLocalPackage(name: string, range: string): boolean {
  return name.startsWith(".") || name.startsWith("/") || range.startsWith("file:");
}

/** A package that comes with the compiler. */
export function isBuiltinPackage(name: string): boolean {
  return name === "std" || name === STD_PACKAGE.package || Object.hasOwn(OFFICIAL_PACKS, name);
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/;
const GIT_URL = /^(?:git\+(?:https?|ssh|file):\/\/|git:\/\/|github:|gitlab:|bitbucket:)[^\s"'`\\]+$/;

export interface InstallPlan {
  /** `name@range`, for the packages that are not installed in a version the model accepts. */
  specs: string[];
  diagnostics: CompilerDiagnostic[];
}

/** What a package manager is asked to fetch for a model. A name or a range it cannot be given safely is refused. */
export function planInstall(doc: RawKerangkaDocument, baseDir: string): InstallPlan {
  const specs: string[] = [];
  const diagnostics: CompilerDiagnostic[] = [];
  const refuse = (name: string, message: string, hint: string) =>
    diagnostics.push({ severity: "error", code: "PACKAGE_SPEC_INVALID", message, path: pointer("packages", name), hint });

  for (const [name, range] of Object.entries(doc.packages ?? {})) {
    if (typeof range !== "string") {
      refuse(name, `The range of package '${name}' is not a string.`, 'Write "packages": { "@acme/standards": "^1.0.0" }.');
      continue;
    }
    if (isBuiltinPackage(name) || isLocalPackage(name, range)) continue;
    if (name.length > 214 || !PACKAGE_NAME.test(name)) {
      refuse(name, `'${name}' is not the name of an npm package.`, "Use the name under which it is published, or a 'file:' path.");
      continue;
    }
    if (range.startsWith("-") || !(isVersionRange(range) || DIST_TAG.test(range) || GIT_URL.test(range))) {
      refuse(name, `'${range}' is no version range, tag or git URL for '${name}'.`, 'Write a range such as "^1.0.0".');
      continue;
    }
    const installed = findInstalledPackage(name, baseDir);
    // A tag or a URL cannot be compared with a version, so what is installed is kept.
    if (installed && (installed.version === undefined || satisfiesRange(installed.version, range) !== false)) continue;
    specs.push(`${name}@${range}`);
  }
  return { specs, diagnostics };
}
