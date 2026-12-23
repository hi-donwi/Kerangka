import { describe, expect, it } from "vitest";
import { createKerangkaDataAdapter } from "../src/adapter.js";
import { DataError } from "../src/errors.js";

/** The code a document sees when the server, or a proxy in front of it, answers like this. */
async function codeOf(status: number, body: string): Promise<string> {
  const fetchImpl = (async () => new Response(body, { status })) as unknown as typeof fetch;
  const adapter = createKerangkaDataAdapter({ baseUrl: "http://localhost:8787", fetchImpl });
  const error = await adapter.query({ collection: "Invoice" }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DataError);
  return (error as DataError).code;
}

describe("the error code of a failed request", () => {
  it.each([
    [400, "validation"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
    [408, "timeout"],
    [409, "conflict"],
    [412, "conflict"],
    [418, "validation"],
    [422, "validation"],
    [429, "rate_limited"],
    [500, "server"],
    [503, "server"],
  ])("reads %i as %s when the body names no code", async (status, code) => {
    expect(await codeOf(status, JSON.stringify({ title: "Refused" }))).toBe(code);
  });

  it.each([
    [401, "unauthorized"],
    [429, "rate_limited"],
  ])("reads a %i whose body is not JSON, as a proxy sends it, as %s", async (status, code) => {
    expect(await codeOf(status, "<html>Refused</html>")).toBe(code);
  });

  it("lets a code of Kerangka in the body decide over the status", async () => {
    expect(await codeOf(401, JSON.stringify({ code: "PERMISSION_DENIED" }))).toBe("forbidden");
  });
});
