import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export const BASE = 'https://apis-stage.whcc.com/api';
const SUBS = '/v1/fulfillment/event-subscriptions';
const IMAGE = 'https://whcc-platform-test-assets.s3.us-east-2.amazonaws.com/0dd4751480afa9ec95e01c04acdd376f_2509_3357.jpg';
const SHIPPING = { address: { name: 'E2E Test', addr1: '123 Test St', city: 'Eagan', state: 'MN', zip: '55121', country: 'US' } };
export const SELECTIONS = {
  size: '8x10', printing_material: 'paper', surface: 'lustre',
  dynamic_borders: 'no', dynamic_layout: 'no', mounting: 'no', finishing: 'no', texture: 'no', quantity: 1,
};
const BUILD_READY_MS = 3 * 60_000;

export class StopError extends Error {}
export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export function loadKey(): string {
  let key = process.env.WHCC_SANDBOX_API_KEY;
  const envFile = new URL('../.env', import.meta.url);
  if (!key && existsSync(envFile)) {
    const line = readFileSync(envFile, 'utf8').split('\n').find((l) => l.startsWith('WHCC_SANDBOX_API_KEY='));
    key = line?.slice('WHCC_SANDBOX_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
  }
  if (!key) throw new StopError('WHCC_SANDBOX_API_KEY key missing: put it in .env or the environment, then rerun');
  return key;
}

export function newRunId(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + '-' + randomBytes(2).toString('hex');
}

export type Client = ReturnType<typeof createClient>;

// Collects the IDs a response returns, for the notes line. Only `id`/`*Id`/`ref` fields, so no secret can leak.
function ids(json: any): string {
  const out: string[] = [];
  for (const o of [json, json?.items?.[0], json?.orders?.[0]]) {
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) {
      if ((k === 'id' || k === 'ref' || k.endsWith('Id')) && typeof v === 'string') out.push(`${k}=${v}`);
    }
  }
  return out.join(' ');
}

export function createClient(key: string, notesPath: string) {
  mkdirSync(new URL('.', `file://${notesPath}`), { recursive: true });
  const note = (line: string) => appendFileSync(notesPath, `${new Date().toISOString()} ${line}\n`);

  async function call(method: string, pathOrUrl: string, body?: unknown, headers: Record<string, string> = {}) {
    const url = pathOrUrl.startsWith('https://') ? pathOrUrl : BASE + pathOrUrl;
    if (!url.startsWith(BASE + '/')) throw new StopError(`refusing non-stage URL ${url}`);
    const path = url.slice(BASE.length);
    if (headers['Idempotency-Key']) note(`${method} ${path} idempotency-key=${headers['Idempotency-Key']} (sending)`);
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${key}`, 'WHCC-API-Version': '2026-10',
        ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    note(`${method} ${path} ${res.status} ${ids(json)}`);
    if (res.status === 401 || res.status === 403) {
      throw new StopError(`${method} ${path} returned ${res.status}. Stopping: ask the human to check the API key.`);
    }
    if (!res.ok) {
      const retry = res.status === 429 ? ` Retry-After=${res.headers.get('retry-after')}` : '';
      throw new HttpError(`${method} ${path} returned ${res.status}${retry}: ${typeof json === 'string' ? json : JSON.stringify(json)}`, res.status);
    }
    return json;
  }
  return { call, note };
}

export async function listProducts({ call }: Client) {
  const json = await call('GET', '/v1/catalog/products?category=prints&q=Photo+Print');
  const product = json?.products?.find((p: any) => p.name === 'Photo Print' && p.completion === 'api');
  if (!product) throw new Error('no product with name "Photo Print" and completion "api"');
  return product;
}

export async function getDetail({ call }: Client, product: any) {
  return call('GET', product.actions.detail.url);
}

export async function build({ call }: Client, product: any, selections = SELECTIONS) {
  const json = await call('POST', '/v1/commerce/configured-products', {
    configuredProducts: [{ productId: product.ref, selections, images: [{ url: IMAGE }] }],
  });
  const item = json?.items?.[0];
  if (!item?.configuredProductId) throw new Error(`build returned no configuredProductId: ${JSON.stringify(json)}`);
  return { json, item };
}

// WHCC omits default-valued fields from the summary, so only size and surface are checked.
export function checkSummary(item: any) {
  const summary: any[] = item.selectionsSummary ?? [];
  const has = (field: string, want: RegExp) => summary.some((s) => s.id === field && want.test(s.description));
  if (!has('size', /8\s*[x×]\s*10/i)) throw new Error(`selectionsSummary lacks size 8x10: ${JSON.stringify(summary)}`);
  if (!has('surface', /lustre/i)) throw new Error(`selectionsSummary lacks surface lustre: ${JSON.stringify(summary)}`);
}

export async function waitReady({ call }: Client, buildJson: any, item: any) {
  const pollUrl = item.actions?.poll?.url ?? buildJson.actions?.poll?.url;
  if (!pollUrl) throw new Error(`build response has no actions.poll link: ${JSON.stringify(buildJson)}`);
  const deadline = Date.now() + BUILD_READY_MS;
  let status = item.status, current = item;
  while (status === 'processing' || status === 'pending') {
    if (Date.now() > deadline) throw new Error(`configured product still ${status} after 3 min`);
    await new Promise((r) => setTimeout(r, 3000));
    const json = await call('GET', pollUrl);
    current = json?.items?.find((i: any) => i.configuredProductId === item.configuredProductId) ?? json;
    status = current.status;
  }
  if (status !== 'ready') throw new Error(`configured product ${status}: ${JSON.stringify(current.validationSummary ?? current)}`);
  return current;
}

export async function calculate({ call }: Client, configuredProductId: string, shipping: unknown = SHIPPING) {
  const json = await call('POST', '/v1/commerce/submissions/calculate', { items: [{ configuredProductId, quantity: 1 }], shipping });
  if (json?.validation?.isValidForSubmit !== true) throw new Error(`not valid for submit: ${JSON.stringify(json?.validation)}`);
  if (!(json?.totalPrice?.value > 0)) throw new Error(`totalPrice not above 0: ${JSON.stringify(json?.totalPrice)}`);
  return json;
}

export async function submit({ call }: Client, configuredProductId: string, runId: string) {
  const body = { items: [{ configuredProductId, quantity: 1 }], shipping: SHIPPING, reference: `e2e-${runId}`, metadata: { runId } };
  const headers = { 'Idempotency-Key': `e2e-${runId}` };
  for (let attempt = 1; ; attempt++) {
    try {
      const json = await call('POST', '/v1/commerce/submissions', body, headers);
      if (!json?.id) throw new StopError(`submit returned no submission id; ask the human (Idempotency-Key e2e-${runId})`);
      return json;
    } catch (e: any) {
      const retryable = !(e instanceof StopError) && (!(e instanceof HttpError) || e.status >= 500);
      if (!retryable || attempt === 3) {
        if (e instanceof HttpError && e.status === 409) throw new StopError(`${e.message}. Ask the human (Idempotency-Key e2e-${runId})`);
        throw e;
      }
    }
  }
}

export async function readSubmission({ call }: Client, submitted: any) {
  const json = await call('GET', submitted.actions.detail.url);
  if (json?.status === 'submitting') throw new Error('submission had not settled 60 s after submit (still "submitting")');
  if (json?.status !== 'placed' || json?.orders?.[0]?.status !== 'order_placed') {
    throw new Error(`submission not placed: status=${json?.status} orders[0].status=${json?.orders?.[0]?.status}`);
  }
  return json;
}

export async function setupSubscription({ call }: Client, callbackUri: string, secret: string, runId: string) {
  const { items = [] } = await call('GET', SUBS);
  for (const s of items) {
    if (String(s.description ?? '').startsWith('whcc-e2e run ') && s.destination?.callbackUri !== callbackUri) {
      console.warn(`warning: leftover subscription ${s.id} (${s.description}); leaving it alone`);
    }
  }
  // A quick-tunnel URL is unique to this process, so a match on it is one whose secret we hold.
  const reuse = items.find((s: any) => s.destination?.callbackUri === callbackUri && s.destination?.version === 2
    && ['order.accepted', 'order.rejected'].every((t) => s.eventTypes?.includes(t)));
  if (reuse) return { id: reuse.id as string, created: false };
  const created = await call('POST', SUBS, {
    destination: { type: 'webhook', callbackUri, version: 2 },
    eventTypes: ['order.accepted', 'order.rejected'],
    description: `whcc-e2e run ${runId}`,
    signingSecret: secret,
  }, { 'Idempotency-Key': `e2e-sub-${runId}` });
  await call('POST', `${SUBS}/${created.id}/enable`);
  return { id: created.id as string, created: true };
}

export async function deleteSubscription({ call }: Client, id: string) {
  await call('DELETE', `${SUBS}/${id}`);
}

export async function sendTestEvent({ call }: Client, subId: string, confirmationId?: string) {
  await call('POST', `${SUBS}/${subId}/test`, { eventType: 'order.accepted', ...(confirmationId ? { confirmationId } : {}) });
}
