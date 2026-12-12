import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SimcCommit } from "@simbot/shared";
import type { SimcSource } from "./source";

const metaFixtures = join(import.meta.dir, "../../../../packages/simc/src/meta/fixtures");
export const fixture = (name: string) => readFileSync(join(metaFixtures, name), "utf8");
export const json2 = readFileSync(join(import.meta.dir, "fixtures", "json2.json"), "utf8");
/** The branch head the fake source builds: the commit the recorded json2 and meta fixtures are from. */
export const LATEST_BUILD = "1210-2026-09-29-120000-d08a1c3";

/** A fake `simc` that writes `report` wherever `json2=` points. */
export const fakeSimc = (report: string) => `#!/bin/sh
for a in "$@"; do case "$a" in json2=*) out="\${a#json2=}";; esac; done
cat > "$out" <<'JSON'
${report}
JSON
`;

/** Writes a build directory as the source makes it: `simc` and `profiles/`. */
export function writeFakeBuild(dir: string, report: string = json2) {
  mkdirSync(join(dir, "profiles", "MID1"), { recursive: true });
  writeFileSync(join(dir, "simc"), fakeSimc(report), { mode: 0o755 });
  writeFileSync(join(dir, "profiles", "CI.simc"), "optimal_raid=1\n");
  writeFileSync(join(dir, "profiles", "MID1", "MID1_Mage_Fire.simc"), "mage=x\n");
}

export type Handler = (url: string, n: number) => Response | undefined;

export type SourceWorld = {
  /** The branch head `latest()` reports; a function to change it between calls. */
  head: string | (() => string);
  aheadBy: number;
  commits: SimcCommit[];
  /** An error for the nth `latest()` (1-based), or none. */
  failLatest: (n: number) => Error | undefined;
  /** An error for the nth `populate` of `tag` (1-based), or none. */
  failPopulate: (tag: string, n: number) => Error | undefined;
};

/** A source that "builds" the fake `simc`, logging every call as `latest`, `compare <rev>`, `populate <tag>`. */
export function fakeSource(report: string = json2, overrides: Partial<SourceWorld> = {}) {
  const world: SourceWorld = {
    head: LATEST_BUILD,
    aheadBy: 0,
    commits: [],
    failLatest: () => undefined,
    failPopulate: () => undefined,
    ...overrides,
  };
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const count = (key: string) => {
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return n;
  };
  const source: SimcSource = {
    async latest() {
      calls.push("latest");
      const err = world.failLatest(count("latest"));
      if (err) throw err;
      return {
        tag: typeof world.head === "function" ? world.head() : world.head,
        branch: "midnight",
      };
    },
    async compare(revision) {
      calls.push(`compare ${revision}`);
      return {
        branch: "midnight",
        aheadBy: world.aheadBy,
        commits: world.commits,
        compareUrl: `https://github.com/simulationcraft/simc/compare/${revision}...midnight`,
      };
    },
    populate: (tag) => async (dir) => {
      calls.push(`populate ${tag}`);
      const err = world.failPopulate(tag, count(`populate ${tag}`));
      if (err) throw err;
      writeFakeBuild(dir, report);
    },
  };
  return { source, calls, world };
}

/** An injected `fetch` that replays recorded GitHub-raw and wago.tools responses and logs every call. */
export function fakeFetch(override: Handler = () => undefined) {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const fetchFn = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const n = (counts.get(url) ?? 0) + 1;
    counts.set(url, n);
    const forced = override(url, n);
    if (forced) return forced;
    if (url.startsWith("https://raw.githubusercontent.com/simulationcraft/simc/d08a1c3/")) {
      return new Response(fixture(`${url.slice(url.lastIndexOf("/") + 1)}`));
    }
    const db2 = /^https:\/\/wago\.tools\/db2\/(\w+)\/csv\?build=(.+)$/.exec(url);
    if (db2) {
      return new Response(fixture(`${db2[1]}.csv`), {
        headers: { "content-disposition": `attachment; filename="${db2[1]}.${db2[2]}.csv"` },
      });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch: fetchFn as typeof fetch, calls };
}

/** Both fakes together, the way most tests boot an app. */
export function fakeUpstream(
  override: Handler = () => undefined,
  report: string = json2,
  source: Partial<SourceWorld> = {},
) {
  const net = fakeFetch(override);
  const src = fakeSource(report, source);
  return {
    fetch: net.fetch,
    calls: net.calls,
    source: src.source,
    sourceCalls: src.calls,
    world: src.world,
  };
}
