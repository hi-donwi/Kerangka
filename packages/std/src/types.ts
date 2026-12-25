/**
 * Kerangka Standard Library Types
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import type { TemplateParams } from "./template.js";

export interface StdTypeDefinition {
  type: string;
  description?: string;
  fields: Record<string, unknown>;
  rules?: string[];
  invariants?: string[];
}

export interface StdTraitDefinition {
  trait: string;
  description?: string;
  fields?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  readFilter?: string;
  /** Who may do an operation: a list of roles, or a map from a role to `true` or a condition. */
  permissions?: Record<string, string[] | Record<string, boolean | string>>;
  /** An expression, or a whole declaration with its own `id` and `message`. */
  rules?: (string | Record<string, unknown>)[];
  invariants?: (string | Record<string, unknown>)[];
}

/** One transition, in the shape a model document writes it (keyed by its action name). */
export interface StdWorkflowTransition {
  from: string | string[];
  to: string;
  roles?: string[] | string;
  when?: string;
  [key: string]: unknown;
}

/** What every template declares about itself; none of it is part of the expansion. */
export interface StdTemplateMeta {
  template: string;
  description?: string;
  params?: TemplateParams;
}

/** Expands at an entity's `workflow`. */
export interface StdWorkflowTemplate extends StdTemplateMeta {
  type: "workflow";
  field?: string;
  states?: string[];
  initial?: string;
  terminal?: string[];
  transitions: Record<string, StdWorkflowTransition>;
  [key: string]: unknown;
}

/** Expands at one entry of an entity's `actions`. */
export interface StdActionTemplate extends StdTemplateMeta {
  type: "action";
  [key: string]: unknown;
}

/** Expands at one entry of the document's `views`. */
export interface StdViewTemplate extends StdTemplateMeta {
  type: "view";
  [key: string]: unknown;
}

/** Expands at one entry of `entities`, under the name the document gives it. */
export interface StdEntityTemplate extends StdTemplateMeta {
  type: "entity";
  [key: string]: unknown;
}

/**
 * Expands at one entry of `policies`, under the name the model gives it. A package's policies
 * are templates so that none reacts to an event before a model takes it (ADR-0078).
 */
export interface StdPolicyTemplate extends StdTemplateMeta {
  type: "policy";
  [key: string]: unknown;
}

export type StdTemplate =
  | StdWorkflowTemplate
  | StdActionTemplate
  | StdViewTemplate
  | StdEntityTemplate
  | StdPolicyTemplate;

export interface StdLintPreset {
  budgets: {
    linesPerFile: number;
    fieldsPerAggregate: number;
    statementsPerAction: number;
    nodesPerExpression: number;
    transitionsPerWorkflow: number;
    aggregatesPerContext: number;
    dependenciesPerContext: number;
  };
  naming: {
    app: string;
    context: string;
    aggregate: string;
    type: string;
    event: string;
    field: string;
    action: string;
    def: string;
  };
  unused: {
    exports: boolean;
    defs: boolean;
    fields: boolean;
  };
  topology: boolean;
}

export interface StdPackageManifest {
  package: string;
  version: string;
  description?: string;
  types?: Record<string, StdTypeDefinition>;
  traits?: Record<string, StdTraitDefinition>;
  templates?: Record<string, StdTemplate>;
  /** Named expressions, in the forms a model writes them (`defs`). */
  defs?: Record<string, unknown>;
  /** Decision tables, in the form a model writes them (`decisions`). */
  decisions?: Record<string, unknown>;
  presets?: Record<string, StdLintPreset>;
}
