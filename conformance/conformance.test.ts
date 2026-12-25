import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import * as os from "node:os";
import { compileExpression, evaluate, withoutDecimals } from "@kerangka/k1";
import { compile, parseFieldShorthand, CompilerError } from "@kerangka/compiler";
import { loadEngine } from "@kerangka/engine-ts";
import { evaluateWhereInMemory, fieldTypeLookup } from "@kerangka/adapter-hono";

/**
 * An engine in another language has no compiler, so the models of the suites are here in compiled
 * form too: `models[suite][case id]`.
 */
it("has every model of the suites in compiled form", async () => {
  const casesDir = resolve(__dirname, "cases");
  const models: Record<string, Record<string, unknown>> = {};
  for (const file of readdirSync(casesDir).filter((f) => f.endsWith(".json")).sort()) {
    const { suite, cases } = JSON.parse(readFileSync(resolve(casesDir, file), "utf8"));
    for (const { id, input } of cases) {
      if (!input?.model) continue;
      const { $schema, kir, meta: _, ...model } = compile(input.model) as unknown as Record<string, unknown>;
      const { meta } = input.model;
      (models[suite] ??= {})[id] = meta ? { meta, ...model } : model;
    }
  }
  const compiled = Object.entries(models).map(([suite, byCase]) => {
    const lines = Object.entries(byCase).map(([id, model]) => `      ${JSON.stringify(id)}: ${JSON.stringify(model)}`);
    return `    ${JSON.stringify(suite)}: {\n${lines.join(",\n")}\n    }`;
  });
  await expect(`{\n  "models": {\n${compiled.join(",\n")}\n  }\n}\n`).toMatchFileSnapshot("compiled/models.json");
});

describe("Kerangka Conformance Test Suite", () => {
  const casesDir = resolve(__dirname, "cases");
  const caseFiles = readdirSync(casesDir).filter((f) => f.endsWith(".json"));

  for (const file of caseFiles) {
    const raw = readFileSync(resolve(casesDir, file), "utf8");
    const suite = JSON.parse(raw);

    describe(`Suite: ${suite.suite} (${suite.description})`, () => {
      for (const tc of suite.cases) {
        it(`${tc.id}: ${tc.description}`, () => {
          switch (suite.suite) {
            case "k1-expressions": {
              const ast = tc.input.ast ?? compileExpression(tc.input.expr);
              if (tc.expect.ast) {
                expect(ast).toEqual(tc.expect.ast);
              }
              if (tc.expect.error !== undefined) {
                expect(() => evaluate(ast, tc.input.context ?? {})).toThrow(expect.objectContaining({ code: tc.expect.error }));
              }
              if (tc.expect.value !== undefined) {
                const val = evaluate(ast, tc.input.context ?? {});
                expect(withoutDecimals(val)).toEqual(tc.expect.value);
              }
              break;
            }

            case "shorthand-expansion": {
              const parsed = parseFieldShorthand(tc.input);
              expect(parsed).toEqual(tc.expect);
              break;
            }

            case "workflow-transitions": {
              const kir = compile(tc.input.model);
              const engine = loadEngine(kir);
              const entityName = tc.input.entity ?? Object.keys(kir.entities)[0]!;

              const res = engine.transition(
                entityName,
                tc.input.record,
                tc.input.transition,
                tc.input.actor
              );

              expect(res.ok).toBe(tc.expect.ok);
              if (tc.expect.error) {
                expect(res.error).toBe(tc.expect.error);
              }
              if (tc.expect.record) {
                for (const [k, v] of Object.entries(tc.expect.record)) {
                  expect(res.record?.[k]).toEqual(v);
                }
              }
              if (tc.expect.events) {
                expect((res.events ?? []).map(({ type, data }) => ({ name: type, data }))).toEqual(tc.expect.events);
              }
              break;
            }

            case "operations": {
              const engine = loadEngine(compile(tc.input.model));
              const { entity, operation, record, input, actor, now } = tc.input;
              const res = engine.run(entity, operation, record, input ?? {}, actor, { now });

              expect({ ok: res.ok, error: res.error }).toEqual({ ok: tc.expect.ok, error: tc.expect.error });
              if (tc.expect.record) {
                expect(res.record).toMatchObject(tc.expect.record);
              }
              if (tc.expect.events) {
                expect((res.events ?? []).map(({ type, data }) => ({ name: type, data }))).toEqual(tc.expect.events);
              }
              if (tc.expect.effects) {
                expect(res.effects).toEqual(tc.expect.effects);
              }
              break;
            }

            case "access": {
              const kir = compile(tc.input.model);
              const engine = loadEngine(kir);
              const { entity, operation, records } = tc.input;
              const actor = tc.input.actor ?? undefined;
              const ids = (kept: Record<string, unknown>[]) => kept.map(({ id }) => id);

              const scope = operation === "read" ? engine.authorizeRead(entity, actor) : { allowed: true as const, where: null };
              expect(scope.allowed).toBe(true);
              const where = scope.allowed ? scope.where ?? undefined : undefined;
              const kept = evaluateWhereInMemory(records, where, actor, fieldTypeLookup(kir, entity));

              expect(ids(kept.filter((record) => engine.canOperate(entity, operation, actor, record).allowed))).toEqual(tc.expect.records);
              if (tc.expect.list !== undefined) {
                const decision = engine.canOperate(entity, operation, actor);
                expect(decision.allowed ? ids(kept) : decision.code).toEqual(tc.expect.list);
              }
              break;
            }

            case "field-access": {
              const engine = loadEngine(compile(tc.input.model));
              const { entity, operation, record } = tc.input;
              const actor = tc.input.actor ?? undefined;
              const fields = Object.keys(engine.ir.entities[entity]!.fields);
              const open = fields.filter((field) => engine.canUseField(entity, field, operation, actor, record).allowed);
              expect(open.sort()).toEqual([...tc.expect.fields].sort());
              if (operation === "read" && record !== undefined) {
                expect(Object.keys(engine.visibleRecord(entity, record, actor)).sort()).toEqual(
                  Object.keys(record).filter((field) => tc.expect.fields.includes(field)).sort()
                );
              }
              break;
            }

            case "decimal-output": {
              const kir = compile(tc.input.model);
              const engine = loadEngine(kir);
              const entityName = tc.input.entity ?? Object.keys(kir.entities)[0]!;

              const res = engine.encodeRecord(entityName, tc.input.record);
              expect(res).toEqual(tc.expect.record);
              break;
            }

            case "validation-rules": {
              const kir = compile(tc.input.model);
              const engine = loadEngine(kir);
              const entityName = tc.input.entity ?? Object.keys(kir.entities)[0]!;

              const res = engine.validate(entityName, tc.input.record);
              expect(res.valid).toBe(tc.expect.valid);

              if (tc.expect.errorCode) {
                const matched = res.errors.some((e) => e.code === tc.expect.errorCode);
                expect(matched).toBe(true);
              }
              if (tc.expect.errorField) {
                const matched = res.errors.some((e) => e.field === tc.expect.errorField);
                expect(matched).toBe(true);
              }
              break;
            }

            case "decision-tables": {
              const engine = loadEngine({ entities: {} });
              const res = engine.decide(tc.input.table, tc.input.values);
              expect(res.matched).toBe(tc.expect.matched);
              expect(res.code).toBe(tc.expect.code);
              expect(res.outputs).toEqual(tc.expect.outputs);
              break;
            }

            case "modules": {
              let rootPath: string;
              let cleanupDir: string | undefined;

              if (tc.input.sourcePath) {
                rootPath = resolve(__dirname, "..", tc.input.sourcePath);
              } else if (tc.input.virtualWorkspace) {
                cleanupDir = mkdtempSync(join(os.tmpdir(), "kerangka-mod-"));
                rootPath = join(cleanupDir, "kerangka.json");
                writeFileSync(rootPath, JSON.stringify(tc.input.virtualWorkspace.manifest, null, 2));

                const contexts = tc.input.virtualWorkspace.contexts ?? {};
                for (const [ctxName, ctxDef] of Object.entries(contexts)) {
                  const ctxDir = join(cleanupDir, "contexts", ctxName);
                  mkdirSync(ctxDir, { recursive: true });
                  writeFileSync(join(ctxDir, "context.kerangka.json"), JSON.stringify(ctxDef, null, 2));
                }
              } else {
                throw new Error("Invalid module test case input: missing sourcePath or virtualWorkspace");
              }

              try {
                if (tc.expect.valid === false) {
                  expect(() => {
                    const content = readFileSync(rootPath, "utf8");
                    compile(content, { sourcePath: rootPath });
                  }).toThrowError(CompilerError);

                  try {
                    const content = readFileSync(rootPath, "utf8");
                    compile(content, { sourcePath: rootPath });
                  } catch (err) {
                    expect(err).toBeInstanceOf(CompilerError);
                    if (tc.expect.errorCode) {
                      const diags = (err as CompilerError).diagnostics;
                      const matched = diags.some((d) => d.code === tc.expect.errorCode);
                      expect(matched).toBe(true);
                    }
                  }
                } else {
                  const content = readFileSync(rootPath, "utf8");
                  const kir = compile(content, { sourcePath: rootPath });
                  if (tc.expect.entities) {
                    expect(Object.keys(kir.entities).sort()).toEqual(tc.expect.entities.sort());
                  }
                  if (tc.expect.events) {
                    expect(Object.keys(kir.events ?? {}).sort()).toEqual(tc.expect.events.sort());
                  }
                  if (tc.expect.policies) {
                    expect(Object.keys(kir.policies ?? {}).sort()).toEqual(tc.expect.policies.sort());
                  }
                }
              } finally {
                if (cleanupDir) {
                  rmSync(cleanupDir, { recursive: true, force: true });
                }
              }
              break;
            }

            default:
              throw new Error(`Unhandled conformance suite: ${suite.suite}`);
          }
        });
      }
    });
  }
});
