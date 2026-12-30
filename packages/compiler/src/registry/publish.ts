/**
 * Whether a submitted model may replace the published one. Fails closed: what is invalid,
 * unknown, breaking or widening is held.
 * License: Apache-2.0
 */

import { canonicalJson } from "../canonical-json.js";
import { ModelDiffer } from "../diff/differ.js";
import { isIntactModel } from "./identity.js";
import { analyzeImpact } from "./impact.js";
import type { CompiledModel, ImpactFinding, ModelSubmission, PublicationApproval, PublicationDecision } from "./types.js";
import { validateModel, ValidateModelOptions } from "./validate.js";

export interface PublicationRequest extends ValidateModelOptions {
  model: ModelSubmission;
  /** The compiled model that is served now, as it was stored; `null` for a first publication. */
  published: CompiledModel | null;
  approval?: PublicationApproval;
}

const HOLDING: readonly string[] = ["breaking", "widening", "unclassified"];

function dependencyFindings(published: CompiledModel | null, candidate: CompiledModel): ImpactFinding[] {
  if (!published || canonicalJson(published.identity.dependencies) === canonicalJson(candidate.identity.dependencies)) return [];
  // What a package adds to a model stands in the KIR, which is compared.
  return [{ level: "safe", path: "dependencies", message: "The packages the model is compiled with changed." }];
}

const rejected = (
  baseline: string | null,
  rest: Partial<PublicationDecision>
): PublicationDecision => ({
  decision: "hold",
  status: "rejected",
  baseline,
  findings: [],
  changes: [],
  diagnostics: [],
  ...rest,
});

/** An approval counts only for the two exact models that it names. */
const isApproved = (approval: PublicationApproval | undefined, candidate: string, baseline: string | null): boolean =>
  approval !== undefined && approval.candidate === candidate && approval.baseline === baseline;

function judge(request: PublicationRequest, candidate: CompiledModel, baseline: string | null): PublicationDecision {
  const published = request.published;
  const findings = [...analyzeImpact(published?.kir ?? null, candidate.kir), ...dependencyFindings(published, candidate)];
  const changes = published ? ModelDiffer.diff(published.kir, candidate.kir).changes : [];
  const held = findings.some((one) => HOLDING.includes(one.level));
  const approved = held && isApproved(request.approval, candidate.identity.key, baseline);
  const status = !held ? "safe" : approved ? "approved" : "needs-approval";
  const decision = held && !approved ? "hold" : "publish";
  return { decision, status, candidate, baseline, findings, changes, diagnostics: [] };
}

/**
 * Decides on one submission. The host publishes `candidate` only on `publish`, and only while the
 * published model still has the key `baseline`.
 */
export function evaluatePublication(request: PublicationRequest): PublicationDecision {
  const { published } = request;
  const validation = validateModel(request.model, { maxBytes: request.maxBytes });
  // `undefined` is a host that did not look up the published model, not a first publication.
  const unverified = published !== null && (published === undefined || !isIntactModel(published));
  const baseline = unverified ? null : (published?.identity.key ?? null);
  if (!validation.model) return rejected(baseline, { diagnostics: validation.diagnostics });

  const candidate = validation.model;
  const diagnostics = validation.diagnostics;
  if (unverified) {
    const message = "The published model is missing, of an unknown KIR version, or does not match its identity.";
    return rejected(baseline, { candidate, diagnostics, findings: [{ level: "unclassified", path: "", message }] });
  }
  if (baseline === candidate.identity.key) {
    return { decision: "publish", status: "unchanged", candidate, baseline, findings: [], changes: [], diagnostics };
  }
  try {
    return { ...judge(request, candidate, baseline), diagnostics };
  } catch (error) {
    const message = `The impact cannot be analyzed: ${(error as Error).message}`;
    return rejected(baseline, { candidate, diagnostics, findings: [{ level: "unclassified", path: "", message }] });
  }
}
