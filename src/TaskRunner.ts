import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import Packager from './Packager.js'
import PackageXmlParser from './PackageXmlParser.js'
import { FileAccessError } from './errors.js'
import SourceFiles from './SourceFiles.js'
import type { FileInstruction, PackageInfo, RunResult, RunnerOptions } from './types.js'

export default class TaskRunner {
  public readonly options: RunnerOptions
  public filesToPackage: FileInstruction[] = []
  public xmlInfo!: PackageInfo
  private readonly sourceFiles: SourceFiles

  constructor(
    options: Partial<RunnerOptions> = {},
    private readonly ancestors: readonly string[] = [],
    private readonly onCommit?: (archive: string) => void
  ) {
    const merged = {
      quiet: false,
      source: '.',
      destination: '.',
      cwd: process.cwd(),
      ...options,
      pips: options.pips ?? {},
    }

    // resolve paths into absolute paths
    merged.source = path.resolve(merged.cwd, merged.source)
    merged.destination = path.resolve(merged.cwd, merged.destination)

    this.options = merged as RunnerOptions
    this.sourceFiles = new SourceFiles(merged.source)
  }

  async run(): Promise<RunResult> {
    const source = await fs.promises.realpath(this.options.source)
    if (this.ancestors.includes(source)) {
      throw new FileAccessError('Included packages contain a circular dependency.', {
        code: 'PACKAGE_CYCLE',
        meta: { source, ancestors: this.ancestors },
      })
    }
    await this.doesPackageXmlExist()
    await this.readAndParseFile()

    return this.runPackager([...this.ancestors, source])
  }

  private async doesPackageXmlExist(): Promise<void> {
    try {
      await fs.promises.access(path.join(this.options.source, 'package.xml'), fs.constants.R_OK)
    } catch (err) {
      throw new FileAccessError('The package.xml could not be accessed in this folder.', {
        code: 'PACKAGE_XML_INACCESSIBLE',
        cause: err,
        meta: { source: this.options.source },
      })
    }
  }

  private async readAndParseFile(): Promise<void> {
    const parser = new PackageXmlParser(this.options.source, this.options.pips, this.sourceFiles)

    await parser.parse(this)
  }

  private async runPackager(ancestors: readonly string[]): Promise<RunResult> {
    const packager = new Packager(
      this.filesToPackage,
      this.xmlInfo,
      this.options.source,
      ancestors,
      this.sourceFiles,
      this.onCommit
    )

    return packager.run(this.options.destination, this.options.quiet)
  }
}
