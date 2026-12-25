import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { compile, CompilerError, lintDocument } from "@kerangka/compiler";
import { printExpression } from "@kerangka/k1";
import { Engine } from "@kerangka/engine-ts";

/**
 * `defs` are written out by the compiler (PLAN.md 7.5, ADR-0067). Each position that takes an
 * expression is compiled here with a def in it, and where an engine reads that position the
 * engine is asked too. The test lives at the root because it crosses the two packages.
 */

type Doc = Record<string, any>;

const DEFS = {
  isOpen: "status == 'open'",
  isLarge: { params: ["limit"], expr: "total > limit" },
  double: { params: ["x"], expr: "x * 2" },
  dayLater: "addDays(today(), 1)",
  isManager: "'manager' == actor.name",
  subtotal: "qty * price",
};

const model = (ticket: Doc = {}, extra: Doc = {}): Doc => ({
  kerangka: "0.1",
  app: "defs-test",
  defs: { ...DEFS },
  entities: {
    Line: { embedded: true, fields: { qty: "int!", price: "int!" } },
    Ticket: {
      fields: {
        id: "string!",
        status: "enum(open, closed) = open",
        total: "int = 0",
        note: "string",
        flag: "bool",
        due: "date",
        lines: "list(Line)",
      },
      ...ticket,
    },
  },
  ...extra,
});

/** The IR holds most expressions as a tree; written out, they read as the author would. */
const text = (node: unknown) => (typeof node === "string" ? node : printExpression(node as never));

const ticketOf = (doc: Doc) => compile(doc).entities.Ticket as Doc;

function diagnosticsOf(doc: Doc, sourcePath?: string) {
  try {
    compile(doc, sourcePath ? { sourcePath } : undefined);
  } catch (error) {
    expect(error).toBeInstanceOf(CompilerError);
    return (error as CompilerError).diagnostics;
  }
  throw new Error("the model compiled");
}

const codesOf = (doc: Doc) => diagnosticsOf(doc).map((d) => d.code);

const workspace = (files: Record<string, unknown>) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-defs-"));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), JSON.stringify(content));
  }
  return path.join(root, "kerangka.json");
};

describe("defs: every position that takes an expression", () => {
  it("computes a field, with precedence kept", () => {
    const ticket = ticketOf(
      model({
        fields: {
          qty: "int",
          price: "int",
          total: "int",
          sum: { type: "int", compute: "double(subtotal + 1) - subtotal" },
        },
      })
    );
    expect(text(ticket.fields.sum.compute)).toBe("(qty * price + 1) * 2 - qty * price");
  });

  it("checks rules, every period of a versioned rule, and invariants", () => {
    const ticket = ticketOf(
      model({
        rules: [
          { id: "a", check: "!isOpen || !isLarge(100)", message: "large" },
          {
            id: "b",
            message: "dated",
            effectiveDate: "due",
            check: "isLarge(0)",
            versions: [
              { validFrom: "2026-01-01", check: "isLarge(1)" },
              { validFrom: "2027-01-01", check: "isLarge(2)" },
            ],
          },
        ],
        invariants: [{ id: "c", assert: "isLarge(-1)", message: "negative" }],
      })
    );
    expect(text(ticket.rules[0].check)).toBe("!(status == 'open') || !(total > 100)");
    expect(ticket.rules[1].versions.map((v: Doc) => text(v.check))).toEqual(["total > 1", "total > 2"]);
    expect(text(ticket.invariants[0].assert)).toBe("total > -1");
  });

  it("filters reads, including what a store can push down", () => {
    const kir = compile(model({ readFilter: "isOpen" }));
    const scope = new Engine(kir).readFilter("Ticket");
    expect(JSON.stringify(scope)).toContain("open");
  });

  it("inlines a permission condition, which the engine compiles at run time", () => {
    const kir = compile(
      model({ permissions: { update: { clerk: "isOpen && !isLarge(10)" } } }, { roles: ["clerk"] })
    );
    const condition = "status == 'open' && !(total > 10)";
    expect((kir.entities.Ticket as Doc).permissions.update.clerk).toBe(condition);
    const engine = new Engine(kir);
    const actor = { id: "1", roles: ["clerk"] };
    expect(engine.canOperate("Ticket", "update", actor, { status: "open", total: 5 }).allowed).toBe(true);
    expect(engine.canOperate("Ticket", "update", actor, { status: "open", total: 50 }).allowed).toBe(false);
  });

  it("guards an action and fills its run cells", () => {
    const doc = model({
      actions: {
        bump: {
          input: { by: "int = 0", at: "date = dayLater" },
          when: "isOpen",
          run: { total: "double(input.by)", note: "'isOpen'", flag: "isLarge(1)", due: "dayLater" },
        },
      },
    });
    const bump = ticketOf(doc).actions.bump;
    expect(text(bump.when)).toBe("status == 'open'");
    expect(Object.fromEntries(Object.entries(bump.run).map(([k, v]) => [k, text(v)]))).toEqual({ total: "input.by * 2", note: "'isOpen'", flag: "total > 1", due: "addDays(today(), 1)" });
    expect(bump.input.at.default).toBe("addDays(today(), 1)");
    const result = new Engine(compile(doc)).run("Ticket", "bump", { status: "open", total: 1 }, { by: 4 });
    // Every cell is read from the record as it was.
    expect(result.record).toMatchObject({ total: 8, note: "isOpen", flag: false });
  });

  it("writes statements, their conditions, rows and event data", () => {
    const doc = model({
      actions: {
        apply: {
          do: [
            {
              if: "isOpen",
              then: [{ set: { total: "double(21)" } }],
              else: [{ set: { note: "isOpen" } }],
            },
            { emit: "ticket.applied", data: { big: "isLarge(1)", word: "order-isOpen" } },
          ],
        },
      },
    });
    // `do` is carried as `then` in the IR.
    const statements = ticketOf(doc).actions.apply.then;
    expect(statements[0].if).toBe("status == 'open'");
    expect(statements[0].then[0].set.total).toBe("21 * 2");
    expect(statements[1].data).toEqual({ big: "total > 1", word: "order-isOpen" });
    const result = new Engine(compile(doc)).run("Ticket", "apply", { status: "open", total: 0 });
    expect(result.record).toMatchObject({ total: 42 });
  });

  it("writes created values, list changes, call inputs and emit lists", () => {
    const ticket = ticketOf(
      model({
        actions: {
          spread: {
            do: [
              { create: { entity: "Ticket", values: { total: "double(total)" } } },
              { append: { note: "isLarge(1)" } },
              { remove: { note: "isLarge(2)" } },
              { call: "notify", with: { big: "isLarge(3)" } },
              { call: "notify", input: { big: "isLarge(4)" } },
            ],
            emit: [{ event: "ticket.spread", data: { big: "isLarge(5)" } }],
          },
        },
        workflow: {
          field: "status",
          transitions: {
            close: { from: "open", to: "closed", emit: [{ event: "ticket.closed", data: { big: "isLarge(6)" } }] },
          },
        },
      })
    );
    const [create, append, remove, withCall, inputCall] = ticket.actions.spread.then;
    expect(create.create.values.total).toBe("total * 2");
    expect(append.append.note).toBe("total > 1");
    expect(remove.remove.note).toBe("total > 2");
    expect(withCall.with.big).toBe("total > 3");
    expect(inputCall.input.big).toBe("total > 4");
    expect(JSON.stringify(ticket.actions.spread.emit)).toContain("total > 5");
    expect(JSON.stringify(ticket.workflow.transitions.close.emit)).toContain("total > 6");
  });

  it("returns a literal as a JSON value from a cell, and keeps a code as text", () => {
    const run = ticketOf(
      model({ actions: { reset: { do: [{ set: { total: "limit", note: "INV-limit-1" } }] } } }, { defs: { limit: "10" } })
    ).actions.reset.then[0].set;
    expect(run).toEqual({ total: 10, note: "INV-limit-1" });
  });

  it("guards a transition and runs its statements", () => {
    const ticket = ticketOf(
      model({
        workflow: {
          field: "status",
          transitions: {
            close: { from: "open", to: "closed", when: "isLarge(0)", then: [{ set: { flag: "isOpen" } }] },
          },
        },
      })
    );
    expect(text(ticket.workflow.transitions.close.when)).toBe("total > 0");
    expect(ticket.workflow.transitions.close.then[0].set.flag).toBe("status == 'open'");
  });

  it("filters a query", () => {
    const kir = compile(model({}, { queries: { open: { from: "Ticket", where: "isOpen" } } })) as Doc;
    expect(JSON.stringify(kir.queries.open.where)).toContain("status");
    expect(JSON.stringify(kir.queries.open.where)).not.toContain("isOpen");
  });

  it("reports what a query cannot push down, naming the def", () => {
    const [error] = diagnosticsOf(model({}, { queries: { big: { from: "Ticket", where: "half" } }, defs: { half: "total / 2 > 1" } }));
    expect(error!.path).toBe("/queries/big/where");
    expect(error!.message).toContain("def 'half'");
  });

  it("reads policies: when, with and target", () => {
    const kir = compile(
      model(
        { actions: { close: { input: { why: "string", at: "date" }, run: { note: "input.why" } } } },
        {
          defs: { ...DEFS, ...{ isBig: "event.data.total > 10" }, ticketId: "event.data.ticketId" },
          policies: {
            onPaid: {
              on: "paid",
              when: "isBig",
              run: "Ticket.close",
              target: "ticketId",
              with: { at: "dayLater", why: "isOpen" },
            },
          },
        }
      )
    ) as Doc;
    const policy = kir.policies.onPaid;
    expect(text(policy.when)).toBe("event.data.total > 10");
    expect(policy.target).toBe("ticketId");
    // A bare word in a value stays that word, def or not.
    expect(policy.with).toEqual({ at: "dayLater", why: "isOpen" });
  });

  it("computes a def that a policy value calls", () => {
    const kir = compile(
      model(
        { actions: { close: { input: { at: "date" }, run: { due: "input.at" } } } },
        {
          defs: { after: { params: ["days"], expr: "addDays(today(), days)" } },
          policies: { p: { on: "paid", run: "Ticket.close", with: { at: "after(3)" } } },
        }
      )
    ) as Doc;
    expect(kir.policies.p.with.at).toBe("addDays(today(), 3)");
  });

  it("refuses a def that a value would read as text", () => {
    expect(codesOf(model({ fields: { total: "int = double(3)" } }))).toContain("DEF_UNSUPPORTED");
  });

  it("selects the records of a schedule", () => {
    const kir = compile(
      model(
        { actions: { close: { run: { status: "'closed'" } } } },
        { schedules: { nightly: { cron: "0 0 * * *", run: "Ticket.close", for: "isOpen" } } }
      )
    ) as Doc;
    expect(JSON.stringify(kir.schedules.nightly)).toContain("status == 'open'");
  });

  it("fills decision outputs, and leaves tests and words alone", () => {
    const kir = compile(
      model(
        {},
        {
          decisions: {
            price: {
              inputs: [{ name: "amount", type: "int" }],
              outputs: [{ name: "fee", type: "int" }, { name: "label", type: "string" }],
              rows: [{ amount: "> 10", fee: "double(amount)", label: "isOpen" }],
            },
          },
        }
      )
    ) as Doc;
    expect(kir.decisions.price.rows[0]).toMatchObject({ amount: "> 10", fee: "amount * 2", label: "isOpen" });
  });

  it("filters a dashboard figure", () => {
    const kir = compile(
      model({}, { views: { home: { dashboard: [{ label: "Open", count: "Ticket", where: "isOpen" }] } } })
    ) as Doc;
    expect(JSON.stringify(kir.views)).toContain("status == 'open'");
    expect(JSON.stringify(kir.views)).not.toContain("isOpen");
  });

  it("is used by the fields, rules, defaults and read filter of a trait", () => {
    const ticket = ticketOf(
      model(
        { traits: ["sized"] },
        {
          roles: ["clerk"],
          traits: {
            sized: {
              fields: { twice: { type: "int", compute: "double(total)" }, seenAt: "date" },
              defaults: { seenAt: "dayLater" },
              rules: [{ id: "t", check: "isLarge(-1)", message: "x" }],
              readFilter: "isOpen",
            },
          },
        }
      )
    );
    expect(text(ticket.fields.twice.compute)).toBe("total * 2");
    expect(ticket.fields.seenAt.default).toBe("addDays(today(), 1)");
    expect(text(ticket.rules[0].check)).toBe("total > -1");
    expect(JSON.stringify(ticket.readFilter)).toContain('"open"');
  });

  it("is used by what a template expands to", () => {
    const source = workspace({
      "kerangka.json": {
        kerangka: "0.1",
        app: "boxes",
        packages: { "./lib": "file:./lib" },
        defs: { positive: "n > 0" },
        entities: { Box: { use: "box", with: { condition: "positive" } } },
      },
      "lib/kerangka.json": {
        package: "lib",
        version: "1.0.0",
        templates: {
          box: {
            type: "entity",
            template: "box",
            params: { condition: {} },
            fields: { n: "int" },
            rules: [{ id: "r", check: "${condition}", message: "x" }],
          },
        },
      },
    });
    const kir = compile(fs.readFileSync(source, "utf8"), { sourcePath: source }) as Doc;
    expect(text(kir.entities.Box.rules[0].check)).toBe("n > 0");
  });

  it("reads names at the place of use, inside a per-row aggregate too", () => {
    const ticket = ticketOf(
      model({
        fields: {
          qty: "int",
          total: { type: "int", compute: "sum(lines, subtotal)" },
          lines: "list(Line)",
        },
        rules: [{ id: "r", check: "sum(lines, double(price)) >= 0", message: "x" }],
      })
    );
    expect(text(ticket.fields.total.compute)).toBe("sum(lines, qty * price)");
    expect(text(ticket.rules[0].check)).toBe("sum(lines, price * 2) >= 0");
  });
});

describe("defs: named types and trait permissions", () => {
  const typed = (types: Doc, fields: Doc, ticket: Doc = {}): Doc => ({
    kerangka: "0.1",
    app: "defs-test",
    defs: { half: { params: ["x"], expr: "x / 2" }, ordered: "from <= to", start: "5", high: "note" },
    types,
    entities: { Ticket: { fields: { id: "string!", note: "string", ...fields }, ...ticket } },
  });

  it("is used by the rules and the defaults of a type, and by a rule over a list of it", () => {
    const doc = typed(
      {
        Period: { fields: { from: "int! = start", to: "int!" }, rules: ["ordered"], invariants: [{ assert: "half(to) < 50" }] },
        Score: "int >= 0 = start",
      },
      { when: "list(Period)", score: "Score" },
      { rules: [{ id: "length", check: "sum(when, half(to)) < 90", message: "too long" }] }
    );
    const kir = compile(doc as never);
    const engine = new Engine(kir);
    const errors = (record: Doc) => engine.validate("Ticket", { id: "a", ...record }).errors.map((e) => `${e.field}:${e.code}`);
    expect(errors({ when: [{ from: 1, to: 2 }] })).toEqual([]);
    expect(errors({ when: [{ from: 3, to: 2 }] })).toEqual(["when.0:RULE_FAILED"]);
    expect(errors({ when: [{ from: 1, to: 100 }] })).toEqual(["when.0:INVARIANT_FAILED"]);
    expect(errors({ when: [{ from: 1, to: 98 }, { from: 1, to: 98 }] })).toEqual(["undefined:RULE_FAILED"]);
    expect(kir.types!.Period!.fields.from!.default).toBe(5);
    expect(kir.entities.Ticket!.fields.score!.default).toBe(5);
  });

  it("knows the values of an enum that has a name", () => {
    const doc = typed({ Level: "enum(low, high)" }, { level: "Level" }, { actions: { rate: { run: { level: "high" } } } });
    expect(diagnosticsOf(doc).map((d) => d.code)).toEqual(["DEF_AMBIGUOUS"]);
  });

  it("reaches a type of a package where the model uses it, and only there", () => {
    const doc = (fields: Doc) => ({
      kerangka: "0.1",
      app: "defs-test",
      defs: { currency: "'IDR'" },
      entities: { Ticket: { fields: { id: "string!", ...fields } } },
    });
    expect(diagnosticsOf(doc({ price: "Money" })).map((d) => [d.code, d.path])).toEqual([
      ["DEF_NAME_CONFLICT", "/types/Money/rules/0/check"],
    ]);
    expect(compile(doc({ price: "int" }) as Doc).types).toBeUndefined();
  });

  it("is used by the permissions of a trait, under either name of the list", () => {
    for (const key of ["traits", "uses"]) {
      const kir = compile({
        kerangka: "0.1",
        app: "defs-test",
        roles: ["clerk"],
        defs: { isOwner: "owner == actor.id" },
        traits: { owned: { fields: { owner: "string" }, permissions: { update: { clerk: "isOwner" } } } },
        entities: { Ticket: { [key]: ["owned"], fields: { id: "string!" } } },
      } as Doc);
      const ask = (id: string) => new Engine(kir).canOperate("Ticket", "update", { id, roles: ["clerk"] }, { id: "a", owner: "u1" }).allowed;
      expect([ask("u1"), ask("u2")]).toEqual([true, false]);
    }
  });
});

describe("defs: names and precedence", () => {
  const computed = (defs: Doc, expression: string) =>
    text(ticketOf(model({ fields: { a: "int", b: "int", out: { type: "int", compute: expression } } }, { defs })).fields.out.compute);

  it("brackets arguments and results as if each stood in parentheses", () => {
    expect(computed({ f: { params: ["x", "y"], expr: "x * y" } }, "f(a + 1, b - 1)")).toBe("(a + 1) * (b - 1)");
    expect(computed({ d: "a - b" }, "a - d")).toBe("a - (a - b)");
  });

  it("does not let a parameter and an argument of the same name capture each other", () => {
    expect(computed({ f: { params: ["a", "b"], expr: "a - b" } }, "f(b, a)")).toBe("b - a");
  });

  it("shadows a field only inside the def", () => {
    expect(computed({ f: { params: ["a"], expr: "a + b" } }, "f(1) + a")).toBe("1 + b + a");
  });

  it("writes a name of the record that moves into a row as record.name", () => {
    const ticket = ticketOf(
      model(
        { fields: { total: "int", lines: "list(Line)", out: { type: "int", compute: "scaled(total)" } } },
        { defs: { scaled: { params: ["k"], expr: "sum(lines, price * k)" } } }
      )
    );
    expect(text(ticket.fields.out.compute)).toBe("sum(lines, price * record.total)");
  });

  it("uses defs declared in any order", () => {
    expect(computed({ first: "second(a) + 1", second: { params: ["n"], expr: "n + third" }, third: "b" }, "first")).toBe(
      "a + b + 1"
    );
  });

  it("changes nothing in a model without defs", () => {
    const doc = model({ rules: [{ id: "r", check: "total >  0", message: "x" }] }, { defs: undefined });
    expect(text(ticketOf(doc).rules[0].check)).toBe("total > 0");
  });

  it("never changes the document that was given", () => {
    const doc = model({ rules: [{ id: "r", check: "isOpen", message: "x" }] });
    compile(doc);
    expect(doc.entities.Ticket.rules[0].check).toBe("isOpen");
  });
});

describe("defs: errors", () => {
  const rule = (check: string, defs: Doc) => model({ rules: [{ id: "r", check, message: "x" }] }, { defs });

  it.each([
    ["a syntax error, even unused", { bad: "total >" }, "DEF_SYNTAX", "/defs/bad"],
    ["a syntax error in an object", { bad: { expr: "(" } }, "DEF_SYNTAX", "/defs/bad/expr"],
    ["a function name", { sum: "1" }, "DEF_NAME", "/defs/sum"],
    ["a keyword", { not: "1" }, "DEF_NAME", "/defs/not"],
    ["an invalid name", { "a-b": "1" }, "DEF_NAME", "/defs/a-b"],
    ["an invalid parameter", { f: { params: ["input"], expr: "input" } }, "DEF_PARAMETER", "/defs/f/params/0"],
    ["a repeated parameter", { f: { params: ["a", "a"], expr: "a" } }, "DEF_PARAMETER", "/defs/f/params/1"],
    ["an unused parameter", { f: { params: ["a"], expr: "1" } }, "DEF_PARAMETER", "/defs/f/params/0"],
    ["an unknown key", { f: { exp: "1" } }, "UNKNOWN_KEY", "/defs/f/exp"],
    ["a function used bare in a def", { f: { expr: "1" }, g: "f" }, "DEF_NOT_CALLED", "/defs/g"],
    ["a wrong count in a def", { f: { params: ["a"], expr: "a" }, g: "f(1, 2)" }, "DEF_ARGUMENTS", "/defs/g"],
    ["direct recursion", { a: "a + 1" }, "DEF_RECURSIVE", "/defs/a"],
  ])("refuses %s", (_what, defs, code, at) => {
    const found = diagnosticsOf(rule("true", defs));
    expect(found.map((d) => [d.code, d.path])).toContainEqual([code, at]);
    expect(found.every((d) => d.hint)).toBe(true);
  });

  it("shows the cycle of indirect recursion", () => {
    const [error] = diagnosticsOf(rule("true", { a: "b", b: "c", c: "a" }));
    expect(error!.message).toContain("->");
  });

  it.each([
    ["f", { f: { expr: "total > 0" } }, "DEF_NOT_CALLED"],
    ["p()", { p: "total > 0" }, "DEF_NOT_A_FUNCTION"],
    ["f(1, 2)", { f: { params: ["a"], expr: "a > 0" } }, "DEF_ARGUMENTS"],
  ])("refuses the use %s", (check, defs, code) => {
    const found = diagnosticsOf(rule(check, defs));
    expect(found.map((d) => [d.code, d.path])).toContainEqual([code, "/entities/Ticket/rules/0/check"]);
  });

  it("reports an unknown name at the place of use, with the def it comes from", () => {
    const [error] = diagnosticsOf(rule("big", { big: "totl > 1" }));
    expect(error!.path).toBe("/entities/Ticket/rules/0/check");
    expect(error!.message).toContain("totl");
    expect(error!.message).toContain("def 'big'");
  });

  it("reports an unknown name in a permission condition too", () => {
    const [error] = diagnosticsOf(
      model({ permissions: { update: { clerk: "big" } } }, { roles: ["clerk"], defs: { big: "totl > 1" } })
    );
    expect(error!.code).toBe("UNKNOWN_FIELD");
    expect(error!.message).toContain("def 'big'");
  });

  it("refuses a def with the name of a field that uses it", () => {
    expect(codesOf(rule("total > 0", { total: "1" }))).toContain("DEF_NAME_CONFLICT");
  });

  it("refuses a def with the name of a decision table", () => {
    const decisions = { price: { inputs: [{ name: "a", type: "int" }], outputs: [{ name: "b", type: "int" }], rows: [] } };
    expect(codesOf(model({}, { decisions, defs: { price: "1" } }))).toContain("DEF_NAME");
  });

  it("refuses a bare word that is both a def and a value of an enum", () => {
    const doc = model({ actions: { a: { run: { status: "closed" } } } }, { defs: { closed: "'open'" } });
    expect(codesOf(doc)).toContain("DEF_AMBIGUOUS");
  });

  it("ends defs that double each other", () => {
    const defs: Doc = { d0: "total + total" };
    for (let i = 1; i < 30; i++) defs[`d${i}`] = `d${i - 1} + d${i - 1}`;
    expect(codesOf(rule("d29 > 0", defs))).toContain("DEF_TOO_COMPLEX");
  });

  it("holds an expansion to the limits of an expression", () => {
    const defs = { wide: Array(30).fill("total").join(" + ") };
    expect(codesOf(rule("wide + wide + wide + wide > 0", defs))).toContain("DEF_TOO_COMPLEX");
  });
});

describe("defs: sharing", () => {
  const root: Doc = { kerangka: "0.1", app: "shared", contexts: ["sales"], packages: { "./lib": "file:./lib" }, defs: { fromRoot: "total > 0" } };
  const context = (defs: Doc) => ({
    context: "sales",
    defs,
    entities: {
      Order: {
        fields: { id: "string!", total: "int" },
        rules: [{ id: "r", check: "fromRoot && fromContext && fromPackage(1)", message: "x" }],
      },
    },
  });
  const library = { package: "lib", version: "1.0.0", defs: { fromPackage: { params: ["n"], expr: "total > n" } } };

  it("uses the defs of the document, a context and a package", () => {
    const source = workspace({
      "kerangka.json": root,
      "contexts/sales/context.kerangka.json": context({ fromContext: "total < 100" }),
      "lib/kerangka.json": library,
    });
    const kir = compile(fs.readFileSync(source, "utf8"), { sourcePath: source }) as Doc;
    expect(text(kir.entities.Order.rules[0].check)).toBe("total > 0 && total < 100 && total > 1");
  });

  it("refuses a name that two places declare", () => {
    const source = workspace({
      "kerangka.json": root,
      "contexts/sales/context.kerangka.json": context({ fromContext: "true", fromRoot: "false" }),
      "lib/kerangka.json": library,
    });
    const found = diagnosticsOf(JSON.parse(fs.readFileSync(source, "utf8")), source);
    expect(found.map((d) => [d.code, d.path])).toContainEqual(["DEF_DUPLICATE", "/contexts/sales/defs/fromRoot"]);
  });
});

describe("defs: lint", () => {
  const findings = (doc: Doc) => lintDocument(compile(doc), { rootDoc: doc as never }).diagnostics;

  it("counts a def used only by an unused def as unused, in both forms", () => {
    const doc = model(
      { rules: [{ id: "r", check: "used(1)", message: "x" }] },
      { defs: { used: { params: ["n"], expr: "total > n" }, dead: "helper(1)", helper: { params: ["n"], expr: "n" } } }
    );
    const unused = findings(doc).filter((d) => d.code === "UNUSED_DEF").map((d) => d.path);
    expect(unused.sort()).toEqual(["/defs/dead", "/defs/helper"]);
  });

  it("checks the names of both forms", () => {
    const doc = model({}, { defs: { BadName: "1", Also_bad: { expr: "1" } } });
    expect(findings(doc).filter((d) => d.code === "DEF_NAMING")).toHaveLength(2);
  });

  it("measures an expression as it was written", () => {
    const long = Array(24).fill("total").join(" + ");
    const doc = model({ rules: [{ id: "r", check: "long > long", message: "x" }] }, { defs: { long } });
    const over = findings(doc).filter((d) => d.message.includes("nodes"));
    expect(over.map((d) => d.path)).toEqual(["/defs/long"]);
  });
});
