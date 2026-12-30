import { OFFICIAL_PACKS, STD_PACKAGE } from "@kerangka/std";

export const expectedPresetIds = [
  ...Object.keys(STD_PACKAGE.types ?? {}).map((name) => `std:${name}`),
  ...Object.keys(STD_PACKAGE.traits ?? {}).map((name) => `std:${name}`),
  ...Object.keys(STD_PACKAGE.templates ?? {}).map((name) => `std:${name}`),
  ...Object.keys(STD_PACKAGE.presets ?? {}),
  ...Object.values(OFFICIAL_PACKS).flatMap((pack) =>
    Object.keys(pack.templates ?? {}).map((name) => `${pack.package.slice("@kerangka/".length)}:${name}`)
  ),
];
