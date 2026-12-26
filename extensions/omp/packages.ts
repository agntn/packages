import { existsSync } from "node:fs";
import { registerOmpTools } from "@agntn/tools/omp";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type * as Definitions from "../../dist/tools.d.mts";

function describeCall(args: Readonly<Record<string, unknown>>) {
  return Object.entries(args)
    .map(([k, v]) => `${k}=${String(v).slice(0, 120)}`)
    .join(" ");
}
export default async function packagesExtension(pi: ExtensionAPI) {
  const source = new URL("../../src/tools.ts", import.meta.url);
  const { packageTools } = (await (existsSync(source)
    ? import("../../src/tools.ts")
    : import("../../dist/tools.mjs"))) as typeof Definitions;
  pi.setLabel("Packages");
  registerOmpTools(pi, packageTools, {
    Text: pi.pi.Text,
    renderers: Object.fromEntries(packageTools.map((tool) => [tool.name, { describeCall }])),
  });
}
