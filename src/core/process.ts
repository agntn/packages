import { execFile, spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, resolve, sep } from "node:path";
import { PackageError, type Run, type CommandOutput } from "./manager.ts";

export function executableNames(name: string, extensions: string): string[] {
  const suffixes = extensions.toLowerCase().split(";").filter(Boolean);
  return suffixes.some((ext) => name.toLowerCase().endsWith(ext))
    ? [name]
    : suffixes.map((ext) => name + ext);
}

function runnable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function candidates(name: string) {
  return process.platform === "win32"
    ? executableNames(name, process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    : [name];
}

export function executables(name: string, cwd: string): string[] {
  const names = candidates(name);
  const dirs =
    name.includes("/") || name.includes(sep) ? [""] : (process.env.PATH ?? "").split(delimiter);
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const dir of dirs) {
    const base = resolve(cwd, process.platform === "win32" ? dir.replaceAll(/^"|"$/g, "") : dir);
    const matches = names.map((entry) => resolve(base, entry)).filter(runnable);
    if (!matches.length) continue;
    const directory = realpathSync(base);
    if (seen.has(directory)) continue;
    seen.add(directory);
    paths.push(...matches);
  }
  return paths;
}

interface Invocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: { readonly windowsVerbatimArguments?: boolean };
}

function invocation(command: string, args: readonly string[], cwd: string): Invocation {
  if (process.platform !== "win32") return { command, args };
  const file = executables(command, cwd)[0];
  if (!file) throw new PackageError(`Command not found on PATH: ${command}`);
  if (!/\.(?:bat|cmd)$/i.test(file)) return { command: file, args };
  // Keep execFile's output bound and abort handling while escaping cmd shims like cross-spawn.
  const shims = createRequire(import.meta.url)("cross-spawn") as {
    _parse(file: string, args: readonly string[]): Invocation;
  };
  return shims._parse(file, args);
}

function accepted(
  error: Readonly<{ killed?: boolean; code?: number | string }>,
  codes?: readonly number[],
) {
  return !error.killed && typeof error.code === "number" && codes?.includes(error.code);
}

export function runner(manager: string, cwd: string, signal?: AbortSignal): Run {
  return async (args, options) => {
    const { promise, resolve: accept, reject } = Promise.withResolvers<CommandOutput>();
    signal?.throwIfAborted();
    const binary = options?.binary ?? manager;
    const call = invocation(binary, args, cwd);
    const child = execFile(
      call.command,
      call.args,
      {
        ...call.options,
        cwd,
        signal,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        timeout: 120000,
        env: { ...process.env, LC_ALL: "C", NO_COLOR: "1", RUSTUP_AUTO_INSTALL: "0" },
      },
      (error, stdout, stderr) => {
        if (signal?.aborted) return reject(signal.reason);
        const code = error?.code ?? 0;
        if (error && !accepted(error, options?.accept)) {
          return reject(
            new PackageError(
              `${binary} ${args[0]} failed (${error.signal ?? code}). Check the working directory and run the native command for diagnostics.`,
            ),
          );
        }
        accept({ stdout, stderr, code: Number(code) });
      },
    );
    child.stdin?.end();
    return promise;
  };
}

export interface Plan {
  readonly manager: string;
  readonly cwd: string;
  readonly args: readonly string[];
}

export async function execute(
  plan: Plan,
  options: { readonly interactive?: boolean; readonly signal?: AbortSignal },
): Promise<void> {
  options.signal?.throwIfAborted();
  const { promise, resolve: done, reject } = Promise.withResolvers<void>();
  const call = invocation(plan.manager, plan.args, plan.cwd);
  const child = spawn(call.command, call.args, {
    ...call.options,
    cwd: plan.cwd,
    signal: options.signal,
    stdio: options.interactive ? "inherit" : "ignore",
  });
  child.on("error", (error) =>
    reject(options.signal?.reason ?? new PackageError(`${plan.manager}: ${error.message}`)),
  );
  child.on("close", (code, signal) => {
    if (code === 0) done();
    else
      reject(
        new PackageError(
          `${plan.manager} failed (${signal ?? code}). Check the native command and permissions.`,
        ),
      );
  });
  return promise;
}
