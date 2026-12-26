// Build on each target OS, using an x64 developer shell on Windows. See
// docs/development.md for the pinned upstream archive. No runtime download.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('sqlite.c', import.meta.url));
const checking = process.argv[2] === '--check-package';
const output = checking || !process.argv[2] ? resolve(dirname(source), '..', 'out') : resolve(process.argv[2]);
const platforms = ['win32', 'linux'];
const modulePath = platform => join(output, `sqlite-${platform}-x64.node`);
const run = (file, args) => execFileSync(file, args, { cwd: output, stdio: 'inherit', windowsHide: true });

// Bind a successful native self-test to the platform, exact binary and build
// inputs (including the SQLite pins). Never execute the other OS's module.
function buildStamp(file) {
    const hash = createHash('sha256').update(basename(file));
    for (const name of ['build.mjs', 'sqlite.c', 'host_api.h', 'sqlite_api.h']) {
        hash.update('\0').update(readFileSync(join(dirname(source), name), 'utf8').replaceAll('\r\n', '\n'));
    }
    return hash.update('\0').update(readFileSync(file)).digest('hex') + '\n';
}

function checkPackage() {
    for (const platform of platforms) {
        const file = modulePath(platform);
        const stamp = file + '.build';
        if (![file, stamp].every(name => lstatSync(name, { throwIfNoEntry: false })?.isFile()) ||
            readFileSync(stamp, 'utf8') !== buildStamp(file)) {
            throw new Error(`Missing or stale ${basename(file)} or build stamp. See docs/development.md`);
        }
    }
    console.log('Verified Windows and Linux x64 SQLite builds');
}

function build() {
    if (process.arch !== 'x64' || !platforms.includes(process.platform)) {
        throw new Error('The bundled SQLite build supports Windows and Linux x64');
    }
    const target = modulePath(process.platform);
    const amalgamation = resolve(process.argv[3] ?? join(output, 'sqlite-amalgamation-3550000'));
    // sqlite-amalgamation-3550000.zip. Verify both inputs before invoking a compiler.
    for (const [name, expected] of Object.entries({
        'sqlite3.c': '0ec0baba5c3f7d2a1b50193495f90d4336bf218d7d10ee29af0c7dedf16d3156',
        'sqlite3.h': 'f821ac60994e722952dafe717d3a6c46cb10092e4d2ae426f96b5012408dcbf2'
    })) {
        const bytes = readFileSync(join(amalgamation, name));
        if (createHash('sha3-256').update(bytes).digest('hex') !== expected) {
            throw new Error(`Unexpected ${name}; use the unmodified SQLite 3.55.0 amalgamation`);
        }
    }
    const engine = join(amalgamation, 'sqlite3.c');
    const defines = ['SQLITE_THREADSAFE=1', 'SQLITE_OMIT_LOAD_EXTENSION', 'NDEBUG'];
    mkdirSync(output, { recursive: true });
    if (process.platform === 'win32') {
        run('cl.exe', ['/nologo', '/std:c11', '/O2', '/MT', '/LD', '/utf-8', `/I${amalgamation}`,
            ...defines.map(name => `/D${name}`), source, engine, `/Fe:${target}`,
            '/link', '/Brepro', '/INCREMENTAL:NO']);
    } else {
        const include = process.env.NODE_INCLUDE_DIR ?? resolve(dirname(process.execPath), '..', 'include', 'node');
        // A newer build machine can otherwise raise the required glibc version.
        const sysroot = process.env.SQLITE_LINUX_SYSROOT && resolve(process.env.SQLITE_LINUX_SYSROOT);
        const abi = sysroot ? [`--sysroot=${sysroot}`, `-B${sysroot}/usr/lib/x86_64-linux-gnu/`] : [];
        // SQLite must bind locally even if Electron exports the same symbols.
        run('cc', [...abi, '-std=c11', '-fPIC', '-shared', '-fvisibility=hidden', '-O2', '-Wall', '-Wextra', '-pthread',
            `-I${amalgamation}`, `-I${include}`, ...defines.map(name => `-D${name}`), source, engine,
            '-Wl,-z,relro,-z,now', '-s', '-o', target]);
        const symbols = execFileSync('readelf', ['--version-info', '--wide', target], { encoding: 'utf8' });
        const glibc = [...symbols.matchAll(/GLIBC_(\d+)\.(\d+)/g)];
        if (!glibc.length || glibc.some(([, major, minor]) => Number(major) !== 2 || Number(minor) > 28)) {
            throw new Error('Build for glibc 2.28 or earlier using a compatible image or SQLITE_LINUX_SYSROOT');
        }
    }

    const addon = createRequire(import.meta.url)(target);
    const db = addon.open(':memory:', 6);
    try {
        const [[version, sourceId]] = addon.query(db, 'SELECT sqlite_version(), sqlite_source_id()', []);
        if (version !== '3.55.0' || sourceId !== addon.sourceId) { throw new Error('Wrong linked SQLite engine'); }
        console.log(`Built ${target} with SQLite ${version} (${sourceId})`);
    } finally { addon.close(db); }
    writeFileSync(target + '.build', buildStamp(target));
}

if (checking) { checkPackage(); }
else { build(); }
