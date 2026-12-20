// Reply-mailbox tests: the plugin's own background terminal is the handoff
// sender, so the bot's `orchestration reply` routes back to a live pane the
// plugin owns. Covers acquisition at connect time, re-adoption after a worker
// restart, recreation after the pane dies, the degraded fallback when the host
// refuses the calls, and per-ticket attribution when the handle changed. The
// no-mailbox fallback (every handoff from the legacy plugin: handle) is pinned
// by the pipeline suite, whose host has no host.call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWorker, deactivate } from '../worker.mjs';
import { BotSession } from '../orca.mjs';
import { MAILBOX_KEY } from '../mailbox.mjs';
import { ILink } from '../ilink.mjs';
import { Media } from '../media.mjs';
import { aborted, botId, chatId, chat2Id, confirmed, hostStub, historyBuilder, message,
  response, until } from './helpers.mjs';

function terminalHost({ broken = false } = {}) {
  const terminals = new Map(); // handle → workspaceId
  const calls = [];
  const call = async (method, params) => {
    calls.push({ method, params });
    if (broken && method !== 'workspace.list') throw new Error('主机调用被拒');
    if (method === 'workspace.list') {
      return { workspaces: [{ id: 'folder:fixture', kind: 'folder', name: 'Home', path: '/fixture', hostId: 'local' },
        { id: 'remote:x', kind: 'worktree', name: 'SSH', path: '/x', hostId: 'ssh:elsewhere' }] };
    }
    if (method === 'terminal.create') {
      const handle = 'term_' + randomUUID();
      terminals.set(handle, params.workspaceId);
      return { terminalId: handle };
    }
    assert.equal(method, 'terminal.list');
    return { terminals: [...terminals].filter(([, ws]) => ws === params.workspaceId)
      .map(([id]) => ({ id })), truncated: false };
  };
  return { call, calls, terminals };
}

// One shared harness: immediate QR confirmation, a wakeable getupdates long
// poll, and a mock CLI whose receipts echo the actual --from handle. boot()
// starts a fresh worker on the same host and mocks, so a test can restart it.
async function harness({ broken } = {}) {
  const th = terminalHost({ broken });
  const host = hostStub({ call: th.call });
  const pages = [], parked = [], sends = [], submits = [], views = [];
  let handoffs = 0, batches = 0;
  const tickets = [];
  const transport = async (url, opts) => {
    const endpoint = url.pathname.split('/').pop();
    if (endpoint === 'get_bot_qrcode') return response({ qrcode: 'opaque', qrcode_img_content: 'fixture-link' });
    if (endpoint === 'get_qrcode_status') return response(confirmed);
    assert.equal(opts.headers.Authorization, 'Bearer ' + confirmed.bot_token);
    if (endpoint === 'getupdates') {
      if (pages.length) return response(pages.shift());
      // Park the long poll, abortably, like the production loop expects; a
      // parked poll that dies with its worker must leave the queue, or the
      // next deliver would wake a dead poll after a restart.
      return new Promise((resolve, reject) => {
        const waiter = page => resolve(response(page));
        parked.push(waiter);
        aborted(opts.signal).catch(reason => {
          const at = parked.indexOf(waiter);
          if (at >= 0) parked.splice(at, 1);
          reject(reason);
        });
      });
    }
    assert.equal(endpoint, 'sendmessage');
    const msg = JSON.parse(opts.body).msg;
    sends.push({ to: msg.to_user_id, text: msg.item_list[0].text_item.text });
    return response({ ret: 0 });
  };
  const cli = async (args, body) => {
    const arg = n => args[args.indexOf(n) + 1];
    if (args[0] === 'bot') return { bots: [{ id: botId, name: 'Selected Bot' }] };
    if (args[1] === 'send') {
      handoffs++;
      submits.push({ from: arg('--from'), to: arg('--to'), chat: arg('--chat'), type: arg('--type') });
      const chat = arg('--chat') === 'new' ? (handoffs === 1 ? chatId : chat2Id) : arg('--chat');
      const receipt = { id: 'msg_' + handoffs, from_handle: arg('--from'), to_handle: 'orca_session_id:' + chat,
        subject: arg('--subject'), body, type: 'handoff', sequence: handoffs };
      tickets.push(receipt);
      return { message: receipt };
    }
    if (args[1] === 'inbox') {
      const chat = arg('--terminal').replace('orca_session_id:', '');
      return { messages: tickets.filter(r => r.to_handle === 'orca_session_id:' + chat).reverse() };
    }
    assert.deepEqual(args.slice(0, 2), ['agent', 'read']);
    return history(args[2].replace('orca_session_id:', ''), Number(arg('--limit')), { tickets });
  };
  const history = historyBuilder();
  const boot = async () => {
    await startWorker(host, { bot: new BotSession(cli), ilink: new ILink(transport),
      media: new Media({ transport: async () => new Response('missing', { status: 404 }) }),
      pause: (ms, signal) => sleep(5, undefined, { signal }) });
    host.bridge.on('binding.changed', v => views.push(v));
  };
  const connect = async ({ restore = false } = {}) => {
    // A worker restarting with a stored binding reconnects on its own.
    if (!restore) await host.bridge.request('binding.start', { bot: botId });
    await until(() => views.at(-1)?.phase === 'connected');
  };
  const deliver = async raw => {
    const page = { msgs: [raw], get_updates_buf: 'consumed-' + (++batches) };
    const wake = parked.shift();
    // The parked poll wraps its page in a Response itself; queue for the next poll otherwise.
    if (wake) wake(page); else pages.push(page);
  };
  return { host, th, views, sends, submits, tickets, boot, connect, deliver };
}

async function stop() { await deactivate(); }

test('the reply mailbox terminal is acquired at connect time and reused after restart', async t => {
  const { host, th, submits, sends, connect, deliver, boot } = await harness();
  t.after(stop);
  await boot();
  await connect();
  await until(() => th.calls.some(c => c.method === 'terminal.create'));
  const mailbox = await host.storage.get(MAILBOX_KEY);
  assert.match(mailbox.handle, /^term_/);
  assert.equal(mailbox.workspaceId, 'folder:fixture'); // the SSH workspace is never picked
  await deliver(message('701', '邮箱投递'));
  await until(() => sends.length === 1);
  assert.equal(submits[0].from, mailbox.handle); // handoff sent from the live pane's handle
  assert.equal(sends[0].text, '答复 1');
  // A restarted worker re-adopts the recorded handle instead of opening a new pane.
  await stop();
  await boot();
  await connect({ restore: true });
  await until(() => th.calls.filter(c => c.method === 'terminal.create').length === 1);
  await deliver(message('702', '重启后续传'));
  await until(() => sends.length === 2);
  assert.equal(submits[1].from, mailbox.handle);
  assert.equal(sends[1].text, '答复 2');
  t.after(stop);
});

test('a dead mailbox pane is replaced before the next handoff, tickets keep their own source', async t => {
  const { host, th, submits, tickets, sends, connect, deliver, boot } = await harness();
  t.after(stop);
  await boot();
  await connect();
  await deliver(message('711', '第一条'));
  await until(() => sends.length === 1);
  const first = submits[0].from;
  // The user closes the pane: the recorded handle is no longer listed as live.
  th.terminals.clear();
  await deliver(message('712', '第二条'));
  await until(() => sends.length === 2);
  const second = submits[1].from;
  assert.notEqual(second, first);
  assert.match(second, /^term_/);
  assert.equal((await host.storage.get(MAILBOX_KEY)).handle, second);
  // Each ticket still attributes against the handle it was actually sent from.
  assert.equal(tickets[0].from_handle, first);
  assert.equal(tickets[1].from_handle, second);
  assert.deepEqual(sends.map(s => s.text), ['答复 1', '答复 2']);
});

test('a host that refuses the mailbox calls falls back to the legacy handoff sender', async t => {
  const { host, th, submits, sends, connect, deliver, boot } = await harness({ broken: true });
  t.after(stop);
  await boot();
  await connect();
  await until(() => th.calls.some(c => c.method === 'terminal.create'));
  assert.equal(await host.storage.get(MAILBOX_KEY), null);
  await deliver(message('721', '降级路径'));
  await until(() => sends.length === 1);
  assert.equal(submits[0].from, 'plugin:wechat-bridge');
  assert.equal(sends[0].text, '答复 1');
});

test('observation follows the ticket source, not the worker current handle', async t => {
  const receipt = { id: 'msg_old', from_handle: 'term_old', to_handle: 'orca_session_id:' + chatId,
    subject: '微信 · m', body: '问题', type: 'handoff', sequence: 3 };
  const entries = [{ kind: 'message', role: 'user', text:
      '──── From: TERM_OLD (term_old) (handoff) ────\nSubject: 微信 · m\n问题\n' +
      '[Reply: orca orchestration reply --id msg_old --from orca_session_id:' + chatId + ' --body "..."]' },
    { kind: 'message', role: 'assistant', text: '答复' }];
  const h = { kind: 'chat', source: 'chat', orcaSessionId: chatId, state: 'done', limited: false, entries };
  const bot = new BotSession(async () => ({ messages: [receipt] }), 'plugin:wechat-bridge');
  bot.history = async () => h;
  const ticket = { bot: botId, chat: chatId, request: 'msg_old', subject: '微信 · m',
    baseline: { previous: null }, source: 'term_old' };
  const result = await bot.observe(ticket, '问题', 40);
  assert.equal(result.reason, 'complete');
  assert.equal(result.body, '答复');
  // Without a ticket source the worker handle decides, as before the fix.
  const legacy = await bot.observe({ ...ticket, source: undefined }, '问题', 40);
  assert.equal(legacy.reason, 'unattributed');
});
