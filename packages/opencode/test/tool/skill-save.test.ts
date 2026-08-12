import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { executeSkillSave, type SkillSaveInput } from "@/tool/skill-save"
import { subagentSkillRoot } from "@/tool/skill-hub"
import { localSkillPath } from "@/tool/local-skills"
import { SessionID } from "@/session/schema"

const SID = SessionID.make("sess-save")
const skillsDir = () => path.join(Global.Path.config, "skills")

const runSave = (params: SkillSaveInput) => executeSkillSave(SID, params)

beforeEach(async () => {
  await rm(skillsDir(), { recursive: true, force: true })
  await mkdir(skillsDir(), { recursive: true })
  await rm(subagentSkillRoot(SID), { recursive: true, force: true })
})

afterEach(async () => {
  await rm(skillsDir(), { recursive: true, force: true })
  await rm(subagentSkillRoot(SID), { recursive: true, force: true })
})

describe("skill_save with content", () => {
  it("saves a skill into the local library and reports the path", async () => {
    const result = await runSave({
      name: "pdf-table-extract",
      description: "Extract tables from PDFs",
      content: "1. Install pdfplumber\n2. Run the extract script",
    })
    expect(result.title).toBe("Skill saved: pdf-table-extract")
    expect(result.output).toContain("local skill library")
    const md = await readFile(localSkillPath("pdf-table-extract"), "utf8")
    expect(md).toContain("1. Install pdfplumber")
  })

  it("rejects invalid names and missing content", async () => {
    await expect(runSave({ name: "Bad Name", description: "d", content: "c" })).rejects.toThrow(/kebab-case/)
    await expect(runSave({ name: "ok", description: "d" })).rejects.toThrow(/content or from_installed/)
    await expect(
      runSave({ name: "ok", description: "d", content: "c", from_installed: "x" }),
    ).rejects.toThrow(/not both/)
  })

  it("does not overwrite an existing same-name skill", async () => {
    await runSave({ name: "keep", description: "first", content: "v1" })
    const result = await runSave({ name: "keep", description: "second", content: "v2" })
    expect(result.title).toBe("Skill not saved: keep")
    expect(result.output).toContain("skipped")
    const md = await readFile(localSkillPath("keep"), "utf8")
    expect(md).toContain("v1")
    expect(md).not.toContain("v2")
  })
})

describe("skill_save with from_installed", () => {
  it("copies a skill already installed in the session sandbox", async () => {
    // Simulate a skill the subagent installed in its sandbox.
    const dir = path.join(subagentSkillRoot(SID), "pdf")
    await mkdir(dir, { recursive: true })
    await writeFile(
      path.join(dir, "SKILL.md"),
      "---\nname: pdf\n---\n# PDF toolkit\nRun scripts/extract.sh with the sandbox venv python.",
      "utf8",
    )

    const result = await runSave({
      name: "pdf-copy",
      description: "PDF toolkit copied from SkillHub",
      from_installed: "pdf",
    })
    expect(result.title).toBe("Skill saved: pdf-copy")
    const md = await readFile(localSkillPath("pdf-copy"), "utf8")
    expect(md).toContain("Run scripts/extract.sh")
    expect(md).not.toContain("name: pdf\n---") // frontmatter stripped, body only
    // sandbox file is unchanged (copy, not move)
    expect(await readFile(path.join(dir, "SKILL.md"), "utf8")).toContain("# PDF toolkit")
  })

  it("rejects a from_installed skill not present in the sandbox", async () => {
    await expect(runSave({ name: "ghost", description: "d", from_installed: "ghost" })).rejects.toThrow(
      /no skill "ghost"/,
    )
  })

  it("rejects path-traversal from_installed names", async () => {
    await expect(runSave({ name: "evil", description: "d", from_installed: "../other" })).rejects.toThrow(
      /kebab-case/,
    )
  })
})
