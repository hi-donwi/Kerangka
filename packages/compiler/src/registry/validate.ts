/**
 * Validates and compiles a submitted model, with the compiler and the verifier of the CLI.
 * License: Apache-2.0
 */

import { canonicalJson } from "../canonical-json.js";
import { Compiler } from "../compiler.js";
import { PackageResolver } from "../packages/resolver.js";
import { parseModelText } from "../parse-document.js";
import { CompilerDiagnostic, CompilerError, KIRDocument, RawKerangkaDocument } from "../types.js";
import { verifyDocument } from "../verify/verifier.js";
import { kirIdentity } from "./identity.js";
import { unavailableReferences } from "./sources.js";
import type { ModelSubmission, ModelValidation, PackageDependency } from "./types.js";

export const DEFAULT_MAX_MODEL_BYTES = 1024 * 1024;

export interface ValidateModelOptions {
  /** The largest model text that is read, in bytes of UTF-8. */
  maxBytes?: number;
}

const failed = (diagnostics: CompilerDiagnostic[]): ModelValidation => ({ ok: false, diagnostics });

const invalid = (message: string): CompilerDiagnostic => ({
  severity: "error",
  code: "SCHEMA_INVALID",
  message,
  path: "",
});

/** The text of a submission. A new text also keeps the object of the caller from being changed. */
function textOf(model: ModelSubmission): string {
  if (typeof model === "string") return model;
  canonicalJson(model);
  return JSON.stringify(model);
}

/** The packages a model was compiled with. Reached only after every reference was found built in. */
function dependenciesOf(document: RawKerangkaDocument): PackageDependency[] {
  return Object.values(new PackageResolver(document).resolve().packages).map(({ name, version, integrity }) => ({
    name,
    version,
    integrity,
  }));
}

/** The document, where the text is one. Where it is not, the compiler says why. */
function documentOf(text: string): RawKerangkaDocument | undefined {
  try {
    const parsed = parseModelText(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as RawKerangkaDocument) : undefined;
  } catch {
    return undefined;
  }
}

function compileChecked(text: string): ModelValidation {
  // References are checked before compiling, which would otherwise look for them on disk.
  const document = documentOf(text);
  const refused = document ? unavailableReferences(document) : [];
  if (refused.length > 0) return failed(refused);

  const compiled = Compiler.compile(text, { hermetic: true });
  const verification = verifyDocument(compiled, text);
  if (!verification.ok) return failed(verification.findings);

  const identity = kirIdentity(compiled, dependenciesOf(document!));
  // What the host stores is JSON, so hand out exactly that.
  const kir = JSON.parse(JSON.stringify(compiled)) as KIRDocument;
  return { ok: true, model: { identity, kir }, diagnostics: verification.warnings };
}

/** Never throws: whatever cannot be read, compiled or verified is not valid. */
export function validateModel(model: ModelSubmission, options: ValidateModelOptions = {}): ModelValidation {
  try {
    const text = textOf(model);
    const limit = options.maxBytes ?? DEFAULT_MAX_MODEL_BYTES;
    if (new TextEncoder().encode(text).length > limit) return failed([invalid(`The model is larger than ${limit} bytes.`)]);
    return compileChecked(text);
  } catch (error) {
    if (error instanceof CompilerError) return failed(error.diagnostics);
    return failed([invalid(`The model cannot be compiled: ${(error as Error).message}`)]);
  }
}
