// Panel-driven media download directory tests (v0.2.2): the panel shows the
// effective directory, client-side validation blocks relative paths before any
// request, worker rejections surface their concrete message, and a saved
// directory applies to subsequent downloads without a rescan or reconnect
// (QR login → save dir via the panel → next media message lands in it).
// Depends on jsdom; runs only through node --test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MEDIA_DIR_KEY } from '../binding.mjs';
import { DEFAULT_DOWNLOAD_DIR } from '../media.mjs';
import { BotSession } from '../orca.mjs';
import { ILink } from '../ilink.mjs';
import { startWorker, deactivate } from '../worker.mjs';
import { sidebar } from './dom.mjs';
import { aesKeyFixture, aborted, botId, chatId, confirmed, encryptForCdn, fakeJpeg, historyBuilder,
  hostStub, mediaMessage, response, until } from './helpers.mjs';

const source = 'plugin:wechat-bridge';

test('the panel shows the current directory and reports invalid input clearly', async t => {
  const host = hostStub();
  await startWorker(host, { ilink: new ILink(async () => { throw new Error('服务不应被访问'); }),
    bot: { bots: async () => [] }, pause: async () => {} });
  const ui = await sidebar(host.bridge);
  t.after(async () => { ui.close(); await deactivate(); });
  await until(() => ui.doc.querySelector('#download-dir').value.length > 0);
  assert.equal(ui.doc.querySelector('#download-dir').value, DEFAULT_DOWNLOAD_DIR);
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), null);

  // Relative input never reaches the worker.
  ui.doc.querySelector('#download-dir').value = 'relative/dir';
  ui.submit('media-dir');
  assert.match(ui.doc.querySelector('#media-dir-note').textContent, /绝对路径/);
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), null);

  // A worker-side rejection (parent path is a file) surfaces its concrete message.
  const blocked = join(await mkdtemp(join(tmpdir(), 'wechat-bridge-dir-')), 'file');
  await writeFile(blocked, 'x', { mode: 0o600 });
  ui.doc.querySelector('#download-dir').value = join(blocked, 'sub');
  ui.submit('media-dir');
  await until(() => ui.doc.querySelector('#media-dir-note').textContent.includes('保存失败'));
  assert.match(ui.doc.querySelector('#media-dir-note').textContent, /无法创建或不可写/);
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), null);

  // A valid directory saves, echoes back and persists.
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-dir-'));
  ui.doc.querySelector('#download-dir').value = dir;
  ui.submit('media-dir');
  await until(() => ui.doc.querySelector('#media-dir-note').textContent.startsWith('已保存'));
  assert.equal(ui.doc.querySelector('#download-dir').value, dir);
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), dir);
  assert.equal((await host.bridge.request('binding.mediaDir', {})).dir, dir);
});

test('a saved directory applies to subsequent downloads without a rescan or reconnect', async t => {
  const host = hostStub();
  const rows = [], polls = [], updates = [], sends = [], submits = [], tickets = [];
  let handoffs = 0;
  const img = aesKeyFixture();
  const cdn = { ['enc-dir-901']: { keyHex: img.keyHex, plain: fakeJpeg } };
  const transport = async (url, opts) => {
    const endpoint = url.pathname.split('/').pop();
    if (endpoint === 'get_bot_qrcode') return response({ qrcode: 'opaque', qrcode_img_content: 'fixture-link' });
    if (endpoint === 'get_qrcode_status') {
      return new Promise(resolve => polls.push(data => resolve(response(data))));
    }
    if (endpoint === 'download') {
      const entry = cdn[url.searchParams.get('encrypted_query_param')];
      return entry ? new Response(encryptForCdn(entry.plain, entry.keyHex), { status: 200 })
        : new Response('missing', { status: 404 });
    }
    if (endpoint === 'getupdates') {
      assert.equal(opts.headers.Authorization, 'Bearer ' + confirmed.bot_token);
      // Park abortably so a deactivated worker's receive loop can settle.
      return Promise.race([
        new Promise(resolve => updates.push(page => resolve(response(page)))),
        aborted(opts.signal),
      ]);
    }
    assert.equal(endpoint, 'sendmessage');
    const msg = JSON.parse(opts.body).msg;
    sends.push({ to: msg.to_user_id, text: msg.item_list[0].text_item.text });
    return response({ ret: 0 });
  };
  const history = historyBuilder();
  const cli = async (args, body) => {
    const arg = n => args[args.indexOf(n) + 1];
    if (args[0] === 'bot') return { bots: [{ id: botId, name: 'Selected Bot' }] };
    if (args[1] === 'send') {
      handoffs++;
      submits.push({ from: arg('--from'), to: arg('--to'), chat: arg('--chat'), type: arg('--type') });
      const receipt = { id: 'msg_' + handoffs, from_handle: source, to_handle: 'orca_session_id:' + chatId,
        subject: arg('--subject'), body, type: 'handoff', sequence: handoffs };
      tickets.push(receipt);
      return { message: receipt };
    }
    if (args[1] === 'inbox') {
      const chat = arg('--terminal').replace('orca_session_id:', '');
      return { messages: tickets.filter(r => r.to_handle === 'orca_session_id:' + chat).reverse() };
    }
    const chat = args[2].replace('orca_session_id:', '');
    return history(chat, Number(arg('--limit')), { tickets });
  };
  await startWorker(host, { bot: new BotSession(cli), ilink: new ILink(transport),
    trace: row => rows.push(row), pause: (ms, signal) => sleep(5, undefined, { signal }) });
  const ui = await sidebar(host.bridge);
  t.after(async () => { ui.close(); await deactivate(); });
  await until(() => !ui.doc.querySelector('#start').disabled);
  ui.submit('bind');
  await until(() => polls.length);
  polls[0](confirmed);
  await until(() => ui.doc.querySelector('#status').textContent.startsWith('已连接'));
  await until(() => updates.length); // the receive loop is parked on its first long poll

  // Save a fresh directory through the panel while connected.
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-e2e-'));
  ui.doc.querySelector('#download-dir').value = dir;
  ui.submit('media-dir');
  await until(() => ui.doc.querySelector('#media-dir-note').textContent.startsWith('已保存'));
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), dir);

  // The next media message downloads into the new directory: no rescan,
  // reconnect or reinstall in between.
  updates[0]({ msgs: [mediaMessage('901', [{ type: 2, param: 'enc-dir-901', aesKey: img.keyB64 }])],
    get_updates_buf: 'consumed-dir-1' });
  await until(() => rows.some(r => r.event === 'sent'));
  const line = tickets[0].body.split('\n').find(l => l.startsWith('[图片] '));
  const path = line.slice('[图片] '.length);
  assert.ok(path.startsWith(dir + '/'), '下载应落入新配置的目录：' + path);
  assert.ok(path.endsWith('.jpg'));
  assert.deepEqual(await readFile(path), fakeJpeg);
  assert.equal(sends[0].text, '答复 1');
});
