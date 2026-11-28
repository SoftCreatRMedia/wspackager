import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Glob, glob, hasMagic } from 'glob'
import * as tar from 'tar'
import { buildTree, outputTree } from './TreeBuilder.js'
import PackageXmlParser from './PackageXmlParser.js'
import TaskRunner from './TaskRunner.js'
import Util from './Util.js'
import ConsoleStyle from './ConsoleStyle.js'
import SourceFiles, { normalizeSourcePath, hasControlCharacters } from './SourceFiles.js'
import { mapConcurrent } from './concurrency.js'
import { FileAccessError, PackageLookupError } from './errors.js'
import type { FileInstruction, PackageInfo, RunResult } from './types.js'

const normalizePath = (value: string): string =>
  path.normalize(value).replace(/\\/g, '/').replace(/^\.\//, '')

interface ProcessingInstruction {
  original: string
  isPackage?: boolean
  identifier?: string
  forcePrepack?: boolean
  originalExists: boolean
  paths: string[]
}

interface PackagingPlan {
  prepack: ProcessingInstruction[]
  direct: string[]
}

interface CachedPathState {
  exists: boolean
  isDirectory: boolean
  isReadable: boolean
}

const getErrorCode = (err: unknown): string | undefined => {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return String((err as { code?: unknown }).code)
  }
  return undefined
}

export default class Packager {
  private readonly packageInfo: PackageInfo
  private readonly sourceRoot: string
  private readonly filesToPackage: FileInstruction[]
  private readonly sourceFiles: SourceFiles
  private readonly createdArchives = new Set<string>()
  private readonly archiveBackups = new Map<string, string>()
  private backupDirectory: string | undefined
  private readonly intermediateFiles = new Set<string>()
  private readonly intermediateFolders = new Set<string>()
  private destination = ''
  private packagingPlan: PackagingPlan | null = null
  private readonly pathStateCache = new Map<string, Promise<CachedPathState>>()

  constructor(
    files: FileInstruction[],
    packageInfo: PackageInfo,
    sourceRoot: string,
    private readonly ancestors: readonly string[] = [],
    sourceFiles = new SourceFiles(sourceRoot),
    private readonly onCommit?: (archive: string) => void
  ) {
    this.packageInfo = packageInfo
    this.sourceRoot = sourceRoot
    this.sourceFiles = sourceFiles

    // Remove duplicates from array by path
    const unique = new Map<string, FileInstruction>()
    files.forEach((item) => {
      const normalized = normalizeSourcePath(item.path)
      const previous = unique.get(normalized)
      unique.set(normalized, {
        ...item,
        path: normalized,
        intermediate: item.intermediate && (previous?.intermediate ?? true),
        forcePrepack: item.forcePrepack || previous?.forcePrepack,
      })
    })

    this.filesToPackage = [...unique.values()].toSorted(
      (a, b) => Number(b.intermediate) - Number(a.intermediate)
    )

    for (const file of this.filesToPackage) {
      if (!file.intermediate) {
        continue
      }

      const normalized = normalizePath(file.path)
      this.intermediateFiles.add(normalized)
      this.intermediateFolders.add(Util.stripTarballExtension(normalized))
    }
  }

  private resolveInputPath(filePath: string): string {
    return this.sourceFiles.resolve(filePath)
  }

  private async loadPathState(resolved: string): Promise<CachedPathState> {
    try {
      const stats = await this.sourceFiles.stat(path.relative(this.sourceRoot, resolved))
      if (!stats) return { exists: false, isDirectory: false, isReadable: false }
      await fs.promises.access(resolved, fs.constants.R_OK)
      return {
        exists: true,
        isDirectory: stats.isDirectory(),
        isReadable: true,
      }
    } catch (err) {
      if (getErrorCode(err) === 'ENOENT' || getErrorCode(err) === 'ENOTDIR') {
        return {
          exists: false,
          isDirectory: false,
          isReadable: false,
        }
      }

      throw err
    }
  }

  private getPathState(filePath: string): Promise<CachedPathState> {
    const resolved = this.resolveInputPath(filePath)
    const cached = this.pathStateCache.get(resolved)

    if (cached) {
      return cached
    }

    const pending = this.loadPathState(resolved)

    this.pathStateCache.set(resolved, pending)
    return pending
  }

  async run(destination: string, quiet: boolean): Promise<RunResult> {
    this.destination = destination

    let error: unknown = null
    let results: RunResult | null = null

    try {
      await this.findLocalFiles()
      await this.validateDestination()
      await this.writeTreeStructure(quiet)
      await this.prepackage()

      const outputPath = await this.packageAll()
      const filesize = await this.getFileStats()

      results = {
        filename: outputPath === undefined ? outputPath : path.basename(outputPath),
        path: outputPath,
        filesize,
      }

      if (!quiet) {
        console.log(`-> ${ConsoleStyle.boldGreen('Package generated')} (${results.filesize})`)
      }
    } catch (err) {
      error = err
    }

    try {
      await this.cleanup(error === null)
    } catch (cleanupError) {
      if (!error) {
        error = cleanupError
      }
    }

    if (error) {
      throw error
    }

    return results as RunResult
  }

  private async getFileStats(): Promise<string> {
    const stats = await fs.promises.stat(this.getDestinationPath())

    const bytesToSize = (bytes: number): string => {
      const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB']

      if (bytes === 0) return '0 Byte'

      const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1000)), sizes.length - 1)

      return `${Math.round(bytes / Math.pow(1000, i))} ${sizes[i]}`
    }

    return bytesToSize(stats.size)
  }

  private async processInstruction(item: FileInstruction): Promise<ProcessingInstruction> {
    const instructionPath = normalizePath(item.path)
    const adjustedPath = Util.stripTarballExtension(instructionPath)
    const newItem: ProcessingInstruction = {
      original: instructionPath,
      isPackage: item.isPackage,
      identifier: item.identifier,
      forcePrepack: item.forcePrepack,
      originalExists: false,
      paths: [],
    }

    if (hasMagic(instructionPath, { magicalBraces: true }) || instructionPath.includes('{')) {
      const query = new Glob(instructionPath, { cwd: this.sourceRoot, nodir: true, nocase: false })
      // Validate brace expansion before glob performs any filesystem traversal.
      for (const pattern of query.patterns) normalizeSourcePath(pattern.globString())
      newItem.paths = (await query.walk()).map(normalizeSourcePath).sort()
      if (newItem.paths.length === 0) {
        throw this.createDirectFileValidationError([instructionPath], [])
      }
      newItem.originalExists = true
      return newItem
    }

    const state = await this.getPathState(instructionPath)

    if (state.exists) {
      if (item.isPackage || Util.isTarball(instructionPath)) {
        // Include existing archives as-is.
        newItem.paths = [item.forcePrepack ? adjustedPath : instructionPath]
      } else {
        newItem.paths = [adjustedPath]
      }
      newItem.originalExists = true
    } else {
      newItem.paths = [adjustedPath]
    }

    return newItem
  }

  private async resolveDirectFileLocations(
    direct: string[],
    prepackRoots: string[]
  ): Promise<{
    existingDirect: string[]
    missing: string[]
    ambiguous: Array<{ file: string; roots: string[] }>
  }> {
    const resolutions = await mapConcurrent(direct, async (file) => {
      const directState = await this.getPathState(file)
      if (directState.isReadable) {
        if (directState.isDirectory) {
          throw new FileAccessError(`Required file '${file}' is a directory.`, {
            code: 'REQUIRED_FILE_INVALID',
            meta: { file },
          })
        }
        return { type: 'direct' as const, file }
      }

      const matches = await mapConcurrent(prepackRoots, async (root) => {
        const candidate = normalizePath(path.join(root, file))
        const candidateState = await this.getPathState(candidate)
        return candidateState.isReadable && !candidateState.isDirectory ? root : null
      })

      const matchingRoots = matches.filter((root): root is string => root !== null)

      if (matchingRoots.length === 1) {
        return { type: 'provided' as const }
      }

      if (matchingRoots.length > 1) {
        return { type: 'ambiguous' as const, file, roots: matchingRoots }
      }

      return { type: 'missing' as const, file }
    })

    const existingDirect = resolutions
      .filter((entry): entry is { type: 'direct'; file: string } => entry.type === 'direct')
      .map((entry) => entry.file)

    const missing = resolutions
      .filter((entry): entry is { type: 'missing'; file: string } => entry.type === 'missing')
      .map((entry) => entry.file)

    const ambiguous = resolutions.filter(
      (entry): entry is { type: 'ambiguous'; file: string; roots: string[] } => entry.type === 'ambiguous'
    )

    return { existingDirect, missing, ambiguous }
  }

  private buildPackagingPlan(instructions: ProcessingInstruction[]): PackagingPlan {
    const prepack: ProcessingInstruction[] = []
    const direct: string[] = ['package.xml']

    instructions.forEach((instruction) => {
      if (
        instruction.forcePrepack ||
        (instruction.isPackage && !instruction.originalExists) ||
        (!instruction.isPackage && Util.isTarball(instruction.original) && !instruction.originalExists)
      ) {
        prepack.push(instruction)
        return
      }

      direct.push(...instruction.paths.map((value) => normalizePath(value.replace(/\.tar@$/, '.tar'))))
    })

    return { prepack, direct }
  }

  private createDirectFileValidationError(
    missing: string[],
    ambiguous: Array<{ file: string; roots: string[] }>
  ): FileAccessError {
    const lines: string[] = []

    if (missing.length > 0) {
      lines.push('The following files could not be found:')
      missing.forEach((file) => {
        lines.push(`- ${file}`)
      })
    }

    if (ambiguous.length > 0) {
      if (lines.length > 0) {
        lines.push('')
      }

      lines.push('The following files matched multiple prepack source directories:')
      ambiguous.forEach((item) => {
        lines.push(`- ${item.file} (matched: ${item.roots.join(', ')})`)
      })
    }

    return new FileAccessError(lines.join('\n'), {
      code: ambiguous.length > 0 ? 'REQUIRED_FILES_AMBIGUOUS' : 'REQUIRED_FILES_MISSING',
      meta: { files: missing, ambiguous },
    })
  }

  private async findLocalFiles(): Promise<void> {
    const results = await mapConcurrent(this.filesToPackage, (item) => this.processInstruction(item))
    const preliminaryPlan = this.buildPackagingPlan(results)
    const uniqueDirect = [...new Set(preliminaryPlan.direct.map(normalizeSourcePath))]
    const prepackRoots = [
      ...new Set(preliminaryPlan.prepack.filter((item) => !item.isPackage).map((item) => item.paths[0])),
    ]
    const resolved = await this.resolveDirectFileLocations(uniqueDirect, prepackRoots)

    if (resolved.missing.length > 0 || resolved.ambiguous.length > 0) {
      throw this.createDirectFileValidationError(resolved.missing, resolved.ambiguous)
    }

    this.packagingPlan = {
      prepack: preliminaryPlan.prepack,
      direct: resolved.existingDirect,
    }
  }

  private async createTarArchive({
    cwd,
    entries,
    outputPath,
    gzip = false,
    filter,
    onCommit,
  }: {
    cwd: string
    entries: string[]
    outputPath: string
    gzip?: boolean
    filter: (filePath: string) => boolean
    onCommit?: () => void
  }): Promise<void> {
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true })
    const temporaryDirectory = await fs.promises.mkdtemp(path.join(path.dirname(outputPath), '.wspackager-'))
    const temporaryPath = path.join(temporaryDirectory, 'archive')
    try {
      const previous = await fs.promises.stat(outputPath).catch((error: unknown) => {
        if (getErrorCode(error) !== 'ENOENT') throw error
        return undefined
      })
      const output = fs.createWriteStream(temporaryPath, { flags: 'wx' })
      let invalidEntry: FileAccessError | undefined
      const packStream = new tar.Pack({
        cwd,
        portable: true,
        preservePaths: false,
        strict: true,
        gzip,
        filter: (filePath, stats) => {
          if (invalidEntry || !filter(filePath)) return false
          if (filePath.includes('\\') || filePath.includes(':') || hasControlCharacters(filePath)) {
            invalidEntry = new FileAccessError(`Invalid filename in package source: '${filePath}'.`, {
              code: 'SOURCE_PATH_INVALID',
              meta: { path: filePath },
            })
            return false
          }
          if (!('isFile' in stats) || stats.isSymbolicLink() || (!stats.isFile() && !stats.isDirectory())) {
            invalidEntry = new FileAccessError(`Unsupported file type in package source: '${filePath}'.`, {
              code: 'SOURCE_FILE_TYPE_INVALID',
              meta: { path: filePath },
            })
            return false
          }
          return true
        },
      })
      const complete = pipeline(packStream, output)
      for (const entry of entries) packStream.add(entry)
      packStream.end()
      await complete
      if (invalidEntry) throw invalidEntry
      if (previous?.isFile()) await fs.promises.chmod(temporaryPath, previous.mode & 0o777)
      await fs.promises.rename(temporaryPath, outputPath)
      onCommit?.()
    } finally {
      await fs.promises.rm(temporaryDirectory, { recursive: true, force: true })
    }
  }

  private async canonicalPath(file: string): Promise<string> {
    try {
      return await fs.promises.realpath(file)
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') throw error
      return path.join(await this.canonicalPath(path.dirname(file)), path.basename(file))
    }
  }

  private async validateDestination(): Promise<void> {
    if (!this.packagingPlan) return
    const destination = await this.canonicalPath(this.getDestinationPath())
    const source = await fs.promises.realpath(this.sourceRoot)
    const inputs = this.packagingPlan.direct.concat(
      this.packagingPlan.prepack.flatMap((item) => [item.original, ...item.paths])
    )
    for (const input of inputs) {
      const relative = path.relative(path.join(source, input), destination)
      if (
        relative === '' ||
        (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
      ) {
        throw new FileAccessError(`Destination conflicts with package source '${input}'.`, {
          code: 'DESTINATION_CONFLICT',
          meta: { destination, source: input },
        })
      }
    }
  }

  private async backupArchive(instruction: ProcessingInstruction): Promise<void> {
    if (!instruction.originalExists || !instruction.forcePrepack) return
    this.backupDirectory ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wspackager-backup-'))
    const backup = path.join(this.backupDirectory, String(this.archiveBackups.size))
    const original = this.resolveInputPath(instruction.original)
    await fs.promises.copyFile(original, backup)
    this.archiveBackups.set(original, backup)
  }

  private async prepackage(): Promise<void> {
    if (!this.packagingPlan) {
      return
    }

    for (const instruction of this.packagingPlan.prepack) {
      if (instruction.isPackage) {
        // handle additional packages
        await this.prepackAdditionalPackages(instruction)
        continue
      }

      const dir = instruction.paths[0]
      const absoluteDir = this.resolveInputPath(dir)
      let entries: string[]
      const state = await this.getPathState(dir)

      if (!state.exists) {
        throw new FileAccessError(
          `Unable to prepack '${instruction.original}': source directory '${dir}' could not be found`,
          {
            code: 'PREPACK_SOURCE_MISSING',
            meta: { sourcePath: dir, archivePath: instruction.original },
          }
        )
      }

      if (!state.isDirectory) {
        throw new FileAccessError(
          `Unable to prepack '${instruction.original}': source path '${dir}' is not a directory`,
          {
            code: 'PREPACK_SOURCE_INVALID',
            meta: { sourcePath: dir, archivePath: instruction.original },
          }
        )
      }

      try {
        entries = (await fs.promises.readdir(absoluteDir)).sort()
      } catch (err) {
        const code = getErrorCode(err)

        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new FileAccessError(
            `Unable to prepack '${instruction.original}': source directory '${dir}' could not be found`,
            {
              code: 'PREPACK_SOURCE_MISSING',
              cause: err,
              meta: { sourcePath: dir, archivePath: instruction.original },
            }
          )
        }

        throw err
      }

      await this.backupArchive(instruction)
      await this.createTarArchive({
        cwd: absoluteDir,
        entries,
        outputPath: this.resolveInputPath(instruction.original),
        gzip: Util.isGzipTarball(instruction.original),
        onCommit: () => {
          this.createdArchives.add(this.resolveInputPath(instruction.original))
        },
        filter: (filePath) => {
          const relative = normalizePath(path.join(dir, filePath))

          return !this.isIntermediateFile(relative)
        },
      })
    }
  }

  private async prepackAdditionalPackages(instruction: ProcessingInstruction): Promise<void> {
    const dir = this.resolveInputPath(instruction.paths[0])
    const destination = this.resolveInputPath(instruction.original)

    const runPackager = async (source: string) => {
      await new TaskRunner({ source, destination, quiet: true }, this.ancestors, () => {
        this.createdArchives.add(destination)
      }).run()
    }

    const state = await this.getPathState(instruction.paths[0])

    if (state.exists) {
      await runPackager(dir)
      return
    }

    // try to find package directory
    const parentDir = path.dirname(dir)
    const result = await this.findAdditionalPackage(parentDir, instruction.identifier || '')

    if (!result) {
      throw new PackageLookupError(
        `Unable to locate package '${instruction.identifier}', which is defined to be included`,
        {
          code: 'INCLUDED_PACKAGE_NOT_FOUND',
          meta: { identifier: instruction.identifier, searchRoot: parentDir },
        }
      )
    }

    await runPackager(result)
  }

  /**
   * Tries to find a package by reading all package.xml files
   * in the directory and comparing the identifier name.
   */
  private async findAdditionalPackage(directory: string, identifier: string): Promise<string | null> {
    const files = await glob('**/package.xml', { cwd: directory })

    if (files.length <= 0) {
      return null
    }

    let firstError: unknown = null

    for (const file of files) {
      const absoluteFile = path.join(directory, file)
      const parser = new PackageXmlParser(path.dirname(absoluteFile))

      try {
        await this.sourceFiles.stat(path.relative(this.sourceRoot, absoluteFile))
        await parser.readXml('package.xml')

        parser.parseInfo()

        if (parser.info?.name === identifier) {
          return path.dirname(absoluteFile)
        }
      } catch (err) {
        if (!firstError) {
          firstError = err
        }
      }
    }

    if (firstError) {
      throw firstError
    }

    return null
  }

  private isIntermediateFile(name: string, omitTar?: boolean): boolean {
    const testName = normalizePath(name)

    return (
      this.intermediateFolders.has(testName) || (Boolean(omitTar) && this.intermediateFiles.has(testName))
    )
  }

  private async packageAll(): Promise<string> {
    if (!this.packagingPlan) {
      throw new Error('Packaging plan is missing')
    }

    const files = this.packagingPlan.direct
      .concat(this.packagingPlan.prepack.map((item) => item.original))
      .map(normalizePath)

    const fileSet = new Set(files)
    const folderSet = new Set<string>()

    files.forEach((itemPath) => {
      // Don't include folders that only contain intermediate files
      if (this.isIntermediateFile(itemPath, true)) return

      let base = path.dirname(itemPath)

      while (base && base !== '.' && base !== path.sep) {
        folderSet.add(normalizePath(base))

        const next = path.dirname(base)

        if (next === base) {
          break
        }

        base = next
      }
    })

    const destination = this.getDestinationPath()
    const entries = [
      ...new Set(
        files.filter((file) => !this.isIntermediateFile(file, true)).map((file) => file.split('/')[0])
      ),
    ].sort()

    await this.createTarArchive({
      cwd: this.sourceRoot,
      entries,
      outputPath: destination,
      gzip: Util.isGzipTarball(destination),
      onCommit: () => this.onCommit?.(destination),
      filter: (filePath) => {
        const file = normalizePath(filePath)
        return !this.isIntermediateFile(file, true) && (folderSet.has(file) || fileSet.has(file))
      },
    })

    return destination
  }

  private getDestinationPath(): string {
    let destination = this.destination

    if (!Util.isTarball(destination)) {
      destination = path.join(destination, '{name}_v{version}.tar.gz')
    }

    destination = path.normalize(
      destination
        .replace('{name}', this.packageInfo.name)
        .replace('{version}', this.packageInfo.version.replace(/\s+/gi, '_'))
    )

    return destination
  }

  private async cleanup(success: boolean): Promise<void> {
    const results = await Promise.allSettled(
      [...this.createdArchives].map(async (archive) => {
        const backup = this.archiveBackups.get(archive)
        if (!success && backup) {
          await fs.promises.copyFile(backup, archive)
        } else {
          await fs.promises.rm(archive, { force: true })
        }
      })
    )
    const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
    if (errors.length > 0) throw new AggregateError(errors, 'Unable to clean up generated archives.')
    if (this.backupDirectory) await fs.promises.rm(this.backupDirectory, { recursive: true, force: true })
  }

  private async writeTreeStructure(quiet: boolean): Promise<void> {
    if (quiet || !this.packagingPlan) {
      return
    }

    let tree = { _: [] as string[] }

    this.packagingPlan.direct.forEach((file) => {
      tree = buildTree(tree, normalizePath(file))
    })

    const nonIntermediatePrepacks = this.packagingPlan.prepack.filter(
      (item) => !this.isIntermediateFile(item.paths[0])
    )

    nonIntermediatePrepacks.forEach((item) => {
      tree = buildTree(tree, normalizePath(item.original))
    })

    console.log(ConsoleStyle.boldGreen(path.basename(this.getDestinationPath())))

    outputTree(tree, 0, [], {
      bold: ConsoleStyle.bold,
      tar: ConsoleStyle.boldCyan,
    })
  }
}
