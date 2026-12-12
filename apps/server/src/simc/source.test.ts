import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD_TAG, createGitSource, spawnRun } from "./source";

/** git and make are what the source drives; without them there is nothing to test. */
const hasTools = !!Bun.which("git") && !!Bun.which("make");

let root: string;
let upstream: string;

const git = (...args: string[]) =>
  spawnRun(["git", "-C", upstream, ...args], {
    env: {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });

/** Commits `message` at `date` (UTC), with `version` as SC_MAJOR_VERSION. */
async function commit(message: string, date: string, version = "1210") {
  writeFileSync(
    join(upstream, "engine", "config.hpp"),
    `#define SC_MAJOR_VERSION "${version}"\n#define SC_MINOR_VERSION "01"\n`,
  );
  writeFileSync(join(upstream, "notes.txt"), `${message}\n`);
  await git("add", "-A");
  await spawnRun(["git", "-C", upstream, "commit", "-q", "-m", message], {
    env: {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_AUTHOR_DATE: `${date}T12:34:56Z`,
      GIT_COMMITTER_DATE: `${date}T12:34:56Z`,
    },
  });
  return (await git("rev-parse", "HEAD")).trim().slice(0, 12);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "simbot-source-"));
  upstream = join(root, "upstream");
  mkdirSync(join(upstream, "engine"), { recursive: true });
  mkdirSync(join(upstream, "profiles", "MID1"), { recursive: true });
  // A Makefile that "builds" a simc reporting the make variables it was given.
  writeFileSync(
    join(upstream, "engine", "Makefile"),
    "release:\n\tprintf '#!/bin/sh\\necho $(CXX) $(LTO_THIN) $(MARCH_NATIVE)\\n' > simc && chmod +x simc\nclean:\n\trm -f simc\n",
  );
  writeFileSync(join(upstream, "profiles", "CI.simc"), "optimal_raid=1\n");
  writeFileSync(join(upstream, "profiles", "MID1", "MID1_Mage_Fire.simc"), "mage=x\n");
  await spawnRun(["git", "init", "-q", "-b", "midnight", upstream]);
  await git("config", "uploadpack.allowFilter", "true");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(!hasTools)("the git source", () => {
  const source = () =>
    createGitSource({ dataDir: join(root, "data"), url: upstream, jobs: 2, pgo: false });

  test("latest clones once and names the branch head by version, commit time and sha", async () => {
    const sha = await commit("first", "2026-12-01");
    const s = source();
    const head = await s.latest();
    expect(head).toEqual({ tag: `1210-2026-12-01-123456-${sha}`, branch: "midnight" });
    expect(head.tag).toMatch(BUILD_TAG);

    const next = await commit("second", "2026-12-02", "1215");
    expect((await s.latest()).tag).toBe(`1215-2026-12-02-123456-${next}`);
  });

  test("compare counts and lists the commits after a revision, newest first", async () => {
    const base = await commit("base", "2026-12-01");
    const s = source();
    await s.latest();
    expect(await s.compare(base)).toMatchObject({ branch: "midnight", aheadBy: 0, commits: [] });

    await commit("[Rogue] Fix Envenom\n\nLong body.", "2026-12-02");
    const last = await commit("Update spell data", "2026-12-03");
    await s.latest();
    const cmp = await s.compare(base);
    expect(cmp.aheadBy).toBe(2);
    expect(cmp.commits.map((c) => c.title)).toEqual(["Update spell data", "[Rogue] Fix Envenom"]);
    expect(cmp.commits[1]?.message).toBe("[Rogue] Fix Envenom\n\nLong body.");
    expect(cmp.commits[0]?.sha.startsWith(last)).toBe(true);
    expect(cmp.compareUrl).toBe(
      `https://github.com/simulationcraft/simc/compare/${base}...midnight`,
    );
  });

  test("populate builds the tag's commit with clang, thin LTO and this CPU, and copies simc and profiles", async () => {
    await commit("first", "2026-12-01");
    const s = source();
    const { tag } = await s.latest();
    await commit("later", "2026-12-02");
    await s.latest();

    const dir = join(root, "out");
    mkdirSync(dir);
    await s.populate(tag)(dir);
    expect(readdirSync(dir).sort()).toEqual(["profiles", "simc"]);
    expect(existsSync(join(dir, "profiles", "MID1", "MID1_Mage_Fire.simc"))).toBe(true);
    expect((await spawnRun([join(dir, "simc")])).trim()).toBe("clang++ 1 1");
  });

  test("populate refuses a tag whose sha names another commit than its time and version say", async () => {
    const sha = await commit("first", "2026-12-01");
    const s = source();
    await s.latest();
    const dir = join(root, "out");
    mkdirSync(dir);
    await expect(s.populate(`1210-2026-11-30-000000-${sha}`)(dir)).rejects.toThrow(
      "does not resolve to",
    );
    await expect(s.populate("latest")(dir)).rejects.toThrow("not a SimC Build tag");
  });
});
