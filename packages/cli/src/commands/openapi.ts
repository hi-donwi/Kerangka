/**
 * Kerangka CLI - openapi command
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { compile, generateOpenAPI, normalizeBasePath } from "@kerangka/compiler";
import { resolveTargetFile } from "../target.js";

export interface OpenAPICommandOptions {
  includeOperationalRoutes?: boolean;
  /** Say that the API is served under this path, as `kerangka serve --base-path` does. */
  basePath?: string;
}

export function openapiCommand(
  filePath: string,
  output?: string,
  options: OpenAPICommandOptions = {}
): boolean {
  try {
    // A workspace directory resolves to its manifest, the same as every other command.
    const fullPath = resolveTargetFile(filePath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      console.error(`Error: File not found: ${filePath}`);
      return false;
    }

    const source = fs.readFileSync(fullPath, "utf-8");
    const kir = compile(source, { sourcePath: fullPath });
    const openapi = generateOpenAPI(kir, {
      includeOperationalRoutes: options.includeOperationalRoutes,
      serverUrl: normalizeBasePath(options.basePath) || undefined,
    });
    const formatted = JSON.stringify(openapi, null, 2);

    if (output && output !== "-") {
      const outPath = path.resolve(process.cwd(), output);
      const outDir = path.dirname(outPath);
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
      }
      fs.writeFileSync(outPath, formatted, "utf-8");
      console.log(`Generated OpenAPI 3.1 specification at ${output}`);
    } else {
      console.log(formatted);
    }

    return true;
  } catch (err: any) {
    console.error(`Error generating OpenAPI specification: ${err.message}`);
    return false;
  }
}
