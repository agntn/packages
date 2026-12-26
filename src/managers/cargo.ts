import { installedTools, toolOwners } from "../core/cargo-global.ts";
import { lockedPackages, lockedTree } from "../core/cargo-project.ts";
import { Manager, type Changes, type Context, type PackageRecord } from "../core/manager.ts";

const PROJECT: Changes = {
  install: (name) => ["add", name],
  remove: (name) => ["remove", name],
  update: (name) => (name === undefined ? ["update"] : ["update", name]),
  sync: () => ["fetch", "--locked"],
  clean: () => ["clean"],
};

// No `update`: rerunning `cargo install` is the only native way, and it silently replaces the
// recorded source and features with crates.io and the defaults.
const GLOBAL: Changes = {
  install: (name) => ["install", name],
  remove: (name) => ["uninstall", name],
};

/**
 * `project` is the locked dependency graph, read offline. `global` is what `cargo install` put on
 * this machine. Outdated and audit need external plugins, so neither scope has them.
 */
export class Cargo extends Manager {
  static readonly key = "cargo";
  static readonly ecosystem = "cargo";
  static readonly scopes = ["project", "global"] as const;

  readonly changes: Changes;

  constructor(context: Context) {
    super(context);
    if (context.scope === "global") {
      this.changes = GLOBAL;
      this.owner = toolOwners;
    } else {
      this.changes = PROJECT;
      this.why = (name) => lockedTree(context.run, name, ["--workspace", "--invert"]);
      this.dependencies = (name) => lockedTree(context.run, name, ["--package"]);
    }
  }

  list(): Promise<readonly PackageRecord[]> {
    return this.context.scope === "global"
      ? installedTools(this.context.run)
      : lockedPackages(this.context.run);
  }
}
