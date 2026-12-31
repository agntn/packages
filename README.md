# @agntn/packages

Which package put `rg` on your PATH? Is there a second copy hiding behind it? `packages owner rg` checks each matching executable in PATH order and asks the local package managers who owns it.

## Why?

You can install the same command with Cargo and pacman. Updating one copy won't help if your shell runs the other one. Start with the file, then use the manager that owns it.

## Try it from a checkout

Use Node.js 26 or newer and pnpm. You only need the native managers you intend to use.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.mjs managers
node dist/cli.mjs owner rg
node dist/cli.mjs detect --cwd .
```

The installed command is `packages`. Use `--json` for structured output and `--help` on any command for its arguments.

```sh
packages list --manager pnpm --scope workspace
packages get typescript --manager npm --global
packages why typescript --manager pnpm
packages dependencies bash --manager pacman
packages owner /usr/bin/rg
packages outdated --all
packages audit --manager npm
```

`detect` walks up from the working directory. A `packageManager` declaration takes precedence over lockfiles in the same directory. With several candidates, specify `--manager`. A plain `package.json` suggests npm and a `pyproject.toml` suggests uv. Neither proves which tool installed a package.

`list`, `get` and `outdated` accept `--all`. That includes detected projects, global tools and system packages where available. Pacman and paru share one database, so only one reports it. Check `failures` alongside `items` for partial results. CLI pages default to 50 rows. Pass `--offset` with the returned `nextOffset` to continue.

## Changes

Run `install`, `remove`, `update`, `sync` or `clean` without `--apply` to inspect the command and working directory. With `--apply`, the CLI runs the command immediately, without a preview. Use bare package names, not flags, URLs, paths or version ranges.

```sh
packages install zod --manager pnpm
packages install zod --manager pnpm --apply
packages remove zod --manager pnpm
packages update serde --manager cargo
packages sync --manager uv
packages clean --manager cargo
```

Only run managers in trusted directories with a trusted PATH. Even queries start native programs that can load project configuration and plugins. Updates and audits can contact registries.

Installs can run scripts, sync can replace installed dependencies and cleanup can affect shared caches or build directories. Run interactive changes in a terminal. The wrapper never adds `sudo` or bypasses native confirmation prompts.

## Managers

| Manager | Scopes, default first        | What to expect                                                                                                                         |
| ------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| npm     | project, global              | Project sync runs `npm ci`. Global clean clears the npm cache.                                                                         |
| pnpm    | project, workspace, global   | Workspace add targets the root. Recursive operations can change several projects.                                                      |
| pacman  | system                       | Updates use the last synchronized databases for inspection. Apply a full upgrade, not a named update.                                  |
| paru    | system                       | Uses the same local packages as pacman and can check the AUR for updates.                                                              |
| uv      | project, environment, global | The project graph comes from the lockfile. Use environment for the virtual environment or global for `uv tool`.                        |
| cargo   | project, global              | Projects need a lockfile and cached crates for the host. Global lists `cargo install` tools. Project sync fetches locked dependencies. |

`packages managers` shows the operations for each scope. For npm and pnpm, `list` shows top-level packages and `get` also looks for transitive copies. In a pnpm workspace, sync and audit can cover every member even in project scope. Global pnpm ownership checks top-level packages, not their private dependencies.

The uv environment scope uses the nearest `.venv` rather than `VIRTUAL_ENV`. The uv project audit and JSON tree use preview features of uv 0.14.

Arch dependency trees require `pactree`. Cargo has no built-in audit or outdated query here. A missing owner can also mean the file was installed by hand.

## TypeScript

```ts
import { get, install, owner } from "@agntn/packages";

const { paths, items, failures } = await owner("rg");
const matches = await get("typescript", { manager: "pnpm" });
const preview = await install("serde", { manager: "cargo" });
```

Queries return package URLs alongside the manager and scope. A linked private package can omit `version`. Its package URL then has no version either. For published versions and registry metadata, see [@agntn/registries](https://github.com/agntn/registries). Pass `apply: true` to execute a change from code, and `interactive: true` to inherit the terminal.

## Integrations

Look for these Agent Skills in Pi or OMP. The examples also work with the CLI alone.

- [packages-owner](skills/packages-owner/SKILL.md): Which copy of `rg` comes first on PATH, and who put it there?
- [packages-inspect](skills/packages-inspect/SKILL.md): Which versions are installed, and what do they depend on?
- [packages-why](skills/packages-why/SKILL.md): Which manager handles this project, and who pulled in `yaml`?
- [packages-audit](skills/packages-audit/SKILL.md): What's outdated, and what did the audit actually flag?
- [packages-change](skills/packages-change/SKILL.md): What would run, and where does the preview stop?

Run `packages mcp` for MCP over stdio. The package also includes Pi and OMP extensions, `packagesAiTools` from `@agntn/packages/ai` and `packageTools` from `@agntn/packages/tools`. Outside the CLI, applying a plan through a tool requires an interactive confirmation. A client without a confirmation channel can still preview it.

## License

[MIT](LICENSE)
