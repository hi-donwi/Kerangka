import { startStudio, type StudioHost } from "@kerangka/studio-server";

export interface StudioCommandOptions {
  port?: number;
  prefix?: string;
  writable?: boolean;
}

/** True when `port` is absent or a usable TCP port; 0 asks the OS for a free one. */
export function isStudioPort(port: number | undefined): boolean {
  return port === undefined || (Number.isInteger(port) && port >= 0 && port <= 65535);
}

/**
 * The operator-only lines every Studio launch prints. The launch link carries the access
 * token, so this is the one place it is written: the terminal, never a served page.
 */
export function announceStudio(host: StudioHost, writable: boolean): void {
  console.log(`Kerangka Studio / ${writable ? "writable" : "read-only"} / loopback only`);
  // This is the trusted operator bootstrap channel, never a request/operational log.
  console.log(`Local launch link (do not share): ${host.url}`);
  console.log(
    writable
      ? "Saves rewrite model files in place, one atomic replace at a time. Preview uses synthetic data. Stop with Ctrl+C."
      : "Source is not writable. Preview uses synthetic data. Stop with Ctrl+C.",
  );
}

export async function studioCommand(target: string, options: StudioCommandOptions = {}): Promise<boolean> {
  if (!isStudioPort(options.port)) {
    console.error("Studio port must be an integer between 0 and 65535.");
    return false;
  }
  try {
    const host = await startStudio({ target, port: options.port, prefix: options.prefix, writable: options.writable });
    announceStudio(host, options.writable === true);
    return await new Promise<boolean>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        void host.close().then(
          () => resolve(true),
          () => resolve(false),
        );
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } catch {
    console.error("Studio could not start. Check the chosen source, build assets, and available local port.");
    return false;
  }
}
