import {
  Manager,
  PackageError,
  type Changes,
  type Context,
  type OutdatedPackage,
  type PackageRecord,
  type Scope,
} from "../core/manager.ts";
import {
  binaries,
  canonical,
  includedGroups,
  owningPackage,
  readManifest,
} from "../core/node-files.ts";
import {
  declaredTree,
  isJson,
  leaf,
  nodeLabel,
  nodeVersion,
  parseJson,
  redact,
  renderAudit,
  renderTree,
  toJson,
  toList,
  toText,
  type Json,
  type TreeNode,
} from "../core/node-json.ts";

interface Reply {
  readonly value: unknown;
  readonly code: number;
}

interface Dependency {
  readonly name: string;
  readonly group: string;
  readonly entry: Json;
}

// `unsavedDependencies` are installed but no longer declared.
const GROUPS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "unsavedDependencies",
] as const;

const changes: Record<"project" | "workspace" | "global", Changes> = {
  project: {
    install: (name) => ["add", name],
    remove: (name) => ["remove", name],
    update: (name) => ["update", ...(name === undefined ? [] : [name])],
    sync: () => ["install", "--frozen-lockfile"],
    clean: () => ["prune"],
  },
  workspace: {
    install: (name) => ["add", "--workspace-root", name],
    remove: (name) => ["remove", "-r", name],
    update: (name) => ["update", "-r", ...(name === undefined ? [] : [name])],
    sync: () => ["install", "--frozen-lockfile", "-r"],
    clean: () => ["prune"],
  },
  global: {
    install: (name) => ["add", "-g", name],
    remove: (name) => ["remove", "-g", name],
    update: (name) => ["update", "-g", ...(name === undefined ? [] : [name])],
    clean: () => ["store", "prune"],
  },
};

const scopeFlags: Partial<Record<Scope, readonly string[]>> = {
  workspace: ["-r"],
  global: ["-g"],
};

function grouped(node: Json): readonly Dependency[] {
  return GROUPS.flatMap((group) =>
    Object.entries(toJson(node[group] ?? {}, "pnpm list")).map(([name, entry]) => ({
      name,
      group,
      entry: toJson(entry, "pnpm list"),
    })),
  );
}

// Every package below a list node, for `--depth=Infinity` trees.
function nested(node: Json): readonly PackageRecord[] {
  return grouped(node).flatMap(({ name, entry }) => {
    const { path } = entry;
    const own = typeof path === "string" ? [{ name, path }] : [];
    return [...own, ...nested(entry)];
  });
}

// pnpm lists nothing for an uninstalled project, so compare with what it declares.
async function assertInstalled(project: Json): Promise<void> {
  const directory = toText(project["path"], "pnpm list");
  const manifest = await readManifest(directory);
  if (!manifest) return;
  const keys = (field: string): readonly string[] =>
    Object.keys(toJson(manifest[field] ?? {}, "package.json"));
  const optional = new Set(keys("optionalDependencies"));
  const present = new Set(grouped(project).map(({ name }) => name));
  const absent = ["dependencies", "devDependencies"].flatMap((group) =>
    keys(group)
      .filter((name) => !present.has(name) && !optional.has(name))
      .map((name) => ({ group, name })),
  );
  if (!absent.length) return;
  const included = await includedGroups(directory);
  const missing = absent.filter(({ group }) => included[group] !== false).map(({ name }) => name);
  if (missing.length > 0) {
    throw new PackageError(
      `pnpm: declared dependencies are not installed: ${missing.join(", ")}. Run sync first.`,
    );
  }
}

async function installedManifest(name: string, path: string): Promise<Json> {
  const manifest = await readManifest(path);
  if (!manifest) throw new PackageError(`pnpm: ${name} is listed but missing on disk`);
  return manifest;
}

// The installed package.json is the source for versions of `link:` and `file:` entries.
async function described(name: string, path: string, direct?: boolean): Promise<PackageRecord> {
  const manifest = await installedManifest(name, path);
  const { description } = manifest;
  return {
    name,
    version: nodeVersion(manifest["version"]),
    path,
    description: typeof description === "string" ? description : undefined,
    direct,
    binaries: binaries(
      typeof manifest["name"] === "string" ? manifest["name"] : name,
      manifest["bin"],
    ),
  };
}

// pnpm 10 reports project roots, not the matching instances returned by newer versions.
function whyInstances(roots: readonly Json[], wanted: string): readonly Json[] {
  const matches = new Map<
    string,
    { name: string; path: string; version: unknown; dependents: Json[] }
  >();
  function visit(parent: Json, origin: Json) {
    for (const { name, group, entry } of grouped(parent)) {
      const edge = { ...origin, depField: group };
      if (name === wanted) {
        const path = toText(entry["path"], "pnpm why");
        const match = matches.get(path) ?? {
          name,
          path,
          version: entry["version"],
          dependents: [] as Json[],
        };
        match.dependents.push(edge);
        matches.set(path, match);
      }
      visit(entry, { name, version: entry["version"], dependents: [edge] });
    }
  }
  for (const root of roots) visit(root, { name: root["name"], version: root["version"] });
  return [...matches.values()];
}

function dependents(node: Json): readonly TreeNode[] {
  return toList(node["dependents"] ?? [], "pnpm why").map((from) => {
    const version = from["version"] ? `@${toText(from["version"], "pnpm why")}` : "";
    const origin = `${from["name"] ? toText(from["name"], "pnpm why") : "project root"}${version}`;
    const requires = from["requires"] ? ` requires ${toText(from["requires"], "pnpm why")}` : "";
    const field = from["depField"] ? ` [${toText(from["depField"], "pnpm why")}]` : "";
    return { label: `${origin}${requires}${field}`, children: dependents(from) };
  });
}

async function explained(name: string, instance: Json): Promise<TreeNode> {
  const path = toText(instance["path"], "pnpm why");
  const version = nodeVersion(instance["version"]);
  const installed =
    version && /^(?:file|link):/.test(version)
      ? (await installedManifest(name, path))["version"]
      : version;
  return {
    label: `${nodeLabel(name, installed)} (${path})`,
    children: dependents(instance),
  };
}

// Recursive output suffixes repeated names with `@version` and ` (dev)`.
function outdatedName(key: string): string {
  const name = key.replace(/ \([^)]*\)$/, "");
  const version = name.lastIndexOf("@");
  return version > 0 ? name.slice(0, version) : name;
}

function outdatedRecords(key: string, value: unknown, scope: Scope): readonly OutdatedPackage[] {
  const entry = toJson(value, "pnpm outdated");
  const found = {
    name: outdatedName(key),
    current: toText(entry["current"], "pnpm outdated"),
    wanted: toText(entry["wanted"], "pnpm outdated"),
    latest: toText(entry["latest"], "pnpm outdated"),
  };
  if (scope !== "workspace") return [found];
  return toList(entry["dependentPackages"], "pnpm outdated").map((dependent) => ({
    ...found,
    workspace: toText(dependent["name"] || dependent["location"], "pnpm outdated"),
  }));
}

function advisory(value: unknown): TreeNode {
  const item = toJson(value, "pnpm audit");
  const field = (name: string): string => toText(item[name], "pnpm audit");
  const findings = toList(item["findings"], "pnpm audit").map((finding) => {
    const paths = finding["paths"];
    const first = Array.isArray(paths) ? String(paths[0]) : "unknown path";
    return leaf(`installed ${toText(finding["version"], "pnpm audit")} via ${first}`);
  });
  return {
    label: `${field("module_name")} ${field("vulnerable_versions")} [${field("severity")}] fixed in ${field("patched_versions")}`,
    children: [leaf(`${field("title")} ${field("url")}`), ...findings],
  };
}

function failure(command: string, value: unknown): PackageError | undefined {
  if (!isJson(value) || !isJson(value["error"])) return undefined;
  const { code, message } = value["error"];
  if (typeof code !== "string" || typeof message !== "string") return undefined;
  return new PackageError(`pnpm ${command} failed: ${code}: ${redact(message)}`);
}

export class Pnpm extends Manager {
  static readonly key = "pnpm";
  static readonly ecosystem = "npm";
  static readonly scopes = ["project", "workspace", "global"] as const;

  override readonly changes: Changes;

  constructor(context: Context) {
    super(context);
    const { scope } = context;
    this.changes = changes[scope === "workspace" || scope === "global" ? scope : "project"];
    // pnpm has no audit of the global install.
    if (scope === "global") this.audit = undefined;
  }

  override async list(): Promise<readonly PackageRecord[]> {
    const projects = await this.#projects("0");
    const workspace = this.context.scope === "workspace";
    const records = await Promise.all(
      projects.map(async (project) => {
        if (this.context.scope !== "global") await assertInstalled(project);
        return Promise.all(
          grouped(project).map(async ({ name, group, entry }) => {
            const path = toText(entry["path"], "pnpm list");
            const found = await described(name, path, group !== "unsavedDependencies");
            return workspace
              ? { ...found, workspace: toText(project["name"] || project["path"], "pnpm list") }
              : found;
          }),
        );
      }),
    );
    return records.flat();
  }

  // Direct dependencies from `list`, plus transitive copies that only `why` reports.
  override async get(name: string): Promise<readonly PackageRecord[]> {
    const direct = (await this.list()).filter((item) => item.name === name);
    const seen = new Set(
      await Promise.all(direct.flatMap((item) => (item.path ? [canonical(item.path)] : []))),
    );
    const transitive = await Promise.all(
      (await this.#why(name)).map(async (instance) => {
        const path = toText(instance["path"], "pnpm why");
        return seen.has(await canonical(path)) ? [] : [await described(name, path, false)];
      }),
    );
    return [...direct, ...transitive.flat()];
  }

  override async owner(path: string): Promise<readonly PackageRecord[]> {
    /** pnpm isolates global commands in separate trees and rejects a merged recursive list. */
    const depth = this.context.scope === "global" ? "0" : "Infinity";
    const installed = (await this.#projects(depth)).flatMap((project) => nested(project));
    const found = await owningPackage(path, installed);
    if (!found?.path) return [];
    return [await described(found.name, found.path)];
  }

  override async why?(name: string): Promise<string> {
    const instances = await this.#why(name);
    if (instances.length > 0) {
      return renderTree(await Promise.all(instances.map((instance) => explained(name, instance))));
    }
    // `pnpm why` leaves out `link:` dependencies and cannot tell uninstalled from unused.
    const linked = (await this.list()).filter((item) => item.name === name);
    if (linked.length === 0) return `No installed copy of ${name}`;
    return renderTree(
      linked.map((item) => ({
        label: `${nodeLabel(name, item.version)} (${item.path})`,
        children: [leaf(`linked dependency of ${item.workspace ?? "project root"}`)],
      })),
    );
  }

  override async dependencies?(name: string): Promise<string> {
    const copies = new Map((await this.get(name)).map((item) => [item.path ?? "", item]));
    if (copies.size === 0) return `No installed copy of ${name}`;
    const trees = await Promise.all(
      [...copies].map(async ([path, item]) =>
        declaredTree(
          `${nodeLabel(name, item.version)} (${path})`,
          await installedManifest(name, path),
        ),
      ),
    );
    return renderTree(trees);
  }

  override async outdated?(): Promise<readonly OutdatedPackage[]> {
    // Without an install, pnpm reports resolved versions as current; `list` rejects that.
    if (this.context.scope !== "global") await this.list();
    const reply = await this.#json(["outdated", "--format", "json"]);
    const found = Object.entries(toJson(reply.value, "pnpm outdated")).flatMap(([key, value]) =>
      outdatedRecords(key, value, this.context.scope),
    );
    if (reply.code !== 0 && found.length === 0) {
      throw new PackageError("pnpm outdated failed without reporting a reason");
    }
    return found;
  }

  override async audit?(): Promise<string> {
    const { value } = await this.#json(["audit", "--json"]);
    const body = toJson(value, "pnpm audit");
    const metadata = toJson(body["metadata"], "pnpm audit");
    const found = Object.values(toJson(body["advisories"], "pnpm audit"));
    return renderAudit(
      metadata["vulnerabilities"],
      found.map((item) => advisory(item)),
    );
  }

  // `pnpm why` prints nothing at all when the project has no dependencies.
  async #why(name: string): Promise<readonly Json[]> {
    const { value, code } = await this.#json(["why", "--json", name]);
    if (code !== 0) throw new PackageError("pnpm why failed without reporting a reason");
    const rows = value === undefined ? [] : toList(value, "pnpm why");
    return rows.every((row) => Array.isArray(row["dependents"])) ? rows : whyInstances(rows, name);
  }

  async #projects(depth: "0" | "Infinity"): Promise<readonly Json[]> {
    const { value, code } = await this.#json(["list", "--json", `--depth=${depth}`]);
    if (code !== 0) throw new PackageError("pnpm list failed without reporting a reason");
    return toList(value, "pnpm list");
  }

  async #json(args: readonly string[]): Promise<Reply> {
    const command = args[0] ?? "";
    const flags = scopeFlags[this.context.scope] ?? [];
    const { stdout, code } = await this.context.run([...args, ...flags], { accept: [0, 1] });
    const value = stdout.trim() === "" ? undefined : parseJson(stdout, `pnpm ${command}`);
    const error = failure(command, value);
    if (error) throw error;
    return { value, code };
  }
}
