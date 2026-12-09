import { CommandError, type ExecImpl } from "@mgcrea/mcp-ios-core";
import { describe, expect, it } from "vitest";

import { pngDimensions, readScreenProfile, toDisplayInfo } from "#/client/display";
import { BOOTED_UDID, connect, execMock, refusing, TINY_PNG, type ExecCall } from "#test/helpers";

describe("resolving which simulator", () => {
  it("uses the only booted one when nothing is named", async () => {
    const result = await (await connect()).call("ios_simulator_diagnostics");
    expect(result.target).toMatchObject({ udid: BOOTED_UDID, state: "Booted" });
  });

  it("refuses `all`, which simctl reads as every simulator", async () => {
    // `simctl erase all` wipes the machine. A hint is a string from a model, so
    // this is refused in the resolver and again in the adapter.
    const log: ExecCall[] = [];
    const harness = await connect({}, { exec: execMock({ log }) });
    const result = await harness.call("ios_simulator_erase", { device: "all", confirm: true });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("*every* simulator");
    expect(log.some((call) => call.args.includes("erase"))).toBe(false);
  });

  it("refuses `unavailable` for the same reason", async () => {
    const result = await (
      await connect()
    ).call("ios_simulator_list_apps", {
      device: "unavailable",
    });
    expect(result.isToolError).toBe(true);
  });

  it("refuses a simulator whose runtime is missing, rather than letting simctl abort", async () => {
    // `simctl io` against one of these does not fail — it raises an uncaught
    // NSInternalInconsistencyException and dies with a thirty-line stack trace.
    const result = await (
      await connect()
    ).call("ios_simulator_screenshot", {
      device: "D5B862C3-17FC-4564-B1A9-CB314309519E",
    });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("unavailable");
    expect(String(result.remedy)).toContain("delete unavailable");
  });

  it("names the simulator and the exact call to fix it when it is shut down", async () => {
    const result = await (
      await connect()
    ).call("ios_simulator_list_apps", {
      device: "appshot-iphone",
    });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("shut down");
    expect(String(result.remedy)).toContain("ios_simulator_power");
  });

  it("gives a power call that boots that simulator when made exactly as written", async () => {
    const log: ExecCall[] = [];
    const harness = await connect({}, { exec: execMock({ log }) });
    const refused = await harness.call("ios_simulator_list_apps", { device: "appshot-iphone" });
    const suggested = /ios_simulator_power (\{[^}]*\})/.exec(String(refused.remedy))?.[1];
    expect(suggested).toBeDefined();
    const args = JSON.parse(suggested as string) as Record<string, unknown>;
    // Another simulator is booted, so a dropped target would silently resolve to it.
    await harness.call("ios_simulator_power", { ...args, open_window: false, wait_ms: 0 });
    const boot = log.find((call) => call.args[1] === "boot");
    expect(boot?.args).toEqual(["simctl", "boot", "C0386ADB-0B1D-4FD1-AF22-D2AB6A142901"]);
  });

  it("says what exists when the name matches nothing", async () => {
    const result = await (await connect()).call("ios_simulator_screenshot", { device: "Pixel 9" });
    expect(result.isToolError).toBe(true);
    expect(String(result.remedy)).toContain("ios_simulator_list");
  });
});

describe("the screen", () => {
  it("screenshots through simctl, with no WebDriverAgent involved at all", async () => {
    // The claim this server is built on. A refusing WDA must not stop it.
    const harness = await connect({}, { fetch: refusing });
    const result = await harness.call("ios_simulator_screenshot");
    expect(result.isToolError).toBe(false);
    expect(result.hasImage).toBe(true);
    expect(result.coordinateSpace).toBe("points");
  });

  it("passes a real path to simctl, never the documented `-`", async () => {
    // `simctl io … screenshot -` writes a file called `-` into the working
    // directory and leaves stdout empty. Measured on Xcode 26.6.
    const log: ExecCall[] = [];
    await (await connect({}, { exec: execMock({ log }) })).call("ios_simulator_screenshot");
    const io = log.find((call) => call.args.includes("screenshot"));
    expect(io).toBeDefined();
    expect(io?.args.at(-1)).toMatch(/\.png$/);
    expect(io?.args).not.toContain("-");
  });

  // The iPhone Duo simulator (iOS 27.1 runtime) has two displays, and a bare
  // `io <udid> screenshot` refuses to pick one. Measured on Xcode 27.2, closed
  // Duo: exit 22 with this stderr; `--display=primary` then captures the
  // 1398×2034 outer display, which is also the one WebDriverAgent addresses
  // when no `currentDisplayId` is set — so screenshot and tap coordinates stay
  // in one space.
  const DUO_STDERR = [
    "An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=22):",
    "Cannot choose between 2 displays. Specify one with --display:",
    "    --display=3  LCD-1 (primary-1) 2007x2853",
    "    --display=1  LCD (primary) 1398x2034",
    "Invalid argument",
  ].join("\n");

  const twoDisplays = (log: ExecCall[], stderr = DUO_STDERR): ExecImpl => {
    const inner = execMock({ log });
    return async (path, args, timeoutMs) => {
      if (args.includes("screenshot") && !args.some((arg) => arg.startsWith("--display="))) {
        log.push({ path, args });
        throw new CommandError(`\`simctl io\` failed: ${stderr}`, {
          command: `${path} ${args.join(" ")}`,
          exitCode: 22,
          details: stderr,
        });
      }
      return inner(path, args, timeoutMs);
    };
  };

  it("screenshots a two-display simulator by retrying on its primary display", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: twoDisplays(log) })
    ).call("ios_simulator_screenshot");
    expect(result.isToolError).toBe(false);
    expect(result.hasImage).toBe(true);
    const shots = log.filter((call) => call.args.includes("screenshot"));
    expect(shots).toHaveLength(2);
    expect(shots[1]?.args).toContain("--display=primary");
  });

  it("leaves a single-display simulator's capture exactly as it was", async () => {
    // No `--display` at all: Xcode 26.6 is untouched, and so is every
    // simulator that was never ambiguous.
    const log: ExecCall[] = [];
    await (await connect({}, { exec: execMock({ log }) })).call("ios_simulator_screenshot");
    const shots = log.filter((call) => call.args.includes("screenshot"));
    expect(shots).toHaveLength(1);
    expect(shots[0]?.args.some((arg) => arg.startsWith("--display="))).toBe(false);
  });

  it("does not retry a screenshot that failed for any other reason", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: twoDisplays(log, "Unable to find device") })
    ).call("ios_simulator_screenshot");
    expect(result.isToolError).toBe(true);
    expect(log.filter((call) => call.args.includes("screenshot"))).toHaveLength(1);
  });

  it("reads the tree through WebDriverAgent and flattens it", async () => {
    const result = await (await connect()).call("ios_simulator_ui_tree");
    expect(result.isToolError).toBe(false);
    expect(result.coordinateSpace).toBe("points");
  });

  it("says the runner is not up, and that screenshots still work, when WDA is down", async () => {
    const result = await (await connect({}, { fetch: refusing })).call("ios_simulator_ui_tree");
    expect(result.isToolError).toBe(true);
    // The fix for the reported failure: a remedy that names this server's own
    // tool, not a shell command. The runner tool spawns detached, so it is
    // strictly better than the npx form a caller was previously sent to.
    expect(String(result.remedy)).toContain("ios_simulator_restart_wda");
    expect(String(result.remedy)).not.toContain("npx");
    expect(String(result.remedy)).toContain("screenshots go through simctl");
  });

  it("falls back to the shell recipe when the runner tool is not registered", async () => {
    // With writes off `ios_simulator_restart_wda` does not exist, and naming it
    // would be the same mistake pointed the other way.
    const result = await (
      await connect({ IOS_SIMULATOR_ALLOW_WRITES: "0" }, { fetch: refusing })
    ).call("ios_simulator_ui_tree");
    expect(result.isToolError).toBe(true);
    expect(String(result.remedy)).toContain("wda.sh");
    expect(String(result.remedy)).not.toContain("ios_simulator_restart_wda");
  });
});

describe("geometry", () => {
  it("reads pixels from the capture and the scale from the device profile", () => {
    const display = toDisplayInfo(
      { mainScreenWidth: 1206, mainScreenHeight: 2622, mainScreenScale: 3 },
      { width: 1206, height: 2622 },
    );
    expect(display).toMatchObject({
      pixelWidth: 1206,
      pointWidth: 402,
      pointHeight: 874,
      pointScale: 3,
      orientation: "portrait",
    });
  });

  it("lets the capture win over the profile, since a booted screen can be resized", () => {
    // `simctl io … screenConfig geometry` changes a running simulator's screen.
    // Trusting the profile there would put every tap in the wrong space.
    const display = toDisplayInfo(
      { mainScreenWidth: 1206, mainScreenHeight: 2622, mainScreenScale: 3 },
      { width: 2622, height: 1206 },
    );
    expect(display.pixelWidth).toBe(2622);
    expect(display.orientation).toBe("landscape");
  });

  it("refuses to guess a scale it could not read, rather than reporting pixels as points", () => {
    // A scale of 1 on a 3x screen puts every tap three times too far out.
    expect(() => toDisplayInfo({}, { width: 1206, height: 2622 })).toThrow(/scale/);
  });

  it("reads the profile again after a failed read, rather than caching the failure", async () => {
    // One transient plutil failure must not pin the device type at scale 1
    // for the life of the server: every tap would land 3x off.
    const base = execMock();
    let failures = 1;
    const exec: ExecImpl = async (path, args, timeoutMs) => {
      if (path.endsWith("plutil") && String(args[args.length - 1]).endsWith(".plist")) {
        if (failures > 0) {
          failures -= 1;
          throw new Error("plutil: transient failure");
        }
      }
      return base(path, args, timeoutMs);
    };
    const { client } = await connect({}, { exec });
    const target = await client.resolveTarget(BOOTED_UDID);
    await client.display(target, TINY_PNG).catch(() => undefined);
    expect((await client.display(target, TINY_PNG)).pointScale).toBe(3);
  });

  it("reports orientation as unknown rather than guessing when nothing was captured", () => {
    const display = toDisplayInfo({
      mainScreenWidth: 1206,
      mainScreenHeight: 2622,
      mainScreenScale: 3,
    });
    expect(display.orientation).toBe("unknown");
  });

  it("falls back to capabilities.plist, where Xcode 27 moved the geometry", async () => {
    // Xcode 27's profile.plist has no mainScreen* key for any device type, and
    // trusting the silence would default the scale to 1 and label pixels as points.
    const reads: string[] = [];
    const exec: ExecImpl = async (_path, args) => {
      const file = args.at(-1) as string;
      reads.push(file);
      if (file.endsWith("profile.plist"))
        return { stdout: '{"modelIdentifier":"iPhone19,2"}', stderr: "" };
      return {
        stdout: JSON.stringify({
          capabilities: {
            ScreenDimensionsCapability: {
              "main-screen-width": 1206,
              "main-screen-height": 2622,
              "main-screen-scale": 3,
            },
          },
        }),
        stderr: "",
      };
    };
    const profile = await readScreenProfile(
      {
        identifier: "x",
        name: "iPhone 18 Pro",
        bundlePath: "/DeviceTypes/iPhone 18 Pro.simdevicetype",
      },
      { plutilPath: "/usr/bin/plutil", exec, timeoutMs: 1000 },
    );
    expect(profile).toEqual({ mainScreenWidth: 1206, mainScreenHeight: 2622, mainScreenScale: 3 });
    expect(reads.at(-1)).toMatch(/capabilities\.plist$/);
  });

  it("does not read capabilities.plist when the profile already has the scale", async () => {
    const reads: string[] = [];
    const exec: ExecImpl = async (_path, args) => {
      reads.push(args.at(-1) as string);
      return {
        stdout: '{"mainScreenWidth":1206,"mainScreenHeight":2622,"mainScreenScale":3}',
        stderr: "",
      };
    };
    await readScreenProfile(
      {
        identifier: "x",
        name: "iPhone 17 Pro",
        bundlePath: "/DeviceTypes/iPhone 17 Pro.simdevicetype",
      },
      { plutilPath: "/usr/bin/plutil", exec, timeoutMs: 1000 },
    );
    expect(reads).toHaveLength(1);
  });

  it("reads a PNG's dimensions out of its header", () => {
    expect(pngDimensions(Buffer.from(TINY_PNG, "base64"))).toEqual({ width: 1, height: 1 });
    expect(pngDimensions(Buffer.from("not a png"))).toBeUndefined();
  });
});
