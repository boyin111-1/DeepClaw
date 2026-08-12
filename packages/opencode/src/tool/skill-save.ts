import { Effect, Schema } from "effect"
import { readFile } from "node:fs/promises"
import path from "node:path"
import * as Tool from "./tool"
import { saveLocalSkill, validateSkillName } from "./local-skills"
import { subagentSkillRoot } from "./skill-hub"
import DESCRIPTION_SAVE from "./skill-save.txt"

/**
 * skill_save — the explicit persistence channel from any agent (main or
 * subagent) into the local skill library. Unlike the per-subagent sandbox
 * (scoped to one session, discarded on task end), skills saved here are
 * user-level data shared across sessions: the main agent's `skill` tool and
 * every subagent's skill_search can see them.
 *
 * Two modes:
 * - content: distill a reusable pattern directly (name/description/body).
 * - from_installed: copy a skill already installed in the current session
 *   sandbox (e.g. one learned from SkillHub) into the local library.
 */

export const SkillSaveParameters = Schema.Struct({
  name: Schema.String.annotate({
    description: "Kebab-case skill name, e.g. 'pdf-table-extract'. Lowercase letters, digits, hyphens only.",
  }),
  description: Schema.String.annotate({
    description: "One-line description of when to use this skill.",
  }),
  content: Schema.optional(Schema.String).annotate({
    description: "The skill body: concrete reusable steps, commands, and pitfalls. Mutually exclusive with from_installed.",
  }),
  from_installed: Schema.optional(Schema.String).annotate({
    description: "Name of a skill already installed in this session's sandbox to copy into the local library. Mutually exclusive with content.",
  }),
})

export interface SkillSaveInput {
  name: string
  description: string
  content?: string
  from_installed?: string
}

function stripFrontmatter(skillMd: string): string {
  const m = skillMd.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return m ? skillMd.slice(m[0].length).trim() : skillMd.trim()
}

async function readInstalledBody(sessionID: string, installedName: string): Promise<string> {
  const invalid = validateSkillName(installedName)
  if (invalid) throw new Error(`from_installed invalid: ${invalid}`)
  const skillPath = path.join(subagentSkillRoot(sessionID), installedName, "SKILL.md")
  const md = await readFile(skillPath, "utf8").catch(() => {
    throw new Error(
      `from_installed: no skill "${installedName}" found in this session's sandbox — install it with skill_install first, or pass content directly.`,
    )
  })
  const body = stripFrontmatter(md)
  if (!body) throw new Error(`from_installed: skill "${installedName}" has no body to copy`)
  return body
}

/** Pure core of skill_save (no Tool services needed, directly testable). */
export async function executeSkillSave(
  sessionID: string,
  params: SkillSaveInput,
): Promise<{ title: string; output: string }> {
  const invalid = validateSkillName(params.name)
  if (invalid) throw new Error(`skill_save failed: ${invalid}`)

  let content = params.content
  if (params.from_installed) {
    if (content) throw new Error("skill_save failed: pass either content or from_installed, not both")
    content = await readInstalledBody(sessionID, params.from_installed)
  }
  if (!content) throw new Error("skill_save failed: provide content or from_installed")

  const result = await saveLocalSkill({
    name: params.name,
    description: params.description,
    content,
  })

  if (!result.saved) {
    return {
      title: `Skill not saved: ${result.name}`,
      output: `skill_save skipped: ${result.reason}`,
    }
  }
  return {
    title: `Skill saved: ${result.name}`,
    output: [
      `Saved skill "${result.name}" to the local skill library:`,
      result.dir,
      `It is now discoverable by the skill tool and by subagent skill_search (local results rank first).`,
      `Note: it becomes available in <available_skills> of the next session (discovery is cached per process).`,
    ].join("\n"),
  }
}

export const SkillSaveTool = Tool.define<typeof SkillSaveParameters, Record<string, never>, never>(
  "skill_save",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION_SAVE,
      parameters: SkillSaveParameters,
      execute: (params: Schema.Schema.Type<typeof SkillSaveParameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const { title, output } = yield* Effect.tryPromise({
            try: () =>
              executeSkillSave(ctx.sessionID, {
                name: params.name,
                description: params.description,
                content: params.content,
                from_installed: params.from_installed,
              }),
            catch: (err) => new Error((err as Error).message),
          })
          return { title, metadata: {}, output }
        }).pipe(Effect.orDie),
    }
  }),
)
