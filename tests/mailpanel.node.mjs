// Panel tests for the pending reply-mail list (v0.2.3): the sidebar shows the
// 待处理回信 section with summary + timestamp, redelivery is only offered for
// entries that carry the finished ticket's WeChat routing, ignoring and
// redelivering clear the entry and survive later reconciliation sweeps.
// Depends on jsdom; runs only through node --test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { deactivate } from '../worker.mjs';
import { message, until } from './helpers.mjs';
import { harness, mail } from './mailharness.mjs';
import { sidebar } from './dom.mjs';

const items = doc => [...doc.querySelectorAll('#mails li')];
const findItem = (doc, text) => items(doc).find(li => li.textContent.includes(text));
const buttonOf = (li, label) => [...li.querySelectorAll('button')].find(b => b.textContent === label);

test('the panel lists pending reply mails with redelivery and dismissal', async t => {
  const h = await harness(t);
  await h.boot();
  await h.connect();
  const ui = await sidebar(h.host.bridge);
  t.after(async () => { ui.close(); await deactivate(); });

  // One finished ticket whose first mail went out through the mailbox claim.
  h.control.turn = 'working';
  await h.deliver(message('860', '面板待处理'));
  await until(() => h.tickets.length === 1);
  h.control.mails = [mail('msg_p1', h.tickets[0].id, '首次答复', 10)];
  h.control.turn = 'done';
  await until(() => h.sends.length === 1);
  // A late follow-up (routed via the ticket) and a foreign mail (no ticket).
  h.control.mails = [mail('msg_p3', 'msg_unknown_req', '无主回信', 30),
    mail('msg_p2', h.tickets[0].id, '迟到回信，含新的授权链接', 20), h.control.mails[0]];
  await until(() => items(ui.doc).length === 2, 15000);
  const late = findItem(ui.doc, '迟到回信');
  const foreign = findItem(ui.doc, '无主回信');
  assert.ok(late && foreign, '两条待处理回信都应渲染');
  assert.match(late.textContent, /票已完结的迟到回信 · \d{2}:\d{2} · 迟到回信，含新的授权链接/);
  assert.match(foreign.textContent, /归属不到的回信 · \d{2}:\d{2} · 无主回信/);
  assert.equal(ui.doc.querySelector('#mails-title').hidden, false);
  assert.equal(buttonOf(late, '重投').disabled, false);
  assert.equal(buttonOf(late, '重投').title, '把这条迟到的回信补发到微信');
  assert.equal(buttonOf(foreign, '重投').disabled, true);
  assert.match(buttonOf(foreign, '重投').title, /没有可用的微信路由/);

  // Redelivery sends the late mail to the peer through the ticket's routing.
  buttonOf(late, '重投').click();
  await until(() => h.sends.length === 2);
  assert.equal(h.sends[1].text, '迟到回信，含新的授权链接');
  await until(() => items(ui.doc).length === 1);

  // The foreign mail only offers dismissal; both tombstones outlast the sweeps.
  buttonOf(foreign, '忽略').click();
  await until(() => items(ui.doc).length === 0);
  assert.equal(ui.doc.querySelector('#mails-title').hidden, true);
  await sleep(200); // several reconciliation ticks with both mails still listed
  assert.equal(items(ui.doc).length, 0, 'tombstones keep later sweeps from re-parking');
  assert.deepEqual(await h.host.storage.get('mailbox.pending'), []);
}, { timeout: 30000 });
