// Test fixtures adapted from loqiu/Orca-WeChat-Bridge tests/helpers.mjs (MIT),
// extended with media message builders and an encrypted CDN fixture.
// No external imports here: this file is also loaded through Orca's plugin
// loader (orca plugin test), which only allows "orca" and relative imports.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { createCipheriv, randomBytes } from 'node:crypto';

export const botId = '32000000-0000-4000-8000-000000000001';
export const chatId = '32000000-0000-4000-8000-000000000002';
export const chat2Id = '32000000-0000-4000-8000-000000000003';

export function memory() {
  const map = new Map();
  return { get: async k => structuredClone(map.get(k) ?? null),
    set: async (k, v) => map.set(k, structuredClone(v)), delete: async k => map.delete(k),
    keys: async () => [...map.keys()], map };
}
export function hostStub({ call } = {}) {
  const events = new EventEmitter(), handlers = new Map();
  const panel = { surface: 'panel', contributionId: 'wechat' };
  const host = { secrets: memory(), storage: memory(),
    panels: { handle: (n, fn) => handlers.set(n, fn), post: (n, data) => events.emit(n, data) },
    bridge: { on: (n, fn) => events.on(n, fn), request: (n, data) => handlers.get(n)(data, { panel }) } };
  // The worker API nests the host-call gateway under `host.host`, as in production.
  if (call) host.host = { call };
  return host;
}
export async function until(read, timeout = 5000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    const value = await read();
    if (value) return value;
    await delay(5);
  }
  assert.fail('Timed out waiting for the specified state');
}
export function message(id, text, from = 'fixture-owner') {
  return { message_type: 1, message_state: 2, message_id: id, from_user_id: from,
    to_user_id: 'fixture-account', session_id: 'fixture-private', context_token: 'fixture-route-' + id,
    item_list: [{ type: 1, text_item: { text } }] };
}
export function voiceMessage(id, transcript, from = 'fixture-owner') {
  const raw = message(id, '', from);
  raw.item_list = [{ type: 3, voice_item: { text: transcript, playtime: 3200, sample_rate: 16000 } }];
  return raw;
}
export function voiceMessageWithoutTranscript(id, from = 'fixture-owner') {
  const raw = message(id, '', from);
  raw.item_list = [{ type: 3, voice_item: { playtime: 900 } }];
  return raw;
}
export function mediaMessage(id, attachments, from = 'fixture-owner') {
  const raw = message(id, '', from);
  raw.item_list = attachments.map(att => {
    const media = { encrypt_query_param: att.param };
    if (att.aesKey) media.aes_key = att.aesKey;
    if (att.type === 2) return { type: 2, image_item: { media } };
    if (att.type === 4) return { type: 4, file_item: { media, file_name: att.name, len: String(att.size || 0) } };
    return { type: 5, video_item: { media } };
  });
  return raw;
}
// Builds a fake iLink message carrying one image whose AES key sits in the
// bare-hex `image_item.aeskey` field, as real WeChat image messages do.
export function hexKeyImageMessage(id, keyHex, param, from = 'fixture-owner') {
  const raw = message(id, '', from);
  raw.item_list = [{ type: 2, image_item: { aeskey: keyHex, media: { encrypt_query_param: param } } }];
  return raw;
}
export const confirmed = { status: 'confirmed', bot_token: 'fixture-secret', ilink_bot_id: 'fixture-account',
  ilink_user_id: 'fixture-owner', baseurl: 'https://ilinkai.weixin.qq.com' };
export const response = data => new Response(JSON.stringify(data));
export function aborted(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
// AES-128-ECB encryption with a hex key, matching the WeChat CDN scheme.
export function encryptForCdn(plain, keyHex) {
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(keyHex, 'hex'), null);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}
// A CDN transport that serves AES-encrypted payloads by encrypted_query_param.
export function cdnFixture(entries) {
  const served = [];
  const transport = async url => {
    const param = url.searchParams.get('encrypted_query_param');
    const entry = entries.find(e => e.param === param);
    if (!entry) return new Response('no such object', { status: 404 });
    served.push(param);
    return new Response(encryptForCdn(entry.plain, entry.keyHex), { status: 200 });
  };
  return { transport, served };
}
// A chat-history builder for the mock CLI: each handoff ticket in the chat is
// followed by one assistant reply, and the newest ticket's first observe poll
// (limit 40) still sees a turn without an explicit done, so the pipeline
// exercises its wait loop before completing.
export function historyBuilder() {
  const observed = new Set();
  return (chat, limit, { tickets }) => {
    const relevant = tickets.filter(r => r.to_handle === 'orca_session_id:' + chat);
    const entries = [];
    for (const [i, tk] of relevant.entries()) {
      entries.push(envelope(tk));
      entries.push(assistant('答复 ' + (i + 1)));
    }
    const h = { kind: 'chat', source: 'chat', orcaSessionId: chat, state: 'done', limited: false, entries };
    const newest = relevant[relevant.length - 1];
    if (limit === 40 && newest) {
      if (!observed.has(newest.id)) delete h.state;
      observed.add(newest.id);
    }
    return h;
  };
}
export const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('unit-jpeg-payload')]);
export const fakePdf = Buffer.from('%PDF-1.4\nunit-pdf-payload\n');
export const fakeMp4 = Buffer.concat([Buffer.from('----ftypisom'), Buffer.from('unit-mp4-payload')]);
// Hex AES keys as base64-of-hex-string, the form WeChat sends in media.aes_key.
export function aesKeyFixture() {
  const keyHex = randomBytes(16).toString('hex');
  return { keyHex, keyB64: Buffer.from(keyHex, 'ascii').toString('base64') };
}
export const envelope = r => ({ kind: 'message', role: 'user', text:
  '──── From: SOURCE (' + r.from_handle + ') (' + r.type + ') ────\nSubject: ' + r.subject + '\n' + r.body +
  '\n[Reply: orca orchestration reply --id ' + r.id + ' --from ' + r.to_handle + ' --body "..."]' });
export const assistant = text => ({ kind: 'message', role: 'assistant', text });
