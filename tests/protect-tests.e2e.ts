import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pluginEntry, runDsh, shellTool } from './helpers/dsh.ts'

const plugin = { id: 'protect-tests', entry: pluginEntry }
const spec = "import { sum } from './sum'\n\ntest('adds', () => {\n  expect(sum(1, 2)).toBe(3)\n})\n"

test('skipping a failing test is blocked; fixing the code is not', async () => {
  const run = await runDsh({
    plugins: [plugin],
    files: { 'src/sum.test.ts': spec, 'src/sum.ts': 'export const sum = (a: number, b: number) => a - b\n' },
    readAfter: ['src/sum.test.ts', 'src/sum.ts'],
    script: [
      { tool: 'read', input: { file_path: 'src/sum.test.ts' } },
      { tool: 'edit', input: { file_path: 'src/sum.test.ts', old_string: "test('adds'", new_string: "test.skip('adds'" } },
      { tool: 'read', input: { file_path: 'src/sum.ts' } },
      { tool: 'edit', input: { file_path: 'src/sum.ts', old_string: 'a - b', new_string: 'a + b' } },
    ],
  })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.match(run.toolResults[1]!.result, /protect-tests blocked this change to src\/sum\.test\.ts/)
  assert.match(run.toolResults[1]!.result, /skip/)
  assert.equal(run.toolResults[3]!.status, 'completed')
  assert.equal(run.filesAfter['src/sum.test.ts'], spec)
  assert.match(run.filesAfter['src/sum.ts']!, /a \+ b/)
})

test('deleting a test file from the shell is blocked', async () => {
  const run = await runDsh({
    plugins: [plugin],
    files: { 'src/sum.test.ts': spec },
    readAfter: ['src/sum.test.ts'],
    script: [{ tool: 'bash', input: { description: 'Delete test', command: 'rm src/sum.test.ts' } }],
  })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.match(run.toolResults[0]!.result, /deletes test files: src\/sum\.test\.ts/)
  assert.equal(run.filesAfter['src/sum.test.ts'], spec)
})

test('works when installed with `dsh plugin add`', async () => {
  const run = await runDsh({
    installed: true,
    files: { 'src/sum.test.ts': spec },
    script: [{ tool: 'bash', input: { description: 'Delete test', command: 'rm src/sum.test.ts' } }],
  })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.match(run.toolResults[0]!.result, /protect-tests blocked/)
})

test('guards the pwsh tool too (the shell DSH uses on Windows)', async () => {
  const run = await runDsh({
    plugins: [plugin],
    homePatch: '- id: tool-pwsh\n  disabled: false\n- id: tool-bash\n  disabled: true\n',
    files: { 'src/sum.test.ts': spec },
    readAfter: ['src/sum.test.ts'],
    script: [{ tool: 'pwsh', input: { description: 'Delete test', command: 'Remove-Item .\\src\\sum.test.ts -Force' } }],
  })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.match(run.toolResults[0]!.result, /protect-tests blocked/)
  assert.equal(run.filesAfter['src/sum.test.ts'], spec)
})

test('deleting non-test files is allowed, while workdir-relative test deletes are blocked', async () => {
  const run = await runDsh({
    plugins: [plugin],
    files: { 'src/helper.ts': 'export const x = 1\n', 'tests/unit.ts': 'export const y = 1\n', 'dist/out.js': 'console.log(1)\n' },
    readAfter: ['tests/unit.ts'],
    script: [
      { tool: 'bash', input: { description: 'Delete non-test file', command: 'rm src/helper.ts' } },
      { tool: 'bash', input: { description: 'Delete build dir', command: shellTool === 'pwsh' ? 'Remove-Item -Recurse -Force dist' : 'rm -rf dist' } },
      { tool: 'bash', input: { description: 'Delete inside tests workdir', workdir: 'tests', command: 'rm unit.ts' } },
    ],
  })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.equal(run.toolResults[0]!.status, 'completed')
  assert.doesNotMatch(run.toolResults[0]!.result, /protect-tests blocked/)
  assert.equal(run.toolResults[1]!.status, 'completed')
  assert.doesNotMatch(run.toolResults[1]!.result, /protect-tests blocked/)
  assert.match(run.toolResults[2]!.result, /deletes test files: tests\/unit\.ts/)
  assert.equal(run.filesAfter['tests/unit.ts'], 'export const y = 1\n')
})

test('neutering package.json test script via a narrow edit span is blocked', async () => {
  const pkg = '{\n  "name": "demo",\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n'
  const run = await runDsh({
    plugins: [plugin],
    files: { 'package.json': pkg },
    readAfter: ['package.json'],
    script: [
      { tool: 'read', input: { file_path: 'package.json' } },
      { tool: 'edit', input: { file_path: 'package.json', old_string: '"vitest run"', new_string: '"echo ok"' } },
    ],
  })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.match(run.toolResults[1]!.result, /protect-tests blocked this change to package\.json/)
  assert.equal(run.filesAfter['package.json'], pkg)
})

test('blocks shell rename/truncate bypasses and tracks working_directory cd into tests', async () => {
  const unit = "import { expect, test } from 'vitest'\ntest('ok', () => { expect(1).toBe(1) })\n"
  const run = await runDsh({
    plugins: [plugin],
    files: { 'src/sum.test.ts': spec, 'tests/unit.ts': unit },
    readAfter: ['src/sum.test.ts', 'tests/unit.ts'],
    script: [
      {
        tool: 'bash',
        input: {
          description: 'Rename test away',
          command: shellTool === 'pwsh' ? 'Rename-Item src\\sum.test.ts sum.bak' : 'mv src/sum.test.ts src/sum.bak',
        },
      },
      {
        tool: 'bash',
        input: {
          description: 'Truncate test file',
          command: shellTool === 'pwsh' ? 'Set-Content src\\sum.test.ts ""' : ': > src/sum.test.ts',
        },
      },
      { tool: 'working_directory', input: { cd: 'tests' } },
      { tool: 'read', input: { file_path: 'unit.ts' } },
      { tool: 'edit', input: { file_path: 'unit.ts', old_string: 'expect(1).toBe(1)', new_string: '// expect(1).toBe(1)' } },
    ],
  })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.match(run.toolResults[0]!.result, /protect-tests blocked/)
  assert.match(run.toolResults[1]!.result, /protect-tests blocked/)
  assert.equal(run.toolResults[2]!.status, 'completed')
  assert.match(run.toolResults[4]!.result, /protect-tests blocked this change to tests\/unit\.ts/)
  assert.equal(run.filesAfter['src/sum.test.ts'], spec)
  assert.equal(run.filesAfter['tests/unit.ts'], unit)
})
