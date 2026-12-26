import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';

const INTERNET_SETTINGS_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function isLocalHostname(hostname) {
  const lower = hostname.toLowerCase();
  return !lower.includes('.') || lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function shouldBypassProxy(overrideList, targetHost, targetPort = '443') {
  if (typeof overrideList !== 'string' || !overrideList.trim()) return false;
  const host = targetHost.toLowerCase();
  const hostPort = `${host}:${targetPort}`;
  const entries = overrideList
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
  for (const rawEntry of entries) {
    const entry = rawEntry.toLowerCase();
    if (entry === '<local>') {
      if (isLocalHostname(host)) return true;
      continue;
    }
    if (entry === '*') return true;
    const regex = globToRegex(entry);
    if (regex.test(host) || regex.test(hostPort)) return true;
  }
  return false;
}

export function parseProxyServerString(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (trimmed.includes('=')) {
    const map = new Map();
    let bare = null;
    for (const part of trimmed.split(';')) {
      const piece = part.trim();
      if (!piece) continue;
      const eq = piece.indexOf('=');
      if (eq === -1) {
        bare = piece;
        continue;
      }
      const scheme = piece.slice(0, eq).trim().toLowerCase();
      const addr = piece.slice(eq + 1).trim();
      if (scheme && addr) map.set(scheme, addr);
    }
    candidate = map.get('https') || map.get('http') || bare || '';
    if (!candidate) return null;
  }

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port,
    href: `${parsed.protocol}//${parsed.hostname}:${port}`,
  };
}

export function parseWindowsRegistryOutput(stdout, targetHost = 'api.deepseek.com') {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  let proxyEnable = null;
  let proxyServer = '';
  let proxyOverride = '';

  for (const line of stdout.split(/\r?\n/)) {
    const enableMatch = line.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\s*$/i);
    if (enableMatch) {
      proxyEnable = Number.parseInt(enableMatch[1], enableMatch[1].startsWith('0x') ? 16 : 10);
      continue;
    }
    const serverMatch = line.match(/^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/i);
    if (serverMatch) {
      proxyServer = serverMatch[1].trim();
      continue;
    }
    const overrideMatch = line.match(/^\s*ProxyOverride\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/i);
    if (overrideMatch) {
      proxyOverride = overrideMatch[1].trim();
    }
  }

  if (proxyEnable === null) return null;
  if (proxyEnable !== 1 || !proxyServer) {
    return { mode: 'direct', source: 'windows_registry' };
  }
  if (shouldBypassProxy(proxyOverride, targetHost, '443')) {
    return { mode: 'direct', source: 'windows_registry_override' };
  }
  const parsed = parseProxyServerString(proxyServer);
  if (!parsed) {
    return { mode: 'direct', source: 'windows_registry_invalid' };
  }
  return { mode: 'proxy', proxy: parsed, source: 'windows_registry' };
}

function readEnvProxyFallback(env, targetHost) {
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  if (shouldBypassProxy(noProxy, targetHost, '443')) {
    return { mode: 'direct', source: 'env_no_proxy' };
  }
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const val = env[key];
    if (!val) continue;
    const parsed = parseProxyServerString(val);
    if (parsed) {
      return { mode: 'proxy', proxy: parsed, source: `env:${key}` };
    }
  }
  return { mode: 'direct', source: 'default_direct' };
}

/**
 * Resolves current Windows system proxy settings dynamically (matching Antigravity App).
 */
export function readWindowsSystemProxy(targetHost = 'api.deepseek.com', options = {}) {
  const regResult =
    typeof options.regQueryOutput === 'string'
      ? { status: 0, stdout: options.regQueryOutput }
      : spawnSync('reg.exe', ['query', INTERNET_SETTINGS_KEY], {
          windowsHide: true,
          shell: false,
          encoding: 'utf8',
          timeout: 3000,
          maxBuffer: 64 * 1024,
        });

  if (regResult && regResult.status === 0 && typeof regResult.stdout === 'string') {
    const parsed = parseWindowsRegistryOutput(regResult.stdout, targetHost);
    if (parsed) return parsed;
  }
  return readEnvProxyFallback(options.env || process.env, targetHost);
}

/**
 * Performs an HTTPS request restricted strictly to https://api.deepseek.com/*,
 * tunneling through an HTTP/HTTPS CONNECT proxy when Windows system proxy is active.
 */
export function httpsRequestJson({
  url,
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 120_000,
  proxy = null,
}) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return Promise.reject(new Error('Invalid DeepSeek API URL.'));
  }
  if (target.protocol !== 'https:' || target.hostname !== 'api.deepseek.com') {
    return Promise.reject(
      new Error('Security policy: requests are restricted strictly to https://api.deepseek.com/.'),
    );
  }

  const effectiveProxy = proxy || readWindowsSystemProxy(target.hostname);
  const targetPort = Number(target.port || 443);
  const targetPath = `${target.pathname}${target.search}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let connectReq = null;
    let rawSocket = null;
    let tlsSocket = null;
    let apiReq = null;
    let apiRes = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (connectReq) connectReq.destroy();
      if (apiReq) apiReq.destroy();
      if (apiRes) apiRes.destroy();
      if (tlsSocket) tlsSocket.destroy();
      if (rawSocket) rawSocket.destroy();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const succeed = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      const err = new Error(`DeepSeek request timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.code = 'timeout';
      fail(err);
    }, timeoutMs);

    const sendOverHttps = (customSocket = null) => {
      const reqHeaders = { ...headers };
      if (body !== null && body !== undefined) {
        reqHeaders['Content-Length'] = Buffer.byteLength(body, 'utf8');
      }
      const reqOptions = {
        hostname: target.hostname,
        port: targetPort,
        path: targetPath,
        method,
        headers: reqHeaders,
        rejectUnauthorized: true,
      };
      if (customSocket) {
        reqOptions.agent = false;
        reqOptions.createConnection = () => customSocket;
      }

      apiReq = https.request(reqOptions, (res) => {
        apiRes = res;
        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            fail(new Error('DeepSeek API response exceeded 4 MiB limit.'));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          succeed({ statusCode: res.statusCode || 0, bodyText });
        });

        res.on('error', (err) => fail(err));
      });

      apiReq.on('error', (err) => fail(err));
      if (body !== null && body !== undefined) {
        apiReq.write(body);
      }
      apiReq.end();
    };

    if (effectiveProxy.mode !== 'proxy') {
      sendOverHttps(null);
      return;
    }

    const proxyInfo = effectiveProxy.proxy;
    const transport = proxyInfo.protocol === 'https:' ? https : http;
    const authority = `${target.hostname}:${targetPort}`;

    connectReq = transport.request({
      hostname: proxyInfo.hostname,
      port: proxyInfo.port,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      rejectUnauthorized: true,
    });

    connectReq.on('connect', (proxyRes, socket, head) => {
      rawSocket = socket;
      if (proxyRes.statusCode !== 200) {
        fail(new Error(`Windows system proxy CONNECT failed with HTTP ${proxyRes.statusCode}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
        rejectUnauthorized: true,
      });
      tlsSocket.once('secureConnect', () => {
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        sendOverHttps(tlsSocket);
      });
      tlsSocket.on('error', (err) => fail(err));
    });

    connectReq.on('error', (err) => {
      fail(new Error(`Windows system proxy connection failed: ${err.message}`));
    });

    connectReq.end();
  });
}
