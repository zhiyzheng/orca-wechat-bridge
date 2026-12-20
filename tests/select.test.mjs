// Direct tests of the reply-attribution algorithm. select() is adapted verbatim
// from loqiu/Orca-WeChat-Bridge; these cases pin the behaviors the bridge
// relies on: segment merge, NO_REPLY skip, tool skip, and conservative refusals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { select } from '../orca.mjs';
import { assistant, botId, chatId, envelope } from './helpers.mjs';

const source = 'plugin:wechat-bridge';
const subject = '微信 · fixture-marker';
const body = '问题文本';

function ticket() {
  return { bot: botId, chat: chatId, request: 'msg_anchor', subject, baseline: { previous: null } };
}
function receipt(sequence = 1) {
  return { id: 'msg_anchor', from_handle: source, to_handle: 'orca_session_id:' + chatId,
    subject, body, type: 'handoff', sequence };
}
function history(entries, state = 'done') {
  return { kind: 'chat', source: 'chat', orcaSessionId: chatId, state, limited: false, entries };
}

test('merges assistant segments, skipping tool entries and a trailing NO_REPLY', () => {
  const r = receipt();
  const h = history([envelope(r), assistant('第一段'), { kind: 'tool', text: '私有' },
    assistant('第二段'), assistant('NO_REPLY')]);
  const result = select(ticket(), body, source, h, [r]);
  assert.equal(result.reason, 'complete');
  assert.deepEqual(result.parts, ['第一段', '第二段']);
  assert.equal(result.body, '第一段\n\n第二段');
});

test('a NO_REPLY-only turn is refused rather than sent as empty', () => {
  const r = receipt();
  const h = history([envelope(r), assistant('NO_REPLY')]);
  assert.equal(select(ticket(), body, source, h, [r]).reason, 'no-visible-body');
});

test('a still-working turn waits instead of sending', () => {
  const r = receipt();
  const h = history([envelope(r), assistant('部分')], 'working');
  assert.equal(select(ticket(), body, source, h, [r]).reason, 'working');
});

test('a missing explicit done state is refused', () => {
  const r = receipt();
  const h = history([envelope(r), assistant('答复')]);
  delete h.state;
  assert.equal(select(ticket(), body, source, h, [r]).reason, 'no-explicit-done');
});

test('receipts that do not match the ticket are unattributed', () => {
  const r = receipt();
  const h = history([envelope(r), assistant('答复')]);
  assert.equal(select(ticket(), '另一段文本', source, h, [r]).reason, 'unattributed');
  assert.equal(select(ticket(), body, source, h, [{ ...r, from_handle: 'plugin:someone-else' }]).reason,
    'unattributed');
});

test('an unidentified chat source is rejected', () => {
  const r = receipt();
  const h = history([envelope(r), assistant('答复')]);
  h.source = undefined;
  assert.equal(select(ticket(), body, source, h, [r]).reason, 'unknown-source');
});

test('an intervening local user message stops the reply', () => {
  const r = receipt();
  const local = { kind: 'message', role: 'user', text: '我自己在会话里输入的内容' };
  const h = history([envelope(r), local, assistant('答复')]);
  assert.equal(select(ticket(), body, source, h, [r]).reason, 'intervening-user');
});

test('before the envelope is journaled the turn is awaited', () => {
  const r = receipt();
  const h = history([]);
  assert.equal(select(ticket(), body, source, h, [r]).reason, 'awaiting-input');
});

test('a same-source rival receipt in the window is refused', () => {
  const t = ticket();
  const r = receipt(1);
  const rival = { ...r, id: 'msg_rival', sequence: 2, body: '并发的问题' };
  const rivalEnv = envelope(rival);
  const h = history([envelope(r), assistant('第一问答复'), rivalEnv, assistant('第二问答复')]);
  const result = select(t, body, source, h, [r, rival]);
  assert.equal(result.reason, 'other-request');
});
