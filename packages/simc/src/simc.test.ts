import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultSimSettings } from "@simbot/shared";
import {
  AddonStringError,
  buildCheckSimInput,
  buildInput,
  classifyExit,
  Json2FormatError,
  launchCommand,
  parseProfileHeader,
  readBuildInfo,
  readQuickSimResult,
  stageArgs,
} from "./index";
import { quickSimJson2Schema, readJson2 } from "./json2";

const recorded = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../apps/server/src/simc/fixtures/json2.json"), "utf8"),
);

test("launchCommand runs the build's own simc", () => {
  expect(launchCommand("/d/simc/t", ["iterations=1"])).toEqual(["/d/simc/t/simc", "iterations=1"]);
});

test("readBuildInfo reads version, commit, branch and game data version from json2", () => {
  expect(readBuildInfo(recorded)).toEqual({
    simcVersion: "1210-01",
    gitRevision: "d08a1c3",
    gitBranch: "midnight",
    gameDataVersion: "12.1.0.69933",
    ptrGameDataVersion: "12.1.5.69952",
  });
});

test("readBuildInfo reads both game data versions whichever one the report ran on", () => {
  const ptr = structuredClone(recorded);
  ptr.sim.options.dbc.version_used = "PTR";
  const info = readBuildInfo(ptr);
  expect(info.gameDataVersion).toBe("12.1.0.69933");
  expect(info.ptrGameDataVersion).toBe("12.1.5.69952");
});

test("readBuildInfo reports no PTR version for a build without PTR data", () => {
  const noPtr = structuredClone(recorded) as { sim: { options: { dbc: Record<string, unknown> } } };
  delete noPtr.sim.options.dbc.PTR;
  expect(readBuildInfo(noPtr).ptrGameDataVersion).toBeNull();
});

test("readBuildInfo rejects a changed format", () => {
  const { git_branch: _, ...missing } = recorded;
  expect(() => readBuildInfo(missing)).toThrow("SimC output format changed");
  const noGame = structuredClone(recorded) as {
    sim: { options: { dbc: Record<string, unknown> } };
  };
  delete noGame.sim.options.dbc.Live;
  expect(() => readBuildInfo(noGame)).toThrow("SimC output format changed");
  expect(() => readBuildInfo(null)).toThrow("SimC output format changed");
});

describe("Addon String header", () => {
  const addon = readFileSync(
    join(import.meta.dir, "../../../apps/server/test/fixtures/quick-sim/addon-string.txt"),
    "utf8",
  );

  test("reads the Character identity and snapshot traits, ignoring comment lines", () => {
    expect(parseProfileHeader(addon)).toEqual({
      region: "eu",
      realm: "draenor",
      name: "Rootbeer",
      class: "deathknight",
      spec: "frost",
      race: "pandaren",
      level: 90,
    });
  });

  test("a commented-out character line does not count", () => {
    expect(() => parseProfileHeader('# mage="Nope"\nregion=eu\nserver=x')).toThrow(
      AddonStringError,
    );
  });

  test("requires a region and a server", () => {
    expect(() => parseProfileHeader('mage="A"\nserver=x')).toThrow("region");
    expect(() => parseProfileHeader('mage="A"\nregion=eu')).toThrow("server");
  });
});

describe("Quick Sim input and result", () => {
  const settings = {
    ...defaultSimSettings,
    precision: "low",
    rawOptions: "iterations=10",
  } as const;

  test("buildInput keeps the Addon String verbatim, then adds settings and raw options", () => {
    const text = 'mage="A"\r\nregion=eu\r\nserver=x';
    const input = buildInput(text, settings);
    expect(input.startsWith(`${text}\n`)).toBe(true);
    expect(input).toContain("target_error=0.5");
    expect(input.trimEnd().endsWith("iterations=10")).toBe(true);
  });

  test("buildInput selects the PTR data with ptr=1 for a PTR Sim and never for Live", () => {
    const text = 'warrior="A"\nlevel=90\n';
    expect(buildInput(text, { ...settings, gameData: "ptr" })).toMatch(/^ptr=1$/m);
    expect(buildInput(text, { ...settings, gameData: "live" })).not.toContain("ptr");
  });

  test("buildInput drops a ptr line of the Addon String, so only Game Data selects PTR", () => {
    const text = 'warrior="A"\nptr=1\nlevel=90\n';
    const live = buildInput(text, { ...settings, gameData: "live" });
    expect(live).not.toMatch(/ptr/);
    expect(live).toContain("level=90");
    expect(buildInput(text, { ...settings, gameData: "ptr" }).match(/^ptr=1$/gm)).toHaveLength(1);
  });

  test("buildInput puts a PTR Sim's ptr=1 before the actor, where SimC reads it for the player", () => {
    const text = 'warrior="A"\nlevel=90\n';
    expect(buildInput(text, { ...settings, gameData: "ptr" }).startsWith(`ptr=1\n${text}`)).toBe(
      true,
    );
  });

  test("buildInput drops a ptr line of stored raw options, so a Live Sim stays on Live", () => {
    const stored = { ...settings, gameData: "live", rawOptions: "iterations=10\nptr=1" } as const;
    const live = buildInput('warrior="A"\n', stored);
    expect(live).not.toMatch(/ptr/);
    expect(live).toContain("iterations=10");
    const ptr = buildInput('warrior="A"\n', { ...stored, gameData: "ptr" });
    expect(ptr.match(/^ptr=1$/gm)).toHaveLength(1);
    expect(ptr.startsWith("ptr=1\n")).toBe(true);
  });

  test("buildCheckSimInput drops the profile's ptr line; the PTR pass puts ptr=1 first", () => {
    const text = 'warrior="A"\nptr=1\nlevel=90\n';
    const live = buildCheckSimInput(text);
    expect(live).not.toMatch(/ptr/);
    expect(live).toContain("level=90");
    const ptr = buildCheckSimInput(text, "ptr");
    expect(ptr.match(/^ptr=1$/gm)).toHaveLength(1);
    expect(ptr.startsWith('ptr=1\nwarrior="A"\n')).toBe(true);
  });

  test("buildInput drops file-writing options of the Addon String", () => {
    const text =
      'mage="A"\nhtml=/data/db.sqlite\nsave=/home/u/.bashrc\nXML=1\nlevel=80\nspec=frost';
    const input = buildInput(text, settings);
    expect(input).not.toMatch(/html=|save=|xml/i);
    expect(input).toContain("level=80\nspec=frost\n");
  });

  test("stageArgs puts output options after the input file", () => {
    expect(stageArgs("/t/in.simc", "/t/out.json")).toEqual([
      "/t/in.simc",
      "progressbar_type=1",
      "output=/dev/null",
      "json2=/t/out.json",
    ]);
  });

  const report = (mean_std_dev: number, confidence_estimator: number) =>
    JSON.stringify({
      sim: {
        options: { confidence_estimator },
        players: [{ collected_data: { dps: { mean: 1000, mean_std_dev } } }],
      },
    });

  test("mean error is mean_std_dev × confidence_estimator", () => {
    expect(readQuickSimResult(report(10, 1.96)).dps).toEqual({ mean: 1000, meanError: 19.6 });
  });

  test("anything unexpected is an output format change", () => {
    for (const bad of [null, "nope", "{}", report(10, 0), '{"sim":{"players":[]}}']) {
      expect(() => readQuickSimResult(bad)).toThrow(Json2FormatError);
    }
  });

  test("readJson2 rejects a missing, non-JSON or misshapen report with Json2FormatError", () => {
    for (const bad of [null, "nope", "{}"]) {
      expect(() => readJson2(bad, quickSimJson2Schema)).toThrow(Json2FormatError);
    }
    expect(() => readJson2(report(10, 0), quickSimJson2Schema)).toThrow(/confidence_estimator/);
  });

  test("classifyExit keeps the code and prefers the Error: line", () => {
    const err = classifyExit(70, "warn\nError: Setup failure: bad\nexit\n");
    expect(err).toMatchObject({ kind: "simc_exit", exitCode: 70 });
    expect(err.message).toBe("SimC exited with code 70: Error: Setup failure: bad");
    expect(classifyExit(null, "").message).toBe("SimC was killed");
  });
});
