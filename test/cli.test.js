import { execFile as execFileCallback } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import * as tar from 'tar'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

const execFile = promisify(execFileCallback)
const bin = fileURLToPath(new URL('../lib/bin.js', import.meta.url))
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

describe('CLI output and argument handling', () => {
  let cwd

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'wspackager cli '))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  const runCli = async (args) => {
    try {
      return { ...(await execFile(process.execPath, [bin, ...args], { cwd })), code: 0 }
    } catch (error) {
      if (typeof error.code !== 'number') throw error
      return { stdout: error.stdout, stderr: error.stderr, code: error.code }
    }
  }

  const expectJsonError = (result) => {
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    const payload = JSON.parse(result.stderr)
    expect(payload).toMatchObject({
      ok: false,
      tool: { name: pkg.name, version: pkg.version },
      source: cwd,
      destination: cwd,
      error: { name: expect.any(String), message: expect.any(String) },
    })
    return payload
  }

  const invalidArgs = [
    ['--unknown-option'],
    ['--pip', 'broken'],
    ['--pip', '=file.xml'],
    ['--pip', 'name='],
    ['--pip', 'name=file=other'],
    ['--pip'],
  ]

  test.each(invalidArgs.map((args) => [args]))(
    'reports JSON errors for %j in either argument order',
    async (args) => {
      for (const argv of [
        ['--json', ...args],
        [...args, '--json'],
      ]) {
        const payload = expectJsonError(await runCli(argv))
        expect(payload.error.code).toMatch(/^commander\./)
        expect(payload.error.message).toContain(args[0] === '--pip' ? '--pip' : '--unknown-option')
        expect(await readdir(cwd)).toEqual([])
      }
    }
  )

  test('retains parsed path context for argument errors', async () => {
    const result = await runCli([
      '--source',
      'source dir',
      '--destination',
      'output dir',
      '--pip',
      'bad',
      '--json',
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      source: path.join(cwd, 'source dir'),
      destination: path.join(cwd, 'output dir'),
      error: { code: 'commander.invalidArgument' },
    })
  })

  test('retains the existing runtime JSON error details', async () => {
    const payload = expectJsonError(await runCli(['--json']))
    expect(payload.error).toEqual({
      name: 'FileAccessError',
      message: 'The package.xml could not be accessed in this folder.',
      code: 'PACKAGE_XML_INACCESSIBLE',
      meta: { source: cwd },
    })
  })

  test.each(
    [
      ['--help'],
      ['--json', '--help'],
      ['--help', '--json'],
      ['--version'],
      ['--json', '--version'],
      ['--version', '--json'],
    ].map((args) => [args])
  )('keeps help/version human-readable for %j', async (args) => {
    const result = await runCli(args)
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    if (args.includes('--help')) {
      expect(result.stdout).toContain('Usage: wspackager')
      expect(result.stdout).toContain('--pip <name=file>')
    } else {
      expect(result.stdout).toBe(`${pkg.version}\n`)
    }
  })

  test('keeps non-JSON argument errors human-readable', async () => {
    const result = await runCli(['--pip', 'bad'])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Expected format: name=file')
    expect(() => JSON.parse(result.stderr)).toThrow()
  })

  test('does not activate JSON mode after the option terminator', async () => {
    const result = await runCli(['--unknown-option', '--', '--json'])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain("unknown option '--unknown-option'")
    expect(() => JSON.parse(result.stderr)).toThrow()
  })

  test.each(['__proto__', 'constructor', 'toString', 'custom'])(
    'packages custom PIP %s without changing the success schema',
    async (pip) => {
      await writeFile(
        path.join(cwd, 'package.xml'),
        `<package name="com.example.cli">
      <packageinformation><version>1.0.0</version></packageinformation>
      <authorinformation><author>CLI Test</author></authorinformation>
      <instructions type="install"><instruction type="${pip}" /></instructions>
    </package>`
      )
      await writeFile(path.join(cwd, 'custom file.xml'), '<data />')

      const result = await runCli([
        '--json',
        '--quiet',
        '--pip',
        `${pip}=missing.xml`,
        '--pip',
        `${pip}=custom file.xml`,
        '--source',
        '--destination',
        'output archive.tar',
      ])
      expect(result.code).toBe(0)
      expect(result.stderr).toBe('')
      const archive = path.join(cwd, 'output archive.tar')
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        tool: { name: pkg.name, version: pkg.version },
        source: cwd,
        destination: archive,
        result: { filename: 'output archive.tar', path: archive, filesize: expect.any(String) },
      })
      const entries = []
      await tar.t({ file: archive, onentry: (entry) => entries.push(entry.path) })
      expect(entries.sort()).toEqual(['custom file.xml', 'package.xml'])
    }
  )
})
