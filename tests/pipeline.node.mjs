// Full-chain pipeline tests: WeChat inbound (text / voice / image / video / file)
// → handoff to the peer's dedicated Orca chat → reply attribution and merge →
// plain text back to WeChat. Includes dedupe, per-peer chat mapping, cursor
// persistence and token expiry. Structure adapted from
// loqiu/Orca-WeChat-Bridge tests/delivery.node.mjs (MIT).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWorker, deactivate } from '../worker.mjs';
import { BotSession } from '../orca.mjs';
import { ILink } from '../ilink.mjs';
import { Media } from '../media.mjs';
import { sidebar } from './dom.mjs';
import { aesKeyFixture, aborted, botId, chat2Id, chatId, cdnFixture, confirmed,
  fakeJpeg, fakePdf, hexKeyImageMessage, historyBuilder, hostStub, mediaMessage, message, response,
  until, voiceMessage } from './helpers.mjs';

const source = 'plugin:wechat-bridge';

// One shared harness: QR login against a canned poll response, then getupdates
// serves `pages` in order and finally keeps aborting (the loop parks until the
// test ends). The mock CLI creates receipts in chatId for the first handoff and
// chat2Id for the second, and historyBuilder() answers agent reads.
async function setup(t, { pages, cdn, poll }) {
  const host = hostStub();
  const rows = [], entries = [], sends = [], submits = [];
  const downloadDir = await mkdtemp(join(tmpdir(), 'wechat-bridge-dl-'));
  let handoffs = 0, reads = 0;
  const tickets = [];
  const transport = async (url, opts) => {
    const endpoint = url.pathname.split('/').pop();
    if (endpoint === 'get_bot_qrcode') return response({ qrcode: 'opaque', qrcode_img_content: 'fixture-link' });
    if (endpoint === 'get_qrcode_status') return response(poll?.length ? poll.shift() : confirmed);
    const payload = JSON.parse(opts.body);
    assert.equal(opts.headers.Authorization, 'Bearer ' + confirmed.bot_token);
    if (endpoint === 'getupdates') {
      const page = pages.shift();
      if (!page) return aborted(opts.signal);
      return response(page);
    }
    assert.equal(endpoint, 'sendmessage');
    const msg = payload.msg;
    assert.equal(msg.message_type, 2);
    assert.equal(msg.message_state, 2);
    sends.push({ to: msg.to_user_id, text: msg.item_list[0].text_item.text, context: msg.context_token });
    return response({ ret: 0 });
  };
  const cli = async (args, body) => {
    const arg = n => args[args.indexOf(n) + 1];
    if (args[0] === 'bot') return { bots: [{ id: botId, name: 'Selected Bot' }] };
    if (args[1] === 'send') {
      handoffs++;
      submits.push({ from: arg('--from'), to: arg('--to'), chat: arg('--chat'), type: arg('--type') });
      const chat = arg('--chat') === 'new' ? (handoffs === 1 ? chatId : chat2Id) : arg('--chat');
      const receipt = { id: 'msg_' + handoffs, from_handle: source, to_handle: 'orca_session_id:' + chat,
        subject: arg('--subject'), body, type: 'handoff', sequence: handoffs };
      tickets.push(receipt);
      return { message: receipt };
    }
    if (args[1] === 'inbox') {
      const chat = arg('--terminal').replace('orca_session_id:', '');
      return { messages: tickets.filter(r => r.to_handle === 'orca_session_id:' + chat).reverse() };
    }
    assert.deepEqual(args.slice(0, 2), ['agent', 'read']);
    const chat = args[2].replace('orca_session_id:', '');
    const limit = Number(arg('--limit'));
    reads++;
    return history(chat, limit, { tickets });
  };
  const history = historyBuilder();
  await startWorker(host, { bot: new BotSession(cli),
    ilink: new ILink(transport, (key, msg, text) => entries.push({ key, body: text })),
    media: new Media({ transport: cdn ? cdn.transport : async () => new Response('missing', { status: 404 }),
      downloadDir }),
    trace: row => rows.push(row), pause: (ms, signal) => sleep(5, undefined, { signal }) });
  const ui = await sidebar(host.bridge);
  t.after(async () => { ui.close(); await deactivate(); });
  await until(() => !ui.doc.querySelector('#start').disabled);
  ui.submit('bind');
  // Wait until the pipeline reacts to the first page: any processing trace, or
  // the session-expired error state.
  await until(() => rows.some(r => ['inbound', 'duplicate', 'refused', 'sent'].includes(r.event)) ||
    ui.doc.querySelector('#status').textContent.startsWith('连接失败'));
  return { ui, host, rows, entries, sends, downloadDir, tickets, submits,
    counters: { get handoffs() { return handoffs; }, get reads() { return reads; } } };
}

test('text message → dedicated chat → merged reply sent back to the peer', async t => {
  const pages = [{ msgs: [{ ...message('101', '你好桥'), group_id: 'group-x' },
    message('101', '你好桥'), message('101', '你好桥')], get_updates_buf: 'consumed-1' }];
  const { rows, entries, sends, tickets, submits, counters } = await setup(t, { pages });
  assert.equal(counters.handoffs, 1);
  assert.equal(tickets[0].body, '你好桥');
  assert.ok(tickets[0].subject.startsWith('微信 · '));
  assert.deepEqual(submits[0], { from: source, to: 'bot:' + botId, chat: 'new', type: 'handoff' });
  await until(() => rows.some(r => r.event === 'duplicate')); // same message id twice in one batch
  assert.ok(counters.reads >= 2); // first poll saw a working turn, then an explicit done
  assert.deepEqual(rows.find(r => r.reason === 'complete').parts, ['答复 1']);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, 'fixture-owner');
  assert.equal(sends[0].text, '答复 1');
  assert.equal(sends[0].context, 'fixture-route-101');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].body, sends[0].text);
});

test('voice message is delivered through its WeChat-side transcript', async t => {
  const pages = [{ msgs: [voiceMessage('102', '今天下午三点开会')], get_updates_buf: 'consumed-2' }];
  const { tickets, sends, rows } = await setup(t, { pages });
  await until(() => rows.some(r => r.event === 'sent'));
  assert.equal(tickets[0].body, '[语音转写] 今天下午三点开会');
  assert.equal(sends[0].text, '答复 1');
  assert.equal(sends[0].to, 'fixture-owner');
});

test('image and file are downloaded to the download dir and referenced in the handoff body', async t => {
  const img = aesKeyFixture(), file = aesKeyFixture();
  const cdn = cdnFixture([
    { param: 'enc-img-201', keyHex: img.keyHex, plain: fakeJpeg },
    { param: 'enc-file-201', keyHex: file.keyHex, plain: fakePdf },
  ]);
  const pages = [{ msgs: [mediaMessage('201', [
    { type: 2, param: 'enc-img-201', aesKey: img.keyB64 },
    { type: 4, param: 'enc-file-201', aesKey: file.keyB64, name: '报告.pdf' },
  ])], get_updates_buf: 'consumed-3' }];
  const { tickets, sends, rows, downloadDir } = await setup(t, { pages, cdn });
  await until(() => rows.some(r => r.event === 'sent'));
  const lines = tickets[0].body.split('\n');
  const imagePath = lines.find(l => l.startsWith('[图片] ')).slice('[图片] '.length);
  const filePath = lines.find(l => l.startsWith('[文件] ')).slice('[文件] '.length);
  assert.ok(imagePath.startsWith(downloadDir + '/') && imagePath.endsWith('.jpg'));
  assert.ok(filePath.startsWith(downloadDir + '/') && filePath.includes('报告-') && filePath.endsWith('.pdf'));
  assert.deepEqual(await readFile(imagePath), fakeJpeg);
  assert.deepEqual(await readFile(filePath), fakePdf);
  assert.equal(sends[0].text, '答复 1');
});

test('image with bare-hex image_item.aeskey decrypts; CDN failure degrades to a note line', async t => {
  const img = aesKeyFixture();
  const cdn = cdnFixture([{ param: 'enc-img-202', keyHex: img.keyHex, plain: fakeJpeg }]);
  const pages = [
    { msgs: [hexKeyImageMessage('202', img.keyHex, 'enc-img-202'),
             mediaMessage('203', [{ type: 2, param: 'enc-missing', aesKey: img.keyB64 }])],
      get_updates_buf: 'consumed-4' },
  ];
  const { tickets, sends, rows } = await setup(t, { pages, cdn });
  await until(() => sends.length === 2);
  const ok = tickets.find(r => r.body.startsWith('[图片] '));
  const failed = tickets.find(r => r.body.includes('（下载失败：'));
  assert.ok(ok && failed);
  assert.deepEqual(await readFile(ok.body.slice('[图片] '.length)), fakeJpeg);
  assert.ok(failed.body.startsWith('[图片]（下载失败：'));
  assert.equal(sends.filter(s => s.to === 'fixture-owner').length, 2);
});

test('video message downloads to the download dir', async t => {
  const vid = aesKeyFixture();
  const fakeMp4 = Buffer.concat([Buffer.from('----ftypisom'), Buffer.from('unit-mp4-payload')]);
  const cdn = cdnFixture([{ param: 'enc-vid-204', keyHex: vid.keyHex, plain: fakeMp4 }]);
  const pages = [{ msgs: [mediaMessage('204', [{ type: 5, param: 'enc-vid-204', aesKey: vid.keyB64 }])],
    get_updates_buf: 'consumed-5' }];
  const { tickets, rows } = await setup(t, { pages, cdn });
  await until(() => rows.some(r => r.event === 'sent'));
  const path = tickets[0].body.slice('[视频] '.length);
  assert.ok(path.endsWith('.mp4'));
  assert.deepEqual(await readFile(path), fakeMp4);
});

test('a second message from the same peer continues the mapped chat', async t => {
  const pages = [
    { msgs: [message('301', '第一条')], get_updates_buf: 'consumed-6' },
    { msgs: [message('302', '第二条')], get_updates_buf: 'consumed-7' },
  ];
  const { tickets, sends, rows, counters } = await setup(t, { pages });
  await until(() => sends.length === 2);
  assert.equal(counters.handoffs, 2);
  assert.equal(tickets[1].body, '第二条');
  assert.equal(tickets[1].to_handle, 'orca_session_id:' + chatId); // same chat as the first handoff
  assert.equal(sends[1].text, '答复 2');
  assert.equal(rows.filter(r => r.event === 'sent').length, 2);
});

test('messages from two different peers map to two dedicated chats', async t => {
  const pages = [{ msgs: [message('401', '甲的消息', 'peer-alice'), message('402', '乙的消息', 'peer-bob')],
    get_updates_buf: 'consumed-8' }];
  const { tickets, sends, rows } = await setup(t, { pages });
  await until(() => sends.length === 2);
  assert.equal(tickets.length, 2);
  assert.equal(tickets[0].to_handle, 'orca_session_id:' + chatId);
  assert.equal(tickets[1].to_handle, 'orca_session_id:' + chat2Id);
  assert.deepEqual(sends.map(s => s.to).sort(), ['peer-alice', 'peer-bob']);
  const alice = sends.find(s => s.to === 'peer-alice');
  assert.equal(alice.text, '答复 1');
});

test('token expiry (ret -14) clears the binding and asks for a re-scan', async t => {
  const pages = [{ ret: -14 }];
  const { ui, host, rows, counters } = await setup(t, { pages });
  assert.equal(counters.handoffs, 0);
  await until(() => ui.doc.querySelector('#status').textContent.startsWith('连接失败'));
  assert.equal(await host.secrets.get('binding'), null);
  assert.ok(rows.every(r => r.event !== 'sent'));
});

test('cursor persists in storage:own after a processed batch', async t => {
  const pages = [{ msgs: [message('501', '游标测试')], get_updates_buf: 'cursor-buf-9' }];
  const { host, rows, tickets } = await setup(t, { pages });
  await until(() => rows.some(r => r.event === 'sent'));
  assert.equal(tickets.length, 1);
  const cursorKey = (await host.storage.keys()).find(k => k.startsWith('cursor.'));
  assert.ok(cursorKey, 'cursor key missing from storage');
  assert.equal(await host.storage.get(cursorKey), 'cursor-buf-9');
});

test('the session mapping lands in storage and the panel view', async t => {
  const pages = [{ msgs: [message('601', '面板映射')], get_updates_buf: 'consumed-10' }];
  const { host, ui, rows } = await setup(t, { pages });
  await until(() => rows.some(r => r.event === 'sent'));
  const chatKey = (await host.storage.keys()).find(k => k.startsWith('chat.'));
  assert.ok(chatKey && chatKey.startsWith('chat.'));
  assert.equal(await host.storage.get(chatKey), chatId);
  const state = await host.bridge.request('binding.state', {});
  assert.equal(state.phase, 'connected');
  assert.deepEqual(state.sessions, [{ peer: 'fixture-owner', chat: chatId }]);
  await until(() => ui.doc.querySelector('#sessions').childElementCount === 1);
});

test('article and cards on successive pages preserve order, context and deduplication', async t => {
  const article = message('301', 'https://mp.weixin.qq.com/s/fixture');
  const card = { ...message('302', ''), item_list: [{ type: 88, finderFeed: { desc: '海边' } }] };
  const opaque = { ...message('303', ''), item_list: [{ type: 77, mystery_item: { secret: 'hidden' } }] };
  const next = message('304', '[Channels] 风景 https://weixin.qq.com/sph/example?token=hidden');
  const pages = [{ msgs: [article, card], get_updates_buf: 'first' },
    { msgs: [card, opaque, opaque, next], get_updates_buf: 'second' }];
  const { host, sends, tickets, rows } = await setup(t, { pages });
  await until(() => rows.filter(r => r.event === 'sent').length === 4);
  assert.deepEqual(tickets.map(t => t.body), [article.item_list[0].text_item.text,
    '[视频号分享]\n海边', '[视频号分享]\n风景\nhttps://weixin.qq.com/sph/example']);
  assert.deepEqual(sends.map(s => s.context), [article, card, opaque, next].map(m => m.context_token));
  assert.match(sends[2].text, /改发文字链接/);
  assert.equal(await host.storage.get('cursor.' + JSON.parse(await host.secrets.get('binding')).epoch), 'second');
});
