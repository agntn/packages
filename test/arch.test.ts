import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { CommandOutput, Run } from "../src/core/manager.ts";
import { PackageError } from "../src/core/manager.ts";
import { Pacman } from "../src/managers/pacman.ts";
import { Paru } from "../src/managers/paru.ts";

// A runner that answers every command with the same native result.
function answering(output: Partial<CommandOutput>): Run {
  return async () => ({ stdout: "", stderr: "", code: 0, ...output });
}

function pacman(run: Run): Pacman {
  return new Pacman({ cwd: "/", scope: "system", run });
}

describe("arch native results", () => {
  it("keeps an empty answer apart from a failed query", async () => {
    await expect(pacman(answering({ code: 1 })).outdated()).resolves.toEqual([]);
    await expect(
      pacman(
        answering({
          code: 1,
          stderr: "warning: database file for 'core' does not exist (use '-Sy' to download)\n",
        }),
      ).outdated(),
    ).rejects.toThrow(PackageError);
    await expect(
      pacman(answering({ code: 1, stderr: "error: could not open database\n" })).get("bash"),
    ).rejects.toThrow(PackageError);
    await expect(
      pacman(answering({ code: 1, stderr: "error: could not open database\n" })).owner("/x"),
    ).rejects.toThrow(PackageError);
  });

  it("rejects repository updates printed before the AUR lookup failed", async () => {
    const run = answering({
      code: 1,
      stdout: "bash 1-1 -> 2-1\n",
      stderr: "error: error sending request for url (https://aur.archlinux.org/rpc)\n",
    });
    await expect(new Paru({ cwd: "/", scope: "system", run }).outdated()).rejects.toThrow(
      PackageError,
    );
  });

  it("rejects output it cannot parse", async () => {
    await expect(pacman(answering({ stdout: "garbage\n" })).list()).rejects.toThrow(PackageError);
    await expect(pacman(answering({ stdout: "Name : bash\n" })).get("bash")).rejects.toThrow(
      PackageError,
    );
  });

  it("never turns a named update into a system upgrade", () => {
    const manager = pacman(answering({}));
    expect(() => manager.changes.update?.("bash")).toThrow(PackageError);
    expect(manager.changes.update?.()).toEqual(["-Syu"]);
  });
});

const native = existsSync("/usr/bin/pacman") && existsSync("/usr/bin/pactree");

describe.skipIf(!native)("arch against an isolated database", () => {
  let root = "";
  let manager: Pacman;

  const local = async (name: string, extra: string) => {
    const dir = join(root, "db/local", `${name}-1.0-1`);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "desc"),
      `%NAME%\n${name}\n\n%VERSION%\n1.0-1\n\n%DESC%\nDemo ${name}\n\n${extra}`,
    );
    await writeFile(join(dir, "files"), `%FILES%\nusr/\nusr/bin/\nusr/bin/${name}\n\n`);
    await writeFile(join(root, "root/usr/bin", name), "");
    const sync = join(root, "sync", `${name}-2.0-1`);
    await mkdir(sync, { recursive: true });
    await writeFile(
      join(sync, "desc"),
      `%FILENAME%\n${name}-2.0-1-any.pkg.tar.zst\n\n%NAME%\n${name}\n\n%VERSION%\n2.0-1\n\n`,
    );
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "agntn-arch-")));
    await mkdir(join(root, "root/usr/bin"), { recursive: true });
    await mkdir(join(root, "db/sync"), { recursive: true });
    await local("app", "%DEPENDS%\nlib\n\n");
    await local("lib", "%REASON%\n1\n\n%PROVIDES%\nlibalias\n\n");
    await local("held", "");
    await writeFile(join(root, "db/local/ALPM_DB_VERSION"), "9\n");
    execFileSync("tar", [
      "-C",
      join(root, "sync"),
      "-czf",
      join(root, "db/sync/demo.db"),
      "app-2.0-1",
      "held-2.0-1",
      "lib-2.0-1",
    ]);
    const config = join(root, "pacman.conf");
    await writeFile(
      config,
      `[options]\nRootDir = ${root}/root\nDBPath = ${root}/db\nIgnorePkg = held\nSigLevel = Never\nArchitecture = auto\n[demo]\nServer = file://${root}\n`,
    );
    await symlink("app", join(root, "root/usr/bin/alias"));
    manager = pacman((args, options) => {
      const { promise, resolve, reject } = Promise.withResolvers<CommandOutput>();
      execFile(
        options?.binary ?? "pacman",
        ["--config", config, "--dbpath", join(root, "db"), ...args],
        { env: { ...process.env, LC_ALL: "C" } },
        (error, stdout, stderr) => {
          const code = error ? Number(error.code) : 0;
          if (!(options?.accept ?? [0]).includes(code)) reject(new PackageError(stderr));
          else resolve({ stdout, stderr, code });
        },
      );
      return promise;
    });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists and gets by exact name with the install reason", async () => {
    await expect(manager.list()).resolves.toEqual([
      { name: "app", version: "1.0-1", direct: true },
      { name: "held", version: "1.0-1", direct: true },
      { name: "lib", version: "1.0-1", direct: false },
    ]);
    await expect(manager.get("lib")).resolves.toEqual([
      { name: "lib", version: "1.0-1", direct: false, description: "Demo lib" },
    ]);
    await expect(manager.get("libalias")).resolves.toEqual([]);
    await expect(manager.get("absent")).resolves.toEqual([]);
  });

  it("marks an ignored package as one the upgrade leaves alone", async () => {
    await expect(manager.outdated()).resolves.toEqual([
      { name: "app", current: "1.0-1", latest: "2.0-1" },
      { name: "held", current: "1.0-1", latest: "2.0-1", wanted: "1.0-1" },
      { name: "lib", current: "1.0-1", latest: "2.0-1" },
    ]);
  });

  it("proves ownership through an unowned symlink and nothing by basename", async () => {
    const owned = [{ name: "app", version: "1.0-1" }];
    await expect(manager.owner(join(root, "root/usr/bin/app"))).resolves.toEqual(owned);
    await expect(manager.owner(join(root, "root/usr/bin/alias"))).resolves.toEqual(owned);
    await writeFile(join(root, "app"), "");
    await expect(manager.owner(join(root, "app"))).resolves.toEqual([]);
    const multiline = join(root, "two\nlines");
    await writeFile(multiline, "");
    await expect(manager.owner(multiline)).resolves.toEqual([]);
  });

  it("reads both dependency directions and fails for an absent package", async () => {
    await expect(manager.why("lib")).resolves.toBe("lib\n└─app\n");
    await expect(manager.dependencies("app")).resolves.toBe("app\n└─lib\n");
    await expect(manager.why("absent")).rejects.toThrow(PackageError);
  });
});
