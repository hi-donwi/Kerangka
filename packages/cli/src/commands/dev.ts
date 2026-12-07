/**
 * Kerangka CLI - dev command
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { compile, declaredReferences } from "@kerangka/compiler";
import { KerangkaServer } from "@kerangka/server";
import { MemoryStore } from "@kerangka/ports";
import { startStudio, type StudioHost } from "@kerangka/studio-server";
import { announceStudio, isStudioPort } from "./studio.js";
import { studioCommandFor, studioNotRunningLine } from "./studio-hint.js";

export interface DevOptions {
  port?: number;
  host?: string;
  /** Start Studio next to the dev server, on its own loopback port. */
  studio?: boolean;
  studioPort?: number;
  studioPrefix?: string;
  studioWritable?: boolean;
}

export async function devCommand(filePath: string, options: DevOptions = {}): Promise<boolean> {
  let studio: StudioHost | undefined;
  let server: KerangkaServer | undefined;
  try {
    const fullPath = path.resolve(process.cwd(), filePath);
    if (!fs.existsSync(fullPath)) {
      console.error(`Error: File not found: ${filePath}`);
      return false;
    }

    if (!options.studio) {
      // A Studio setting with no Studio to apply it to is a mistake worth naming, not ignoring.
      if (options.studioPort !== undefined || options.studioPrefix !== undefined || options.studioWritable) {
        console.error("Error: --studio-port, --studio-prefix and --studio-writable apply only together with --studio.");
        return false;
      }
    } else if (!isStudioPort(options.studioPort)) {
      console.error("Studio port must be an integer between 0 and 65535.");
      return false;
    }

    const source = fs.readFileSync(fullPath, "utf-8");
    const kir = compile(source, { sourceFile: filePath });

    // Studio first: if it cannot start (its port is taken, build assets are missing) nothing
    // is half-running, and the page can be told where it listens.
    if (options.studio) {
      try {
        studio = await startStudio({
          target: fullPath,
          port: options.studioPort,
          prefix: options.studioPrefix,
          writable: options.studioWritable,
        });
      } catch {
        console.error("Studio could not start. Check the chosen source, build assets, and available local port (--studio-port).");
        return false;
      }
    }

    server = new KerangkaServer(kir, {
      port: options.port || 3000,
      host: options.host || "localhost",
      store: new MemoryStore(undefined, { references: declaredReferences(kir) }),
      // A local playground drives guarded actions without a login: a request that names no
      // actor acts as one holding every role the model declares. `kerangka serve` never does.
      devActor: { id: "dev-user", roles: kir.roles ?? [] },
      // The model's screens, rendered, at `/app`.
      appPage: true,
      // The page tells the reader how to open Studio for the model being served, or where it
      // listens when it was started here. The launch link carries a token and is not part of
      // the page: the address below is the URL with its fragment removed.
      studioCommand: studioCommandFor(filePath),
      studioHost: studio
        ? { address: studio.url.split("#")[0] ?? studio.url, writable: options.studioWritable === true }
        : undefined,
    });

    await server.start();

    if (!studio) {
      console.log(studioNotRunningLine(filePath));
      // Keep process alive
      await new Promise<void>(() => {});
      return true;
    }

    announceStudio(studio, options.studioWritable === true);
    const running = { studio, server };
    return await new Promise<boolean>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        void Promise.all([running.studio.close(), running.server.stop()]).then(
          () => resolve(true),
          () => resolve(false),
        );
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } catch (err: any) {
    console.error(`Error starting dev server: ${err.message}`);
    await Promise.allSettled([studio?.close(), server?.stop()]);
    return false;
  }
}
