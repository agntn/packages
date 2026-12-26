import { existsSync } from "node:fs";
import { registerPiTools } from "@agntn/tools/pi";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type * as Definitions from "../../dist/tools.d.mts";

export default async function packagesExtension(pi: ExtensionAPI) {
  const source = new URL("../../src/tools.ts", import.meta.url);
  const dist = new URL("../../dist/tools.mjs", import.meta.url);
  const { packageTools } = (await import(
    existsSync(source) ? source.href : dist.href
  )) as typeof Definitions;
  registerPiTools(pi, packageTools);
}
