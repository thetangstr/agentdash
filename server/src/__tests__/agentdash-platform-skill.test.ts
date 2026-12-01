import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CORE_INSTRUCTION_BLOCK_SLUGS } from "../services/agent-instruction-refresh.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const agents = readFileSync(path.join(root, "server/src/onboarding-assets/default/AGENTS.md"), "utf8");
// Complete, top-level blocks, exactly as the generator and the refresh parse them.
const slugs = [...agents.matchAll(/<!--\s*AgentDash:\s*([\w-]+)[^>]*?-->([\s\S]*?)<!--\s*\/AgentDash:\s*\1\s*-->/g)].map((m) => m[1]!);

describe("agentdash-platform skill", () => {
  it("is in sync with the default AGENTS.md (run scripts/generate-agentdash-platform-skill.mjs)", () => {
    expect(() => execFileSync(process.execPath, [path.join(root, "scripts/generate-agentdash-platform-skill.mjs"), "--check"], { stdio: "pipe" })).not.toThrow();
  });

  it("serves every non-core block as a reference, and the generator's core list matches the refresh's", async () => {
    const refs = readdirSync(path.join(root, "skills/agentdash-platform/references")).map((f) => f.replace(/\.md$/, "")).sort();
    const moved = slugs.filter((s) => !CORE_INSTRUCTION_BLOCK_SLUGS.has(s)).sort();
    expect(refs).toEqual(moved);
    const { CORE, INDEX_SLUG } = await import(path.join(root, "scripts/generate-agentdash-platform-skill.mjs"));
    expect(new Set([...CORE, INDEX_SLUG])).toEqual(CORE_INSTRUCTION_BLOCK_SLUGS);
  });

  it("is a required bundled skill, so every agent whose adapter syncs skills receives it", () => {
    const skill = readFileSync(path.join(root, "skills/agentdash-platform/SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: agentdash-platform\n/);
    expect(skill).not.toMatch(/^\s*required\s*:\s*false\s*$/m);
  });
});
