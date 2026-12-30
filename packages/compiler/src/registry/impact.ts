/**
 * What publishing one compiled model over another does.
 * License: Apache-2.0
 */

import type { KIRDocument } from "../types.js";
import { DATA_RULES } from "./data-rules.js";
import { entityAccessFindings, finding, isOpenEntity } from "./entity-access.js";
import { MODEL_RULES } from "./model-rules.js";
import type { ImpactFinding } from "./types.js";
import { KirWalker } from "./walk.js";

/** A first publication replaces nothing, so every grant in it is new. */
function firstPublication(candidate: KIRDocument): ImpactFinding[] {
  const opened = Object.entries(candidate.entities)
    .filter(([, entity]) => isOpenEntity(entity))
    .map(([name]) => finding("widening", `entities.${name}`, `New permissions: callers may work with '${name}'.`));
  return [finding("widening", "", "First publication: every role, permission and policy is new."), ...opened];
}

const withoutTime = (kir: KIRDocument): KIRDocument => ({ ...kir, meta: { ...kir.meta, compiledAt: "" } });

/**
 * Compares who may do what, and then every other difference. `published` is the compiled model
 * that is served now, or `null` when there is none.
 */
export function analyzeImpact(published: KIRDocument | null, candidate: KIRDocument): ImpactFinding[] {
  if (published === null) return firstPublication(candidate);
  const access = Object.entries(candidate.entities).flatMap(([name, entity]) =>
    Object.hasOwn(published.entities, name) ? entityAccessFindings(name, published.entities[name]!, entity) : []
  );
  const walker = new KirWalker([...DATA_RULES, ...MODEL_RULES], candidate);
  return [...access, ...walker.walk(withoutTime(published), withoutTime(candidate))];
}
