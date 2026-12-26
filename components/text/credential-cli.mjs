#!/usr/bin/env node
// Credential utility for deepseek-mcp.
// Never prints secret values; writes only to deepseek-mcp/secrets/deepseek.dpapi.
import { spawnSync } from 'node:child_process';
import {
  DEDICATED_CREDENTIAL_FILE,
  encryptDedicatedKey,
  getCredentialStatus,
  readApiKey,
} from './lib/credential.mjs';

function promptHiddenKey() {
  const script = [
    "$ErrorActionPreference='Stop'",
    '$sec=Read-Host -Prompt "Enter dedicated DeepSeek API key (input hidden)" -AsSecureString',
    '$bstr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)',
    'try {',
    '  $plain=[Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)',
    '  [Console]::Out.Write($plain)',
    '} finally {',
    '  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }',
    '}',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      stdio: ['inherit', 'pipe', 'inherit'],
      encoding: 'utf8',
      shell: false,
      timeout: 120_000,
    },
  );
  if (res.status !== 0) {
    throw new Error('Hidden key input cancelled or failed.');
  }
  return res.stdout || '';
}

function main() {
  const cmd = process.argv[2] || 'status';
  if (cmd === 'status') {
    const status = getCredentialStatus();
    let decryptable = false;
    let error = null;
    if (status.present) {
      try {
        const key = readApiKey();
        decryptable = key.length >= 8;
      } catch (err) {
        error = err.message;
      }
    }
    process.stdout.write(
      `${JSON.stringify({ ...status, decryptable, error }, null, 2)}\n`,
    );
    return;
  }

  if (cmd === 'set') {
    const raw = promptHiddenKey();
    const saved = encryptDedicatedKey(raw);
    process.stdout.write(
      `Saved dedicated DPAPI credential to ${DEDICATED_CREDENTIAL_FILE} (${saved.bytes} bytes). Existing Codex deepseek-bridge credential was not modified.\n`,
    );
    return;
  }

  process.stderr.write('Usage: node credential-cli.mjs <status|set>\n');
  process.exitCode = 2;
}

try {
  main();
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
}
