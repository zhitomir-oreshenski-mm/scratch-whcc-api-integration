import { createHmac, timingSafeEqual } from 'node:crypto';

// Header: `t=<unix>,v1=<hex>[,v1=<hex>]`. Passes if any v1 equals HMAC-SHA256(secret, t + "." + rawBody).
// WHCC enforces no timestamp tolerance, so none is checked here.
export function verifySignature(header: string | undefined, rawBody: string, secret: string): boolean {
  if (!header) return false;
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  if (!t) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex'));
  return parts
    .filter(([k, v]) => k === 'v1' && v)
    .some(([, v]) => {
      const got = Buffer.from(v.toLowerCase());
      return got.length === expected.length && timingSafeEqual(got, expected);
    });
}
