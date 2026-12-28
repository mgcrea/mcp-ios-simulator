import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ExecImpl } from "@mgcrea/mcp-ios-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EMBEDDED_LIB_PLIST, isOlder, pinnedRunnerVersion } from "#/client/runner-build";
import {
  BOOTED_UDID,
  connect,
  DEVICES_JSON,
  execMock,
  refusing,
  scratchDir,
  spawnMock,
  wdaMock,
  type ExecCall,
} from "#test/helpers";

/** A WebDriverAgent that records which port every request reached. */
const recording = (ports: string[]) => {
  const inner = wdaMock();
  return async (url: unknown, init?: unknown): Promise<Response> => {
    ports.push(new URL(String(url)).port);
    return inner(url, init);
  };
};

/** A machine with no Xcode at all. */
const exploding: ExecImpl = () => {
  throw new Error("no xcrun here");
};

describe("the runner", () => {
  // restart_wda refuses when wda.sh has nothing to run, so every test here
  // points WDA_DIR at a scratch checkout holding a built xctestrun.
  beforeEach(async () => {
    const wdaDir = scratchDir();
    const products = join(wdaDir, ".build", "Build", "Products");
    await mkdir(products, { recursive: true });
    await writeFile(join(products, "WebDriverAgentRunner_iphonesimulator27.0.xctestrun"), "");
    vi.stubEnv("WDA_DIR", wdaDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses to start a runner that was never built, rather than reporting it started", async () => {
    vi.stubEnv("WDA_DIR", scratchDir());
    const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
    const result = await (
      await connect({}, { spawnRunner: spawnMock(spawned) })
    ).call("ios_simulator_restart_wda");
    expect(result.isToolError).toBe(true);
    expect(String(result.remedy)).toContain("setup");
    expect(spawned).toHaveLength(0);
  });

  it("pins USE_PORT so a second simulator cannot silently take the taps", async () => {
    // WebDriverAgent scans 8100-8199 when USE_PORT is unset, so a second
    // runner comes up healthy on 8101 and a server pointed at 8100 drives the
    // wrong simulator while reporting success.
    const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
    const harness = await connect(
      { IOS_SIMULATOR_WDA_PORT: "8101" },
      { spawnRunner: spawnMock(spawned) },
    );
    const result = await harness.call("ios_simulator_restart_wda");
    expect(result.port).toBe(8101);
    expect(spawned[0]?.env["USE_PORT"]).toBe("8101");
    expect(spawned[0]?.env["IOS_SIMULATOR_ID"]).toBe(BOOTED_UDID);
  });

  it("hands bash a wda.sh that exists, from a checkout as from dist", async () => {
    const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
    await (
      await connect({}, { spawnRunner: spawnMock(spawned) })
    ).call("ios_simulator_restart_wda");
    expect(existsSync(String(spawned[0]?.args[0]))).toBe(true);
  });

  it("tells wda.sh which node to run, for a host with none on PATH", async () => {
    const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
    await (
      await connect({}, { spawnRunner: spawnMock(spawned) })
    ).call("ios_simulator_restart_wda");
    expect(spawned[0]?.env["NODE"]).toBe(process.execPath);
    expect(spawned[0]?.env["PATH"]?.split(":")[0]).toBe(dirname(process.execPath));
  });
});

/** A checkout whose built product carries this version. */
const builtAt = async (version: string): Promise<void> => {
  const wdaDir = scratchDir();
  const products = join(wdaDir, ".build", "Build", "Products");
  const plist = join(products, EMBEDDED_LIB_PLIST);
  await mkdir(dirname(plist), { recursive: true });
  await writeFile(plist, `${version}\n`);
  await writeFile(join(products, "WebDriverAgentRunner_iphonesimulator27.0.xctestrun"), "");
  vi.stubEnv("WDA_DIR", wdaDir);
};
const runningAt = (version: string) => async (): Promise<Response> =>
  new Response(JSON.stringify({ value: { ready: true, build: { version } }, sessionId: null }), {
    headers: { "content-type": "application/json" },
  });

describe("the runner's version", () => {
  beforeEach(() => {
    vi.stubEnv("WDA_REF", "v16.15.3");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads the pin out of wda.sh, so it lives in one place", async () => {
    vi.stubEnv("WDA_REF", "");
    const script = readFileSync(join(import.meta.dirname, "..", "scripts", "wda.sh"), "utf8");
    const pinned = await pinnedRunnerVersion();
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(script).toContain(`:-v${pinned}}`);
  });

  it("compares versions by number, not as text", () => {
    expect(isOlder("16.9.0", "16.15.3")).toBe(true);
    expect(isOlder("16.15.3", "16.15.3")).toBe(false);
    expect(isOlder("17.0.0", "16.15.3")).toBe(false);
    expect(isOlder("16.15", "16.15.3")).toBe(true);
  });

  it("asks for a rebuild when the running runner and the build are both old", async () => {
    await builtAt("16.12.3");
    const report = await (
      await connect({}, { fetch: runningAt("16.12.3") })
    ).call("ios_simulator_diagnostics");
    expect(report.wda).toMatchObject({ reachable: true, expectedVersion: "16.15.3" });
    expect(String(report.nextSteps)).toContain("wda.sh setup");
    // It still drives the UI, so it is advice rather than a fault.
    expect(report.ok).toBe(true);
  });

  it("asks only for a restart when the new version is already built", async () => {
    await builtAt("16.15.3");
    const report = await (
      await connect({}, { fetch: runningAt("16.12.3") })
    ).call("ios_simulator_diagnostics");
    const step = (report.nextSteps as string[]).find((s) => s.includes("16.12.3"));
    expect(step).toContain("ios_simulator_restart_wda");
    expect(step).not.toContain("wda.sh setup");
  });

  it("reports an old build while no runner is up, and on starting it", async () => {
    await builtAt("16.12.3");
    const report = await (await connect({}, { fetch: refusing })).call("ios_simulator_diagnostics");
    expect(report.wda).toMatchObject({ reachable: false, expectedVersion: "16.15.3" });
    const started = await (await connect()).call("ios_simulator_restart_wda");
    expect(started.started).toBe(true);
    expect(String(started.warning)).toContain("16.12.3");
  });

  it("asks for a restart by script, without a rebuild, when writes are off", async () => {
    await builtAt("16.15.3");
    const report = await (
      await connect({ IOS_SIMULATOR_ALLOW_WRITES: "0" }, { fetch: runningAt("16.12.3") })
    ).call("ios_simulator_diagnostics");
    const step = (report.nextSteps as string[]).find((s) => s.includes("16.12.3"));
    expect(step).toContain("wda.sh run");
    expect(step).not.toContain("setup");
    expect(step).not.toContain("ios_simulator_restart_wda");
  });

  it("asks for a rebuild when the new version is there but nothing can start it", async () => {
    // A build that failed late: the framework is done, the xctestrun is not.
    await builtAt("16.15.3");
    const products = join(process.env["WDA_DIR"] as string, ".build", "Build", "Products");
    await rm(join(products, "WebDriverAgentRunner_iphonesimulator27.0.xctestrun"));
    const report = await (
      await connect({}, { fetch: runningAt("16.12.3") })
    ).call("ios_simulator_diagnostics");
    expect(String(report.nextSteps)).toContain("wda.sh setup");
  });

  it("reports an old build behind a current runner, since the next start would use it", async () => {
    await builtAt("16.12.3");
    const report = await (
      await connect({}, { fetch: runningAt("16.15.3") })
    ).call("ios_simulator_diagnostics");
    const step = (report.nextSteps as string[]).find((s) => s.includes("16.12.3"));
    expect(step).toContain("The built WebDriverAgent");
    expect(step).toContain("wda.sh setup");
  });

  it("says nothing about a current or a newer one", async () => {
    for (const version of ["16.15.3", "16.20.0"]) {
      await builtAt(version);
      const report = await (
        await connect({}, { fetch: runningAt(version) })
      ).call("ios_simulator_diagnostics");
      expect((report.wda as { expectedVersion?: string }).expectedVersion).toBeUndefined();
      const started = await (await connect()).call("ios_simulator_restart_wda");
      expect(started.started).toBe(true);
      expect(started.warning).toBeUndefined();
    }
  });
});

describe("several simulators at once", () => {
  // The reported failure: two booted simulators, one runner on 8100 that
  // belongs to the *other* one, and a tap for "Filiation Repro" landed on that
  // other session's screen while every call reported success.
  const SECOND_UDID = "C0386ADB-0B1D-4FD1-AF22-D2AB6A142901";
  const twoBooted = (() => {
    const parsed = JSON.parse(DEVICES_JSON) as {
      devices: Record<string, { udid: string; state: string }[]>;
    };
    for (const list of Object.values(parsed.devices)) {
      for (const device of list) if (device.udid === SECOND_UDID) device.state = "Booted";
    }
    return JSON.stringify(parsed);
  })();

  /** lsof and ps as they answer with these runners up, keyed pid → udid. */
  const machine = (runners: { pid: number; port: number; udid?: string }[], log?: ExecCall[]) =>
    execMock({
      ...(log ? { log } : {}),
      overrides: {
        "list devices": twoBooted,
        "-sTCP:LISTEN": runners.map((r) => `p${r.pid}\nf8\nn*:${r.port}\n`).join(""),
        "pid=,command=": runners
          .map(
            (r) => `${r.pid} /x/WebDriverAgentRunner${r.udid ? ` SIMULATOR_UDID=${r.udid}` : ""}\n`,
          )
          .join(""),
      },
    });

  it("names the argument that picks one when two are booted and none was named", async () => {
    const result = await (
      await connect({}, { exec: machine([]) })
    ).call("ios_simulator_screenshot", {});
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("2 simulators are booted");
    // The schema field is `device` in every tool; a `simulator` key is dropped.
    expect(String(result.remedy)).toContain("Pass `device`");
  });

  it("sends each simulator's UI calls to its own runner", async () => {
    const ports: string[] = [];
    const harness = await connect(
      {},
      {
        exec: machine([
          { pid: 10, port: 8100, udid: BOOTED_UDID },
          { pid: 11, port: 8101, udid: SECOND_UDID },
        ]),
        fetch: recording(ports),
      },
    );

    const second = await harness.call("ios_simulator_ui_tree", { device: SECOND_UDID });
    expect(second.isToolError).toBe(false);
    expect(new Set(ports)).toEqual(new Set(["8101"]));

    ports.length = 0;
    const first = await harness.call("ios_simulator_tap", { device: BOOTED_UDID, x: 10, y: 10 });
    expect(first.isToolError).toBe(false);
    expect(new Set(ports)).toEqual(new Set(["8100"]));
  });

  it("refuses to drive another simulator's runner rather than tapping its screen", async () => {
    const ports: string[] = [];
    const result = await (
      await connect(
        {},
        {
          exec: machine([{ pid: 10, port: 8100, udid: BOOTED_UDID }]),
          fetch: recording(ports),
        },
      )
    ).call("ios_simulator_tap", { device: SECOND_UDID, x: 201, y: 528 });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("No WebDriverAgent runner belongs to appshot-iphone");
    expect(String(result.error)).toContain("iPhone 17 Pro");
    expect(String(result.remedy)).toContain("ios_simulator_restart_wda");
    expect(String(result.remedy)).toContain("8101");
    // Nothing reached the other runner at all.
    expect(ports).toEqual([]);
  });

  it("starts a second simulator's runner on a free port, not on the first one's", async () => {
    const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
    const wdaDir = scratchDir();
    const products = join(wdaDir, ".build", "Build", "Products");
    await mkdir(products, { recursive: true });
    await writeFile(join(products, "WebDriverAgentRunner_iphonesimulator27.0.xctestrun"), "");
    vi.stubEnv("WDA_DIR", wdaDir);
    try {
      const harness = await connect(
        {},
        {
          exec: machine([
            { pid: 10, port: 8100, udid: BOOTED_UDID },
            // Some host process on 8101: a runner cannot bind there either.
            { pid: 12, port: 8101 },
          ]),
          spawnRunner: spawnMock(spawned),
        },
      );
      const fresh = await harness.call("ios_simulator_restart_wda", { device: SECOND_UDID });
      expect(fresh.port).toBe(8102);
      expect(spawned[0]?.env["USE_PORT"]).toBe("8102");
      expect(spawned[0]?.env["IOS_SIMULATOR_ID"]).toBe(SECOND_UDID);

      // Restarting one that already has a runner keeps its port.
      const again = await harness.call("ios_simulator_restart_wda", { device: BOOTED_UDID });
      expect(again.port).toBe(8100);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lists every runner in diagnostics and flags the one that is not the target's", async () => {
    const harness = await connect(
      {},
      { exec: machine([{ pid: 10, port: 8100, udid: BOOTED_UDID }]) },
    );
    const result = await harness.call("ios_simulator_diagnostics", { device: SECOND_UDID });
    const wda = result.wda as Record<string, unknown>;
    expect(wda["runners"]).toEqual([{ udid: BOOTED_UDID, name: "iPhone 17 Pro", port: 8100 }]);
    expect(wda["boundTo"]).toBe(BOOTED_UDID);
    expect(wda["reachable"]).toBe(false);
    expect(String(result.problems)).toContain("No WebDriverAgent runner belongs to appshot-iphone");

    const own = await harness.call("ios_simulator_diagnostics", { device: BOOTED_UDID });
    expect(String(own.problems)).not.toContain("belongs");
    expect((own.wda as Record<string, unknown>)["reachable"]).toBe(true);
  });

  it("still honours an explicit IOS_SIMULATOR_WDA_URL that lsof cannot attribute", async () => {
    const ports: string[] = [];
    const result = await (
      await connect(
        { IOS_SIMULATOR_WDA_URL: "http://127.0.0.1:9300" },
        {
          exec: machine([{ pid: 10, port: 8100, udid: BOOTED_UDID }]),
          fetch: recording(ports),
        },
      )
    ).call("ios_simulator_ui_tree", { device: SECOND_UDID });
    expect(result.isToolError).toBe(false);
    expect(new Set(ports)).toEqual(new Set(["9300"]));
  });
});

describe("diagnostics", () => {
  it("never throws, even when every command fails", async () => {
    const result = await (await connect({}, { exec: exploding })).call("ios_simulator_diagnostics");
    expect(result.isToolError).toBe(false);
    expect(result.ok).toBe(false);
    expect(String(result.nextSteps)).toContain("simctl list devices");
  });

  it("reports the two lanes separately, and counts rather than lists everything", async () => {
    const result = await (await connect({}, { fetch: refusing })).call("ios_simulator_diagnostics");
    expect(result.wda).toMatchObject({ reachable: false, port: 8100 });
    // A machine carries thirty-odd simulators; listing them all here cost more
    // context than the rest of the report put together.
    expect((result.simulators as unknown[]).length).toBeLessThanOrEqual(2);
    expect(result.counts).toMatchObject({ booted: 1 });
  });

  it("names the tool that starts the runner, not a shell command", async () => {
    const result = await (await connect({}, { fetch: refusing })).call("ios_simulator_diagnostics");
    // The reported failure: diagnostics diagnosed a dead runner perfectly and
    // then sent the reader out of the toolset to `npx … ios-simulator-wda run`,
    // which dies with the conversation. restart_wda spawns detached.
    expect(String(result.nextSteps)).toContain("ios_simulator_restart_wda");
    expect(String(result.nextSteps)).not.toContain("npx");
  });

  it("orders the boot before the runner, because the runner requires a booted one", async () => {
    const nothingBooted = DEVICES_JSON.replaceAll('"Booted"', '"Shutdown"');
    const result = await (
      await connect(
        {},
        { exec: execMock({ overrides: { "list devices": nothingBooted } }), fetch: refusing },
      )
    ).call("ios_simulator_diagnostics");
    const steps = result.nextSteps as string[];
    const boot = steps.findIndex((step) => step.includes("ios_simulator_power"));
    const runner = steps.findIndex((step) => step.includes("ios_simulator_restart_wda"));
    expect(boot).toBeGreaterThanOrEqual(0);
    expect(runner).toBeGreaterThan(boot);
    // Two independent bullets left the reader to discover the dependency by
    // hitting it; the runner step now says out loud that it comes second.
    expect(steps[runner]).toContain("once it is booted");
  });

  it("says a named simulator does not exist, even when nothing is booted", async () => {
    // Otherwise the only advice is "boot one", and booting a typo fails.
    const nothingBooted = DEVICES_JSON.replaceAll('"Booted"', '"Shutdown"');
    const exec = execMock({ overrides: { "list devices": nothingBooted } });
    const byHint = await (
      await connect({}, { exec })
    ).call("ios_simulator_diagnostics", { device: "iPhone Nope" });
    const byConfig = await (
      await connect({ IOS_SIMULATOR_ID: "iPhone Nope" }, { exec })
    ).call("ios_simulator_diagnostics");
    expect(String(byHint.problems)).toContain("iPhone Nope");
    expect(String(byConfig.problems)).toContain("iPhone Nope");
  });

  it("offers the shell recipe instead when the runner tool is not registered", async () => {
    const result = await (
      await connect({ IOS_SIMULATOR_ALLOW_WRITES: "0" }, { fetch: refusing })
    ).call("ios_simulator_diagnostics");
    expect(String(result.nextSteps)).toContain("wda.sh");
    expect(String(result.nextSteps)).not.toContain("ios_simulator_restart_wda");
  });

  it("counts the unavailable ones and says how to clear them", async () => {
    const result = await (await connect()).call("ios_simulator_diagnostics");
    expect((result.counts as { unavailable: number }).unavailable).toBeGreaterThan(0);
    expect(String(result.nextSteps)).toContain("delete unavailable");
  });
});
