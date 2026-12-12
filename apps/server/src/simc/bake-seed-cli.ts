/**
 * Image build step: `bun bake-seed-cli.ts <seed-root> <simc-ref>`. Builds SimC at `<simc-ref>` from
 * its git repository (generic CPU flags: the image may run on another machine than the one that
 * built it) into `<seed-root>/simc/<tag>/`, runs it once for its `build.json`, then builds its
 * item-meta and item-icons into `<seed-root>/meta/<tag>/` (network needed, at image build time
 * only) so the first start works offline.
 */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { simcBuildSchema } from "@simbot/shared";
import { probeBuild } from "@simbot/simc";
import { ensureBuildMeta } from "./meta";
import { createGitSource, GENERIC_MAKE_VARS } from "./source";

const [root, ref] = process.argv.slice(2);
if (!root || !ref) {
  console.error("usage: bake-seed-cli <seed-root> <simc-ref>");
  process.exit(1);
}
const work = join(root, ".work");
const source = createGitSource({ dataDir: work, makeVars: GENERIC_MAKE_VARS });
await source.latest();
const tag = await source.tagOf(ref);
const dir = join(root, "simc", tag);
await mkdir(dir, { recursive: true });
await source.populate(tag)(dir);
await rm(work, { recursive: true, force: true });
const build = simcBuildSchema.parse({ tag, ...(await probeBuild(dir)) });
await Bun.write(join(dir, "build.json"), JSON.stringify(build, null, 2));
const result = await ensureBuildMeta({ dataDir: root, build, fetch });
console.log(
  `seed ${tag}: baked item data (${result.built ? `${result.resolved}/${result.equippable} icons` : "already there"})`,
);
