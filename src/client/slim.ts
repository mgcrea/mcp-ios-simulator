import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { ExecImpl } from "@mgcrea/mcp-ios-core";

/**
 * Which background services a simulator has switched off.
 *
 * Tools such as simslim shrink a simulator by disabling launchd services in it.
 * CoreSimulator keeps those overrides on the *host*, outside the device's own
 * data: `simctl erase` leaves them alone, and `simctl clone` does not copy them,
 * so a clone of a slim simulator is a stock one with nothing to show for it.
 *
 * The file's presence means nothing by itself. A stock simulator can have one
 * too, with every entry `false`; an entry is only an override when it is `true`.
 */
export const DEFAULT_OVERRIDES_DIR = "/private/var/tmp";

/** The daemon behind the photo library, and so behind `simctl addmedia`. */
export const PHOTOS_SERVICE = "com.apple.assetsd";

/**
 * The disabled services, empty for a stock simulator, or undefined when the
 * file is there but could not be read: that is not the same as stock.
 */
export const readDisabledServices = async (
  udid: string,
  opts: { dir: string; plutilPath: string; exec: ExecImpl; timeoutMs: number },
): Promise<ReadonlySet<string> | undefined> => {
  const path = join(
    opts.dir,
    `com.apple.CoreSimulator.SimDevice.${udid.toUpperCase()}`,
    "disabled.plist",
  );
  try {
    // Only a file that is not there means stock. `existsSync` also says no to a
    // directory it may not enter, which is the case to report as unknown.
    await stat(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? new Set() : undefined;
  }
  try {
    const { stdout } = await opts.exec(
      opts.plutilPath,
      ["-convert", "json", "-o", "-", path],
      opts.timeoutMs,
    );
    const overrides = JSON.parse(stdout) as Record<string, unknown> | null;
    if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
      return undefined;
    }
    return new Set(Object.keys(overrides).filter((label) => overrides[label] === true));
  } catch {
    return undefined;
  }
};
