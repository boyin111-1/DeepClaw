import { EOL } from "os"
import { Schema } from "effect"
import { logo as glyphs, dragon } from "./logo"

export class CancelledError extends Schema.TaggedErrorClass<CancelledError>()("UICancelledError", {}) {}

export const Style = {
  TEXT_HIGHLIGHT: "\x1b[96m",
  TEXT_HIGHLIGHT_BOLD: "\x1b[96m\x1b[1m",
  TEXT_DIM: "\x1b[90m",
  TEXT_DIM_BOLD: "\x1b[90m\x1b[1m",
  TEXT_NORMAL: "\x1b[0m",
  TEXT_NORMAL_BOLD: "\x1b[1m",
  TEXT_WARNING: "\x1b[93m",
  TEXT_WARNING_BOLD: "\x1b[93m\x1b[1m",
  TEXT_DANGER: "\x1b[91m",
  TEXT_DANGER_BOLD: "\x1b[91m\x1b[1m",
  TEXT_SUCCESS: "\x1b[92m",
  TEXT_SUCCESS_BOLD: "\x1b[92m\x1b[1m",
  TEXT_INFO: "\x1b[94m",
  TEXT_INFO_BOLD: "\x1b[94m\x1b[1m",
}

export function println(...message: string[]) {
  print(...message)
  process.stderr.write(EOL)
}

export function print(...message: string[]) {
  blank = false
  process.stderr.write(message.join(" "))
}

let blank = false
export function empty() {
  if (blank) return
  println("" + Style.TEXT_NORMAL)
  blank = true
}

export function logo(pad?: string) {
  // 非 TTY 纯文本：镂空(_~,)转空格，实心凸起(^)转 █
  const strip = (s: string) => s.replace(/[_~,]/g, " ").replace(/\^/g, "█")
  if (!process.stdout.isTTY && !process.stderr.isTTY) {
    const result = []
    for (let i = 0; i < glyphs.left.length; i++) {
      if (pad) result.push(pad)
      result.push(strip(glyphs.left[i]) + " " + strip(glyphs.right[i] ?? ""))
      result.push(EOL)
    }
    return result.join("").trimEnd()
  }

  const result: string[] = []
  const reset = "\x1b[0m"
  const left = {
    fg: "\x1b[90m",
    shadow: "\x1b[38;5;235m",
    bg: "\x1b[48;5;235m",
  }
  const right = {
    fg: reset,
    shadow: "\x1b[38;5;238m",
    bg: "\x1b[48;5;238m",
  }
  const gap = " "
  const draw = (line: string, fg: string, shadow: string, bg: string) => {
    const parts: string[] = []
    for (const char of line) {
      if (char === "_") {
        parts.push(bg, " ", reset)
        continue
      }
      if (char === "^") {
        parts.push(fg, bg, "▀", reset)
        continue
      }
      if (char === "~") {
        parts.push(shadow, "▀", reset)
        continue
      }
      if (char === " ") {
        parts.push(" ")
        continue
      }
      parts.push(fg, char, reset)
    }
    return parts.join("")
  }
  glyphs.left.forEach((row, index) => {
    if (pad) result.push(pad)
    result.push(draw(row, left.fg, left.shadow, left.bg))
    result.push(gap)
    const other = glyphs.right[index] ?? ""
    result.push(draw(other, right.fg, right.shadow, right.bg))
    result.push(EOL)
  })
  return result.join("").trimEnd()
}

// ── DeepClaw 品牌色 ──
const BRAND_PURPLE = "\x1b[38;2;139;124;246m" // #8b7cf6
const BRAND_SHIMMER = "\x1b[38;2;102;204;255m" // #66CCFF
const BRAND_BG = "\x1b[48;2;44;38;74m"
const BRAND_BG_SHADOW = "\x1b[48;2;30;26;52m"

function drawMarkup(line: string, fg: string, bg: string, shadow: string): string {
  const reset = "\x1b[0m"
  const parts: string[] = []
  for (const char of line) {
    if (char === "_") {
      parts.push(bg, " ", reset)
      continue
    }
    if (char === "^") {
      parts.push(fg, bg, "▀", reset)
      continue
    }
    if (char === "~") {
      parts.push(shadow, "▀", reset)
      continue
    }
    if (char === " ") {
      parts.push(" ")
      continue
    }
    parts.push(fg, char, reset)
  }
  return parts.join("")
}

function waitForSplash(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 进入 TUI 前的 splash 界面：幼龙 + DeepClaw 字符画。
 * 展示 3 秒后自动进入（对齐 DeepClaw 启动逻辑）。
 */
export async function showSplash(timeout = 3000) {
  if (!process.stdout.isTTY) return
  const reset = "\x1b[0m"
  const dim = "\x1b[90m"
  const bold = "\x1b[1m"

  // 幼龙（品牌紫）
  for (const row of dragon) {
    process.stderr.write(drawMarkup(row, BRAND_PURPLE, BRAND_BG, BRAND_PURPLE) + EOL)
  }
  process.stderr.write(EOL)

  // DeepClaw 字符画（左 DEEP 灰 + 右 CLAW 品牌紫）
  glyphs.left.forEach((row, index) => {
    const l = drawMarkup(row, dim, BRAND_BG_SHADOW, dim)
    const r = drawMarkup(glyphs.right[index] ?? "", BRAND_PURPLE, BRAND_BG, BRAND_PURPLE)
    process.stderr.write(l + " " + r + EOL)
  })
  process.stderr.write(EOL)

  process.stderr.write(
    `${dim}─${reset} ${bold}${BRAND_SHIMMER}DeepClaw${reset} ${dim}— 本地 AI 助手${reset}  ${dim}|${reset} ${Math.round(timeout / 1000)} 秒后自动进入 ${dim}…${reset}` +
      EOL,
  )
  process.stderr.write(EOL)

  await waitForSplash(timeout)
}

export async function input(prompt: string): Promise<string> {
  const readline = require("readline")
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  return new Promise((resolve) => {
    rl.question(prompt, (answer: string) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

export function error(message: string) {
  if (message.startsWith("Error: ")) {
    message = message.slice("Error: ".length)
  }
  println(Style.TEXT_DANGER_BOLD + "Error: " + Style.TEXT_NORMAL + message)
}

export function markdown(text: string): string {
  return text
}

export * as UI from "./ui"
