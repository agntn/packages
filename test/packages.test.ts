import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { invokeTool, type ToolCallContext } from "@agntn/tools";
import { it, expect, onTestFinished } from "vite-plus/test";
import { detect, install, update, create, providers, list } from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { executableNames } from "../src/core/process.ts";
import { packageTools } from "../src/tools.ts";
import extension from "../extensions/omp/packages.ts";
import { ompTestTheme, ompToolContext, registerOmpExtension } from "./fixtures/omp-host.ts";
import { loadPiExtension } from "./fixtures/pi-host.ts";

function project() {
  const cwd = mkdtempSync(join(tmpdir(), "packages-test-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ name: "fixture", packageManager: "pnpm@12.31.0" }),
  );
  return cwd;
}
it("detects a parent workspace but does not guess between ecosystems", async () => {
  const cwd = project();
  const sub = join(cwd, "child");
  mkdirSync(sub);
  writeFileSync(join(sub, "package.json"), "{}");
  expect(detect(sub)).toMatchObject([{ manager: "pnpm", root: cwd }]);
  writeFileSync(join(sub, "Cargo.toml"), "");
  await expect(install("foo", { cwd: sub })).rejects.toThrow("Specify a manager");
  expect(await install("foo", { cwd: sub, manager: "cargo" })).toMatchObject({
    applied: false,
    args: ["add", "foo"],
  });
});
it("does not let package.json select a system installer", async () => {
  const cwd = project();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pacman@7.1.0" }));
  await expect(update(undefined, { cwd })).rejects.toThrow("Unsupported Node.js manager");
});
it("does not silently upgrade the system or run a flag as a package", async () => {
  for (const name of ["--force", "../evil", "a;echo", "https://host/name", "foo@latest", ""])
    await expect(install(name, { manager: "npm" })).rejects.toThrow("bare");
  await expect(update("bash", { manager: "pacman" })).rejects.toThrow();
  expect(await update(undefined, { manager: "pacman" })).toMatchObject({
    args: ["-Syu"],
    applied: false,
  });
  expect(() => create("cargo", { scope: "system" })).toThrow("does not support");
});
it("reports native scope capabilities and rejects already cancelled queries", async () => {
  expect(providers().sort()).toEqual(["cargo", "npm", "pacman", "paru", "pnpm", "uv"]);
  expect(create("cargo", { scope: "global" }).capabilities()).toMatchObject({
    owner: true,
    update: false,
  });
  expect(create("cargo").capabilities()).toMatchObject({ owner: false, update: true });
  await expect(list({ manager: "npm", signal: AbortSignal.abort() })).rejects.toThrow();
});
it("preserves PATHEXT order without appending a second extension", () => {
  expect(executableNames("cargo", ".EXE;.CMD")).toEqual(["cargo.exe", "cargo.cmd"]);
  expect(executableNames("pnpm.CMD", ".EXE;.CMD")).toEqual(["pnpm.CMD"]);
});

it("refuses an upgrade if the approved distribution disappeared during confirmation", async () => {
  const cwd = project();
  const site = process.platform === "win32" ? "Lib" : "lib/python3.13";
  const dist = join(cwd, ".venv", site, "site-packages", "pkg-1.dist-info");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(cwd, ".venv", "pyvenv.cfg"), "");
  const tool = packageTools.find((t) => t.name === "packages_update")!;
  await expect(
    invokeTool(
      tool,
      { cwd, scope: "environment", manager: "uv", name: "pkg", apply: true },
      {
        ask: (async () => {
          rmSync(dist, { recursive: true });
          return { action: "accept", content: { confirm: true } };
        }) as ToolCallContext["ask"],
      },
    ),
  ).rejects.toThrow("not installed");
});

it("never treats an apply flag from a headless client as user approval", async () => {
  const tool = packageTools.find((t) => t.name === "packages_install")!;
  const input = { manager: "npm", name: "is-number", cwd: project(), apply: true };
  await expect(invokeTool(tool, input)).rejects.toThrow("approval");
  await expect(
    invokeTool(tool, input, { ask: async () => ({ action: "decline" }) }),
  ).rejects.toThrow("approval");
});
it("previews without a native manager on PATH and fails on a typo", () => {
  const cli = (...args: readonly string[]) =>
    spawnSync(process.execPath, ["dist/cli.mjs", ...args], {
      env: { ...process.env, PATH: "" },
      encoding: "utf8",
    });
  const preview = cli("install", "ripgrep", "--manager", "pacman", "--json");
  expect(JSON.parse(preview.stdout)).toMatchObject({
    manager: "pacman",
    applied: false,
    args: ["-S", "--needed", "--", "ripgrep"],
  });
  expect(cli("install", "ripgrep", "--manager", "pacman", "--aply").status).toBe(1);
});
it("serves discovery and rejects malformed changes over MCP", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "test", version: "1" });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const tools = (await client.listTools()).tools;
  expect(tools.find((t) => t.name === "packages_install")?.annotations?.readOnlyHint).toBe(false);
  const found = await client.callTool({ name: "packages_detect", arguments: { cwd: project() } });
  expect(JSON.stringify(found.content)).toContain("pnpm");
  expect(
    (
      await client.callTool({
        name: "packages_install",
        arguments: { name: "example", aply: true },
      })
    ).isError,
  ).toBe(true);
});
it("draws a call and a result row for every tool in OMP", async () => {
  const omp = await registerOmpExtension(extension);
  const args = { name: "ripgrep", apply: true };
  const result = { content: [{ type: "text" as const, text: "native output" }], details: {} };
  for (const { name, title } of packageTools) {
    const tool = omp.tool(name);
    const call = tool.renderCall?.(args, { expanded: false, isPartial: true }, ompTestTheme);
    const row = call?.render(80).join("\n");
    expect(row, name).toContain(`accent(${title})`);
    expect(row, name).toContain("name=ripgrep apply=true");
    const view = { expanded: false, isPartial: false };
    const answer = tool.renderResult?.(result, view, ompTestTheme);
    expect(answer?.render(80).join("\n"), name).toContain("native output");
  }
});
it("executes a preview through Pi and OMP without an interactive shell", async () => {
  const pi = await loadPiExtension(resolve("extensions/pi/packages.ts"));
  const omp = await registerOmpExtension(extension);
  const args = { name: "serde", manager: "cargo", cwd: project() };
  const first = await pi
    .tool("packages_install")
    .execute("call", args, undefined, undefined, pi.context);
  const second = await omp
    .tool("packages_install")
    .execute("call", args, undefined, undefined, ompToolContext);
  for (const result of [first, second]) {
    expect(JSON.stringify(result.content)).toContain("Preview: cargo add serde");
    expect(result.details).toMatchObject({ applied: false, scope: "project" });
  }
}, 30000);
