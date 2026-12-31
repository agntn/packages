---
name: packages-inspect
description: Use @agntn/packages to list local packages, locate installed versions of a named package, or see what it depends on. Use it to compare copies across projects, workspaces or global installations.
compatibility: Requires Node.js as specified in engines.node, the packages CLI on PATH and the selected native manager. The examples use an npm project with @agntn/packages installed.
---

# What's installed here?

Start in a trusted directory with a trusted PATH. Native managers can load project plugins. Check `packages detect` for the project root and `packages managers` for supported scopes.

## A short list can hide a long tree

```sh
packages list --manager npm --scope project --json
packages get yaml --manager npm --scope project --json
```

The npm list shows the top level. `get` also finds nested copies. `yaml` can be missing from the first result and present in the second. Compare `version` and `path` for each copy. A linked package can lack a version.

For a wider inventory, replace `--manager npm --scope project` with `--all`. Keep the manager and scope on each row. Check `sources` and `failures` before claiming the list is complete.

For either query, repeat it with `--offset` set to `nextOffset` until that value is `null`. `total` counts matches across pages, not just the items on screen.

## Which way does the dependency go?

```sh
packages dependencies @agntn/packages --manager npm
```

For npm, this shows one level of declared dependencies, including optional and peer dependencies. A requested range isn't an installed version. Check the actual copies with `get`.

Who pulled in `yaml`? That's the other direction. Use `packages why yaml --manager npm`.
