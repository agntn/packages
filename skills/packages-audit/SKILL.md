---
name: packages-audit
description: Use @agntn/packages to check which installed packages are outdated or interpret a dependency audit report. Use it to tell available updates from security advisories without changing the installation.
compatibility: Requires Node.js as specified in engines.node, the packages CLI on PATH and a native manager that supports the requested check. The example uses an npm project with installed dependencies.
---

# Outdated by whose standards?

Start in a trusted project with a trusted PATH. Check the manager and scope with `packages managers`. Support for `outdated` doesn't imply support for `audit`.

Both checks can contact a registry and disclose dependency data. Confirm that's allowed before running them. If it isn't, stick to local inventory or an existing report.

## What's newer?

```sh
packages outdated --manager npm --scope project --json
```

For npm, compare `current` (installed), `wanted` (allowed by the requested range) and `latest` (the registry's latest tag).

Why does npm want `1.4.0` when `2.0.0` is out? A range like `^1.0.0` excludes the new major. Check the manifest before recommending an upgrade.

Follow `nextOffset` with `--offset` until it returns `null`. Keep any `failures` alongside the results. A failed check isn't an empty list.

## What did the audit say?

In JSON output from `packages audit`, `report` is text. For npm, keep the affected range, severity and any `via` chain together. Compare the range with the installed copies, not the latest release. A suggested fix isn't a change already made.

Report updates and advisories separately. A newer release alone says nothing about security. Stop at the report unless the user asks for a change.
