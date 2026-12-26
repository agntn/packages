export type Scope = "project" | "workspace" | "global" | "system" | "environment";
export type Ecosystem = "npm" | "pypi" | "cargo" | "alpm";

export interface PackageRecord {
  readonly name: string;
  readonly version?: string;
  readonly path?: string;
  readonly description?: string;
  readonly direct?: boolean;
  readonly workspace?: string;
  readonly binaries?: readonly string[];
}

export interface OutdatedPackage {
  readonly name: string;
  readonly current: string;
  readonly latest: string;
  readonly wanted?: string;
  readonly workspace?: string;
}

export interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export interface RunOptions {
  readonly accept?: readonly number[];
  readonly binary?: "pactree";
}

export type Run = (args: readonly string[], options?: RunOptions) => Promise<CommandOutput>;

export interface Context {
  readonly cwd: string;
  readonly scope: Scope;
  readonly run: Run;
}

export interface Changes {
  readonly install?: (name: string) => readonly string[];
  readonly remove?: (name: string) => readonly string[];
  readonly update?: (name?: string) => readonly string[];
  readonly sync?: () => readonly string[];
  readonly clean?: () => readonly string[];
}

export interface Capabilities {
  readonly list: boolean;
  readonly get: boolean;
  readonly owner: boolean;
  readonly outdated: boolean;
  readonly why: boolean;
  readonly dependencies: boolean;
  readonly audit: boolean;
  readonly install: boolean;
  readonly remove: boolean;
  readonly update: boolean;
  readonly sync: boolean;
  readonly clean: boolean;
}

export class PackageError extends Error {
  override readonly name = "PackageError";
}

export abstract class Manager {
  readonly context: Context;
  abstract readonly changes: Changes;
  abstract list(): Promise<readonly PackageRecord[]>;
  outdated?(): Promise<readonly OutdatedPackage[]>;
  why?(name: string): Promise<string>;
  dependencies?(name: string): Promise<string>;
  audit?(): Promise<string>;

  constructor(context: Context) {
    this.context = context;
  }

  async get(name: string): Promise<readonly PackageRecord[]> {
    return (await this.list()).filter((item) => item.name === name);
  }

  owner?(path: string): Promise<readonly PackageRecord[]>;

  capabilities(): Capabilities {
    return {
      list: true,
      get: true,
      owner: !!this.owner,
      outdated: !!this.outdated,
      why: !!this.why,
      dependencies: !!this.dependencies,
      audit: !!this.audit,
      install: !!this.changes.install,
      remove: !!this.changes.remove,
      update: !!this.changes.update,
      sync: !!this.changes.sync,
      clean: !!this.changes.clean,
    };
  }
}

export interface ManagerConstructor {
  readonly key: string;
  readonly ecosystem: Ecosystem;
  readonly scopes: readonly Scope[];
  new (context: Context): Manager;
}
