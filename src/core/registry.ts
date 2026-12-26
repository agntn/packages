import { resolve } from "node:path";
import { Cargo } from "../managers/cargo.ts";
import { Npm } from "../managers/npm.ts";
import { Pacman } from "../managers/pacman.ts";
import { Paru } from "../managers/paru.ts";
import { Pnpm } from "../managers/pnpm.ts";
import { Uv } from "../managers/uv.ts";
import { detect } from "./detect.ts";
import { nearestVenv } from "./uv-venv.ts";
import {
  PackageError,
  type Scope,
  type ManagerConstructor,
  type Manager,
  type Ecosystem,
} from "./manager.ts";
import { executables, runner } from "./process.ts";

const builtins: readonly ManagerConstructor[] = [Npm, Pnpm, Pacman, Paru, Uv, Cargo];
const registry = new Map(builtins.map((cls) => [cls.key, cls]));
export const providers = () => [...registry.keys()];
export const has = (key: string) => registry.has(key);
export function register(cls: ManagerConstructor): void {
  if (!/^[a-z][a-z0-9-]*$/.test(cls.key) || !cls.scopes.length || has(cls.key))
    throw new PackageError("Expected a new manager key and at least one scope");
  registry.set(cls.key, cls);
}

export interface Options {
  readonly manager?: string;
  readonly cwd?: string;
  readonly scope?: Scope;
  readonly signal?: AbortSignal;
}

function infer(options: Options): string {
  const projects = detect(options.cwd);
  if (projects.length !== 1)
    throw new PackageError(
      "Specify a manager: " + (projects.map((p) => p.manager).join(", ") || "no project detected"),
    );
  const project = projects[0]!;
  if (
    project.evidence === "package.json#packageManager" &&
    registry.get(project.manager)?.ecosystem !== "npm"
  )
    throw new PackageError(`Unsupported Node.js manager: ${project.manager}`);
  return project.manager;
}

export function target(options: Options) {
  options.signal?.throwIfAborted();
  const key = options.manager ?? infer(options);
  const cls = registry.get(key);
  if (!cls) throw new PackageError(`Unknown manager: ${key}`);
  const scope = options.scope ?? cls.scopes[0]!;
  if (!cls.scopes.includes(scope)) throw new PackageError(`${key} does not support ${scope} scope`);
  const cwd = resolve(options.cwd ?? ".");
  const instance = new cls({ cwd, scope, run: runner(key, cwd, options.signal) });
  return { manager: key, scope, cwd, instance, ecosystem: cls.ecosystem };
}

export const create = (manager: string, options: Omit<Options, "manager"> = {}) =>
  target({ ...options, manager }).instance;
export interface Target {
  readonly manager: string;
  readonly scope: Scope;
  readonly cwd: string;
  readonly instance: Readonly<Manager>;
  readonly ecosystem: Ecosystem;
}

export async function managers(options: Pick<Options, "cwd" | "signal"> = {}) {
  const cwd = resolve(options.cwd ?? ".");
  return Promise.all(
    [...registry.values()].map(async (cls) => {
      const manager = cls.key;
      const scopes = cls.scopes.map((scope) => ({
        scope,
        capabilities: create(manager, { ...options, scope }).capabilities(),
      }));
      const path = executables(manager, cwd)[0];
      const info = { manager, scopes, ecosystem: cls.ecosystem, path, version: undefined };
      if (!path) return { ...info, available: false };
      try {
        const { stdout } = await runner(manager, cwd, options.signal)(["--version"]);
        const version = stdout.match(/\bv?(\d+\.\d+[.\w+-]*)/)?.[1];
        return { ...info, available: true, version };
      } catch (error) {
        options.signal?.throwIfAborted();
        return { ...info, available: false, error: String(error) };
      }
    }),
  );
}

export function targets(options: Options, operation: "owner" | "list" | "outdated"): Target[] {
  if (options.manager) throw new PackageError("Choose a manager or all managers, not both");
  const projects = detect(options.cwd);
  const available = [...registry.values()].filter(
    (cls) => executables(cls.key, resolve(options.cwd ?? ".")).length,
  );
  const preferred = operation === "outdated" ? "paru" : "pacman";
  const selected = available.filter(
    (cls) =>
      cls.ecosystem !== "alpm" ||
      cls.key === preferred ||
      !available.some((other) => other.key === preferred),
  );
  return selected.flatMap((cls) =>
    cls.scopes
      .filter((scope) => {
        if (options.scope) return scope === options.scope;
        if (scope === "global" || scope === "system") return true;
        if (scope === "environment")
          return (
            operation === "owner" && cls.key === "uv" && !!nearestVenv(resolve(options.cwd ?? "."))
          );
        return scope === "project" && projects.some((p) => p.manager === cls.key);
      })
      .map((scope) => target({ ...options, scope, manager: cls.key })),
  );
}
