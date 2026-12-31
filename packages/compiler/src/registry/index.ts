/**
 * A portable API for a model registry: validate, identify, analyze and decide.
 * Nothing here reads a filesystem or imports a Node module.
 * License: Apache-2.0
 */

export { isIntactModel, kirIdentity, SUPPORTED_KIR_VERSIONS } from "./identity.js";
export { analyzeImpact } from "./impact.js";
export { evaluatePublication, type PublicationRequest } from "./publish.js";
export {
  evaluateTenantOverlay, MAX_TENANT_FIELDS, TENANT_FIELD_PREFIX,
  type TenantEntityOverlay, type TenantOverlay, type TenantOverlayDecision, type TenantOverlayRequest,
} from "./tenant-overlay.js";
export type * from "./types.js";
export { DEFAULT_MAX_MODEL_BYTES, validateModel, type ValidateModelOptions } from "./validate.js";
