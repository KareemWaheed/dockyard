const assert = require('assert');
const { parseComposePs } = require('./docker');

// Test parseComposePs
const psOutput = JSON.stringify({ Name: 'frontend', State: 'running', Image: 'my-frontend:test-r15-s1' })
  + '\n'
  + JSON.stringify({ Name: 'backend', State: 'exited', Image: 'my-backend:test-r15-s1' });

const containers = parseComposePs(psOutput);
assert.strictEqual(containers.length, 2, 'should parse 2 containers');
assert.strictEqual(containers[0].name, 'frontend', 'first container name');
assert.strictEqual(containers[0].status, 'running', 'first container status');
assert.strictEqual(containers[1].status, 'stopped', 'exited maps to stopped');

console.log('docker parser tests passed');
