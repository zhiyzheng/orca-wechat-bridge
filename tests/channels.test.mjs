import test from 'node:test';
import assert from 'node:assert/strict';
import { inbound } from '../ilink.mjs';
import { Receiver } from '../delivery.mjs';
import { hostStub, message } from './helpers.mjs';

const account = { account: 'fixture-account', bot: 'bot', epoch: 'epoch' };
const base = message('900', '');
const parse = (...item_list) => inbound(account, { ...base, item_list });
const text = raw => inbound(account, message('901', raw));
const url = 'https://weixin.qq.com/sph/fixture42';

test('Channels text, bare sph, nested cards and literal appmsg fields', () => {
  for (const raw of [url, '[Channels] 林间小路\n' + url + '?token=private#test', '[视频号] ' + url]) {
    assert.ok(text(raw).text.endsWith(url));
  }
  assert.equal(text('[Channels] 林间小路').text, '[视频号分享]\n林间小路');
  assert.equal(text('https://mp.weixin.qq.com/s/abc?scene=1').text, 'https://mp.weixin.qq.com/s/abc?scene=1');
  const obj = { type: 49, appmsg: { title: '标题', finderFeed: { desc: '描述', shareUrl: url + '?key=private' } } };
  const xml = '<msg><appmsg><title><![CDATA[标题]]></title><finderFeed><desc>描述</desc></finderFeed>' +
    '<url>' + url + '?secret=x</url></appmsg></msg>';
  for (const parsed of [parse(obj), text(xml), parse({ type: 6, appmsg_item: { xml } })])
    assert.equal(parsed.text, '[视频号分享]\n标题\n描述\n' + url);
  assert.equal(parse({ type: 5, video_item: { title: '风景', url: 'https://evil.invalid' } }).text,
    '[视频号分享]\n风景');
});

test('opaque shares cannot leak raw data, invented links, hostile XML or private parameters', () => {
  for (const raw of ['<!DOCTYPE x [<!ENTITY x SYSTEM "file:///bad">]><appmsg><finderFeed><desc>&x;</desc></finderFeed></appmsg>',
    '<finderFeed><desc>' + 'a'.repeat(33000) + '</desc></finderFeed>', '[Channels]',
    '[Channels] https://weixin.qq.com.evil.invalid/sph/abc?key=secret']) assert.ok(text(raw).notice);
  for (const item of [{ type: 5, video_item: {} }, { type: 5, video_item: { media: {} } }, { type: 99, secret: 'private' },
    { type: 49, finderFeed: { objectId: 'private', url: 'https://weixin.qq.com@evil.invalid/sph/a' } }]) {
    const result = parse(item);
    assert.ok(result.notice);
    assert.equal(result.text, '');
  }
});

test('mixed items preserve valid text and media while controls and invalid routes stay silent', () => {
  const unknown = { type: 91, foo: 'private' };
  const mixed = parse(unknown, { type: 1, text_item: { text: '原文' } },
    { type: 5, video_item: { media: { encrypt_query_param: 'abc' } } });
  assert.equal(mixed.text, '原文');
  assert.equal(mixed.attachments[0].kind, 'video');
  for (const patch of [{ message_type: 2 }, { message_state: 1 }, { message_id: '' }, { group_id: 'group' },
    { from_user_id: account.account }, { from_user_id: 'test@chatroom' }, { to_user_id: 'other' }, { to_user_id: null },
    { context_token: ' ' }, { delete_time_ms: 1 }, { from_user_id: null }])
    assert.equal(inbound(account, { ...base, ...patch, item_list: [unknown] }), null);
  for (const item of [{ type: 11 }, { type: 12 }, { type: 45, tool_result_item: {} },
    { type: 90, system_item: {} }, { type: 0 }, {}, null]) assert.equal(parse(item), null);
});

test('empty cursor diagnostics throttle, filtered and delivered statistics contain only counts', async () => {
  const logs = [], processed = [];
  const pages = [{}, { msgs: [] }, ...['private1', 'private2'].map(get_updates_buf => ({ get_updates_buf })),
    { msgs: [{ ...base, group_id: 'private' }, message('902', url), { ...base, item_list: [{ type: 98989 }] }] }];
  const controller = new AbortController();
  const receiver = new Receiver({ account, storage: hostStub().storage, pause: async () => {},
    log: line => logs.push(line), ilink: { updates: async () => {
      if (pages.length) return pages.shift();
      controller.abort();
      throw controller.signal.reason;
    } } });
  receiver.process = async msg => processed.push(msg);
  await assert.rejects(receiver.run(controller.signal), { name: 'AbortError' });
  assert.equal(processed.length, 2);
  assert.deepEqual(logs.map(line => JSON.parse(line.replace('微信收件统计 ', ''))),
    [{ emptyCursorChange: 1 }, { emptyCursorChange: 1, group: 1, accepted: 1, unknown: 1, notice: 1 }]);
});

test('fallback send failure parks once for explicit manual redelivery', async () => {
  let sends = 0;
  const storage = hostStub().storage;
  const receiver = new Receiver({ account, storage, ilink: { send: async () => {
    if (!sends++) throw new Error('uncertain');
  } } });
  const signal = new AbortController().signal;
  const msg = parse({ type: 5, video_item: {} });
  await receiver.process(msg, signal);
  await receiver.process(msg, signal);
  assert.equal(sends, 1);
  const [key] = await storage.keys();
  assert.equal((await storage.get(key)).stage, 'send-unknown');
  assert.ok(await receiver.redeliver(key.slice(8), signal));
  assert.equal(sends, 2);
});
