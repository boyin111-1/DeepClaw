import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import {
  listLocalSkills,
  localSkillDir,
  localSkillPath,
  parseSkillFrontmatter,
  saveLocalSkill,
  validateSkillName,
} from "@/tool/local-skills"

const skillsDir = () => path.join(Global.Path.config, "skills")

beforeEach(async () => {
  await rm(skillsDir(), { recursive: true, force: true })
  await mkdir(skillsDir(), { recursive: true })
})

afterEach(async () => {
  await rm(skillsDir(), { recursive: true, force: true })
})

describe("validateSkillName", () => {
  it("accepts kebab-case names", () => {
    expect(validateSkillName("pdf-table-extract")).toBeUndefined()
    expect(validateSkillName("sql-query-builder")).toBeUndefined()
    expect(validateSkillName("a1-b2")).toBeUndefined()
  })

  it("rejects path-traversal and illegal characters", () => {
    expect(validateSkillName("../../etc/passwd")).toBeDefined()
    expect(validateSkillName("My Skill")).toBeDefined()
    expect(validateSkillName("snake_case")).toBeDefined()
    expect(validateSkillName("a/b")).toBeDefined()
    expect(validateSkillName("")).toBeDefined()
    expect(validateSkillName("x".repeat(65))).toBeDefined()
  })
})

describe("parseSkillFrontmatter", () => {
  it("extracts name and description", () => {
    const md = "---\nname: pdf\nversion: 1.0.0\ndescription: Extract text from PDFs\n---\n# body"
    expect(parseSkillFrontmatter(md)).toEqual({ name: "pdf", description: "Extract text from PDFs" })
  })

  it("returns empty on missing frontmatter", () => {
    expect(parseSkillFrontmatter("# no frontmatter")).toEqual({})
  })
})

describe("saveLocalSkill", () => {
  it("writes a SKILL.md with valid frontmatter into config/skills/<name>/", async () => {
    const res = await saveLocalSkill({
      name: "pdf-table-extract",
      description: "Extract tables from PDFs",
      content: "1. Install pdfplumber\n2. Run: python extract.py",
    })
    expect(res.saved).toBe(true)
    expect(res.dir).toBe(localSkillDir("pdf-table-extract"))

    const md = await readFile(localSkillPath("pdf-table-extract"), "utf8")
    expect(md).toContain("---\nname: pdf-table-extract\ndescription: Extract tables from PDFs\n---")
    expect(md).toContain("1. Install pdfplumber")
    // round-trips through the frontmatter parser the discovery uses
    expect(parseSkillFrontmatter(md).name).toBe("pdf-table-extract")
  })

  it("skips (never overwrites) when the same name exists", async () => {
    await saveLocalSkill({ name: "keep", description: "first", content: "v1" })
    const second = await saveLocalSkill({ name: "keep", description: "second", content: "v2" })
    expect(second.saved).toBe(false)
    expect(second.skipped).toBe(true)
    expect(second.reason).toContain("already exists")
    const md = await readFile(localSkillPath("keep"), "utf8")
    expect(md).toContain("v1")
    expect(md).not.toContain("v2")
  })

  it("skips invalid names, empty bodies, and frontmatter injection", async () => {
    expect((await saveLocalSkill({ name: "Bad Name", description: "d", content: "c" })).saved).toBe(false)
    expect((await saveLocalSkill({ name: "ok", description: "", content: "c" })).saved).toBe(false)
    expect((await saveLocalSkill({ name: "ok", description: "d", content: "  " })).saved).toBe(false)
    expect((await saveLocalSkill({ name: "ok", description: "d", content: "---\nmalicious" })).saved).toBe(false)
  })

  it("skips content over the budget", async () => {
    const res = await saveLocalSkill({ name: "big", description: "d", content: "x".repeat(5000) })
    expect(res.saved).toBe(false)
    expect(res.reason).toContain("exceeds")
  })
})

describe("listLocalSkills", () => {
  it("lists valid skills sorted by name, ignoring unreadable ones", async () => {
    await saveLocalSkill({ name: "zeta", description: "last", content: "c" })
    await saveLocalSkill({ name: "alpha", description: "first", content: "c" })
    // a dir without SKILL.md (e.g. half-written or a stray folder)
    await mkdir(path.join(skillsDir(), "stray"), { recursive: true })
    // a dir whose SKILL.md has no name
    await mkdir(path.join(skillsDir(), "anon"), { recursive: true })
    await writeFile(path.join(skillsDir(), "anon", "SKILL.md"), "# no frontmatter", "utf8")

    const list = await listLocalSkills()
    expect(list.map((s) => s.name)).toEqual(["alpha", "zeta"])
    expect(list[0]!.description).toBe("first")
  })

  it("returns [] when the library does not exist", async () => {
    await rm(skillsDir(), { recursive: true, force: true })
    expect(await listLocalSkills()).toEqual([])
  })
})
