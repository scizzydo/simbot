import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { type SimcStatusResponse, simcStatusResponseSchema } from "@simbot/shared";
import { derivedScenario, fakeLaunch } from "../../test/harness";
import { createApp } from "../app";
import { ensureBuildMeta } from "./meta";
import { loadSeed } from "./seed";
import {
  fakeFetch,
  fakeSource,
  fakeUpstream,
  LATEST_BUILD,
  writeFakeBuild,
} from "./upstream-fixture";

const SEED = "1210-2026-09-20-120000-d08a1c3";

let root: string;
let dataDir: string;
let seedRoot: string;
let scenario: string;
let app: ReturnType<typeof createApp>;
const logs: string[] = [];

/** What `bake-seed-cli` leaves in the image: `simc/<tag>/` with build.json, and `meta/<tag>/`. */
async function bakeSeed() {
  const dir = join(seedRoot, "simc", SEED);
  writeFakeBuild(dir);
  const build = {
    tag: SEED,
    simcVersion: "1210-01",
    gitRevision: "d08a1c3",
    gitBranch: "midnight",
    gameDataVersion: "12.1.0.69933",
    ptrGameDataVersion: "12.1.5.69952",
  };
  writeFileSync(join(dir, "build.json"), JSON.stringify(build));
  await ensureBuildMeta({ dataDir: seedRoot, build, fetch: fakeFetch().fetch });
}

type Upstream = Pick<ReturnType<typeof fakeUpstream>, "fetch" | "source">;

function boot(upstream: Upstream) {
  const seed = loadSeed(seedRoot);
  app = createApp(
    { dataDir, clientDir: join(root, "client") },
    {
      fetch: upstream.fetch,
      source: upstream.source,
      sleep: async () => {},
      log: (m) => void logs.push(m),
      launch: fakeLaunch(() => scenario),
      seedTag: () => seed?.tag ?? null,
      seedDir: () => seed?.dir ?? null,
      seedMetaDir: () => seed?.metaDir ?? null,
    },
  );
  return app;
}

const status = async (): Promise<SimcStatusResponse> =>
  simcStatusResponseSchema.parse(
    await (await app.fetch(new Request("http://simbot.test/api/simc"))).json(),
  );

const updateJobs = () =>
  app.db.query<{ n: number }, []>("SELECT count(*) AS n FROM jobs WHERE kind = 'simc_update'").get()
    ?.n;

const offline: Upstream = {
  fetch: (async () => {
    throw new TypeError("network is unreachable");
  }) as unknown as typeof fetch,
  source: fakeSource(undefined, {
    failLatest: () => new Error("git fetch exited with 128: Could not resolve host"),
  }).source,
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "simbot-seed-"));
  dataDir = join(root, "data");
  seedRoot = join(root, "seed");
  scenario = derivedScenario(root, "success", (files) => {
    const report = JSON.parse(gunzipSync(files["json2.json.gz"] as Buffer).toString());
    report.sim.profilesets = { results: [{ name: "Check Sim", mean: 100_000 }] };
    files["json2.json.gz"] = Buffer.from(gzipSync(JSON.stringify(report)));
  });
  logs.length = 0;
  await bakeSeed();
});

afterEach(async () => {
  await app?.idle();
  app?.close();
  rmSync(root, { recursive: true, force: true });
});

describe("first start on the Seed SimC Build", () => {
  test("offline: the seed is current with its baked item data, and the failed update is shown", async () => {
    boot(offline);
    await app.boot();
    await app.idle();

    const body = await status();
    expect(body.current?.tag).toBe(SEED);
    expect(body.install).toEqual({ state: "idle", error: null });
    expect(existsSync(join(dataDir, "meta", SEED, "item-meta.json"))).toBe(true);
    expect(existsSync(join(dataDir, "meta", SEED, "item-icons.json"))).toBe(true);
    expect(body.job?.status).toBe("failed");
    expect(body.job?.error).toBeTruthy();
    expect(updateJobs()).toBe(1);
  });

  test("online: exactly one update to the branch head, and later starts queue none", async () => {
    boot(fakeUpstream());
    await app.boot();
    await app.idle();

    const body = await status();
    expect(body.current?.tag).toBe(LATEST_BUILD);
    expect(body.installed.map((b) => b.tag).sort()).toEqual([SEED, LATEST_BUILD].sort());
    expect(updateJobs()).toBe(1);

    // `status()` may have started a background update check; let it finish before closing the DB.
    await app.idle();
    app.close();
    const again = fakeUpstream();
    boot(again);
    await app.boot();
    await app.idle();
    expect(updateJobs()).toBe(1);
    expect((await status()).current?.tag).toBe(LATEST_BUILD);
    expect(again.sourceCalls.some((c) => c.startsWith("populate"))).toBe(false);
  });

  test("a failed first update is not queued again on the next start", async () => {
    boot(offline);
    await app.boot();
    await app.idle();
    app.close();

    boot(offline);
    await app.boot();
    await app.idle();
    expect(updateJobs()).toBe(1);
    expect((await status()).current?.tag).toBe(SEED);
  });

  test("without a shipped seed, boot builds the branch head and queues nothing", async () => {
    rmSync(seedRoot, { recursive: true });
    boot(fakeUpstream());
    await app.boot();
    expect((await status()).current?.tag).toBe(LATEST_BUILD);
    expect(updateJobs()).toBe(0);
  });
});
