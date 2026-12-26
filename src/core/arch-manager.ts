import { realpath } from "node:fs/promises";
import type { Changes, CommandOutput, OutdatedPackage, PackageRecord } from "./manager.ts";
import { Manager, PackageError } from "./manager.ts";

// pacman exits 1 both for an empty result and for a failure; only stderr tells them apart.
const FAILURE = /^error:|database file for .+ does not exist/mu;

// Behavior shared by pacman and paru: both query the same local libalpm database.
export abstract class ArchManager extends Manager {
  readonly changes: Changes = {
    install: (name) => ["-S", "--needed", "--", name],
    remove: (name) => ["-R", "--", name],
    update: (name) => {
      if (name !== undefined) {
        throw new PackageError(
          `Arch Linux does not support partial upgrades, so '${name}' cannot be updated alone. Run update without a package name.`,
        );
      }
      return ["-Syu"];
    },
    clean: () => ["-Sc"],
  };

  override async list(): Promise<readonly PackageRecord[]> {
    const [installed, explicit] = await Promise.all([
      this.#filtered(["-Q"]),
      this.#filtered(["-Qqe"]),
    ]);
    const direct = new Set(lines(explicit));
    return lines(installed).map((line) => {
      const [name, version] = fields(line, /^(\S+) (\S+)$/u);
      return { name, version, direct: direct.has(name) };
    });
  }

  // Exact name only: pacman also answers for a `provides` alias, such as `sh` with `bash`.
  override async get(name: string): Promise<readonly PackageRecord[]> {
    const result = await this.context.run(["-Qi", "--", name], { accept: [0, 1] });
    if (result.code !== 0) {
      expectOnly(result, `error: package '${name}' was not found`);
      return [];
    }
    return result.stdout
      .split(/\n{2,}/u)
      .filter((block) => block.trim() !== "")
      .map(parseInfo)
      .filter((item) => item.name === name);
  }

  // pacman matches a symlink as its own entry, so an unowned link is retried as its target.
  override async owner(path: string): Promise<readonly PackageRecord[]> {
    const owners = await this.#owners(path);
    if (owners.length > 0) return owners;
    const target = await resolveTarget(path);
    return target === path ? owners : this.#owners(target);
  }

  override async why(name: string): Promise<string> {
    return (await this.context.run(["-r", "--", name], { binary: "pactree" })).stdout;
  }

  override async dependencies(name: string): Promise<string> {
    return (await this.context.run(["--", name], { binary: "pactree" })).stdout;
  }

  // Compares against the last synced databases; refreshing them would risk a partial upgrade.
  override async outdated(): Promise<readonly OutdatedPackage[]> {
    return lines(await this.#filtered(["-Qu"])).map((line) => {
      const [name, current, latest, ignored] = fields(
        line,
        /^(\S+) (\S+) -> (\S+)( \[ignored\])?$/u,
      );
      // An ignored package is behind, but a system upgrade leaves it at its current version.
      return ignored ? { name, current, latest, wanted: current } : { name, current, latest };
    });
  }

  // Runs a filtering query, where a silent exit 1 means nothing matched.
  async #filtered(args: readonly string[]): Promise<string> {
    const { stdout, stderr, code } = await this.context.run(args, { accept: [0, 1] });
    if (FAILURE.test(stderr) || (code !== 0 && stdout !== "")) {
      throw new PackageError(`${args[0]} query failed: ${stderr.trim() || `exit ${code}`}`);
    }
    return stdout;
  }

  async #owners(path: string): Promise<readonly PackageRecord[]> {
    const result = await this.context.run(["-Qo", "--", path], { accept: [0, 1] });
    if (result.code !== 0) {
      expectOnly(result, `error: No package owns ${path}`);
      return [];
    }
    return lines(result.stdout).map((line) => {
      const [name, version] = fields(line, /^.+ is owned by (\S+) (\S+)$/u);
      return { name, version };
    });
  }
}

// Throws unless `expected` is the one error pacman reported, so a broken query is not "nothing".
function expectOnly({ stderr, code }: CommandOutput, expected: string): void {
  if (stderr === expected || stderr === `${expected}\n`) return;
  const errors = lines(stderr).filter((line) => FAILURE.test(line));
  if (errors.length !== 1 || errors[0] !== expected) {
    throw new PackageError(`pacman query failed: ${stderr.trim() || `exit ${code}`}`);
  }
}

function lines(output: string): string[] {
  return output.split("\n").filter((line) => line !== "");
}

// Captured groups of a line that has to match; an unmatched optional group is an empty string.
function fields(line: string, pattern: Readonly<RegExp>): [string, string, string, string] {
  const match = pattern.exec(line);
  if (!match) throw new PackageError(`Unexpected pacman output: ${line}`);
  return [match[1] ?? "", match[2] ?? "", match[3] ?? "", match[4] ?? ""];
}

function parseInfo(block: string): PackageRecord {
  // pacman wraps long values onto indented lines when COLUMNS is set.
  const unwrapped = block.replaceAll(/\n +/gu, " ");
  const field = (key: string): string => {
    const value = new RegExp(`^${key} +: (.+)$`, "mu").exec(unwrapped)?.[1];
    if (value === undefined) throw new PackageError(`pacman -Qi output lacks '${key}'`);
    return value;
  };
  const description = field("Description");
  return {
    name: field("Name"),
    version: field("Version"),
    direct: field("Install Reason") === "Explicitly installed",
    ...(description === "None" ? {} : { description }),
  };
}

async function resolveTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return path;
    throw new PackageError(`Cannot resolve '${path}'`, { cause: error });
  }
}
