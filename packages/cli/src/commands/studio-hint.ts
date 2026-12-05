/**
 * Kerangka CLI - the line that tells a reader how to open Studio
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

/** One POSIX shell word: left bare when it is plainly safe, single-quoted otherwise. */
function shellWord(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * What to type to open Studio on the model `kerangka dev` is serving.
 *
 * Studio ships in this package but runs as its own loopback server with its own access token,
 * so `kerangka dev` cannot start it and cannot show its launch link. It can say which command
 * to run; the path is quoted so a model in a folder with a space in its name still pastes.
 */
export function studioCommandFor(modelFile: string): string {
  return `npx kerangka studio ${shellWord(modelFile)}`;
}
