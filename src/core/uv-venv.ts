import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PackageError } from "./manager.ts";

/**
 * PEP 503 name normalization.
 *
 * @param name - Package name in any spelling.
 * @returns {string} The canonical spelling.
 */
export function normalizeName(name: string): string {
  return name.toLowerCase().replaceAll(/[-_.]+/g, "-");
}

function findUp(start: string, entry: string): string | undefined {
  if (existsSync(join(start, entry))) return start;
  const parent = dirname(start);
  return parent === start ? undefined : findUp(parent, entry);
}

/**
 * Nearest `.venv`, as uv discovers it. Never a system interpreter.
 *
 * @param cwd - Directory the search starts in.
 * @returns {string} Path of the virtual environment.
 */
export function findVenv(cwd: string): string {
  const venv = nearestVenv(cwd);
  if (venv === undefined)
    throw new PackageError("No virtual environment found (.venv); create one with `uv venv`");
  return venv;
}

export function nearestVenv(cwd: string) {
  const root = findUp(cwd, ".venv");
  return root && existsSync(join(root, ".venv", "pyvenv.cfg")) ? join(root, ".venv") : undefined;
}

/**
 * Directory holding `uv.lock`, which is the workspace root.
 *
 * @param cwd - Directory the search starts in.
 * @returns {string} The nearest directory with a lockfile.
 */
export function findLockRoot(cwd: string): string {
  const root = findUp(cwd, "uv.lock");
  if (root === undefined) throw new PackageError("No uv.lock found; run `uv lock` first");
  return root;
}

function sitePackages(venv: string): readonly string[] {
  if (process.platform === "win32") return [join(venv, "Lib", "site-packages")];
  const lib = join(venv, "lib");
  return readdirSync(lib)
    .filter((entry) => entry.startsWith("python"))
    .map((entry) => join(lib, entry, "site-packages"));
}

/**
 * Guards mutations that uv would otherwise turn into a fresh install or a silent no-op.
 *
 * @param venv - Virtual environment to look in.
 * @param name - Package that has to be there.
 */
export function assertInstalled(venv: string, name: string): void {
  const wanted = normalizeName(name);
  const installed = sitePackages(venv)
    .flatMap((dir) => readdirSync(dir))
    .some((entry) => {
      const found = /^(.+?)-\d[^-]*(?:-py[\d.]+)?\.(?:dist|egg)-info$/.exec(entry)?.[1];
      return found !== undefined && normalizeName(found) === wanted;
    });
  if (!installed) throw new PackageError(`${name} is not installed in the virtual environment`);
}

/**
 * uv accepts `--upgrade-package` for unknown names and changes nothing, so refuse them here.
 *
 * @param cwd - Directory inside the project.
 * @param name - Package that has to be locked.
 */
export function assertLocked(cwd: string, name: string): void {
  const lock = readFileSync(join(findLockRoot(cwd), "uv.lock"), "utf8");
  const wanted = normalizeName(name);
  const locked = [...lock.matchAll(/^\[\[package\]\]\r?\nname = "([^"]+)"/gm)].some(
    (match) => normalizeName(match[1]!) === wanted,
  );
  if (!locked) throw new PackageError(`${name} is not in uv.lock`);
}
