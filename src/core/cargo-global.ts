import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { array, parseJson, record, string, unreadable } from "./cargo-json.ts";
import type { PackageRecord, Run } from "./manager.ts";

const LIST = "cargo install --list output";
const TRACKING = "cargo install tracking file";

interface Installed {
  readonly name: string;
  readonly version: string;
  readonly binaries: string[];
}

export async function installedTools(run: Run): Promise<readonly PackageRecord[]> {
  const { stdout } = await run(["install", "--list"]);
  const tools: Installed[] = [];
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const binary = /^ {4}(\S.*)$/.exec(line)?.[1];
    // The parentheses hold a git URL or a local path, which is not passed on.
    const [, name, version] = /^(\S+) v([^\s:]+)(?: \(.*\))?:$/.exec(line) ?? [];
    const current = tools.at(-1);
    if (binary && current) current.binaries.push(binary);
    else if (name && version) tools.push({ name, version, binaries: [] });
    else throw unreadable(LIST);
  }
  return tools;
}

/**
 * A missing file or directory is an answer here; any other filesystem error is not.
 * @param read - A filesystem read.
 * @returns {Promise<T | undefined>} What was read, or nothing when the path isn't there.
 */
async function ifPresent<T>(read: Readonly<Promise<T>>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * Packages that the install root holding `file` records as having put it there.
 * @param file - Absolute path of a binary.
 * @returns {Promise<readonly PackageRecord[]>} Its owners, none when nothing records it.
 */
async function trackedOwners(file: string): Promise<readonly PackageRecord[]> {
  const bin = dirname(file);
  if (basename(bin) !== "bin") return [];
  const text = await ifPresent(readFile(join(dirname(bin), ".crates2.json"), "utf8"));
  if (text === undefined) return [];
  const installs = record(record(parseJson(text, TRACKING), TRACKING)["installs"], TRACKING);
  return Object.entries(installs).flatMap(([key, value]) => {
    const bins = array(record(value, TRACKING)["bins"], TRACKING).map((item) =>
      string(item, TRACKING),
    );
    if (!bins.includes(basename(file))) return [];
    const [, name, version] = /^(\S+) (\S+) \(.*\)$/.exec(key) ?? [];
    if (!name || !version) throw unreadable(TRACKING);
    return [{ name, version, path: file, binaries: bins }];
  });
}

/**
 * Proves ownership from `<root>/.crates2.json` next to the `<root>/bin` that holds the file, so any
 * install root works without knowing how it was configured.
 * @param path - Absolute path of a command, possibly a link.
 * @returns {Promise<readonly PackageRecord[]>} The installed packages that own it.
 */
export async function toolOwners(path: string): Promise<readonly PackageRecord[]> {
  const target = await ifPresent(realpath(path));
  if (target === undefined) return [];
  // A link is only its target. A plain file also counts where it was found, as `bin` may be a link.
  const files = (await lstat(path)).isSymbolicLink() ? [target] : new Set([path, target]);
  for (const file of files) {
    const owners = await trackedOwners(file);
    if (owners.length > 0) return owners;
  }
  return [];
}
