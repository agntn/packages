import { statSync } from "node:fs";
import { join } from "node:path";
import { Type, type ToolCallContext, type ToolResult } from "@agntn/tools";
import * as api from "./index.ts";
import { change, type Change } from "./core/change.ts";
import { execute } from "./core/process.ts";
import { findVenv } from "./core/uv-venv.ts";

interface Selection extends api.Query {
  readonly global?: boolean;
  readonly name?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly apply?: boolean;
}
function options(p: Selection): api.Query {
  if (p.global && p.scope && p.scope !== "global")
    throw new api.PackageError("Conflicting global and scope options");
  return {
    manager: p.manager,
    cwd: p.cwd,
    scope: p.global ? "global" : p.scope,
    signal: p.signal,
    all: p.all,
  };
}
function result<T>(details: T, lines: readonly string[]): ToolResult<T> {
  return { details, content: [{ type: "text", text: lines.join("\n") || "No matches." }] };
}
export function projects(cwd?: string) {
  const projects = api.detect(cwd);
  return result(
    { projects },
    projects.map((p) => `${p.manager} ${p.root} (${p.evidence})`),
  );
}
export async function available(p: api.Options) {
  const managers = await api.managers(p);
  return result(
    { managers },
    managers.flatMap((m) => [
      `${m.manager} ${m.available ? m.version : "unavailable"} ${m.path ?? ""}`,
      ...m.scopes.map(
        (s) =>
          `  ${s.scope}: ${Object.entries(s.capabilities)
            .filter(([, v]) => v)
            .map(([k]) => k)
            .join(", ")}`,
      ),
    ]),
  );
}
const warnings = (failures: readonly api.Failure[]) =>
  failures.map((f) => `Failed ${f.manager}/${f.scope}: ${f.error}`);
function display(
  item: (api.PackageRecord | api.OutdatedPackage) & api.Source & { readonly purl: string },
) {
  const label = `${item.manager}/${item.scope} ${item.name}`;
  if ("current" in item) return `${label} ${item.current} -> ${item.latest} ${item.purl}`;
  return [label, item.version, item.purl, item.workspace, item.path, item.description]
    .filter(Boolean)
    .join(" ");
}
export async function inventory(op: "list" | "get" | "outdated", p: Selection) {
  const selection = options(p);
  const data = await (op === "get"
    ? api.get(p.name!, selection)
    : op === "list"
      ? api.list(selection)
      : api.outdated(selection));
  const start = p.offset ?? 0;
  const items = data.items.slice(start, start + (p.limit ?? 50));
  const end = start + items.length;
  const nextOffset = items.length && end < data.items.length ? end : null;
  return result({ ...data, items, total: data.items.length, nextOffset }, [
    ...items.map(display),
    `${data.items.length} matches${nextOffset === null ? "" : `, next offset ${nextOffset}`}`,
    ...warnings(data.failures),
  ]);
}
export async function ownership(p: Selection & { readonly file: string }) {
  const data = await api.owner(p.file, options(p));
  return result(data, [
    ...data.paths.map((path) => {
      const matches = data.items.filter((i) => i.file === path);
      return `${path}: ${matches.map(display).join(", ") || "no owner found"}`;
    }),
    ...warnings(data.failures),
  ]);
}
export async function report(op: "why" | "dependencies" | "audit", p: Selection) {
  const text = await (op === "audit" ? api.audit(options(p)) : api[op](p.name!, options(p)));
  return result({ report: text }, [text]);
}
function cliHost(host: unknown): host is { cli: true; json: boolean } {
  return typeof host === "object" && host !== null && "cli" in host && host.cli === true;
}
async function confirmChange(text: string, ask: ToolCallContext["ask"]) {
  const answer = await ask?.({
    message: `Run ${text}? This may execute package scripts.`,
    schema: Type.Object({ confirm: Type.Boolean({ title: "Run command" }) }),
  });
  if (answer?.action !== "accept" || answer.content.confirm !== true)
    throw new api.PackageError("Not applied: interactive approval required");
}

function environmentIdentity(plan: api.ChangeResult) {
  if (plan.manager !== "uv" || plan.scope !== "environment") return undefined;
  const config = statSync(join(findVenv(plan.cwd), "pyvenv.cfg"), { bigint: true });
  return `${config.dev}:${config.ino}:${config.ctimeNs}`;
}

export async function mutate(
  request: Change,
  p: Selection,
  { host, signal, ask }: Readonly<ToolCallContext>,
) {
  const selection = { ...options(p), signal };
  const plan = await change(request, selection);
  const command = [plan.manager, ...plan.args].join(" ");
  const text = `${command} (${plan.scope}, ${JSON.stringify(plan.cwd)})`;
  if (!p.apply) return result(plan, [`Preview: ${text}`]);
  if (!cliHost(host)) {
    const environment = environmentIdentity(plan);
    await confirmChange(text, ask);
    const current = await change(request, selection);
    if (
      environmentIdentity(current) !== environment ||
      JSON.stringify(current) !== JSON.stringify(plan)
    )
      throw new api.PackageError("Command changed during confirmation. Preview it again.");
  }
  const interactive = cliHost(host) && !host.json && Boolean(process.stdin.isTTY);
  await execute(plan, { interactive, signal });
  return result({ ...plan, applied: true }, [`Applied: ${text}`]);
}
