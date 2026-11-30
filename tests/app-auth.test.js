import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaToken, createSessionToken, verifyMediaToken, verifySessionToken } from '../backend/app-auth.js';

const secret = 'test-only-session-secret';
const now = Date.UTC(2026, 10, 30, 12);

test('session tokens accept the signed email and reject tampered or expired tokens', () => {
  const token = createSessionToken('projitsarkar595@gmail.com', secret, now, 60);
  assert.equal(verifySessionToken(token, secret, now), 'projitsarkar595@gmail.com');
  assert.equal(verifySessionToken(`${token}x`, secret, now), null);
  assert.equal(verifySessionToken(token, secret, now + 60_000), null);
});

test('media tokens are limited to one relative file path and expire', () => {
  const token = createMediaToken('clips/short.mp4', secret, now, 60);
  assert.equal(verifyMediaToken(token, 'clips/short.mp4', secret, now), true);
  assert.equal(verifyMediaToken(token, 'original/source.mp4', secret, now), false);
  assert.equal(verifyMediaToken(token, 'clips/short.mp4', secret, now + 60_000), false);
});
