import { chmodSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  BOOTED_UDID,
  connect,
  DEVICES_JSON,
  execMock,
  overridesFor,
  setOverrides,
  type ExecCall,
} from "#test/helpers";

type Row = { udid: string; name: string; slim?: unknown; preferred?: unknown };

const SLIM = { "com.apple.assetsd": true, "com.apple.weatherd": true, "com.apple.apsd": false };
const nothingBooted = DEVICES_JSON.replaceAll('"Booted"', '"Shutdown"');

/** A usable simulator that is not the booted one. */
const OTHER = Object.values(
  (
    JSON.parse(DEVICES_JSON) as {
      devices: Record<string, { udid: string; name: string; isAvailable?: boolean }[]>;
    }
  ).devices,
)
  .flat()
  .find((sim) => sim.isAvailable !== false && sim.udid !== BOOTED_UDID) as {
  udid: string;
  name: string;
};

const noneBooted = () => execMock({ overrides: { "list devices": nothingBooted } });

const about = (lines: unknown, text: string) =>
  (lines as string[]).filter((line) => line.startsWith(text));

describe("slim simulators", () => {
  it("marks the slim one in the list and leaves the stock ones alone", async () => {
    const harness = await connect({}, { overridesDir: overridesFor(BOOTED_UDID, SLIM) });
    const rows = (await harness.call("ios_simulator_list")).simulators as Row[];
    expect(rows.filter((row) => row.slim !== undefined).map((row) => row.udid)).toEqual([
      BOOTED_UDID,
    ]);
    expect(rows.find((row) => row.udid === BOOTED_UDID)?.slim).toBe(true);
  });

  it("reads a file whose every override is off as stock, since CoreSimulator writes those", async () => {
    const overridesDir = overridesFor(BOOTED_UDID, { "com.apple.assetsd": false });
    const rows = (await (await connect({}, { overridesDir })).call("ios_simulator_list"))
      .simulators as Row[];
    expect(rows.some((row) => row.slim !== undefined)).toBe(false);
  });

  it("says unknown, not stock, when the overrides cannot be read", async () => {
    const exec = execMock({ failures: { "disabled.plist": { stderr: "bad plist", exitCode: 1 } } });
    const overridesDir = overridesFor(BOOTED_UDID, SLIM);
    const rows = (await (await connect({}, { exec, overridesDir })).call("ios_simulator_list"))
      .simulators as Row[];
    expect(rows.find((row) => row.udid === BOOTED_UDID)?.slim).toBe("unknown");
  });

  it("says unknown when the overrides are not a dictionary", async () => {
    const exec = execMock({ overrides: { "disabled.plist": "[]" } });
    const overridesDir = overridesFor(BOOTED_UDID, SLIM);
    const rows = (await (await connect({}, { exec, overridesDir })).call("ios_simulator_list"))
      .simulators as Row[];
    expect(rows.find((row) => row.udid === BOOTED_UDID)?.slim).toBe("unknown");
  });

  it("says unknown when the overrides cannot even be looked for", async () => {
    const overridesDir = overridesFor(BOOTED_UDID, SLIM);
    const device = join(overridesDir, `com.apple.CoreSimulator.SimDevice.${BOOTED_UDID}`);
    chmodSync(device, 0o000);
    try {
      const rows = (await (await connect({}, { overridesDir })).call("ios_simulator_list"))
        .simulators as Row[];
      expect(rows.find((row) => row.udid === BOOTED_UDID)?.slim).toBe("unknown");
    } finally {
      chmodSync(device, 0o700);
    }
  });

  it("warns once a simulator it saw slim is stock, and not before", async () => {
    const overridesDir = overridesFor(BOOTED_UDID, SLIM);
    const harness = await connect({}, { overridesDir });
    const before = await harness.call("ios_simulator_diagnostics");
    expect(String(before.nextSteps)).not.toContain("simslim on");
    expect((before.simulators as Row[])[0]?.slim).toBe(true);

    setOverrides(overridesDir, BOOTED_UDID, { "com.apple.assetsd": false });
    const after = await harness.call("ios_simulator_diagnostics");
    expect(String(after.nextSteps)).toContain(`simslim on ${BOOTED_UDID}`);
    // Advice about memory: the simulator itself is fine.
    expect(after.ok).toBe(before.ok);
  });
});

describe("adding media to a slim simulator", () => {
  const failures = {
    addmedia: { stderr: "error [PHPhotosErrorDomain] 3301", exitCode: 1 },
  };
  const paths = ["/fixtures/monstera.jpg"];

  it("names the switched-off photo library and the command that brings it back", async () => {
    const result = await (
      await connect(
        {},
        { exec: execMock({ failures }), overridesDir: overridesFor(BOOTED_UDID, SLIM) },
      )
    ).call("ios_simulator_add_media", { paths });
    expect(result.isToolError).toBe(true);
    expect(String(result.remedy)).toContain(`simslim enable ${BOOTED_UDID} photos`);
    expect(JSON.stringify(result)).toContain("3301");
  });

  it("keeps the real reason when the failure has nothing to do with Photos", async () => {
    const overridesDir = overridesFor(BOOTED_UDID, SLIM);
    // Refused by this server before simctl runs, with a remedy of its own.
    const badPath = await (
      await connect({}, { overridesDir })
    ).call("ios_simulator_add_media", { paths: ["/fixtures/Tom & Ann.jpg"] });
    expect(badPath.isToolError).toBe(true);
    const missing = await (
      await connect(
        {},
        {
          exec: execMock({
            failures: { addmedia: { stderr: "No such file or directory", exitCode: 1 } },
          }),
          overridesDir,
        },
      )
    ).call("ios_simulator_add_media", { paths });
    expect(missing.isToolError).toBe(true);
    for (const result of [badPath, missing]) {
      expect(JSON.stringify(result)).not.toContain("simslim");
    }
  });

  it("leaves a failure alone when the photo library is on", async () => {
    const overridesDir = overridesFor(BOOTED_UDID, { ...SLIM, "com.apple.assetsd": false });
    const result = await (
      await connect({}, { exec: execMock({ failures }), overridesDir })
    ).call("ios_simulator_add_media", { paths });
    expect(result.isToolError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("simslim");
  });

  it("tries first: services started on demand are listed as disabled and still work", async () => {
    const log: ExecCall[] = [];
    const result = await (
      await connect({}, { exec: execMock({ log }), overridesDir: overridesFor(BOOTED_UDID, SLIM) })
    ).call("ios_simulator_add_media", { paths });
    expect(result.isToolError).toBe(false);
    expect(log.some((call) => call.args.includes("addmedia"))).toBe(true);
  });
});

describe("the preferred simulator", () => {
  it("is what to boot when nothing is, by name or UDID, and is never booted for you", async () => {
    for (const IOS_SIMULATOR_PREFERRED of [OTHER.udid.toLowerCase(), OTHER.name]) {
      const log: ExecCall[] = [];
      const harness = await connect(
        { IOS_SIMULATOR_PREFERRED },
        { exec: execMock({ log, overrides: { "list devices": nothingBooted } }) },
      );
      const result = await harness.call("ios_simulator_screenshot");
      expect(result.isToolError).toBe(true);
      expect(String(result.remedy)).toContain(`{"device":"${OTHER.udid}","state":"booted"}`);
      const report = await harness.call("ios_simulator_diagnostics");
      expect((report.nextSteps as string[])[0]).toContain(OTHER.udid);
      expect((report.simulators as Row[]).map((row) => [row.udid, row.preferred])).toEqual([
        [OTHER.udid, true],
      ]);
      expect(log.some((call) => call.args[1] === "boot")).toBe(false);
    }
  });

  it("gives way to a simulator the call or IOS_SIMULATOR_ID names", async () => {
    // Booting the preferred one would leave restart_wda resolving to the other.
    const byCall = await (
      await connect({ IOS_SIMULATOR_PREFERRED: OTHER.udid }, { exec: noneBooted() })
    ).call("ios_simulator_diagnostics", { device: BOOTED_UDID });
    const byConfig = await (
      await connect(
        { IOS_SIMULATOR_PREFERRED: OTHER.udid, IOS_SIMULATOR_ID: BOOTED_UDID },
        { exec: noneBooted() },
      )
    ).call("ios_simulator_diagnostics");
    for (const report of [byCall, byConfig]) {
      const boot = (report.nextSteps as string[]).filter((step) => step.startsWith("Boot "));
      expect(boot).toHaveLength(1);
      expect(boot[0]).toContain(`{"device":"${BOOTED_UDID}","state":"booted"}`);
    }
  });

  it("reports once that nothing is booted when IOS_SIMULATOR_ID is `booted`", async () => {
    const report = await (
      await connect({ IOS_SIMULATOR_ID: "booted" }, { exec: noneBooted() })
    ).call("ios_simulator_diagnostics");
    expect(about(report.problems, "No simulator is booted")).toHaveLength(1);
    expect(about(report.nextSteps, "Boot ")).toHaveLength(1);
  });

  it("names a shell command, not the power tool, when writes are off", async () => {
    const harness = await connect(
      { IOS_SIMULATOR_PREFERRED: OTHER.udid, IOS_SIMULATOR_ALLOW_WRITES: "0" },
      { exec: noneBooted() },
    );
    const refused = await harness.call("ios_simulator_screenshot");
    const report = await harness.call("ios_simulator_diagnostics");
    for (const text of [String(refused.remedy), String(report.nextSteps)]) {
      expect(text).toContain(`xcrun simctl boot ${OTHER.udid}`);
      expect(text).not.toContain("ios_simulator_power");
    }
  });

  it("does not take a call from the simulator that is booted, as IOS_SIMULATOR_ID would", async () => {
    const report = await (
      await connect({ IOS_SIMULATOR_PREFERRED: OTHER.udid })
    ).call("ios_simulator_diagnostics");
    expect((report.target as { udid: string }).udid).toBe(BOOTED_UDID);
  });

  it("says a setting that names nothing is ignored, and still suggests the others", async () => {
    const harness = await connect(
      { IOS_SIMULATOR_PREFERRED: "agents-iphone-typo" },
      { exec: noneBooted() },
    );
    const report = await harness.call("ios_simulator_diagnostics");
    expect(String(report.nextSteps)).toContain("agents-iphone-typo");
    const result = await harness.call("ios_simulator_screenshot");
    expect(String(result.remedy)).toContain(OTHER.udid);
  });
});
