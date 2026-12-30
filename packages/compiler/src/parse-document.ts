/**
 * The text of a model document, read as the compiler reads it.
 * License: Apache-2.0
 */

import { parse as parseYaml } from "yaml";

/** Reads JSON where the text starts as an object, and YAML otherwise. Throws on a syntax error. */
export function parseModelText(text: string): unknown {
  return text.trim().startsWith("{") ? JSON.parse(text) : parseYaml(text);
}
