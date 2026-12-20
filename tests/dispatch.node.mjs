// Dispatch retry-queue tests (v2 hardening): a handoff the CLI definitely
// refused is retried with exponential backoff and parks as `dispatch-failed`
// after three attempts; an outcome the CLI could not decide parks at once as
// `dispatch-unknown` (a verbatim auto-retry could deliver twice). Parked
// entries keep body summary, routing and timestamps, surface in the panel's
// unknown list, drive the status bar item and can be redelivered by hand.
// Also covers the send-unknown replay, legacy stub refusal, mid-backoff
// crash resume and the mailbox keep-alive watch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startWorker, deactivate } from '../worker.mjs';
import { BotSession, CliError, hash } from '../orca.mjs';
import { MAILBOX_KEY } from '../mailbox.mjs';
import { ILink } from '../ilink.mjs';
import { Media } from '../media.mjs';
import { sidebar } from './dom.mjs';
import { aborted, botId, chatId, confirmed, historyBuilder, hostStub, message, response, until } from './helpers.mjs';

const fast = (ms, signal) => sleep(4, undefined, { signal });

// Records every host call (terminal + status bar) like the real gateway would.
function hostGateway() {
  const terminals = new Map(); // handle → workspaceId
  const calls = [];
  const call = async (method, params) => {
    calls.push({ method, params });
    if (method === 'workspace.list') {
      return { workspaces: [{ id: 'folder:fixture', kind: 'folder', name: 'Home', path: '/fixture', hostId: 'local' }] };
    }
    if (method === 'terminal.create') {
      const handle = 'term_' + randomUUID();
      terminals.set(handle, params.workspaceId);
      return { terminalId: handle };
    }
    if (method === 'terminal.list') {
      return { terminals: [...terminals].filter(([, ws]) => ws === params.workspaceId)
        .map(([id]) => ({ id })), truncated: false };
    }
    if (method === 'statusBar.update') return { ok: true };
    throw new Error('unexpected host call: ' + method);
  };
  return { call, calls, terminals };
}

// One shared harness: immediate QR confirmation, a wakeable getupdates long
// poll, a mock CLI with per-test failure controls, and a host gateway that
// records status bar updates. boot() restarts a worker over the same mocks.
async function harness(t, { mailboxWatchMs = 20000, pause = fast } = {}) {
  const gateway = hostGateway();
  const host = hostStub({ call: gateway.call });
  const pages = [], parked = [], sends = [], submits = [], views = [], traces = [], logs = [];
  let batches = 0, handoffs = 0;
  const tickets = [];
  const control = { failSends: 0, failUnknown: 0, sendFails: 0, turn: 'done', mails: [] };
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
    if (control.sendFails > 0) {
      control.sendFails--;
      throw new Error('微信服务请求失败');
    }
    const msg = JSON.parse(opts.body).msg;
    sends.push({ to: msg.to_user_id, text: msg.item_list[0].text_item.text, context: msg.context_token });
    return response({ ret: 0 });
  };
  const cli = async (args, body) => {
    const arg = n => args[args.indexOf(n) + 1];
    if (args[0] === 'bot') return { bots: [{ id: botId, name: 'Selected Bot' }] };
    if (args[1] === 'send') {
      submits.push({ from: arg('--from'), to: arg('--to'), chat: arg('--chat'), type: arg('--type') });
      if (control.failUnknown > 0) {
        control.failUnknown--;
        throw new Error('本机 Orca CLI 超时未完成请求（结果未知）');
      }
      if (control.failSends > 0) {
        control.failSends--;
        throw new CliError('invalid_request', 'refused by server');
      }
      const chat = arg('--chat') === 'new' ? chatId : arg('--chat');
      const receipt = { id: 'msg_' + (++handoffs), from_handle: arg('--from'),
        to_handle: 'orca_session_id:' + chat, subject: arg('--subject'), body, type: 'handoff',
        sequence: handoffs };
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
    const chat = args[2].replace('orca_session_id:', '');
    return history(chat, Number(arg('--limit')), { tickets });
  };
  const history = historyBuilder();
  const boot = async (pauseOverride) => {
    await startWorker(host, { bot: new BotSession(cli), ilink: new ILink(transport),
      media: new Media({ transport: async () => new Response('missing', { status: 404 }) }),
      trace: row => traces.push(row), pause: pauseOverride || pause, mailboxWatchMs });
    host.log = line => logs.push(line);
    host.bridge.on('binding.changed', v => views.push(v));
  };
  t.after(async () => { await deactivate(); });
  return { host, gateway, control, views, sends, submits, tickets, traces, logs, boot,
    connect: async ({ restore = false } = {}) => {
      if (!restore) await host.bridge.request('binding.start', { bot: botId });
      await until(() => views.at(-1)?.phase === 'connected');
      await until(() => gateway.calls.some(c => c.method === 'terminal.create'));
    },
    deliver: async raw => {
      const page = { msgs: [raw], get_updates_buf: 'consumed-' + (++batches) };
      const wake = parked.shift();
      if (wake) wake(page); else pages.push(page);
    },
    requestKeys: async () => (await host.storage.keys()).filter(k => k.startsWith('request.')).sort(),
    statusBar: () => gateway.calls.filter(c => c.method === 'statusBar.update').map(c => c.params) };
}

test('a definite CLI refusal is retried with backoff and lands on a later attempt', async t => {
  const { host, control, sends, submits, traces, boot, connect, deliver, requestKeys } = await harness(t);
  control.failSends = 1; // attempt 1 refused, attempt 2 lands
  await boot();
  await connect();
  await deliver(message('901', '先失败后成功'));
  await until(() => sends.length === 1);
  assert.equal(submits.length, 2); // one refusal + one success
  assert.equal(traces.filter(r => r.event === 'dispatch-failed').length, 1);
  assert.equal(traces.find(r => r.event === 'dispatch-failed').attempts, 1);
  assert.equal(sends[0].text, '答复 1');
  const [entryKey] = await requestKeys();
  assert.equal((await host.storage.get(entryKey)).stage, 'sent');
  // The parked entry flashed into the view at the first failure and cleared
  // once the retry landed.
  assert.deepEqual((await host.bridge.request('binding.state', {})).unknown, []);
});

test('three definite refusals park the request for the panel with full context', async t => {
  const { host, control, sends, submits, traces, logs, boot, connect, deliver, requestKeys, statusBar } = await harness(t);
  control.failSends = Infinity;
  await boot();
  await connect();
  await deliver(message('902', '三条都失败'));
  await until(() => traces.filter(r => r.event === 'dispatch-failed').length === 3);
  assert.equal(submits.length, 3); // the auto-retry budget is exactly three
  assert.equal(sends.length, 0);
  const [entryKey] = await requestKeys();
  const parked = await host.storage.get(entryKey);
  assert.equal(parked.stage, 'dispatch-failed');
  assert.equal(parked.attempts, 3);
  assert.ok(parked.error.includes('invalid_request'));
  assert.ok(parked.error.includes('refused by server'));
  assert.equal(parked.summary, '三条都失败');
  assert.equal(parked.body, '三条都失败');
  assert.equal(parked.outbox.peer, 'fixture-owner');
  assert.equal(parked.outbox.context, 'fixture-route-902');
  assert.ok(Number.isFinite(parked.createdAt) && parked.updatedAt >= parked.createdAt);
  // The failure is logged for `orca plugin logs` with the CLI error verbatim.
  assert.ok(logs.some(l => l.includes('派发失败') && l.includes('refused by server')));
  // The panel list and the status bar item both surface it.
  const state = await host.bridge.request('binding.state', {});
  assert.deepEqual(state.unknown.map(u => u.stage), ['dispatch-failed']);
  assert.equal(state.unknown[0].summary, '三条都失败');
  assert.ok(statusBar().some(p => p.tone === 'warning' && p.text.includes('待处理')));
  assert.ok(statusBar().every(p => p.id === 'wechat-status'));
  // The cursor advanced past the parked message: no silent re-processing.
  const account = JSON.parse(await host.secrets.get('binding'));
  assert.equal(await host.storage.get('cursor.' + account.epoch), 'consumed-1');
  await deliver(message('902', '三条都失败')); // WeChat replay of the same page
  await until(() => traces.some(r => r.event === 'duplicate'));
  assert.equal(submits.length, 3);
});

test('an unknown CLI outcome parks immediately without an automatic retry', async t => {
  const { host, control, submits, traces, logs, boot, connect, deliver, requestKeys } = await harness(t);
  control.failUnknown = 1; // no CLI verdict: might already be delivered
  await boot();
  await connect();
  await deliver(message('903', '超时的一次'));
  await until(() => traces.some(r => r.event === 'dispatch-unknown'));
  assert.equal(submits.length, 1); // never retried verbatim automatically
  assert.ok(traces.find(r => r.event === 'dispatch-unknown').error.includes('超时'));
  const [entryKey] = await requestKeys();
  const parked = await host.storage.get(entryKey);
  assert.equal(parked.stage, 'dispatch-unknown');
  assert.equal(parked.attempts, 1);
  assert.ok(parked.error.includes('超时'));
  assert.equal(parked.summary, '超时的一次');
  assert.ok(logs.some(l => l.includes('派发结果未知') && l.includes('超时')));
  assert.equal((await host.bridge.request('binding.state', {})).unknown[0].stage, 'dispatch-unknown');
});

test('redeliver replays a parked handoff and completes the round trip', async t => {
  const { host, control, sends, submits, tickets, boot, connect, deliver, requestKeys } = await harness(t);
  control.failSends = Infinity;
  await boot();
  await connect();
  await deliver(message('904', '重投的正文'));
  await until(() => submits.length === 3);
  control.failSends = 0;
  const [entryKey] = await requestKeys();
  const key = entryKey.slice('request.'.length);
  const state = await host.bridge.request('binding.redeliver', { key });
  assert.equal(state.phase, 'connected');
  assert.deepEqual(state.unknown, []); // the parked entry cleared on success
  await until(() => sends.length === 1);
  assert.equal(tickets.at(-1).body, '重投的正文'); // the handoff was replayed verbatim
  assert.equal(sends[0].text, '答复 1');
  assert.equal((await host.storage.get(entryKey)).stage, 'sent');
});

test('redeliver re-sends a send-unknown reply to WeChat', async t => {
  const { host, control, sends, traces, boot, connect, deliver, requestKeys } = await harness(t);
  control.sendFails = 1; // the reply's sendmessage dies once
  await boot();
  await connect();
  await deliver(message('905', '回信发送失败'));
  await until(() => traces.some(r => r.event === 'send-unknown'));
  assert.equal(sends.length, 0);
  const [entryKey] = await requestKeys();
  const parked = await host.storage.get(entryKey);
  assert.equal(parked.reply, '答复 1'); // the reply text survived for replay
  assert.equal(parked.outbox.peer, 'fixture-owner');
  const key = entryKey.slice('request.'.length);
  const state = await host.bridge.request('binding.redeliver', { key });
  assert.equal(state.phase, 'connected');
  await until(() => sends.length === 1);
  assert.equal(sends[0].text, '答复 1');
  assert.equal(sends[0].to, 'fixture-owner');
  const done = await host.storage.get(entryKey);
  assert.equal(done.stage, 'sent');
  assert.equal(done.attempts, 2);
});

test('legacy v1 stubs without a body refuse redeliver with a clear error', async t => {
  const { host, boot, connect } = await harness(t);
  await boot();
  await connect();
  const account = JSON.parse(await host.secrets.get('binding'));
  const botKey = hash(JSON.stringify([account.epoch, botId]));
  const key = 'legacy0000stub';
  await host.storage.set('request.' + key, { stage: 'dispatch-unknown', bot: botKey, attempts: 0 });
  await assert.rejects(() => host.bridge.request('binding.redeliver', { key }), /旧格式/);
});

test('a crash during the dispatch backoff resumes the retry budget after restart', async t => {
  // A controllable pause: the first real backoff (5 s) parks until the test
  // crashes the worker, leaving the record at attempts=1.
  let gated = false;
  const gatedPause = (ms, signal) => {
    if (ms >= 5000 && !gated) { gated = true; return sleep(100000, undefined, { signal }); }
    return fast(ms, signal);
  };
  const { host, control, sends, submits, traces, boot, connect, deliver, requestKeys } = await harness(t);
  control.failSends = 1; // attempt 1 fails, attempt 2 would land
  await boot(gatedPause);
  await connect();
  await deliver(message('906', '中途崩溃'));
  await until(() => traces.some(r => r.event === 'dispatch-failed'));
  const [entryKey] = await requestKeys();
  assert.equal((await host.storage.get(entryKey)).attempts, 1);
  // While retry budget remains, the panel refuses a manual redelivery: the
  // batch replay auto-resumes the record, and both paths together could
  // dispatch the handoff twice.
  await assert.rejects(() => host.bridge.request('binding.redeliver',
    { key: entryKey.slice('request.'.length) }), /自动重试余量/);
  await deactivate(); // crash mid-backoff: the cursor never advanced
  control.failSends = 0;
  await boot(); // fast pause, healthy CLI, same storage
  await connect({ restore: true });
  // The startup drain leaves unspent-budget records alone: the batch replay
  // (the cursor never advanced past the unfinished retry) owns resuming them.
  await until(() => traces.some(r => r.event === 'drain-failed' || r.event === 'drained'), 300).catch(() => {});
  assert.equal(traces.some(r => r.event === 'drained' || r.event === 'drain-failed'), false);
  await deliver(message('906', '中途崩溃')); // WeChat replays the same page
  await until(() => sends.length === 1, 15000);
  assert.equal(submits.length, 2); // attempt 1 (before the crash) + attempt 2 (resumed)
  assert.equal((await host.storage.get(entryKey)).stage, 'sent');
  assert.equal(sends[0].text, '答复 1');
});

test('exhausted parked dispatches are replayed once at worker start (startup drain)', async t => {
  const { host, control, sends, submits, traces, logs, boot, connect, deliver, requestKeys } = await harness(t);
  control.failSends = Infinity; // v0.2.0-style persistent refusal parks the request
  await boot();
  await connect();
  await deliver(message('909', '修复部署后自动重投'));
  await until(() => submits.length === 3);
  await deactivate();
  control.failSends = 0; // the fixed dispatch path succeeds now
  await boot();
  await connect({ restore: true });
  await until(() => sends.length === 1, 15000);
  assert.equal(submits.length, 4); // 3 parked attempts + 1 startup drain replay
  assert.ok(traces.some(r => r.event === 'drained'));
  assert.ok(logs.some(l => l.includes('启动重试派工') && l.includes('此前失败 3 次')));
  assert.equal((await host.storage.get((await requestKeys())[0])).stage, 'sent');
  assert.equal(sends[0].text, '答复 1');
  // The parked panel entry cleared once the drain landed.
  assert.deepEqual((await host.bridge.request('binding.state', {})).unknown, []);
});

test('a drain failure re-parks with the fresh error and stays in the panel', async t => {
  const { host, control, submits, traces, logs, boot, connect, deliver, requestKeys } = await harness(t);
  control.failSends = Infinity;
  await boot();
  await connect();
  await deliver(message('910', '启动重试也失败'));
  await until(() => submits.length === 3);
  await deactivate();
  await boot(); // still failing
  await connect({ restore: true });
  await until(() => traces.some(r => r.event === 'drain-failed'), 15000);
  assert.equal(submits.length, 4); // one drain attempt, no busy-free retry storm
  const [entryKey] = await requestKeys();
  const parked = await host.storage.get(entryKey);
  assert.equal(parked.stage, 'dispatch-failed');
  assert.equal(parked.attempts, 4);
  assert.ok(parked.error.includes('启动重试仍失败'));
  assert.ok(logs.some(l => l.includes('启动重试派工失败') && l.includes('refused by server')));
  assert.equal((await host.bridge.request('binding.state', {})).unknown[0].stage, 'dispatch-failed');
});

test('parked dispatch-unknown records are never auto-replayed at worker start', async t => {
  const { host, control, submits, traces, boot, connect, deliver, requestKeys } = await harness(t);
  control.failUnknown = 1; // unknown outcome: a replay could deliver twice
  await boot();
  await connect();
  await deliver(message('911', '未知结果不自动重投'));
  await until(() => traces.some(r => r.event === 'dispatch-unknown'));
  await deactivate();
  control.failUnknown = 0;
  await boot();
  await connect({ restore: true });
  await sleep(300); // no page replay either: nothing may dispatch this record
  assert.equal(submits.length, 1); // only the original timed-out attempt
  assert.equal(traces.some(r => r.event === 'drained' || r.event === 'drain-failed'), false);
  const [entryKey] = await requestKeys();
  assert.equal((await host.storage.get(entryKey)).stage, 'dispatch-unknown');
  assert.equal((await host.bridge.request('binding.state', {})).unknown[0].stage, 'dispatch-unknown');
});

test('the mailbox watch recreates a dead pane without waiting for the next message', async t => {
  const { host, gateway, submits, boot, connect, deliver } = await harness(t, { mailboxWatchMs: 25 });
  await boot();
  await connect();
  // connect() resolves on the gateway's terminal.create call, which precedes
  // the MAILBOX_KEY write; wait for the persisted handle.
  await until(async () => (await host.storage.get(MAILBOX_KEY)) !== null);
  const first = (await host.storage.get(MAILBOX_KEY)).handle;
  // The user closes the pane; the watch must rebuild it on its own.
  gateway.terminals.clear();
  await until(async () => (await host.storage.get(MAILBOX_KEY))?.handle !== first, 5000);
  const second = (await host.storage.get(MAILBOX_KEY)).handle;
  assert.notEqual(second, first);
  await deliver(message('907', '邮箱保活后的投递'));
  await until(() => submits.length === 1);
  assert.equal(submits[0].from, second);
});

test('the status bar item tracks the connection phase', async t => {
  const { statusBar, boot, connect } = await harness(t);
  await boot();
  await connect();
  await until(() => statusBar().some(p => p.tone === 'success'));
  const painted = statusBar().find(p => p.tone === 'success');
  assert.equal(painted.id, 'wechat-status');
  assert.ok(painted.text.includes('已连接'));
  assert.ok(painted.tooltip.includes('后台收信'));
  // Earlier phases painted too (the loading accent tone), and every update
  // named the manifest's item.
  assert.ok(statusBar().some(p => p.tone === 'accent'));
  assert.ok(statusBar().every(p => p.id === 'wechat-status'));
});

test('the panel renders parked entries with a working redeliver button', async t => {
  const { host, control, sends, tickets, boot, connect, deliver } = await harness(t);
  await boot();
  await connect();
  const ui = await sidebar(host.bridge);
  t.after(() => ui.close());
  control.failSends = 3;
  await deliver(message('908', '面板重投正文'));
  await until(() => ui.doc.querySelectorAll('#unknown button').length === 2); // 重投 + 忽略
  const item = ui.doc.querySelector('#unknown li span');
  assert.ok(item.textContent.includes('派发失败'));
  assert.ok(item.textContent.includes('面板重投正文'));
  control.failSends = 0;
  ui.doc.querySelector('#unknown button').click();
  await until(() => sends.length === 1);
  assert.equal(sends[0].text, '答复 1');
  assert.equal(tickets.at(-1).body, '面板重投正文');
  await until(() => ui.doc.querySelector('#unknown').hidden);
});

test('an ignored parked dispatch is never re-raised by recover, drain or page replay', async t => {
  const { host, control, submits, traces, logs, boot, connect, deliver, requestKeys } = await harness(t);
  control.failSends = Infinity;
  await boot();
  await connect();
  await deliver(message('912', '忽略后不再拉起'));
  await until(() => submits.length === 3);
  const [entryKey] = await requestKeys();
  const key = entryKey.slice('request.'.length);
  const state = await host.bridge.request('binding.ignore', { key });
  assert.equal(state.phase, 'connected');
  assert.deepEqual(state.unknown, []); // the entry left the panel at once
  assert.deepEqual(await host.storage.get('dispatch.ignored'), [key]);
  assert.ok(logs.some(l => l.includes('已忽略待处理派发') && l.includes(key.slice(0, 8))));
  assert.ok(traces.some(r => r.event === 'dispatch-ignored' && r.key === key && r.stage === 'dispatch-failed'));
  // The record itself stays: the tombstone, not deletion, is what protects it.
  assert.equal((await host.storage.get(entryKey)).stage, 'dispatch-failed');
  await deactivate();
  control.failSends = 0; // the dispatch path is healthy now: nothing may drain
  await boot();
  await connect({ restore: true });
  await sleep(300); // recover and the startup drain had their chance
  assert.equal(submits.length, 3); // no startup drain replay
  assert.equal(traces.some(r => r.event === 'drained' || r.event === 'drain-failed'), false);
  assert.deepEqual((await host.bridge.request('binding.state', {})).unknown, []); // recover stayed silent
  // A WeChat page replay of the same message must not resume it either.
  await deliver(message('912', '忽略后不再拉起'));
  await until(() => traces.some(r => r.event === 'duplicate' && r.ignored));
  assert.equal(submits.length, 3);
  assert.equal((await host.storage.get(entryKey)).stage, 'dispatch-failed');
});

test('ignore and redeliver coexist: only the dismissed entry is dropped', async t => {
  const { host, control, sends, submits, boot, connect, deliver, requestKeys } = await harness(t);
  control.failSends = Infinity;
  await boot();
  await connect();
  await deliver(message('913', '要忽略的派发'));
  await deliver(message('914', '要重投的派发'));
  await until(() => submits.length === 6);
  const keyOf = async body => {
    for (const k of await requestKeys()) {
      if ((await host.storage.get(k)).body === body) return k.slice('request.'.length);
    }
  };
  const dismissed = await keyOf('要忽略的派发');
  const retried = await keyOf('要重投的派发');
  await host.bridge.request('binding.ignore', { key: dismissed });
  let state = await host.bridge.request('binding.state', {});
  assert.deepEqual(state.unknown.map(u => u.key), [retried]); // only the dismissed one left
  control.failSends = 0;
  await host.bridge.request('binding.redeliver', { key: retried });
  await until(() => sends.length === 1); // the redeliver path is untouched
  assert.equal((await host.storage.get('request.' + retried)).stage, 'sent');
  state = await host.bridge.request('binding.state', {});
  assert.deepEqual(state.unknown, []);
  assert.deepEqual(await host.storage.get('dispatch.ignored'), [dismissed]); // tombstone untouched
  // A restart drains neither: the sent record is final, the ignored one is tombstoned.
  await deactivate();
  await boot();
  await connect({ restore: true });
  await sleep(300);
  assert.equal(submits.length, 7); // 3 + 3 parked attempts + 1 manual replay
  assert.deepEqual((await host.bridge.request('binding.state', {})).unknown, []);
  assert.equal((await host.storage.get('request.' + dismissed)).stage, 'dispatch-failed');
});

test('legacy v1 stubs without a body can be ignored and stay ignored', async t => {
  const { host, traces, logs, boot, connect } = await harness(t);
  await boot();
  await connect();
  const account = JSON.parse(await host.secrets.get('binding'));
  const botKey = hash(JSON.stringify([account.epoch, botId]));
  const key = 'legacy0000stub';
  await host.storage.set('request.' + key, { stage: 'dispatch-unknown', bot: botKey, attempts: 0 });
  await deactivate();
  await boot();
  await connect({ restore: true });
  // recover lists the stub like it does on the real machine
  const listed = await host.bridge.request('binding.state', {});
  assert.deepEqual(listed.unknown.map(u => u.key), [key]);
  assert.equal(listed.unknown[0].stage, 'dispatch-unknown');
  await host.bridge.request('binding.ignore', { key });
  assert.deepEqual((await host.bridge.request('binding.state', {})).unknown, []);
  assert.deepEqual(await host.storage.get('dispatch.ignored'), [key]);
  assert.ok(logs.some(l => l.includes('已忽略待处理派发') && l.includes('legacy00')));
  assert.ok(traces.some(r => r.event === 'dispatch-ignored' && r.key === key && r.stage === 'dispatch-unknown'));
  // Another restart: no re-listing, and drainParked never touches the stub.
  await deactivate();
  await boot();
  await connect({ restore: true });
  await sleep(300);
  assert.deepEqual((await host.bridge.request('binding.state', {})).unknown, []);
  assert.deepEqual(await host.storage.get('dispatch.ignored'), [key]);
});

test('the panel dismisses a parked dispatch with the ignore button', async t => {
  const { host, control, boot, connect, deliver } = await harness(t);
  await boot();
  await connect();
  const ui = await sidebar(host.bridge);
  t.after(() => ui.close());
  control.failSends = Infinity;
  await deliver(message('915', '面板忽略正文'));
  await until(() => ui.doc.querySelectorAll('#unknown button').length === 2);
  const [again, drop] = ui.doc.querySelectorAll('#unknown button');
  assert.equal(again.textContent, '重投');
  assert.equal(drop.textContent, '忽略');
  assert.equal(drop.title, '不再提示这条派发，也不会再被自动重投');
  drop.click();
  await until(() => ui.doc.querySelector('#unknown').hidden);
  const tomb = await host.storage.get('dispatch.ignored');
  assert.equal(tomb.length, 1); // the dismissed key is the tombstone's only entry
  assert.equal((await host.storage.get('request.' + tomb[0])).summary, '面板忽略正文');
});
