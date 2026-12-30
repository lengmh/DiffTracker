# Development guide

This guide is for contributors building Code Diff Tracker from source. For installation and everyday use, see the [English README](../README.md) or [中文说明](../README_CN.md).

## Local setup

1. Install Node.js and npm. CI uses Node.js 22.
2. Clone the repository and run `npm ci`.
3. Run `npm run compile`.
4. Open the repository in VS Code and press `F5` to launch the Extension Development Host.

## Common commands

- `npm run compile`: compile the extension and build the WebView.
- `npm run build:webview`: rebuild only the WebView.
- `npm run watch`: watch and compile the extension's TypeScript files.
- `npm run lint`: check source code with ESLint.
- `npm test`: compile and run the automated test suite.
- `npm run test:host`: run the VS Code Extension Host tests.
- `npm run test:comments`: after compilation, exercise private defaults, Git tracking and ignore rules, instruction previews, revision-bound replies and migration recovery. The fixtures use disposable local Git repositories and terminate their own writers at explicit checkpoints.
- `npm run test:comments-host`: run the comment round trip in an isolated VS Code profile after compilation. Set `VSCODE_EXECUTABLE_PATH` to use a local VS Code executable. To run in Simplified Chinese, set `VSCODE_TEST_LANGUAGE_PACKS` to the `languagepacks.json` file of a VS Code profile with that language pack installed. The test checks the actual host language. It substitutes interactive choices while using the registered commands, real editor, preview provider, storage, watcher and recording paths. Check persisted folder consent separately in a normal two-root development profile; an extension-test host may use an in-memory workspace database.
- `npm run test:performance`: run performance checks.
- `npm run package`: build a VSIX for local installation.

The installed verification job also runs `test/installed/localization.mjs` against the exact candidate VSIX and an isolated production extension profile, using the official Simplified Chinese language pack. It checks the rendered view heading, actual toolbar hover and overflow menu in English and Chinese. It does not replace the five release artifact acceptance phases.

For focused tests, see the scripts in [`package.json`](../package.json). For publishing requirements, see [Releasing](releasing.md).

## Building the bundled SQLite engine

`npm run compile` does not build native code. For a cross-platform VSIX, build on **both** Windows x64 and Linux x64 before running `npm run package`. Do not copy SQLite from an OS installation or from VS Code.

1. Get the [SQLite 3.55.0 amalgamation](https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip) from SQLite. The archive's SHA3-256 is `d1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214`. Extract it under `out/` so that `out/sqlite-amalgamation-3550000/` contains the original `sqlite3.c` and `sqlite3.h`. The build checks both files before compiling. It also accepts `node native/build.mjs out <extracted-directory>` for an offline source cache.
2. Run `node native/build.mjs` in an x64 MSVC developer shell with the Windows SDK, and separately on Linux with `cc` and Node-API headers (`NODE_INCLUDE_DIR` if not next to Node). The build statically links SQLite, checks the loaded engine in memory, and does not need a system SQLite development package.
3. Target glibc 2.28 or earlier for the Linux artifact. Use a compatible build image, or set `SQLITE_LINUX_SYSROOT` for this command to an x86-64 Debian/Ubuntu-style compiler sysroot. The build checks glibc requirements with `readelf`. Inspect `readelf -d` or `dumpbin /dependents` for unintended system SQLite linkage. Do not ship the sysroot.
4. Run the storage tests on each platform. Collect `sqlite-win32-x64.node`, `sqlite-linux-x64.node` and their two `.node.build` stamps under the packaging tree's `out/`. Each stamp binds a successful native self-test to the output name, bytes and native build sources. `npm run package` checks both pairs before packaging; `node native/build.mjs --check-package` runs just that check. Rebuild stale inputs rather than editing stamps.
5. Verify both native entries against their builds in the actual VSIX. Stamps are local consistency checks, not signatures. The VSIX must not contain stamps, database files, journals, build inputs or object files.

For an engine update, verify the [SQLite release hashes and source ID](https://www.sqlite.org/changes.html), update the build and runtime pins together, and test the packaged extension on the minimum and current hosts, including Remote-WSL. Recheck WAL concurrency, interruption, reopening existing databases and independent recovery before accepting an update.

## Public documentation

Keep personal paths, private task or conversation logs, and raw user workspace data out of public commits. Retain product plans, ADRs, test boundaries, failure evidence, and reproducible verification links; summarize task coordination without changing the provenance or limits of real measurements.


## Monitoring scope Apply benchmark

After `npm run compile`, run the production tracker and scope controller with a real disposable filesystem, using a controlled VS Code configuration/event boundary:

```sh
npm run test:scope-apply-performance -- normal
npm run test:scope-apply-performance -- many-rules
npm run test:scope-apply-performance -- excluded-tree
```

Each case has 50 text files and 50 pending text reviews. `many-rules` adds 40 literal includes; `excluded-tree` adds 2,000 explicitly excluded files. The benchmark follows the saved-request manager Apply entry path, checks existing pending reviews remain, and emits total/phase timings and actual call counts. Method times may nest or overlap and must not be summed as independent wall time. Run on Windows and Linux and use paired repetitions under comparable load; these fixtures do not simulate an arbitrary user's actual workspace latency. For storage changes (#76/#77), compare persistence/commit separately from ignore policy and review/path validation, and additionally measure actual write bytes, transaction count and recovery storage.
