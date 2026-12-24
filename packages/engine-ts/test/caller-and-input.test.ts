import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

/**
 * The place of an argument says whether it is the input or the actor. It was read from what the object
 * held: an input with `roles` in it was the actor of a call that had none, and was lost where there was one.
 */
const engine = new Engine(
  compile({
    kerangka: "0.1",
    app: "members",
    roles: ["manager"],
    entities: {
      Member: {
        fields: { id: "string!", status: "enum(open, closed)! = open", roles: "string", by: "string", at: "datetime" },
        workflow: { field: "status", initial: "open", transitions: { close: { from: "open", to: "closed", roles: ["manager"] } } },
        actions: {
          grant: { roles: ["manager"], input: { roles: "string!" }, run: { roles: "input.roles" } },
          sign: { run: { by: "actor.id", at: "now()" } },
          stamp: { run: { at: "now()" } },
        },
      },
    },
  } as never)
);
const member = { id: "m-1", status: "open", roles: "" };
const manager = { id: "ana", roles: ["manager"] };
const claimed = { roles: ["manager"] };
const now = "2026-01-02T03:04:05.000Z";

/** The three ways to name an operation, each followed by the same arguments. */
const forms: [string, (operation: string, ...rest: unknown[]) => unknown[]][] = [
  ["Member.operation", (operation, ...rest) => [`Member.${operation}`, member, ...rest]],
  ["Member, operation", (operation, ...rest) => ["Member", operation, member, ...rest]],
  ["Member, record, operation", (operation, ...rest) => ["Member", member, operation, ...rest]],
];

describe.each(forms)("the caller of %s", (_name, call) => {
  it.each([
    ["nothing after it", [claimed]],
    ["no actor", [claimed, undefined]],
    ["no actor, and options", [claimed, undefined, { now }]],
    ["options in the place of the actor", [claimed, { now }]],
    ["a time in the place of the actor", [claimed, now]],
    ["an actor without roles", [claimed, { id: "guest" }]],
    ["an actor with none of the roles", [claimed, { id: "guest", roles: [] }]],
  ])("is not what the input says it is, with %s", (_case, rest) => {
    for (const operation of ["close", "grant"]) {
      expect(engine.can(...call(operation, ...rest))).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
      expect(engine.plan(...call(operation, ...rest))).toMatchObject({ ok: false });
      expect(engine.run(...call(operation, ...rest))).toMatchObject({ ok: false, error: "PERMISSION_DENIED" });
    }
  });

  it("leaves the input its own `roles`", () => {
    expect(engine.run(...call("grant", { roles: "editor" }, manager))).toMatchObject({ ok: true, record: { roles: "editor" } });
    expect(engine.run(...call("grant", { roles: "editor" }, manager, { now }))).toMatchObject({ ok: true, record: { roles: "editor" } });
  });

  it("is an actor that names no role", () => {
    expect(engine.run(...call("sign", {}, { id: "ana" }))).toMatchObject({ ok: true, record: { by: "ana" } });
    expect(engine.run(...call("sign", {}, { id: "ana" }, { now }))).toMatchObject({ ok: true, record: { by: "ana", at: now } });
  });

  it("follows the input, also where the operation takes none", () => {
    expect(engine.can(...call("close", {}, manager))).toMatchObject({ allowed: true });
    expect(engine.run(...call("close", {}, manager))).toMatchObject({ ok: true, record: { status: "closed" } });
  });

  it("may be left out before the options", () => {
    expect(engine.run(...call("stamp", {}, { now }))).toMatchObject({ ok: true, record: { at: now } });
    expect(engine.run(...call("stamp", {}, now))).toMatchObject({ ok: true, record: { at: now } });
  });
});

describe("the caller of executeAction, canChange and newRecord", () => {
  it("is not what the input says it is", () => {
    expect(engine.executeAction("Member", member, "grant", claimed)).toMatchObject({ ok: false, error: "PERMISSION_DENIED" });
    expect(engine.executeAction("Member", member, "grant", { roles: "editor" }, manager)).toMatchObject({ ok: true, record: { roles: "editor" } });

    const declared = new Engine(
      compile({
        kerangka: "0.1",
        app: "notes",
        roles: ["manager"],
        entities: {
          Note: {
            fields: { id: "string!", text: "string", roles: "json" },
            actions: { create: { roles: ["manager"] }, update: { roles: ["manager"] }, delete: { roles: ["manager"] } },
          },
        },
      } as never)
    );
    for (const operation of ["update", "delete"] as const) {
      expect(declared.canChange("Note", operation, { id: "n" }, claimed)).toMatchObject({ allowed: false });
      expect(declared.canChange("Note", operation, { id: "n" }, claimed, manager)).toMatchObject({ allowed: true });
    }
    expect(declared.newRecord("Note", { id: "n", ...claimed })).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(declared.newRecord("Note", { id: "n", ...claimed }, { actor: manager })).toMatchObject({ ok: true });
  });
});
