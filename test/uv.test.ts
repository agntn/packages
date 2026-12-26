import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PackageError, type CommandOutput, type Scope } from "../src/core/manager.ts";
import { Uv } from "../src/managers/uv.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "uv-test-"));
  vi.stubEnv("UV_OFFLINE", "");
  vi.stubEnv("UV_PROJECT_ENVIRONMENT", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function file(path: string, content = ""): string {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function uv(scope: Scope, reply: (args: readonly string[]) => Partial<CommandOutput>, cwd = root) {
  const run = vi.fn(async (args: readonly string[]) => ({
    stdout: "",
    stderr: "",
    code: 0,
    ...(args.includes("--show-settings") ? { stdout: "connectivity: Online," } : reply(args)),
  }));
  return { manager: new Uv({ cwd, scope, run }), run };
}

function venv(...distributions: readonly string[]): string {
  file(".venv/pyvenv.cfg");
  const site =
    process.platform === "win32" ? ".venv/Lib/site-packages" : ".venv/lib/python3.13/site-packages";
  for (const distribution of distributions)
    mkdirSync(join(root, site, distribution), { recursive: true });
  return join(root, ".venv");
}

describe("environment scope", () => {
  it("never reaches a system Python when there is no virtual environment", async () => {
    mkdirSync(join(root, ".venv"));
    const { manager, run } = uv("environment", () => ({ stdout: "[]" }));

    await expect(manager.list()).rejects.toThrow(PackageError);
    await expect(manager.outdated()).rejects.toThrow(PackageError);
    await expect(manager.why("rich")).rejects.toThrow(PackageError);
    expect(() => manager.changes.install?.("rich")).toThrow(PackageError);
    expect(run).not.toHaveBeenCalled();
  });

  it("pins mutations to the nearest .venv and refuses to turn update or remove into install", () => {
    const path = venv("rich_click-1.8.0.dist-info");
    mkdirSync(join(root, "src"));
    const { changes } = uv("environment", () => ({}), join(root, "src")).manager;

    expect(changes.update?.("Rich-Click")).toEqual([
      "pip",
      "install",
      "--python",
      path,
      "--upgrade-package",
      "Rich-Click",
      "Rich-Click",
    ]);
    expect(changes.remove?.("rich.click")).toContain(path);
    expect(() => changes.update?.("rich")).toThrow(PackageError);
    expect(() => changes.remove?.("rich")).toThrow(PackageError);
    expect(() => changes.update?.()).toThrow(PackageError);
  });

  it("finds the owner of a command through its recorded file, not its name", async () => {
    const site = join(venv(), "lib", "python3.13", "site-packages");
    mkdirSync(site, { recursive: true });
    const script = file(".venv/bin/demo");
    const impostor = file("elsewhere/demo");
    const link = join(root, "demo-link");
    symlinkSync(script, link);
    const { manager } = uv("environment", (args) => ({
      stdout:
        args[1] === "list"
          ? '[{"name":"demo-pkg","version":"1.0"}]'
          : `Name: demo-pkg\nVersion: 1.0\nLocation: ${site}\nRequires:\nRequired-by:\nFiles:\n  ../../../bin/demo\n  demo/__init__.py\n`,
    }));

    expect(await manager.owner(link)).toEqual([{ name: "demo-pkg", version: "1.0", path: site }]);
    expect(await manager.owner(impostor)).toEqual([]);
    expect(await manager.owner(join(root, "missing"))).toEqual([]);
  });
});

describe("global scope", () => {
  function tool() {
    const script = file("tools/ruff/bin/ruff");
    mkdirSync(join(root, "bin"));
    const link = join(root, "bin", "ruff");
    symlinkSync(script, link);
    const stdout = `ruff v0.1.0 [latest: 0.2.0] (${join(root, "tools/ruff")})\n- ruff (${link})\n`;
    return { script, link, stdout };
  }

  it("lists tools with their executables and newer versions", async () => {
    const { manager } = uv("global", () => ({ stdout: tool().stdout }));

    expect(await manager.outdated()).toEqual([{ name: "ruff", current: "0.1.0", latest: "0.2.0" }]);
  });

  it("owns the installed link and its script, but not a link replaced by another program", async () => {
    const { script, link, stdout } = tool();
    const { manager } = uv("global", () => ({ stdout }));
    const record = { name: "ruff", version: "0.1.0", binaries: ["ruff"], direct: true };

    expect(await manager.owner(link)).toEqual([expect.objectContaining(record)]);
    expect(await manager.owner(script)).toEqual([expect.objectContaining(record)]);
    expect(await manager.owner(file("other/ruff"))).toEqual([]);

    rmSync(link);
    symlinkSync(join(root, "other/ruff"), link);
    expect(await manager.owner(link)).toEqual([]);
  });

  it("does not report a list with a broken tool as complete", async () => {
    const { manager } = uv("global", () => ({
      stderr: "warning: Ignoring malformed tool `black`\n",
    }));

    await expect(manager.list()).rejects.toThrow("malformed tool `black`");
  });

  it("rejects output it cannot read and accepts an empty installation", async () => {
    await expect(uv("global", () => ({ stdout: "surprise\n" })).manager.list()).rejects.toThrow(
      PackageError,
    );
    const empty = uv("global", () => ({ stderr: "No tools installed\n" }));
    expect(await empty.manager.list()).toEqual([]);
  });
});

describe("project scope", () => {
  const tree = JSON.stringify({
    members: [{ name: "app" }, { name: "lib" }, { name: "docs" }],
    resolution: {
      app: { name: "app", version: "0.0.1", dependencies: [{ id: "lib" }, { id: "httpx" }] },
      lib: { name: "lib", version: "0.3.0", dependencies: [{ id: "idna" }] },
      docs: { name: "docs", version: "0.0.1", dependencies: [] },
      httpx: {
        name: "httpx",
        version: "0.27.0",
        latest_version: "0.28.0",
        source: { registry: "https://user:secret@index.example/simple" },
        dependencies: [{ id: "idna" }],
      },
      "httpx[h2]": { name: "httpx", version: "0.27.0", dependencies: [] },
      idna: { name: "idna", version: "3.0", latest_version: "3.0", dependencies: [] },
      workspace: { kind: "workspace", path: "/w", dependencies: [] },
    },
  });

  it("reads dependency groups when uv omits workspace members", async () => {
    const stdout = JSON.stringify({
      resolution: {
        root: { dependencies: [{ id: "lib" }] },
        lib: { name: "lib", version: "1", latest_version: "2" },
      },
    });
    const { manager } = uv("project", () => ({ stdout }));
    await expect(manager.list()).resolves.toEqual([{ name: "lib", version: "1", direct: true }]);
    await expect(manager.outdated()).resolves.toEqual([{ name: "lib", current: "1", latest: "2" }]);
  });

  it("lists locked dependencies and only the outdated ones, without source URLs", async () => {
    const { manager, run } = uv("project", () => ({ stdout: tree }));

    expect(await manager.list()).toEqual([
      { name: "lib", version: "0.3.0", direct: true },
      { name: "httpx", version: "0.27.0", direct: true },
      { name: "idna", version: "3.0", direct: true },
    ]);
    expect(await manager.outdated()).toEqual([
      { name: "httpx", current: "0.27.0", latest: "0.28.0" },
    ]);
    for (const [args] of run.mock.calls) expect(args).toContain("--frozen");
  });

  it("does not echo unparseable output", async () => {
    const { manager } = uv("project", () => ({ stdout: "https://user:secret@index.example" }));

    await expect(manager.list()).rejects.toThrow(/^Cannot parse the JSON output of uv tree$/);
  });

  it("does not pass off an offline check or an unknown package as a clean result", async () => {
    const { manager } = uv("project", () => ({}));

    await expect(manager.why("nothere")).rejects.toThrow(PackageError);
    vi.stubEnv("UV_OFFLINE", "1");
    await expect(manager.outdated()).rejects.toThrow("UV_OFFLINE");
  });

  it("returns audit findings but fails when no audit result was reported", async () => {
    const found = uv("project", () => ({
      code: 1,
      stdout: "Vulnerabilities:\n",
      stderr: "Found 1 known vulnerability and no adverse project statuses in 2 packages\n",
    }));
    expect(await found.manager.audit?.()).toContain("Vulnerabilities:");

    const failed = uv("project", () => ({ code: 1, stderr: "error: resolution failed\n" }));
    await expect(failed.manager.audit?.()).rejects.toThrow(PackageError);
    expect(uv("global", () => ({})).manager.capabilities().audit).toBe(false);
  });

  it("upgrades only a locked package and never widens a named update", () => {
    file("uv.lock", 'version = 1\n\n[[package]]\nname = "typing-extensions"\nversion = "4.0"\n');
    const { changes } = uv("project", () => ({})).manager;

    expect(changes.update?.("Typing_Extensions")).toEqual([
      "sync",
      "--inexact",
      "--upgrade-package",
      "Typing_Extensions",
    ]);
    expect(() => changes.update?.("rich")).toThrow(PackageError);
  });
});
