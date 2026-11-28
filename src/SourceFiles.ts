import fs from 'node:fs/promises'
import type { Stats } from 'node:fs'
import path from 'node:path'
import { FileAccessError } from './errors.js'

export const hasControlCharacters = (value: string): boolean =>
  [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)

export function normalizeSourcePath(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  if (
    !normalized ||
    normalized.includes(':') ||
    hasControlCharacters(normalized) ||
    path.posix.isAbsolute(normalized) ||
    normalized.split('/').includes('..') ||
    path.posix.normalize(normalized) === '.'
  ) {
    throw new FileAccessError(`Invalid source path '${value}': expected a path inside the package source.`, {
      code: 'SOURCE_PATH_INVALID',
      meta: { path: value },
    })
  }
  return path.posix.normalize(normalized)
}

// Cache only source lookups. Generated archives and mutable output directories are never cached.
export default class SourceFiles {
  private readonly stats = new Map<string, Promise<Stats | undefined>>()
  private readonly entries = new Map<string, Promise<Set<string>>>()

  constructor(private readonly root: string) {}

  resolve(file: string): string {
    return path.join(this.root, normalizeSourcePath(file))
  }

  async stat(file: string): Promise<Stats | undefined> {
    const parts = normalizeSourcePath(file).split('/')
    let parent = this.root
    let result: Stats | undefined
    for (const part of parts) {
      const current = path.join(parent, part)
      let pending = this.stats.get(current)
      if (!pending) {
        pending = this.loadStat(parent, part)
        this.stats.set(current, pending)
      }
      result = await pending
      if (!result) return undefined
      if (result.isSymbolicLink()) {
        throw new FileAccessError(`Symbolic links are not allowed in package sources: '${file}'.`, {
          code: 'SOURCE_SYMLINK',
          meta: { path: file },
        })
      }
      parent = current
    }
    return result
  }

  private async loadStat(parent: string, name: string): Promise<Stats | undefined> {
    try {
      let entries = this.entries.get(parent)
      if (!entries) {
        entries = fs.readdir(parent).then((names) => new Set(names))
        this.entries.set(parent, entries)
      }
      // Enforce exact casing even on case-insensitive filesystems.
      if (!(await entries).has(name)) return undefined
      return await fs.lstat(path.join(parent, name))
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      ) {
        return undefined
      }
      throw error
    }
  }
}
