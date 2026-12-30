/**
 * One canonical text for a JSON value, for hashing and for comparing structures.
 * License: Apache-2.0
 */

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
};

/** A `JSON.stringify` replacer that sorts the keys of every object, so that their order is not a difference. */
export function sortKeys(_key: string, value: unknown): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;
}

/** JSON writes these as something else or leaves them out, so that two values would share one text. */
function isLossy(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") return true;
  if (Array.isArray(value)) return value.includes(undefined);
  return typeof value === "object" && value !== null && !isPlainObject(value);
}

/**
 * The text of a value with sorted keys. Throws where JSON would silently change the value.
 * `undefined` itself has no text; a key that holds it is left out, as in JSON.
 */
export function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (key, item: unknown) => {
    if (isLossy(item)) throw new TypeError(`'${key}' holds a value that JSON cannot keep.`);
    return sortKeys(key, item);
  });
}
