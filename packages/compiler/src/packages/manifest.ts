/**
 * The Manifest of a Package
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * What a package's `kerangka.json` may hold. A key that nothing reads is refused, so that an
 * author does not take it for a part of the models that use the package (ADR-0078).
 */

import { K1_FUNCTIONS, K1_OPERATORS } from "@kerangka/k1";
import type { StdPackageManifest } from "@kerangka/std";
import { pointer, suggestion } from "../diagnostics.js";

export interface ManifestProblem {
  code: string;
  message: string;
  /** Where it stands in the manifest. */
  at: string;
  hint: string;
}

const TEXT_KEYS = ["package", "version", "description"] as const;
/** `defs` has its own checks, and `traits` is held to the layer of the model's traits. */
const DECLARATION_KEYS = ["types", "templates", "decisions", "presets"] as const;
const KEYS: readonly string[] = [...TEXT_KEYS, ...DECLARATION_KEYS, "traits", "defs", "$schema"];

const HINTS: Record<string, string> = {
  policies: 'Declare a policy under "templates", with "type": "policy". A model takes it by name.',
  permissions: "Share a set of permissions as a trait that holds them.",
  entities: 'Declare an entity under "templates", with "type": "entity".',
  views: 'Declare a view under "templates", with "type": "view".',
  actions: 'Declare an action under "templates", with "type": "action".',
  workflows: 'Declare a workflow under "templates", with "type": "workflow".',
};

const TABLE_NAME = /^[A-Za-z_]\w*$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The problems of a manifest, and the manifest without the declarations that cannot be read. */
export function checkManifest(parsed: unknown): { manifest?: StdPackageManifest; problems: ManifestProblem[] } {
  const problems: ManifestProblem[] = [];
  const report = (code: string, message: string, at: string, hint: string) => problems.push({ code, message, at, hint });
  if (!isPlainObject(parsed)) {
    report("SCHEMA_INVALID", "A package manifest must be an object.", "", 'Write { "package": "@acme/standards", "version": "1.0.0" }.');
    return { problems };
  }

  const manifest: Record<string, unknown> = { ...parsed };
  for (const key of Object.keys(parsed)) {
    if (KEYS.includes(key)) continue;
    const hint = Object.hasOwn(HINTS, key) ? HINTS[key]! : suggestion(key, KEYS, "keys");
    report("UNKNOWN_KEY", `Unknown package key '${key}'.`, pointer(key), hint);
  }
  for (const key of TEXT_KEYS) {
    if (parsed[key] === undefined || typeof parsed[key] === "string") continue;
    report("SCHEMA_INVALID", `'${key}' of a package must be a string.`, pointer(key), `Write "${key}": "...".`);
    delete manifest[key];
  }
  for (const key of [...DECLARATION_KEYS, "traits"] as const) {
    const section = parsed[key];
    if (section === undefined) continue;
    if (!isPlainObject(section)) {
      report("SCHEMA_INVALID", `'${key}' of a package must be an object of declarations.`, pointer(key), `Write "${key}": { "name": { ... } }.`);
      delete manifest[key];
      continue;
    }
    if (key === "traits") continue;
    const kept = Object.entries(section).filter(([name, declared]) => {
      // A type has a short form, as in a model.
      if (isPlainObject(declared) || (key === "types" && typeof declared === "string")) return true;
      report("SCHEMA_INVALID", `'${key}.${name}' must be an object.`, pointer(key, name), "A declaration is written as an object.");
      return false;
    });
    manifest[key] = Object.fromEntries(kept);
  }
  for (const name of Object.keys((manifest.decisions as object | undefined) ?? {})) {
    if (TABLE_NAME.test(name) && !K1_FUNCTIONS.includes(name) && !K1_OPERATORS.includes(name)) continue;
    report(
      "DECISION_INVALID",
      `'${name}' cannot name a decision table of a package: an expression cannot call it.`,
      pointer("decisions", name),
      "Use a name of letters, digits and '_' that is no K1 function or operator."
    );
  }
  return { manifest: manifest as unknown as StdPackageManifest, problems };
}
