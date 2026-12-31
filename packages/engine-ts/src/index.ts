/**
 * @kerangka/engine-ts
 * Pure TypeScript reference execution engine for Kerangka models.
 *
 * Status: Draft 0.1
 * License: Apache-2.0
 */

export * from "./types.js";
export * from "./engine.js";
// For a host that sorts and filters records itself: a decimal compares as the engine compares it.
export { compareNumeric, exactDecimal, isNumeric, sameScalar, type Numeric } from "@kerangka/k1";
export { STORE_OWNED_PROPERTIES, type WriteContext, type WriteDecision } from "./write-boundary.js";

import { Engine } from "./engine.js";
import type { EngineOptions } from "./types.js";

/**
 * Creates and loads a new Kerangka execution engine from compiled KIR.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadEngine(ir: any, options: EngineOptions = {}): Engine {
  return new Engine(ir, options);
}
