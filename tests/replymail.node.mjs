// Reply-mail consumption tests: the bot answers a handoff by mail into the
// plugin's own mailbox (payload.requestId names the request), the bridge
// consumes it, merges multiple mails oldest first and sendmessage's the merged
// text to the WeChat peer. Also pins the busy-send retry, the redirected
// receipt (a chat coordinating a Run keeps the handoff out of the chat
// mailbox) and the done-but-silent grace in mail-only mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWorker, deactivate } from '../worker.mjs';
import { BotSession, CliError } from '../orca.mjs';
import { MAILBOX_KEY } from '../mailbox.mjs';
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
  const pages = [], parked = [], sends = [], submits = [], views = [], traces = [];
  let handoffs = 0, batches = 0, reads = 0;
  const tickets = [];
  // Per-test controls: the bot's turn state and the mails waiting in the
  // plugin's mailbox (newest first, like the real inbox).
  const control = { turn: 'done', mails: [], redirect: false, busyFirst: false, limitedHistory: false,
    chatInboxEmpty: false };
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
    // A missing flag answers undefined (args[0] would leak 'orchestration').
    const arg = n => { const at = args.indexOf(n); return at >= 0 ? args[at + 1] : undefined; };
    if (args[0] === 'bot') return { bots: [{ id: botId, name: 'Selected Bot' }] };
    if (args[1] === 'send') {
      if (control.busyFirst && handoffs === 0) {
        handoffs++;
        submits.push({ from: arg('--from'), delivery: arg('--delivery'), refused: true });
        throw new CliError('recipient_busy', 'refused busy');
      }
      handoffs++;
      submits.push({ from: arg('--from'), delivery: arg('--delivery'), refused: false });
      const chat = arg('--chat') === 'new' ? chatId : arg('--chat');
      const receipt = { id: 'msg_' + handoffs, from_handle: arg('--from'), sequence: handoffs,
        to_handle: control.redirect ? 'run:run_fixture' : 'orca_session_id:' + chat,
        subject: arg('--subject'), body, type: 'handoff' };
      tickets.push(receipt);
      return { message: receipt };
    }
    if (args[1] === 'inbox') {
      const terminal = arg('--terminal');
      if (terminal.startsWith('orca_session_id:')) {
        const chat = terminal.replace('orca_session_id:', '');
        return { messages: control.chatInboxEmpty ? [] :
          tickets.filter(r => r.to_handle === 'orca_session_id:' + chat).reverse() };
      }
      return { messages: control.mails };
    }
    assert.deepEqual(args.slice(0, 2), ['agent', 'read']);
    reads++;
    const entries = [];
    for (const [i, tk] of tickets.entries()) {
      if (tk.to_handle !== 'orca_session_id:' + chatId) continue;
      entries.push({ kind: 'message', role: 'user', text:
        '──── From: SOURCE (' + tk.from_handle + ') (' + tk.type + ') ────\nSubject: ' + tk.subject + '\n' + tk.body +
        '\n[Reply: orca orchestration reply --id ' + tk.id + ' --from orca_session_id:' + chatId + ' --body "..."]' });
      entries.push({ kind: 'message', role: 'assistant', text: '答复 ' + (i + 1) });
    }
    return { kind: 'chat', source: 'chat', orcaSessionId: chatId, state: control.turn,
      limited: control.limitedHistory, entries };
  };
  let current;
  const boot = async () => {
    current = await startWorker(host, { bot: new BotSession(cli), ilink: new ILink(transport),
      media: new Media({ transport: async () => new Response('missing', { status: 404 }) }),
      trace: row => traces.push(row), pause: (ms, signal) => sleep(4, undefined, { signal }) });
    host.bridge.on('binding.changed', v => views.push(v));
  };
  t.after(async () => { await deactivate(); });
  return { host, control, views, sends, submits, tickets, traces, boot, hostCalls, counters: {
    get handoffs() { return handoffs; }, get reads() { return reads; } },
    connect: async ({ restore = false } = {}) => {
      // A worker restarting with a stored binding reconnects on its own.
      if (!restore) await host.bridge.request('binding.start', { bot: botId });
      await until(() => views.at(-1)?.phase === 'connected');
      // The peer's mapped chat already exists, so the handoff names it.
      const account = JSON.parse(await host.secrets.get('binding'));
      await host.storage.set('chat.' + account.epoch + '.fixture-owner', chatId);
    },
    deliver: async raw => {
      const page = { msgs: [raw].flat(), get_updates_buf: 'consumed-' + (++batches) };
      const wake = parked.shift();
      if (wake) wake(page); else pages.push(page);
    } };
}

const mail = (id, requestId, body, sequence, chat = chatId) => ({ id, type: 'status',
  from_handle: 'orca_session_id:' + chat, to_handle: 'term_fixture', sequence, read: 0,
  payload: JSON.stringify({ requestId }), body });

async function connected(t) {
  const h = await harness(t);
  await h.boot();
  await h.connect();
  await until(() => h.hostCalls.some(c => c.method === 'terminal.create'));
  return h;
}

test('a redirected handoff is accepted and its reply mail is merged and sent to the peer', async t => {
  const { host, control, sends, submits, tickets, traces, connect, deliver } = await connected(t);
  control.redirect = true; // a chat coordinating a Run keeps the handoff out of the chat mailbox
  control.turn = 'working';
  await deliver(message('801', '真机图片问题'));
  await until(() => tickets.length === 1);
  assert.equal(tickets[0].to_handle, 'run:run_fixture');
  // Default queue delivery: the CLI only allows --delivery immediate with
  // --to dispatch:<id>, which a bot-targeted handoff can never be.
  assert.equal(submits.find(s => !s.refused).delivery, undefined);
  assert.equal(submits.find(s => !s.refused).from, (await host.storage.get(MAILBOX_KEY)).handle);
  // The bot answers by mail mid-turn; the bridge waits for the done gate.
  control.mails = [mail('msg_reply1', tickets[0].id, '图片已登记，要点如下', 535)];
  await until(() => traces.some(r => r.event === 'reply-mail'));
  control.turn = 'done';
  await until(() => sends.length === 1);
  assert.equal(sends[0].text, '图片已登记，要点如下');
  assert.equal(sends[0].to, 'fixture-owner');
  assert.equal(traces.some(r => r.event === 'refused'), false);
});

test('multiple reply mails merge oldest first once the turn settles', async t => {
  const { control, sends, tickets, traces, connect, deliver } = await connected(t);
  control.turn = 'working';
  await deliver(message('802', '两条回信合并'));
  await until(() => tickets.length === 1);
  // The inbox lists newest first: sequence 2 on top.
  control.mails = [mail('msg_b', tickets[0].id, '第二段', 2), mail('msg_a', tickets[0].id, '第一段', 1)];
  await until(() => traces.some(r => r.event === 'reply-mail'));
  control.turn = 'done';
  await until(() => sends.length === 1);
  assert.equal(sends[0].text, '第一段\n\n第二段');
});

test('NO_REPLY-only mails refuse without a sendmessage', async t => {
  const { control, sends, traces, tickets, connect, deliver } = await connected(t);
  control.redirect = true;
  await deliver(message('803', '不需要回复的消息'));
  await until(() => tickets.length === 1);
  control.mails = [mail('msg_nr', tickets[0].id, 'NO_REPLY', 9)];
  await until(() => traces.some(r => r.event === 'refused'));
  assert.equal(traces.find(r => r.event === 'refused').reason, 'no-visible-body');
  assert.equal(sends.length, 0);
});

test('a busy chat refusal is retried verbatim until the send lands', async t => {
  const { control, submits, tickets, traces, connect, deliver } = await connected(t);
  control.busyFirst = true;
  await deliver(message('804', '繁忙重试'));
  await until(() => tickets.length === 1);
  assert.equal(submits.length, 2);
  assert.equal(submits[0].refused, true);
  // Both attempts use the default queue delivery (no --delivery flag).
  assert.equal(submits[0].delivery, undefined);
  assert.equal(submits[1].delivery, undefined);
  assert.equal(submits[1].from, submits[0].from);
  assert.equal(traces.some(r => r.event === 'submit-busy'), true);
});

test('mail-only mode gives up after a done-but-silent grace and never sends', async t => {
  const { control, sends, traces, tickets, connect, deliver } = await connected(t);
  // No chat mailbox rows and a limited history: the boundary is unattributable.
  control.limitedHistory = true;
  await deliver(message('805', '长会话无边界'));
  await until(() => tickets.length === 1);
  assert.equal(control.redirect, false);
  // The turn stays done and no mail ever arrives: refuse, do not block forever.
  await until(() => traces.some(r => r.event === 'refused'), 30000);
  assert.equal(traces.find(r => r.event === 'refused').reason, 'mailbox-unanswered');
  assert.equal(sends.length, 0);
});

test('a worker restart mid-conversation resumes the observation and delivers the mail', async t => {
  const { host, control, sends, tickets, traces, boot, connect, deliver } = await harness(t);
  control.turn = 'working';
  await boot();
  await connect();
  await deliver(message('806', '重启前提交'));
  await until(() => tickets.length === 1);
  await until(() => traces.some(r => r.event === 'receipt'));
  // The worker dies before the bot answers; the record stays `observing`.
  await deactivate();
  const entryKeys = (await host.storage.keys()).filter(k => k.startsWith('request.'));
  const stuck = await host.storage.get(entryKeys[0]);
  assert.equal(stuck.stage, 'observing');
  assert.equal(stuck.outbox.peer, 'fixture-owner');
  assert.ok(stuck.outbox.context);
  // The answer lands in the mailbox while the worker is down; the restarted
  // worker resumes the record and delivers it.
  control.mails = [mail('msg_late', tickets[0].id, '重启后的迟到答复', 99)];
  control.turn = 'done';
  await boot();
  await connect({ restore: true });
  await until(() => sends.length === 1, 15000);
  assert.equal(sends[0].text, '重启后的迟到答复');
  const done = await host.storage.get(entryKeys[0]);
  assert.equal(done.stage, 'sent');
  // The claimed mails stay with the record (v0.2.3): the mailbox sweep needs
  // them to tell a ticket's claimed verdict from its late follow-ups.
  assert.deepEqual((done.replies || []).map(reply => reply.id), ['msg_late']);
  t.after(async () => { await deactivate(); });
});

test('pending reply blocks page commit, restart and replay share one observation', async t => {
  const h = await harness(t);
  h.control.turn = 'working';
  await h.boot();
  await h.connect();
  const cursor = 'cursor.' + JSON.parse(await h.host.secrets.get('binding')).epoch;
  const page = [message('201', 'https://mp.weixin.qq.com/s/example'),
    { ...message('202', ''), item_list: [{ type: 5, video_item: {} }] }];
  await h.deliver(page);
  await until(() => h.tickets.length === 1);
  h.control.mails = [mail('msg_wait', h.tickets[0].id, '文章回信', 99)];
  await until(() => h.traces.some(r => r.event === 'read' && r.mails === 1 && r.state === 'working'));
  assert.ok(!await h.host.storage.get(cursor));
  assert.equal(h.sends.length, 0);
  await deactivate();
  await h.deliver(page);
  await h.boot();
  await h.connect({ restore: true });
  await until(() => h.traces.filter(r => r.event === 'receipt').length >= 2);
  h.control.turn = 'done';
  await until(() => h.sends.length >= 2);
  assert.equal(h.sends[0].text, '文章回信');
  assert.match(h.sends[1].text, /视频文件/);
  assert.equal(h.tickets.length, 1);
  assert.equal(h.traces.filter(r => r.event === 'receipt').length, 2);
  assert.equal(await h.host.storage.get(cursor), 'consumed-2');
});

function explicitReply(ticket, id, sequence, body) {
  return { ...mail(id, ticket.id, body, sequence), to_handle: ticket.from_handle,
    thread_id: ticket.id, subject: 'Re: ' + ticket.subject,
    payload: JSON.stringify({ requestId: ticket.id, botAnswer: { from: 'bot', answers: body, next: '' } }) };
}

test('working redirected chat releases verified replies after quiet polls and unblocks the next card', async t => {
  const h = await connected(t);
  h.control.turn = 'working';
  h.control.redirect = true;
  await h.deliver([message('901', '文章'), { ...message('902', ''), item_list: [{ type: 90 }] }]);
  await until(() => h.tickets.length === 1);
  const ticket = h.tickets[0];
  const first = explicitReply(ticket, 'msg_first', 1, '第一段');
  h.control.mails = [{ ...first, to_handle: 'term_wrong' }, { ...first, thread_id: 'msg_wrong' },
    { ...first, subject: 'progress' }, { ...first, from_handle: 'orca_session_id:wrong' },
    { ...first, payload: JSON.stringify({ requestId: ticket.id }) }];
  await until(() => h.traces.filter(r => r.event === 'read').length >= 7);
  assert.equal(h.sends.length, 0);
  assert.ok(!h.traces.some(r => r.event === 'reply-mail'));
  h.control.mails = [first];
  await until(() => h.traces.some(r => r.event === 'reply-mail'));
  h.control.mails.unshift(explicitReply(ticket, 'msg_next', 2, '第二段'));
  await until(() => h.sends.length >= 2);
  assert.deepEqual(h.sends.map(s => s.context), ['fixture-route-901', 'fixture-route-902']);
  assert.equal(h.sends[0].text, '第一段\n\n第二段');
  assert.match(h.sends[1].text, /视频文件/);
  assert.equal(h.tickets.length, 1);
});

test('restart revalidates stored mail against full live metadata during a working turn', async t => {
  const h = await connected(t);
  h.control.turn = 'working';
  h.control.redirect = true;
  const raw = message('903', '文章');
  await h.deliver(raw);
  await until(() => h.tickets.length === 1);
  const full = explicitReply(h.tickets[0], 'msg_full', 7, '明确答复');
  h.control.mails = [mail(full.id, h.tickets[0].id, full.body, 7)];
  await until(() => h.traces.filter(r => r.mails === 1 && r.state === 'working').length >= 7);
  assert.equal(h.sends.length, 0);
  await deactivate();
  h.control.mails = [full];
  await h.deliver(raw);
  await h.boot();
  await h.connect({ restore: true });
  await until(() => h.sends.length === 1);
  await sleep(50);
  assert.deepEqual(h.sends.map(s => s.text), ['明确答复']);
  assert.equal(h.tickets.length, 1);
});
