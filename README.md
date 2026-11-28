# WoltLab Suite Packager [![npm](https://img.shields.io/npm/v/%40softcreatr%2Fwspackager.svg?style=flat-square)](https://www.npmjs.com/package/@softcreatr/wspackager) [![npm](https://img.shields.io/npm/dt/%40softcreatr%2Fwspackager.svg?style=flat-square)](https://www.npmjs.com/package/@softcreatr/wspackager)

A small library that handles WCF/WSC packaging for you. It automatically analyses the instructions in your `package.xml` to determine which files to package. You won't need to create any additional configuration files or adjust the way you work. Simply follow some very basic guidelines and run the program.

## Installation and Usage

Run `npm install -g @softcreatr/wspackager` to install the package globally and have its binary added to your PATH.

Once installed, simply run `wspackager` in the same folder that your `package.xml` is at.

Version 2.2.0 and newer require Node.js `>=22.13.0`; version 2.1.0 requires Node.js `>=20`.
`wspackager@2.x` is published as native ESM and includes TypeScript type declarations.
`wspackager@2.x` validates direct file paths strictly (including exact casing).

### Programmatic usage (ESM)

```js
import { run } from '@softcreatr/wspackager'

await run({
  source: '.',
  destination: './build/{name}/{version}.tar.gz',
})
```

![Tree diagram](/assets/tree.webp?raw=true 'Tree diagram of your plugin')

### Project structure

`wspackager` will analyze your `package.xml` to only package files that are required for your specified instructions. In cases where the instruction asks for a `.tar` archive it is assumed that you have a folder with the same name in your projects root directory (e.g. if you're using the instruction `<instruction type="file">files.tar</instruction>` it will attempt to package the folder `files` to make `files.tar`).

If a file you specified in your instructions does not exist, the program will exit and alert you. Path checks are strict and case-sensitive. For direct script/database references, a file can also be satisfied via exactly one prepack source directory (for example `files/`).

Source paths must stay inside the package directory. Absolute paths, parent-directory traversal, symbolic links, and special files are rejected. Required wildcard patterns must match at least one file. XML manifests are limited to 16 MB.

Archives are written to temporary files before replacing the destination. Generated prepacks are cleaned up after the build; if a failed build replaced an existing style archive, the original is restored. The destination must not overlap an input archive or source directory.

If you specified any optional packages or filenames for required packages, it will attempt to add these to your final package as well.

## Why choose this one over other packagers?

- No configuration required
- Folder structure independent (_no need to adjust your workflow_)
- Plugin-aware packaging (_it only packages what your PIPs specify_)
- Supports packaging custom styles (parsing the `style.xml` and adding additional templates/images archive)
- Compatible with WSC 3.x, WSC 5.x, WSC 6.x, and default PIP filenames
- Almost 2700 downloads of the predecessor packages [wcfutils](https://www.npmjs.com/package/wcfutils) and [wcf-utils](https://www.npmjs.com/package/wcf-utils) and [wspackager v1](https://www.npmjs.com/package/wspackager) on npm
- Doesn't require user-interaction and works well for CI

## How to package styles

Creating styles that support custom templates and images is a bit more complicated than a regular package, although it is essentially also just a package. You will still require a `package.xml` in your root directory, which has to include a `style` PIP. The tool will then read the `style.xml` in that path and package all additional files.

`style/style.xml`:

```xml
<style>
    <!-- General options and author -->
    <files>
        <templates>templates.tar</templates>
        <images>images.tar</images>
    </files>
</style>
```

With these options set in your style.xml wspackager will attempt to locate the directories `style/templates` and `style/images` and correctly add them to your `style.tar`. Templates in the `wcf` namespace then have to be in `style/templates/com.woltlab.wcf` and for the `wbb` namespace they have to be in `style/templates/com.woltlab.wbb`.

**_Important:_ Archive instructions support `.tar`, `.tar.gz`, and `.tgz`.**
If a style archive instruction points to an unpacked directory (same name without extension), that directory is used to rebuild the archive and `style.xml` is validated.

## Options

There's several options you can run this program with, which shall be listed below.

## Migrating from 1.x

See [MIGRATION.md](./MIGRATION.md) for breaking changes and upgrade guidance.

## Development

Use Node.js 22.13.0 or newer. CI checks Node.js 22, 24, and 26 on Linux, plus Node.js 24 on Windows.
TypeScript remains on 6.0.3 until typescript-eslint supports TypeScript 7. The dependency ranges are kept compatible rather than bypassing peer dependency checks.

```bash
# lint + typecheck + tests + format check
npm run check

# create a changeset entry
npm run changeset
```

## Release and Publish

Use this workflow to cut and publish a new npm release.

1. Create one or more changesets describing the release:

```bash
npm run changeset
```

2. Bump versions and generate changelog entries:

```bash
npm run version-packages
```

3. Validate everything locally:

```bash
npm run check
npm publish --dry-run
```

4. Commit and push the version, lockfile, changelog, and release changes. Wait for CI to pass.

5. Create a tag matching `package.json` (`vX.Y.Z`), push it, then publish a GitHub Release for that tag. A tag push alone does not publish to npm.

The `release.yml` workflow validates the project and publishes the scoped public package to npm using Trusted Publishing (OIDC), including provenance. It requires no npm access token. The trusted publisher on npm must name `SoftCreatRMedia/wspackager` and the workflow filename `release.yml`.

Do not publish the same version manually as well. Package versions cannot be republished. The package version is only changed when preparing a release, not during dependency maintenance.

#### `--pip [name=file]`

wspackager works by analyzing your `package.xml` file and the install instructions in it. If using WSC3, you can omit file- or folder names if these are the same as the PIPs default value. This does not work if your package relies on any 3rd party PIPs and uses their default values. In that case, you need to specify these PIPs and their default values.

**Example**

```xml
<instruction type="template" /> <!-- This is understood, as it's a default PIP -->
<instruction type="banana" /> <!-- This is a 3rd party PIP -->
```

If the default value of the `banana` PIP was `banana.xml` or `banana.tar` you would need to run the program like so respectively:

```sh
$ wspackager --pip banana=banana.xml
$ wspackager --pip banana=banana.tar
```

In case you use multiple 3rd party PIPs, you can also use this parameter multiple times like so:
`wspackager --pip banana=banana.xml --pip foo=bar.xml`

#### `--quiet` (`-q`)

wspackager normally outputs the resulting package structure so you can verify your package has the content it should have without unpacking it. If you don't want the program to output anything, use the quiet option.

#### `--json`

Outputs machine-readable JSON instead of the styled header, package tree, and success/error text. This is intended for CI pipelines and wrapper tooling.

Success example:

```bash
wspackager --json
```

```json
{
  "ok": true,
  "tool": {
    "name": "@softcreatr/wspackager",
    "version": "2.2.0"
  },
  "source": "/path/to/package",
  "destination": "/path/to/package",
  "result": {
    "filename": "com.example.test_v1.0.0.tar.gz",
    "path": "/path/to/package/com.example.test_v1.0.0.tar.gz",
    "filesize": "1 MB"
  }
}
```

On failure, a JSON error object is written to `stderr` and the process exits with code `1`. This includes invalid CLI arguments. Success JSON goes to `stdout`; `--json` takes precedence over `--quiet`. `--help` and `--version` keep their usual text output.

#### `--destination [path]` (`-d`)

Specifies a destination where the archive should be saved to. The default is the current working directory, which saves the file to `<packageidentifier>_v<version>.tar.gz`. A directory destination uses the same filename. An explicit filename must end in `.tar`, `.tar.gz`, or `.tgz`. The placeholders `{name}` and `{version}` are replaced by the package identifier and version respectively:

`wspackager --destination '../build/{name}/{version}.tar'`
