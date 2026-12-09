import { join } from "node:path";

import {
  createExec,
  WdaClient,
  type DisplayInfo,
  type ExecImpl,
  type Logger,
  type ScreenHost,
} from "@mgcrea/mcp-ios-core";

import { pngDimensions, readScreenProfile, toDisplayInfo } from "#/client/display";
import {
  RunnerBelongsElsewhereError,
  RuntimeUnavailableError,
  SimulatorNotBootedError,
  SimulatorNotFoundError,
  startRunnerRemedy,
  TIMEOUT_REMEDY,
  TOOLCHAIN_REMEDY,
  wdaUnavailableRemedy,
} from "#/client/errors";
import { exists, LaunchCaptures, type ProcessAlive } from "#/client/logs";
import { freePort, scanRunners, type RunnerListener } from "#/client/runners";
import { summarizeDevices, type SimulatorSummary } from "#/client/shape";
import { Simctl } from "#/client/simctl";

/**
 * What to say when WebDriverAgent fails, on a simulator.
 *
 * A function of the write gate rather than a constant: three of these four
 * remedies name ios_simulator_restart_wda, and that tool is not registered when
 * writes are off. Sending a caller to a tool it cannot see is the same failure
 * as sending it to a shell it did not need.
 */
const simulatorWdaRemedies = (allowWrites: boolean) => ({
  unavailable: wdaUnavailableRemedy(allowWrites),
  notAuthorized:
    "WebDriverAgent is running but is refusing to drive the UI. On a simulator there is no " +
    "Enable UI Automation toggle to blame, so this is nearly always a stale runner. " +
    startRunnerRemedy(allowWrites),
  noForegroundApp:
    "WebDriverAgent can see no foreground application on a session it has just created. Launch " +
    `the app with ios_simulator_launch, or restart the runner. ${startRunnerRemedy(allowWrites)}`,
  noSuchElement:
    "Call ios_simulator_ui_tree to see what is actually on screen — the element may not have " +
    "appeared yet.",
});

export type SimulatorClientOptions = {
  xcrunPath: string;
  sipsPath: string;
  plutilPath: string;
  openPath: string;
  /** How launch environment variables reach simctl; see `Simctl.launch`. */
  envPath?: string | undefined;
  execTimeoutMs: number;
  wdaTimeoutMs: number;
  wdaPort: number;
  wdaUrl?: string | undefined;
  /** Only so the WebDriverAgent remedies can name a tool this server registers. */
  allowWrites?: boolean | undefined;
  defaultSimulatorId?: string | undefined;
  exec?: ExecImpl | undefined;
  fetch?: typeof fetch | undefined;
  /** Override the launched app's liveness probe (tests). */
  processAlive?: ProcessAlive | undefined;
  logger?: Logger | undefined;
};

export class SimulatorClient implements ScreenHost<SimulatorSummary> {
  readonly simctl: Simctl;
  readonly exec: ExecImpl;
  readonly sipsPath: string;
  readonly plutilPath: string;
  readonly openPath: string;
  readonly execTimeoutMs: number;
  readonly captures: LaunchCaptures;
  private readonly opts: SimulatorClientOptions;
  private readonly wdaClients = new Map<string, WdaClient>();
  /** `simctl list` is ~80ms and most tools want it twice; 2s collapses that. */
  private cache: { at: number; simulators: SimulatorSummary[] } | undefined;
  private runnerCache: { at: number; listeners: RunnerListener[] } | undefined;
  private profiles = new Map<string, Awaited<ReturnType<typeof readScreenProfile>>>();

  constructor(opts: SimulatorClientOptions) {
    this.opts = opts;
    this.exec = opts.exec ?? createExec({ timeout: TIMEOUT_REMEDY, toolchain: TOOLCHAIN_REMEDY });
    this.sipsPath = opts.sipsPath;
    this.plutilPath = opts.plutilPath;
    this.openPath = opts.openPath;
    this.execTimeoutMs = opts.execTimeoutMs;
    this.captures = new LaunchCaptures(opts.processAlive);
    this.simctl = new Simctl({
      xcrunPath: opts.xcrunPath,
      plutilPath: opts.plutilPath,
      envPath: opts.envPath ?? "/usr/bin/env",
      timeoutMs: opts.execTimeoutMs,
      ...(opts.exec ? { exec: opts.exec } : {}),
      ...(opts.logger ? { logger: opts.logger } : {}),
    });
  }

  async listSimulators(opts: { fresh?: boolean } = {}): Promise<SimulatorSummary[]> {
    const cached = this.cache;
    if (!opts.fresh && cached && Date.now() - cached.at < 2000) return cached.simulators;
    const [devices, runtimes, deviceTypes] = await Promise.all([
      this.simctl.listDevices(),
      this.simctl.listRuntimes(),
      this.simctl.listDeviceTypes(),
    ]);
    const simulators = summarizeDevices(devices, runtimes, deviceTypes);
    this.cache = { at: Date.now(), simulators };
    return simulators;
  }

  /**
   * Drop the cached list. Called after a tool changes a simulator's state, so
   * the next call within the cache window does not act on the state before it.
   */
  forgetSimulators(): void {
    this.cache = undefined;
  }

  /**
   * The state changes a tool makes. Each drops the cached list once simctl
   * returns, failed or not, so no caller has to remember to.
   */
  async boot(udid: string): Promise<void> {
    await this.changingState(() => this.simctl.boot(udid));
  }

  async shutdown(udid: string): Promise<void> {
    await this.changingState(() => this.simctl.shutdown(udid));
  }

  async erase(udid: string): Promise<void> {
    await this.changingState(() => this.simctl.erase(udid));
  }

  private async changingState(change: () => Promise<void>): Promise<void> {
    try {
      await change();
    } finally {
      this.forgetSimulators();
    }
  }

  /**
   * Resolve a hint to exactly one simulator, or refuse.
   *
   * The device server's rule — never guess between two — transfers, but
   * "connected" has to become the right predicate. A typical machine carries
   * dozens of simulators, most of them shut down and some of them unavailable,
   * so the population is mostly non-candidates.
   *
   * Three things happen here that cannot happen further down:
   *
   *  - `all` and `unavailable` are refused outright. `simctl erase all` wipes
   *    every simulator on the machine, and a hint is a string from a model.
   *  - `booted` is resolved *here* rather than passed through. simctl's own
   *    documentation says that with several booted it "will choose one of
   *    them", and a coin flip that drives the wrong screen most of the time is
   *    exactly what the refuse-to-guess rule exists to prevent.
   *  - availability is checked before the target is returned, because `simctl
   *    io` against an unavailable simulator aborts with an uncaught
   *    NSInternalInconsistencyException rather than failing.
   *
   * State is deliberately *not* checked: `ios_simulator_list` and
   * `ios_simulator_diagnostics` are useful against a shut-down simulator, so
   * requiring booted is each tool's decision, via `requireBooted`.
   */
  async resolveTarget(hint?: string): Promise<SimulatorSummary> {
    const wanted = hint ?? this.opts.defaultSimulatorId;
    const simulators = await this.listSimulators();

    if (wanted === "all" || wanted === "unavailable") {
      throw new SimulatorNotFoundError(
        `"${wanted}" is not a simulator, it is how simctl says *every* simulator.`,
        "Name one by UDID or by name. `simctl erase all` would wipe the machine, so this server " +
          "refuses to forward it.",
      );
    }

    const usable = simulators.filter((sim) => sim.available);
    if (wanted !== undefined && wanted !== "booted") {
      const byUdid = simulators.filter((sim) => sim.id.toLowerCase() === wanted.toLowerCase());
      // A name is ambiguous far more often than a UDID: the same device name
      // exists once per runtime, and the orphans of an uninstalled runtime keep
      // theirs. Prefer the ones that can actually be used, so "iPhone 17 Pro"
      // resolves to the real one rather than erroring against a dead 26.3 twin.
      const named = simulators.filter((sim) => sim.name === wanted);
      const byName = named.some((sim) => sim.available)
        ? named.filter((sim) => sim.available)
        : named;
      const matches = byUdid.length > 0 ? byUdid : byName;
      if (matches.length === 0) {
        throw new SimulatorNotFoundError(
          `No simulator matches "${wanted}".`,
          simulators.length === 0
            ? "simctl knows about no simulators at all. Install a runtime in Xcode > Settings > Components."
            : `Run ios_simulator_list to see them. ${usable.length} of ${simulators.length} are available.`,
        );
      }
      if (matches.length > 1) {
        throw new SimulatorNotFoundError(
          `${matches.length} simulators are named "${wanted}".`,
          `Pass a UDID instead: ${matches.map((sim) => `${sim.name} = ${sim.id}`).join(", ")}.`,
        );
      }
      return this.assertAvailable(matches[0] as SimulatorSummary);
    }

    const booted = usable.filter((sim) => sim.state === "Booted");
    if (booted.length === 1) return this.assertAvailable(booted[0] as SimulatorSummary);
    if (booted.length === 0) {
      const candidates = usable
        .slice(0, 6)
        .map((sim) => `${sim.name} = ${sim.id}`)
        .join(", ");
      throw new SimulatorNotFoundError(
        "No simulator is booted.",
        usable.length === 0
          ? "No simulator on this machine has an installed runtime. Install one in Xcode > Settings > Components."
          : `Boot one with ios_simulator_power, e.g. ${candidates}.`,
      );
    }
    throw new SimulatorNotFoundError(
      `${booted.length} simulators are booted, so there is no obvious default.`,
      `Pass \`device\` (or set IOS_SIMULATOR_ID) to one of: ${booted
        .map((sim) => `${sim.name} = ${sim.id}`)
        .join(", ")}.`,
    );
  }

  private assertAvailable(sim: SimulatorSummary): SimulatorSummary {
    if (!sim.available) throw new RuntimeUnavailableError(sim.name, sim.unavailableReason);
    return sim;
  }

  /** Every tool that needs a running simulator calls this; the resolver does not. */
  requireBooted(sim: SimulatorSummary): SimulatorSummary {
    if (sim.state !== "Booted") throw new SimulatorNotBootedError(sim.name, sim.id);
    return sim;
  }

  /**
   * Geometry. Cached per device *type* rather than per simulator, since that is
   * what the profile describes and it changes only when Xcode does.
   */
  async display(target: SimulatorSummary, capturePng?: string): Promise<DisplayInfo> {
    const id = target.deviceTypeIdentifier;
    let profile = id ? this.profiles.get(id) : undefined;
    if (!profile) {
      const deviceType = (await this.simctl.listDeviceTypes()).find((t) => t.identifier === id);
      profile = deviceType
        ? await readScreenProfile(deviceType, {
            plutilPath: this.plutilPath,
            exec: this.exec,
            timeoutMs: this.execTimeoutMs,
          })
        : {};
      // A read that found no scale is a failure, not a profile: cached, it
      // would keep this device type's geometry failing until the server
      // restarts, where the next read may well succeed.
      if (id && profile.mainScreenScale !== undefined) this.profiles.set(id, profile);
    }
    const capture = capturePng ? pngDimensions(Buffer.from(capturePng, "base64")) : undefined;
    return toDisplayInfo(profile, capture);
  }

  /**
   * Where a `simctl launch --stdout/--stderr` file actually landed.
   *
   * Not necessarily where it was asked to. The redirect is opened by the
   * simulator's own launchd, which sees the simulator's filesystem, and that
   * has its own `/tmp` and `/var/folders`. Measured on an iOS 27.0 runtime:
   * `--stdout=/tmp/x/a.out` created `<dataPath>/tmp/x/a.out`, and a path under
   * `/var/folders/…/T` — which is where `os.tmpdir()`, and so this server's
   * default output directory, points — landed under `<dataPath>/var/folders/…`,
   * the `/private` prefix of either making no difference. A path under `/Users`
   * was written exactly where it said, missing directories created.
   *
   * Rather than encode which prefixes are remapped, which is a property of a
   * runtime and can change with the next one, this looks: the path as given
   * first, then the same path under the simulator's data root. Neither existing
   * means the redirect went somewhere unforeseen, and the path as given is
   * returned with `found: false` so the caller can say so.
   */
  async locateRedirect(
    target: SimulatorSummary,
    path: string,
  ): Promise<{ path: string; found: boolean }> {
    if (await exists(path)) return { path, found: true };
    if (target.dataPath) {
      const inside = join(target.dataPath, path.replace(/^\/private(?=\/)/, ""));
      if (await exists(inside)) return { path: inside, found: true };
    }
    return { path, found: false };
  }

  /** The capture lane that needs no runner — the whole reason this server is cheap to start. */
  async screenshotPng(target: SimulatorSummary): Promise<string> {
    this.requireBooted(target);
    return this.simctl.screenshotPng(target.id);
  }

  /**
   * Where WebDriverAgent is *configured* to be: IOS_SIMULATOR_WDA_URL, or the
   * base port on loopback. Which runner a call actually reaches is decided per
   * simulator by `runnerUrl`; this is only the fallback when nothing better is
   * known.
   */
  wdaUrl(): string {
    return this.opts.wdaUrl ?? `http://127.0.0.1:${this.opts.wdaPort}`;
  }

  /** The simulator `resolveTarget` falls back to when no hint is given. */
  get defaultSimulatorId(): string | undefined {
    return this.opts.defaultSimulatorId;
  }

  /** Where runner ports are allocated from, and the fallback when no owner is known. */
  get wdaPort(): number {
    return this.opts.wdaPort;
  }

  /**
   * Every listener in the runner ranges, attributed to its simulator. Cached
   * for 2s: every UI call asks, and lsof plus ps costs tens of milliseconds.
   */
  async listRunners(opts: { fresh?: boolean } = {}): Promise<RunnerListener[]> {
    const cached = this.runnerCache;
    if (!opts.fresh && cached && Date.now() - cached.at < 2000) return cached.listeners;
    const listeners = await scanRunners(this.exec, this.opts.wdaPort);
    this.runnerCache = { at: Date.now(), listeners };
    return listeners;
  }

  /** Called once a runner is started, so the next call looks again. */
  forgetRunners(): void {
    this.runnerCache = undefined;
  }

  /** The first port nothing listens on, from the base port up. */
  async freeRunnerPort(): Promise<number> {
    return freePort(await this.listRunners({ fresh: true }), this.opts.wdaPort);
  }

  /** The port of this simulator's own runner, when it has one. */
  async ownRunnerPort(target: SimulatorSummary): Promise<number | undefined> {
    const id = target.id.toLowerCase();
    return (await this.listRunners({ fresh: true })).find((l) => l.udid?.toLowerCase() === id)
      ?.port;
  }

  /**
   * Which runner a call for this simulator goes to.
   *
   * A simulator shares the host's network stack, so every runner is a host
   * loopback port, and one server process — Bastion runs one for every session
   * on the Mac — sees all of them. A fixed port therefore meant one simulator
   * per process, and worse, a second simulator's calls went to the first one's
   * runner while every tool reported success.
   *
   * So the owner is looked up rather than assumed: the simulator's own runner
   * wherever it listens; failing that the configured URL, *unless* that is
   * known to be another simulator's, which is refused. Not knowing the owner
   * (lsof saw nothing) keeps the configured URL, which is the behaviour from
   * before ownership was checked.
   */
  async runnerUrl(target: SimulatorSummary): Promise<string> {
    const listeners = await this.listRunners();
    const id = target.id.toLowerCase();
    const own = listeners.find((l) => l.udid?.toLowerCase() === id);
    // An explicit URL is the caller saying where the runner is; honour it,
    // but still refuse a loopback port that is visibly another simulator's.
    if (!this.opts.wdaUrl && own) return `http://127.0.0.1:${own.port}`;

    const configured = this.wdaUrl();
    const port = loopbackPort(configured);
    const owner =
      port === undefined ? undefined : listeners.find((l) => l.port === port && l.udid)?.udid;
    if (owner && owner.toLowerCase() !== id) {
      const other = (await this.listSimulators()).find(
        (sim) => sim.id.toLowerCase() === owner.toLowerCase(),
      );
      throw new RunnerBelongsElsewhereError({
        target,
        owner: other?.name ?? owner,
        port: port as number,
        freePort: freePort(listeners, this.opts.wdaPort),
        allowWrites: this.opts.allowWrites !== false,
      });
    }
    return configured;
  }

  /**
   * The WebDriverAgent client for one simulator, one per UDID so each keeps its
   * own session. The URL is resolved on every request, so a runner restarted on
   * another port is followed without a server restart.
   */
  wda(target: SimulatorSummary): WdaClient {
    return this.wdaClient(target.id, () => this.runnerUrl(target));
  }

  /** The configured URL, unchecked — for diagnostics with no single target. */
  wdaConfigured(): WdaClient {
    return this.wdaClient("", async () => this.wdaUrl());
  }

  private wdaClient(key: string, baseUrl: () => Promise<string>): WdaClient {
    const existing = this.wdaClients.get(key);
    if (existing) return existing;
    const client = new WdaClient({
      baseUrl,
      timeoutMs: this.opts.wdaTimeoutMs,
      remedies: simulatorWdaRemedies(this.opts.allowWrites !== false),
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(this.opts.logger ? { logger: this.opts.logger } : {}),
    });
    this.wdaClients.set(key, client);
    return client;
  }
}

/** The port of a loopback URL, or undefined for anything else. */
const loopbackPort = (url: string): number | undefined => {
  try {
    const parsed = new URL(url);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) return undefined;
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    return Number.isInteger(port) ? port : undefined;
  } catch {
    return undefined;
  }
};
