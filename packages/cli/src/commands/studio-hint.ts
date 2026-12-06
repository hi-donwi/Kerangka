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

/**
 * The line `kerangka dev` prints when Studio is not running: how to start it with the server,
 * and how to run it on its own.
 *
 * Started by `npm run <script>`, a flag written after the script name without `--` is read by
 * npm itself (it only leaves `npm_config_studio` behind) and never reaches the server, so
 * `npm run dev --studio` starts no Studio. Say which command works, and say so plainly when npm
 * took the flag. `npx`, a direct run and the other package managers pass the flag on, so they
 * get the plain line.
 */
export function studioNotRunningLine(modelFile: string, env: NodeJS.ProcessEnv = process.env): string {
  const alone = studioCommandFor(modelFile);
  const script = env.npm_lifecycle_event;
  const viaNpmScript = env.npm_command === "run-script" && /^npm\//.test(env.npm_config_user_agent ?? "") && script;
  if (!viaNpmScript) {
    return `- Studio: not running. Add --studio to start it here, or run: ${alone}`;
  }
  const withStudio = `npm run ${shellWord(script)} -- --studio`;
  if (env.npm_config_studio !== undefined) {
    return `- Studio: not running. npm read --studio itself and did not pass it on; use: ${withStudio}, or run: ${alone}`;
  }
  return `- Studio: not running. Add --studio to start it here (through npm: ${withStudio}), or run: ${alone}`;
}
