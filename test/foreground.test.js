const test = require('node:test');
const assert = require('node:assert');
const { handleToString } = require('../lib/foreground');

test('window handle buffer becomes a decimal string (64- and 32-bit)', () => {
  const b64 = Buffer.alloc(8); b64.writeBigUInt64LE(788320n);
  assert.strictEqual(handleToString(b64), '788320');
  const b32 = Buffer.alloc(4); b32.writeUInt32LE(4294967295);
  assert.strictEqual(handleToString(b32), '4294967295');
});
