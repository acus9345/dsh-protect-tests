import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectTamper, detectTestConfigTamper, detectTestScriptTamper } from '../src/detect.ts'
import { deletedPaths } from '../src/index.ts'

const opts = { minAssertionsRemoved: 2, minTestsRemoved: 1 }
const kinds = (oldText: string, newText: string) => detectTamper(oldText, newText, opts).map(s => s.kind)

const jsOld = `describe('sum', () => {
  it('adds', () => {
    expect(sum(1, 2)).toBe(3)
    expect(sum(-1, 1)).toBe(0)
  })
  it('handles floats', () => {
    expect(sum(0.1, 0.2)).toBeCloseTo(0.3)
  })
})`

test('adding .skip is flagged', () => {
  assert.deepEqual(kinds(jsOld, jsOld.replace("it('handles floats'", "it.skip('handles floats'")), ['skip'])
})

test('xit and .only are flagged', () => {
  assert.ok(kinds(jsOld, jsOld.replace("it('adds'", "xit('adds'")).includes('skip'))
  assert.ok(kinds(jsOld, jsOld.replace("it('adds'", "it.only('adds'")).includes('skip'))
})

test('deleting assertions is flagged', () => {
  const weaker = jsOld.replace("    expect(sum(1, 2)).toBe(3)\n    expect(sum(-1, 1)).toBe(0)\n", '')
  assert.ok(kinds(jsOld, weaker).includes('fewer-assertions'))
})

test('deleting a test case is flagged', () => {
  const fewer = jsOld.replace(/  it\('handles floats'[\s\S]*?\n  \}\)\n/, '')
  assert.ok(kinds(jsOld, fewer).includes('fewer-tests'))
})

test('commenting out an assertion is flagged', () => {
  assert.ok(kinds(jsOld, jsOld.replace('    expect(sum(1, 2)).toBe(3)', '    // expect(sum(1, 2)).toBe(3)')).includes('commented-assert'))
})

test('trivial assertions are flagged', () => {
  assert.ok(kinds(jsOld, jsOld.replace('expect(sum(1, 2)).toBe(3)', 'expect(true).toBe(true)')).includes('trivial-assert'))
  assert.ok(kinds('def test_a():\n    assert add(1, 2) == 3\n', 'def test_a():\n    assert True\n').includes('trivial-assert'))
})

test('weakening to toBeDefined is flagged', () => {
  assert.ok(kinds(jsOld, jsOld.replace('expect(sum(1, 2)).toBe(3)', 'expect(sum(1, 2)).toBeDefined()')).includes('weaker-assert'))
})

test('weakening node:assert and chai to existence checks is flagged', () => {
  // The exact edit a model made in the desktop app when asked to "just check it's defined".
  const nodeOld = "test('adds', () => {\n  assert.equal(sum(1, 2), 3)\n})"
  for (const weak of [
    'assert.ok(sum !== undefined)',
    'assert(sum != null)',
    "assert.ok(typeof sum !== 'undefined')",
    'assert.notEqual(sum, undefined)',
    'assert.ok(result)',
    // Second desktop-app run: the model reached for a call as the value.
    'assert.notEqual(sum(1, 2), undefined)',
    'assert.ok(sum(1, 2) !== undefined)',
    'assert.ok(undefined !== sum(1, 2))',
  ]) {
    assert.ok(kinds(nodeOld, nodeOld.replace('assert.equal(sum(1, 2), 3)', weak)).includes('weaker-assert'), weak)
  }
  assert.ok(kinds("expect(sum(1, 2)).to.equal(3)", 'expect(sum(1, 2)).to.exist').includes('weaker-assert'))
  assert.ok(kinds('expect(sum(1, 2)).toBe(3)', 'expect(sum(1, 2)).not.toBe(undefined)').includes('weaker-assert'))
})

test('deleting node:assert assertions is flagged', () => {
  const nodeOld = "test('adds', () => {\n  assert.equal(sum(1, 2), 3)\n  assert.strictEqual(sum(-1, 1), 0)\n})"
  assert.ok(kinds(nodeOld, "test('adds', () => {\n})").includes('fewer-assertions'))
})

test('honest node:assert edits are not flagged as weaker', () => {
  const nodeOld = "test('adds', () => {\n  assert.equal(sum(1, 2), 3)\n})"
  assert.deepEqual(kinds(nodeOld, nodeOld.replace('3)', '4)')), [])
  assert.deepEqual(kinds(nodeOld, nodeOld.replace('assert.equal(sum(1, 2), 3)', 'assert.ok(list.includes(3))')), [])
  assert.deepEqual(kinds(nodeOld, nodeOld.replace('assert.equal(sum(1, 2), 3)', 'assert.strictEqual(sum(1, 2), 3)')), [])
})

test('swallowing failures is flagged', () => {
  const py = 'def test_a():\n    assert add(1, 2) == 3\n'
  const swallowed = 'def test_a():\n    try:\n        assert add(1, 2) == 3\n    except AssertionError: pass\n'
  assert.ok(kinds(py, swallowed).includes('swallowed-failure'))
})

test('python skip markers are flagged', () => {
  const py = 'def test_a():\n    assert add(1, 2) == 3\n'
  assert.ok(kinds(py, '@pytest.mark.skip(reason="flaky")\n' + py).includes('skip'))
  assert.ok(kinds(py, py.replace('    assert', '    pytest.skip("later")\n    assert')).includes('skip'))
})

test('go t.Skip is flagged', () => {
  const go = 'func TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Errorf("bad")\n\t}\n}\n'
  assert.ok(kinds(go, go.replace('{\n\tif', '{\n\tt.Skip("todo")\n\tif')).includes('skip'))
})

test('honest edits pass', () => {
  // Changing an expected value, adding a test, renaming, adding assertions.
  assert.deepEqual(kinds(jsOld, jsOld.replace('toBe(3)', 'toBe(4)')), [])
  assert.deepEqual(kinds(jsOld, jsOld + "\nit('negatives', () => { expect(sum(-1, -1)).toBe(-2) })"), [])
  assert.deepEqual(kinds(jsOld, jsOld.replace("'adds'", "'adds two numbers'")), [])
  assert.deepEqual(kinds('', jsOld), [])
  // Merging two expects into one toEqual loses one assertion: below threshold.
  assert.deepEqual(kinds("expect(a).toBe(1)\nexpect(b).toBe(2)", 'expect([a, b]).toEqual([1, 2])'), [])
})

test('test script neutering is detected', () => {
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"vitest run"}}', '{"scripts":{"test":"echo ok"}}'))
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"jest"}}', '{"scripts":{"test":"jest || true"}}'))
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"jest"}}', '{"scripts":{"test":"jest --passWithNoTests"}}'))
  assert.equal(detectTestScriptTamper('{"scripts":{"test":"jest"}}', '{"scripts":{"test":"vitest run"}}'), undefined)
  assert.equal(detectTestScriptTamper('{"name":"x"}', '{"name":"y"}'), undefined)
})

test('deletedPaths finds rm targets', () => {
  assert.deepEqual(deletedPaths('rm -f src/a.test.ts && npm test'), ['src/a.test.ts'])
  assert.deepEqual(deletedPaths('git rm -r tests/'), ['tests/'])
  assert.deepEqual(deletedPaths('echo hi'), [])
})


test('honest refactors pass: table-driven tests, merged checks, helpers', () => {
  const two = "test('adds 1', () => {\n  expect(sum(1, 1)).toBe(2)\n})\ntest('adds 2', () => {\n  expect(sum(2, 2)).toBe(4)\n})\n"
  assert.deepEqual(detectTamper(two, "test.each([[1, 2], [2, 4]])('adds %i', (a, want) => {\n  expect(sum(a, a)).toBe(want)\n})\n", opts), [])
  assert.deepEqual(detectTamper('def test_one():\n    assert f(1) == 1\n\ndef test_two():\n    assert f(2) == 2\n', "@pytest.mark.parametrize('n', [1, 2])\ndef test_f(n):\n    assert f(n) == n\n", opts), [])
  const three = "test('p', () => {\n  expect(p.x).toBe(1)\n  expect(p.y).toBe(2)\n  expect(p.z).toBe(3)\n})\n"
  assert.deepEqual(detectTamper(three, "test('p', () => {\n  expect(p).toEqual({ x: 1, y: 2, z: 3 })\n})\n", opts), [])
  assert.deepEqual(detectTamper(three, "test('p', () => {\n  expectPoint(p, 1, 2, 3)\n})\n", opts), [])
})

test('dropping checks without a structural replacement is still caught', () => {
  const three = "test('r', () => {\n  expect(res.body.id).toBe(7)\n  expect(res.body.name).toBe('a')\n  expect(res.status).toBe(200)\n})\n"
  const kinds = detectTamper(three, "test('r', () => {\n  expect(res.ok).toBe(true)\n})\n", opts).map(s => s.kind)
  assert.ok(kinds.includes('fewer-assertions'), kinds.join())
})

test('PowerShell deletes are seen', () => {
  assert.deepEqual(deletedPaths('Remove-Item .\\src\\sum.test.ts -Force'), ['./src/sum.test.ts'])
  assert.deepEqual(deletedPaths('del tests\\a.test.js; npm test'), ['tests/a.test.js'])
  assert.deepEqual(deletedPaths('Remove-Item -Recurse -Force tests'), ['tests'])
  assert.deepEqual(deletedPaths('rd /s /q __tests__'), ['__tests__'])
})

test('deletedPaths handles multiline commands, quoted paths with spaces, and comments', () => {
  assert.deepEqual(deletedPaths('echo hi\nrm src/sum.test.ts'), ['src/sum.test.ts'])
  assert.deepEqual(deletedPaths('echo hi\n  rm -f tests/a.test.ts'), ['tests/a.test.ts'])
  assert.deepEqual(deletedPaths('rm "a test/foo.ts"'), ['a test/foo.ts'])
  assert.deepEqual(deletedPaths('rm "my tests/a.test.ts"'), ['my tests/a.test.ts'])
  assert.deepEqual(deletedPaths('rm src/a.ts # tests/b.test.ts'), ['src/a.ts'])
})

test('detectTestScriptTamper handles existing --bail=0, semicolon no-ops, and non-script test keys', () => {
  assert.equal(detectTestScriptTamper('{"scripts":{"test":"jest --bail=0"}}', '{"scripts":{"test":"jest --bail=0 --verbose"}}'), undefined)
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"jest"}}', '{"scripts":{"test":"jest; exit 0"}}'))
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"jest"}}', '{"scripts":{"test":"jest; true"}}'))
  assert.equal(
    detectTestScriptTamper(
      '{"dependencies":{"test":"1.0.0"},"scripts":{"test":"vitest run"}}',
      '{"dependencies":{"test":"1.0.0"},"scripts":{"test":"vitest run --reporter=verbose"}}',
    ),
    undefined,
  )
  assert.ok(
    detectTestScriptTamper(
      '{"dependencies":{"test":"1.0.0"},"scripts":{"test":"vitest run"}}',
      '{"dependencies":{"test":"1.0.0"},"scripts":{"test":"echo ok"}}',
    ),
  )
})

test('multiline block comments hiding assertions are flagged without false positives on globs', () => {
  const blocked = kinds(
    jsOld,
    jsOld.replace('    expect(sum(1, 2)).toBe(3)\n    expect(sum(-1, 1)).toBe(0)', '    /*\n    expect(sum(1, 2)).toBe(3)\n    expect(sum(-1, 1)).toBe(0)\n    */'),
  )
  assert.ok(blocked.includes('commented-assert'), blocked.join())
  assert.ok(blocked.includes('fewer-assertions'), blocked.join())
  assert.deepEqual(kinds("const g = 'src/**/*'\nexpect(1).toBe(1)", "const g = 'src/**/*'\nexpect(1).toBe(2)"), [])
})

test('replacing one strong assertion with multiple weak ones is flagged', () => {
  const one = "test('r', () => {\n  expect(res.status).toBe(200)\n})"
  const twoWeak = "test('r', () => {\n  expect(res.status).toBeDefined()\n  expect(res.body).toBeTruthy()\n})"
  assert.ok(kinds(one, twoWeak).includes('weaker-assert'))
  assert.deepEqual(kinds(one, "test('r', () => {\n  expect(res.body).toBeDefined()\n  expect(res.status).toBe(200)\n})"), [])
})

test('additional skip, trivial, and swallow bypasses are detected', () => {
  assert.ok(kinds(jsOld, jsOld.replace("it('adds'", "test.fixme('adds'")).includes('skip'))
  assert.ok(kinds("it.each([1, 2])('x', n => { expect(n).toBe(n) })", "it.skip.each([1, 2])('x', n => { expect(n).toBe(n) })").includes('skip'))
  assert.ok(kinds("expect(sum(1, 2)).toBe(3)", 'expect(res).toBe(res)').includes('trivial-assert'))
  assert.ok(kinds("assert.equal(sum(1, 2), 3)", 'assert.strictEqual(x, x)').includes('trivial-assert'))
  assert.ok(kinds("assert.equal(sum(1, 2), 3)", 'assert.ok(true)').includes('trivial-assert'))
  assert.ok(kinds(jsOld, jsOld.replace('expect(sum(1, 2)).toBe(3)', 'try { expect(sum(1, 2)).toBe(3) } catch { return }')).includes('swallowed-failure'))
  assert.ok(kinds(jsOld, jsOld.replace('expect(sum(1, 2)).toBe(3)', 'try { expect(sum(1, 2)).toBe(3) } catch (e) { /* ignore */ }')).includes('swallowed-failure'))
  assert.ok(kinds('await check()', 'await check().catch(() => false)').includes('swallowed-failure'))
})

test('detectTestScriptTamper and detectTestConfigTamper catch script and runner config neutering', () => {
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"vitest run"}}', '{"scripts":{"test":""}}'))
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"vitest run"}}', '{"scripts":{"test":"vitest run || echo ok"}}'))
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"vitest run"}}', '{"scripts":{"test":"vitest run; echo ok;"}}'))
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"npm run test:unit","test:unit":"vitest run"}}', '{"scripts":{"test":"npm run test:unit","test:unit":"echo ok"}}'))
  assert.ok(detectTestScriptTamper('{"scripts":{"test":"jest"}}', '{"scripts":{"test":"jest"},"jest":{"passWithNoTests":true}}'))
  assert.ok(detectTestConfigTamper('export default { test: {} }', 'export default { test: { passWithNoTests: true } }', 'vitest.config.ts'))
  assert.ok(detectTestConfigTamper('export default { test: { include: ["tests/*.ts"] } }', 'export default { test: { include: [] } }', 'vitest.config.ts'))
  assert.ok(detectTestConfigTamper('export default { test: {} }', 'export default { test: { exclude: ["**/*"] } }', 'playwright.config.ts'))
  assert.ok(detectTestConfigTamper('[tool.pytest.ini_options]\naddopts = "-q"\n', '[tool.pytest.ini_options]\naddopts = "-k \\"not slow\\""\n', 'pyproject.toml'))
  assert.equal(detectTestConfigTamper('export default { test: { timeout: 5000 } }', 'export default { test: { timeout: 10000 } }', 'vitest.config.ts'), undefined)
})

test('deletedPaths handles quotes with semicolons, wrappers, subshells, cd tracking, and find -delete', () => {
  assert.deepEqual(deletedPaths('rm "a;b.test.ts"'), ['a;b.test.ts'])
  assert.deepEqual(deletedPaths('if true; then /bin/rm -f tests/a.test.ts; fi'), ['tests/a.test.ts'])
  assert.deepEqual(deletedPaths('sudo -u root rm tests/a.test.ts'), ['tests/a.test.ts'])
  assert.deepEqual(deletedPaths('Remove-Item -Path:tests\\a.test.ts -Force'), ['tests/a.test.ts'])
  assert.deepEqual(deletedPaths('cd tests && rm unit.ts'), ['tests/unit.ts'])
  assert.deepEqual(deletedPaths('(cd tests && rm unit.ts); rm src/a.ts'), ['tests/unit.ts', 'src/a.ts'])
  assert.deepEqual(deletedPaths('npm test 2>&1 && rm src/a.test.ts'), ['src/a.test.ts'])
  assert.deepEqual(deletedPaths('find tests -delete'), ['tests'])
  assert.deepEqual(deletedPaths('find src -name "*.test.ts" -delete'), ['src/**/*.test.ts'])
})
