import { execFile, spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { PackageError, type Run, type CommandOutput } from "./manager.ts";

export function executables(name: string, cwd: string): string[] {
  const dirs = name.includes("/") ? [""] : (process.env.PATH ?? "").split(delimiter);
  const seen = new Set<string>();
  return dirs
    .map((dir) => resolve(cwd, dir, name))
    .filter((path) => {
      try {
        accessSync(path, constants.X_OK);
        const directory = realpathSync(dirname(path));
        if (seen.has(directory) || !statSync(path).isFile()) return false;
        seen.add(directory);
        return true;
      } catch {
        return false;
      }
    });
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
    const child = execFile(
      binary,
      args,
      {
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
  const child = spawn(plan.manager, plan.args, {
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
