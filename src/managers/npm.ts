import {
  Manager,
  PackageError,
  type Changes,
  type Context,
  type OutdatedPackage,
  type PackageRecord,
} from "../core/manager.ts";
import { binaries, canonical, owningPackage } from "../core/node-files.ts";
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

const projectChanges: Changes = {
  install: (name) => ["install", name],
  remove: (name) => ["uninstall", name],
  update: (name) => ["update", ...(name === undefined ? [] : [name])],
  sync: () => ["ci"],
  clean: () => ["prune"],
};

const globalChanges: Changes = {
  install: (name) => ["install", "-g", name],
  remove: (name) => ["uninstall", "-g", name],
  update: (name) => ["update", "-g", ...(name === undefined ? [] : [name])],
  clean: () => ["cache", "clean", "--force"],
};

function reported(value: unknown): Json | undefined {
  if (!isJson(value) || !isJson(value["error"])) return undefined;
  return "summary" in value["error"] ? value : undefined;
}

// Counts `missing:`, `invalid:` and `extraneous:` lines without repeating their specs.
function problems(value: unknown): string {
  const counts = new Map<string, number>();
  for (const problem of Array.isArray(value) ? value : []) {
    const kind = String(problem).split(":", 1)[0] ?? "unknown";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(([kind, count]) => `${count} ${kind}`).join(", ");
}

function failure(command: string, body: Json): PackageError {
  const error = toJson(body["error"], `npm ${command}`);
  if (error["code"] === "ELSPROBLEMS") {
    return new PackageError(
      `npm ${command}: the installed tree is invalid (${problems(body["problems"])}). Run npm ${command} for details.`,
    );
  }
  const reason = [error["code"], error["summary"] || body["message"]]
    .filter((part) => typeof part === "string" && part !== "")
    .join(": ");
  return new PackageError(`npm ${command} failed: ${redact(reason) || "no reason reported"}`);
}

function record(name: string, entry: Json, direct: boolean): PackageRecord {
  const { path, description } = entry;
  return {
    name,
    version: nodeVersion(entry["version"]),
    path: typeof path === "string" ? path : undefined,
    description: typeof description === "string" ? description : undefined,
    direct,
    binaries: binaries(name, entry["bin"]),
  };
}

function queried(node: Json): PackageRecord {
  const from = node["from"];
  const location = toText(node["location"], "npm query");
  const installed = location.split(/(?:^|\/)node_modules\//).at(-1);
  const name = installed && installed !== location ? installed : toText(node["name"], "npm query");
  return record(name, node, Array.isArray(from) && from.includes(""));
}

function selector(name: string) {
  return `#${name.replaceAll(/[.~]/g, "\\$&")}`;
}

function dependents(node: Json): readonly TreeNode[] {
  return toList(node["dependents"] ?? [], "npm explain").map((edge) => {
    const from = toJson(edge["from"], "npm explain");
    const origin =
      typeof from["name"] === "string" ? nodeLabel(from["name"], from["version"]) : "project root";
    const spec = `${toText(edge["name"], "npm explain")}@${toText(edge["spec"], "npm explain")}`;
    return {
      label: `${origin} requires ${spec} (${toText(edge["type"], "npm explain")})`,
      children: dependents(from),
    };
  });
}

function explained(node: Json): TreeNode {
  const id = nodeLabel(toText(node["name"], "npm explain"), node["version"]);
  return {
    label: `${id} (${toText(node["location"], "npm explain")})`,
    children: dependents(node),
  };
}

function outdatedEntry(name: string, entry: Json): OutdatedPackage {
  if (typeof entry["current"] !== "string") {
    throw new PackageError(`npm outdated: ${name} is declared but not installed`);
  }
  return {
    name,
    current: entry["current"],
    wanted: toText(entry["wanted"], "npm outdated"),
    latest: toText(entry["latest"], "npm outdated"),
  };
}

function fix(value: unknown): string {
  if (!isJson(value)) return value ? "available" : "none";
  return `${toText(value["name"], "npm audit")}@${toText(value["version"], "npm audit")}`;
}

function advisory(via: unknown): TreeNode {
  if (typeof via === "string") return leaf(`via ${via}`);
  const source = toJson(via, "npm audit");
  return leaf(`${toText(source["title"], "npm audit")} ${toText(source["url"], "npm audit")}`);
}

function vulnerability(entry: unknown): TreeNode {
  const item = toJson(entry, "npm audit");
  const id = `${toText(item["name"], "npm audit")} ${toText(item["range"], "npm audit")}`;
  const direct = item["isDirect"] === true ? ", direct" : "";
  const via = item["via"];
  if (!Array.isArray(via)) throw new PackageError("npm audit returned an unexpected JSON shape");
  return {
    label: `${id} [${toText(item["severity"], "npm audit")}${direct}] fix: ${fix(item["fixAvailable"])}`,
    children: via.map((source) => advisory(source)),
  };
}

export class Npm extends Manager {
  static readonly key = "npm";
  static readonly ecosystem = "npm";
  static readonly scopes = ["project", "global"] as const;

  override readonly changes: Changes;

  constructor(context: Context) {
    super(context);
    const global = context.scope === "global";
    this.changes = global ? globalChanges : projectChanges;
    // `npm explain` finds nothing in the global tree and `npm audit` refuses it.
    if (global) {
      this.why = undefined;
      this.audit = undefined;
    }
  }

  override async list(): Promise<readonly PackageRecord[]> {
    const reply = await this.#json(["ls", "--long", "--depth=0"]);
    if (!reply) return [];
    if (reply.code !== 0) throw new PackageError("npm ls failed without reporting a reason");
    const tree = toJson(reply.value, "npm ls");
    return Object.entries(toJson(tree["dependencies"] ?? {}, "npm ls")).flatMap(([name, value]) => {
      const entry = toJson(value, "npm ls");
      // Absent optional packages have no path. Private links may have a path but no version.
      return entry["version"] === undefined && !entry["path"]
        ? []
        : [record(name, entry, entry["extraneous"] !== true)];
    });
  }

  override async get(name: string): Promise<readonly PackageRecord[]> {
    return (await this.#installed(name)).map(({ item }) => item);
  }

  override async owner(path: string): Promise<readonly PackageRecord[]> {
    const installed = (await this.#installed()).map(({ item }) => item);
    const found = await owningPackage(path, installed);
    return found ? [found] : [];
  }

  override async why?(name: string): Promise<string> {
    const { value, code } = await this.#send(["explain", name]);
    const body = reported(value);
    if (body) {
      const summary = toJson(body["error"], "npm explain")["summary"];
      if (String(summary).startsWith("No dependencies found matching")) {
        return `No installed copy of ${name}`;
      }
      throw failure("explain", body);
    }
    if (code !== 0) throw new PackageError("npm explain failed without reporting a reason");
    return renderTree(toList(value, "npm explain").map((node) => explained(node)));
  }

  override async dependencies?(name: string): Promise<string> {
    const nodes = await this.#installed(name);
    if (nodes.length === 0) return `No installed copy of ${name}`;
    return renderTree(
      nodes.map(({ item, node }) => {
        const id = nodeLabel(name, item.version);
        return declaredTree(`${id} (${toText(item.path, "npm query")})`, node);
      }),
    );
  }

  override async outdated?(): Promise<readonly OutdatedPackage[]> {
    const reply = await this.#json(["outdated"]);
    if (!reply) return [];
    const found = Object.entries(toJson(reply.value, "npm outdated")).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map((entry: unknown) =>
        outdatedEntry(name, toJson(entry, "npm outdated")),
      ),
    );
    if (reply.code !== 0 && found.length === 0) {
      throw new PackageError("npm outdated failed without reporting a reason");
    }
    return found;
  }

  override async audit?(): Promise<string> {
    const reply = await this.#json(["audit"]);
    const body = toJson(reply?.value, "npm audit");
    const metadata = toJson(body["metadata"], "npm audit");
    const found = Object.values(toJson(body["vulnerabilities"], "npm audit"));
    return renderAudit(
      metadata["vulnerabilities"],
      found.map((entry) => vulnerability(entry)),
    );
  }

  async #installed(name?: string) {
    const nodes = await this.#query(name ? selector(name) : "*");
    const result: { item: PackageRecord; node: Json }[] = [];
    let links: Map<string, PackageRecord[]> | undefined;
    for (const node of nodes) {
      const item = queried(node);
      const location = toText(node["location"], "npm query");
      let matches: readonly PackageRecord[] | undefined;
      if (item.path && !/(?:^|\/)node_modules\//.test(location)) {
        links ??= await this.#links();
        matches = links.get(item.path);
      }
      for (const record of matches ?? [item]) result.push({ item: record, node });
    }
    return name ? result.filter(({ item }) => item.name === name) : result;
  }

  // npm query collapses symlinks to their targets. npm ls preserves their dependency keys.
  async #links() {
    const links = new Map<string, PackageRecord[]>();
    await Promise.all(
      (await this.list()).map(async (item) => {
        if (!item.path) return;
        const path = await canonical(item.path);
        if (!path || path === item.path) return;
        const group = links.get(path) ?? [];
        group.push(item);
        links.set(path, group);
      }),
    );
    return links;
  }

  // Installed packages matching a dependency selector, without the root project.
  async #query(selector: string): Promise<readonly Json[]> {
    const reply = await this.#json(["query", selector]);
    if (!reply) return [];
    if (reply.code !== 0) throw new PackageError("npm query failed without reporting a reason");
    return toList(reply.value, "npm query").filter((node) => node["location"] !== "");
  }

  async #send(args: readonly string[]): Promise<Reply> {
    const global = this.context.scope === "global";
    // npm exits 254 when the global tree does not exist yet.
    const { stdout, code } = await this.context.run(
      [...args, "--json", ...(global ? ["-g"] : [])],
      { accept: global ? [0, 1, 254] : [0, 1] },
    );
    return { value: parseJson(stdout, `npm ${args[0]}`), code };
  }

  // Undefined means the global tree was never created, so nothing is installed.
  async #json(args: readonly string[]): Promise<Reply | undefined> {
    const reply = await this.#send(args);
    const body = reported(reply.value);
    if (!body) return reply;
    if (await this.#isUnused(toJson(body["error"], "npm"))) return undefined;
    throw failure(args[0] ?? "", body);
  }

  async #isUnused(error: Json): Promise<boolean> {
    if (this.context.scope !== "global" || error["code"] !== "ENOENT") return false;
    const { stdout } = await this.context.run(["root", "-g"]);
    return (await canonical(stdout.trim())) === undefined;
  }
}
