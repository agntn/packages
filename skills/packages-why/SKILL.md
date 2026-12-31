---
name: packages-why
description: Use @agntn/packages to identify a project's package manager or trace an installed dependency back to the packages that require it. Use it when lockfiles disagree or a package shows up in node_modules but not in package.json.
compatibility: Requires Node.js as specified in engines.node and the packages CLI on PATH. The example uses npm and an installed project dependency.
---

# Who invited this package?

Start in the project directory. `packages detect` reads manifests and lockfiles up the directory tree. It doesn't run a package manager.

```sh
packages detect --json
```

Check `manager`, `root` and `evidence` in `projects`. A `packageManager` declaration beats a lockfile in the same directory. A bare `package.json` is a weak vote for npm.

Several candidates? Don't pick the first row. Confirm which project and manager to inspect.

## Follow the dependency backwards

Use a trusted directory and PATH. Native managers can load project plugins. Check `packages managers` for `why` support in the intended scope.

In an npm project with `@agntn/packages` installed locally, try its `yaml` dependency:

```sh
packages why yaml --manager npm
```

Read each installed copy separately. Start with its version and path. Follow the `requires` lines back to the project. Here `@agntn/packages` should be one of the packages asking for `yaml`.

Report the chain that explains the copy in question. `dependencies` walks the other way. If npm reports no installed copy, check the directory and scope before drawing conclusions. Don't install a package to find out why it's installed.
