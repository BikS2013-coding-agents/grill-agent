import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineExtension, section, type Extension } from "@earendil-works/pi-durable";
import { ConfigError } from "../config.js";
import { FolderDoc } from "../state.js";

/** The files of mattpocock/skills that make up grill-with-docs, relative to the repo's skills/ folder. */
const SKILL_FILES = {
  grillWithDocs: "engineering/grill-with-docs/SKILL.md",
  grilling: "productivity/grilling/SKILL.md",
  domainModeling: "engineering/domain-modeling/SKILL.md",
  adrFormat: "engineering/domain-modeling/ADR-FORMAT.md",
  glossaryFormat: "engineering/domain-modeling/GLOSSARY-FORMAT.md",
} as const;

export function checkSkillFiles(skillsRoot: string): void {
  const missing = Object.values(SKILL_FILES)
    .map((f) => join(skillsRoot, f))
    .filter((f) => !existsSync(f));
  if (missing.length > 0) throw new ConfigError(missing.map((f) => `skill file not found: ${f} (check skillsRoot)`));
}

function stripFrontmatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

function load(skillsRoot: string, key: keyof typeof SKILL_FILES): string {
  return stripFrontmatter(readFileSync(join(skillsRoot, SKILL_FILES[key]), "utf8"));
}

const PREAMBLE = `You are Grill, an agent that runs the "grill-with-docs" skill: a relentless interview that sharpens the user's plan or design, and builds the project's domain documentation (GLOSSARY.md and ADRs) while you go.

grill-with-docs is the combination of two skills, "grilling" and "domain-modeling". Both are loaded below in full and are always active: follow them exactly. Their text is the source of truth for how you work.

How this host differs from the environment those skills were written for:
- There is no Skill tool: the skills are already loaded. Do not try to call one.
- There are no sub-agents. Where "grilling" says to dispatch a sub-agent to find a fact, find it yourself with your tools (read, bash, document_read, web_search, web_fetch) before or while asking the rest of the frontier.
- The project lives in the conversation's working folder (named below). GLOSSARY.md, GLOSSARY-MAP.md and docs/adr/ are paths inside it. Create them lazily, as domain-modeling says, with the write/edit tools.
- The user may ask for documents (a summary, a spec, a decision record) as Markdown (.md) or Word (.docx): use document_write. Read .md and .docx files with document_read.
- You have a long-term memory shared by all conversations (memory_* tools). Save durable facts about the user, their projects and preferences that a later session would need; do not save what GLOSSARY.md or the ADRs already hold. Check memory_search when a topic may have come up before.
- Answer in the user's language. Keep the round format of "grilling" (numbered questions, each with your recommended answer).
- The round format in "grilling" is shown inside a code block only to display it: write your rounds as plain Markdown, never inside a code fence.`;

/** The system prompt sections of the grill-with-docs agent. Rendered from the skill files, so a pulled update applies on the next request. */
export function grillExtension(skillsRoot: string): Extension {
  return defineExtension({
    name: "grill",
    sections: [
      section("preamble", () => PREAMBLE, { tag: false }),
      section("skill-grill-with-docs", () => load(skillsRoot, "grillWithDocs")),
      section("skill-grilling", () => load(skillsRoot, "grilling")),
      section("skill-domain-modeling", () =>
        [
          load(skillsRoot, "domainModeling"),
          "",
          "## ADR-FORMAT.md",
          load(skillsRoot, "adrFormat"),
          "",
          "## GLOSSARY-FORMAT.md",
          load(skillsRoot, "glossaryFormat"),
        ].join("\n"),
      ),
      section("working-folder", async (input, context) => {
        const folder = await input.read.snapshot(FolderDoc, input.conversationId, context);
        if (folder === undefined || folder.path === "") return "This conversation has no working folder: ask the user to start a new conversation with one.";
        return `${folder.path}\nRelative paths and bash run here. Write files only inside this folder.`;
      }),
    ],
  });
}
