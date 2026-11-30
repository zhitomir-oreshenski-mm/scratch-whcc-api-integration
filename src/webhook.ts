import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { verifySignature } from './signature.ts';

export type Delivery = { arrivedAt: number; body: any };

export async function startWebhook(secret: string, note: (line: string) => void) {
  const deliveries: Delivery[] = [];
  const seen = new Set<string>();
  const waiters = new Set<(d: Delivery) => void>();

  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.method !== 'POST') return void res.writeHead(200).end('ok');
      if (!verifySignature(req.headers['whcc-signature'] as string | undefined, raw, secret)) {
        note('webhook rejected: bad signature');
        return void res.writeHead(401).end();
      }
      res.writeHead(200).end();
      let body: any;
      try { body = JSON.parse(raw); } catch { return; }
      const key = `${body.ConfirmationId}|${body.SequenceNumber}|${body.EventType}`;
      if (seen.has(key)) return;
      seen.add(key);
      note(`webhook ${body.EventType} ConfirmationId=${body.ConfirmationId} Reference=${body.Reference} signature=verified`);
      const d = { arrivedAt: Date.now(), body };
      deliveries.push(d);
      for (const w of waiters) w(d);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

  function waitFor(pred: (d: Delivery) => boolean, ms: number): Promise<Delivery | null> {
    const hit = deliveries.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => {
      const done = (d: Delivery | null) => { clearTimeout(timer); waiters.delete(waiter); resolve(d); };
      const waiter = (d: Delivery) => { if (pred(d)) done(d); };
      const timer = setTimeout(() => done(null), ms);
      waiters.add(waiter);
    });
  }

  return { port: (server.address() as AddressInfo).port, waitFor, close: () => server.close() };
}

// A cloudflared quick tunnel prints its URL in seconds but can take ~80 s before it answers.
export async function startTunnel(port: number, timeoutMs: number) {
  const proc = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  const stop = () => { proc.kill(); };
  process.once('exit', stop);
  const deadline = Date.now() + timeoutMs;
  try {
    const url: string = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('cloudflared printed no tunnel URL')), timeoutMs);
      proc.on('error', (e) => { clearTimeout(timer); reject(e); });
      proc.stderr.on('data', (b) => {
        const m = String(b).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m) { clearTimeout(timer); resolve(m[0]); }
      });
    });
    while (true) {
      try { if ((await fetch(url, { signal: AbortSignal.timeout(5000) })).ok) return { url, stop }; } catch {}
      if (Date.now() > deadline) throw new Error(`tunnel ${url} did not answer within ${timeoutMs / 1000} s`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  } catch (e) {
    stop();
    throw e;
  }
}
