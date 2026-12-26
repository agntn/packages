export { version } from "./version.ts";
export { Manager, PackageError } from "./core/manager.ts";
export type {
  ManagerConstructor,
  Capabilities,
  Changes,
  Context,
  Run,
  RunOptions,
  CommandOutput,
  Ecosystem,
  Scope,
  PackageRecord,
  OutdatedPackage,
} from "./core/manager.ts";
export { detect, type Project } from "./core/detect.ts";
export { register, create, has, providers, managers, type Options } from "./core/registry.ts";
export {
  list,
  get,
  owner,
  outdated,
  why,
  dependencies,
  audit,
  type Source,
  type Failure,
  type Inventory,
  type Query,
} from "./core/query.ts";
export {
  install,
  remove,
  update,
  sync,
  clean,
  type ChangeOptions,
  type ChangeResult,
} from "./core/change.ts";
