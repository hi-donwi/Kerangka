/**
 * The content-derived identity of a compiled model.
 * License: Apache-2.0
 */

import { canonicalJson } from "../canonical-json.js";
import { sha256Hex } from "../sha256.js";
import type { KIRDocument } from "../types.js";
import type { CompiledModel, KirIdentity, PackageDependency } from "./types.js";

/** The KIR formats that the impact analysis can read. */
export const SUPPORTED_KIR_VERSIONS: readonly string[] = ["0.1"];

export function kirIdentity(kir: KIRDocument, dependencies: readonly PackageDependency[]): KirIdentity {
  const sorted = [...dependencies].sort((a, b) => (a.name < b.name ? -1 : 1));
  // The time of compilation is the only part of a KIR that the model does not decide.
  const content = { dependencies: sorted, kir: { ...kir, meta: { ...kir.meta, compiledAt: undefined } } };
  const hash = sha256Hex(canonicalJson(content)!);
  const modelVersion = kir.meta.version ?? "";
  return {
    kirVersion: kir.kir,
    app: kir.app,
    modelVersion,
    compilerVersion: kir.meta.compilerVersion,
    dependencies: sorted,
    hash,
    key: `kir-${kir.kir}:${encodeURIComponent(kir.app)}@${encodeURIComponent(modelVersion)}:sha256-${hash}`,
  };
}

/** Whether a stored model is of a known format and still is what its identity says. */
export function isIntactModel(model: CompiledModel): boolean {
  try {
    if (!SUPPORTED_KIR_VERSIONS.includes(model.kir.kir)) return false;
    const actual = kirIdentity(model.kir, model.identity.dependencies);
    return canonicalJson(actual) === canonicalJson(model.identity);
  } catch {
    return false;
  }
}
