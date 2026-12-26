import { PackageError, type Scope, type Changes } from "./manager.ts";
import { execute, type Plan } from "./process.ts";
import { packageName } from "./query.ts";
import { target, type Options } from "./registry.ts";

export interface ChangeOptions extends Options {
  readonly apply?: boolean;
  readonly interactive?: boolean;
}
export interface ChangeResult extends Plan {
  readonly scope: Scope;
  readonly applied: boolean;
}
export type Change =
  | { readonly operation: "install" | "remove"; readonly name: string }
  | { readonly operation: "update"; readonly name?: string }
  | { readonly operation: "sync" | "clean" };

function argumentsFor(changes: Changes, request: Change) {
  switch (request.operation) {
    case "install":
    case "remove":
      return changes[request.operation]?.(request.name);
    case "update":
      return changes.update?.(request.name);
    case "sync":
    case "clean":
      return changes[request.operation]?.();
  }
}

export async function change(request: Change, options: ChangeOptions = {}): Promise<ChangeResult> {
  const { manager, scope, cwd, instance, ecosystem } = target(options);
  if (request.operation === "install" || request.operation === "remove")
    packageName(request.name, ecosystem);
  if (request.operation === "update" && request.name !== undefined)
    packageName(request.name, ecosystem);
  const args = argumentsFor(instance.changes, request);
  if (!args) throw new PackageError(`${manager}/${scope} does not support ${request.operation}`);
  const plan = { manager, scope, cwd, args, applied: options.apply === true };
  if (plan.applied) await execute(plan, options);
  return plan;
}
export const install = (name: string, options?: ChangeOptions) =>
  change({ operation: "install", name }, options);
export const remove = (name: string, options?: ChangeOptions) =>
  change({ operation: "remove", name }, options);
export const update = (name?: string, options?: ChangeOptions) =>
  change({ operation: "update", name }, options);
export const sync = (options?: ChangeOptions) => change({ operation: "sync" }, options);
export const clean = (options?: ChangeOptions) => change({ operation: "clean" }, options);
