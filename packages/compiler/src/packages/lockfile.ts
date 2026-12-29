/**
 * Kerangka Lockfile Generator and Verifier (kerangka.lock)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { fs, hasFilesystem } from "../node-runtime.js";
import { CompilerDiagnostic } from "../types.js";
import { PackageResolutionResult } from "./resolver.js";

export interface LockedPackage {
  version: string;
  integrity: string;
  resolved: string;
  types?: string[];
  traits?: string[];
  templates?: string[];
  /** Absent for a package that offers none. */
  defs?: string[];
  decisions?: string[];
}

/** Version 1 held a hash that did not cover the types, traits and templates of a package. */
export const LOCKFILE_VERSION = 2;

export interface KerangkaLockfile {
  lockfileVersion: number;
  packages: Record<string, LockedPackage>;
}

export const LOCKFILE_NAME = "kerangka.lock";

export function generateLockfile(resolution: PackageResolutionResult): KerangkaLockfile {
  const packages: Record<string, LockedPackage> = {};

  for (const [name, pkg] of Object.entries(resolution.packages)) {
    packages[name] = {
      version: pkg.version,
      integrity: pkg.integrity,
      resolved: pkg.source,
      types: Object.keys(pkg.types).sort(),
      traits: Object.keys(pkg.traits).sort(),
      templates: Object.keys(pkg.templates).sort(),
      ...(pkg.manifest.defs ? { defs: Object.keys(pkg.manifest.defs).sort() } : {}),
      ...(pkg.manifest.decisions ? { decisions: Object.keys(pkg.manifest.decisions).sort() } : {}),
    };
  }

  return {
    lockfileVersion: LOCKFILE_VERSION,
    packages,
  };
}

export function writeLockfile(filePath: string, lockfile: KerangkaLockfile): void {
  if (!hasFilesystem()) throw new Error("Writing 'kerangka.lock' needs a filesystem, which this runtime does not have.");
  const content = JSON.stringify(lockfile, null, 2) + "\n";
  fs.writeFileSync(filePath, content, "utf8");
}

/** The lockfile, or undefined when there is none. One that cannot be read is an error, as it guards nothing. */
export function readLockfile(filePath: string): KerangkaLockfile | undefined {
  if (!hasFilesystem() || !fs.existsSync(filePath)) {
    return undefined;
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as KerangkaLockfile;
}

export function verifyLockfile(
  lockfile: KerangkaLockfile,
  resolution: PackageResolutionResult
): { valid: boolean; diagnostics: CompilerDiagnostic[] } {
  const diagnostics: CompilerDiagnostic[] = [];

  if (lockfile?.lockfileVersion !== LOCKFILE_VERSION || typeof lockfile.packages !== "object" || lockfile.packages === null) {
    diagnostics.push({
      severity: "error",
      code: "LOCKFILE_VERSION_MISMATCH",
      message: `kerangka.lock has lockfileVersion ${lockfile?.lockfileVersion}, and ${LOCKFILE_VERSION} is expected.`,
      path: "/lockfileVersion",
      hint: "Write it again with 'kerangka pkg lock'.",
    });
    return { valid: false, diagnostics };
  }

  for (const [name, resolvedPkg] of Object.entries(resolution.packages)) {
    const locked = lockfile.packages[name];
    if (!locked) {
      diagnostics.push({
        severity: "error",
        code: "LOCKFILE_MISSING_PACKAGE",
        message: `Package '${name}' is resolved but missing from kerangka.lock`,
        path: `/packages/${name}`,
        hint: "Update kerangka.lock with 'kerangka pkg lock'.",
      });
      continue;
    }

    if (locked.version !== resolvedPkg.version) {
      diagnostics.push({
        severity: "error",
        code: "LOCKFILE_VERSION_MISMATCH",
        message: `Package '${name}' resolved version ${resolvedPkg.version} does not match locked version ${locked.version}`,
        path: `/packages/${name}/version`,
        hint: "Run 'kerangka pkg lock' to update the lockfile.",
      });
    }

    if (locked.integrity !== resolvedPkg.integrity) {
      diagnostics.push({
        severity: "error",
        code: "LOCKFILE_INTEGRITY_MISMATCH",
        message: `Package '${name}' integrity hash mismatch. Expected ${locked.integrity}, computed ${resolvedPkg.integrity}`,
        path: `/packages/${name}/integrity`,
        hint: resolvedPkg.source.startsWith("builtin:")
          ? "The package comes with Kerangka, so an upgrade can change it. Review the change, then run 'kerangka pkg lock'."
          : "The package has changed since it was locked. If you trust the change, run 'kerangka pkg lock'.",
      });
    }
  }

  return {
    valid: diagnostics.length === 0,
    diagnostics,
  };
}
