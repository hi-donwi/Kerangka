import type { EditorState } from "../../../packages/studio-server/src/contracts.js";

/**
 * How a canvas card names itself in the layout sidecar.
 *
 * The same state id may exist in more than one entity, and the same step id in more than
 * one journey, so a bare id is not a key. The owner is part of the key, and the key is
 * only ever editor metadata: it never appears in a source and it never selects a
 * business rule.
 */
export type EditorPositions = EditorState["positions"];

export const workflowKey = (entity: string, state: string): string => `workflow:${entity}:${state}`;

export const journeyKey = (journey: string, step: string): string => `journey:${journey}:${step}`;

/** A card on the system map: a screen, an API group, or a table, already prefixed by kind. */
export const mapKey = (node: string): string => `map:${node}`;

/** A table card on the data canvas. */
export const tableKey = (entity: string): string => `erd:${entity}`;

/** A card on the Frontend canvas: the session gate, a role, or a screen, already prefixed by kind. */
export const frontendKey = (node: string): string => `frontend:${node}`;

/** A card on the Automations canvas, already prefixed by kind. */
export const automationKey = (node: string): string => `automation:${node}`;
