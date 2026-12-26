import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Run, Scope } from "../src/core/manager.ts";
import { Cargo } from "../src/managers/cargo.ts";

let root: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "packages-cargo-")));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, content: string): Promise<string> {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

function cargo(scope: Scope, run: Run): Cargo {
  return new Cargo({ cwd: root, scope, run });
}

/**
 * Answers each command from its first argument and keeps what was asked.
 * @param outputs - Stdout per first argument.
 * @returns {{ run: Run; calls: (readonly string[])[] }} The runner and the commands it saw.
 */
function fake(outputs: Readonly<Record<string, string>>) {
  const calls: (readonly string[])[] = [];
  const run: Run = async (args) => {
    calls.push(args);
    const stdout = outputs[args[0] ?? ""];
    if (stdout === undefined) throw new Error(`failed: ${args[0]}`);
    return { stdout, stderr: "", code: 0 };
  };
  return { run, calls };
}

const GIT = "git+https://user:token@example.com/twin";
const node = (id: string, ...deps: readonly string[]) => ({
  id,
  deps: deps.map((pkg) => ({ pkg })),
});
const crate = (id: string, name: string, version: string) => ({
  id,
  name,
  version,
  manifest_path: `/src/${name}-${version}/Cargo.toml`,
  description: null,
});
const METADATA = JSON.stringify({
  packages: [
    crate("app", "app", "0.1.0"),
    crate("reg#twin@1.0.0", "twin", "1.0.0"),
    crate(`${GIT}#1.0.0`, "twin", "1.0.0"),
    crate("reg#twin@2.0.0", "twin", "2.0.0"),
  ],
  workspace_members: ["app"],
  resolve: {
    nodes: [
      node("app", "reg#twin@2.0.0", "app"),
      node("reg#twin@2.0.0", "reg#twin@1.0.0", `${GIT}#1.0.0`),
      node("reg#twin@1.0.0"),
      node(`${GIT}#1.0.0`),
    ],
  },
});
const PROJECT = { "-vV": "cargo 1.93.0\nhost: x86_64-unknown-linux-gnu\n", metadata: METADATA };

describe("cargo project scope", () => {
  it("lists dependencies without the unused root and marks the direct ones", async () => {
    const list = await cargo("project", fake(PROJECT).run).list();

    expect(list.map((item) => [item.name, item.version, item.direct])).toEqual([
      ["twin", "1.0.0", false],
      ["twin", "1.0.0", false],
      ["twin", "2.0.0", true],
    ]);
  });

  it("asks one tree per locked version and uses the id only for same-version twins", async () => {
    const { run, calls } = fake({ ...PROJECT, tree: "twin v1.0.0\n" });

    await cargo("project", run).why?.("twin");
    for (const args of calls.filter((entry) => entry[0] === "tree")) {
      expect(args[args.indexOf("--target") + 1]).toBe("x86_64-unknown-linux-gnu");
    }

    expect(calls.filter((args) => args[0] === "tree").map((args) => args.at(-1))).toEqual([
      "reg#twin@1.0.0",
      `${GIT}#1.0.0`,
      "twin@2.0.0",
    ]);
  });

  it("strips sources and keeps the other markers of a tree", async () => {
    const tree = [
      "twin v2.0.0 (proc-macro) (https://user:token@example.com/x?branch=a#1234)",
      "├── dep v1.0.0 (registry `private`) (*)",
      "│   └── app v0.1.0 (/home/someone/(old)/app)",
      "[dev-dependencies]",
    ].join("\n");
    const { run } = fake({ ...PROJECT, tree });

    const output = await cargo("project", run).dependencies?.("app");

    expect(output).toBe(
      [
        "twin v2.0.0 (proc-macro)",
        "├── dep v1.0.0 (*)",
        "│   └── app v0.1.0",
        "[dev-dependencies]",
      ].join("\n"),
    );
  });

  it("fails for a package outside the graph instead of answering nothing", async () => {
    await expect(cargo("project", fake(PROJECT).run).why?.("absent")).rejects.toThrow(
      "not in the locked dependency graph",
    );
  });

  it.each(["", "not json https://user:token@example.com", '{"packages":[]}'])(
    "rejects unreadable metadata %j without quoting it",
    async (metadata) => {
      const manager = cargo("project", fake({ ...PROJECT, metadata }).run);

      await expect(manager.list()).rejects.toThrow(/^cargo: unrecognized cargo metadata output$/);
    },
  );

  it("never widens a named update and offers no owner", () => {
    const manager = cargo("project", fake({}).run);

    expect(manager.changes.update?.("twin")).toEqual(["update", "twin"]);
    expect(manager.capabilities()).toMatchObject({ owner: false, outdated: false, audit: false });
  });
});

describe("cargo global scope", () => {
  it("reads installed tools and drops their sources", async () => {
    const install = [
      "gtool v0.1.0 (https://user:token@example.com/gtool#4db27c9f):",
      "    gtool",
      "    gtool-extra",
      "cargo-sweep v0.8.0:",
      "    cargo-sweep",
      "",
    ].join("\n");

    const list = await cargo("global", fake({ install }).run).list();

    expect(list).toEqual([
      { name: "gtool", version: "0.1.0", binaries: ["gtool", "gtool-extra"] },
      { name: "cargo-sweep", version: "0.8.0", binaries: ["cargo-sweep"] },
    ]);
  });

  it.each(["    orphan\n", "error: something\n"])("rejects unreadable list %j", async (install) => {
    await expect(cargo("global", fake({ install }).run).list()).rejects.toThrow("unrecognized");
  });

  it("has no update, graph queries or project cleanup", () => {
    expect(cargo("global", fake({}).run).capabilities()).toMatchObject({
      owner: true,
      why: false,
      dependencies: false,
      update: false,
      sync: false,
      clean: false,
    });
  });

  it("owns only what the root's tracking file records, through links", async () => {
    await put(
      "tools/.crates2.json",
      JSON.stringify({ installs: { "tool 0.5.0 (path+file:///x)": { bins: ["tool"] } } }),
    );
    const binary = await put("tools/bin/tool", "");
    const other = await put("tools/bin/rustup", "");
    const lookalike = await put("elsewhere/bin/tool", "");
    const link = join(root, "link");
    await symlink(binary, link);
    const replaced = join(root, "tools/bin/replaced");
    await symlink(lookalike, replaced);
    const owner = (path: string) => cargo("global", fake({}).run).owner?.(path);

    const owned = [{ name: "tool", version: "0.5.0", path: binary, binaries: ["tool"] }];
    expect(await owner(binary)).toEqual(owned);
    expect(await owner(link)).toEqual(owned);
    expect(await owner(other)).toEqual([]);
    expect(await owner(lookalike)).toEqual([]);
    expect(await owner(replaced)).toEqual([]);
    expect(await owner(join(root, "missing"))).toEqual([]);
  });

  it("does not report a broken tracking file as unowned", async () => {
    await put("broken/.crates2.json", "{");
    const binary = await put("broken/bin/tool", "");

    await expect(cargo("global", fake({}).run).owner?.(binary)).rejects.toThrow("unrecognized");
  });
});

function hasCargo(): boolean {
  try {
    execFileSync("cargo", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasCargo())("native cargo, offline", { timeout: 60_000 }, () => {
  const execute = promisify(execFile);
  let cwd: string;
  let run: Run;

  beforeAll(async () => {
    cwd = join(root, "live/app");
    const env = {
      ...process.env,
      CARGO_HOME: join(root, "live/home"),
      CARGO_TARGET_DIR: join(root, "live/target"),
      CARGO_INSTALL_ROOT: join(root, "live/home"),
      LC_ALL: "C",
    };
    run = async (args) => ({ ...(await execute("cargo", [...args], { cwd, env })), code: 0 });
    const manifest = (name: string, extra = "") =>
      `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${extra}`;
    await put(
      "live/app/Cargo.toml",
      manifest("app", '[dependencies]\nmiddle = { path = "../middle" }\n[workspace]\n'),
    );
    await put("live/app/src/lib.rs", "");
    await put(
      "live/middle/Cargo.toml",
      manifest("middle", '[dependencies]\nleaf = { path = "../leaf" }\n'),
    );
    await put("live/middle/src/lib.rs", "");
    await put("live/leaf/Cargo.toml", manifest("leaf"));
    await put("live/leaf/src/lib.rs", "");
    await put("live/leaf/src/main.rs", "fn main() {}");
  });

  it("refuses a project without a lockfile and leaves it without one", async () => {
    const manager = new Cargo({ cwd, scope: "project", run });

    await expect(manager.list()).rejects.toThrow("Cargo.lock");
    await expect(realpath(join(cwd, "Cargo.lock"))).rejects.toThrow("ENOENT");
  });

  it("reads the locked graph", async () => {
    await run(["generate-lockfile", "--offline"]);
    const manager = new Cargo({ cwd, scope: "project", run });

    const list = await manager.list();

    expect(Object.fromEntries(list.map((item) => [item.name, item.direct]))).toEqual({
      leaf: false,
      middle: true,
    });
    expect(await manager.why?.("leaf")).toBe("leaf v0.1.0\n└── middle v0.1.0\n    └── app v0.1.0");
    expect(await manager.dependencies?.("middle")).toBe("middle v0.1.0\n└── leaf v0.1.0");
  });

  it("lists an installed tool and owns its binary", async () => {
    await run(["install", "--offline", "--debug", "--path", "../leaf"]);
    const manager = new Cargo({ cwd, scope: "global", run });
    const binary = join(root, "live/home/bin", process.platform === "win32" ? "leaf.exe" : "leaf");

    expect(await manager.list()).toMatchObject([{ name: "leaf", version: "0.1.0" }]);
    expect(await manager.owner?.(binary)).toMatchObject([{ name: "leaf", version: "0.1.0" }]);
  });
});
