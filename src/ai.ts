import { toAiTools, type AiTools } from "@agntn/tools/ai";
import { packageTools } from "./tools.ts";
export const packagesAiTools: AiTools<typeof packageTools> = toAiTools(packageTools);
