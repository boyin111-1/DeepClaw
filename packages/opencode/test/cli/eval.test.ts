import { describe, expect, it } from "bun:test"
import { buildPrompt, extractCode, normValue, scoreCase } from "@/cli/cmd/eval"

describe("eval buildPrompt", () => {
  it("assembles task prompt, function, examples", () => {
    const p = buildPrompt("Implement functions.", {
      function_name: "is_perfect_square",
      task_description: "checks squares",
      inputs: ["9", "8"],
      expected_outputs: ["True", "False"],
    })
    expect(p).toContain("Function: is_perfect_square")
    expect(p).toContain("is_perfect_square(9) -> True")
    expect(p).toContain("Return ONLY the Python code")
  })
})

describe("eval extractCode", () => {
  it("extracts fenced python block", () => {
    const code = extractCode('Here:\n```python\ndef f():\n    return 1\n```\ndone')
    expect(code).toContain("def f():")
    expect(code).not.toContain("```")
  })

  it("falls back to everything from def", () => {
    const code = extractCode("Sure.\ndef f():\n    return 2\n")
    expect(code).toContain("def f():")
  })

  it("returns raw output when nothing matches", () => {
    expect(extractCode("no code here")).toBe("no code here")
  })
})

describe("eval scoreCase", () => {
  it("scores a correct implementation 1.0", () => {
    const code = `def is_perfect_square(n):
    import math
    return math.isqrt(n) ** 2 == n`
    expect(scoreCase(code, "is_perfect_square", ["9", "8"], ["True", "False"])).toBe(1.0)
  })

  it("handles multi-argument calls", () => {
    const code = `def rotate_left(items, n):
    if not items: return items
    n = n % len(items)
    return items[n:] + items[:n]`
    expect(scoreCase(code, "rotate_left", ["[1, 2, 3, 4], 1", "[1, 2, 3, 4], 5"], ["[2, 3, 4, 1]", "[2, 3, 4, 1]"])).toBe(1.0)
  })

  it("handles string normalization", () => {
    const code = `def normalize_whitespace(s):
    return " ".join(s.split())`
    expect(scoreCase(code, "normalize_whitespace", ["'  hello  world  '"], ["'hello world'"])).toBe(1.0)
  })

  it("returns 0 on broken code or missing function", () => {
    expect(scoreCase("def other(): pass", "missing_fn", ["1"], ["1"])).toBe(0)
    expect(scoreCase("def f(:\n  bad", "f", ["1"], ["1"])).toBe(0)
  })

  it("gives partial credit", () => {
    const code = `def parity(x):
    return x % 2 == 0`
    expect(scoreCase(code, "parity", ["2", "3"], ["True", "True"])).toBe(0.5)
  })
})

describe("eval normValue", () => {
  it("keeps strings as-is and JSON-serializes others", () => {
    expect(normValue("abc")).toBe("abc")
    expect(normValue([1, 2])).toBe("[1,2]")
    expect(normValue({ a: 1 })).toBe('{"a":1}')
  })
})
