import { createHmac, timingSafeEqual } from 'node:crypto';

function signPayload(payload, secret) {
  if (!secret) throw new Error('A session signing secret is required.');
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyPayload(token, secret, now) {
  if (typeof token !== 'string' || !secret) return null;
  const [encoded, suppliedSignature, extra] = token.split('.');
  if (!encoded || !suppliedSignature || extra !== undefined) return null;
  const expectedSignature = createHmac('sha256', secret).update(encoded).digest();
  let actualSignature;
  try {
    actualSignature = Buffer.from(suppliedSignature, 'base64url');
  } catch {
    return null;
  }
  if (actualSignature.length !== expectedSignature.length || !timingSafeEqual(actualSignature, expectedSignature)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!Number.isFinite(payload.exp) || payload.exp <= Math.floor(now / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function createSessionToken(email, secret, now = Date.now(), ttlSeconds = 8 * 60 * 60) {
  return signPayload({ email, exp: Math.floor(now / 1000) + ttlSeconds }, secret);
}

export function verifySessionToken(token, secret, now = Date.now()) {
  const payload = verifyPayload(token, secret, now);
  return typeof payload?.email === 'string' && payload.email ? payload.email : null;
}

export function createMediaToken(relativePath, secret, now = Date.now(), ttlSeconds = 60 * 60) {
  return signPayload({ path: relativePath, exp: Math.floor(now / 1000) + ttlSeconds }, secret);
}

export function verifyMediaToken(token, relativePath, secret, now = Date.now()) {
  const payload = verifyPayload(token, secret, now);
  return payload?.path === relativePath;
}
