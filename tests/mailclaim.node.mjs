// Mailbox reconciliation tests (v0.2.3): mails no in-flight ticket can claim
// must never pile up invisibly. A late follow-up for a finished ticket parks
// in the panel pending list (summary + timestamp, redeliver via the ticket's
// persisted WeChat routing), an unattributable mail parks without routing and
// can be ignored, an in-flight ticket's mails stay with its claim loop, and a
// claim interrupted mid-flight resumes and delivers exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { deactivate } from '../worker.mjs';
import { MAIL_PENDING_KEY, MAIL_IGNORED_KEY } from '../delivery.mjs';
import { message, until } from './helpers.mjs';
import { harness, mail } from './mailharness.mjs';

async function connected(t) {
  const h = await harness(t);
  await h.boot();
  await h.connect();
  await until(() => h.hostCalls.some(c => c.method === 'terminal.create'));
  return h;
}

test('a late mail for a finished ticket parks for the panel and redelivers via its routing', async t => {
  const { host, control, sends, tickets, pendingStored, connect, deliver } = await connected(t);
  control.turn = 'working'; // the mailbox claim waits for the done gate, so the verdict goes out via the mails
  await deliver(message('850', '迟到回信'));
  await until(() => tickets.length === 1);
  control.mails = [mail('msg_r1', tickets[0].id, '首次答复', 10)];
  control.turn = 'done';
  await until(() => sends.length === 1);
  assert.equal(sends[0].text, '首次答复');
  const entryKeys = (await host.storage.keys()).filter(k => k.startsWith('request.'));
  const sent = await host.storage.get(entryKeys[0]);
  assert.equal(sent.stage, 'sent');
  assert.ok(sent.outbox?.peer, '票据要留有微信路由供补发');
  assert.ok(sent.bodyHash);
  // Simulate a v0.2.2-era record whose replies list the proof write dropped:
  // the sweep must still recognize the claimed mail through its body hash.
  await host.storage.set(entryKeys[0], { ...sent, replies: undefined });
  // The inbox keeps listing claimed mail forever (never marked handled), and a
  // follow-up for the same requestId arrives after the ticket closed.
  control.mails = [mail('msg_r2', tickets[0].id, '跟进答复，含新链接 https://example/x', 11), control.mails[0]];
  await until(async () => (await pendingStored())?.length === 1, 15000);
  const parked = (await pendingStored())[0];
  assert.equal(parked.id, 'msg_r2');
  assert.equal(parked.reason, 'ticket-closed');
  assert.equal(parked.summary, '跟进答复，含新链接 https://example/x');
  assert.ok(Number.isFinite(parked.arrivedAt) && parked.arrivedAt > 0);
  assert.deepEqual(parked.outbox, sent.outbox);
  await until(() => sends.length === 1, 3000); // no automatic second delivery
  // The claimed mail itself is never re-parked despite staying in the inbox.
  await host.bridge.request('binding.mailRedeliver', { id: 'msg_r2' });
  await until(() => sends.length === 2);
  assert.equal(sends[1].text, '跟进答复，含新链接 https://example/x');
  assert.equal(sends[1].to, 'fixture-owner');
  assert.deepEqual(await pendingStored(), []);
  assert.deepEqual(await host.storage.get(MAIL_IGNORED_KEY), ['msg_r2']);
  // The tombstone keeps the delivered mail out of later sweeps.
  await sleep(180);
  assert.deepEqual(await pendingStored(), []);
  assert.equal(sends.length, 2);
});

test('an unattributable mail parks without routing and can only be ignored', async t => {
  const { host, control, sends, pendingStored, connect } = await connected(t);
  control.mails = [mail('msg_u1', 'msg_no_such_ticket', '这封回信不属于任何票据', 20)];
  await until(async () => (await pendingStored())?.length === 1, 15000);
  const parked = (await pendingStored())[0];
  assert.equal(parked.reason, 'unattributed');
  assert.equal(parked.outbox, null);
  await until(() => sends.length === 0, 2000);
  await assert.rejects(() => host.bridge.request('binding.mailRedeliver', { id: 'msg_u1' }),
    error => /缺少微信路由/.test(String(error?.message || error)));
  assert.deepEqual(await pendingStored()?.then(list => list.map(entry => entry.id)), ['msg_u1']);
  await host.bridge.request('binding.mailIgnore', { id: 'msg_u1' });
  assert.deepEqual(await pendingStored(), []);
  // The ignore tombstone survives later sweeps.
  await sleep(180);
  assert.deepEqual(await pendingStored(), []);
  assert.deepEqual(await host.storage.get(MAIL_IGNORED_KEY), ['msg_u1']);
});

test('an in-flight ticket keeps its mails; the sweep never poaches them', async t => {
  const { host, control, sends, tickets, pendingStored, connect, deliver } = await connected(t);
  control.turn = 'working';
  await deliver(message('852', '在途不抢'));
  await until(() => tickets.length === 1);
  control.mails = [mail('msg_t1', tickets[0].id, '在途回信', 40)];
  await until(() => sends.length === 0, 1000);
  await sleep(250); // several reconciliation ticks while the turn keeps working
  assert.equal(await pendingStored(), null);
  control.turn = 'done';
  await until(() => sends.length === 1);
  assert.equal(sends[0].text, '在途回信');
  await until(async () => (await pendingStored()) === null, 3000);
  assert.equal(await pendingStored(), null);
  assert.equal(sends.length, 1);
});

test('a claim interrupted mid-flight resumes on restart and delivers exactly once', async t => {
  const { host, control, sends, tickets, pendingStored, boot, connect, deliver } = await harness(t);
  control.turn = 'working';
  await boot();
  await connect();
  await deliver(message('853', '中断恢复'));
  await until(() => tickets.length === 1);
  control.mails = [mail('msg_c1', tickets[0].id, '中断恢复的答复', 50)];
  const entryKeys = (await host.storage.keys()).filter(k => k.startsWith('request.'));
  await until(async () => (await host.storage.get(entryKeys[0]))?.replies?.length === 1);
  // The worker dies between claiming (replies persisted) and the verdict.
  await deactivate();
  assert.equal((await host.storage.get(entryKeys[0])).stage, 'observing');
  control.turn = 'done';
  await boot();
  await connect({ restore: true });
  await until(() => sends.length === 1, 15000);
  assert.equal(sends[0].text, '中断恢复的答复');
  const done = await host.storage.get(entryKeys[0]);
  assert.equal(done.stage, 'sent');
  assert.deepEqual((done.replies || []).map(reply => reply.id), ['msg_c1']);
  // The resumed claim, not the reconciliation sweep, delivered the mail.
  assert.equal(await pendingStored(), null);
  assert.deepEqual(await host.storage.get(MAIL_IGNORED_KEY), null);
});

test('intervening user switches to request-specific mail, including after restart and page replay', async t => {
  const { host, control, sends, tickets, traces, pendingStored, boot, connect, deliver } = await connected(t);
  control.intervening = true;
  const input = message('854', '原文');
  await deliver(input);
  await until(() => traces.some(r => r.reason === 'intervening-user'));
  const key = (await host.storage.keys()).find(k => k.startsWith('request.'));
  await until(async () => (await host.storage.get(key)).mailOnly);
  await deactivate();
  control.intervening = false;
  control.turn = 'done';
  control.mails = [mail('msg_wrong', tickets[0].id, '错误会话', 55, 'different-chat')];
  await boot();
  await connect({ restore: true });
  await deliver(input);
  await until(() => traces.some(r => r.channel === 'mailbox-await'));
  assert.equal(sends.length, 0);
  control.mails.unshift(mail('msg_exact', tickets[0].id, '原文', 56));
  await until(() => sends.length === 1);
  await sleep(140);
  assert.equal(tickets.length, 1);
  assert.deepEqual(sends, [{ text: '原文', to: 'fixture-owner', context: input.context_token }]);
  assert.equal((await host.storage.get(key)).stage, 'sent');
  assert.deepEqual((await pendingStored()).map(p => [p.id, p.outbox]), [['msg_wrong', null]]);
});

test('after mailbox grace only a matching late reply has a route and nothing is auto-sent', async t => {
  const { host, control, sends, tickets, traces, pendingStored, deliver } = await connected(t);
  control.intervening = true;
  const input = message('855', '迟到');
  await deliver(input);
  await until(() => traces.some(r => r.event === 'refused'), 15000);
  assert.equal(traces.find(r => r.event === 'refused').reason, 'mailbox-unanswered');
  control.mails = [mail('msg_late', tickets[0].id, '迟到', 57),
    mail('msg_other', tickets[0].id, '错误会话', 58, 'different-chat')];
  await until(async () => (await pendingStored())?.length === 2);
  const pending = await pendingStored();
  assert.equal(pending.find(p => p.id === 'msg_other').outbox, null);
  assert.equal(pending.find(p => p.id === 'msg_late').outbox.context, input.context_token);
  assert.deepEqual(sends, []);
  await host.bridge.request('binding.mailRedeliver', { id: 'msg_late' });
  assert.deepEqual(sends, [{ text: '迟到', to: 'fixture-owner', context: input.context_token }]);
});
