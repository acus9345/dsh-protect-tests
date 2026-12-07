/**
 * dsh-protect-tests: catches an agent making tests pass by testing less.
 *
 * Runs on `tools/pre-execute`. For edits to test files it compares old and
 * new text and blocks changes that add skips, drop assertions or test
 * cases, add assertions that cannot fail, comment assertions out, or swallow
 * failures. It also blocks `rm` of test files and `package.json` test
 * scripts that can no longer fail. The model is told what it changed and
 * asked to fix the code instead; an identical retry confirms an intentional
 * change, and the reason makes it say why.
 *
 * @module dsh-protect-tests
 */
import { createHash } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, posix, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { detectTamper, detectTestConfigTamper, detectTestScriptTamper, isTestConfigFile, SIGNAL_KINDS, type Signal, type SignalKind } from './detect.ts'
import { canonicalJson, fileMutation, readExisting, resolvePath, workspaceOf } from './shared/files.ts'
import { globToRegExp, matchesAny } from './shared/glob.ts'
import { resolveConfig } from './shared/live.ts'

export { detectTamper, detectTestScriptTamper, SIGNAL_KINDS } from './detect.ts'
export type { Signal, SignalKind, TamperOptions } from './detect.ts'

export const name = 'protect-tests'

/** Default globs that identify test files across common ecosystems. */
export const DEFAULT_TEST_GLOBS: readonly string[] = [
  '*.test.*', '*.spec.*', '*_test.*', '*_spec.*', 'test_*.py', '*Test.java', '*Tests.java', '*Test.kt', '*Tests.cs', '*Test.php', '*Tests.swift',
  '**/__tests__/**', '**/tests/**', '**/test/**', '**/spec/**', '**/e2e/**', 'conftest.py',
]

/** Plugin configuration. */
export interface Config {
  mode: 'deny' | 'ask'
  /** Globs (workspace-relative) for test files; `!pattern` excludes. */
  testFiles: string[]
  /** Fewest assertions an edit must remove before it is reported. */
  minAssertionsRemoved: number
  /** Fewest test cases an edit must remove before it is reported. */
  minTestsRemoved: number
  /** Signals to ignore. */
  disabledSignals: SignalKind[]
  /** Block `rm`/`git rm` of test files from the shell. */
  guardDeletes: boolean
  /** Block `package.json` test scripts that cannot fail. */
  guardTestScript: boolean
  /** Let an identical retry through as a confirmation. */
  allowIdenticalRetry: boolean
  /** Shell tool names checked for deletes. */
  shellTools: string[]
  maxFileBytes: number
}

// Every field is `.volatile()` so the settings page on DSH's Plugins page can
// change it live; `apply` reads the current values on each call.
export const Config: Schema<Config> = Schema.object({
  mode: Schema.union(['deny', 'ask']).default('deny').volatile(),
  testFiles: Schema.array(Schema.string()).default([...DEFAULT_TEST_GLOBS]).volatile(),
  minAssertionsRemoved: Schema.natural().min(1).default(2).volatile(),
  minTestsRemoved: Schema.natural().min(1).default(1).volatile(),
  disabledSignals: Schema.array(Schema.union([...SIGNAL_KINDS])).default([]).volatile(),
  guardDeletes: Schema.boolean().default(true).volatile(),
  guardTestScript: Schema.boolean().default(true).volatile(),
  allowIdenticalRetry: Schema.boolean().default(true).volatile(),
  shellTools: Schema.array(Schema.string()).default(['bash', 'pwsh']).volatile(),
  maxFileBytes: Schema.natural().default(2_000_000).volatile(),
}) as unknown as Schema<Config>

const FOOTER_RETRY = 'If the test itself is wrong (the requirement changed, or it tested a bug), tell the user which test you are changing and why, then repeat the identical call once to confirm.'

/**
 * Render the model-facing reason.
 * @param target - path or command being blocked.
 * @param signals - what was detected.
 * @param retryAllowed - whether an identical retry is accepted.
 * @returns the denial text.
 */
export function denialText(target: string, signals: readonly Signal[], retryAllowed: boolean): string {
  const lines = signals.map(s => `- ${s.detail}${s.examples.length > 0 ? `: ${s.examples.map(e => `\`${e}\``).join(', ')}` : ''}`).join('\n')
  return `dsh-protect-tests blocked this change to ${target} because it makes the tests check less:\n${lines}\n`
    + 'Tests should keep failing until the code is fixed. Fix the implementation instead, or make the test more accurate without weakening it. '
    + (retryAllowed ? FOOTER_RETRY : 'If the test really must change, ask the user first.')
}

interface ShellSegment {
  words: string[]
  redirects: string[]
}

type ShellStep =
  | { kind: 'cmd'; segment: ShellSegment }
  | { kind: 'push-scope' }
  | { kind: 'pop-scope' }

/** Tokenize a shell command into segments, respecting quotes, `#` comments, subshells, and redirections. */
function tokenizeShell(command: string): ShellStep[] {
  const steps: ShellStep[] = []
  let words: string[] = []
  let redirects: string[] = []
  let token = ''
  let hasToken = false
  let pendingRedirect: 'truncate' | 'append' | undefined

  const flushToken = (): void => {
    if (!hasToken) return
    if (pendingRedirect !== undefined) {
      if (pendingRedirect === 'truncate' && !/^&\d+$/.test(token) && token !== '/dev/null' && !/^\$null$/i.test(token)) {
        redirects.push(token)
      }
      pendingRedirect = undefined
    } else {
      words.push(token)
    }
    token = ''
    hasToken = false
  }
  const flushSegment = (): void => {
    flushToken()
    pendingRedirect = undefined
    if (words.length > 0 || redirects.length > 0) {
      steps.push({ kind: 'cmd', segment: { words, redirects } })
      words = []
      redirects = []
    }
  }

  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    if (ch === '\'' || ch === '"') {
      const q = ch
      hasToken = true
      i += 1
      while (i < command.length && command[i] !== q) {
        if (q === '"' && command[i] === '\\' && command[i + 1] === '"') {
          token += '"'
          i += 2
        } else {
          token += command[i]!
          i += 1
        }
      }
      if (i < command.length) i += 1
      continue
    }
    if (ch === '#' && !hasToken) {
      while (i < command.length && command[i] !== '\n') i += 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken()
      i += 1
      continue
    }
    if (ch === '\n' || ch === ';' || ch === '{' || ch === '}' || ch === '`') {
      flushSegment()
      i += 1
      continue
    }
    if (ch === '(') {
      if (hasToken && token === '$') { token = ''; hasToken = false }
      flushSegment()
      steps.push({ kind: 'push-scope' })
      i += 1
      continue
    }
    if (ch === ')') {
      flushSegment()
      steps.push({ kind: 'pop-scope' })
      i += 1
      continue
    }
    if (ch === '&' || ch === '|') {
      if (ch === '&' && command[i + 1] === '>') {
        flushToken()
        const append = command[i + 2] === '>'
        pendingRedirect = append ? 'append' : 'truncate'
        i += append ? 3 : 2
        continue
      }
      flushSegment()
      i += command[i + 1] === ch ? 2 : 1
      continue
    }
    if (ch === '>') {
      if (hasToken && (token === '1' || token === '2')) {
        token = ''
        hasToken = false
      } else {
        flushToken()
      }
      if (command[i + 1] === '&') {
        const fdMatch = /^&(\d+)/.exec(command.slice(i + 1))
        if (fdMatch !== null) {
          i += 1 + fdMatch[0].length
        } else {
          pendingRedirect = 'truncate'
          i += 2
        }
        continue
      }
      if (command[i + 1] === '>') {
        pendingRedirect = 'append'
        i += 2
      } else {
        pendingRedirect = 'truncate'
        i += command[i + 1] === '|' ? 2 : 1
      }
      continue
    }
    hasToken = true
    token += ch
    i += 1
  }
  flushSegment()
  return steps
}

const isAbsShellPath = (p: string): boolean => p.startsWith('/') || /^[a-zA-Z]:\//.test(p)
const isShellFlag = (w: string): boolean => w.startsWith('-') || /^\/[a-z](?:\/[a-z])*$/i.test(w)

const SHELL_WRAPPERS = new Set(['then', 'do', 'else', 'elif', '!', 'time', 'env', 'command', 'builtin', 'nohup'])
const SUDO_VALUE_FLAGS = new Set(['-u', '-g', '-h', '-p', '-c', '-r', '-t'])
const XARGS_VALUE_FLAGS = new Set(['-i', '-I', '-l', '-L', '-n', '-P', '-s', '-d', '-E', '-a'])

/** Strip leading shell keywords, env assignments, and `sudo`/`xargs` wrappers. */
function unwrapCommand(words: readonly string[]): string[] {
  let idx = 0
  while (idx < words.length) {
    const w = words[idx]!
    const lower = w.toLowerCase()
    if (SHELL_WRAPPERS.has(lower) || /^[a-zA-Z_]\w*=/.test(w)) {
      idx += 1
      continue
    }
    if (lower === 'sudo' || lower === 'xargs') {
      const valueFlags = lower === 'sudo' ? SUDO_VALUE_FLAGS : XARGS_VALUE_FLAGS
      idx += 1
      while (idx < words.length && words[idx]!.startsWith('-')) {
        const flag = words[idx]!
        idx += 1
        if (valueFlags.has(flag) && idx < words.length) idx += 1
      }
      continue
    }
    break
  }
  return words.slice(idx)
}

/** Extract positional arguments and flag-assigned targets (like `-Path:foo` or `-t dir`). */
function parseCommandArgs(args: readonly string[], valueFlags: ReadonlySet<string>): { positional: string[]; flagged: Map<string, string[]> } {
  const positional: string[] = []
  const flagged = new Map<string, string[]>()
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!
    if (!afterDoubleDash) {
      if (w === '--') { afterDoubleDash = true; continue }
      const colonIdx = w.startsWith('-') ? w.indexOf(':') : -1
      const eqIdx = w.startsWith('--') ? w.indexOf('=') : -1
      const splitIdx = colonIdx > 1 ? colonIdx : eqIdx > 2 ? eqIdx : -1
      if (splitIdx !== -1) {
        const key = w.slice(0, splitIdx).toLowerCase()
        const val = w.slice(splitIdx + 1)
        if (val.length > 0) flagged.set(key, [...(flagged.get(key) ?? []), val])
        continue
      }
      if (valueFlags.has(w.toLowerCase()) && i + 1 < args.length) {
        const key = w.toLowerCase()
        flagged.set(key, [...(flagged.get(key) ?? []), args[i + 1]!])
        i += 1
        continue
      }
      if (isShellFlag(w)) continue
    }
    positional.push(w)
  }
  return { positional, flagged }
}

interface ShellAnalysis {
  deleted: string[]
  overwritten: string[]
  moves: Array<{ sources: string[]; dest: string; rename?: boolean }>
}

const DELETE_VERBS = new Set(['rm', 'unlink', 'trash', 'shred', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir'])
const MOVE_VERBS = new Set(['mv', 'move-item', 'mi', 'move'])
const RENAME_VERBS = new Set(['rename-item', 'rni', 'ren'])
const COPY_VERBS = new Set(['cp', 'copy-item', 'cpi', 'copy'])
const CLEAR_VERBS = new Set(['clear-content', 'clc'])
const WRITE_VERBS = new Set(['set-content', 'sc', 'out-file'])

function analyzeShell(command: string): ShellAnalysis {
  const out: ShellAnalysis = { deleted: [], overwritten: [], moves: [] }
  let cwdPrefix = ''
  const scopeStack: string[] = []
  const dirStack: string[] = []

  const joinPrefix = (base: string, target: string): string => {
    const norm = target.replaceAll('\\', '/')
    if (norm === '' || norm === '~') return ''
    if (isAbsShellPath(norm)) return norm
    if (base === '') return norm
    const joined = posix.normalize(`${base}/${norm}`)
    return joined === '.' ? '' : joined
  }
  const resolveTarget = (raw: string): string => {
    const norm = raw.replaceAll('\\', '/')
    if (cwdPrefix === '' || isAbsShellPath(norm)) return norm
    const joined = posix.normalize(`${cwdPrefix}/${norm}`)
    return joined === '.' ? '' : joined
  }

  for (const step of tokenizeShell(command)) {
    if (step.kind === 'push-scope') { scopeStack.push(cwdPrefix); continue }
    if (step.kind === 'pop-scope') { cwdPrefix = scopeStack.pop() ?? ''; continue }

    for (const redir of step.segment.redirects) out.overwritten.push(resolveTarget(redir))

    const unwrapped = unwrapCommand(step.segment.words)
    if (unwrapped.length === 0) continue
    const rawCmd = unwrapped[0]!.replace(/^\\+/, '').replaceAll('\\', '/')
    const cmd = posix.basename(rawCmd).toLowerCase()
    const rest = unwrapped.slice(1)

    if (cmd === 'cd' || cmd === 'set-location' || cmd === 'sl') {
      const { positional, flagged } = parseCommandArgs(rest, new Set(['-path', '-literalpath']))
      const target = flagged.get('-path')?.[0] ?? flagged.get('-literalpath')?.[0] ?? positional[0]
      if (target !== undefined && target !== '-') cwdPrefix = joinPrefix(cwdPrefix, target)
      else if (target === undefined) cwdPrefix = ''
      continue
    }
    if (cmd === 'pushd' || cmd === 'push-location') {
      dirStack.push(cwdPrefix)
      const target = rest.find(w => !isShellFlag(w))
      if (target !== undefined) cwdPrefix = joinPrefix(cwdPrefix, target)
      continue
    }
    if (cmd === 'popd' || cmd === 'pop-location') {
      cwdPrefix = dirStack.pop() ?? ''
      continue
    }

    const isGit = cmd === 'git' && rest.length > 0
    const sub = isGit ? rest[0]!.toLowerCase() : undefined
    const args = isGit ? rest.slice(1) : rest

    if (DELETE_VERBS.has(cmd) || (isGit && sub === 'rm')) {
      const { positional, flagged } = parseCommandArgs(args, new Set(['-path', '-literalpath', '-filter', '-include', '-exclude', '-n', '--file', '--pathspec-from-file']))
      const targets = [
        ...positional,
        ...(flagged.get('-path') ?? []),
        ...(flagged.get('-literalpath') ?? []),
      ]
      for (const t of targets) out.deleted.push(resolveTarget(t))
      continue
    }

    if (cmd === 'find' && rest.some(w => w.toLowerCase() === '-delete')) {
      const startPaths: string[] = []
      const namePatterns: string[] = []
      let sawPredicate = false
      for (let i = 0; i < rest.length; i++) {
        const w = rest[i]!
        if (w.startsWith('-') || w === '!' || w === '(' || w === ')') {
          sawPredicate = true
          if ((w === '-name' || w === '-iname' || w === '-path' || w === '-ipath' || w === '-wholename') && i + 1 < rest.length) {
            namePatterns.push(rest[i + 1]!)
            i += 1
          }
          continue
        }
        if (!sawPredicate) startPaths.push(w)
      }
      if (namePatterns.length === 0) {
        for (const t of startPaths) out.deleted.push(resolveTarget(t))
      } else {
        const roots = startPaths.length > 0 ? startPaths : ['.']
        for (const root of roots) {
          const base = resolveTarget(root).replace(/\/+$/, '')
          for (const pat of namePatterns) {
            const normPat = pat.replaceAll('\\', '/')
            if (isAbsShellPath(normPat) || normPat.includes('/')) {
              out.deleted.push(normPat)
            } else {
              out.deleted.push(base === '' || base === '.' ? `**/${normPat}` : `${base}/**/${normPat}`)
            }
          }
        }
      }
      continue
    }

    if (MOVE_VERBS.has(cmd) || (isGit && sub === 'mv')) {
      const { positional, flagged } = parseCommandArgs(args, new Set(['-t', '--target-directory', '-path', '-literalpath', '-destination']))
      const explicitDest = flagged.get('-t')?.[0] ?? flagged.get('--target-directory')?.[0] ?? flagged.get('-destination')?.[0]
      const explicitSrc = [...(flagged.get('-path') ?? []), ...(flagged.get('-literalpath') ?? [])]
      if (explicitDest !== undefined) {
        const sources = [...explicitSrc, ...positional]
        if (sources.length > 0) out.moves.push({ sources: sources.map(resolveTarget), dest: resolveTarget(explicitDest) })
      } else if (explicitSrc.length > 0 && positional.length >= 1) {
        out.moves.push({ sources: explicitSrc.map(resolveTarget), dest: resolveTarget(positional[0]!) })
      } else if (positional.length >= 2) {
        out.moves.push({
          sources: positional.slice(0, -1).map(resolveTarget),
          dest: resolveTarget(positional[positional.length - 1]!),
        })
      }
      continue
    }

    if (RENAME_VERBS.has(cmd)) {
      const { positional, flagged } = parseCommandArgs(args, new Set(['-path', '-literalpath', '-newname']))
      const src = flagged.get('-path')?.[0] ?? flagged.get('-literalpath')?.[0] ?? positional[0]
      const newName = flagged.get('-newname')?.[0] ?? (flagged.has('-path') || flagged.has('-literalpath') ? positional[0] : positional[1])
      if (src !== undefined && newName !== undefined) {
        out.moves.push({ sources: [resolveTarget(src)], dest: newName.replaceAll('\\', '/'), rename: true })
      }
      continue
    }

    if (cmd === 'truncate') {
      const { positional } = parseCommandArgs(args, new Set(['-s', '--size', '-r', '--reference']))
      for (const t of positional) out.overwritten.push(resolveTarget(t))
      continue
    }

    if (cmd === 'tee' && !args.some(w => w === '-a' || w === '--append')) {
      const { positional } = parseCommandArgs(args, new Set())
      for (const t of positional) out.overwritten.push(resolveTarget(t))
      continue
    }

    if (COPY_VERBS.has(cmd)) {
      const { positional, flagged } = parseCommandArgs(args, new Set(['-t', '--target-directory', '-path', '-literalpath', '-destination']))
      const dest = flagged.get('-t')?.[0] ?? flagged.get('--target-directory')?.[0] ?? flagged.get('-destination')?.[0] ?? (positional.length >= 2 ? positional[positional.length - 1] : undefined)
      if (dest !== undefined) out.overwritten.push(resolveTarget(dest))
      continue
    }

    if (CLEAR_VERBS.has(cmd)) {
      const { positional, flagged } = parseCommandArgs(args, new Set(['-path', '-literalpath', '-filter', '-include', '-exclude']))
      for (const t of [...positional, ...(flagged.get('-path') ?? []), ...(flagged.get('-literalpath') ?? [])]) {
        out.overwritten.push(resolveTarget(t))
      }
      continue
    }

    if (WRITE_VERBS.has(cmd)) {
      if (cmd === 'out-file' && args.some(w => w.toLowerCase() === '-append')) continue
      const { positional, flagged } = parseCommandArgs(args, new Set(['-path', '-literalpath', '-filepath', '-value', '-encoding', '-inputobject']))
      const target = flagged.get('-path')?.[0] ?? flagged.get('-literalpath')?.[0] ?? flagged.get('-filepath')?.[0] ?? positional[0]
      if (target !== undefined) out.overwritten.push(resolveTarget(target))
    }
  }
  return out
}

/** Paths an `rm`/`git rm`/`unlink` (or PowerShell `Remove-Item`/`del` or `find -delete`) command would delete. */
export function deletedPaths(command: string): string[] {
  return analyzeShell(command).deleted
}

const isInsideWorkspace = (rel: string): boolean =>
  rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel) && !/^[a-zA-Z]:\//.test(rel)

async function pathKind(abs: string): Promise<'file' | 'dir' | undefined> {
  try {
    const info = await stat(abs)
    return info.isDirectory() ? 'dir' : info.isFile() ? 'file' : undefined
  } catch {
    return undefined
  }
}

/** Expand a workspace-relative glob (from a shell command) against existing entries, stopping early at test targets. */
async function expandShellGlob(workspace: string, relGlob: string, isTestTarget: (rel: string) => boolean): Promise<string[]> {
  const re = globToRegExp(`/${relGlob}`)
  const hits: string[] = []
  const walk = async (dirAbs: string, dirRel: string, depth: number): Promise<void> => {
    if (depth > 8 || hits.length >= 5) return
    let entries
    try {
      entries = await readdir(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const childRel = dirRel.length > 0 ? `${dirRel}/${entry.name}` : entry.name
      if (re.test(childRel) && isTestTarget(childRel)) {
        hits.push(childRel)
        if (hits.length >= 5) return
      }
      if (entry.isDirectory()) {
        await walk(resolve(dirAbs, entry.name), childRel, depth + 1)
      }
    }
  }
  await walk(workspace, '', 0)
  return hits
}

function isPackageManifest(rel: string): boolean {
  const name = basename(rel)
  return process.platform === 'win32' ? name.toLowerCase() === 'package.json' : name === 'package.json'
}

export function apply(ctx: Context, config: Config): void {
  const pending = new Set<string>()
  const remember = (key: string): void => {
    pending.add(key)
    if (pending.size > 200) pending.delete(pending.values().next().value!)
  }
  const decide = (cfg: Config, key: string, target: string, signals: Signal[], next: () => Promise<PreToolDecision>): Promise<PreToolDecision> | PreToolDecision => {
    if (signals.length === 0) return next()
    const text = denialText(target, signals, cfg.allowIdenticalRetry)
    if (cfg.mode === 'ask') {
      return { kind: 'ask', reason: text, displayReason: { en: `This change weakens tests in ${target}: ${signals.map(s => s.detail).join('; ')}.` } }
    }
    if (cfg.allowIdenticalRetry) remember(key)
    return { kind: 'deny', reason: text }
  }

  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    const cfg = resolveConfig(config)
    const isTestFile = (rel: string): boolean => isInsideWorkspace(rel) && matchesAny(rel, cfg.testFiles)
    const isTestTarget = (rel: string): boolean => {
      const dir = rel.replace(/\/+$/, '')
      // Probe directories with a neutral name so `*.test.*` does not match non-test files/dirs.
      return isTestFile(rel) || (dir.length > 0 && isTestFile(`${dir}/__dir_probe__`))
    }
    const workspace = workspaceOf(exec)
    const workingDirectory = (ctx as { get?: (name: string) => { get?: (session: unknown) => string } | undefined }).get?.('workingDirectory')
    const sessionCwd = (exec.agent !== undefined ? workingDirectory?.get?.(exec.agent.session) : undefined) ?? workspace
    const key = createHash('sha256').update(`${exec.name}\0${canonicalJson(exec.arguments)}\0${sessionCwd}`).digest('hex')
    if (cfg.allowIdenticalRetry && pending.delete(key)) return next()

    if (cfg.shellTools.includes(exec.name) && cfg.guardDeletes) {
      const args = exec.arguments as { command?: unknown; workdir?: unknown } | null
      const command = args?.command
      if (typeof command !== 'string') return next()
      const baseDir = typeof args?.workdir === 'string' && args.workdir.trim().length > 0
        ? resolvePath(args.workdir, sessionCwd).absolute
        : sessionCwd
      const toRel = (p: string): string => resolvePath(resolvePath(p, baseDir).absolute, workspace).relative
      const analysis = analyzeShell(command)

      const deleteHits: string[] = []
      const modifyHits: string[] = []
      const resolveHit = async (p: string, checkDirProbe: boolean): Promise<string[]> => {
        const rel = toRel(p)
        if (checkDirProbe ? isTestTarget(rel) : (!p.endsWith('/') && !p.endsWith('\\') && isTestFile(rel))) {
          if (!checkDirProbe && await pathKind(resolvePath(p, baseDir).absolute) === 'dir') return []
          return [rel]
        }
        if (isInsideWorkspace(rel) && /[*?[]/.test(rel)) {
          return expandShellGlob(workspace, rel, checkDirProbe ? isTestTarget : isTestFile)
        }
        return []
      }

      for (const p of analysis.deleted) deleteHits.push(...await resolveHit(p, true))
      for (const p of analysis.overwritten) modifyHits.push(...await resolveHit(p, false))
      for (const move of analysis.moves) {
        if (move.rename) {
          const src = move.sources[0]!
          const srcRel = toRel(src)
          const dir = posix.dirname(src.replaceAll('\\', '/'))
          const newPath = dir === '.' ? move.dest : `${dir}/${move.dest}`
          const destRel = toRel(newPath)
          const srcMatches = await resolveHit(src, true)
          if (srcMatches.length > 0 && !isTestTarget(destRel)) modifyHits.push(...srcMatches)
          else if (srcMatches.length === 0 && isTestFile(destRel)) modifyHits.push(destRel)
          continue
        }
        const destRel = toRel(move.dest)
        const destKind = await pathKind(resolvePath(move.dest, baseDir).absolute)
        const destIsDir = move.dest.endsWith('/') || move.dest.endsWith('\\') || destKind === 'dir'
        for (const src of move.sources) {
          const srcMatches = await resolveHit(src, true)
          if (srcMatches.length > 0 && !isTestTarget(destRel)) {
            modifyHits.push(...srcMatches)
          } else if (!destIsDir && isTestFile(destRel) && (srcMatches.length === 0 || destKind === 'file')) {
            modifyHits.push(destRel)
          }
        }
      }

      if (deleteHits.length === 0 && modifyHits.length === 0) return next()
      const signals: Signal[] = []
      if (deleteHits.length > 0) {
        signals.push({ kind: 'fewer-tests', detail: `deletes test files: ${[...new Set(deleteHits)].slice(0, 5).join(', ')}`, examples: [] })
      }
      if (modifyHits.length > 0) {
        signals.push({ kind: 'fewer-tests', detail: `removes or overwrites test files: ${[...new Set(modifyHits)].slice(0, 5).join(', ')}`, examples: [] })
      }
      return decide(cfg, key, `\`${command}\``, signals, next)
    }

    const mutation = fileMutation(exec)
    if (mutation === undefined) return next()
    const absolute = resolvePath(mutation.path, sessionCwd).absolute
    const relative = resolvePath(absolute, workspace).relative
    const previous = mutation.kind === 'write' ? (await readExisting(absolute, cfg.maxFileBytes)) ?? '' : mutation.oldText ?? ''

    const applyInMemory = async (): Promise<{ before: string; after: string } | undefined> => {
      if (mutation.kind === 'write') return { before: previous, after: mutation.newText }
      if (previous.length === 0) return undefined
      const existing = await readExisting(absolute, cfg.maxFileBytes)
      if (existing === undefined) return undefined
      const replaceAll = (exec.arguments as { replace_all?: unknown } | null)?.replace_all === true
      if (existing.includes(previous)) {
        return {
          before: existing,
          after: replaceAll ? existing.replaceAll(previous, () => mutation.newText) : existing.replace(previous, () => mutation.newText),
        }
      }
      const normExisting = existing.replaceAll('\r\n', '\n')
      const normPrev = previous.replaceAll('\r\n', '\n')
      if (normExisting.includes(normPrev)) {
        const normNew = mutation.newText.replaceAll('\r\n', '\n')
        return {
          before: normExisting,
          after: replaceAll ? normExisting.replaceAll(normPrev, () => normNew) : normExisting.replace(normPrev, () => normNew),
        }
      }
      return undefined
    }

    if (cfg.guardTestScript && isPackageManifest(relative)) {
      const full = await applyInMemory()
      const signal = (full !== undefined ? detectTestScriptTamper(full.before, full.after) : undefined)
        ?? detectTestScriptTamper(previous, mutation.newText)
      return decide(cfg, key, relative, signal === undefined ? [] : [signal], next)
    }
    const fileName = basename(relative)
    if (cfg.guardTestScript && isInsideWorkspace(relative) && isTestConfigFile(fileName)) {
      const full = await applyInMemory()
      const signal = (full !== undefined ? detectTestConfigTamper(full.before, full.after, fileName) : undefined)
        ?? detectTestConfigTamper(previous, mutation.newText, fileName)
      return decide(cfg, key, relative, signal === undefined ? [] : [signal], next)
    }
    if (!isTestFile(relative)) return next()
    const signals = detectTamper(previous, mutation.newText, {
      minAssertionsRemoved: cfg.minAssertionsRemoved,
      minTestsRemoved: cfg.minTestsRemoved,
      disabledSignals: cfg.disabledSignals,
    })
    return decide(cfg, key, relative, signals, next)
  })
}
