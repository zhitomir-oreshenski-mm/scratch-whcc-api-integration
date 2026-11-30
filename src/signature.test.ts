import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifySignature } from './signature.ts';

const secret = 'test-secret';
const body = '{"EventType":"order.accepted","ConfirmationId":"123"}';
// HMAC-SHA256("test-secret", "1700000000." + body), computed independently with openssl.
const good = 'a352a3d17b2862d11d20509ff502ccb001190905008b8670846a5dfad0329cd3';

test('valid signature passes, case-insensitive', () => {
  assert.equal(verifySignature(`t=1700000000,v1=${good}`, body, secret), true);
  assert.equal(verifySignature(`t=1700000000,v1=${good.toUpperCase()}`, body, secret), true);
});

test('tampered body fails', () => {
  assert.equal(verifySignature(`t=1700000000,v1=${good}`, body.replace('123', '124'), secret), false);
});

test('wrong secret fails', () => {
  assert.equal(verifySignature(`t=1700000000,v1=${good}`, body, 'other-secret'), false);
});

test('two v1 values during rotation: one valid passes', () => {
  assert.equal(verifySignature(`t=1700000000,v1=${'0'.repeat(64)},v1=${good}`, body, secret), true);
  assert.equal(verifySignature(`t=1700000000,v1=${'0'.repeat(64)}`, body, secret), false);
});

test('missing header or timestamp fails', () => {
  assert.equal(verifySignature(undefined, body, secret), false);
  assert.equal(verifySignature(`v1=${good}`, body, secret), false);
});
