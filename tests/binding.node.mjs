// Panel-driven binding tests: QR (rendered locally as SVG), PIN challenge,
// expiry, confirmation and disconnect. Adapted from
// loqiu/Orca-WeChat-Bridge tests/binding.node.mjs (MIT).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWorker, deactivate } from '../worker.mjs';
import { ILink } from '../ilink.mjs';
import { sidebar } from './dom.mjs';
import { aborted, botId, confirmed, hostStub, response, until } from './helpers.mjs';

async function setup(t, { pages = [] } = {}) {
  const host = hostStub();
  const polls = [], renders = [];
  host.bridge.on('binding.changed', s => renders.push(s));
  const transport = async (url, opts) => {
    const endpoint = url.pathname.split('/').pop();
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers['iLink-App-Id'], 'bot');
    if (endpoint === 'get_bot_qrcode') {
      assert.equal(opts.method, 'POST');
      assert.equal(url.searchParams.get('bot_type'), '3');
      assert.equal(opts.headers.Authorization, undefined);
      assert.deepEqual(JSON.parse(opts.body), { local_token_list: [] });
      return response({ qrcode: 'ticket-1', qrcode_img_content: 'fixture-scan-payload' });
    }
    if (endpoint === 'get_qrcode_status') {
      assert.equal(opts.method, 'GET');
      assert.equal(opts.headers.AuthorizationType, undefined);
      return new Promise(resolve => polls.push({ url, answer: data => resolve(response(data)) }));
    }
    assert.equal(endpoint, 'getupdates');
    const page = pages.shift();
    if (!page) return aborted(opts.signal); // park the long poll, abortably
    return response(page);
  };
  await startWorker(host, { ilink: new ILink(transport),
    bot: { bots: async () => [{ id: botId, name: 'Test Bot' }] },
    pause: (ms, signal) => sleep(5, undefined, { signal }) });
  const ui = await sidebar(host.bridge);
  t.after(async () => { ui.close(); await deactivate(); });
  await until(() => !ui.doc.querySelector('#start').disabled);
  ui.submit('bind');
  await until(() => polls.length);
  return { ui, host, polls, pages, renders };
}

test('sidebar QR renders locally as SVG, PIN challenge verifies, then connects', async t => {
  const { ui, host, polls, renders } = await setup(t);
  polls[0].answer({ ...confirmed, status: 'confirmed_but_need_verifycode' });
  await until(() => !ui.doc.querySelector('#verify').hidden);
  const src = ui.doc.querySelector('#code').src;
  assert.match(src, /^data:image\/svg\+xml;base64,/);
  assert.ok(Buffer.from(src.split(',')[1], 'base64').toString('utf8').includes('<svg'));
  assert.equal(host.secrets.map.size, 0);
  const generation = (await host.bridge.request('binding.state', {})).generation;
  // Non-numeric input never reaches the service.
  await assert.rejects(() => host.bridge.request('binding.pin', { generation, pin: 'abcd' }));
  assert.equal(polls.length, 1);
  for (const [offset, digits, status] of [[1, '0000', 'need_verifycode'], [2, '1234', 'scaned']]) {
    ui.doc.querySelector('#digits').value = digits;
    ui.submit('verify');
    await until(() => polls[offset]);
    assert.equal(polls[offset].url.searchParams.get('verify_code'), digits);
    polls[offset].answer({ status });
    if (status === 'need_verifycode') {
      // Wait for the pin-phase render before submitting the next code, or the
      // panel would still show the verifying state and swallow the submit.
      await until(() => !ui.doc.querySelector('#verify').hidden);
    }
  }
  await until(() => polls[3]);
  assert.equal(polls[3].url.searchParams.has('verify_code'), false);
  polls[3].answer(confirmed);
  await until(() => ui.doc.querySelector('#status').textContent.startsWith('已连接'));
  assert.equal(ui.doc.querySelector('#code').hidden, true);
  assert.equal(JSON.parse(await host.secrets.get('binding')).bot, botId);
  // The panel views must never carry the bot token.
  assert.ok(renders.every(s => !JSON.stringify(s).includes('fixture-secret')));
});

test('an expired QR leaves the binding empty and offers a refresh', async t => {
  const { ui, host, polls } = await setup(t);
  polls[0].answer({ status: 'expired' });
  await until(() => ui.doc.querySelector('#status').textContent.includes('失效'));
  assert.equal(host.secrets.map.size, 0);
  // Refreshing restarts the login with a new poll.
  ui.submit('bind');
  await until(() => polls[1]);
  assert.equal(polls[1].url.searchParams.get('qrcode'), 'ticket-1');
});

test('disconnect revokes the secret, drops the cursor and survives a worker restart', async t => {
  const { ui, host, polls } = await setup(t);
  polls[0].answer(confirmed);
  await until(() => ui.doc.querySelector('#status').textContent.startsWith('已连接'));
  const generation = (await host.bridge.request('binding.state', {})).generation;
  // Simulate the loop having advanced the cursor once.
  await host.storage.set('cursor.' + generation, 'buf-1');
  const state = await host.bridge.request('binding.disconnect', { generation });
  assert.equal(state.phase, 'disconnected');
  assert.deepEqual(JSON.parse(await host.secrets.get('binding')), { disconnected: generation });
  assert.equal(await host.storage.get('cursor.' + generation), null);
  // A restarted worker restores the disconnected state without touching WeChat.
  await deactivate();
  await startWorker(host, { ilink: new ILink(async () => { throw new Error('服务不应被访问'); }),
    bot: { bots: async () => [] }, pause: async () => {} });
  assert.equal((await host.bridge.request('binding.state', {})).phase, 'disconnected');
  assert.ok(ui.doc.querySelector('#status').textContent.includes('断开'));
});

test('an idle worker exposes the idle state without touching secrets', async t => {
  const host = hostStub();
  await startWorker(host, { ilink: new ILink(async () => { throw new Error('服务不应被访问'); }),
    bot: { bots: async () => [] }, pause: async () => {} });
  assert.deepEqual(await host.bridge.request('binding.state', {}), { phase: 'idle' });
  assert.deepEqual(await host.bridge.request('binding.bots', {}), []);
  await deactivate();
});
