import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { Context, Run, Scope } from "../src/core/manager.ts";
import { Npm } from "../src/managers/npm.ts";
import { Pnpm } from "../src/managers/pnpm.ts";

const trees: string[] = [];

afterEach(async () => {
  await Promise.all(trees.splice(0).map((tree) => rm(tree, { recursive: true, force: true })));
});

// Writes files under a fresh temporary directory and returns its real path.
async function tree(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "packages-node-")));
  trees.push(root);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
  return root;
}

// Answers fixed native output per command line, with the exit code the runner would accept.
function context(scope: Scope, replies: Readonly<Record<string, unknown>>, code = 0): Context {
  const run: Run = async (args, options) => {
    const command = args.join(" ");
    if (!(command in replies)) throw new Error(`unexpected command: ${command}`);
    const reply = replies[command];
    const stdout = typeof reply === "string" ? reply : JSON.stringify(reply);
    if (code !== 0 && !options?.accept?.includes(code)) throw new Error(`exit ${code}`);
    return { stdout, stderr: "", code };
  };
  return { cwd: "/nowhere", scope, run };
}

const manifest = (name: string, version: string, extra: object = {}): string =>
  JSON.stringify({ name, version, ...extra });

describe("npm", () => {
  const ls = "ls --long --depth=0 --json";

  it("keeps installed links without versions but omits absent optional packages", async () => {
    const linked = { name: "lib", path: "/app/lib", location: "node_modules/lib" };
    const npm = new Npm(
      context("project", {
        [ls]: { dependencies: { lib: linked, absent: {} } },
        "query #lib --json": [linked],
      }),
    );
    await expect(npm.list()).resolves.toMatchObject([{ name: "lib", version: undefined }]);
    await expect(npm.dependencies?.("lib")).resolves.toContain("lib (/app/lib)");
  });

  it("uses the logical dependency name and directness for linked targets", async () => {
    const root = await tree({
      "lib/package.json": manifest("actual", "1.0.0"),
      "node_modules/.keep": "",
    });
    await symlink("../lib", join(root, "node_modules/alias"));
    const node = {
      name: "actual",
      version: "1.0.0",
      path: join(root, "lib"),
      location: "lib",
      from: [],
    };
    const npm = new Npm(
      context("project", {
        [ls]: { dependencies: { alias: { ...node, path: join(root, "node_modules/alias") } } },
        "query #actual --json": [node],
        "query #alias --json": [node],
      }),
    );
    await expect(npm.get("alias")).resolves.toMatchObject([{ name: "alias", direct: true }]);
    await expect(npm.get("actual")).resolves.toEqual([]);
    await expect(npm.dependencies?.("actual")).resolves.toContain("No installed copy");
  });

  it("finds a dotted npm alias by its installed name", async () => {
    const node = {
      name: "real",
      version: "1.0.0",
      location: "node_modules/pkg.alias",
      path: "/app/node_modules/pkg.alias",
      from: [""],
    };
    const npm = new Npm(context("project", { "query #pkg\\.alias --json": [node] }));
    await expect(npm.get("pkg.alias")).resolves.toMatchObject([
      { name: "pkg.alias", direct: true },
    ]);
    await expect(npm.dependencies?.("pkg.alias")).resolves.toContain("pkg.alias@1.0.0");
  });

  it("reports an empty install as empty and an invalid tree as an error", async () => {
    const empty = new Npm(context("project", { [ls]: { name: "app", version: "1.0.0" } }));
    await expect(empty.list()).resolves.toEqual([]);

    const spec = "private@git+https://user:s3cret@host.example/private.git";
    const invalid = new Npm(
      context(
        "project",
        {
          [ls]: {
            problems: [`missing: ${spec}, required by app@1.0.0`],
            dependencies: { private: { missing: true } },
            error: { code: "ELSPROBLEMS", summary: `missing: ${spec}`, detail: "" },
          },
        },
        1,
      ),
    );
    const error = await invalid.list().catch((reason: unknown) => String(reason));
    expect(error).toContain("invalid (1 missing)");
    expect(error).not.toContain("s3cret");
  });

  it("lists nothing for a global tree that was never created, but not for other errors", async () => {
    const missing = { error: { code: "ENOENT", summary: "ENOENT: lstat", detail: "" } };
    const fresh = await tree({});
    const unused = new Npm(
      context("global", { [`${ls} -g`]: missing, "root -g": `${fresh}/lib/node_modules\n` }),
    );
    await expect(unused.list()).resolves.toEqual([]);

    const broken = new Npm(context("global", { [`${ls} -g`]: missing, "root -g": `${fresh}\n` }));
    await expect(broken.list()).rejects.toThrow("ENOENT");
  });

  it("flattens duplicate outdated entries and rejects uninstalled or failed checks", async () => {
    const entry = { current: "1.0.0", wanted: "1.1.0", latest: "2.0.0" };
    const listed = new Npm(context("project", { "outdated --json": { a: [entry, entry] } }, 1));
    await expect(listed.outdated?.()).resolves.toEqual([
      { name: "a", ...entry },
      { name: "a", ...entry },
    ]);

    const uninstalled = new Npm(
      context("project", { "outdated --json": { a: { wanted: "1.0.0", latest: "1.0.0" } } }, 1),
    );
    await expect(uninstalled.outdated?.()).rejects.toThrow("not installed");

    const offline = new Npm(
      context(
        "project",
        { "audit --json": { message: "connect ECONNREFUSED", error: { summary: "" } } },
        1,
      ),
    );
    await expect(offline.audit?.()).rejects.toThrow("ECONNREFUSED");
  });

  it("marks direct copies and finds the package that owns a linked executable", async () => {
    const root = await tree({
      "node_modules/a/bin/cli.js": "",
      "node_modules/a/node_modules/b/cli.js": "",
      "other/cli.js": "",
    });
    await mkdir(join(root, "node_modules/.bin"));
    await symlink("../a/bin/cli.js", join(root, "node_modules/.bin/a"));
    const node = (name: string, location: string, from: readonly string[]) => ({
      name,
      version: "1.0.0",
      location,
      path: join(root, location),
      from,
      bin: { [name]: "cli.js" },
    });
    const nodes = [
      node("app", "", []),
      node("a", "node_modules/a", [""]),
      node("b", "node_modules/a/node_modules/b", ["node_modules/a"]),
    ];
    const npm = new Npm(context("project", { "query * --json": nodes }));

    await expect(npm.owner(join(root, "node_modules/.bin/a"))).resolves.toMatchObject([
      { name: "a", direct: true, binaries: ["a"] },
    ]);
    await expect(npm.owner(join(root, "node_modules/a/node_modules/b/cli.js"))).resolves.toEqual([
      expect.objectContaining({ name: "b", direct: false }),
    ]);
    await expect(npm.owner(join(root, "other/cli.js"))).resolves.toEqual([]);
    await expect(npm.owner(join(root, "gone"))).resolves.toEqual([]);
  });
});

describe("pnpm", () => {
  const list = "list --json --depth=0";

  it("respects the workspace's production-only install without hiding missing runtime packages", async () => {
    const root = await tree({
      "node_modules/.modules.yaml": "included:\n  dependencies: true\n  devDependencies: false\n",
      "app/package.json": manifest("app", "1.0.0", {
        dependencies: { a: "1" },
        devDependencies: { b: "1" },
      }),
      "app/node_modules/a/package.json": manifest("a", "1.0.0"),
    });
    const path = join(root, "app");
    await writeFile(
      join(root, "node_modules/.pnpm-workspace-state-v1.json"),
      JSON.stringify({ projects: { [path]: {} } }),
    );
    const dependencies = { a: { path: join(path, "node_modules/a"), version: "1.0.0" } };
    const prod = new Pnpm(context("project", { [list]: [{ path, dependencies }] }));
    await expect(prod.list()).resolves.toMatchObject([{ name: "a" }]);
    const broken = new Pnpm(context("project", { [list]: [{ path }] }));
    await expect(broken.list()).rejects.toThrow("not installed: a.");
  });

  it("does not apply an unrelated parent's production policy", async () => {
    const root = await tree({
      "node_modules/.modules.yaml": "included:\n  devDependencies: false\n",
      "app/package.json": manifest("app", "1.0.0", { devDependencies: { x: "1" } }),
    });
    const child = new Pnpm(context("project", { [list]: [{ path: join(root, "app") }] }));
    await expect(child.list()).rejects.toThrow("not installed: x");
  });

  it("tells an uninstalled project from one without dependencies", async () => {
    const root = await tree({
      "package.json": manifest("app", "1.0.0", {
        dependencies: { a: "^1.0.0" },
        optionalDependencies: { "other-platform": "1.0.0" },
      }),
    });
    const uninstalled = new Pnpm(context("project", { [list]: [{ name: "app", path: root }] }));
    await expect(uninstalled.list()).rejects.toThrow("not installed: a.");
    await expect(uninstalled.outdated?.()).rejects.toThrow("not installed: a.");

    const bare = await tree({ "package.json": manifest("app", "1.0.0") });
    const empty = new Pnpm(
      context("project", { [list]: [{ name: "app", path: bare }], "why --json a": "" }),
    );
    await expect(empty.list()).resolves.toEqual([]);
    await expect(empty.why?.("a")).resolves.toBe("No installed copy of a");
  });

  it("keeps the original binary name for an aliased string bin", async () => {
    const path = await tree({ "lib/package.json": manifest("actual", "1.0.0", { bin: "cli.js" }) });
    const pnpm = new Pnpm(
      context("project", {
        [list]: [{ path, dependencies: { alias: { path: join(path, "lib"), version: "1.0.0" } } }],
      }),
    );
    await expect(pnpm.list()).resolves.toMatchObject([{ name: "alias", binaries: ["actual"] }]);
  });

  it("reports a versionless private link without inventing a version", async () => {
    const path = await tree({
      "package.json": JSON.stringify({ private: true, dependencies: { lib: "link:lib" } }),
      "lib/package.json": JSON.stringify({ private: true, name: "lib" }),
    });
    const lib = join(path, "lib");
    const pnpm = new Pnpm(
      context("project", {
        [list]: [{ path, dependencies: { lib: { path: lib, version: "link:lib" } } }],
        "why --json lib": [],
      }),
    );
    await expect(pnpm.get("lib")).resolves.toMatchObject([
      { name: "lib", version: undefined, path: lib },
    ]);
    await expect(pnpm.why?.("lib")).resolves.toContain(`lib (${lib})`);
    await expect(pnpm.dependencies?.("lib")).resolves.toContain(`lib (${lib})`);
  });

  it("identifies unnamed pnpm workspace members by path across inventory and updates", async () => {
    const path = await tree({
      "package.json": JSON.stringify({ private: true, dependencies: { a: "1" } }),
      "node_modules/a/package.json": manifest("a", "1.0.0"),
    });
    const dependencies = { a: { path: join(path, "node_modules/a"), version: "1.0.0" } };
    const pnpm = new Pnpm(
      context("workspace", {
        [`${list} -r`]: [{ path, dependencies }],
        "why --json a -r": [],
        "outdated --format json -r": {
          a: {
            current: "1.0.0",
            wanted: "1.0.0",
            latest: "2.0.0",
            dependentPackages: [{ location: path }],
          },
        },
      }),
    );
    await expect(pnpm.get("a")).resolves.toMatchObject([{ name: "a", workspace: path }]);
    await expect(pnpm.outdated?.()).resolves.toMatchObject([
      { name: "a", workspace: path, latest: "2.0.0" },
    ]);
  });

  it("uses pnpm 10 dependency edges, never the project itself, for why and get", async () => {
    const path = await tree({
      "package.json": manifest("app", "3.0.0"),
      "node_modules/foo/package.json": manifest("foo", "1.0.0"),
    });
    const app = { name: "app", version: "3.0.0", path };
    const foo = { version: "file:lib", path: join(path, "node_modules/foo") };
    const pnpm = new Pnpm(
      context("project", {
        [list]: [app],
        "why --json absent": [app],
        "why --json foo": [
          { ...app, dependencies: { middle: { version: "2.0.0", dependencies: { foo } } } },
        ],
      }),
    );
    await expect(pnpm.get("absent")).resolves.toEqual([]);
    await expect(pnpm.get("foo")).resolves.toMatchObject([
      { name: "foo", version: "1.0.0", direct: false },
    ]);
    await expect(pnpm.why?.("foo")).resolves.toMatch(/foo@1\.0\.0.*middle@2\.0\.0.*app@3\.0\.0/s);
  });

  it("splits workspace outdated keys into one row per dependent project", async () => {
    const root = await tree({ "package.json": manifest("root", "0.0.0") });
    const entry = (current: string, dependents: readonly string[]) => ({
      current,
      wanted: current,
      latest: "3.0.0",
      dependentPackages: dependents.map((name) => ({ name, location: `/ws/${name}` })),
    });
    const pnpm = new Pnpm(
      context("workspace", {
        [`${list} -r`]: [{ name: "root", path: root }],
        "outdated --format json -r": {
          "@s/a@1.0.0": entry("1.0.0", ["x"]),
          "@s/a@2.0.0 (dev)": entry("2.0.0", ["y", "z"]),
          "@s/b": entry("2.5.0", ["x"]),
        },
      }),
    );
    const found = await pnpm.outdated?.();
    expect(found?.map((item) => [item.name, item.current, item.workspace])).toEqual([
      ["@s/a", "1.0.0", "x"],
      ["@s/a", "2.0.0", "y"],
      ["@s/a", "2.0.0", "z"],
      ["@s/b", "2.5.0", "x"],
    ]);
  });

  it("resolves pnpm 10 shims by their script path without evaluating them", async () => {
    const header = '#!/bin/sh\nbasedir=$(dirname "$0")\n';
    const root = await tree({
      "store/a/package.json": manifest("a", "1.2.0", { bin: "cli tool.js" }),
      "store/a/cli tool.js": "",
      "bin/a": header + '  exec "$basedir/node"  "$basedir/../store/a/cli tool.js" "$@"\n',
      "bin/no-interpreter": header + '"$basedir/../store/a/cli tool.js"   "$@"\n',
      "bin/a.cmd": '@SETLOCAL\r\n  node  "%~dp0\\..\\store\\a\\cli tool.js" %*\r\n',
      "bin/a.ps1":
        '#!/usr/bin/env pwsh\n    & "node$exe" "$basedir/../store/a/cli tool.js" $args\n',
      "bin/unrelated": '#!/bin/sh\n  exec node "$basedir/../store/a/cli tool.js" "$@"\n',
    });
    const dependencies = { a: { path: join(root, "store/a"), version: "1.2.0" } };
    const pnpm = new Pnpm(context("global", { "list --json --depth=0 -g": [{ dependencies }] }));
    for (const file of ["a", "no-interpreter", "a.cmd", "a.ps1"]) {
      await expect(pnpm.owner(join(root, "bin", file))).resolves.toMatchObject([
        { name: "a", version: "1.2.0" },
      ]);
    }
    await expect(pnpm.owner(join(root, "bin/unrelated"))).resolves.toEqual([]);
  });

  it("follows a shim trailer to the owning package, not a package of the same name", async () => {
    const root = await tree({
      "store/a/package.json": manifest("a", "1.2.0", { bin: "cli.js" }),
      "store/a/cli.js": "",
      "elsewhere/a/cli.js": "",
      "bin/a": "#!/bin/sh\nexec node x\n# cmd-shim-target=../store/a/cli.js\n",
      "bin/fake": "#!/bin/sh\n# cmd-shim-target=../elsewhere/a/cli.js\n",
    });
    const dependencies = { a: { version: "1.2.0", path: join(root, "store/a") } };
    const pnpm = new Pnpm(context("global", { "list --json --depth=0 -g": [{ dependencies }] }));
    await expect(pnpm.owner(join(root, "bin/a"))).resolves.toMatchObject([
      { name: "a", version: "1.2.0", binaries: ["a"] },
    ]);
    await expect(pnpm.owner(join(root, "bin/fake"))).resolves.toEqual([]);
  });

  it("surfaces native errors without registry credentials", async () => {
    const message = "request to https://user:s3cret@registry.example/a?token=s3cret failed";
    const pnpm = new Pnpm(
      context("project", { "audit --json": { error: { code: "ERR_PNPM_X", message } } }, 1),
    );
    const error = await pnpm.audit?.().catch((reason: unknown) => String(reason));
    expect(error).toContain("ERR_PNPM_X");
    expect(error).not.toContain("s3cret");

    const garbled = new Pnpm(context("project", { "audit --json": "WARN //r/:_authToken=s3cret" }));
    await expect(garbled.audit?.()).rejects.toThrow("not valid JSON");
    await expect(garbled.audit?.()).rejects.not.toThrow("s3cret");
  });
});

describe("node mutations", () => {
  it.each([Npm, Pnpm])("$key keeps a named update to that name", (Type) => {
    for (const scope of Type.scopes) {
      const argv = new Type(context(scope, {})).changes.update?.("a");
      expect(argv?.at(-1)).toBe("a");
    }
  });

  it("offers only what each scope supports natively", () => {
    const npm = new Npm(context("global", {})).capabilities();
    expect(npm).toMatchObject({ why: false, audit: false, sync: false, clean: true });
    const pnpm = new Pnpm(context("global", {})).capabilities();
    expect(pnpm).toMatchObject({ why: true, audit: false, sync: false, clean: true });
  });
});
