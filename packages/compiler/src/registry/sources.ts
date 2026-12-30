/**
 * What a submitted model may refer to. A registry compiles without a filesystem, so only what
 * ships with the compiler is known; every other reference is refused.
 * License: Apache-2.0
 */

import { OFFICIAL_PACKS, STD_PACKAGE } from "@kerangka/std";
import { pointer } from "../diagnostics.js";
import { satisfiesRange } from "../packages/semver.js";
import type { CompilerDiagnostic } from "../types.js";

/** The model language versions that this compiler knows. */
const LANGUAGE_VERSIONS: readonly string[] = ["0.1"];

const refusal = (code: string, message: string, path: string, hint: string): CompilerDiagnostic => ({
  severity: "error",
  code,
  message,
  path,
  hint,
});

function builtInVersion(name: string): string | undefined {
  if (name === "std" || name === STD_PACKAGE.package) return STD_PACKAGE.version;
  return Object.hasOwn(OFFICIAL_PACKS, name) ? OFFICIAL_PACKS[name]!.version : undefined;
}

function packageProblem(name: string, range: unknown): CompilerDiagnostic | undefined {
  const version = builtInVersion(name);
  const at = pointer("packages", name);
  if (version === undefined) {
    return refusal("PACKAGE_NOT_FOUND", `Package '${name}' does not ship with the compiler.`, at, "Use a built-in package.");
  }
  if (typeof range === "string" && satisfiesRange(version, range) === true) return undefined;
  return refusal(
    "PACKAGE_VERSION_MISMATCH",
    `Package '${name}' ships in version ${version}, which '${String(range)}' does not accept.`,
    at,
    "Change the range."
  );
}

/** The references of a document that a registry does not accept. */
export function unavailableReferences(document: Record<string, unknown>): CompilerDiagnostic[] {
  const { kerangka, contexts, packages } = document;
  const found: CompilerDiagnostic[] = [];
  if (!LANGUAGE_VERSIONS.includes(kerangka as string)) {
    found.push(refusal("SCHEMA_INVALID", `Unknown model language version '${String(kerangka)}'.`, pointer("kerangka"), 'Write "kerangka": "0.1".'));
  }
  if (contexts !== undefined) {
    found.push(refusal("CONTEXT_NOT_FOUND", "A registry cannot read context files.", pointer("contexts"), "Submit one document with its entities inline."));
  }
  for (const [name, range] of Object.entries((packages ?? {}) as Record<string, unknown>)) {
    const problem = packageProblem(name, range);
    if (problem) found.push(problem);
  }
  return found;
}
