import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "refusals",
  entities: {
    Task: {
      fields: { id: "string!", hours: "int >= 0 <= 10", status: "string! = 'open'" },
      workflow: {
        field: "status",
        states: ["open", "done"],
        initial: "open",
        transitions: {
          finish: { from: "open", to: "done", when: "hours > 0" },
          retired: { from: "open", to: "done", roles: [] },
          overrun: { from: "open", to: "done", then: [{ set: { hours: 11 } }] },
        },
      },
      actions: { inflate: { do: [{ set: { hours: "'many'" } }] } },
    },
  },
} as never);
// A model that was not compiled keeps its guards as source text.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(kir as any).entities.Task.workflow.transitions.finish.when = "hours > 0";

describe("KerangkaServer: a transition the engine refuses", () => {
  const port = 4051;
  const base = `http://localhost:${port}/api/task`;
  let server: KerangkaServer;

  const post = (url: string, body: unknown) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  beforeAll(async () => {
    server = new KerangkaServer(kir, { devActor: { id: "dev-user", roles: [] }, port, quiet: true });
    await server.start();
    expect((await post(base, { id: "t-1", hours: 2 })).status).toBe(201);
  });

  afterAll(async () => {
    await server.stop();
  });

  it.each([
    ["finish", 501, "GUARD_UNSUPPORTED"],
    ["retired", 403, "PERMISSION_DENIED"],
    ["overrun", 422, "MAX_CONSTRAINT"],
    ["inflate", 422, "TYPE_MISMATCH"],
  ])("answers %s with %i %s and stores nothing", async (operation, status, code) => {
    const res = await post(`${base}/t-1/actions/${operation}`, {});

    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
    expect(await (await fetch(`${base}/t-1`)).json()).toMatchObject({ hours: 2, status: "open" });
  });
});
