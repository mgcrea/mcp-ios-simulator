import type { DisplayInfo } from "@mgcrea/mcp-ios-core";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  bootStep,
  BUILD_RUNNER_STEP,
  START_RUNNER_TOOL_REMEDY,
  startRunnerRemedy,
} from "#/client/errors";
import { isOlder } from "#/client/runner-build";
import type { SimulatorSummary } from "#/client/shape";
import type { SimulatorClient } from "#/client/simulator";
import type { ToolContext } from "#/tools/index";
import { deviceArg, wrap } from "#/tools/util";

export type Diagnosis = {
  ok: boolean;
  writes: "enabled" | "disabled";
  /**
   * The booted ones only, plus the target and the preferred one. A typical
   * machine carries thirty-odd simulators and listing them all here spent more
   * of the context window than the whole rest of the report — and none of them
   * is what a diagnosis is about. `counts` carries the shape of the rest;
   * ios_simulator_list is there for the full picture.
   */
  simulators: Record<string, unknown>[];
  counts: { total: number; booted: number; unavailable: number };
  target?: { udid: string; name: string; state: string; runtime: string };
  display?: DisplayInfo;
  wda: {
    url: string;
    port: number;
    reachable: boolean;
    /** Which simulator actually owns the port — the failure unique to this server. */
    boundTo?: string;
    /** Every simulator runner listening on this Mac, so several can be told apart. */
    runners?: { udid: string; name: string; port: number }[];
    state?: unknown;
    error?: string;
    /** The version this server ships against, when the runner is older than it. */
    expectedVersion?: string;
  };
  /**
   * Environment variables set but unreadable, whose setting therefore had no
   * effect. Kept out of `problems`: the simulator can be perfectly usable.
   */
  ignoredEnv?: readonly string[];
  problems: string[];
  nextSteps: string[];
};

/**
 * The whole point of this tool is that **it never throws**. Every other tool
 * fails when nothing is booted, the runtime is missing or the runner is not up,
 * and each of those looks much like the others from the outside. This one
 * collects all of it as data and names which half is missing.
 */
const ignored = (ctx: ToolContext): Pick<Diagnosis, "ignoredEnv"> =>
  ctx.config.ignoredEnv?.length ? { ignoredEnv: ctx.config.ignoredEnv } : {};

export const diagnose = async (
  client: SimulatorClient,
  ctx: ToolContext,
  deviceHint?: string,
): Promise<Diagnosis> => {
  const problems: string[] = [];
  const nextSteps: string[] = [];
  /** A refusal as a problem, and its remedy, when it has one, as the next step. */
  const refused = (err: unknown): void => {
    problems.push(err instanceof Error ? err.message : String(err));
    const remedy = (err as { remedy?: string }).remedy;
    if (remedy) nextSteps.push(remedy);
  };
  const writes = ctx.allowWrites ? "enabled" : "disabled";

  let simulators: SimulatorSummary[] = [];
  try {
    simulators = await client.listSimulators({ fresh: true });
  } catch (err) {
    problems.push(`Could not list simulators: ${err instanceof Error ? err.message : String(err)}`);
    nextSteps.push(
      "Install Xcode and its command line tools, then run `xcrun simctl list devices`.",
    );
    return {
      ok: false,
      writes,
      simulators: [],
      counts: { total: 0, booted: 0, unavailable: 0 },
      wda: { url: client.wdaUrl(), port: client.wdaPort, reachable: false },
      ...ignored(ctx),
      problems,
      nextSteps,
    };
  }

  const booted = simulators.filter((sim) => sim.state === "Booted");
  const unavailable = simulators.filter((sim) => !sim.available);
  const counts = {
    total: simulators.length,
    booted: booted.length,
    unavailable: unavailable.length,
  };

  const preferred = client.preferredSimulator(simulators);
  if (client.preferredHint !== undefined && !preferred && simulators.length > 0) {
    nextSteps.push(
      `IOS_SIMULATOR_PREFERRED is "${client.preferredHint}", which does not name exactly one usable ` +
        "simulator, so it is ignored. Set it to a UDID from ios_simulator_list.",
    );
  }

  if (simulators.length === 0) {
    problems.push("simctl knows about no simulators at all.");
    nextSteps.push("Install a runtime: Xcode > Settings > Components.");
  } else if (booted.length === 0) {
    problems.push("No simulator is booted.");
  }
  const nothingBooted = simulators.length > 0 && booted.length === 0;

  // `booted` names no simulator in particular, so it counts as nothing named.
  const wanted = deviceHint ?? client.defaultSimulatorId;
  const named = wanted !== undefined && wanted !== "booted";
  let target: SimulatorSummary | undefined;
  try {
    target = await client.resolveTarget(deviceHint);
  } catch (err) {
    // With nothing booted and nothing named, the resolver's "no booted
    // simulator" only repeats the line above. A named one that does not
    // resolve is a different problem, and booting it would fail.
    if (booted.length > 0 || named) {
      refused(err);
    }
  }

  if (nothingBooted) {
    // The target first: a call or IOS_SIMULATOR_ID that names one is what every
    // later step resolves to, whichever simulator is preferred. A name that does
    // not resolve has said so above, and booting another would not help it.
    const first = target ?? (named ? undefined : preferred);
    if (first || !named) {
      nextSteps.push(
        `Boot ${first ? `${first.name}${first === target ? "" : ", the preferred one,"}` : "one"} ` +
          `with ${bootStep(first?.id ?? "<udid>", ctx.allowWrites)} — this server never boots ` +
          "implicitly.",
      );
    }
  }

  let display: DisplayInfo | undefined;
  if (target) {
    try {
      display = await client.display(target);
    } catch {
      // Geometry comes from the device type's profile.plist, so failing here
      // means the profile could not be read — worth a missing field, not a
      // failed report.
    }
  }

  // WebDriverAgent. `reachable` and usable coincide on a simulator: there is no
  // Enable UI Automation toggle, so the device server's separate `authorized`
  // probe would be pure latency. What replaces it is ownership.
  //
  // Every process inside a simulator carries `SIMULATOR_UDID`, so each runner's
  // owner is knowable rather than assumed, and the runner this report probes is
  // the one the UI tools would actually reach for the target.
  const listeners = await client.listRunners({ fresh: true });
  const names = new Map(simulators.map((sim) => [sim.id.toLowerCase(), sim.name]));
  const runners = listeners.flatMap((l) =>
    l.udid ? [{ udid: l.udid, name: names.get(l.udid.toLowerCase()) ?? l.udid, port: l.port }] : [],
  );

  let url = client.wdaUrl();
  let elsewhere = false;
  if (target) {
    try {
      url = await client.runnerUrl(target);
    } catch (err) {
      elsewhere = true;
      refused(err);
    }
  }
  const port = portOf(url) ?? client.wdaPort;
  const wda: Diagnosis["wda"] = { url, port, reachable: false, runners };
  const owner = listeners.find((l) => l.port === port && l.udid)?.udid;
  if (owner) wda.boundTo = owner;

  if (elsewhere) {
    wda.error = "Not probed: the runner on this port belongs to another simulator.";
  } else {
    try {
      wda.state = await (target ? client.wda(target) : client.wdaConfigured()).status();
      wda.reachable = true;
    } catch (err) {
      wda.error = err instanceof Error ? err.message : String(err);
      problems.push(
        "WebDriverAgent is not answering, so the UI tree and the input tools will fail.",
      );
      // Ordered, not merely listed. The runner tool calls `requireBooted`, so on a
      // machine with nothing booted the two steps above and below are one
      // sequence and running them the other way round cannot work — which the
      // previous pair of independent bullets did not say anywhere.
      nextSteps.push(
        (nothingBooted ? "Then, once it is booted: " : "") +
          startRunnerRemedy(ctx.allowWrites) +
          " Everything else — including screenshots — works without it.",
      );
    }
  }

  // An old runner mostly works, so this is advice and not a problem. The build is
  // compared as well as the running one: it is what the next start would use.
  const { version: builtVersion, pinned } = await client.runnerBuild();
  const running = runningVersion(wda.state);
  if (pinned) {
    const runningOld = running !== undefined && isOlder(running, pinned);
    const builtOld = builtVersion !== undefined && isOlder(builtVersion, pinned);
    if (runningOld || builtOld) {
      wda.expectedVersion = pinned;
      nextSteps.push(
        `The ${runningOld ? "running" : "built"} WebDriverAgent is ` +
          `${runningOld ? running : builtVersion} and this server expects ${pinned}. ` +
          (builtOld || builtVersion === undefined
            ? `Rebuild it with ${BUILD_RUNNER_STEP}, then start it again.`
            : "The new version is already built, so it only has to be started again. " +
              (ctx.allowWrites
                ? START_RUNNER_TOOL_REMEDY
                : "Stop it, then run `scripts/wda.sh run` (or `npx -p @mgcrea/mcp-ios-simulator " +
                  "ios-simulator-wda run`) and leave it open.")),
      );
    }
  }

  const shown = [
    ...booted,
    ...[target, preferred].filter(
      (sim, i, extras): sim is SimulatorSummary =>
        sim !== undefined &&
        sim.state !== "Booted" &&
        extras.findIndex((other) => other?.id === sim.id) === i,
    ),
  ];
  const { rows, lostSlimming } = await client.rows(shown, preferred);
  for (const sim of lostSlimming) {
    nextSteps.push(
      `${sim.name} was slim earlier and is stock now, so it will use far more memory. Unless that ` +
        `was deliberate, run \`simslim on ${sim.id}\` with its profile; it reboots the simulator.`,
    );
  }

  if (unavailable.length > 0) {
    nextSteps.push(
      `${unavailable.length} simulators have no installed runtime and cannot be used at all. ` +
        "`xcrun simctl delete unavailable` clears them.",
    );
  }

  return {
    ok: problems.length === 0,
    writes,
    simulators: rows,
    counts,
    ...(target
      ? {
          target: {
            udid: target.id,
            name: target.name,
            state: target.state,
            runtime: target.runtime,
          },
        }
      : {}),
    ...(display ? { display } : {}),
    wda,
    ...ignored(ctx),
    problems,
    nextSteps,
  };
};

/** `build.version` in a `/status` answer, whose shape this server does not own. */
const runningVersion = (state: unknown): string | undefined => {
  const version = (state as { build?: { version?: unknown } } | undefined)?.build?.version;
  return typeof version === "string" && /^\d+(\.\d+)*$/.test(version) ? version : undefined;
};

const portOf = (url: string): number | undefined => {
  try {
    const port = Number(new URL(url).port);
    return port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
};

export const registerDiagnosticsTools = (
  server: McpServer,
  client: SimulatorClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "ios_simulator_diagnostics",
    {
      title: "iOS Simulator: Diagnostics",
      description:
        "Report both lanes separately and never fail: which simulators exist and which are " +
        "usable, which one this server would drive, its screen geometry, and whether " +
        "WebDriverAgent is answering — including every simulator's runner and its port, and " +
        "which one the target's taps would reach. Start here when anything " +
        "else misbehaves.",
      inputSchema: z.object({ device: deviceArg }),
      annotations: { readOnlyHint: true },
    },
    async ({ device }) => wrap(async () => diagnose(client, ctx, device)),
  );

  server.registerResource(
    "diagnostics",
    "ios-simulator://diagnostics",
    {
      title: "iOS Simulator diagnostics",
      description: "The same report as ios_simulator_diagnostics, as a resource.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await diagnose(client, ctx)),
        },
      ],
    }),
  );
};
