import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { IosError, type ExecImpl } from "@mgcrea/mcp-ios-core";

/** `wda.sh`, beside the built module in dist/ or beside src/ in a checkout. */
export const scriptPath = (): string => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, "..", "scripts", "wda.sh"),
    join(here, "..", "..", "scripts", "wda.sh"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new IosError("Could not find `scripts/wda.sh` beside this module.");
};

/** Where `wda.sh setup` leaves its build: the same directory the script uses. */
const productsDir = (): string =>
  join(
    process.env["WDA_DIR"] || join(homedir(), ".cache", "mcp-ios-simulator", "WebDriverAgent"),
    ".build",
    "Build",
    "Products",
  );

/**
 * Whether `wda.sh run` has anything to run: the same directory and glob it
 * looks in. Without a build it exits with "no build found" into a log nobody
 * reads, while a detached spawn has already been reported as started.
 */
export const runnerBuilt = async (): Promise<{ built: boolean; products: string }> => {
  const products = productsDir();
  const entries = await readdir(products).catch(() => [] as string[]);
  const built = entries.some(
    (name) =>
      name.startsWith("WebDriverAgentRunner_iphonesimulator") && name.endsWith(".xctestrun"),
  );
  return { built, products };
};

/** Under the products directory: the framework the runner app carries. */
export const EMBEDDED_LIB_PLIST = join(
  "Debug-iphonesimulator",
  "WebDriverAgentRunner-Runner.app",
  "PlugIns",
  "WebDriverAgentRunner.xctest",
  "Frameworks",
  "WebDriverAgentLib.framework",
  "Info.plist",
);

const asVersion = (text: string | undefined): string | undefined =>
  /^v?(\d+(?:\.\d+)*)$/.exec(text?.trim() ?? "")?.[1];

/**
 * The WebDriverAgent version this server ships against, read out of `wda.sh` so
 * the pin lives in one place. Undefined when WDA_REF names something that is
 * not a version, such as a branch: there is nothing to compare then.
 */
export const pinnedRunnerVersion = async (): Promise<string | undefined> => {
  const override = process.env["WDA_REF"];
  if (override) return asVersion(override);
  try {
    const script = await readFile(scriptPath(), "utf8");
    return asVersion(/^WDA_REF="\$\{WDA_REF:-([^}]+)\}"/m.exec(script)?.[1]);
  } catch {
    return undefined;
  }
};

/**
 * The version of the build `wda.sh run` would start, or undefined without one.
 *
 * Read from the framework *inside* the runner, which is the copy that answers
 * `/status`. The checkout moves before the build starts, and the framework
 * beside the runner is built before it, so after a failed build both can name a
 * version nothing here can run.
 */
export const builtRunnerVersion = async (opts: {
  plutilPath: string;
  exec: ExecImpl;
  timeoutMs: number;
}): Promise<string | undefined> => {
  const { built, products } = await runnerBuilt();
  const plist = join(products, EMBEDDED_LIB_PLIST);
  if (!built || !existsSync(plist)) return undefined;
  try {
    const { stdout } = await opts.exec(
      opts.plutilPath,
      ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
      opts.timeoutMs,
    );
    return asVersion(stdout);
  } catch {
    return undefined;
  }
};

/**
 * Older, not merely different: a newer build comes from a newer release of this
 * server sharing the cache, and "rebuild" would then be a downgrade.
 */
export const isOlder = (version: string, than: string): boolean => {
  const a = version.split(".").map(Number);
  const b = than.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff < 0;
  }
  return false;
};
