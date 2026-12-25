/**
 * The built app page `kerangka dev` serves at `/app`
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * The build of `apps/app-host`, copied next to this package's compiled output. Only its
 * `index.html` and the hashed files under `assets/` are served, and only as regular files
 * inside that directory.
 */

import { lstat, readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, relative } from "node:path";

/** Resolves to `dist/app` from both `src` and `dist`. */
export const DEFAULT_APP_DIR = fileURLToPath(new URL("../dist/app/", import.meta.url));

/**
 * Same-origin scripts, requests and images only. Styles allow inline because the runtime writes
 * its theme as inline styles.
 */
export const APP_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ASSET_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css|md|woff2|svg)$/;
const MAX_BYTES = 4 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  js: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  woff2: "font/woff2",
  md: "text/plain; charset=utf-8",
};

export interface AppAsset {
  body: Buffer;
  contentType: string;
}

/** One file under `assets/`, or `undefined` when there is no such file to serve. */
export async function readAppAsset(root: string, name: string): Promise<AppAsset | undefined> {
  if (!ASSET_NAME.test(name) || name.includes("..")) return undefined;
  const body = await readContained(root, join("assets", name));
  if (!body) return undefined;
  return { body, contentType: CONTENT_TYPES[name.slice(name.lastIndexOf(".") + 1)]! };
}

/**
 * The page itself, with the model's title and its files asked for under the server's prefix, or
 * `undefined` when the app was not built.
 */
export async function readAppPage(root: string, title: string, basePath = ""): Promise<string | undefined> {
  const body = await readContained(root, "index.html");
  const escaped = title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // A function, so a `$` in the title is not read as a replacement pattern.
  return body
    ?.toString("utf8")
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escaped}</title>`)
    .replace(/(\s(?:src|href)=")\/app\//g, (_, attribute: string) => `${attribute}${basePath}/app/`);
}

async function readContained(root: string, name: string): Promise<Buffer | undefined> {
  try {
    const path = join(root, name);
    const inside = relative(await realpath(root), await realpath(path));
    const stat = await lstat(path);
    if (isAbsolute(inside) || inside.startsWith("..") || !stat.isFile() || stat.size > MAX_BYTES) return undefined;
    return await readFile(path);
  } catch {
    return undefined;
  }
}
