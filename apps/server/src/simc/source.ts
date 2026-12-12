import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { SimcCommit } from "@simbot/shared";

/**
 * SimC Builds come from SimC's own git repository: a partial clone (no file contents until a
 * checkout needs them) under `<data>/simc-src/`, built with the engine Makefile. Docker Hub's
 * nightly images stopped on 2026-10-23, and GitHub's compare API refuses long ranges, so both
 * the update check and the build run against the local clone.
 */

export const SIMC_REPO_URL = "https://github.com/simulationcraft/simc.git";

export const sourceRoot = (dataDir: string) => join(dataDir, "simc-src");

/** Commits listed in an update check; the count is exact, the list stops here. */
export const MAX_LISTED_COMMITS = 250;

/** `<SimC major version>-<commit date>-<commit time, UTC>-<12-digit sha>`; sorts by commit time. */
export const BUILD_TAG = /^\d+-(\d{4}-\d{2}-\d{2}-\d{6})-([0-9a-f]{7,40})$/;

export type Run = (
  argv: readonly string[],
  opts?: { cwd?: string; env?: Record<string, string> },
) => Promise<string>;

/** Runs a command, returning its stdout; a non-zero exit throws with the end of its stderr. */
export const spawnRun: Run = async (argv, opts = {}) => {
  const proc = Bun.spawn([...argv], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    // A build's stderr is mostly warnings: report its error lines, else its tail.
    const errors = err.split("\n").filter((l) => /error|undefined|cannot find/i.test(l));
    const why = errors.length > 0 ? errors.slice(-10).join("\n") : err.trim().slice(-500);
    throw new Error(`${argv.slice(0, 2).join(" ")} exited with ${code}: ${why}`);
  }
  return out;
};

export type SourceCompare = {
  branch: string;
  aheadBy: number;
  commits: SimcCommit[];
  compareUrl: string;
};

/** Where SimC Builds come from. The manager and tests only see this. */
export type SimcSource = {
  /** Fetches, then names the newest commit of SimC's active branch as a build tag. */
  latest(): Promise<{ tag: string; branch: string }>;
  /** Commits on the active branch after `revision`, as of the last fetch. */
  compare(revision: string): Promise<SourceCompare>;
  /** Fills a staging directory with the build of `tag`: `simc` and `profiles/`. */
  populate(tag: string): (dir: string) => Promise<void>;
};

export type GitSourceDeps = {
  dataDir: string;
  run?: Run;
  /** The repository cloned on first use. Tests pass a local one. */
  url?: string;
  /** `make -j`; defaults to every CPU. */
  jobs?: number;
  /** `make` variables; `NATIVE_MAKE_VARS` by default, `GENERIC_MAKE_VARS` for the Seed. */
  makeVars?: readonly string[];
  /** Profile-guided optimisation: an instrumented build, a profiling run, then the final build. */
  pgo?: boolean;
};

/**
 * Clang with thin LTO tuned for this CPU, no networking (SimC only needs it for armory imports).
 * `MARCH_NATIVE` ties the binary to this machine, which is where it runs. With PGO on top, 20%
 * faster than plain clang (`apps/server/bench/results/simc-flags-2026-12-12.txt`, one machine).
 */
export const NATIVE_MAKE_VARS = [
  "CXX=clang++",
  "SC_NO_NETWORKING=1",
  "LTO_THIN=1",
  "MARCH_NATIVE=1",
  // SimC's Makefile means to link thin LTO with lld but never passes it.
  "OPTS+=-fuse-ld=lld",
] as const;

/** What SimC's own image used: for a build that may run on another machine (the Seed). */
export const GENERIC_MAKE_VARS = [
  "CXX=clang++",
  "SC_NO_NETWORKING=1",
  "LTO_THIN=1",
  "OPTS+=-mtune=generic -fuse-ld=lld",
] as const;

const shortSha = (tag: string) => BUILD_TAG.exec(tag)?.[2] ?? null;
/** Fixed, unlike `%h`, which lengthens as the repository grows and would rename old builds. */
const SHORT_SHA = 12;

export function createGitSource(deps: GitSourceDeps): SimcSource & {
  /** The build tag of any revision in the clone (the Seed pins one). */
  tagOf(rev: string): Promise<string>;
} {
  const run = deps.run ?? spawnRun;
  const url = deps.url ?? SIMC_REPO_URL;
  const root = sourceRoot(deps.dataDir);
  const repo = join(root, "repo");
  const git = (...args: string[]) => run(["git", "-C", repo, ...args]);
  const jobs = deps.jobs ?? availableParallelism();
  const makeVars = deps.makeVars ?? NATIVE_MAKE_VARS;
  const pgo = deps.pgo ?? true;

  // One git operation at a time: an update check's fetch and a build's checkout share the clone.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  const ensureClone = async () => {
    if (existsSync(join(repo, ".git"))) return;
    const partial = join(root, ".clone");
    await rm(partial, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await run(["git", "clone", "--filter=blob:none", "--no-checkout", url, partial]);
    await rename(partial, repo);
  };

  /** The active branch, as the remote names it now: it moves with each expansion. */
  const fetch = async () => {
    await ensureClone();
    await git("fetch", "--prune", "--quiet", "origin");
    await git("remote", "set-head", "origin", "--auto");
    return (await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD")).trim();
  };

  const tagOf = async (rev: string) => {
    const config = await git("show", `${rev}:engine/config.hpp`);
    const version = /#define\s+SC_MAJOR_VERSION\s+"(\d+)"/.exec(config)?.[1];
    if (!version) throw new Error(`no SC_MAJOR_VERSION in ${rev}'s engine/config.hpp`);
    const info = await run(
      [
        "git",
        "-C",
        repo,
        "show",
        "-s",
        "--date=format-local:%Y-%m-%d-%H%M%S",
        "--format=%cd %H",
        rev,
      ],
      { env: { TZ: "UTC" } },
    );
    const [when, sha = ""] = info.trim().split(" ");
    return `${version}-${when}-${sha.slice(0, SHORT_SHA)}`;
  };

  const make = (...extra: string[]) =>
    run(["make", "-C", join(repo, "engine"), "release", `-j${jobs}`, ...makeVars, ...extra]);
  const clean = () => run(["make", "-C", join(repo, "engine"), "clean"]);

  /** Builds the checked-out tree into `engine/simc`, profile-guided when `pgo` is on. */
  const build = async () => {
    await clean();
    if (!pgo) return void (await make());
    const work = join(root, "pgo");
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true });
    await make("LLVM_PGO_GENERATE=1");
    // 10 iterations: 2.4 s, and as fast a binary as 100 iterations, which take 383 s instrumented
    // (apps/server/bench/results/simc-flags-2026-12-12.txt).
    const profile = [join(repo, "profiles", "CI.simc"), "iterations=10"];
    await run([join(repo, "engine", "simc"), ...profile], {
      cwd: work,
      env: { LLVM_PROFILE_FILE: join(work, "code-%p.profraw") },
    });
    const raws = (await readdir(work)).filter((f) => f.endsWith(".profraw"));
    if (raws.length === 0) throw new Error("the profiling run wrote no profile");
    const merged = join(work, "code.profdata");
    await run(["llvm-profdata", "merge", "-output", merged, ...raws.map((f) => join(work, f))]);
    await clean();
    await make(`LLVM_PGO_USE=${merged}`);
    await rm(work, { recursive: true, force: true });
  };

  return {
    tagOf: (rev) => serial(() => tagOf(rev)),

    latest: () =>
      serial(async () => {
        const branch = await fetch();
        return { tag: await tagOf(branch), branch: branch.replace(/^origin\//, "") };
      }),

    compare: (revision) =>
      serial(async () => {
        const branch = (await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD")).trim();
        const range = `${revision}..${branch}`;
        const aheadBy = Number((await git("rev-list", "--count", range)).trim());
        const log = await git("log", `-n${MAX_LISTED_COMMITS}`, "--format=%H%x1f%B%x1e", range);
        const commits = log
          .split("\x1e")
          .map((entry) => entry.trim())
          .filter(Boolean)
          .map((entry): SimcCommit => {
            const [sha = "", message = ""] = entry.split("\x1f");
            return {
              sha,
              title: message.split("\n", 1)[0] ?? "",
              message: message.trim(),
              url: `https://github.com/simulationcraft/simc/commit/${sha}`,
            };
          });
        const name = branch.replace(/^origin\//, "");
        return {
          branch: name,
          aheadBy,
          commits,
          compareUrl: `https://github.com/simulationcraft/simc/compare/${revision}...${name}`,
        };
      }),

    populate: (tag) => (dir) =>
      serial(async () => {
        const short = shortSha(tag);
        if (!short) throw new Error(`${tag} is not a SimC Build tag`);
        await ensureClone();
        await git("checkout", "--detach", "--force", "--quiet", short);
        if ((await tagOf("HEAD")) !== tag) throw new Error(`${short} does not resolve to ${tag}`);
        await build();
        await cp(join(repo, "engine", "simc"), join(dir, "simc"));
        await cp(join(repo, "profiles"), join(dir, "profiles"), { recursive: true });
      }),
  };
}

/** The source of an app given none: every call fails, so nothing reaches the network. */
export const noSource: SimcSource = {
  latest: () => Promise.reject(new Error("no SimC source configured")),
  compare: () => Promise.reject(new Error("no SimC source configured")),
  populate: () => () => Promise.reject(new Error("no SimC source configured")),
};
