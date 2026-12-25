/**
 * The path prefix a server answers under, such as `/v1` (ADR-0074)
 * License: Apache-2.0
 */

/** What a path may hold without being escaped (RFC 3986, unreserved). */
const SEGMENT = /^[A-Za-z0-9._~-]+$/;

/**
 * `value` as every host writes it: a leading slash and no trailing one, or `""` for no prefix.
 * Throws where it is not a plain path, since it is put into links, headers and pages as it is.
 */
export function normalizeBasePath(value: string | undefined): string {
  if (value === undefined || value === "" || value === "/") return "";
  const segments = value.replace(/^\//, "").replace(/\/$/, "").split("/");
  if (!segments.every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..")) {
    throw new Error(
      `Invalid base path ${JSON.stringify(value)}: give a path such as /v1 or /billing/v2, ` +
        "of letters, digits, '.', '-', '_' and '~', with no empty, '.' or '..' segment and no query."
    );
  }
  return `/${segments.join("/")}`;
}

/** The part of `pathname` after the prefix, or `undefined` where it is not under it. */
export function withinBasePath(basePath: string, pathname: string): string | undefined {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  return pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : undefined;
}
