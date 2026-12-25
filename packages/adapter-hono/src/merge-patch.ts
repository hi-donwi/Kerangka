/**
 * RFC 7396 JSON Merge Patch for `PATCH /api/{entity}/{id}` (ADR-0070), shared by the Hono adapter
 * and the Node server.
 * License: Apache-2.0
 */

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value after a patch of RFC 7396: `null` removes a member, and anything but an object replaces. */
function patched(target: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  // A Map, so that a member called `__proto__` stays a member.
  const members = new Map(Object.entries(isObject(target) ? target : {}));
  for (const [name, value] of Object.entries(patch)) {
    if (value === null) members.delete(name);
    else members.set(name, patched(members.get(name), value));
  }
  return Object.fromEntries(members);
}

/**
 * What a patch of a record writes: each property it names with its whole new value, which is what a
 * `PUT` would have sent. A property that is removed is written as `null`, because a store changes
 * the properties it is given and drops none.
 */
export function mergePatchWrite(existing: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const current = new Map(Object.entries(existing));
  return Object.fromEntries(
    Object.entries(patch).map(([name, value]) => [name, value === null ? null : patched(current.get(name), value)])
  );
}
