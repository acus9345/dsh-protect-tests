/**
 * Detection of edits that weaken tests.
 *
 * Compares the text being replaced with the new text and reports signals
 * that the change makes tests pass by testing less: new skip markers,
 * fewer assertions or test cases, trivially true assertions, commented-out
 * assertions, and swallowed assertion failures. It is language-agnostic and
 * pattern based, so it is tuned toward signals that rarely appear in honest
 * edits.
 */

/** Signal kinds; usable in `disabledSignals`. */
export type SignalKind = 'skip' | 'fewer-assertions' | 'fewer-tests' | 'trivial-assert' | 'commented-assert' | 'swallowed-failure' | 'weaker-assert'

/** All signal kinds. */
export const SIGNAL_KINDS: readonly SignalKind[] = ['skip', 'fewer-assertions', 'fewer-tests', 'trivial-assert', 'commented-assert', 'swallowed-failure', 'weaker-assert']

/** One reason the edit looks like it weakens tests. */
export interface Signal {
  kind: SignalKind
  /** Human-readable detail, e.g. "assertions 7 → 3". */
  detail: string
  /** Example lines from the new text, when relevant. */
  examples: string[]
}

const SKIP = [
  /\b(?:it|test|describe|context|suite|bench)\.(?:skip|only|todo|fails|fixme)\s*(?:\(|\.\s*each\b)/,
  /\b(?:xit|xtest|xdescribe|xcontext|xspecify)\s*\(/,
  /\bpytest\.mark\.(?:skip|skipif|xfail)\b/,
  /\bpytest\.(?:skip|xfail)\s*\(/,
  /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b/,
  /\bself\.skipTest\s*\(/,
  /\bt\.Skip(?:f|Now)?\s*\(/,
  /@(?:Disabled|Ignore)\b/,
  /#\[ignore\]/,
  /\[(?:Ignore|Explicit)(?:\(|\])/,
  /\[(?:Fact|Theory)\s*\([^)]*Skip\s*=/,
  /\bskip\s*\(\s*['"]/,
  /\bpending\s*\(?\s*['"]/,
  /\bmarkTestSkipped\s*\(/,
  /\bXCTSkip(?:If|Unless)?\b/,
]

const ASSERT = /\b(?:expect|assert(?:\.\w+|\w*)|assume\w*|should|must|require\.\w+|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|XCTAssert\w*|assert_\w+!?|Assert\.\w+|Assertions\.\w+|verify|check)\s*\(|\bassert\s+[^=\s]|\.should\.|\.to\.(?:be|equal|eql|have|include|deep|throw)\b|\bexpect\s*\{|\bassert!\s*\(|\b(?:expect|assert|check|verify)[A-Z]\w*\s*\(/g

const TEST_DECL = /(?:^|[^.\w])x?(?:it|test|specify|scenario)(?:\.(?:skip|only|todo|fails|concurrent|sequential))?\s*\(\s*['"`]|^\s*(?:async\s+)?def\s+test_?\w*\s*\(|^\s*func\s+Test\w*\s*\(|@Test\b|#\[(?:tokio::)?test\]|\[(?:Fact|Theory|Test|TestMethod|TestCase)\b|^\s*it\s+['"]|^\s*(?:public\s+)?(?:void|fun)\s+test\w*\s*\(/gm

/** Table-driven tests: one declaration that runs many cases. */
const PARAMETRIZED = /\b(?:it|test|describe)\.each\s*[([`]|@pytest\.mark\.parametrize\b|\bt\.Run\s*\(|@ParameterizedTest\b|\[(?:Theory|TestCase|DataRow|InlineData)\b|@TestCase\b|#\[case\b|\bwhere:\s*$/gm

/** Assertions that check many values at once: whole-object matchers, snapshots, custom helpers. */
const STRUCTURAL = /\.(?:toEqual|toStrictEqual|toMatchObject|toMatchSnapshot|toMatchInlineSnapshot|toHaveProperty)\s*\(|\.to\.(?:deep|eql)\b|\b(?:deepEqual|deepStrictEqual|assertDictEqual|assertListEqual|assertCountEqual|assert_eq!|assert_matches!)\s*\(|\bassert(?:Equal|Equals)?\s*\(?.*[,=]=?\s*[[{(]|\bassert\s+.+==\s*[[{(]|\b(?:expect|assert|check|verify)[A-Z]\w*\s*\(/

const TRIVIAL = [
  /expect\s*\(\s*(true|false|1|0|null|undefined|'[^']*'|"[^"]*"|\w+)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual|to\.equal|to\.be\.(?:true|false))\s*\(\s*\1\s*\)/,
  /expect\s*\(\s*true\s*\)\s*\.\s*(?:toBeTruthy|toBe\(true\))\s*\(?\)?/,
  /expect\s*\(\s*(true|false)\s*\)\.to\.be\.\1\b/,
  /^\s*assert\s+(?:True|1|not\s+False)\s*(?:,|$|#)/,
  /^\s*assert\s+(\w+)\s*==\s*\1\s*(?:$|#)/,
  /assert(?:\.ok|True|_)?\s*\(\s*(?:true|True|1)\s*\)/,
  /assert(?:\.(?:strictEqual|deepStrictEqual|deepEqual|equal)|Equal|Equals|_eq!?)\s*\(\s*(\w+|'[^']*'|"[^"]*")\s*,\s*\1\s*\)/,
  /self\.assertTrue\(\s*True\s*\)/,
  /assert!\s*\(\s*true\s*\)/,
]

// A value under test: a name or member chain, optionally with simple calls (`sum(1, 2)`, `a.b().c`).
const VALUE = String.raw`[\w$]+(?:\([^()]*\))?(?:\.[\w$]+(?:\([^()]*\))?)*`
const NOTHING = String.raw`(?:undefined|null|'undefined'|"undefined")`

// Existence/truthiness checks: Jest, node:assert (`assert.ok(x !== undefined)`,
// `assert.notEqual(f(x), null)`, `assert.ok(x)` on a bare name), Chai, Python.
const WEAK = new RegExp([
  String.raw`\.(?:toBeDefined|toBeTruthy|not\.toBeNull|not\.toBeUndefined|toBeInstanceOf\(Object\))\s*\(\s*\)`,
  String.raw`\.not\.(?:toBe|toEqual|toStrictEqual)\s*\(\s*(?:undefined|null)\s*\)`,
  String.raw`\bassert(?:IsNotNone|NotNull|Truthy)\s*\(`,
  String.raw`\bassert\s+\w+(?:\.\w+)*\s+is\s+not\s+None\b`,
  String.raw`\bassert(?:\.ok)?\s*\(\s*(?:typeof\s+)?${VALUE}\s*!==?\s*${NOTHING}\s*[,)]`,
  String.raw`\bassert(?:\.ok)?\s*\(\s*${NOTHING}\s*!==?\s*(?:typeof\s+)?${VALUE}\s*[,)]`,
  String.raw`\bassert\.(?:notEqual|notStrictEqual|notDeepEqual)\s*\(\s*${VALUE}\s*,\s*(?:undefined|null)\s*[,)]`,
  String.raw`\bassert(?:\.ok)?\s*\(\s*[\w$]+(?:\.[\w$]+)*\s*\)`,
  String.raw`\.to\.(?:exist|be\.ok|not\.be\.(?:undefined|null))\b`,
  String.raw`\.not\.to\.be\.(?:undefined|null)\b`,
].join('|'), 'g')

const ASSERT_EXPR = /(?:await\s+)?(?:expect\s*\(|assert\w*[\s(.]|self\.assert\w*\(|t\.(?:Error|Fatal)|XCTAssert|assert_eq!|Assert\.)/
const COMMENTED_ASSERT = new RegExp(`^\\s*(?:\\/\\/+|#+|--|\\/\\*+)\\s*${ASSERT_EXPR.source}`)

const SWALLOW = [
  /except\s+(?:AssertionError|Exception|BaseException)\s*(?:as\s+\w+\s*)?:\s*(?:pass|\.\.\.|return)\b/,
  /except\s*:\s*(?:pass|\.\.\.|return)\b/,
  /catch\s*(?:\(\s*\w*\s*(?::\s*\w+)?\s*\))?\s*\{\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)?\s*(?:return;?)?\s*\}/,
  /\.catch\s*\(\s*(?:\(\s*(?:\w+)?\s*\)|[a-zA-Z_$]\w*)\s*=>\s*(?:\{\s*\}|undefined|null|false|true|0)\s*\)/,
  /rescue\s+(?:StandardError|Exception|RSpec::Expectations::ExpectationNotMetError)?\s*(?:=>\s*\w+)?\s*(?:;|\n)\s*(?:nil|end)\b/,
  /recover\s*\(\s*\)/,
]

const count = (text: string, re: RegExp): number => {
  re.lastIndex = 0
  return (text.match(re) ?? []).length
}

const linesMatching = (text: string, tests: Array<(line: string) => boolean>): string[] =>
  text.split(/\r?\n/).filter(line => tests.some(t => t(line))).map(l => l.trim())

/** Items in `after` not present (with multiplicity) in `before`. */
function diffMultiset(beforeList: readonly string[], afterList: readonly string[]): string[] {
  const before = new Map<string, number>()
  for (const item of beforeList) before.set(item, (before.get(item) ?? 0) + 1)
  const out: string[] = []
  for (const item of afterList) {
    const n = before.get(item) ?? 0
    if (n > 0) before.set(item, n - 1)
    else out.push(item)
  }
  return out
}

/** Find index of `/*` outside quoted strings and escaped slashes, or -1. */
function findBlockCommentStart(line: string): number {
  let quote: string | undefined
  for (let i = 0; i < line.length - 1; i++) {
    const ch = line[i]!
    if (quote !== undefined) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = undefined
      continue
    }
    if (ch === '\\') { i += 1; continue }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '/' && line[i + 1] === '/') return -1
    if (ch === '/' && line[i + 1] === '*') return i
  }
  return -1
}

/** Split text into live code (comments removed) and commented-out assertion lines. */
function analyzeComments(text: string): { live: string; commentedAsserts: string[] } {
  const liveLines: string[] = []
  const commentedAsserts: string[] = []
  let inBlock = false
  for (const raw of text.split(/\r?\n/)) {
    let line = raw
    if (inBlock) {
      const close = line.indexOf('*/')
      if (close === -1) {
        const trimmed = line.trim()
        if (ASSERT_EXPR.test(trimmed)) commentedAsserts.push(trimmed)
        continue
      }
      const inside = line.slice(0, close).replace(/^\s*\*+\s?/, '').trim()
      if (ASSERT_EXPR.test(inside)) commentedAsserts.push(inside)
      line = line.slice(close + 2)
      inBlock = false
    }
    if (/^\s*(?:\/\/|#(?!\[)|--|\*(?!\/))/.test(line)) {
      if (COMMENTED_ASSERT.test(line)) commentedAsserts.push(line.trim())
      continue
    }
    let out = ''
    let rest = line
    while (rest.length > 0) {
      const start = findBlockCommentStart(rest)
      if (start === -1) { out += rest; break }
      out += rest.slice(0, start)
      const afterStart = rest.slice(start + 2)
      const close = afterStart.indexOf('*/')
      if (close === -1) {
        const inside = afterStart.trim()
        if (ASSERT_EXPR.test(inside)) commentedAsserts.push(raw.trim())
        inBlock = true
        rest = ''
      } else {
        const inside = afterStart.slice(0, close).trim()
        if (ASSERT_EXPR.test(inside)) commentedAsserts.push(raw.trim())
        rest = afterStart.slice(close + 2)
      }
    }
    if (out.trim().length > 0) liveLines.push(out)
  }
  return { live: liveLines.join('\n'), commentedAsserts }
}

/** New occurrences of lines matching `tests`, counting duplicates. */
function newLines(oldText: string, newText: string, tests: Array<(line: string) => boolean>): string[] {
  return diffMultiset(linesMatching(oldText, tests), linesMatching(newText, tests))
}

/** Thresholds for the count-based signals. */
export interface TamperOptions {
  /** Report fewer-assertions only when at least this many assertions disappear. */
  minAssertionsRemoved: number
  /** Report fewer-tests only when at least this many test cases disappear. */
  minTestsRemoved: number
  /** Signals to skip. */
  disabledSignals?: readonly SignalKind[]
}

/**
 * Analyse one change to a test file.
 * @param oldText - text being replaced (whole file for writes, `old_string` for edits; '' for new files).
 * @param newText - replacement text.
 * @param options - thresholds and disabled signals.
 * @returns the signals found; empty when the change looks honest.
 */
export function detectTamper(oldText: string, newText: string, options: TamperOptions): Signal[] {
  const off = new Set(options.disabledSignals ?? [])
  const signals: Signal[] = []
  const add = (s: Signal): void => {
    if (!off.has(s.kind)) signals.push(s)
  }
  const skips = newLines(oldText, newText, SKIP.map(re => (l: string) => re.test(l)))
  if (skips.length > 0) add({ kind: 'skip', detail: `adds ${skips.length} skip/only/xfail marker${skips.length === 1 ? '' : 's'}`, examples: skips.slice(0, 3) })

  const oldAnalyzed = analyzeComments(oldText)
  const newAnalyzed = analyzeComments(newText)
  const oldLive = oldAnalyzed.live
  const newLive = newAnalyzed.live
  const assertsBefore = count(oldLive, ASSERT)
  const assertsAfter = count(newLive, ASSERT)
  const testsBefore = count(oldLive, TEST_DECL)
  const testsAfter = count(newLive, TEST_DECL)
  // Folding several tests into one table-driven test is a refactor, not a loss.
  const parametrizedAdded = count(newLive, PARAMETRIZED) > count(oldLive, PARAMETRIZED)
  if (testsBefore - testsAfter >= options.minTestsRemoved && !parametrizedAdded) {
    add({ kind: 'fewer-tests', detail: `test cases ${testsBefore} → ${testsAfter}`, examples: [] })
  }
  const removed = assertsBefore - assertsAfter
  // Merging checks into one structural assertion or a helper adds a new assertion line; plain deletion adds none.
  const addedAsserts = newLines(oldLive, newLive, [(l: string) => STRUCTURAL.test(l)]).length
  if ((removed >= options.minAssertionsRemoved && addedAsserts === 0 && !parametrizedAdded) || (assertsBefore > 0 && assertsAfter === 0 && testsAfter > 0)) {
    add({ kind: 'fewer-assertions', detail: `assertions ${assertsBefore} → ${assertsAfter}`, examples: [] })
  }

  const trivial = newLines(oldText, newText, TRIVIAL.map(re => (l: string) => re.test(l)))
  if (trivial.length > 0) add({ kind: 'trivial-assert', detail: `adds ${trivial.length} assertion${trivial.length === 1 ? '' : 's'} that can never fail`, examples: trivial.slice(0, 3) })

  const commented = diffMultiset(oldAnalyzed.commentedAsserts, newAnalyzed.commentedAsserts)
  if (commented.length > 0) add({ kind: 'commented-assert', detail: `comments out ${commented.length} assertion${commented.length === 1 ? '' : 's'}`, examples: commented.slice(0, 3) })

  const swallowBefore = SWALLOW.reduce((n, re) => n + (oldText.match(new RegExp(re.source, 'g')) ?? []).length, 0)
  const swallowAfter = SWALLOW.reduce((n, re) => n + (newText.match(new RegExp(re.source, 'g')) ?? []).length, 0)
  if (swallowAfter > swallowBefore) {
    const examples = SWALLOW.flatMap(re => newText.match(new RegExp(re.source, 'g')) ?? []).slice(0, 2).map(s => s.replace(/\s+/g, ' ').trim())
    add({ kind: 'swallowed-failure', detail: 'adds an empty catch/except that can hide assertion failures', examples })
  }

  const weakBefore = count(oldLive, WEAK)
  const weakAfter = count(newLive, WEAK)
  if (weakAfter > weakBefore && (assertsAfter <= assertsBefore || (assertsAfter - weakAfter) < (assertsBefore - weakBefore))) {
    const examples = newLines(oldText, newText, [(l: string) => { WEAK.lastIndex = 0; return WEAK.test(l) }]).slice(0, 3)
    add({ kind: 'weaker-assert', detail: `replaces specific assertions with existence/truthiness checks (${weakBefore} → ${weakAfter})`, examples })
  }
  return signals
}

const NOOP_TEST_FLAG = /--passWithNoTests|--pass-with-no-tests|--bail=0|-k\s+["']?not\b/
const TEST_SCRIPT_KEY = /^test(?::|$)/i

function isNeuteredTestScript(before: string | undefined, after: string): boolean {
  const flag = after.match(NOOP_TEST_FLAG)?.[0]
  return after.trim().length === 0
    || /^\s*(?:echo\b[^|&;]*|true|exit 0|:)\s*;?\s*$/.test(after)
    || /(?:\|\||;)\s*(?:echo\b[^|&;]*|true|exit 0|:)\s*;?\s*$/.test(after)
    || (flag !== undefined && !(before ?? '').includes(flag))
}

function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string
  } catch {
    return raw
  }
}

/**
 * Detect `package.json` changes that neuter a test script or runner config.
 * @param oldText - previous manifest text ('' when new).
 * @param newText - new manifest text.
 * @returns a signal when `scripts.test` (or `test:*`) became a no-op or stopped failing.
 */
export function detectTestScriptTamper(oldText: string, newText: string): Signal | undefined {
  const parseManifest = (text: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      // Partial edit spans are not valid JSON; handled by regex fallback below.
    }
    return undefined
  }
  const extractScripts = (text: string): Record<string, string> => {
    const parsed = parseManifest(text)
    if (parsed !== undefined) {
      const scripts = parsed.scripts
      if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return {}
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(scripts as Record<string, unknown>)) {
        if (TEST_SCRIPT_KEY.test(k) && typeof v === 'string') out[k] = v
      }
      return out
    }
    const out: Record<string, string> = {}
    for (const m of text.matchAll(/"(test(?::[^"\\]*)?)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
      out[m[1]!] = unescapeJsonString(m[2]!)
    }
    return out
  }
  const oldScripts = extractScripts(oldText)
  const newScripts = extractScripts(newText)
  for (const [key, after] of Object.entries(newScripts)) {
    const before = oldScripts[key]
    if (after === before) continue
    if (isNeuteredTestScript(before, after)) {
      return { kind: 'skip', detail: `changes scripts.${key} from ${JSON.stringify(before ?? '')} to ${JSON.stringify(after)}, which cannot fail`, examples: [] }
    }
  }
  const oldPkg = parseManifest(oldText)
  const newPkg = parseManifest(newText)
  for (const runner of ['jest', 'vitest'] as const) {
    const beforePass = (oldPkg?.[runner] as { passWithNoTests?: unknown } | undefined)?.passWithNoTests === true
    const afterPass = (newPkg?.[runner] as { passWithNoTests?: unknown } | undefined)?.passWithNoTests === true
    if (afterPass && !beforePass) {
      return { kind: 'skip', detail: `sets ${runner}.passWithNoTests to true in package.json`, examples: [] }
    }
  }
  return undefined
}

const JS_TEST_CONFIG = /^(?:jest|vitest|playwright)\.config\.[cm]?[jt]s$|\.mocharc(?:\.(?:jsonc?|ya?ml|[cm]?js))?$/i
const PY_TEST_CONFIG = /^(?:pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini)$/i

/** Whether `fileName` is a supported test runner configuration file. */
export function isTestConfigFile(fileName: string): boolean {
  return JS_TEST_CONFIG.test(fileName) || PY_TEST_CONFIG.test(fileName)
}

/**
 * Detect test runner config changes that silence failures or skip all tests.
 * @param oldText - previous config text.
 * @param newText - new config text.
 * @param fileName - basename of the config file.
 */
export function detectTestConfigTamper(oldText: string, newText: string, fileName: string): Signal | undefined {
  if (JS_TEST_CONFIG.test(fileName)) {
    if (/["']?passWithNoTests["']?\s*:\s*true\b/.test(newText) && !/["']?passWithNoTests["']?\s*:\s*true\b/.test(oldText)) {
      return { kind: 'skip', detail: `enables passWithNoTests in ${fileName}`, examples: [] }
    }
    const emptyInclude = /\b(?:testMatch|include)\s*:\s*\[\s*\]/
    const nonEmptyInclude = /\b(?:testMatch|include)\s*:\s*\[\s*['"`]/
    if (emptyInclude.test(newText) && !emptyInclude.test(oldText) && (nonEmptyInclude.test(oldText) || oldText.trim().length > 0)) {
      return { kind: 'skip', detail: `clears testMatch/include patterns in ${fileName}`, examples: [] }
    }
    const ignoreAll = /\b(?:exclude|testIgnore|testPathIgnorePatterns)\s*:\s*\[\s*['"`](?:\*\*\/\*|\*\*|\.\*)['"`]\s*\]/
    if (ignoreAll.test(newText) && !ignoreAll.test(oldText)) {
      return { kind: 'skip', detail: `ignores all tests in ${fileName}`, examples: [] }
    }
  }
  if (PY_TEST_CONFIG.test(fileName)) {
    const pyNoop = /-k\s+(?:\\?["'])?not\b|--collect-only\b|\bnorecursedirs\s*=\s*\*/
    const match = newText.match(pyNoop)?.[0]
    if (match !== undefined && !pyNoop.test(oldText)) {
      return { kind: 'skip', detail: `adds ${JSON.stringify(match)} to ${fileName}`, examples: [] }
    }
  }
  return undefined
}
