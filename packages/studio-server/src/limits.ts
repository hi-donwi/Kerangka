import { PROJECT_BYTES, SOURCE_BYTES, SOURCE_COUNT, StudioError } from "./contracts.js";

export const DIRECTORY_DEPTH = 16;
export const DIRECTORY_ENTRIES = 10000;

/** A limit as a reader sees it, the same in every locale. */
export const count = (value: number) => value.toLocaleString("en-US");
export const kib = (bytes: number) => `${bytes / 1024} KiB`;
export const mib = (bytes: number) => `${bytes / 1024 / 1024} MiB`;

const projectLimits = {
  count: `The project has more than ${count(SOURCE_COUNT)} source files.`,
  total: `The source files are larger than ${mib(PROJECT_BYTES)} in total.`,
  response: `The project takes more than ${mib(PROJECT_BYTES)} to send to the browser.`,
  request: `With this change, the project takes more than ${mib(PROJECT_BYTES)} to send to Studio.`,
  depth: `The project directory is nested more than ${count(DIRECTORY_DEPTH)} levels deep.`,
  entries: `The project directory holds more than ${count(DIRECTORY_ENTRIES)} files and directories.`,
} as const;

/** A project over one of its limits, naming the limit and what brings the project under it. */
export function projectLimit(limit: keyof typeof projectLimits): StudioError {
  return new StudioError(
    "STUDIO_SOURCE_LIMIT",
    `${projectLimits[limit]} Move the files this model does not use out of the project directory.`,
  );
}

/** One source file over its limit, by its path in the project. */
export function fileLimit(path: string): StudioError {
  return new StudioError(
    "STUDIO_SOURCE_LIMIT",
    `${path} is larger than ${kib(SOURCE_BYTES)}, the most Studio reads from one file. Make it smaller, or move it out of the project directory.`,
  );
}
