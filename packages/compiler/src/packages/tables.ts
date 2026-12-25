/**
 * Decision Tables of Packages
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * A table of a package stands in the model as one the document declares (ADR-0078). Its name is
 * the one an expression calls, so the model and its packages share one set of names.
 */

import { pointer } from "../diagnostics.js";
import type { CompilerDiagnostic } from "../types.js";
import type { ResolvedPackage } from "./resolver.js";

export interface MergedTables {
  /** Undefined when neither the model nor a package declares one. */
  decisions?: Record<string, unknown>;
  /** Which package each table that was added comes from. */
  owners: Map<string, string>;
  diagnostics: CompilerDiagnostic[];
}

export function mergeDecisions(
  declared: Record<string, unknown> | undefined,
  packages: Record<string, ResolvedPackage>
): MergedTables {
  const owners = new Map<string, string>();
  const diagnostics: CompilerDiagnostic[] = [];
  const merged: Record<string, unknown> = { ...declared };

  for (const [pkgName, pkg] of Object.entries(packages)) {
    for (const [name, table] of Object.entries(pkg.manifest.decisions ?? {})) {
      if (Object.hasOwn(merged, name)) {
        const first = owners.get(name);
        diagnostics.push({
          severity: "error",
          code: "DUPLICATE_DECLARATION",
          message: `Decision table '${name}' is declared by ${first ? `package '${first}'` : "the model"} and again by package '${pkgName}'.`,
          path: pointer("packages", pkgName),
          hint: "A decision table is never overridden silently. Rename or remove one of them.",
        });
        continue;
      }
      owners.set(name, pkgName);
      merged[name] = table;
    }
  }

  return { ...(declared !== undefined || owners.size > 0 ? { decisions: merged } : {}), owners, diagnostics };
}

/** Point a finding about a table of a package at the package, since the document does not hold it. */
export function nameTableOwners(diagnostics: CompilerDiagnostic[], owners: ReadonlyMap<string, string>): void {
  for (const diagnostic of diagnostics) {
    const found = /^\/decisions\/([^/]+)/.exec(diagnostic.path ?? "");
    const owner = found && owners.get(found[1]!);
    if (!owner) continue;
    diagnostic.message += ` (in package '${owner}', at '${diagnostic.path}')`;
    diagnostic.path = pointer("packages", owner);
  }
}
