import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simcBuildSchema, simcStatusResponseSchema } from "@simbot/shared";
import { itemIconsSchema, itemMetaSchema } from "@simbot/simc";
import { createApp } from "../app";
import { ensureBuildMeta, isStaleMeta, readBuildMeta } from "./meta";
import { fakeFetch, fakeUpstream, fixture, json2, LATEST_BUILD } from "./upstream-fixture";

let root: string;
let dataDir: string;
let app: ReturnType<typeof createApp> | undefined;
const sleeps: number[] = [];
const logs: string[] = [];

type Upstream = Pick<ReturnType<typeof fakeUpstream>, "fetch" | "source">;

const boot = (upstream: Upstream) => {
  app = createApp(
    { dataDir, clientDir: join(root, "client") },
    {
      fetch: upstream.fetch,
      source: upstream.source,
      sleep: async (ms) => void sleeps.push(ms),
      log: (m) => void logs.push(m),
    },
  );
  return app;
};

const status = async (a = app) => {
  const res = await a?.fetch(new Request("http://simbot.test/api/simc"));
  return { res, body: simcStatusResponseSchema.parse(await res?.json()) };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "simbot-simc-"));
  dataDir = join(root, "data");
  sleeps.length = 0;
  logs.length = 0;
});

afterEach(async () => {
  await app?.idle();
  app?.close();
  app = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("boot with an empty data dir", () => {
  test("builds the branch head and records it as current", async () => {
    const registry = fakeUpstream();
    const a = boot(registry);
    expect((await status(a)).body.current).toBeNull();

    await a.boot();

    const { res, body } = await status(a);
    expect(res?.status).toBe(200);
    const build = {
      tag: LATEST_BUILD,
      simcVersion: "1210-01",
      gitRevision: "d08a1c3",
      gitBranch: "midnight",
      gameDataVersion: "12.1.0.69933",
      ptrGameDataVersion: "12.1.5.69952",
      ptrCheckError: null,
    };
    expect(body).toEqual({
      current: build,
      install: { state: "idle", error: null },
      update: null,
      installed: [build],
      keep: 3,
      ptrEnabled: false,
      job: null,
      checkSim: null,
      itemMetaError: null,
    });
  });

  test("asks the source for the branch head and builds it, then fetches item data", async () => {
    const upstream = fakeUpstream();
    await boot(upstream).boot();
    expect(upstream.sourceCalls).toEqual(["latest", `populate ${LATEST_BUILD}`]);
    const hosts = upstream.calls.map((u) => new URL(u).host);
    expect(new Set(hosts)).toEqual(new Set(["raw.githubusercontent.com", "wago.tools"]));
  });

  test("installs simc and the profiles", async () => {
    await boot(fakeUpstream()).boot();
    const dir = join(dataDir, "simc", LATEST_BUILD);
    expect(statSync(join(dir, "simc")).mode & 0o111).not.toBe(0);
    expect(existsSync(join(dir, "profiles", "MID1", "MID1_Mage_Fire.simc"))).toBe(true);
    expect(readdirSafe(dir).sort()).toEqual(["build.json", "profiles", "simc"]);
  });

  test("installs via .partial: nothing is left there, and current survives a restart", async () => {
    const registry = fakeUpstream();
    await boot(registry).boot();
    expect(readdirSafe(join(dataDir, "simc", ".partial"))).toEqual([]);

    app?.close();
    const again = fakeUpstream();
    const restarted = boot(again);
    await restarted.boot();
    expect(again.calls).toEqual([]);
    expect(again.sourceCalls).toEqual([]);
    expect((await status(restarted)).body.current?.tag).toBe(LATEST_BUILD);
  });

  test("a recorded current tag whose files are gone is fetched again", async () => {
    await boot(fakeUpstream()).boot();
    rmSync(join(dataDir, "simc", LATEST_BUILD), { recursive: true });
    app?.close();
    const again = fakeUpstream();
    const restarted = boot(again);
    await restarted.boot();
    expect(again.sourceCalls).toEqual(["latest", `populate ${LATEST_BUILD}`]);
    expect((await status(restarted)).body.current?.tag).toBe(LATEST_BUILD);
  });
});

describe("failures", () => {
  test("a failed build: boot reports the error, continues without a build and leaves no files", async () => {
    const upstream = fakeUpstream(undefined, undefined, {
      failPopulate: () => new Error("make exited with 2: engine/sc_main.cpp: error"),
    });
    const a = boot(upstream);
    await a.boot();

    const { res, body } = await status(a);
    expect(res?.status).toBe(200);
    expect(body.current).toBeNull();
    expect(body.install.state).toBe("failed");
    expect(body.install.error).toContain("make exited with 2");
    expect(logs.join("\n")).toContain("continuing without one");
    expect(existsSync(join(dataDir, "simc", LATEST_BUILD))).toBe(false);
    expect(readdirSafe(join(dataDir, "simc", ".partial"))).toEqual([]);
    // The app still serves.
    expect((await a.fetch(new Request("http://simbot.test/api/health"))).status).toBe(200);
  });

  test("an unreachable source (the fetch fails) is reported the same way", async () => {
    const upstream = fakeUpstream(undefined, undefined, {
      failLatest: () => new Error("git fetch exited with 128: Could not resolve host"),
    });
    const a = boot(upstream);
    await a.boot();
    const { body } = await status(a);
    expect(body.current).toBeNull();
    expect(body.install.error).toContain("Could not resolve host");
    expect(upstream.sourceCalls).toEqual(["latest"]);
  });

  test("a build whose json2 output isn't understood is rejected and not installed", async () => {
    const changed = JSON.stringify({ ...JSON.parse(json2), git_revision: undefined });
    const a = boot(fakeUpstream(() => undefined, changed));
    await a.boot();
    const { body } = await status(a);
    expect(body.current).toBeNull();
    expect(body.install.error).toContain("SimC output format changed");
    expect(existsSync(join(dataDir, "simc", LATEST_BUILD))).toBe(false);
    expect(readdirSafe(join(dataDir, "simc", ".partial"))).toEqual([]);
  });
});

describe("item-meta and item-icons", () => {
  const metaDirFor = () => join(dataDir, "meta", LATEST_BUILD);
  const readMeta = (file: string) => JSON.parse(readFileSync(join(metaDirFor(), file), "utf8"));
  const metaCalls = (calls: string[]) =>
    calls.filter((u) => /raw\.githubusercontent|wago\.tools/.test(u));

  test("installing a build also builds both files under meta/<tag>/", async () => {
    const registry = fakeUpstream();
    await boot(registry).boot();
    expect(readdirSafe(metaDirFor()).sort()).toEqual(["item-icons.json", "item-meta.json"]);
    const meta = itemMetaSchema.parse(readMeta("item-meta.json"));
    expect(meta).toMatchObject({ tag: LATEST_BUILD, gitRevision: "d08a1c3" });
    expect(meta.items[270175]?.name).toBe("Voracious Heart of Ula'tek");
    const icons = itemIconsSchema.parse(readMeta("item-icons.json"));
    expect(icons.items[270175]).toBe("inv_121_trinket_raid_ulatek_heart");
    expect(readdirSafe(join(dataDir, "meta", ".partial"))).toEqual([]);
  });

  test("reads SimC's tables at the build's commit and DB2 pinned to its game build", async () => {
    const registry = fakeUpstream();
    await boot(registry).boot();
    const calls = metaCalls(registry.calls);
    for (const table of ["item_data", "item_effect", "item_bonus"]) {
      expect(calls).toContain(
        `https://raw.githubusercontent.com/simulationcraft/simc/d08a1c3/engine/dbc/generated/${table}.inc`,
      );
    }
    const wago = calls.filter((u) => u.includes("wago.tools"));
    expect(wago).toHaveLength(7);
    for (const url of wago) expect(url).toEndWith("/csv?build=12.1.0.69933");
  });

  test("a current build that lacks them gets them on the next boot, and only them", async () => {
    const failing = fakeUpstream((url) =>
      url.includes("wago.tools") ? new Response("", { status: 400 }) : undefined,
    );
    await boot(failing).boot();
    // The install itself is unharmed.
    expect((await status()).body.current?.tag).toBe(LATEST_BUILD);
    expect((await status()).body.install.state).toBe("idle");
    expect(logs.join("\n")).toContain("could not build item-meta and item-icons");
    expect(existsSync(metaDirFor())).toBe(false);
    expect(readdirSafe(join(dataDir, "meta", ".partial"))).toEqual([]);
    // The failure is reported, not only logged.
    expect((await status()).body.itemMetaError).toContain("400");

    app?.close();
    const again = fakeUpstream();
    await boot(again).boot();
    expect((await status()).body.itemMetaError).toBeNull();
    expect(again.calls.every((u) => /raw\.githubusercontent|wago\.tools/.test(u))).toBe(true);
    expect(existsSync(join(metaDirFor(), "item-meta.json"))).toBe(true);
  });

  test("nothing is fetched when both files are already there", async () => {
    await boot(fakeUpstream()).boot();
    app?.close();
    const again = fakeUpstream();
    await boot(again).boot();
    expect(again.calls).toEqual([]);
  });

  test("a truncated file is rebuilt", async () => {
    await boot(fakeUpstream()).boot();
    writeFileSync(join(metaDirFor(), "item-meta.json"), '{"schemaVersion":1');
    app?.close();
    const again = fakeUpstream();
    await boot(again).boot();
    expect(metaCalls(again.calls).length).toBeGreaterThan(0);
    expect(itemMetaSchema.safeParse(readMeta("item-meta.json")).success).toBe(true);
  });

  test("item data built before icon overrides were read is rebuilt", async () => {
    await boot(fakeUpstream()).boot();
    const file = join(metaDirFor(), "item-icons.json");
    const icons = JSON.parse(readFileSync(file, "utf8"));
    icons.bonusIcons = undefined;
    writeFileSync(file, JSON.stringify(icons));
    app?.close();
    const again = fakeUpstream();
    await boot(again).boot();
    expect(metaCalls(again.calls).length).toBeGreaterThan(0);
    expect(readMeta("item-icons.json").bonusIcons).toBeDefined();
  });

  test("stale item data stays readable when its rebuild fails", async () => {
    await boot(fakeUpstream()).boot();
    const file = join(metaDirFor(), "item-icons.json");
    const icons = JSON.parse(readFileSync(file, "utf8"));
    icons.bonusIcons = undefined;
    writeFileSync(file, JSON.stringify(icons));
    app?.close();
    const failing = fakeUpstream((url) =>
      url.includes("wago.tools") ? new Response("", { status: 400 }) : undefined,
    );
    await boot(failing).boot();
    expect(logs.join("\n")).toContain("could not build item-meta and item-icons");
    const kept = await readBuildMeta(dataDir, LATEST_BUILD);
    expect(kept?.icons.items[270175]).toBe("inv_121_trinket_raid_ulatek_heart");
    expect(kept && isStaleMeta(kept)).toBe(true);
  });

  test("transient failures on the network sources are retried", async () => {
    const registry = fakeUpstream((url, n) => {
      if (url.includes("item_data.inc") && n === 1) return new Response("", { status: 503 });
      if (url.includes("/ItemSparse/") && n === 1) return new Response("", { status: 429 });
    });
    await boot(registry).boot();
    expect(existsSync(join(metaDirFor(), "item-icons.json"))).toBe(true);
    expect(sleeps).toEqual([1000, 1000]);
  });

  test("a download that stalls times out and is retried", async () => {
    const net = fakeFetch();
    let stalls = 0;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("item_data.inc") && stalls++ === 0) {
        // Headers arrive, then the body never does.
        const body = new ReadableStream({
          start(c) {
            init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
          },
        });
        return new Response(body);
      }
      return net.fetch(input, init);
    }) as typeof fetch;
    // The build the fake fetch serves item data for.
    const build = simcBuildSchema.parse({
      tag: LATEST_BUILD,
      simcVersion: "1210-01",
      gitRevision: "d08a1c3",
      gitBranch: "midnight",
      gameDataVersion: "12.1.0.69933",
    });
    const result = await ensureBuildMeta({
      dataDir: join(root, "elsewhere"),
      build,
      fetch: fetchFn,
      sleep: async (ms) => void sleeps.push(ms),
      timeoutMs: 50,
    });
    expect(result.built).toBe(true);
    expect(stalls).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  test("data pinned to another build than asked for is refused", async () => {
    const registry = fakeUpstream((url) =>
      url.includes("/ItemLimitCategory/")
        ? new Response(fixture("ItemLimitCategory.csv"), {
            headers: {
              "content-disposition": 'attachment; filename="ItemLimitCategory.12.1.5.70077.csv"',
            },
          })
        : undefined,
    );
    await boot(registry).boot();
    expect(logs.join("\n")).toContain("another build");
    expect(existsSync(metaDirFor())).toBe(false);
  });

  test("a game data version the source doesn't have (400) fails once, without retries", async () => {
    const registry = fakeUpstream((url) =>
      url.includes("/Item/") ? new Response("", { status: 400 }) : undefined,
    );
    await boot(registry).boot();
    expect(metaCalls(registry.calls).filter((u) => u.includes("/Item/"))).toHaveLength(1);
    expect(existsSync(metaDirFor())).toBe(false);
  });

  test("changed SimC table layouts fail the build instead of writing bad data", async () => {
    const registry = fakeUpstream((url) =>
      url.includes("item_bonus.inc") ? new Response("// nothing here\n") : undefined,
    );
    await boot(registry).boot();
    expect(logs.join("\n")).toContain("SimC generated data format changed");
    expect(existsSync(metaDirFor())).toBe(false);
  });
});

describe("/api/simc", () => {
  test("only answers GET", async () => {
    const a = boot(fakeUpstream());
    const res = await a.fetch(new Request("http://simbot.test/api/simc", { method: "POST" }));
    expect(res.status).toBe(405);
  });
});

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
