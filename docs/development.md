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
- `npm run test:comments`: run the local review comment tests after compilation.
- `npm run test:comments-host`: run the comment round trip in an isolated VS Code profile after compilation. Set `VSCODE_EXECUTABLE_PATH` to use a local VS Code executable. To run in Simplified Chinese, set `VSCODE_TEST_LANGUAGE_PACKS` to the `languagepacks.json` file of a VS Code profile with that language pack installed. The test checks the actual host language.
- `npm run test:performance`: run performance checks.
- `npm run package`: build a VSIX for local installation.

The installed verification job also runs `test/installed/localization.mjs` against the exact candidate VSIX and an isolated production extension profile, using the official Simplified Chinese language pack. It checks the rendered view heading, actual toolbar hover and overflow menu in English and Chinese. It does not replace the five release artifact acceptance phases.

For focused tests, see the scripts in [`package.json`](../package.json). For publishing requirements, see [Releasing](releasing.md).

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
