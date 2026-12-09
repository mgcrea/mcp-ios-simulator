import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { BOOTED_UDID, connect, scratchDir } from "#test/helpers";

/** A `.ips` in the shape this Mac's ReportCrash writes: a header line, then the report. */
const ips = (opts: {
  app: string;
  platform: number;
  udid?: string;
  timestamp: string;
  bugType?: string;
  isSimulated?: boolean;
}): string =>
  JSON.stringify({
    ...(opts.isSimulated ? { is_simulated: 1 } : {}),
    app_name: opts.app,
    timestamp: opts.timestamp,
    app_version: "1.0",
    build_version: "1",
    platform: opts.platform,
    bundleID: `io.example.${opts.app}`,
    bug_type: opts.bugType ?? "309",
    os_version: "macOS 27.0.1 (26A434)",
    name: opts.app,
    incident_id: "1570CBB6-C4EC-4F25-81A5-3AD897FBA2E8",
  }) +
  "\n" +
  JSON.stringify(
    {
      procName: opts.app,
      pid: 7298,
      // Anonymised exactly like the real thing, which is why it is no use.
      procPath: `/Users/USER/*/${opts.app}.app/${opts.app}`,
      parentProc: opts.udid ? "launchd_sim" : "launchd",
      coalitionName: opts.udid
        ? `com.apple.CoreSimulator.SimDevice.${opts.udid}`
        : `io.example.${opts.app}`,
      exception: { type: "EXC_BREAKPOINT", signal: "SIGTRAP" },
      termination: { namespace: "SIGNAL", code: 5, indicator: "Trace/BPT trap: 5" },
      faultingThread: 0,
      threads: [
        {
          queue: "com.apple.main-thread",
          frames: [
            {
              imageIndex: 0,
              symbol: "_assertionFailure(_:_:file:line:flags:)",
              symbolLocation: 208,
            },
            { imageIndex: 1, symbol: "main", symbolLocation: 3144 },
          ],
        },
      ],
      usedImages: [{ name: "libswiftCore.dylib" }, { name: opts.app }],
    },
    null,
    2,
  );

const OTHER_UDID = "18764510-38C0-4D96-B0BA-7F8A969EF2AD";

const reportsDir = async (): Promise<string> => {
  const dir = scratchDir();
  await mkdir(join(dir, "Retired"));
  const put = (name: string, text: string) => writeFile(join(dir, name), text);
  await put(
    "Canopy-2026-10-08-232826.ips",
    ips({
      app: "Canopy",
      platform: 7,
      udid: BOOTED_UDID,
      timestamp: "2026-10-08 23:28:26.00 +0200",
    }),
  );
  await put(
    "intelligencetasksd-2026-10-08-150617.ips",
    ips({
      app: "intelligencetasksd",
      platform: 7,
      udid: OTHER_UDID,
      timestamp: "2026-10-08 15:06:17.00 +0200",
    }),
  );
  // A Mac app's crash with `is_simulated` set: measured, and not a simulator's.
  await put(
    "ExcUserFault_Safari-2026-10-08-221045.ips",
    ips({
      app: "Safari",
      platform: 1,
      isSimulated: true,
      timestamp: "2026-10-08 22:10:45.00 +0200",
    }),
  );
  await put(
    "Drakar-2026-10-08-174624.ips",
    ips({ app: "Drakar", platform: 1, timestamp: "2026-10-08 17:46:24.00 +0200" }),
  );
  await writeFile(
    join(dir, "Retired", "Canopy-2026-10-02-213409.ips"),
    ips({
      app: "Canopy",
      platform: 7,
      udid: BOOTED_UDID,
      timestamp: "2026-10-02 21:34:09.00 +0200",
    }),
  );
  await put("something.diag", "not a crash report");
  return dir;
};

describe("crash logs", () => {
  it("lists only simulator reports, newest first, Retired/ included", async () => {
    const dir = await reportsDir();
    const harness = await connect({ IOS_SIMULATOR_CRASH_REPORTS_DIR: dir });
    const result = await harness.call("ios_simulator_list_crash_logs");
    expect(result.reports.map((r: { name: string }) => r.name)).toEqual([
      "Canopy-2026-10-08-232826.ips",
      "intelligencetasksd-2026-10-08-150617.ips",
      "Retired/Canopy-2026-10-02-213409.ips",
    ]);
    expect(result.reports[0]).toMatchObject({
      process: "Canopy",
      kind: "crash",
      udid: BOOTED_UDID,
      simulator: "iPhone 17 Pro",
    });
  });

  it("narrows to one simulator and one process", async () => {
    const dir = await reportsDir();
    const harness = await connect({ IOS_SIMULATOR_CRASH_REPORTS_DIR: dir });
    const mine = await harness.call("ios_simulator_list_crash_logs", { device: BOOTED_UDID });
    expect(mine.total).toBe(2);
    expect(mine.udid).toBe(BOOTED_UDID);
    const daemons = await harness.call("ios_simulator_list_crash_logs", {
      process: "intelligence",
    });
    expect(daemons.total).toBe(1);
    const none = await harness.call("ios_simulator_list_crash_logs", { kinds: ["jetsam"] });
    expect(none.total).toBe(0);
  });

  it("reads each report's head once, since a written .ips never changes", async () => {
    // A Mac holds hundreds of reports, and every list read the head of each.
    // Proven by changing a file under an unchanged name: the second list is
    // answered from what the first one read.
    const dir = await reportsDir();
    const harness = await connect({ IOS_SIMULATOR_CRASH_REPORTS_DIR: dir });
    const first = await harness.call("ios_simulator_list_crash_logs");
    await writeFile(join(dir, "Canopy-2026-10-08-232826.ips"), "not a report any more");
    const second = await harness.call("ios_simulator_list_crash_logs");
    expect(second.reports).toEqual(first.reports);
  });

  it("is empty, not an error, when the reports directory does not exist", async () => {
    const result = await (await connect()).call("ios_simulator_list_crash_logs");
    expect(result).toMatchObject({ isToolError: false, total: 0 });
  });

  it("summarises one report with the frames' images resolved", async () => {
    const dir = await reportsDir();
    const harness = await connect({ IOS_SIMULATOR_CRASH_REPORTS_DIR: dir });
    const result = await harness.call("ios_simulator_get_crash_log", {
      name: "Retired/Canopy-2026-10-02-213409.ips",
    });
    expect(result.isToolError).toBe(false);
    expect(result.path).toBe(join(dir, "Retired", "Canopy-2026-10-02-213409.ips"));
    expect(result.udid).toBe(BOOTED_UDID);
    expect(result.crash.faultingThread.frames[0]).toBe(
      "0 libswiftCore.dylib _assertionFailure(_:_:file:line:flags:) + 208",
    );
    // No application-specific message, so it says where a fatalError's went.
    expect(String(result.note)).toContain("capture_logs");
  });

  it("refuses names that leave the reports directory", async () => {
    const dir = await reportsDir();
    const harness = await connect({ IOS_SIMULATOR_CRASH_REPORTS_DIR: dir });
    for (const name of ["../secret.ips", "Retired/../../x.ips", "/etc/x.ips", "notes.txt"]) {
      const result = await harness.call("ios_simulator_get_crash_log", { name });
      expect(result.isToolError, name).toBe(true);
    }
  });

  it("will not read the Mac's own crash reports through a simulator tool", async () => {
    const dir = await reportsDir();
    const harness = await connect({ IOS_SIMULATOR_CRASH_REPORTS_DIR: dir });
    const result = await harness.call("ios_simulator_get_crash_log", {
      name: "Drakar-2026-10-08-174624.ips",
    });
    expect(result.isToolError).toBe(true);
    expect(String(result.error)).toContain("not from a simulator");
  });
});
