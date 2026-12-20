// Shared connected-bridge harness for the mailbox-reconciliation suites:
// a worker with the reply mailbox wired, a mock CLI/inbox and short mailbox
// watch ticks so reconciliation sweeps run in tests. Node-only (real timers).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWorker, deactivate } from '../worker.mjs';
import { BotSession, CliError } from '../orca.mjs';
import { MAIL_PENDING_KEY } from '../delivery.mjs';
import { ILink } from '../ilink.mjs';
import { Media } from '../media.mjs';
import { aborted, botId, chatId, confirmed, hostStub, message, response, until } from './helpers.mjs';

async function harness(t) {
  const terminals = new Map();
  const hostCalls = [];
  const call = async (method, params) => {
    hostCalls.push({ method, params });
    if (method === 'workspace.list') {
      return { workspaces: [{ id: 'folder:fixture', kind: 'folder', name: 'Home', path: '/fixture', hostId: 'local' }] };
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
  const host = hostStub({ call });
  const pages = [], parked = [], sends = [], views = [], traces = [];
  let handoffs = 0, batches = 0;
  const tickets = [];
  const control = { turn: 'done', mails: [] };
  const transport = async (url, opts) => {
    const endpoint = url.pathname.split('/').pop();
    if (endpoint === 'get_bot_qrcode') return response({ qrcode: 'opaque', qrcode_img_content: 'fixture-link' });
    if (endpoint === 'get_qrcode_status') return response(confirmed);
    if (endpoint === 'getupdates') {
      if (pages.length) return response(pages.shift());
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
    sends.push({ to: msg.to_user_id, text: msg.item_list[0].text_item.text, context: msg.context_token });
    return response({ ret: 0 });
  };
  const cli = async (args, body) => {
    const arg = n => { const at = args.indexOf(n); return at >= 0 ? args[at + 1] : undefined; };
    if (args[0] === 'bot') return { bots: [{ id: botId, name: 'Selected Bot' }] };
    if (args[1] === 'send') {
      handoffs++;
      const chat = arg('--chat') === 'new' ? chatId : arg('--chat');
      const receipt = { id: 'msg_' + handoffs, from_handle: arg('--from'), sequence: handoffs,
        to_handle: 'orca_session_id:' + chat, subject: arg('--subject'), body, type: 'handoff' };
      tickets.push(receipt);
      return { message: receipt };
    }
    if (args[1] === 'inbox') {
      const terminal = arg('--terminal');
      if (terminal.startsWith('orca_session_id:')) {
        const chat = terminal.replace('orca_session_id:', '');
        return { messages: tickets.filter(r => r.to_handle === 'orca_session_id:' + chat).reverse() };
      }
      return { messages: control.mails };
    }
    assert.deepEqual(args.slice(0, 2), ['agent', 'read']);
    const entries = [];
    for (const [i, tk] of tickets.entries()) {
      if (tk.to_handle !== 'orca_session_id:' + chatId) continue;
      entries.push({ kind: 'message', role: 'user', text:
        '──── From: SOURCE (' + tk.from_handle + ') (' + tk.type + ') ────\nSubject: ' + tk.subject + '\n' + tk.body +
        '\n[Reply: orca orchestration reply --id ' + tk.id + ' --from orca_session_id:' + chatId + ' --body "..."]' });
      entries.push({ kind: 'message', role: 'assistant', text: '答复 ' + (i + 1) });
    }
    if (control.intervening && tickets.length) entries.push({ kind: 'message', role: 'user', text: 'other handoff' });
    return { kind: 'chat', source: 'chat', orcaSessionId: chatId, state: control.turn,
      limited: false, entries };
  };
  let current;
  const boot = async () => {
    current = await startWorker(host, { bot: new BotSession(cli), ilink: new ILink(transport),
      media: new Media({ transport: async () => new Response('missing', { status: 404 }) }),
      trace: row => traces.push(row), pause: (ms, signal) => sleep(4, undefined, { signal }),
      mailboxWatchMs: 50 });
    host.bridge.on('binding.changed', v => views.push(v));
  };
  t.after(async () => { await deactivate(); });
  const pendingStored = async () => host.storage.get(MAIL_PENDING_KEY);
  return { host, control, views, sends, tickets, traces, pendingStored, boot, hostCalls,
    connect: async ({ restore = false } = {}) => {
      if (!restore) await host.bridge.request('binding.start', { bot: botId });
      await until(() => views.at(-1)?.phase === 'connected');
      const account = JSON.parse(await host.secrets.get('binding'));
      await host.storage.set('chat.' + account.epoch + '.fixture-owner', chatId);
    },
    deliver: async raw => {
      const page = { msgs: [raw], get_updates_buf: 'consumed-' + (++batches) };
      const wake = parked.shift();
      if (wake) wake(page); else pages.push(page);
    } };
}

const mail = (id, requestId, body, sequence, chat = chatId) => ({ id, type: 'status',
  from_handle: 'orca_session_id:' + chat, to_handle: 'term_fixture', sequence, read: 0,
  payload: JSON.stringify({ requestId }), body, created_at: new Date().toISOString() });


export { harness, mail };
