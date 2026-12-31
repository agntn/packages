import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultPackageManager,
  loadSkillsFromDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vite-plus/test";

it("ships the package skills Pi advertises", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "packages-skills-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const archive = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--silent", "--pack-destination", cwd],
    { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
  );
  execFileSync("tar", ["-xf", archive.trim()], { cwd });
  const root = join(cwd, "package");
  const manager = new DefaultPackageManager({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory(),
  });
  const resources = await manager.resolveExtensionSources([root]);
  const enabled = new Set(resources.skills.filter((s) => s.enabled).map((s) => s.path));
  const { skills, diagnostics } = loadSkillsFromDir({ dir: join(root, "skills"), source: root });
  expect(diagnostics).toEqual([]);
  const visible = skills.filter((skill) => enabled.has(skill.filePath));
  expect(visible.map((skill) => skill.name).sort()).toEqual([
    "packages-audit",
    "packages-change",
    "packages-inspect",
    "packages-owner",
    "packages-why",
  ]);
  expect(new Set(visible.map((skill) => skill.description)).size).toBe(visible.length);

  for (const skill of visible) {
    expect(skill.filePath).toBe(join(root, "skills", skill.name, "SKILL.md"));
  }
});
