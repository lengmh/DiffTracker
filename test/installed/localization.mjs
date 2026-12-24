// Exact installed candidate, real workbench display locale and visible native
// contributions. This does not change the five release-acceptance phases.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {downloadAndUnzipVSCode,resolveCliArgsFromVSCodeExecutablePath,runTests} from '@vscode/test-electron';
import {ROOT,ID,hash,verifyVsix} from './artifact-common.mjs';

const [candidate,version,sha,reportDir]=process.argv.slice(2);
assert.ok(candidate&&version&&sha&&reportDir,'usage: localization.mjs <exact-vsix> <version> <sha256> <evidence-dir>');
const file=path.resolve(candidate);
const verify=()=>{assert.equal(hash(readFileSync(file)),sha,'candidate bytes changed');return verifyVsix(file,version);};
const packaged=verify();
const root=mkdtempSync(path.join(os.tmpdir(),'difftracker-native-localization-'));
const executable=await downloadAndUnzipVSCode('stable');
async function freePort(){
    const server=createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;
}
try{
    for(const locale of ['en','zh-cn']){
        const profile=path.join(root,locale);
        const workspace=path.join(profile,'workspace'), userData=path.join(profile,'user-data'), extensions=path.join(profile,'extensions');
        mkdirSync(workspace,{recursive:true});mkdirSync(path.join(userData,'User'),{recursive:true});mkdirSync(extensions);
        writeFileSync(path.join(workspace,'observed.txt'),'header\nalpha=old\nseparator one\nbeta=old\nseparator two\ngamma=old\nfooter\n');
        writeFileSync(path.join(userData,'User','settings.json'),JSON.stringify({
            'extensions.autoUpdate':'off','extensions.autoCheckUpdates':false,'update.mode':'none',
            'window.restoreWindows':'none','workbench.startupEditor':'none','workbench.enableExperiments':false
        }));
        const [cli,...prefix]=resolveCliArgsFromVSCodeExecutablePath(executable,{reuseMachineInstall:true});
        const args=[...prefix,'--no-sandbox',`--user-data-dir=${userData}`,`--extensions-dir=${extensions}`];
        verify();
        execFileSync(cli,[...args,'--install-extension',file,'--force'],{stdio:'inherit',timeout:90_000});
        if(locale==='zh-cn'){
            // Install the official language pack in this disposable profile,
            // never into the product or into a developer's own VS Code.
            execFileSync(cli,[...args,'--install-extension','MS-CEINTL.vscode-language-pack-zh-hans','--force'],{stdio:'inherit',timeout:120_000});
        }
        const installed=execFileSync(cli,[...args,'--list-extensions','--show-versions'],{encoding:'utf8',timeout:45_000});
        assert.ok(installed.split(/\r?\n/).includes(`${ID}@${version}`),installed);
        if(locale==='zh-cn'){assert.match(installed,/^ms-ceintl\.vscode-language-pack-zh-hans@.+$/im);}
        const port=await freePort();
        verify();
        await runTests({
            vscodeExecutablePath:executable,
            extensionDevelopmentPath:path.join(ROOT,'test/installed/driver'),
            extensionTestsPath:path.join(ROOT,'test/installed/localization-suite.cjs'),
            extensionTestsEnv:{
                DT_NATIVE_LOCALE:locale,DT_NATIVE_EXTENSIONS:extensions,DT_NATIVE_VERSION:version,
                DT_NATIVE_ENTRY_HASH:packaged.entryHash,DT_NATIVE_NODE:process.execPath,
                DT_NATIVE_CDP_PORT:String(port),DT_NATIVE_UI_DRIVER:path.join(ROOT,'test/host/native-ui-driver.mjs'),
                DT_NATIVE_REPORT:path.join(reportDir,`native-localization-${locale}.json`)
            },
            launchArgs:[workspace,`--user-data-dir=${userData}`,`--extensions-dir=${extensions}`,
                `--locale=${locale}`,'--remote-debugging-address=127.0.0.1',`--remote-debugging-port=${port}`,
                '--disable-workspace-trust','--skip-welcome','--skip-release-notes']
        });
    }
}finally{rmSync(root,{recursive:true,force:true});}
