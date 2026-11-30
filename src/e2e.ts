import { randomBytes } from 'node:crypto';
import {
  StopError, build, calculate, checkSummary, createClient, deleteSubscription, getDetail, listProducts, loadKey,
  newRunId, readSubmission, sendTestEvent, setupSubscription, submit, waitReady,
} from './whcc.ts';
import { startTunnel, startWebhook } from './webhook.ts';

const TUNNEL_READY_MS = 3 * 60_000;
const PATH_CHECK_MS = 3 * 60_000;
const SETTLE_MS = 60_000;
const CONFIRM_MS = 15 * 60_000;

async function main() {
  const key = loadKey();
  const runId = newRunId();
  const notesPath = new URL(`../e2e-notes/${runId}.log`, import.meta.url).pathname;
  const client = createClient(key, notesPath);
  const secret = randomBytes(32).toString('hex');
  console.log(`run ${runId}, notes ${notesPath}`);

  let step = 'tunnel';
  let createdSubId: string | undefined;
  let stopTunnel = () => {};
  const webhook = await startWebhook(secret, client.note);
  let cleaning: Promise<void> | undefined;
  const cleanup = () => cleaning ??= (async () => {
    if (createdSubId) await deleteSubscription(client, createdSubId).catch((e) => console.error(`cleanup: ${e.message}`));
    stopTunnel();
    webhook.close();
  })();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => { console.error(`${sig}: cleaning up`); cleanup().finally(() => process.exit(130)); });
  }

  try {
    const tunnel = await startTunnel(webhook.port, TUNNEL_READY_MS);
    stopTunnel = tunnel.stop;
    console.log(`tunnel ${tunnel.url} answering`);

    step = 'subscription';
    const sub = await setupSubscription(client, `${tunnel.url}/webhook`, secret, runId);
    if (sub.created) createdSubId = sub.id;
    console.log(`subscription ${sub.id} (${sub.created ? 'created' : 'reused'})`);

    step = 'path check';
    const pathSentAt = Date.now();
    await sendTestEvent(client, sub.id);
    const pathEvent = await webhook.waitFor((d) => d.arrivedAt >= pathSentAt && d.body.EventType === 'order.accepted', PATH_CHECK_MS);
    if (!pathEvent) throw new Error('no verified test order.accepted arrived within 3 min');
    console.log(`path check verified in ${((pathEvent.arrivedAt - pathSentAt) / 1000).toFixed(1)} s`);

    step = 'list';
    const product = await listProducts(client);
    console.log(`product ${product.ref}`);
    step = 'detail';
    await getDetail(client, product);
    step = 'build';
    const built = await build(client, product);
    checkSummary(built.item);
    step = 'waitReady';
    await waitReady(client, built.json, built.item);
    const cpId = built.item.configuredProductId;
    console.log(`configured product ${cpId} ready`);

    step = 'calculate';
    const price = await calculate(client, cpId);
    console.log(`total ${price.totalPrice.value} (incl. tax), shipping ${price.shippingType}`);

    step = 'submit';
    const submitted = await submit(client, cpId, runId);
    console.log(`submission ${submitted.id} ${submitted.status}; reading it once in ${SETTLE_MS / 1000} s`);

    step = 'settle';
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const settled = await readSubmission(client, submitted);
    const confirmationId = settled.orders[0].confirmationId;
    console.log(`submission ${settled.status}, order ${settled.orders[0].status}, confirmationId ${confirmationId}`);

    step = 'confirm';
    const ours = (d: { body: any }) => d.body.ConfirmationId === confirmationId
      && ['order.accepted', 'order.rejected'].includes(d.body.EventType);
    // A test event carries the real order's Reference, so only timing tells real from test.
    // shortcut: a real event arriving after the confirmation test event is sent is labelled "test"; fine while stage sends no real events.
    let event = await webhook.waitFor(ours, 0);
    const kind = event ? 'real' : 'test';
    if (!event) {
      await sendTestEvent(client, sub.id, confirmationId);
      event = await webhook.waitFor(ours, CONFIRM_MS);
    }
    if (!event) throw new Error(`no verified event for ConfirmationId ${confirmationId} within 15 min`);
    if (event.body.EventType === 'order.rejected') throw new Error(`order.rejected: ${JSON.stringify(event.body.Errors)}`);
    console.log(`PASS (${kind})`);
  } catch (e: any) {
    e.message = `step ${step} failed: ${e.message}`;
    throw e;
  } finally {
    await cleanup();
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(e instanceof StopError ? `STOP: ${e.message}` : `FAIL: ${e.message}`);
  process.exit(1);
});
