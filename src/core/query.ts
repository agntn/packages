import { resolve, sep } from "node:path";
import { buildPURL } from "@agntn/registries";
import {
  PackageError,
  type Ecosystem,
  type Scope,
  type PackageRecord,
  type OutdatedPackage,
} from "./manager.ts";
import { executables } from "./process.ts";
import { target, targets, type Options, type Target } from "./registry.ts";

export interface Query extends Options {
  readonly all?: boolean;
}
export interface Source {
  readonly manager: string;
  readonly scope: Scope;
  readonly ecosystem: Ecosystem;
}
export interface Failure extends Source {
  readonly error: string;
}
export interface Inventory<T> {
  readonly items: readonly (T & Source & { readonly purl: string })[];
  readonly failures: readonly Failure[];
  readonly sources: readonly Source[];
}

const names = {
  npm: /^(?:@[a-z\d~][\w.~-]*\/)?[a-z\d~][\w.~-]*$/i,
  alpm: /^[a-z\d_+][\w.+-]*$/i,
  pypi: /^[a-z\d](?:[\w.-]*[a-z\d])?$/i,
  cargo: /^[a-z\d_][\w-]*$/i,
};
export function packageName(name: string, ecosystem: Ecosystem) {
  if (typeof name !== "string" || !names[ecosystem].test(name))
    throw new PackageError(
      `Expected a bare ${ecosystem} package name, not a flag, path or version`,
    );
  return name;
}

function identify(item: PackageRecord | OutdatedPackage, source: Source) {
  const type = source.ecosystem;
  const version = "current" in item ? item.current : item.version;
  const split = type === "npm" ? item.name.indexOf("/") : -1;
  return buildPURL({
    type,
    version,
    name: item.name.slice(split + 1),
    namespace: split < 0 ? undefined : item.name.slice(0, split),
  });
}

async function collect<T extends PackageRecord | OutdatedPackage>(
  query: Query,
  request: {
    readonly op: "list" | "outdated" | "owner";
    readonly read: (t: Target) => Promise<readonly T[]>;
  },
): Promise<Inventory<T>> {
  const selected = query.all ? targets(query, request.op) : [target(query)];
  if (!selected.length) throw new PackageError("No matching package managers on PATH");
  const results = await Promise.allSettled(selected.map(request.read));
  query.signal?.throwIfAborted();
  const sources: Source[] = [];
  const failures: Failure[] = [];
  const items: Array<T & Source & { purl: string }> = [];
  results.forEach((result, index) => {
    const { manager, scope, ecosystem } = selected[index]!;
    const source = { manager, scope, ecosystem };
    if (result.status === "rejected") {
      if (!query.all) throw result.reason;
      failures.push({ ...source, error: String(result.reason) });
    } else {
      sources.push(source);
      for (const row of result.value)
        items.push(Object.assign({ purl: identify(row, source) }, row, source));
    }
  });
  if (!sources.length)
    throw new PackageError(failures.map((f) => `${f.manager}/${f.scope}: ${f.error}`).join("; "));
  return { items, sources, failures };
}

export const list = (options: Query = {}) =>
  collect(options, { op: "list", read: (t) => t.instance.list() });
export const get = (name: string, options: Query = {}) =>
  collect(options, {
    op: "list",
    read: async (t) => t.instance.get(packageName(name, t.ecosystem)),
  });
export const outdated = (options: Query = {}) =>
  collect(options, {
    op: "outdated",
    read: async (t) => {
      if (!t.instance.outdated)
        throw new PackageError(`No outdated query for ${t.manager}/${t.scope}`);
      return t.instance.outdated();
    },
  });

export async function owner(file: string, options: Options = {}) {
  if (!file || file.includes("\0")) throw new PackageError("Expected a file path or command");
  const cwd = resolve(options.cwd ?? ".");
  const paths =
    file.includes("/") || file.includes(sep) ? [resolve(cwd, file)] : executables(file, cwd);
  if (!paths.length) throw new PackageError(`Command not found on PATH: ${file}`);
  const failures: Failure[] = [];
  const result = await collect(
    { ...options, all: !options.manager },
    {
      op: "owner",
      read: async (t) => {
        const items: Array<PackageRecord & { file: string }> = [];
        if (!t.instance.owner) throw new PackageError(`No owner query for ${t.manager}/${t.scope}`);
        const errors: string[] = [];
        for (const path of paths) {
          try {
            for (const row of await t.instance.owner(path)) items.push({ ...row, file: path });
          } catch (error) {
            options.signal?.throwIfAborted();
            errors.push(`${path}: ${String(error)}`);
          }
        }
        if (errors.length === paths.length) throw new PackageError(errors.join("; "));
        if (errors.length)
          failures.push({
            manager: t.manager,
            scope: t.scope,
            ecosystem: t.ecosystem,
            error: errors.join("; "),
          });
        return items;
      },
    },
  );
  return { ...result, paths, failures: [...result.failures, ...failures] };
}

function tree(operation: "why" | "dependencies", name: string, options: Options) {
  const t = target(options);
  if (!t.instance[operation])
    throw new PackageError(`${t.manager}/${t.scope} does not support ${operation}`);
  return t.instance[operation](packageName(name, t.ecosystem));
}
export const why = (name: string, options: Options = {}) => tree("why", name, options);
export const dependencies = (name: string, options: Options = {}) =>
  tree("dependencies", name, options);
export function audit(options: Options = {}) {
  const t = target(options);
  if (!t.instance.audit) throw new PackageError(`${t.manager}/${t.scope} does not support audit`);
  return t.instance.audit();
}
