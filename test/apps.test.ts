import { appendFile, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  BOOTED_UDID,
  connect,
  DEVICES_JSON,
  execMock,
  scratchDir,
  type ExecCall,
} from "#test/helpers";

describe("apps", () => {
  it("converts the NeXTSTEP plist listapps returns, and keeps only your apps", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_list_apps");
    expect(result.apps).toHaveLength(1);
    expect(result.apps[0]).toMatchObject({ bundleId: "io.mgcrea.Canopy", version: "1.4.0" });
    // The hop that makes it work: simctl's plist is written out and handed to
    // plutil by path, because ExecImpl has no stdin.
    expect(log.some((call) => call.path.endsWith("plutil"))).toBe(true);
  });

  it("reports the data container as an ordinary path, since there is nothing to copy", async () => {
    const result = await (await connect()).call("ios_simulator_list_apps");
    expect(String(result.apps[0].dataContainer)).toMatch(/^\/Users\//);
  });

  it("includes Apple's own apps only when asked", async () => {
    const result = await (await connect()).call("ios_simulator_list_apps", { include_all: true });
    expect(result.apps).toHaveLength(2);
  });

  it("refuses a relative install path before shelling out", async () => {
    const result = await (await connect()).call("ios_simulator_install", { path: "Foo.app" });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("absolute");
  });

  it("applies IOS_SIMULATOR_LAUNCH_ARGS when the call passes none", async () => {
    const harness = await connect({ IOS_SIMULATOR_LAUNCH_ARGS: "-DemoMode -NoCloud" });
    const result = await harness.call("ios_simulator_launch", { bundle_id: "io.mgcrea.Canopy" });
    expect(result.arguments).toEqual(["-DemoMode", "-NoCloud"]);
    expect(result.argumentsFrom).toBe("IOS_SIMULATOR_LAUNCH_ARGS");
  });

  it("replaces a running copy by default, via the real simctl flag", async () => {
    const log: ExecCall[] = [];
    await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_launch", {
      bundle_id: "io.mgcrea.Canopy",
    });
    const launch = log.find((call) => call.args.includes("launch"));
    expect(launch?.args).toContain("--terminate-running-process");
  });
});

describe("log capture", () => {
  const BOOTED_DATA =
    "/Users/example/Library/Developer/CoreSimulator/Devices/C4AB4BE0-C0BC-436C-8C03-8F87330DFFA5/data";

  it("sets OS_ACTIVITY_DT_MODE through simctl's SIMCTL_CHILD_ prefix, with no shell", async () => {
    const log: ExecCall[] = [];
    const harness = await connect({}, { exec: execMock({ log }) });
    const result = await harness.call("ios_simulator_launch", {
      bundle_id: "io.mgcrea.Canopy",
      capture_logs: true,
    });
    expect(result.isToolError).toBe(false);
    const launch = log.find((call) => call.args.includes("launch"));
    // `env` puts the variable in simctl's own environment, which is the only
    // place simctl reads a child's environment from.
    expect(launch?.path).toBe("/usr/bin/env");
    expect(launch?.args.slice(0, 4)).toEqual([
      "SIMCTL_CHILD_OS_ACTIVITY_DT_MODE=YES",
      "/usr/bin/xcrun",
      "simctl",
      "launch",
    ]);
    // One file for both streams, so one cursor follows print, stderr and Logger.
    const out = launch?.args.find((arg) => arg.startsWith("--stdout="))?.slice(9);
    const err = launch?.args.find((arg) => arg.startsWith("--stderr="))?.slice(9);
    expect(out).toBe(err);
    expect(result).toMatchObject({ pid: 4242, capturingLogs: true, log: out });
  });

  it("leaves a plain launch on xcrun with separate files, as before", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_launch", { bundle_id: "io.mgcrea.Canopy" });
    const launch = log.find((call) => call.args.includes("launch"));
    expect(launch?.path).toBe("/usr/bin/xcrun");
    expect(launch?.args.join(" ")).not.toContain("SIMCTL_CHILD_");
    expect(result.logs.stdout).toMatch(/io\.mgcrea\.Canopy\.out\.log$/);
    expect(result.warning).toBeUndefined();
  });

  it("reports where the simulator really wrote a /tmp log: inside its own data root", async () => {
    // Measured on an iOS 27.0 runtime: --stdout=/tmp/x landed at
    // <dataPath>/tmp/x, and the path as given never existed.
    const root = scratchDir();
    const devices = DEVICES_JSON.replace(BOOTED_DATA, root);
    const harness = await connect(
      { IOS_SIMULATOR_OUTPUT_DIR: "/private/tmp/mcp-sim-remap" },
      { exec: execMock({ simulatorRoot: root, overrides: { "list devices": devices } }) },
    );
    const result = await harness.call("ios_simulator_launch", {
      bundle_id: "io.mgcrea.Canopy",
      capture_logs: true,
    });
    expect(String(result.log).startsWith(`${root}/tmp/mcp-sim-remap/logs/`)).toBe(true);
    expect(result.warning).toBeUndefined();
  });

  it("says so, rather than returning a path that does not exist, when the file is nowhere", async () => {
    // Written under a root that is not the simulator's dataPath, so neither
    // place the server looks has it.
    const harness = await connect({}, { exec: execMock({ simulatorRoot: scratchDir() }) });
    const result = await harness.call("ios_simulator_launch", {
      bundle_id: "io.mgcrea.Canopy",
      capture_logs: true,
    });
    expect(String(result.warning)).toContain("IOS_SIMULATOR_OUTPUT_DIR");
  }, 10_000);

  it("refuses to read with no capture, and names the flag that starts one", async () => {
    const result = await (await connect()).call("ios_simulator_read_logs");
    expect(result.isToolError).toBe(true);
    expect(String(result.remedy)).toContain("capture_logs");
  });

  it("reads, follows with a cursor, and finishes the last line once the app exits", async () => {
    let alive = true;
    const harness = await connect({}, { processAlive: () => alive });
    const launched = await harness.call("ios_simulator_launch", {
      bundle_id: "io.mgcrea.Canopy",
      capture_logs: true,
    });
    const path = String(launched.log);
    await appendFile(
      path,
      "stdout line 1\n" +
        "2026-10-08 23:27:10.165920+0200 Canopy[92138:106729888] [probe] oslog line 1\n" +
        "half a li",
    );

    const first = await harness.call("ios_simulator_read_logs");
    expect(first).toMatchObject({ capturing: true, pid: 4242, matched: 2, omitted: 0, path });
    // The unified-log prefix is cut to the time, and the unfinished line waits.
    expect(first.lines).toEqual(["stdout line 1", "23:27:10.165 [probe] oslog line 1"]);

    await appendFile(path, "ne\nFatal error: boom\n");
    const second = await harness.call("ios_simulator_read_logs", { cursor: first.next });
    expect(second.lines).toEqual(["half a line", "Fatal error: boom"]);

    await appendFile(path, "no newline at exit");
    alive = false;
    const last = await harness.call("ios_simulator_read_logs", {
      bundle_id: "io.mgcrea.Canopy",
      cursor: second.next,
    });
    expect(last).toMatchObject({ capturing: false, lines: ["no newline at exit"] });
  });

  it("filters before limiting, and counts what it left out", async () => {
    const harness = await connect();
    const launched = await harness.call("ios_simulator_launch", {
      bundle_id: "io.mgcrea.Canopy",
      capture_logs: true,
    });
    await writeFile(
      String(launched.log),
      Array.from({ length: 50 }, (_, i) => `${i % 5 === 0 ? "error" : "info"} ${i}`).join("\n") +
        "\n",
    );
    const result = await harness.call("ios_simulator_read_logs", { filter: "^error", limit: 3 });
    expect(result).toMatchObject({
      matched: 10,
      omitted: 7,
      lines: ["error 35", "error 40", "error 45"],
    });
    const bad = await harness.call("ios_simulator_read_logs", { filter: "([" });
    expect(bad.isToolError).toBe(true);
  });

  it("is not registered when writes are off, since nothing could start a capture", async () => {
    const names = await (await connect({ IOS_SIMULATOR_ALLOW_WRITES: "0" })).toolNames();
    expect(names).not.toContain("ios_simulator_read_logs");
  });
});

describe("uninstall", () => {
  it("will not run without an explicit confirm", async () => {
    const log: ExecCall[] = [];
    const harness = await connect({}, { exec: execMock({ log }) });
    const result = await harness.call("ios_simulator_uninstall", { bundle_id: "io.mgcrea.Canopy" });
    expect(result.isToolError).toBe(true);
    expect(log.some((call) => call.args.includes("uninstall"))).toBe(false);
  });

  it("calls simctl uninstall with one concrete UDID", async () => {
    const log: ExecCall[] = [];
    const harness = await connect({}, { exec: execMock({ log }) });
    const result = await harness.call("ios_simulator_uninstall", {
      bundle_id: "io.mgcrea.Canopy",
      confirm: true,
    });
    expect(result).toMatchObject({ isToolError: false, uninstalled: "io.mgcrea.Canopy" });
    const call = log.find((c) => c.args.includes("uninstall"));
    expect(call?.args).toEqual(["simctl", "uninstall", BOOTED_UDID, "io.mgcrea.Canopy"]);
  });

  it("is marked destructive, so a host asks before it runs", async () => {
    const tool = (await (await connect()).tools()).find(
      (t) => t.name === "ios_simulator_uninstall",
    );
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });
});

describe("staging the environment", () => {
  it("maps each knob onto the right simctl call and reads the state back", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_set_environment", {
      appearance: "dark",
      status_bar: { time: "9:41", battery_level: 100 },
    });
    const argv = log.map((call) => call.args.join(" "));
    expect(argv.some((a) => a.includes("ui") && a.includes("appearance dark"))).toBe(true);
    expect(argv.some((a) => a.includes("status_bar") && a.includes("--time 9:41"))).toBe(true);
    // Read back rather than echoed: `simctl ui` answers `unsupported` on a
    // runtime too old for a setting, and echoing the request would hide it.
    expect(result.state).toMatchObject({ appearance: "light" });
  });

  it("seeds the photo library, which is the way around the missing camera", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_add_media", {
      paths: ["/fixtures/monstera.jpg", "/fixtures/clip.mov"],
    });
    expect(result.isToolError).toBe(false);
    // `addmedia` is variadic and takes plain argv, so unlike `push` there is no
    // temp file in the middle.
    const argv = log.map((call) => call.args.join(" "));
    expect(
      argv.some(
        (a) =>
          a.includes("addmedia") &&
          a.includes("/fixtures/monstera.jpg") &&
          a.includes("/fixtures/clip.mov"),
      ),
    ).toBe(true);
  });

  it("refuses a relative media path, which simctl answers unhelpfully", async () => {
    // simctl says "No such file or directory", which reads like a typo in the
    // filename rather than a statement about the working directory.
    const result = await (
      await connect()
    ).call("ios_simulator_add_media", {
      paths: ["./monstera.jpg"],
    });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("absolute");
  });

  it("refuses a status_bar with no fields rather than calling simctl with none", async () => {
    const result = await (
      await connect()
    ).call("ios_simulator_set_environment", {
      status_bar: {},
    });
    expect(result.isToolError).toBe(true);
  });

  it("refuses a bad field before applying any of the others", async () => {
    const log: ExecCall[] = [];
    const harness = await connect({}, { exec: execMock({ log }) });
    const emptyBar = await harness.call("ios_simulator_set_environment", {
      appearance: "dark",
      status_bar: {},
    });
    const noBundle = await harness.call("ios_simulator_set_environment", {
      appearance: "dark",
      permission: { action: "grant", service: "photos" },
    });
    expect(emptyBar.isToolError).toBe(true);
    expect(noBundle.isToolError).toBe(true);
    expect(log.some((call) => call.args.includes("dark"))).toBe(false);
  });

  it("wants a bundle id for grant, but not for reset", async () => {
    const harness = await connect();
    const denied = await harness.call("ios_simulator_set_environment", {
      permission: { action: "grant", service: "photos" },
    });
    expect(denied.isToolError).toBe(true);
    const reset = await harness.call("ios_simulator_set_environment", {
      permission: { action: "reset", service: "all" },
    });
    expect(reset.isToolError).toBe(false);
  });

  it("refuses a push with no aps key, and one over the APNs cap", async () => {
    const harness = await connect();
    const noAps = await harness.call("ios_simulator_push", {
      bundle_id: "io.mgcrea.Canopy",
      payload: { title: "hi" },
    });
    expect(String(noAps.error)).toContain("aps");

    const huge = await harness.call("ios_simulator_push", {
      bundle_id: "io.mgcrea.Canopy",
      payload: { aps: { alert: "x".repeat(5000) } },
    });
    expect(String(huge.error)).toContain("4096");
  });
});
