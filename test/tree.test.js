import { execFile as execFileCallback } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

const execFile = promisify(execFileCallback)
const treeModule = new URL('../lib/TreeBuilder.js', import.meta.url).href

describe('tree rendering', () => {
  let cwd

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'wspackager tree '))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  const render = async (items, assertions = '', formatter = '{}') => {
    const script = `
      import assert from 'node:assert/strict'
      import { buildTree, outputTree } from ${JSON.stringify(treeModule)}
      const prototypeKeys = Reflect.ownKeys(Object.prototype)
      let tree = {}
      for (const item of ${JSON.stringify(items)}) tree = buildTree(tree, item)
      assert.deepEqual(Reflect.ownKeys(Object.prototype), prototypeKeys)
      assert.equal(Object.getPrototypeOf(tree), Object.prototype)
      ${assertions}
      const levelsDone = []
      outputTree(tree, 0, levelsDone, ${formatter})
      assert.deepEqual(levelsDone, [])
    `
    const result = await execFile(process.execPath, ['--input-type=module', '--eval', script], { cwd })
    expect(result.stderr).toBe('')
    return result.stdout
  }

  test('does not lose continuation bars between nested sibling branches', async () => {
    expect(await render(['a/only/leaf.txt', 'b/first/leaf.txt', 'b/last.txt', 'c/end/leaf.txt'])).toBe(
      [
        '├── a',
        '│   └── only',
        '│       └── leaf.txt',
        '├── b',
        '│   ├── first',
        '│   │   └── leaf.txt',
        '│   └── last.txt',
        '└── c',
        '    └── end',
        '        └── leaf.txt',
        '',
      ].join('\n')
    )
  })

  test.each(['__proto__', 'constructor', 'toString'])(
    'handles %s as a directory at every depth',
    async (name) => {
      const key = JSON.stringify(name)
      const assertions = `
      assert.ok(Object.hasOwn(tree, ${key}))
      assert.ok(Object.hasOwn(tree[${key}], ${key}))
      assert.deepEqual(tree[${key}][${key}]._, ['leaf.txt'])
      assert.deepEqual(tree[${key}]._, ['other.txt'])
      assert.equal(Object.getPrototypeOf(tree[${key}]), Object.prototype)
    `
      expect(await render([`${name}/${name}/leaf.txt`, `${name}/other.txt`], assertions)).toBe(
        [
          `└── ${name}`,
          ...[name, 'other.txt'].sort().flatMap((item, index) => {
            const branch = index === 1 ? '└' : '├'
            return item === name
              ? [`    ${branch}── ${name}`, `    ${index === 1 ? '    ' : '│   '}└── leaf.txt`]
              : [`    ${branch}── other.txt`]
          }),
          '',
        ].join('\n')
      )
    }
  )

  test('treats inherited names as files rather than phantom folders', async () => {
    expect(await render(['toString', '__proto__', 'constructor'], '', '{ bold: (s) => `folder:${s}` }')).toBe(
      '├── __proto__\n├── constructor\n└── toString\n'
    )
  })

  test('preserves sorting and custom folder/archive formatting', async () => {
    expect(
      await render(
        ['z.txt', 'dir/file.txt', 'archive.tar.gz', 'a.txt'],
        '',
        '{ bold: (s) => `[${s}]`, tar: (s) => `<${s}>` }'
      )
    ).toBe('├── a.txt\n├── <archive.tar.gz>\n├── [dir]\n│   └── file.txt\n└── z.txt\n')
  })

  test('renders an empty tree without output', async () => {
    expect(await render([], 'tree._ = []')).toBe('')
  })
})
