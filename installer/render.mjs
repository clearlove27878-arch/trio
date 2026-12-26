// Pure rendering only. The Python installer preflights and commits the entire batch.
import path from 'node:path';
import os from 'node:os';
import {renderEntries} from '../setup.mjs';
import {defaultSettings} from '../components/harness/lib/core.mjs';
import {resolveDsh} from '../components/harness/lib/dsh.mjs';
const [root,home,harness,codex,dsh]=process.argv.slice(2);
if(path.relative(home,os.homedir()))throw Error('Node and Python disagree about the current user home');
const entries=renderEntries(['both','--sidecar'],{home,root,source:path.join(import.meta.dirname,'..')});
const settings={...defaultSettings(harness),codexCommand:codex,dshCli:dsh};
// Never execute a shim during setup. Validate both the wrapper and its actual entry.
if(dsh){
  try{resolveDsh(settings)}
  catch{settings.dshCli=''}
}
process.stdout.write(JSON.stringify({entries,settings}));
