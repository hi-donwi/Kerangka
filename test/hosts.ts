import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import type { compile } from "@kerangka/compiler";
import type { StorePort } from "@kerangka/ports";
import { KerangkaServer, type ServerOptions } from "@kerangka/server";

type Kir = ReturnType<typeof compile>;
type Body = Record<string, any>;

/** Sends JSON to a host, and reads what it answers. */
export type Send = (method: string, path: string, body?: Body) => Promise<{ status: number; body: Body }>;

const headers = { "content-type": "application/json" };
const init = (method: string, body?: Body) => ({ method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });

export async function withServer(
  kir: Kir,
  store: StorePort,
  test: (send: Send, server: KerangkaServer) => Promise<void>,
  options: ServerOptions = {}
): Promise<void> {
  const server = new KerangkaServer(kir, { port: 0, store, quiet: true, ...options });
  await server.start();
  try {
    await test(async (method, path, body) => {
      const res = await fetch(`http://localhost:${server.port}${path}`, init(method, body));
      return { status: res.status, body: (await res.json()) as Body };
    }, server);
  } finally {
    await server.stop();
  }
}

export async function withHono(kir: Kir, store: StorePort, test: (send: Send) => Promise<void>): Promise<void> {
  const app = createKerangkaHonoApp(kir, { store });
  await test(async (method, path, body) => {
    const res = await app.request(path, init(method, body));
    return { status: res.status, body: (await res.json()) as Body };
  });
}

/** What must hold on every host of the TypeScript engine is tested on both. */
export const hosts = [
  ["the server", withServer],
  ["the Hono adapter", withHono],
] as const;
