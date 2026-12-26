import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PackageError } from "./manager.ts";

export interface Project {
  readonly manager: string;
  readonly root: string;
  readonly evidence: string;
}

function nodeProjects(root: string): Project[] {
  const manifest = join(root, "package.json");
  if (existsSync(manifest)) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(manifest, "utf8"));
    } catch {
      throw new PackageError(`Cannot read ${manifest} as JSON`);
    }
    if (
      data &&
      typeof data === "object" &&
      "packageManager" in data &&
      typeof data.packageManager === "string"
    ) {
      return [
        {
          manager: data.packageManager.split("@")[0]!,
          root,
          evidence: "package.json#packageManager",
        },
      ];
    }
  }
  const locks = {
    pnpm: ["pnpm-workspace.yaml", "pnpm-lock.yaml"],
    npm: ["npm-shrinkwrap.json", "package-lock.json"],
    yarn: ["yarn.lock"],
    bun: ["bun.lock", "bun.lockb"],
  };
  return Object.entries(locks).flatMap(([manager, files]) => {
    const evidence = files.find((file) => existsSync(join(root, file)));
    return evidence ? [{ manager, root, evidence }] : [];
  });
}

function localProjects(root: string, found: readonly Project[]): Project[] {
  const results: Project[] = [];
  for (const [manager, files] of Object.entries({
    cargo: ["Cargo.toml"],
    uv: ["uv.lock", "pyproject.toml"],
  })) {
    if (found.some((item) => item.manager === manager)) continue;
    const evidence = files.find((file) => existsSync(join(root, file)));
    if (evidence) results.push({ manager, root, evidence });
  }
  return results;
}

function projectDirectory(cwd: string) {
  const root = resolve(cwd);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw new PackageError(`Not a directory: ${root}`);
  return root;
}

export function detect(cwd = process.cwd()): Project[] {
  let root = projectDirectory(cwd);
  const found: Project[] = [];
  let npmRoot: string | undefined;
  let nodeFound = false;
  for (;;) {
    if (!nodeFound) {
      const projects = nodeProjects(root);
      found.push(...projects);
      nodeFound = projects.length > 0;
      if (!npmRoot && existsSync(join(root, "package.json"))) npmRoot = root;
    }
    found.push(...localProjects(root, found));
    if (dirname(root) === root) break;
    root = dirname(root);
  }
  if (!nodeFound && npmRoot)
    found.push({ manager: "npm", root: npmRoot, evidence: "package.json" });
  return found;
}
