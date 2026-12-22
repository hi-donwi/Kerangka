import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "invariants",
  entities: {
    Batch: {
      fields: { id: "string!", weight: "int!", boxes: "int!" },
      invariants: [
        { id: "box-limit", assert: "weight / boxes <= 20", message: "A box holds at most 20 kg." },
      ],
      actions: { empty: { do: [{ set: { boxes: 0 } }] } },
    },
  },
} as never);

describe("KerangkaServer: an action whose invariant cannot be evaluated", () => {
  const port = 4047;
  const base = `http://localhost:${port}/api/batch`;
  let server: KerangkaServer;

  beforeAll(async () => {
    server = new KerangkaServer(kir, { devActor: { id: "dev-user", roles: [] }, port, quiet: true });
    await server.start();
  });

  afterAll(async () => {
    await server.stop();
  });

  const post = (url: string, body: unknown) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("answers 422 with the code of the reference engine and stores nothing", async () => {
    expect((await post(base, { id: "b-1", weight: 40, boxes: 2 })).status).toBe(201);

    const res = await post(`${base}/b-1/actions/empty`, {});

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      code: "INVARIANT_EVALUATION_ERROR",
      detail: "A box holds at most 20 kg.",
    });
    expect(await (await fetch(`${base}/b-1`)).json()).toMatchObject({ weight: 40, boxes: 2 });
  });
});
