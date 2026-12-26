import { homedir } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEDICATED_CREDENTIAL_FILE = path.join(ROOT, 'secrets', 'deepseek.dpapi');
export const SHARED_BRIDGE_CREDENTIAL_FILE =
  path.join(homedir(), 'Documents', 'Codex', 'tools', 'deepseek-bridge', 'secrets', 'deepseek.dpapi');

export class CredentialError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CredentialError';
    this.code = code;
  }
}

function isSafeRegularFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPsEncoded(script, { input = undefined, timeout = 15_000 } = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'),
  );
  return spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      env,
      windowsHide: true,
      shell: false,
      timeout,
      encoding: 'utf8',
      input,
      maxBuffer: 256 * 1024,
    },
  );
}

/**
 * Prefers a dedicated DPAPI file in deepseek-mcp/secrets; otherwise reuses the
 * authorized Codex deepseek-bridge DPAPI credential in read-only mode.
 */
export function resolveCredentialFile({
  dedicatedFile = DEDICATED_CREDENTIAL_FILE,
  sharedFile = SHARED_BRIDGE_CREDENTIAL_FILE,
} = {}) {
  if (isSafeRegularFile(dedicatedFile)) {
    return { path: dedicatedFile, source: 'dedicated' };
  }
  if (isSafeRegularFile(sharedFile)) {
    return { path: sharedFile, source: 'shared_bridge' };
  }
  return null;
}

/**
 * Returns non-sensitive metadata about credential availability (never key content).
 */
export function getCredentialStatus(options = {}) {
  const resolved = resolveCredentialFile(options);
  if (!resolved) {
    return {
      present: false,
      source: null,
      path: null,
    };
  }
  const st = fs.lstatSync(resolved.path);
  return {
    present: true,
    source: resolved.source,
    path: resolved.path,
    bytes: st.size,
  };
}

/**
 * Decrypts the DPAPI1:<base64> CurrentUser credential transiently in memory.
 */
export function readApiKey(options = {}) {
  const resolved = resolveCredentialFile(options);
  if (!resolved) {
    throw new CredentialError(
      'auth_required',
      'DeepSeek DPAPI credential was not found. Configure a dedicated key via hidden input (existing bridge credential stays untouched): run node credential-cli.mjs set in the deepseek-mcp directory',
    );
  }

  const script = [
    "$ErrorActionPreference='Stop'",
    'try {',
    "  [void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    `  $c=[IO.File]::ReadAllText(${psQuote(resolved.path)}).Trim()`,
    "  if(-not $c.StartsWith('DPAPI1:')){exit 3}",
    '  $bytes=[Convert]::FromBase64String($c.Substring(7))',
    '  $plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '  [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
    '} catch { exit 4 }',
  ].join('\n');

  const result = runPsEncoded(script, { timeout: 15_000 });
  const key = typeof result.stdout === 'string' ? result.stdout.trim() : '';
  if (
    result.status !== 0 ||
    !key ||
    /\s/.test(key) ||
    key.length < 8 ||
    key.length > 500
  ) {
    throw new CredentialError(
      'auth_required',
      'DeepSeek DPAPI credential could not be decrypted for the current Windows user or is invalid. Configure a dedicated key via hidden input (existing bridge credential stays untouched): run node credential-cli.mjs set in the deepseek-mcp directory',
    );
  }
  return key;
}

/**
 * Encrypts a dedicated API key with Windows DPAPI CurrentUser and writes ONLY
 * to deepseek-mcp/secrets/deepseek.dpapi (never modifies the shared bridge file).
 */
export function encryptDedicatedKey(
  rawKey,
  { dedicatedFile = DEDICATED_CREDENTIAL_FILE } = {},
) {
  if (typeof rawKey !== 'string') {
    throw new CredentialError('invalid_credential', 'API key must be a string.');
  }
  const key = rawKey.trim();
  if (!key || /\s/.test(key) || key.length < 8 || key.length > 500) {
    throw new CredentialError(
      'invalid_credential',
      'API key must be a single line without whitespace (8-500 characters).',
    );
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    'try {',
    "  [void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    '  $k=[Console]::In.ReadToEnd().Trim()',
    '  $cipher=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($k),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    "  [Console]::Out.Write('DPAPI1:'+[Convert]::ToBase64String($cipher))",
    '} catch { exit 3 }',
  ].join('\n');

  const result = runPsEncoded(script, { input: key, timeout: 15_000 });
  const cipher = typeof result.stdout === 'string' ? result.stdout.trim() : '';
  if (result.status !== 0 || !cipher.startsWith('DPAPI1:')) {
    throw new CredentialError('credential_encrypt_failed', 'DPAPI encryption failed.');
  }

  const dir = path.dirname(dedicatedFile);
  fs.mkdirSync(dir, { recursive: true });
  const tempFile = `${dedicatedFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempFile, cipher, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempFile, dedicatedFile);
  return { ok: true, path: dedicatedFile, bytes: Buffer.byteLength(cipher, 'utf8') };
}
