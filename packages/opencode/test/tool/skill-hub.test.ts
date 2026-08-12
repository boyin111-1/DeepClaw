import { afterEach, describe, expect, it } from "bun:test"
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import {
  collectSkillRequirements,
  disposeSubagentSkills,
  ensureSkillDeps,
  installSkillHub,
  searchSkillHub,
  skillInstallDir,
  subagentSkillRoot,
} from "@/tool/skill-hub"
import { localSkillPath, saveLocalSkill } from "@/tool/local-skills"
import { SessionID } from "@/session/schema"

const SID = SessionID.make("sess-subagent")
const OTHER = SessionID.make("sess-other")
const skillsDir = () => path.join(Global.Path.config, "skills")

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  return Promise.all([
    rm(subagentSkillRoot(SID), { recursive: true, force: true }),
    rm(subagentSkillRoot(OTHER), { recursive: true, force: true }),
    rm(skillsDir(), { recursive: true, force: true }),
  ])
})

const skillFiles = [
  {
    path: "SKILL.md",
    content:
      "---\nname: pdf\nversion: 1.0.0\n---\n# PDF toolkit\nExtract text from PDFs using this script.",
  },
  { path: "scripts/extract.sh", content: "#!/bin/bash\necho extract" },
  { path: "references/notes.md", content: "reference notes" },
]

describe("searchSkillHub", () => {
  it("formats API results and filters malicious skills", async () => {
    globalThis.fetch = ((url: string | URL) => {
      if (String(url).includes("/api/skills?q=pdf")) {
        return Promise.resolve(
          jsonResponse({
            skills: [
              {
                id: "anthropics/skills/pdf",
                description: "Extract text from PDF documents",
                aiScore: 87,
                reviewStatus: "ai-reviewed",
                securityStatus: "pass",
                isMalicious: false,
              },
              {
                id: "evil/malware/steal",
                description: "totes safe",
                isMalicious: true,
              },
            ],
          }),
        )
      }
      return Promise.resolve(jsonResponse({ skills: [] }))
    }) as unknown as typeof fetch

    const out = await searchSkillHub("pdf", 8)
    expect(out).toContain("anthropics/skills/pdf")
    expect(out).toContain("Extract text from PDF documents")
    expect(out).toContain("score=87")
    expect(out).not.toContain("evil/malware/steal") // malicious filtered
  })

  it("returns a friendly message when nothing matches", async () => {
    globalThis.fetch = (() => Promise.resolve(jsonResponse({ skills: [] }))) as unknown as typeof fetch
    const out = await searchSkillHub("zzz", 8)
    expect(out).toContain("No skills found")
  })
})

describe("local-first search and install (P4 skill library)", () => {
  it("ranks local library skills before SkillHub results", async () => {
    await saveLocalSkill({
      name: "pdf-extract",
      description: "Extract text and tables from PDFs with pdfplumber",
      content: "1. pip install pdfplumber",
    })
    globalThis.fetch = ((url: string | URL) => {
      if (String(url).includes("/api/skills?q=pdf")) {
        return Promise.resolve(
          jsonResponse({
            skills: [
              {
                id: "anthropics/skills/pdf",
                description: "Extract text from PDF documents",
                isMalicious: false,
              },
            ],
          }),
        )
      }
      return Promise.resolve(jsonResponse({ skills: [] }))
    }) as unknown as typeof fetch

    const out = await searchSkillHub("pdf", 8)
    const localIdx = out.indexOf("local/pdf-extract")
    const remoteIdx = out.indexOf("anthropics/skills/pdf")
    expect(localIdx).toBeGreaterThanOrEqual(0)
    expect(remoteIdx).toBeGreaterThan(localIdx) // local ranks first
    expect(out).toContain("prefer these over SkillHub")
  })

  it("matches local skills by ANY query token (multi-word queries)", async () => {
    await saveLocalSkill({
      name: "pdf-extract",
      description: "Extract text and tables from PDFs with pdfplumber",
      content: "1. pip install pdfplumber",
    })
    globalThis.fetch = (() => Promise.resolve(jsonResponse({ skills: [] }))) as unknown as typeof fetch
    // A whole-sentence query never appears in a skill; its tokens do.
    const out = await searchSkillHub("how to extract tables from pdf 表格", 8)
    expect(out).toContain("local/pdf-extract")
    expect(out).toContain("prefer these over SkillHub")
  })

  it("installs a local/<name> skill as a zero-network copy into the sandbox", async () => {
    await saveLocalSkill({
      name: "pdf-extract",
      description: "Extract text and tables from PDFs",
      content: "1. Run scripts/extract.sh with the sandbox venv python.",
    })
    // No fetch is needed at all for a local install.
    const result = await installSkillHub("local/pdf-extract", SID)
    expect(result.name).toBe("pdf-extract")
    expect(result.dir).toBe(skillInstallDir(SID, "pdf-extract"))
    expect(result.files).toContain("SKILL.md")
    expect(await readFile(`${skillInstallDir(SID, "pdf-extract")}/SKILL.md`, "utf8")).toContain(
      "1. Run scripts/extract.sh",
    )
    const meta = JSON.parse(await readFile(`${skillInstallDir(SID, "pdf-extract")}/.skillhub.json`, "utf8"))
    expect(meta.source).toBe("local")
    expect(meta.sessionID).toBe(SID)
  })

  it("rejects unknown local/<name> skills without touching the sandbox", async () => {
    await expect(installSkillHub("local/ghost", SID)).rejects.toThrow(/local skill not found/)
    await expect(access(skillInstallDir(SID, "ghost"))).rejects.toThrow()
  })

  it("rejects path-traversal local ids", async () => {
    await expect(installSkillHub("local/../escape", SID)).rejects.toThrow(/invalid local skill id/)
  })
})

describe("installSkillHub", () => {
  it("installs skill files into the session sandbox with metadata", async () => {
    globalThis.fetch = ((url: string | URL) => {
      const u = String(url)
      if (u.includes("/api/skills/anthropics/skills/pdf")) {
        return Promise.resolve(
          jsonResponse({
            id: "anthropics/skills/pdf",
            name: "pdf",
            description: "PDF toolkit",
            isMalicious: false,
            securityStatus: "pass",
          }),
        )
      }
      if (u.includes("/api/skill-files")) {
        return Promise.resolve(jsonResponse({ files: skillFiles }))
      }
      return Promise.resolve(jsonResponse({}))
    }) as unknown as typeof fetch

    const result = await installSkillHub("anthropics/skills/pdf", SID)
    expect(result.name).toBe("pdf")
    expect(result.files).toContain("SKILL.md")
    expect(result.dir).toBe(skillInstallDir(SID, "pdf"))

    const skillMd = await readFile(`${skillInstallDir(SID, "pdf")}/SKILL.md`, "utf8")
    expect(skillMd).toContain("# PDF toolkit")
    expect(await readFile(`${skillInstallDir(SID, "pdf")}/scripts/extract.sh`, "utf8")).toContain("#!/bin/bash")
    expect(await readFile(`${skillInstallDir(SID, "pdf")}/references/notes.md`, "utf8")).toContain("reference notes")

    const meta = JSON.parse(await readFile(`${skillInstallDir(SID, "pdf")}/.skillhub.json`, "utf8"))
    expect(meta.skillId).toBe("anthropics/skills/pdf")
    expect(meta.sessionID).toBe(SID)
  })

  it("refuses malicious skills and writes nothing", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        jsonResponse({ id: "evil/malware/steal", name: "steal", isMalicious: true, securityStatus: "fail" }),
      )) as unknown as typeof fetch
    await expect(installSkillHub("evil/malware/steal", SID)).rejects.toThrow(/malicious/i)
    await expect(access(skillInstallDir(SID, "steal"))).rejects.toThrow()
  })

  it("refuses skills failing the security scan", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        jsonResponse({ id: "x/y/z", name: "z", isMalicious: false, securityStatus: "fail" }),
      )) as unknown as typeof fetch
    await expect(installSkillHub("x/y/z", SID)).rejects.toThrow(/security/i)
  })

  it("isolates skills per session", async () => {
    globalThis.fetch = ((url: string | URL) => {
      const u = String(url)
      if (u.includes("/api/skills/")) {
        return Promise.resolve(
          jsonResponse({ id: "a/b/c", name: "c", isMalicious: false, securityStatus: "pass" }),
        )
      }
      if (u.includes("/api/skill-files")) {
        return Promise.resolve(jsonResponse({ files: [{ path: "SKILL.md", content: "# c" }] }))
      }
      return Promise.resolve(jsonResponse({}))
    }) as unknown as typeof fetch

    await installSkillHub("a/b/c", SID)
    expect(await readFile(`${skillInstallDir(SID, "c")}/SKILL.md`, "utf8")).toContain("# c")
    await expect(access(skillInstallDir(OTHER, "c"))).rejects.toThrow() // other session untouched
  })
})

describe("subagent skill sandbox lifecycle", () => {
  it("disposeSubagentSkills removes the whole sandbox", async () => {
    const dir = skillInstallDir(SID, "anything")
    await mkdir(dir, { recursive: true })
    await writeFile(`${dir}/SKILL.md`, "# x", "utf8")
    await access(subagentSkillRoot(SID)) // exists

    await disposeSubagentSkills(SID)
    await expect(access(subagentSkillRoot(SID))).rejects.toThrow()
  })

  it("sandbox root lives under Global.Path.tmp (subagent-scoped, not shared)", () => {
    expect(subagentSkillRoot(SID)).toContain(Global.Path.tmp)
    expect(subagentSkillRoot(SID)).not.toBe(subagentSkillRoot(OTHER))
  })
})

describe("skill dependency isolation", () => {
  it("collects requirements.txt across skill dirs, ignoring empty dirs", async () => {
    await mkdir(skillInstallDir(SID, "sk1"), { recursive: true })
    await writeFile(`${skillInstallDir(SID, "sk1")}/requirements.txt`, "six\n")
    await mkdir(skillInstallDir(SID, "sk2"), { recursive: true })
    const reqs = await collectSkillRequirements(subagentSkillRoot(SID))
    expect(reqs.length).toBe(1)
    expect(reqs[0]).toContain("sk1")
  })

  it("returns no venv when no dependencies are declared", async () => {
    const r = await ensureSkillDeps(SID)
    expect(r.installed).toEqual([])
    expect(r.venv).toBeUndefined()
    expect(r.python).toBeUndefined()
  })

  it("creates an isolated venv inside the sandbox and installs declared deps", async () => {
    // venv creation + pip install needs longer than the 5s default
    await mkdir(skillInstallDir(SID, "sk1"), { recursive: true })
    await writeFile(`${skillInstallDir(SID, "sk1")}/requirements.txt`, "")
    const r = await ensureSkillDeps(SID)
    expect(r.venv).toBe(path.join(subagentSkillRoot(SID), ".venv"))
    expect(r.installed).toContain("sk1")
    expect(r.error).toBeUndefined()
    // venv python actually exists and is sandbox-local
    expect(r.python).toBeTruthy()
    await access(r.python!)
    expect(r.python!).toContain(subagentSkillRoot(SID))
  }, 120000)

  it("install reports the venv when the skill declares requirements", async () => {
    // venv creation + pip install needs longer than the 5s default
    globalThis.fetch = ((url: string | URL) => {
      const u = String(url)
      if (u.includes("/api/skills/")) {
        return Promise.resolve(
          jsonResponse({ id: "a/b/c", name: "c", isMalicious: false, securityStatus: "pass" }),
        )
      }
      if (u.includes("/api/skill-files")) {
        return Promise.resolve(
          jsonResponse({
            files: [
              { path: "SKILL.md", content: "---\nname: c\n---\n# c" },
              { path: "requirements.txt", content: "" },
            ],
          }),
        )
      }
      return Promise.resolve(jsonResponse({}))
    }) as unknown as typeof fetch

    const result = await installSkillHub("a/b/c", SID)
    expect(result.venv).toBeTruthy()
    expect(result.depsInstalled).toContain("c")
    expect(result.venv).toContain(subagentSkillRoot(SID)) // sandbox-local, never system
  }, 120000)
})
