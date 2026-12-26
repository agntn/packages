import { PackageError } from "./manager.ts";

export interface TreePackage {
  readonly name: string;
  readonly version: string;
  readonly direct: boolean;
  readonly latest?: string;
}

export interface PipPackage {
  readonly name: string;
  readonly version: string;
  readonly latest_version?: string;
}

export interface InstalledFiles {
  readonly name: string;
  readonly version: string;
  readonly location: string;
  readonly files: readonly string[];
}

export interface Executable {
  readonly name: string;
  readonly path: string;
}

export interface Tool {
  readonly name: string;
  readonly version: string;
  readonly latest?: string;
  readonly path: string;
  readonly executables: readonly Executable[];
}

interface TreeNode {
  readonly name?: string;
  readonly version?: string;
  readonly latest_version?: string;
  readonly dependencies?: readonly { readonly id: string }[];
}

interface Tree {
  readonly members?: readonly { readonly name: string }[];
  readonly resolution: Readonly<Record<string, TreeNode>>;
}

function parseJson(stdout: string, command: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    // The parser's message quotes the input, which may carry index URLs.
    throw new PackageError(`Cannot parse the JSON output of ${command}`);
  }
}

function isTree(value: unknown): value is Tree {
  const tree = value as Partial<Tree> | null;
  return (
    !!tree &&
    (tree.members === undefined || Array.isArray(tree.members)) &&
    !!tree.resolution &&
    typeof tree.resolution === "object" &&
    !Array.isArray(tree.resolution)
  );
}

// Declared by any workspace member, through its extras and groups too.
function directNames(
  nodes: Readonly<Record<string, TreeNode>>,
  members: readonly string[],
): readonly string[] {
  return Object.values(nodes)
    .filter((node) => (node.name === undefined ? !members.length : members.includes(node.name)))
    .flatMap((node) =>
      (node.dependencies ?? []).flatMap(({ id }) => {
        const target = nodes[id]?.name;
        return target === undefined || target === node.name ? [] : [target];
      }),
    );
}

function treePackage(
  name: string,
  { version = "", latest_version: latest }: TreeNode,
  direct: boolean,
): TreePackage {
  return { name, version, direct, ...(latest && { latest }) };
}

/**
 * Locked packages of `uv tree --format json`, without workspace members nobody depends on.
 *
 * @param stdout - JSON printed by uv.
 * @returns {readonly TreePackage[]} One entry per package version.
 */
export function parseTree(stdout: string): readonly TreePackage[] {
  const tree = parseJson(stdout, "uv tree");
  if (!isTree(tree)) throw new PackageError("Unexpected uv tree JSON schema");
  const members = (tree.members ?? []).map((member) => member.name);
  const direct = new Set(directNames(tree.resolution, members));
  const packages = new Map<string, TreePackage>();
  for (const node of Object.values(tree.resolution)) {
    const { name } = node;
    if (name === undefined || (members.includes(name) && !direct.has(name))) continue;
    const item = treePackage(name, node, direct.has(name));
    // Extras and groups of one package are separate nodes.
    const key = `${name}@${item.version}`;
    if (item.latest !== undefined || !packages.has(key)) packages.set(key, item);
  }
  return [...packages.values()];
}

function isPipPackage(value: unknown): value is PipPackage {
  const item = value as Partial<PipPackage> | null;
  return typeof item?.name === "string" && typeof item.version === "string";
}

export function parsePipList(stdout: string): readonly PipPackage[] {
  const items = parseJson(stdout, "uv pip list");
  if (!Array.isArray(items) || !items.every(isPipPackage))
    throw new PackageError("Unexpected uv pip list JSON schema");
  return items;
}

function parseShowBlock(block: string): InstalledFiles {
  const field = (label: string) => new RegExp(`^${label}: (.+)$`, "m").exec(block)?.[1];
  const name = field("Name");
  const version = field("Version");
  const location = field("Location");
  if (name === undefined || version === undefined || location === undefined)
    throw new PackageError("Cannot parse the output of uv pip show");
  const listing = block.split(/^Files:$/m)[1] ?? "";
  const files = [...listing.matchAll(/^ {2}(.+)$/gm)].map((match) => match[1]!);
  return { name, version, location, files };
}

export function parsePipShow(stdout: string): readonly InstalledFiles[] {
  return stdout.split(/^---$/m).map(parseShowBlock);
}

const TOOL_LINE = /^(\S+) v(\S+)(?: \[latest: (\S+)\])? \((.+)\)$/;
const EXECUTABLE_LINE = /^- (.+?) \((.+)\)$/;

/**
 * Parses `uv tool list --show-paths`, optionally with `--outdated`.
 *
 * @param stdout - Listing printed by uv.
 * @returns {readonly Tool[]} Tools with their executables.
 */
export function parseToolList(stdout: string): readonly Tool[] {
  const tools: (Tool & { readonly executables: Executable[] })[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") continue;
    const tool = TOOL_LINE.exec(line);
    if (tool) {
      const [, name, version, latest, path] = tool;
      tools.push({
        name: name!,
        version: version!,
        path: path!,
        executables: [],
        ...(latest && { latest }),
      });
      continue;
    }
    const executable = EXECUTABLE_LINE.exec(line);
    const owner = tools.at(-1);
    if (!executable || !owner) throw new PackageError("Cannot parse the output of uv tool list");
    owner.executables.push({ name: executable[1]!, path: executable[2]! });
  }
  return tools;
}
