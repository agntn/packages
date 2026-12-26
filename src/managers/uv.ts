import { realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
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
  parsePipList,
  parsePipShow,
  parseToolList,
  parseTree,
  type InstalledFiles,
  type PipPackage,
  type Tool,
  type TreePackage,
} from "../core/uv-parse.ts";
import {
  assertInstalled,
  assertLocked,
  findLockRoot,
  findVenv,
  normalizeName,
} from "../core/uv-venv.ts";

const NO_DOWNLOADS = "--no-python-downloads";
const TREE = ["tree", "--frozen", "--all-groups", NO_DOWNLOADS] as const;
const TREE_JSON = [...TREE, "--format", "json", "--preview-features", "json-output"] as const;
const BROKEN_TOOL =
  /^(?:warning: (?:Invalid environment|Ignoring malformed tool)|Failed find package).*$/m;

function projectChanges(cwd: string): Changes {
  return {
    install: (name) => ["add", name],
    remove: (name) => ["remove", name],
    // `--inexact` keeps sync from uninstalling anything while upgrading.
    update: (name) => {
      if (name === undefined) return ["sync", "--inexact", "--upgrade"];
      assertLocked(cwd, name);
      return ["sync", "--inexact", "--upgrade-package", name];
    },
    sync: () => ["sync"],
  };
}

function environmentChanges(cwd: string): Changes {
  const existing = (name: string): string => {
    const venv = findVenv(cwd);
    assertInstalled(venv, name);
    return venv;
  };
  return {
    install: (name) => ["pip", "install", "--python", findVenv(cwd), name],
    remove: (name) => ["pip", "uninstall", "--python", existing(name), name],
    update: (name) => {
      if (name === undefined)
        throw new PackageError("uv can only update a named package in a virtual environment");
      return ["pip", "install", "--python", existing(name), "--upgrade-package", name, name];
    },
  };
}

const GLOBAL_CHANGES: Changes = {
  install: (name) => ["tool", "install", name],
  remove: (name) => ["tool", "uninstall", name],
  update: (name) => ["tool", "upgrade", name ?? "--all"],
  clean: () => ["cache", "prune"],
};

function changesFor(scope: Scope, cwd: string): Changes {
  if (scope === "project") return projectChanges(cwd);
  if (scope === "environment") return environmentChanges(cwd);
  if (scope === "global") return GLOBAL_CHANGES;
  throw new PackageError(`uv does not support the ${scope} scope`);
}

function realTarget(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function installsFile({ location, files }: InstalledFiles, target: string): boolean {
  const name = basename(target);
  return files.some(
    (file) => basename(file) === name && realTarget(resolve(location, file)) === target,
  );
}

function toolOwns(tool: Tool, target: string): boolean {
  // A tool's link may since have been replaced, so the target has to stay inside its environment.
  // Windows installs copies instead of links.
  const environment = realTarget(tool.path);
  if (process.platform !== "win32" && !target.startsWith(`${environment}${sep}`)) return false;
  return tool.executables.some((executable) => realTarget(executable.path) === target);
}

function toolRecord({ name, version, path, executables }: Tool): PackageRecord {
  const binaries = executables.map((executable) => executable.name);
  return { name, version, path, binaries, direct: true };
}

/** `uv tree` and `uv pip list --outdated` report nothing when offline, which reads as up to date. */
function assertOnline(): void {
  const offline = process.env.UV_OFFLINE;
  if (offline && !/^(?:0|false|no|off|n|f)$/i.test(offline))
    throw new PackageError("Cannot check for outdated packages while UV_OFFLINE is set");
}

function toOutdated(name: string, current: string, latest?: string): readonly OutdatedPackage[] {
  return latest === undefined || latest === current ? [] : [{ name, current, latest }];
}

export class Uv extends Manager {
  static readonly key = "uv" as const;
  static readonly ecosystem = "pypi" as const;
  static readonly scopes = ["project", "environment", "global"] as const satisfies readonly Scope[];

  override readonly changes: Changes;

  constructor(context: Context) {
    super(context);
    this.changes = changesFor(context.scope, context.cwd);
    if (context.scope !== "project") this.audit = undefined;
  }

  override async list(): Promise<readonly PackageRecord[]> {
    if (this.context.scope === "global") return (await this.tools()).map(toolRecord);
    if (this.context.scope === "environment") {
      const packages = await this.pipList(findVenv(this.context.cwd));
      return packages.map(({ name, version }) => ({ name, version }));
    }
    const packages = await this.tree();
    return packages.map(({ name, version, direct }) => ({ name, version, direct }));
  }

  override async get(name: string): Promise<readonly PackageRecord[]> {
    const wanted = normalizeName(name);
    return (await this.list()).filter((item) => normalizeName(item.name) === wanted);
  }

  override async owner(path: string): Promise<readonly PackageRecord[]> {
    const target = realTarget(path);
    if (target === undefined) return [];
    if (this.context.scope !== "global") return this.venvOwner(this.ownerVenv(), target);
    return (await this.tools()).filter((tool) => toolOwns(tool, target)).map(toolRecord);
  }

  override async outdated(): Promise<readonly OutdatedPackage[]> {
    assertOnline();
    const scope = this.context.scope;
    const environment = scope === "environment" ? findVenv(this.context.cwd) : undefined;
    const command =
      scope === "project" ? ["tree", "--frozen"] : [scope === "global" ? "tool" : "pip", "list"];
    const settings = await this.context.run([...command, "--show-settings"]);
    if (!/^\s*connectivity: Online,?\s*$/m.test(settings.stdout))
      throw new PackageError(
        "Cannot check for outdated packages: uv is offline or connectivity is unknown",
      );
    if (this.context.scope === "global") {
      const tools = await this.tools("--outdated");
      return tools.flatMap(({ name, version, latest }) => toOutdated(name, version, latest));
    }
    if (environment) {
      const packages = await this.pipList(environment, "--outdated", "--exclude-editable");
      return packages.flatMap((item) => toOutdated(item.name, item.version, item.latest_version));
    }
    const packages = await this.tree("--outdated");
    return packages.flatMap(({ name, version, latest }) => toOutdated(name, version, latest));
  }

  override why(name: string): Promise<string> {
    return this.graph(name, "--invert");
  }

  override dependencies(name: string): Promise<string> {
    return this.graph(name);
  }

  override async audit?(): Promise<string> {
    const { stdout, stderr } = await this.context.run(
      ["audit", "--frozen", "--preview-features", "audit-command", NO_DOWNLOADS],
      { accept: [0, 1] },
    );
    // Exit 1 means findings, but only the summary on stderr proves the audit ran.
    const summary = /^Found .*known vulnerabilit.*$/m.exec(stderr)?.[0];
    if (summary === undefined) throw new PackageError("uv audit did not report a result");
    return [summary, stdout.trim()].filter(Boolean).join("\n\n");
  }

  private async tree(...flags: readonly string[]): Promise<readonly TreePackage[]> {
    const { stdout } = await this.context.run([...TREE_JSON, ...flags]);
    return parseTree(stdout);
  }

  private async pipList(venv: string, ...flags: readonly string[]): Promise<readonly PipPackage[]> {
    const args = ["pip", "list", "--format", "json", "--python", venv, NO_DOWNLOADS, ...flags];
    const { stdout } = await this.context.run(args);
    return parsePipList(stdout);
  }

  private async tools(...flags: readonly string[]): Promise<readonly Tool[]> {
    const args = ["tool", "list", "--show-paths", ...flags];
    const { stdout, stderr } = await this.context.run(args);
    // uv exits 0 and leaves broken tools out of the list.
    const broken = BROKEN_TOOL.exec(stderr)?.[0];
    if (broken !== undefined) throw new PackageError(`uv tool list is incomplete: ${broken}`);
    return parseToolList(stdout);
  }

  private ownerVenv(): string {
    if (this.context.scope === "environment") return findVenv(this.context.cwd);
    const root = findLockRoot(this.context.cwd);
    return resolve(root, process.env.UV_PROJECT_ENVIRONMENT || ".venv");
  }

  private async venvOwner(venv: string, target: string): Promise<readonly PackageRecord[]> {
    // A project that was never synced has installed no commands.
    if (realTarget(resolve(venv, "pyvenv.cfg")) === undefined) return [];
    const names = (await this.pipList(venv)).map((item) => item.name);
    if (names.length === 0) return [];
    const args = ["pip", "show", "--files", "--python", venv, NO_DOWNLOADS, ...names];
    const { stdout } = await this.context.run(args);
    return parsePipShow(stdout)
      .filter((item) => installsFile(item, target))
      .map(({ name, version, location }) => ({ name, version, path: location }));
  }

  private async treeText(args: readonly string[]): Promise<string> {
    const { stdout } = await this.context.run(args);
    return stdout.trim();
  }

  private pipTree(python: string, name: string, flags: readonly string[]): Promise<string> {
    const args = ["pip", "tree", "--python", python, NO_DOWNLOADS, "--package", name, ...flags];
    return this.treeText(args);
  }

  private async toolGraph(name: string, flags: readonly string[]): Promise<string> {
    const tools = await this.tools();
    const invert = flags.length > 0;
    const wanted = normalizeName(name);
    // Dependencies belong to the tool itself; any tool environment can explain why.
    const searched = invert ? tools : tools.filter((tool) => normalizeName(tool.name) === wanted);
    const trees: string[] = [];
    for (const tool of searched) {
      const tree = await this.pipTree(tool.path, name, flags);
      if (tree) trees.push(invert ? `Tool ${tool.name}:\n${tree}` : tree);
    }
    return trees.join("\n\n");
  }

  private async graph(name: string, ...flags: readonly string[]): Promise<string> {
    const { scope, cwd } = this.context;
    let tree: string;
    if (scope === "global") tree = await this.toolGraph(name, flags);
    else if (scope === "environment") tree = await this.pipTree(findVenv(cwd), name, flags);
    else tree = await this.treeText([...TREE, "--package", name, ...flags]);
    // uv prints nothing and exits 0 for a package it does not know.
    if (!tree) throw new PackageError(`${name} was not found in the ${scope} dependency graph`);
    return tree;
  }
}
