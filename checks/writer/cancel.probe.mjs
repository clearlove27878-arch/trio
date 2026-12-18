import assert from 'node:assert/strict';

const percent = (82 / 100 * 100).toFixed(1);
assert.strictEqual(typeof percent, 'string');
assert.strictEqual(percent, '82.0');

if (process.argv.includes('--hold')) {
  setTimeout(() => {}, 15000);
}
