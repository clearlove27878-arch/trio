#!/usr/bin/env node
// Detached worker entry. It survives MCP server EOF and owns the DSH child process.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeError, isJobId } from './lib/core.mjs';
import { persistWorkerFatal, workerMain } from './lib/jobs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { root: here, jobId: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--job') out.jobId = argv[++i];
  }
  return out;
}

async function main() {
  const { root, jobId } = parseArgs(process.argv.slice(2));
  if (!isJobId(jobId)) throw new BridgeError('invalid_job_id', 'worker requires --job <jobId>');
  try {
    await workerMain({ root, jobId });
    process.exitCode = 0;
  } catch (err) {
    const wrapped = err instanceof BridgeError ? err : new BridgeError('worker_exception', err?.message || 'worker failed');
    await persistWorkerFatal({ root, jobId, error: wrapped });
    process.exitCode = 1;
  }
}

main().catch(() => {
  process.exitCode = 1;
});
