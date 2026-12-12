import { join } from "node:path";

/**
 * On-disk layout of a SimC Build directory (`<data>/simc/<tag>/`): the `simc` binary, built in
 * this image against its own libraries, and SimC's `profiles/`.
 */
export function buildPaths(dir: string) {
  return {
    dir,
    simc: join(dir, "simc"),
    profiles: join(dir, "profiles"),
  };
}

/** argv that launches the SimC Build in `dir` with `args`. */
export function launchCommand(dir: string, args: readonly string[]): string[] {
  return [buildPaths(dir).simc, ...args];
}
