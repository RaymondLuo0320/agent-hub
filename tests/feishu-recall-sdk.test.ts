import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  FeishuConnector, feishuDispatcher, type FeishuAttachment, type FeishuEvent,
} from '../server/src/feishu.ts';

const cfg = { appId: 'cli_fixture', appSecret: 'test-secret', owner: 'ou_fixture', tenant: 'tenant_fixture' };
const chat = 'oc_fixture';
const message = 'om_recalled';
const file: FeishuAttachment = { type: 'file', key: 'file_fixture', name: 'fixture.txt' };
const messages = {
  async create() { assert.fail('Unexpected create'); },
  async patch() { assert.fail('Unexpected patch'); },
  async reply() { assert.fail('Unexpected reply'); },
};
const sdkResponse = (stream: PassThrough) => ({
  getReadableStream: () => stream,
  async writeFile() { assert.fail('Must not write on the Hub'); },
  headers: {},
});

test('SDK dispatches a senderless recall only from the scoped app and tenant', async () => {
  const seen: FeishuEvent[] = [];
  const dispatcher = feishuDispatcher(cfg, event => seen.push(event));
  const dispatch = (event: Record<string, unknown>, header: Record<string, unknown> = {}) =>
    dispatcher.invoke({
      schema: '2.0',
      header: { app_id: cfg.appId, tenant_key: cfg.tenant, event_type: 'im.message.recalled_v1', event_id: 'recall_event', ...header },
      event,
    }, { needCheck: false });
  const valid = { chat_id: chat, message_id: message, recall_type: 'message_owner', recall_time: '1797824000000' };
  await dispatch(valid);
  await dispatch(valid, { app_id: 'cli_other' });
  await dispatch(valid, { tenant_key: 'tenant_other' });
  await dispatch(valid, { tenant_key: undefined });
  await dispatch(valid, { event_id: undefined });
  await dispatch({}, {});
  await dispatch({ ...valid, message_id: 'om_' });
  await dispatch({ ...valid, message_id: 'om_invalid/message' });
  await dispatch({ ...valid, chat_id: 'ou_wrong' });
  assert.deepEqual(seen, [{ kind: 'recall', eventId: 'recall:recall_event', chat, message }]);
});

test('recall lookup needs success and a matching, explicitly deleted item', async () => {
  const recalled = { chat_id: chat, message_id: message, deleted: true };
  const responses = [
    { code: 0, data: { items: [{ ...recalled, deleted: false }, recalled] } },
    { code: 0, data: { items: [{ ...recalled, deleted: false }, { ...recalled, chat_id: 'oc_other' }] } },
    { code: 0, data: { items: [{ ...recalled, message_id: 'om_other' }] } },
    { code: 0, data: { items: [{ chat_id: chat, message_id: message }] } },
    { code: 0, data: { items: [] } },
    { code: 0 },
    { data: { items: [recalled] } },
    { code: 231003, data: { items: [recalled] } },
    { code: 231003 },
  ];
  const connector = new FeishuConnector(cfg, {
    ...messages,
    async get(request) {
      assert.deepEqual(request, { path: { message_id: message } });
      if (!responses.length) throw new Error('Unavailable');
      return responses.shift()!;
    },
  });
  assert.equal(await connector.isRecalled(chat, message), true);
  for (let remaining = responses.length; remaining > 0; remaining--) {
    assert.equal(await connector.isRecalled(chat, message), false);
  }
  assert.equal(await connector.isRecalled(chat, message), false);
  assert.equal(await new FeishuConnector(cfg, messages).isRecalled(chat, message), false);
});

test('an aborted resource lookup rejects promptly and destroys a late response', { timeout: 1_000 }, async () => {
  const body = new PassThrough();
  const closed = new Promise<void>(resolve => body.once('close', resolve));
  const controller = new AbortController();
  const pending = Promise.withResolvers<ReturnType<typeof sdkResponse>>();
  let providerSignal: AbortSignal | undefined;
  const connector = new FeishuConnector(cfg, messages, undefined, undefined, {
    get(_request, signal) {
      providerSignal = signal;
      return pending.promise;
    },
  });
  const reason = new Error('message recalled');
  const download = connector.downloadResource(message, file, controller.signal);
  const rejected = assert.rejects(download, error => error === reason);
  controller.abort(reason);
  await rejected;
  assert.equal(providerSignal?.aborted, true);
  pending.resolve(sdkResponse(body));
  await closed;
  assert.equal(body.destroyed, true);
});

test('recall interrupts a blocked stream and never starts an already aborted download', { timeout: 1_000 }, async () => {
  const body = new PassThrough();
  const closed = new Promise<void>(resolve => body.once('close', resolve));
  let requests = 0;
  const connector = new FeishuConnector(cfg, messages, undefined, undefined, {
    async get() {
      requests++;
      return sdkResponse(body);
    },
  });
  const controller = new AbortController();
  const chunks = connector.streamResource(message, file, controller.signal);
  const first = Buffer.from('header');
  body.write(first);
  assert.deepEqual(await chunks.next(), { value: first, done: false });
  const reason = new Error('message recalled');
  const rejected = assert.rejects(chunks.next(), error => error === reason);
  controller.abort(reason);
  await rejected;
  await closed;
  assert.equal(body.destroyed, true);
  await assert.rejects(connector.downloadResource(message, file, controller.signal), error => error === reason);
  assert.equal(requests, 1);
});
