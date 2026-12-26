import { defineTool, lazy, Type, type ToolDefinition } from "@agntn/tools";

const load = lazy(() => import("./tool-operations.ts"));
const closed = { additionalProperties: false };
const cwd = Type.Optional(
  Type.String({
    minLength: 1,
    description: "Trusted working directory. Defaults to the server process directory.",
  }),
);
const selection = {
  cwd,
  manager: Type.Optional(
    Type.String({
      minLength: 1,
      description: "npm, pnpm, pacman, paru, uv or cargo. Omit to detect a single project manager.",
    }),
  ),
  scope: Type.Optional(
    Type.Enum(["project", "workspace", "system", "global", "environment"] as const),
  ),
  global: Type.Optional(
    Type.Boolean({ description: "Select global tools instead of project packages." }),
  ),
};
const name = Type.String({
  minLength: 1,
  description: "Bare package name, without a version, path or flags.",
});
const page = {
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  limit: Type.Optional(
    Type.Integer({ minimum: 0, maximum: 500, description: "Rows per page, default 50." }),
  ),
};
const inventory = {
  ...selection,
  ...page,
  all: Type.Optional(
    Type.Boolean({
      description: "Query available managers, counting the shared Arch database once.",
    }),
  ),
};
const exec = { effect: "exec", openWorld: true } as const;
const apply = Type.Optional(
  Type.Boolean({
    description:
      "Run the plan instead of previewing it. Requires explicit approval outside the CLI.",
  }),
);
const mutations = { ...selection, apply };
const positional = ["name"];
const detect = defineTool({
  name: "packages_detect",
  title: "Detect Package Managers",
  description:
    "Identify project managers from manifests and lockfiles in this directory and its parents. Does not launch them.",
  effect: "read",
  input: Type.Object({ cwd }, closed),
  execute: async (p, { signal }) => (await load(signal)).projects(p.cwd),
});
const managers = defineTool({
  name: "packages_managers",
  title: "List Package Managers",
  description: "Check local manager versions, paths and supported operations for each scope.",
  ...exec,
  input: Type.Object({ cwd }, closed),
  execute: async (p, { signal }) => (await load(signal)).available({ ...p, signal }),
});
const list = defineTool({
  name: "packages_list",
  title: "List Packages",
  description:
    "List local package versions and package URLs. Cargo projects report the frozen dependency graph.",
  ...exec,
  input: Type.Object(inventory, closed),
  execute: async (p, { signal }) => (await load(signal)).inventory("list", { ...p, signal }),
});
const get = defineTool({
  name: "packages_get",
  title: "Get Package",
  description:
    "Find a local package by name and show the installations reported by the selected managers.",
  ...exec,
  cli: { positional },
  input: Type.Object({ ...inventory, name }, closed),
  execute: async (p, { signal }) => (await load(signal)).inventory("get", { ...p, signal }),
});
const outdated = defineTool({
  name: "packages_outdated",
  title: "Check for Updates",
  description:
    "Compare current versions with native update candidates. Some managers contact registries.",
  ...exec,
  input: Type.Object(inventory, closed),
  execute: async (p, { signal }) => (await load(signal)).inventory("outdated", { ...p, signal }),
});
const owner = defineTool({
  name: "packages_owner",
  title: "Find Package Owner",
  description:
    "Look up a file or every executable matching a command on PATH. Checks available managers by default.",
  ...exec,
  cli: { positional: ["file"] },
  input: Type.Object({ ...selection, file: Type.String({ minLength: 1 }) }, closed),
  execute: async (p, { signal }) => (await load(signal)).ownership({ ...p, signal }),
});
const named = Type.Object({ ...selection, name }, closed);
const why = defineTool({
  name: "packages_why",
  title: "Explain Package Installation",
  description: "Show what depends on a local package using the native dependency graph.",
  ...exec,
  cli: { positional },
  input: named,
  execute: async (p, { signal }) => (await load(signal)).report("why", { ...p, signal }),
});
const dependencies = defineTool({
  name: "packages_dependencies",
  title: "Show Package Dependencies",
  description: "Show the dependency tree below a local package.",
  ...exec,
  cli: { positional },
  input: named,
  execute: async (p, { signal }) => (await load(signal)).report("dependencies", { ...p, signal }),
});
const audit = defineTool({
  name: "packages_audit",
  title: "Audit Dependencies",
  description:
    "Ask the native manager for known vulnerabilities. This may send dependency data to its registry.",
  ...exec,
  input: Type.Object(selection, closed),
  execute: async (p, { signal }) => (await load(signal)).report("audit", { ...p, signal }),
});
const changeName = Type.Object({ ...mutations, name }, closed);
const unnamed = Type.Object(mutations, closed);
const install = defineTool({
  name: "packages_install",
  title: "Install Package",
  description:
    "Preview adding a package. Apply only after approval. Native install scripts can run.",
  ...exec,
  cli: { positional },
  input: changeName,
  execute: async (p, c) =>
    (await load(c.signal)).mutate({ operation: "install", name: p.name }, p, c),
});
const remove = defineTool({
  name: "packages_remove",
  title: "Remove Package",
  description: "Preview removing a package. Apply only after approval.",
  ...exec,
  cli: { positional },
  input: changeName,
  execute: async (p, c) =>
    (await load(c.signal)).mutate({ operation: "remove", name: p.name }, p, c),
});
const update = defineTool({
  name: "packages_update",
  title: "Update Packages",
  description:
    "Preview updating one package or, without a name, the entire selected scope. Apply only after approval.",
  ...exec,
  cli: { positional },
  input: Type.Object({ ...mutations, name: Type.Optional(name) }, closed),
  execute: async (p, c) =>
    (await load(c.signal)).mutate({ operation: "update", name: p.name }, p, c),
});
const sync = defineTool({
  name: "packages_sync",
  title: "Sync Dependencies",
  description: "Preview syncing packages from the project lockfile. Apply only after approval.",
  ...exec,
  input: unnamed,
  execute: async (p, c) => (await load(c.signal)).mutate({ operation: "sync" }, p, c),
});
const clean = defineTool({
  name: "packages_clean",
  title: "Clean Package Data",
  description:
    "Preview cleaning cache or build artifacts. This can affect other projects. Apply only after approval.",
  ...exec,
  input: unnamed,
  execute: async (p, c) => (await load(c.signal)).mutate({ operation: "clean" }, p, c),
});
export const packageTools = [
  detect,
  managers,
  list,
  get,
  outdated,
  owner,
  why,
  dependencies,
  audit,
  install,
  remove,
  update,
  sync,
  clean,
] as const satisfies readonly ToolDefinition[];
