import { dirname } from "node:path";
import { array, parseJson, record, string, unreadable } from "./cargo-json.ts";
import { PackageError, type PackageRecord, type Run } from "./manager.ts";

const METADATA = "cargo metadata output";

interface Resolved {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly path: string;
  readonly description?: string;
}

interface Graph {
  readonly host: string;
  readonly packages: readonly Resolved[];
  /** Ids something depends on, which leaves out workspace members nothing uses. */
  readonly depended: ReadonlySet<string>;
  readonly direct: ReadonlySet<string>;
}

function resolved(value: unknown): Resolved {
  const item = record(value, METADATA);
  const description = item["description"];
  return {
    id: string(item["id"], METADATA),
    name: string(item["name"], METADATA),
    version: string(item["version"], METADATA),
    path: dirname(string(item["manifest_path"], METADATA)),
    ...(typeof description === "string" && { description: description.trim() }),
  };
}

function edges(nodes: readonly unknown[], members: Readonly<ReadonlySet<string>>) {
  const depended = new Set<string>();
  const direct = new Set<string>();
  for (const value of nodes) {
    const node = record(value, METADATA);
    const id = string(node["id"], METADATA);
    for (const edge of array(node["deps"], METADATA)) {
      const target = string(record(edge, METADATA)["pkg"], METADATA);
      if (target === id) continue;
      depended.add(target);
      if (members.has(id)) direct.add(target);
    }
  }
  return { depended, direct };
}

/**
 * The locked graph for the host platform, which is what `cargo tree` shows by default. Asking for
 * every platform fails offline on any crate a normal build never downloaded.
 * @param run - Runs cargo.
 * @returns {Promise<Graph>} The resolved packages and who depends on them.
 */
async function graph(run: Run): Promise<Graph> {
  const host = /^host: (\S+)$/m.exec((await run(["-vV"])).stdout)?.[1];
  if (!host) throw unreadable("cargo -vV output");
  const { stdout } = await run([
    "metadata",
    "--format-version",
    "1",
    "--frozen",
    "--filter-platform",
    host,
  ]);
  const data = record(parseJson(stdout, METADATA), METADATA);
  const members = array(data["workspace_members"], METADATA).map((id) => string(id, METADATA));
  const nodes = array(record(data["resolve"], METADATA)["nodes"], METADATA);
  return {
    host,
    packages: array(data["packages"], METADATA).map(resolved),
    ...edges(nodes, new Set(members)),
  };
}

export async function lockedPackages(run: Run): Promise<readonly PackageRecord[]> {
  const { packages, depended, direct } = await graph(run);
  return packages
    .filter((item) => depended.has(item.id))
    .map(({ id, ...item }) => ({ ...item, direct: direct.has(id) }));
}

/**
 * Drops the source `cargo tree` prints after a version: git and registry URLs, local paths.
 * @param tree - `cargo tree` output.
 * @returns {string} The same tree with names, versions and markers only.
 */
function withoutSources(tree: string): string {
  return tree.replaceAll(/^(.*? v\d\S*)( \(proc-macro\))?.*?( \(\*\))?$/gm, "$1$2$3");
}

/**
 * One `cargo tree` for every locked version of `name`, since a bare name is ambiguous there.
 * @param run - Runs cargo.
 * @param name - Package to look up.
 * @param args - Direction of the tree, ending in the option that takes the package.
 * @returns {Promise<string>} The trees, separated by a blank line.
 */
export async function lockedTree(run: Run, name: string, args: readonly string[]): Promise<string> {
  const { host, packages } = await graph(run);
  const matches = packages.filter((item) => item.name === name);
  if (matches.length === 0)
    throw new PackageError(`cargo: ${name} is not in the locked dependency graph`);
  const trees: string[] = [];
  for (const match of matches) {
    const twin = matches.some((other) => other !== match && other.version === match.version);
    const spec = twin ? match.id : `${match.name}@${match.version}`;
    const { stdout } = await run([
      "tree",
      "--frozen",
      "--target",
      host,
      "--color",
      "never",
      ...args,
      spec,
    ]);
    trees.push(withoutSources(stdout.trimEnd()));
  }
  return trees.join("\n\n");
}
