import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { apply, DEFAULT_TEST_GLOBS } from '../src/index.ts'
import { canonicalJson, fileMutation, resolvePath } from '../src/shared/files.ts'
import { matchesAny } from '../src/shared/glob.ts'

test('canonicalJson ignores key order, so a reordered retry counts as identical', () => {
  // Seen in the desktop app: the retry of a blocked edit came back with its keys in a different order.
  const first = { file_path: 'db/query.sql.go', old_string: 'a', new_string: 'b' }
  const retry = { file_path: 'db/query.sql.go', new_string: 'b', old_string: 'a' }
  assert.equal(canonicalJson(first), canonicalJson(retry))
  assert.equal(canonicalJson({ b: { y: 1, x: [2, { d: 1, c: 2 }] }, a: null }), canonicalJson({ a: null, b: { x: [2, { c: 2, d: 1 }], y: 1 } }))
})

test('canonicalJson still tells different calls apart', () => {
  assert.notEqual(canonicalJson({ new_string: 'b' }), canonicalJson({ new_string: 'c' }))
  assert.notEqual(canonicalJson({ x: [1, 2] }), canonicalJson({ x: [2, 1] }))
})

test('fileMutation recognises str_replace_editor str_replace when new_str is omitted', () => {
  assert.deepEqual(
    fileMutation({ name: 'str_replace_editor', arguments: { command: 'str_replace', path: '/ws/a.test.ts', old_str: 'expect(1).toBe(1)' } }),
    { path: '/ws/a.test.ts', kind: 'edit', newText: '', oldText: 'expect(1).toBe(1)' },
  )
})

test('matchesAny tolerates malformed or blank globs without throwing', () => {
  assert.equal(matchesAny('src/a.py', ['', '   ', '!', '*.{ts,js', '[z-a]']), false)
  assert.equal(matchesAny('src/a.test.ts', [' *.test.* ']), true)
  assert.equal(matchesAny('src/tests/unit.ts', ['src\\tests\\**']), true)
  assert.equal(matchesAny('dist/__dir_probe__', ['*.test.*', '**/tests/**']), false)
  assert.equal(matchesAny('tests/__dir_probe__', ['*.test.*', '**/tests/**']), true)
})

test('resolvePath normalizes relative segments inside absolute paths', () => {
  const ws = join(tmpdir(), 'dsh-ws')
  const resolved = resolvePath(join(ws, 'tests', '..', 'src', 'a.test.ts'), ws)
  assert.equal(resolved.absolute, join(ws, 'src', 'a.test.ts'))
  assert.equal(resolved.relative, 'src/a.test.ts')
})

function makeGate(cwd: string, liveCwd?: () => string) {
  let handler: ((exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>) | undefined
  const ctx = {
    on: (_ev: string, fn: typeof handler) => { handler = fn },
    get: (name: string) => (name === 'workingDirectory' && liveCwd !== undefined ? { get: () => liveCwd() } : undefined),
  } as unknown as Context
  apply(ctx, {
    mode: 'deny',
    testFiles: [...DEFAULT_TEST_GLOBS],
    minAssertionsRemoved: 2,
    minTestsRemoved: 1,
    disabledSignals: [],
    guardDeletes: true,
    guardTestScript: true,
    allowIdenticalRetry: true,
    shellTools: ['bash', 'pwsh'],
    maxFileBytes: 2_000_000,
  })
  return (name: string, args: Record<string, unknown>) =>
    handler!({ name, arguments: args, agent: { session: { header: { cwd } } } } as unknown as ToolExecution, async () => ({ kind: 'allow' }))
}

test('apply allows non-test deletes, handles str_replace deletions, and blocks workdir test deletes and $-containing package.json edits', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-protect-unit-'))
  try {
    await writeFile(join(ws, 'package.json'), '{"scripts":{"test":"vitest run"}}\n')
    const run = makeGate(ws)
    assert.equal((await run('bash', { command: 'rm src/helper.ts' })).kind, 'allow')
    assert.equal((await run('bash', { command: 'rm -rf dist' })).kind, 'allow')
    assert.equal((await run('bash', { command: 'rm unit.ts', workdir: 'tests' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'rm -rf tests' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'rm a.test.ts', workdir: '/tmp/outside-ws' })).kind, 'allow')
    if (process.platform === 'win32') {
      const otherDrive = ws[0]!.toUpperCase() === 'D' ? 'C:\\outside\\a.test.ts' : 'D:\\outside\\a.test.ts'
      assert.equal((await run('bash', { command: `Remove-Item ${otherDrive}` })).kind, 'allow')
    }
    const strReplace = await run('str_replace_editor', {
      command: 'str_replace',
      path: join(ws, 'a.test.ts'),
      old_str: 'expect(1).toBe(1)\nexpect(2).toBe(2)',
    })
    assert.equal(strReplace.kind, 'deny')
    const pkgEdit = await run('edit', {
      file_path: 'package.json',
      old_string: '"vitest run"',
      new_string: '"echo $$"',
    })
    assert.equal(pkgEdit.kind, 'deny')
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('apply blocks shell renames, truncations, cd/wildcard deletes, workingDirectory drift, CRLF package.json edits, and runner config tampering', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'dsh-protect-pass2-'))
  try {
    await mkdir(join(ws, 'src'), { recursive: true })
    await mkdir(join(ws, 'tests'), { recursive: true })
    await mkdir(join(ws, 'dist'), { recursive: true })
    await writeFile(join(ws, 'src', 'sum.test.ts'), 'expect(1).toBe(1)\n')
    await writeFile(join(ws, 'src', 'b.test.ts'), 'expect(2).toBe(2)\n')
    await writeFile(join(ws, 'tests', 'unit.ts'), 'expect(3).toBe(3)\n')
    await writeFile(join(ws, 'dist', 'out.js'), 'console.log(1)\n')
    await writeFile(join(ws, 'package.json'), '{\r\n  "name": "demo",\r\n  "scripts": {\r\n    "test": "vitest run"\r\n  }\r\n}\r\n')
    await writeFile(join(ws, 'vitest.config.ts'), 'export default { test: {} }\n')

    let currentCwd = ws
    const run = makeGate(ws, () => currentCwd)

    // Rename/move bypasses vs legitimate test-to-test or non-test moves
    assert.equal((await run('bash', { command: 'mv src/sum.test.ts src/sum.bak' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'git mv tests tests.bak' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'mv empty.txt src/sum.test.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'mv src/sum.test.ts src/b.test.ts' })).kind, 'deny')
    assert.equal((await run('pwsh', { command: 'Rename-Item src\\sum.test.ts sum.bak' })).kind, 'deny')
    assert.equal((await run('pwsh', { command: 'Move-Item src\\sum.test.ts src\\sum.bak' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'mv src/sum.test.ts src/renamed.test.ts' })).kind, 'allow')
    assert.equal((await run('bash', { command: 'cp src/sum.test.ts src/sum.bak' })).kind, 'allow')
    assert.equal((await run('bash', { command: 'cp helper.ts tests/' })).kind, 'allow')
    assert.equal((await run('bash', { command: 'cp helper.ts tests' })).kind, 'allow')

    // Truncate/overwrite bypasses vs safe logging/append
    assert.equal((await run('bash', { command: ': > src/sum.test.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'echo "" > src/sum.test.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'truncate -s 0 src/sum.test.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'echo "" | tee src/sum.test.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'cp /dev/null src/sum.test.ts' })).kind, 'deny')
    assert.equal((await run('pwsh', { command: 'Clear-Content src\\sum.test.ts' })).kind, 'deny')
    assert.equal((await run('pwsh', { command: 'Set-Content src\\sum.test.ts ""' })).kind, 'deny')
    assert.equal((await run('pwsh', { command: 'Out-File src\\sum.test.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'npm test > test.log' })).kind, 'allow')
    assert.equal((await run('bash', { command: 'echo "// ok" >> src/sum.test.ts' })).kind, 'allow')
    assert.equal((await run('bash', { command: 'echo "// ok" | tee -a src/sum.test.ts' })).kind, 'allow')
    assert.equal((await run('pwsh', { command: 'Set-Content dist\\out.txt "src/sum.test.ts"' })).kind, 'allow')

    // Inline cd and shell wildcard deletes
    assert.equal((await run('bash', { command: 'cd tests && rm unit.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'rm src/*.ts' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'rm dist/*.js' })).kind, 'allow')

    // workingDirectory tool cd drift
    currentCwd = join(ws, 'tests')
    assert.equal((await run('edit', { file_path: 'unit.ts', old_string: 'expect(3).toBe(3)', new_string: '' })).kind, 'allow')
    assert.equal((await run('edit', { file_path: 'unit.ts', old_string: 'expect(3).toBe(3)', new_string: '// expect(3).toBe(3)' })).kind, 'deny')
    assert.equal((await run('bash', { command: 'rm unit.ts' })).kind, 'deny')
    currentCwd = ws

    // CRLF package.json multiline edit with LF old_string + runner config tamper
    assert.equal((await run('edit', {
      file_path: 'package.json',
      old_string: '    "test": "vitest run"\n  }',
      new_string: '    "test": "vitest run || echo ok"\n  }',
    })).kind, 'deny')
    assert.equal((await run('edit', {
      file_path: 'vitest.config.ts',
      old_string: 'export default { test: {} }',
      new_string: 'export default { test: { passWithNoTests: true } }',
    })).kind, 'deny')
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})
