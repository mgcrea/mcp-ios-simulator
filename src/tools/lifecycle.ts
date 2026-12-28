import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { CommandTimeoutError } from "#/client/errors";
import type { SimulatorClient } from "#/client/simulator";
import { confirmArg, deviceArg, wrap } from "#/tools/util";

export const registerListTool = (server: McpServer, client: SimulatorClient): void => {
  server.registerTool(
    "ios_simulator_list",
    {
      title: "iOS Simulator: List",
      description:
        "List the simulators on this machine, with the UDID every other tool takes. Shows the " +
        "usable ones: a typical machine carries thirty-odd simulators and a good fraction of them " +
        "are orphans whose runtime is no longer installed, which cannot be booted, driven or " +
        "screenshotted at all. The result still says how many were left out and how to delete " +
        "them, and `include_unavailable` brings them back with `available: false` and the reason, " +
        'so "why can\'t I use that one" is still answerable here. `slim: true` marks one with ' +
        "background services switched off to save memory: apps run in it, but the features behind " +
        "those services do not. `preferred: true` marks the one to boot first.",
      inputSchema: z.object({
        booted_only: z
          .boolean()
          .default(false)
          .describe("Only simulators that are currently running."),
        include_unavailable: z
          .boolean()
          .default(false)
          .describe(
            "Also list simulators whose runtime is not installed. Off by default because they " +
              "are not usable for anything; turn it on to see why a specific one is missing.",
          ),
        name_contains: z
          .string()
          .optional()
          .describe('Case-insensitive substring filter on the name, e.g. "iPhone 17".'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ booted_only, include_unavailable, name_contains }) =>
      wrap(async () => {
        const all = await client.listSimulators({ fresh: true });
        const needle = name_contains?.toLowerCase();
        const matched = all.filter(
          (sim) =>
            (include_unavailable || sim.available) &&
            (!booted_only || sim.state === "Booted") &&
            (needle === undefined || sim.name.toLowerCase().includes(needle)),
        );
        const unavailable = all.filter((sim) => !sim.available).length;
        return {
          simulators: (await client.rows(matched, client.preferredSimulator(all))).rows,
          booted: all.filter((sim) => sim.state === "Booted").length,
          total: all.length,
          ...(unavailable > 0
            ? {
                unavailable,
                note:
                  `${unavailable} simulators have no installed runtime and cannot be used` +
                  (include_unavailable ? "" : ", and are not listed above") +
                  ". `xcrun simctl delete unavailable` clears them, or pass " +
                  "`include_unavailable: true` to see them here.",
              }
            : {}),
        };
      }),
  );
};

const waitArg = z
  .number()
  .int()
  .min(0)
  .max(300_000)
  .default(60_000)
  .describe("How long to wait for a boot to complete before reporting what it saw.");

/**
 * Wait for a boot this server started to finish, and say why it could not.
 *
 * Waits on bootstatus rather than trusting the exit code or the listed state:
 * `simctl boot` returns as soon as CoreSimulator has accepted the request, and
 * `list` already says "Booted" then, well before the device is usable. Every
 * tool after this one would fail on a half-booted one.
 *
 * Resolves to a warning for the result, or undefined once the device is ready.
 */
const waitForBoot = async (
  client: SimulatorClient,
  udid: string,
  waitMs: number,
): Promise<string | undefined> => {
  if (waitMs === 0) return "Not waited for, since wait_ms is 0: it may still be starting up.";
  try {
    await client.simctl.bootstatus(udid, waitMs);
    return undefined;
  } catch (err) {
    return err instanceof CommandTimeoutError
      ? `Not finished booting after ${waitMs}ms. Raise wait_ms, or check Xcode.`
      : `Booted, but could not confirm it finished: ${
          err instanceof Error ? err.message : String(err)
        }`;
  }
};

export const registerLifecycleTools = (server: McpServer, client: SimulatorClient): void => {
  server.registerTool(
    "ios_simulator_power",
    {
      title: "iOS Simulator: Power",
      description:
        "Boot or shut down a simulator. Booting is the one thing this server will not do for you " +
        "implicitly — a cold boot takes tens of seconds and gigabytes of memory, and it changes " +
        "which simulator an unqualified call resolves to afterwards. Boots without a window unless " +
        "`open_window` is set; every other tool works the same either way. Both directions are " +
        "idempotent: booting a booted simulator succeeds.",
      inputSchema: z.object({
        device: deviceArg,
        state: z
          .enum(["booted", "shutdown"])
          .describe("The state to put it in. `booted` also waits for it to actually get there."),
        open_window: z
          .boolean()
          .default(false)
          .describe(
            "Also bring up a window on the device — Simulator.app, or DeviceHub on Xcode 27. Only " +
              "for when a person wants to watch: it takes over their screen, and quitting " +
              "DeviceHub shuts every booted simulator down. Works on one already booted.",
          ),
        wait_ms: waitArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ device, state, open_window, wait_ms }) =>
      wrap(async () => {
        const target = await client.resolveTarget(device);
        if (state === "shutdown") {
          // Only "Shutdown" is already there: a simulator still "Booting" is on
          // its way up, and leaving it be would report off what is coming on.
          if (target.state === "Shutdown") {
            return { udid: target.id, name: target.name, state: "Shutdown", alreadyThere: true };
          }
          await client.shutdown(target.id);
          return { udid: target.id, name: target.name, state: "Shutdown" };
        }

        const already = target.state === "Booted";
        if (!already) {
          await client.boot(target.id);
        }
        // A window that will not open is a warning, not a failed boot: the boot
        // has already been accepted, and reporting an error over a simulator
        // that is coming up sends the caller to retry something that worked.
        let windowWarning: string | undefined;
        let windowNote: string | undefined;
        if (open_window) {
          await client.simctl
            .openApp(client.openPath)
            .then((app) => {
              // DeviceHub shows one device per window and keeps showing the
              // last one picked; nothing outside it can switch that.
              if (app === "DeviceHub") {
                windowNote =
                  `Opened DeviceHub. It may still be showing another device: select ` +
                  `${target.name} in its sidebar to watch this one.`;
              }
            })
            .catch((err: unknown) => {
              windowWarning = `Booted, but no window could be opened: ${
                err instanceof Error ? err.message : String(err)
              }`;
            });
        }

        const waitWarning = already ? undefined : await waitForBoot(client, target.id, wait_ms);
        const now = Object.values(await client.simctl.listDevices())
          .flat()
          .find((sim) => sim.udid === target.id);
        const observed = now?.state ?? target.state;
        return {
          udid: target.id,
          name: target.name,
          state: observed,
          ...(already ? { alreadyThere: true } : {}),
          ...(windowNote ? { note: windowNote } : {}),
          ...(waitWarning
            ? { warning: waitWarning }
            : windowWarning
              ? { warning: windowWarning }
              : {}),
        };
      }),
  );

  server.registerTool(
    "ios_simulator_erase",
    {
      title: "iOS Simulator: Erase",
      description:
        "Wipe a simulator back to a factory state: installed apps, their data, the keychain and " +
        "every granted permission. Irreversible, hence `confirm`; ios_simulator_uninstall is the " +
        "narrower way to a first launch of one app. A booted simulator is shut down first and " +
        "booted again afterwards, because simctl refuses to erase a running one, and the call " +
        "waits for that boot to finish.",
      inputSchema: z.object({
        device: deviceArg,
        confirm: confirmArg,
        wait_ms: waitArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ device, wait_ms }) =>
      wrap(async () => {
        const target = await client.resolveTarget(device);
        const wasBooted = target.state === "Booted";
        if (wasBooted) await client.shutdown(target.id);
        await client.erase(target.id);
        let waitWarning: string | undefined;
        if (wasBooted) {
          await client.boot(target.id);
          waitWarning = await waitForBoot(client, target.id, wait_ms);
        }
        return {
          udid: target.id,
          name: target.name,
          erased: true,
          rebooted: wasBooted,
          ...(waitWarning ? { warning: waitWarning } : {}),
        };
      }),
  );
};
