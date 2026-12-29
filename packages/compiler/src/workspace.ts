/**
 * Kerangka Workspace and Multi-Context Loader
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Discovers, loads, validates, and flattens multi-context workspaces (PLAN.md §7).
 */

import { parse as parseYaml } from "yaml";
import { pointer } from "./diagnostics.js";
import { currentDirectory, fs, hasFilesystem, isDeepStrictEqual, path } from "./node-runtime.js";
import { validateContextStructure } from "./meta-schema.js";
import { PackageResolver } from "./packages/resolver.js";
import { expandPolicies, isTemplateInstance } from "./templates.js";
import { CompilerDiagnostic, EntityDefinition, RawKerangkaDocument } from "./types.js";

export interface ContextExports {
  entities?: string[] | Record<string, string[]>;
  events?: string[];
  actions?: string[];
  queries?: string[];
}

export interface ContextDefinition {
  context: string;
  description?: string;
  glossary?: Record<string, string>;
  dependsOn?: string[] | Record<string, unknown>;
  exports?: ContextExports;
  entities?: Record<string, EntityDefinition>;
  events?: Record<string, unknown>;
  policies?: Record<string, unknown>;
  queries?: Record<string, unknown>;
  decisions?: Record<string, unknown>;
  schedules?: Record<string, unknown>;
  traits?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LoadedContext {
  name: string;
  dir: string;
  def: ContextDefinition;
}

export interface WorkspaceLoadResult {
  contexts: Record<string, LoadedContext>;
  /** Whether a context file does not have the shape of one; nothing past `diagnostics` is of use then. */
  malformed: boolean;
  diagnostics: CompilerDiagnostic[];
  flattenedEntities: Record<string, EntityDefinition>;
  flattenedEvents: Record<string, unknown>;
  flattenedPolicies: Record<string, unknown>;
  flattenedDecisions: Record<string, unknown>;
  flattenedSchedules: Record<string, unknown>;
  flattenedTraits: Record<string, unknown>;
  flattenedQueries: Record<string, unknown>;
}

function parseFile(filePath: string): unknown {
  const content = fs.readFileSync(filePath, "utf8");
  return content.trim().startsWith("{") ? JSON.parse(content) : parseYaml(content);
}

/** The files of a workspace are JSON or YAML, and say so by these endings. */
const KERANGKA_FILE = /\.kerangka\.(?:json|ya?ml)$/;

/** Declarations that belong to the whole workspace, so that one name cannot have two meanings. */
const SHARED_MAPS = ["entities", "events", "decisions", "traits", "queries"] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class WorkspaceLoader {
  private readonly diagnostics: CompilerDiagnostic[] = [];
  private malformed = false;

  constructor(
    private readonly rootDoc: RawKerangkaDocument,
    private readonly sourcePath?: string
  ) {}

  load(): WorkspaceLoadResult {
    const declaredContexts = this.rootDoc.contexts ?? [];
    const baseDir =
      this.sourcePath && hasFilesystem()
        ? path.dirname(path.resolve(this.sourcePath))
        : (currentDirectory() ?? "");
    const loadedContexts: Record<string, LoadedContext> = {};

    // 1. Discover and load each context
    declaredContexts.forEach((contextName, idx) => {
      if (!hasFilesystem()) {
        this.diagnostics.push({
          severity: "error",
          code: "CONTEXT_NOT_FOUND",
          message: `Context '${contextName}' cannot be read because this runtime has no filesystem.`,
          path: pointer("contexts", idx),
          hint: "Use a model with inline entities, or compile with the Node entry point.",
        });
        return;
      }
      const contextDir = path.resolve(baseDir, "contexts", contextName);
      if (!fs.existsSync(contextDir) || !fs.statSync(contextDir).isDirectory()) {
        this.diagnostics.push({
          severity: "error",
          code: "CONTEXT_NOT_FOUND",
          message: `Context '${contextName}' directory not found at '${contextDir}'`,
          path: pointer("contexts", idx),
          hint: `Create the context directory 'contexts/${contextName}' with a 'context.kerangka.json' file.`,
        });
        return;
      }

      const contextDef = this.loadContextDefinition(contextDir, contextName);
      if (contextDef) {
        loadedContexts[contextName] = {
          name: contextName,
          dir: contextDir,
          def: contextDef,
        };
      }
    });

    if (this.malformed) {
      return {
        contexts: {},
        malformed: true,
        diagnostics: this.diagnostics,
        flattenedEntities: {},
        flattenedEvents: {},
        flattenedPolicies: {},
        flattenedDecisions: {},
        flattenedSchedules: {},
        flattenedTraits: {},
        flattenedQueries: {},
      };
    }
    this.validateNames(loadedContexts);
    this.expandContextPolicies(loadedContexts, baseDir);

    // 2. Validate dependencies (DAG / cycles)
    this.validateDependencyGraph(loadedContexts);

    // 3. Validate context boundaries (exports & undeclared events)
    this.validateBoundaries(loadedContexts);

    // 4. Flatten all contexts into workspace aggregates
    const flattenedEntities: Record<string, EntityDefinition> = { ...(this.rootDoc.entities ?? {}) };
    const flattenedEvents: Record<string, unknown> = { ...(this.rootDoc.events ?? {}) };
    const flattenedPolicies: Record<string, unknown> = { ...(this.rootDoc.policies ?? {}) };
    const flattenedDecisions: Record<string, unknown> = { ...(this.rootDoc.decisions ?? {}) };
    const flattenedSchedules: Record<string, unknown> = { ...(this.rootDoc.schedules ?? {}) };
    const flattenedTraits: Record<string, unknown> = { ...(this.rootDoc.traits ?? {}) };
    const flattenedQueries: Record<string, unknown> = {};

    // A policy name claimed by more than one context is namespaced as `context.policy`, and a
    // schedule's likewise. Deciding that once, before flattening, keeps the result independent of
    // load order.
    const shared = (key: "policies" | "schedules"): Set<string> => {
      const claims = new Map<string, number>();
      for (const names of [this.rootDoc[key], ...Object.values(loadedContexts).map((ctx) => ctx.def[key])]) {
        for (const name of Object.keys(names ?? {})) claims.set(name, (claims.get(name) ?? 0) + 1);
      }
      return new Set([...claims.entries()].filter(([, count]) => count > 1).map(([name]) => name));
    };
    const sharedPolicyNames = shared("policies");
    const sharedScheduleNames = shared("schedules");

    for (const ctx of Object.values(loadedContexts)) {
      if (ctx.def.entities) {
        Object.assign(flattenedEntities, ctx.def.entities);
      }
      if (ctx.def.events) {
        Object.assign(flattenedEvents, ctx.def.events);
      }
      if (ctx.def.policies) {
        Object.assign(flattenedPolicies, this.namespaced(ctx.name, ctx.def.policies, sharedPolicyNames));
      }
      if (ctx.def.schedules) {
        Object.assign(flattenedSchedules, this.namespaced(ctx.name, ctx.def.schedules, sharedScheduleNames));
      }
      if (ctx.def.decisions) {
        Object.assign(flattenedDecisions, ctx.def.decisions);
      }
      if (ctx.def.traits) {
        Object.assign(flattenedTraits, ctx.def.traits);
      }
      if (ctx.def.queries) {
        Object.assign(flattenedQueries, ctx.def.queries);
      }
    }

    return {
      contexts: loadedContexts,
      malformed: false,
      diagnostics: this.diagnostics,
      flattenedEntities,
      flattenedEvents,
      flattenedPolicies,
      flattenedDecisions,
      flattenedSchedules,
      flattenedTraits,
      flattenedQueries,
    };
  }

  /**
   * A context may take a policy of a package. It is written out here, so that the boundary checks
   * below, and whoever else loads a workspace, see the event it reacts to.
   */
  private expandContextPolicies(contexts: Record<string, LoadedContext>, baseDir: string): void {
    const taking = Object.values(contexts).filter((ctx) => Object.values(ctx.def.policies ?? {}).some(isTemplateInstance));
    if (taking.length === 0) return;
    // What is wrong with a package itself is reported by the compiler.
    const { templates, ambiguousTemplates } = new PackageResolver(this.rootDoc, baseDir).resolve();
    for (const ctx of taking) {
      const at = pointer("contexts", ctx.name, "policies");
      const expanded = expandPolicies(ctx.def.policies!, at, templates, ambiguousTemplates);
      ctx.def.policies = expanded.policies;
      this.diagnostics.push(...expanded.diagnostics.map((found) => ({ severity: "error" as const, ...found })));
    }
  }

  /**
   * Policies are flat in the IR but owned by a context, and two contexts may name their
   * policy the same thing (billing and inventory both want `onOrderPlaced`). A name claimed
   * by one context keeps its bare form; a shared name becomes `context.policy`, so no
   * context can silently overwrite another's reaction. Schedules are kept apart the same way.
   */
  private namespaced(
    contextName: string,
    declared: Record<string, unknown>,
    sharedNames: Set<string>,
  ): Record<string, unknown> {
    const seen = new Set<string>();
    const keyed: Record<string, unknown> = {};

    for (const [name, definition] of Object.entries(declared)) {
      let key = sharedNames.has(name) ? `${contextName}.${name}` : name;
      while (seen.has(key)) {
        key = `${key}~`;
      }
      seen.add(key);
      keyed[key] = definition;
    }

    return keyed;
  }

  private loadContextDefinition(contextDir: string, contextName: string): ContextDefinition | undefined {
    let manifest: ContextDefinition = { context: contextName, entities: {} };

    // Primary manifest file
    const manifestCandidates = [
      path.join(contextDir, "context.kerangka.json"),
      path.join(contextDir, "context.kerangka.yaml"),
      path.join(contextDir, "context.kerangka.yml"),
    ];

    let manifestFile = "context.kerangka.json";

    for (const cand of manifestCandidates) {
      if (fs.existsSync(cand)) {
        manifestFile = path.basename(cand);
        try {
          manifest = parseFile(cand) as ContextDefinition;
          break;
        } catch (err) {
          this.diagnostics.push({
            severity: "error",
            code: "PARSE_ERROR",
            message: `Failed to parse context manifest at ${cand}: ${(err as Error).message}`,
            path: pointer("contexts", contextName),
            hint: "Check context manifest JSON/YAML syntax.",
          });
          return undefined;
        }
      }
    }

    // The shape of the manifest is checked before the aggregates are put into it, and the shape
    // of each aggregate before it is. A malformed one was half-read before: a misspelled
    // `permisions` in a context left the entity open to everyone.
    if (!this.hasShape(manifest, contextName, manifestFile)) return undefined;

    // A file that nothing reads looks like a part of the model and is none.
    for (const file of fs.readdirSync(contextDir)) {
      if (!KERANGKA_FILE.test(file) || manifestCandidates.includes(path.join(contextDir, file))) continue;
      this.diagnostics.push({
        severity: "error",
        code: "CONTEXT_FILE_UNKNOWN",
        message: `Nothing reads 'contexts/${contextName}/${file}'.`,
        path: pointer("contexts", contextName),
        hint: "Declare its content in 'context.kerangka.json', or move an aggregate to 'aggregates/'.",
      });
    }

    // Also look for individual aggregate files under aggregates/
    const aggregatesDir = path.join(contextDir, "aggregates");
    if (fs.existsSync(aggregatesDir) && fs.statSync(aggregatesDir).isDirectory()) {
      for (const file of fs.readdirSync(aggregatesDir).sort()) {
        if (KERANGKA_FILE.test(file)) {
          const filePath = path.join(aggregatesDir, file);
          try {
            this.addAggregate(manifest, contextName, file, parseFile(filePath));
          } catch (err) {
            this.diagnostics.push({
              severity: "error",
              code: "PARSE_ERROR",
              message: `Failed to parse aggregate file ${filePath}: ${(err as Error).message}`,
              path: pointer("contexts", contextName, "aggregates", file),
              hint: "Check aggregate definition syntax.",
            });
          }
        }
      }
    }

    return manifest;
  }

  /**
   * Puts the aggregate of one file into its context, with the entities and events that belong to
   * it. `aggregate` names it, and is no key of an entity; a file without it is named by the file.
   */
  private addAggregate(manifest: ContextDefinition, contextName: string, file: string, parsed: unknown): void {
    const where = `aggregates/${file}`;
    if (!isObject(parsed)) {
      this.hasShape(parsed, contextName, where);
      return;
    }
    const { aggregate, entities, events, $schema: _schema, ...entity } = parsed;
    if (aggregate !== undefined && typeof aggregate !== "string") {
      this.malformed = true;
      this.diagnostics.push({
        severity: "error",
        code: "SCHEMA_INVALID",
        message: `'aggregate' must be a string (in 'contexts/${contextName}/${where}').`,
        path: pointer("contexts", contextName, "aggregates", file),
        hint: 'Write "aggregate": "Invoice".',
      });
      return;
    }
    // A file that holds nothing but entities declares those, and not an empty one of its own name.
    const nameless = aggregate === undefined && entities !== undefined && Object.keys(entity).length === 0;
    const own = nameless ? {} : { [aggregate ?? path.basename(file).split(".")[0]!]: entity };

    const parts = [{ entities: own }, { entities: entities ?? {} }, { events: events ?? {} }];
    if (parts.map((part) => this.hasShape(part, contextName, where)).includes(false)) return;
    for (const part of parts) {
      for (const [key, declared] of Object.entries(part) as ["entities" | "events", Record<string, unknown>][]) {
        const known = (manifest[key] ??= {}) as Record<string, unknown>;
        for (const [name, definition] of Object.entries(declared)) {
          if (Object.hasOwn(known, name) && !isDeepStrictEqual(known[name], definition)) {
            this.reportDuplicate(key, name, contextName, "the same context", where);
          } else {
            known[name] = definition;
          }
        }
      }
    }
  }

  /** Whether a part of a context has the shape of one, and a report for everything that has not. */
  private hasShape(part: unknown, contextName: string, file: string): boolean {
    const problems = validateContextStructure(part);
    for (const problem of problems) {
      this.diagnostics.push({
        severity: "error",
        ...problem,
        message: `${problem.message} (in 'contexts/${contextName}/${file}')`,
        path: `${pointer("contexts", contextName)}${problem.path ?? ""}`,
      });
    }
    if (problems.length > 0) this.malformed = true;
    return problems.length === 0;
  }

  /**
   * Every context is flattened into one model, so a name that two of them declare differently
   * would be that of whichever was read last. Policies and schedules are told apart by their
   * context instead, because nothing refers to them by name.
   */
  private validateNames(contexts: Record<string, LoadedContext>): void {
    for (const key of SHARED_MAPS) {
      const owners = new Map<string, { owner: string; definition: unknown }>();
      for (const [name, definition] of Object.entries((this.rootDoc as unknown as Record<string, object | undefined>)[key] ?? {})) {
        owners.set(name, { owner: "the root document", definition });
      }
      for (const [contextName, ctx] of Object.entries(contexts)) {
        for (const [name, definition] of Object.entries((ctx.def[key] as object | undefined) ?? {})) {
          const first = owners.get(name);
          if (!first) {
            owners.set(name, { owner: `context '${contextName}'`, definition });
          } else if (!isDeepStrictEqual(first.definition, definition)) {
            this.reportDuplicate(key, name, contextName, first.owner);
          }
        }
      }
    }
  }

  private reportDuplicate(kind: string, name: string, contextName: string, owner: string, file?: string): void {
    const place = file ? `'contexts/${contextName}/${file}'` : `context '${contextName}'`;
    this.diagnostics.push({
      severity: "error",
      code: "DUPLICATE_DECLARATION",
      message: `'${name}' is declared under '${kind}' twice: in ${owner} and in ${place}.`,
      path: pointer("contexts", contextName, kind, name),
      hint: "The names of all contexts share one model. Rename one, or keep a single declaration.",
    });
  }

  private validateDependencyGraph(contexts: Record<string, LoadedContext>): void {
    const adj = new Map<string, string[]>();
    for (const [name, ctx] of Object.entries(contexts)) {
      const deps: string[] = [];
      if (Array.isArray(ctx.def.dependsOn)) {
        deps.push(...ctx.def.dependsOn);
      } else if (ctx.def.dependsOn && typeof ctx.def.dependsOn === "object") {
        deps.push(...Object.keys(ctx.def.dependsOn));
      }
      adj.set(name, deps);
    }

    // Cycle detection via DFS
    const visited = new Set<string>();
    const recStack = new Set<string>();
    const pathStack: string[] = [];

    const dfs = (node: string): boolean => {
      visited.add(node);
      recStack.add(node);
      pathStack.push(node);

      for (const neighbor of adj.get(node) ?? []) {
        if (!visited.has(neighbor)) {
          if (dfs(neighbor)) return true;
        } else if (recStack.has(neighbor)) {
          const cycle = pathStack.slice(pathStack.indexOf(neighbor)).concat(neighbor);
          this.diagnostics.push({
            severity: "error",
            code: "DEPENDENCY_CYCLE",
            message: `Circular dependency detected between contexts: ${cycle.join(" -> ")}`,
            path: pointer("contexts", node, "dependsOn"),
            hint: "Context dependencies must form a directed acyclic graph (DAG). Decouple using domain events.",
          });
          return true;
        }
      }

      recStack.delete(node);
      pathStack.pop();
      return false;
    };

    for (const name of Object.keys(contexts)) {
      if (!visited.has(name)) {
        dfs(name);
      }
    }
  }

  private validateBoundaries(contexts: Record<string, LoadedContext>): void {
    for (const [contextName, ctx] of Object.entries(contexts)) {
      const declaredEvents = new Set([
        ...Object.keys(ctx.def.events ?? {}),
        ...Object.keys(this.rootDoc.events ?? {}),
      ]);

      // 1. Validate emitted events in workflow transitions
      for (const [entityName, entity] of Object.entries(ctx.def.entities ?? {})) {
        const transitions = entity.workflow?.transitions ?? {};
        for (const [transName, trans] of Object.entries(transitions)) {
          for (const step of trans.then ?? []) {
            if (typeof step === "object" && step !== null && "emit" in step) {
              const emittedEvent = (step as { emit: string }).emit;
              if (typeof emittedEvent === "string" && !declaredEvents.has(emittedEvent)) {
                this.diagnostics.push({
                  severity: "error",
                  code: "UNDECLARED_EVENT",
                  message: `Emitted event '${emittedEvent}' is not declared in context '${contextName}' events`,
                  path: pointer("contexts", contextName, "entities", entityName, "workflow", "transitions", transName, "then"),
                  hint: `Declare '${emittedEvent}' under 'events' in context '${contextName}'.`,
                });
              }
            }
          }
        }
      }

      // 2. Validate policies reacting to foreign events (must be declared in dependsOn and exported)
      const policies = ctx.def.policies ?? {};
      for (const [policyName, policy] of Object.entries(policies)) {
        if (typeof policy === "object" && policy !== null && "on" in policy) {
          const onTrigger = (policy as { on: string }).on;
          if (typeof onTrigger === "string" && onTrigger.includes(".")) {
            const [foreignCtxName, foreignEventName] = onTrigger.split(".");
            if (foreignCtxName && foreignEventName) {
              const foreignCtx = contexts[foreignCtxName];
              if (!foreignCtx) {
                this.diagnostics.push({
                  severity: "error",
                  code: "CONTEXT_NOT_FOUND",
                  message: `Policy '${policyName}' listens to event on unknown context '${foreignCtxName}'`,
                  path: pointer("contexts", contextName, "policies", policyName, "on"),
                  hint: `Check that context '${foreignCtxName}' is declared in the workspace.`,
                });
                continue;
              }

              // Check if foreign context exports this event
              const exportedEvents = foreignCtx.def.exports?.events ?? [];
              if (!exportedEvents.includes(foreignEventName)) {
                this.diagnostics.push({
                  severity: "error",
                  code: "NOT_EXPORTED",
                  message: `Event '${foreignEventName}' is not exported by context '${foreignCtxName}'`,
                  path: pointer("contexts", contextName, "policies", policyName, "on"),
                  hint: `Add '${foreignEventName}' to context '${foreignCtxName}' exports under 'events'.`,
                });
              }
            }
          }
        }
      }
    }
  }
}
