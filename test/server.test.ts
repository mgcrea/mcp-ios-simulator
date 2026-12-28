import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseSimctlError } from "#/client/simctl";
import { loadConfig } from "#/config";
import { ABSENT_CONFIG, connect, scratchDir } from "#test/helpers";

const READ_TOOLS = [
  "ios_simulator_diagnostics",
  // Files this Mac already wrote; reading one changes nothing on a simulator.
  "ios_simulator_get_crash_log",
  "ios_simulator_list",
  "ios_simulator_list_apps",
  "ios_simulator_list_crash_logs",
  "ios_simulator_screenshot",
  "ios_simulator_ui_tree",
  // Observing, so it survives the write gate: waiting for a screen to finish
  // loading is something a read-only session needs at least as much.
  "ios_simulator_wait_for_element",
];

const ALL_TOOLS = [
  "ios_simulator_add_media",
  "ios_simulator_diagnostics",
  "ios_simulator_erase",
  "ios_simulator_get_crash_log",
  "ios_simulator_install",
  "ios_simulator_launch",
  "ios_simulator_list",
  "ios_simulator_list_apps",
  "ios_simulator_list_crash_logs",
  "ios_simulator_open_url",
  "ios_simulator_power",
  "ios_simulator_press_button",
  "ios_simulator_push",
  // Read-only, but it reads only what launch started, so it goes where launch goes.
  "ios_simulator_read_logs",
  "ios_simulator_restart_wda",
  "ios_simulator_screenshot",
  "ios_simulator_set_environment",
  "ios_simulator_swipe",
  "ios_simulator_tap",
  "ios_simulator_tap_element",
  "ios_simulator_terminate",
  "ios_simulator_type",
  "ios_simulator_ui_tree",
  "ios_simulator_uninstall",
  "ios_simulator_wait_for_element",
];

describe("the write gate", () => {
  // Inverted relative to every other server in the fleet, so the assertions are
  // inverted too: the permissive state is the default, and the thing worth
  // failing CI over is a tool silently *joining* it.
  it("registers everything by default, because a simulator is disposable", async () => {
    expect(await (await connect()).toolNames()).toEqual(ALL_TOOLS);
  });

  it("turning writes off removes the driving tools rather than refusing them", async () => {
    const names = await (await connect({ IOS_SIMULATOR_ALLOW_WRITES: "0" })).toolNames();
    expect(names).toEqual(READ_TOOLS);
  });

  it("leaves the read tools untouched either way, so the gate cannot go vacuous", async () => {
    const off = await (await connect({ IOS_SIMULATOR_ALLOW_WRITES: "0" })).toolNames();
    const on = await (await connect()).toolNames();
    expect(off.every((name) => on.includes(name))).toBe(true);
  });

  it("registers the shared tools under this server's own namespace", async () => {
    for (const tool of await (await connect()).tools()) {
      expect(JSON.stringify(tool)).not.toContain("ios_device");
    }
  });
});

describe("every tool", () => {
  // Three properties invisible in review and at runtime — the model just guesses.
  it("has a service-prefixed title, annotations, and a description on every field", async () => {
    for (const tool of await (await connect()).tools()) {
      expect(tool.title, tool.name).toMatch(/^iOS Simulator: /);
      expect(tool.annotations, tool.name).toBeDefined();
      const properties = (tool.inputSchema.properties ?? {}) as Record<
        string,
        { description?: string }
      >;
      for (const [field, schema] of Object.entries(properties)) {
        expect(schema.description, `${tool.name}.${field}`).toBeTruthy();
      }
    }
  });
});

describe("simctl error envelopes", () => {
  it("pulls the human sentence out of a CoreSimulator error", () => {
    const parsed = parseSimctlError(
      "An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\n" +
        "Unable to lookup in current state: Shutdown",
    );
    expect(parsed).toMatchObject({
      code: 405,
      message: "Unable to lookup in current state: Shutdown",
    });
  });

  it("falls back to the first line when there is no envelope", () => {
    expect(parseSimctlError("Invalid device: BOGUS").message).toBe("Invalid device: BOGUS");
  });
});

/** A config file on disk, since the reader is the part under test. */
const configFile = (content: unknown): string => {
  const path = join(scratchDir(), "config.json");
  writeFileSync(path, JSON.stringify(content));
  return path;
};

describe("configuration", () => {
  it("keeps the default for a malformed number, and names the variable it ignored", () => {
    const config = loadConfig(
      { IOS_SIMULATOR_TIMEOUT_MS: "120s", IOS_SIMULATOR_WDA_PORT: "9100" },
      ABSENT_CONFIG,
    );
    expect(config.execTimeoutMs).toBe(loadConfig({}, ABSENT_CONFIG).execTimeoutMs);
    expect(config.wdaPort).toBe(9100);
    expect(config.ignoredEnv).toEqual(['IOS_SIMULATOR_TIMEOUT_MS="120s" is not an integer']);
  });

  it("reports an ignored environment variable in diagnostics without failing it", async () => {
    const result = await (
      await connect({ IOS_SIMULATOR_WDA_TIMEOUT_MS: "5 seconds" })
    ).call("ios_simulator_diagnostics");
    expect(result.ignoredEnv).toEqual([
      'IOS_SIMULATOR_WDA_TIMEOUT_MS="5 seconds" is not an integer',
    ]);
    expect((result.problems as string[]).join(" ")).not.toContain("IOS_SIMULATOR_WDA_TIMEOUT_MS");
  });

  it("defaults writes ON, which is the one place this server differs from the fleet", () => {
    expect(loadConfig({}, ABSENT_CONFIG).allowWrites).toBe(true);
  });

  it("lets a one-off environment variable turn them off", () => {
    expect(loadConfig({ IOS_SIMULATOR_ALLOW_WRITES: "0" }, ABSENT_CONFIG).allowWrites).toBe(false);
  });

  it("treats an empty variable as unset rather than as an empty value", () => {
    expect(loadConfig({ IOS_SIMULATOR_ID: "  " }, ABSENT_CONFIG).simulatorId).toBeUndefined();
  });

  it("reads the config file, and lets the environment win field by field", () => {
    const path = configFile({ preferredSimulator: "agents-iphone", wdaPort: 9000 });
    const config = loadConfig({ IOS_SIMULATOR_WDA_PORT: "9100" }, path);
    expect(config.preferredSimulator).toBe("agents-iphone");
    expect(config.wdaPort).toBe(9100);
    // A field neither one mentions keeps its default.
    expect(config.allowWrites).toBe(true);
  });

  it("rejects an unknown key in the config file rather than ignoring it", () => {
    expect(() => loadConfig({}, configFile({ wda_port: 9100 }))).toThrow(/wda_port/);
  });
});
