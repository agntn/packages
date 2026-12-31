---
name: packages-change
description: Use @agntn/packages to preview or apply a local package install, removal, update, sync or cleanup. Use it to check the native command and its scope before asking for approval.
compatibility: Requires Node.js as specified in engines.node and the packages CLI on PATH. Applying a change also requires the native manager.
---

# Preview a package change

Work in a trusted directory with a trusted PATH. Check `packages detect` against the intended project. A workspace root and the package inside it are different targets.

Updating a command that still runs the old version? Check `packages owner` with the command name first. If the manager or scope is unclear, ask before choosing.

## What would actually run?

From the root of an npm project, preview adding `zod`:

```sh
packages install zod --manager npm --scope project --json
```

Use a bare package name. Leave out versions, paths and flags. Read `manager` and `args` together: here they spell `npm install zod`. Show the command, `cwd` and `scope` to the user.

`applied: false` means the command hasn't run. That's the whole answer to “what would this do?” A preview doesn't predict the lockfile diff or check that the manager is installed.

## Only after explicit approval

Get approval for that exact command, directory and scope. Flag relevant side effects first. Installs can run scripts, sync can replace dependencies and cleanup can affect a shared cache. If the target or plan changes, preview it again and get fresh approval.

Only then repeat the CLI call with `--apply`. It runs immediately. For interactive prompts, use a terminal without `--json`. Through a host tool, `apply: true` still needs interactive confirmation. If the host can't ask, stop at the preview.

Check the exit status and verify the requested result. For this install, run `packages get zod --manager npm --scope project` and inspect the manifest and lockfile changes.
