/**
 * The contract of a model registry: what is compiled, how it is identified, and what a
 * publication decision says.
 * License: Apache-2.0
 */

import type { ModelChange } from "../diff/differ.js";
import type { CompilerDiagnostic, KIRDocument } from "../types.js";

/** A package that a model was compiled with. */
export interface PackageDependency {
  name: string;
  version: string;
  /** Hash of everything the package holds. */
  integrity: string;
}

export interface KirIdentity {
  /** The format of the KIR, its `kir` key. */
  kirVersion: string;
  app: string;
  /** `meta.version` of the model. A label: two contents under one label still have two keys. */
  modelVersion: string;
  compilerVersion: string;
  dependencies: PackageDependency[];
  /** SHA-256 of the KIR, without the time of compilation, and of the dependencies. */
  hash: string;
  /** Safe as a cache key. It says nothing of a tenant: the host scopes it. */
  key: string;
}

/** A model as it is submitted: its text, or the object that was read from JSON. Both are untrusted. */
export type ModelSubmission = string | Record<string, unknown>;

export interface CompiledModel {
  identity: KirIdentity;
  kir: KIRDocument;
}

export interface ModelValidation {
  ok: boolean;
  /** Present only where `ok`. */
  model?: CompiledModel;
  diagnostics: CompilerDiagnostic[];
}

/**
 * What one difference between two models does. `safe` and `restricting` may be published;
 * `breaking` (stored data or callers), `widening` (access or constraints) and `unclassified`
 * hold publication.
 */
export type ImpactLevel = "safe" | "restricting" | "breaking" | "widening" | "unclassified";

export interface ImpactFinding {
  level: ImpactLevel;
  path: string;
  message: string;
}

/** An approval of one candidate to replace one baseline, and of nothing else. */
export interface PublicationApproval {
  /** `identity.key` of the candidate. */
  candidate: string;
  /** `identity.key` of the published model, or `null` for a first publication. */
  baseline: string | null;
}

/**
 * `unchanged`, `safe` and `approved` publish. `needs-approval` holds until an approval names both
 * keys. `rejected` holds and cannot be approved.
 */
export type PublicationStatus = "unchanged" | "safe" | "approved" | "needs-approval" | "rejected";

export interface PublicationDecision {
  decision: "publish" | "hold";
  status: PublicationStatus;
  /** Absent where the submitted model is not valid. */
  candidate?: CompiledModel;
  baseline: string | null;
  findings: ImpactFinding[];
  /** The report of `diffModels`, for a reader. It does not decide. */
  changes: ModelChange[];
  diagnostics: CompilerDiagnostic[];
}
