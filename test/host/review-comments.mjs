import { copyFile, mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeFixtureDirectory } from '../fixture-cleanup.cjs';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const root = await mkdtemp(path.join(tmpdir(), 'difftracker-comments-host-'));
const workspace = path.join(root, 'workspace');
const profile = path.join(root, 'profile');
const locale = process.env.VSCODE_TEST_LANGUAGE_PACKS ? 'zh-cn' : 'en';
try {
    // The main Host suite covers a single folder. Use nested and aliased
    // workspace folders here so aliases cannot inherit the parent's consent.
    const inner = path.join(workspace, 'inner');
    const project = path.join(root, 'comments.code-workspace');
    await mkdir(inner, { recursive: true });
    await writeFile(path.join(inner, 'note.tex'), 'private selection\n');
    const child = path.join(workspace, 'physical-child');
    const alias = path.join(root, 'child-alias');
    await mkdir(child);
    await writeFile(path.join(child, 'note.tex'), 'private root via alias\n');
    await symlink(child, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(project, JSON.stringify({ folders: [{ path: workspace }, { path: inner }, { path: alias }] }));
    const nested = path.join(workspace, 'deleted-directory', 'nested');
    await mkdir(nested, { recursive: true });
    // Seed before launch: creating the fixture while the baseline is starting
    // correctly leaves the file Unknown rather than giving it a before-image.
    const ordinary = path.join(workspace, 'notes', '.difftracker');
    await mkdir(ordinary, { recursive: true });
    await writeFile(path.join(ordinary, 'chapter.tex'), 'ordinary same-name directory\n');
    await writeFile(path.join(nested, 'deleted.tex'), 'An actual recorded before-image\n');
    if (process.env.VSCODE_TEST_LANGUAGE_PACKS) {
        await mkdir(profile);
        await copyFile(process.env.VSCODE_TEST_LANGUAGE_PACKS, path.join(profile, 'languagepacks.json'));
    }
    await writeFile(path.join(workspace, '章节.tex'), '\\section{背景}\n需要修改的内容\n');
    await runTests({
        vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH,
        extensionDevelopmentPath: fileURLToPath(new URL('../../', import.meta.url)),
        extensionTestsPath: fileURLToPath(new URL('./suite/review-comments.test.cjs', import.meta.url)),
        extensionTestsEnv: { EXPECTED_COMMENT_LOCALE: locale, EXPECTED_COMMENT_INNER: inner },
        launchArgs: [
            project, '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
            `--locale=${locale}`,
            '--user-data-dir', profile, '--extensions-dir', path.join(root, 'extensions')
        ]
    });
} finally {
    await removeFixtureDirectory(root, { nonWindowsRetries: 5, retryDelay: 250 });
}
