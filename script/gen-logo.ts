// 用 figlet 程序生成 DeepClaw 字符画 logo（字体：Pagga），输出 packages/tui/src/logo.ts 的 left/right 数据。
//
// 用法：
//   cd /tmp && mkdir figgen && cd figgen && bun init -y && bun add figlet
//   bun run <repo>/script/gen-logo.ts "DeepClaw"
//
// 说明：░ 是 Pagga 字体的左边框/分隔，映射为 opencode 的阴影标记 `_`；
//       left = 单词前半（DEEP，muted 色），right = 后半（CLAW，primary 色）。

import figlet from "figlet"

const word = process.argv[2] ?? "DeepClaw"
const half = Math.ceil(word.length / 2)

const raw = figlet.textSync(word, { font: "Pagga" })
const lines = raw.split("\n").filter((l) => l.trim() !== "").map((l) => l.replace(/░/g, "_"))

const width = raw
  .split("\n")
  .filter((l) => l.trim() !== "")
  .reduce((max, l) => Math.max(max, l.length), 0)

const leftHalf = Math.ceil(width * (half / word.length))
const left: string[] = []
const right: string[] = []
for (const line of lines) {
  left.push(line.slice(0, leftHalf).replace(/\s+$/, ""))
  right.push(line.slice(leftHalf).replace(/^\s+/, "").replace(/\s+$/, ""))
}

console.log(`// figlet Pagga 生成 "${word}"（${word.length} 字符，${lines.length} 行）`)
console.log("left: [")
for (const l of left) console.log(`  "${l}",`)
console.log("]")
console.log("right: [")
for (const l of right) console.log(`  "${l}",`)
console.log("]")
