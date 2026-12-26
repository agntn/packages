import { PackageError } from "./manager.ts";

export type Json = Readonly<Record<string, unknown>>;

export interface TreeNode {
  readonly label: string;
  readonly children: readonly TreeNode[];
}

export function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toJson(value: unknown, source: string): Json {
  if (!isJson(value)) throw new PackageError(`${source} returned an unexpected JSON shape`);
  return value;
}

export function toList(value: unknown, source: string): readonly Json[] {
  if (!Array.isArray(value)) throw new PackageError(`${source} returned an unexpected JSON shape`);
  return value.map((item) => toJson(item, source));
}

export function nodeVersion(value: unknown): string | undefined {
  return value === undefined || value === null || value === ""
    ? undefined
    : toText(value, "package version");
}

export function nodeLabel(name: string, version: unknown): string {
  const resolved = nodeVersion(version);
  return resolved ? `${name}@${resolved}` : name;
}

export function toText(value: unknown, source: string): string {
  if (typeof value !== "string") {
    throw new PackageError(`${source} returned an unexpected JSON shape`);
  }
  return value;
}

export function parseJson(stdout: string, source: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    // The raw output is withheld: it can carry registry URLs with credentials.
    throw new PackageError(`${source} returned output that is not valid JSON`);
  }
}

// Drops URL userinfo, query strings and npm auth values from native text.
export function redact(value: string): string {
  return value
    .replaceAll(/([a-z][a-z\d+.-]*:\/\/)[^\s/"']*@/gi, "$1***@")
    .replaceAll(/(:\/\/[^\s"'?#]+)\?[^\s"'#]*/g, "$1")
    .replaceAll(/(_auth(?:Token)?=)[^\s"']+/g, "$1***");
}

export function renderTree(roots: readonly TreeNode[]): string {
  const lines: string[] = [];
  const walk = (node: TreeNode, indent: string): void => {
    lines.push(indent + node.label);
    for (const child of node.children) walk(child, `${indent}  `);
  };
  for (const root of roots) walk(root, "");
  return redact(lines.join("\n"));
}

export function leaf(label: string): TreeNode {
  return { label, children: [] };
}

// The runtime dependencies an installed package.json declares, one level deep.
export function declaredTree(label: string, manifest: Json): TreeNode {
  const fields = ["dependencies", "optionalDependencies", "peerDependencies"] as const;
  const children = fields.flatMap((field) => {
    const suffix = field === "dependencies" ? "" : ` (${field.replace("Dependencies", "")})`;
    return Object.entries(toJson(manifest[field] ?? {}, "package.json")).map(([name, spec]) =>
      leaf(`${name}@${toText(spec, "package.json")}${suffix}`),
    );
  });
  return { label, children };
}

export function renderAudit(counts: unknown, findings: readonly TreeNode[]): string {
  const severities = Object.entries(toJson(counts, "audit"))
    .filter(([severity]) => severity !== "total")
    .map(([severity, count]) => {
      if (typeof count !== "number") throw new PackageError("audit returned an unexpected count");
      return [severity, count] as const;
    });
  const total = severities.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0 && findings.length === 0) return "No known vulnerabilities";
  const found = severities.filter(([, count]) => count > 0);
  const summary = found.map(([severity, count]) => `${severity} ${count}`).join(", ");
  return `Vulnerabilities: ${total} (${summary})\n${renderTree(findings)}`;
}
