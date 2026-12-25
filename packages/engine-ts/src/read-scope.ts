/**
 * The part of a read filter that is about the caller (ADR-0072).
 *
 * A test such as "has the role `clerk`" has one answer for all records. It is given here, before a
 * store sees the filter: a store looks up records, and knows nothing of the caller's roles.
 */

/** The filter for an actor with these roles: `true` keeps every record, and `false` none. */
export function filterForRoles(filter: unknown, roles: readonly string[]): unknown {
  if (!Array.isArray(filter)) return filter;
  const [operator, ...operands] = filter as [unknown, ...unknown[]];
  if (operator === "not") {
    const inner = filterForRoles(operands[0], roles);
    return typeof inner === "boolean" ? !inner : ["not", inner];
  }
  if (operator === "and" || operator === "or") {
    // What one part decides alone: a false of an "and", and a true of an "or".
    const decides = operator === "or";
    const parts = operands.map((part) => filterForRoles(part, roles)).filter((part) => part !== !decides);
    if (parts.includes(decides)) return decides;
    if (parts.length === 0) return !decides;
    return parts.length === 1 ? parts[0] : [operator, ...parts];
  }
  const role = operator === "in" ? roleAskedFor(operands) : undefined;
  return role === undefined ? filter : roles.includes(role);
}

/** The role in `["in", ["literal", role], ["actor", "roles"]]`. */
function roleAskedFor([value, list]: unknown[]): string | undefined {
  if (!Array.isArray(list) || list.length !== 2 || list[0] !== "actor" || list[1] !== "roles") return undefined;
  return Array.isArray(value) && value[0] === "literal" && typeof value[1] === "string" ? value[1] : undefined;
}
