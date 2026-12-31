---
name: packages-owner
description: Use @agntn/packages to find which local package owns a file or executable. Use it when a command has several copies on PATH or still runs the old version after an update.
compatibility: Requires Node.js as specified in engines.node, the packages CLI on PATH and a native manager with ownership support. The example uses a local npm install of @agntn/packages.
---

# Right update, wrong executable?

Use the same directory and PATH as the failing command. Check that both are trusted before running native managers. A shell alias or function can win before PATH even gets a vote.

## Start with the command

Run this from the npm project with its `node_modules/.bin` first on PATH:

```sh
packages owner packages --manager npm --scope project --json
```

Read `paths` in order. Match each path to `items` by `file`, not by row number. Here the local `packages` executable should belong to `@agntn/packages`. The package directory in `item.path` can differ from the executable in `item.file`.

Two copies of `rg`? Try `packages owner rg` without a manager or scope to check across installations. Report the first PATH match and its owner separately from any copies behind it. Updating the second copy won't move it to the front.

## Already have a path?

Pass the path instead of the command name. `packages owner ./bin/rg` checks that file alone. A path in the result doesn't prove the file exists.

Check `failures` before reporting a missing owner. A manager that couldn't answer leaves a gap. Even a successful lookup can miss a binary copied by hand.
