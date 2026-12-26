import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PackageRecord } from "./manager.ts";
import { isJson, parseJson, toJson, type Json } from "./node-json.ts";
import { parse } from "yaml";

// pnpm and Windows command shims are small scripts; anything larger is not one.
const SHIM_LIMIT = 64 * 1024;

async function ifExists<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    }
    throw error;
  }
}

/**
 * A workspace shares its installation policy through the root modules directory.
 *
 * @param directory - Project whose installed packages pnpm listed.
 * @returns {Promise<Json>} Group flags from the nearest installation, or none if no policy was recorded.
 */
export async function includedGroups(directory: string): Promise<Json> {
  for (let root = directory; ; root = dirname(root)) {
    const file = join(root, "node_modules", ".modules.yaml");
    const text = await ifExists(() => readFile(file, "utf8"));
    if (text !== undefined) {
      if (root !== directory && !(await workspaceIncludes(root, directory))) return {};
      const data: unknown = parse(text);
      return isJson(data) && isJson(data["included"]) ? data["included"] : {};
    }
    if (dirname(root) === root) return {};
  }
}

async function workspaceIncludes(root: string, directory: string) {
  const file = join(root, "node_modules", ".pnpm-workspace-state-v1.json");
  const content = await ifExists(() => readFile(file, "utf8"));
  if (!content) return false;
  const state = toJson(parseJson(content, file), file);
  return isJson(state["projects"]) && Object.hasOwn(state["projects"], directory);
}

export function canonical(path: string): Promise<string | undefined> {
  return ifExists(() => realpath(path));
}

export async function readManifest(directory: string): Promise<Json | undefined> {
  const content = await ifExists(() => readFile(join(directory, "package.json"), "utf8"));
  if (content === undefined) return undefined;
  return toJson(parseJson(content, "package.json"), "package.json");
}

export function binaries(name: string, bin: unknown): readonly string[] | undefined {
  if (typeof bin === "string") return [name.slice(name.indexOf("/") + 1)];
  return isJson(bin) ? Object.keys(bin) : undefined;
}

// pnpm 10 writes the target into each invocation instead of a cmd-shim-target trailer.
function legacyShimTarget(content: string): string | undefined {
  if (/^#!\/bin\/sh\r?\nbasedir=\$\(dirname /.test(content))
    return /"\$basedir\/([^"\r\n]+)"[ \t]+"\$@"\r?$/m.exec(content)?.[1];
  if (content.startsWith("@SETLOCAL"))
    return /"%~dp0\\([^"\r\n]+)"[ \t]+%\*\r?$/m.exec(content)?.[1]?.replaceAll("\\", "/");
  if (content.startsWith("#!/usr/bin/env pwsh"))
    return /"\$basedir\/([^"\r\n]+)"[ \t]+\$args\r?$/m.exec(content)?.[1];
  return undefined;
}
async function executableTarget(path: string): Promise<string | undefined> {
  const real = await canonical(path);
  if (real === undefined) return undefined;
  const info = await stat(real);
  if (!info.isFile() || info.size > SHIM_LIMIT) return real;
  const content = await readFile(real, "utf8");
  const trailer = content.startsWith("#!")
    ? /^# cmd-shim-target=(.+?)\r?$/m.exec(content)?.[1]
    : undefined;
  const target = trailer ?? legacyShimTarget(content);
  return target === undefined ? real : canonical(resolve(dirname(real), target));
}

// Files under a nested node_modules belong to the nested package, not to this one.
function contains(directory: string, target: string): boolean {
  const inner = relative(directory, target);
  if (isAbsolute(inner)) return false;
  const parts = inner.split(sep);
  return parts[0] !== ".." && !parts.includes("node_modules");
}

export async function owningPackage(
  path: string,
  candidates: readonly PackageRecord[],
): Promise<PackageRecord | undefined> {
  const target = await executableTarget(path);
  if (target === undefined) return undefined;
  const located = await Promise.all(
    candidates.map(async (record) => {
      const directory = record.path === undefined ? undefined : await canonical(record.path);
      return directory !== undefined && contains(directory, target)
        ? { record, depth: directory.length }
        : undefined;
    }),
  );
  let best: (typeof located)[number];
  for (const match of located) {
    if (match && (!best || match.depth > best.depth)) best = match;
  }
  return best?.record;
}
