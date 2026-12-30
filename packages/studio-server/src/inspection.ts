import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PROJECT_BYTES, type InspectionResult, type SourceSnapshot } from "./contracts.js";
import { mib } from "./limits.js";

const RESULT_BYTES = 2 * 1024 * 1024;

const packageRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

function trustedModuleRoots(): string[] {
  let dir = packageRoot;
  const roots = new Set([packageRoot]);
  // An installed copy resolves third-party modules from any enclosing node_modules. Yarn hoists
  // them above a package that keeps an empty node_modules of its own, so the walk must go on
  // until the install root. A source checkout stops at the first node_modules it finds.
  const installed = packageRoot.split(sep).includes("node_modules");
  while (dir !== dirname(dir)) {
    if (basename(dir) === "node_modules") {
      roots.add(realpathSync(dir));
      break;
    }
    if (existsSync(join(dir, "node_modules"))) {
      roots.add(realpathSync(join(dir, "node_modules")));
      if (!installed) break;
    }
    dir = dirname(dir);
  }
  // The sibling libraries sit beside this one in the workspace (packages/), in node_modules/@kerangka,
  // and in the public package (lib/). A computed specifier would not survive the public package's
  // import rewrite, so the layout is read from the path instead.
  for (const name of ["compiler", "k1", "ports", "std", "uidl-projector"]) {
    roots.add(realpathSync(join(dirname(packageRoot), name)));
  }
  return [...roots];
}

export async function inspectProject(snapshot: SourceSnapshot): Promise<InspectionResult> {
  const failure = (
    code: string,
    message = "The bounded inspection job could not complete. Source remains read-only and available.",
    hint = "Check source complexity and supported features, then refresh. Build Studio before running it.",
  ): InspectionResult => ({
    inspection: null,
    diagnostics: [{ severity: "error", code, source: snapshot.entry, message, hint }],
  });
  const overLimit = (message: string) =>
    failure(
      "STUDIO_JOB_LIMIT",
      message,
      "Studio has no setting for this limit. A model with fewer fields and screens, or a project with fewer page files, stays under it.",
    );
  const input = JSON.stringify(snapshot);
  if (Buffer.byteLength(input) > PROJECT_BYTES)
    return overLimit(`The project is larger than ${mib(PROJECT_BYTES)} once it is prepared for inspection.`);
  let roots: string[];
  try {
    roots = trustedModuleRoots();
  } catch {
    return failure("STUDIO_JOB_UNAVAILABLE");
  }
  return new Promise((resolve) => {
    let settled = false;
    let size = 0;
    const chunks: Buffer[] = [];
    const child = spawn(
      process.execPath,
      [
        "--permission",
        "--max-old-space-size=128",
        ...roots.map((root) => `--allow-fs-read=${root}`),
        fileURLToPath(new URL("../dist/worker.js", import.meta.url)),
      ],
      { cwd: packageRoot, env: { TZ: "UTC", LANG: "C", NODE_NO_WARNINGS: "1" }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const finish = (result: InspectionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(failure("STUDIO_JOB_TIMEOUT"));
    }, 5000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > RESULT_BYTES) {
        child.kill("SIGKILL");
        finish(overLimit(`The screens and outputs of this project are larger than ${mib(RESULT_BYTES)}, the most Studio shows.`));
      } else chunks.push(chunk);
    });
    child.stderr.resume();
    child.on("error", () => finish(failure("STUDIO_JOB_UNAVAILABLE")));
    child.stdin.on("error", () => finish(failure("STUDIO_JOB_FAILED")));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(failure("STUDIO_JOB_FAILED"));
        return;
      }
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString("utf8")) as InspectionResult;
        if (
          !Array.isArray(result.diagnostics) ||
          !(result.inspection === null || typeof result.inspection === "object")
        )
          throw new Error("Invalid job result");
        finish(result);
      } catch {
        finish(failure("STUDIO_JOB_FAILED"));
      }
    });
    child.stdin.end(input);
  });
}
