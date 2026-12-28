import { CommandTimeoutError, type ExecImpl } from "@mgcrea/mcp-ios-core";
import { describe, expect, it, vi } from "vitest";

import { BOOTED_UDID, connect, DEVICES_JSON, execMock, type ExecCall } from "#test/helpers";

describe("what is listed per call", () => {
  it("reads the installed runtimes once, not on every tool call", async () => {
    // Every call resolves its simulator, and past the 2s list cache that ran
    // `list runtimes` as well as `list devices`. Runtimes change with an
    // Xcode install, as device types do, and those were already read once.
    const log: ExecCall[] = [];
    const harness = await connect({}, { exec: execMock({ log }) });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await harness.call("ios_simulator_list_apps", { device: BOOTED_UDID });
      vi.setSystemTime(Date.now() + 3000);
      await harness.call("ios_simulator_list_apps", { device: BOOTED_UDID });
    } finally {
      vi.useRealTimers();
    }
    const count = (verb: string): number =>
      log.filter((call) => call.args.join(" ").includes(verb)).length;
    expect(count("list devices")).toBe(2);
    expect(count("list runtimes")).toBe(1);
  });
});

describe("listing simulators", () => {
  it("leaves out the orphans nobody can use, and says how many it left out", async () => {
    const result = await (await connect()).call("ios_simulator_list");
    const rows = result.simulators as { available: boolean }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((sim) => sim.available !== false)).toBe(true);
    // Still answerable from here — the count and the fix stay in the result.
    expect(result.unavailable).toBeGreaterThan(0);
    expect(String(result.note)).toContain("include_unavailable");
  });

  it("brings them back, with the reason, when asked", async () => {
    const result = await (
      await connect()
    ).call("ios_simulator_list", {
      include_unavailable: true,
    });
    const rows = result.simulators as { available: boolean }[];
    expect(rows.some((sim) => sim.available === false)).toBe(true);
  });
});

describe("lifecycle", () => {
  it("will not erase without an explicit confirm", async () => {
    // The SDK rejects it against the schema, so the tool body never runs and
    // nothing reaches simctl — which is the guarantee worth asserting, rather
    // than the shape of the refusal.
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_erase", { device: BOOTED_UDID });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("confirm");
    expect(log.some((call) => call.args.includes("erase"))).toBe(false);
  });

  it("shuts a booted simulator down before erasing it, then boots it back", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_erase", { device: BOOTED_UDID, confirm: true });
    const order = log
      .map((call) => call.args[1])
      .filter((verb) => verb === "shutdown" || verb === "erase" || verb === "boot");
    expect(order).toEqual(["shutdown", "erase", "boot"]);
    expect(result.rebooted).toBe(true);
  });

  it("waits for the reboot after an erase to finish, as power does", async () => {
    // `simctl boot` returns long before the device is usable, and the next tool
    // would land on a half-booted simulator.
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_erase", { device: BOOTED_UDID, confirm: true, wait_ms: 5000 });
    const verbs = log.map((call) => call.args[1]);
    expect(verbs.indexOf("bootstatus")).toBeGreaterThan(verbs.indexOf("boot"));
    expect(result.warning).toBeUndefined();
  });

  it("says the reboot after an erase is unfinished when bootstatus outlives wait_ms", async () => {
    const base = execMock();
    const exec: ExecImpl = async (path, args, timeoutMs) => {
      if (args.includes("bootstatus")) {
        expect(timeoutMs).toBe(1500);
        throw new CommandTimeoutError(`${path} ${args.join(" ")}`, timeoutMs);
      }
      return base(path, args, timeoutMs);
    };
    const result = await (
      await connect({}, { exec })
    ).call("ios_simulator_erase", { device: BOOTED_UDID, confirm: true, wait_ms: 1500 });
    expect(result.isToolError).toBe(false);
    expect(result.erased).toBe(true);
    expect(String(result.warning)).toContain("Not finished booting after 1500ms");
  });

  it("boots without a window unless asked for one", async () => {
    const log: ExecCall[] = [];
    const shutDown = DEVICES_JSON.replace('"Booted"', '"Shutdown"');
    const result = await (
      await connect({}, { exec: execMock({ log, overrides: { "list devices": shutDown } }) })
    ).call("ios_simulator_power", { device: BOOTED_UDID, state: "booted" });
    expect(result.isToolError).toBe(false);
    expect(log.some((call) => call.args[1] === "boot")).toBe(true);
    expect(log.some((call) => call.path.endsWith("open"))).toBe(false);
  });

  it("opens DeviceHub when there is no Simulator.app, as on Xcode 27", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect(
        {},
        {
          exec: execMock({
            log,
            failures: {
              "-a Simulator": {
                stderr: "Unable to find application named 'Simulator'",
                exitCode: 1,
              },
            },
          }),
        },
      )
    ).call("ios_simulator_power", {
      device: BOOTED_UDID,
      state: "booted",
      open_window: true,
      wait_ms: 0,
    });
    expect(result.isToolError).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(log.some((call) => call.args.join(" ") === "-b com.apple.dt.Devices")).toBe(true);
    // Never a URL: a devices:// form DeviceHub did not recognise made it quit,
    // which shuts every booted simulator down.
    expect(log.some((call) => call.args.some((arg) => arg.startsWith("devices://")))).toBe(false);
    expect(String(result.note)).toContain("select");
  });

  it("reports a window that will not open as a warning, not a failed boot", async () => {
    const result = await (
      await connect(
        {},
        {
          exec: execMock({
            failures: {
              "-a Simulator": {
                stderr: "Unable to find application named 'Simulator'",
                exitCode: 1,
              },
              "com.apple.dt.Devices": { stderr: "Unable to find application", exitCode: 1 },
            },
          }),
        },
      )
    ).call("ios_simulator_power", {
      device: BOOTED_UDID,
      state: "booted",
      open_window: true,
      wait_ms: 0,
    });
    expect(result.isToolError).toBe(false);
    expect(result.state).toBe("Booted");
    expect(String(result.warning)).toContain("no window could be opened");
  });

  it("boots a simulator it has just shut down, rather than trusting the cached state", async () => {
    // simctl's state as of the last call: shut down by `shutdown`, up by `boot`.
    const log: ExecCall[] = [];
    const devices = (): string => {
      const verbs = log.map((call) => call.args[1]);
      if (verbs.lastIndexOf("shutdown") < verbs.lastIndexOf("boot")) return DEVICES_JSON;
      if (!verbs.includes("shutdown")) return DEVICES_JSON;
      const parsed = JSON.parse(DEVICES_JSON) as {
        devices: Record<string, { udid: string; state: string }[]>;
      };
      for (const sim of Object.values(parsed.devices).flat()) {
        if (sim.udid === BOOTED_UDID) sim.state = "Shutdown";
      }
      return JSON.stringify(parsed);
    };
    const harness = await connect(
      {},
      { exec: execMock({ log, overrides: { "list devices": devices } }) },
    );
    await harness.call("ios_simulator_power", { device: BOOTED_UDID, state: "shutdown" });
    const result = await harness.call("ios_simulator_power", {
      device: BOOTED_UDID,
      state: "booted",
      open_window: false,
      wait_ms: 5000,
    });
    expect(log.some((call) => call.args[1] === "boot")).toBe(true);
    expect(result.alreadyThere).toBeUndefined();
    // The wait reads the device list alone; runtimes cannot change under it.
    expect(result.state).toBe("Booted");
    expect(result.warning).toBeUndefined();
    const afterBoot = log.slice(log.findIndex((call) => call.args[1] === "boot"));
    expect(afterBoot.some((call) => call.args.join(" ").includes("list runtimes"))).toBe(false);
    // Readiness is what bootstatus reports: measured on iOS 27.0, `list` says
    // "Booted" 0.4s in, and the system is ready 17s later.
    const status = afterBoot.find((call) => call.args[1] === "bootstatus");
    expect(status?.args).toEqual(["simctl", "bootstatus", BOOTED_UDID]);
  });

  it("says the boot is unfinished when bootstatus outlives wait_ms", async () => {
    const shutDown = DEVICES_JSON.replace('"Booted"', '"Shutdown"');
    const base = execMock({ overrides: { "list devices": shutDown } });
    const exec: ExecImpl = async (path, args, timeoutMs) => {
      if (args.includes("bootstatus")) {
        expect(timeoutMs).toBe(1500);
        throw new CommandTimeoutError(`${path} ${args.join(" ")}`, timeoutMs);
      }
      return base(path, args, timeoutMs);
    };
    const result = await (
      await connect({}, { exec })
    ).call("ios_simulator_power", {
      device: BOOTED_UDID,
      state: "booted",
      open_window: false,
      wait_ms: 1500,
    });
    expect(result.isToolError).toBe(false);
    expect(String(result.warning)).toContain("Not finished booting after 1500ms");
  });

  it("shuts down a simulator that is still booting, rather than calling it off", async () => {
    const log: ExecCall[] = [];
    const booting = DEVICES_JSON.replace('"Booted"', '"Booting"');
    const result = await (
      await connect({}, { exec: execMock({ log, overrides: { "list devices": booting } }) })
    ).call("ios_simulator_power", { device: BOOTED_UDID, state: "shutdown" });
    expect(log.some((call) => call.args[1] === "shutdown")).toBe(true);
    expect(result.alreadyThere).toBeUndefined();
  });

  it("does not boot a simulator implicitly, however unambiguous the target", async () => {
    const log: ExecCall[] = [];
    await (
      await connect({}, { exec: execMock({ log }) })
    ).call("ios_simulator_list_apps", {
      device: "appshot-iphone",
    });
    expect(log.some((call) => call.args.includes("boot"))).toBe(false);
  });
});
