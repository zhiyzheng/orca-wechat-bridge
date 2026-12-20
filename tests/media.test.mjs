// Unit tests for the media pipeline (AES-ECB, safe paths, CDN download,
// filename generation) and the all-type inbound() classifier.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEFAULT_CDN_BASE, Media, decryptAesEcb, parseAesKey, safeDownloadPath, sniffExtension } from '../media.mjs';
import { inbound } from '../ilink.mjs';
import { aesKeyFixture, encryptForCdn, fakeJpeg, fakeMp4, fakePdf, mediaMessage, message,
  voiceMessage, voiceMessageWithoutTranscript } from './helpers.mjs';

const account = { owner: 'fixture-owner', account: 'fixture-account' };

test('AES-128-ECB round-trips and parseAesKey accepts both key encodings', () => {
  const key = randomBytes(16);
  const plain = Buffer.from('微信双向桥 媒体载荷 12345');
  assert.deepEqual(decryptAesEcb(encryptForCdn(plain, key.toString('hex')), key), plain);
  assert.deepEqual(parseAesKey(key.toString('base64')), key);
  assert.deepEqual(parseAesKey(Buffer.from(key.toString('hex'), 'ascii').toString('base64')), key);
  assert.throws(() => parseAesKey(Buffer.from('short').toString('base64')));
});

test('sniffExtension recognizes common media formats', () => {
  assert.equal(sniffExtension(fakeJpeg), '.jpg');
  assert.equal(sniffExtension(fakePdf), '.pdf');
  assert.equal(sniffExtension(fakeMp4), '.mp4');
  assert.equal(sniffExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), '.png');
  assert.equal(sniffExtension(Buffer.from('GIF89a')), '.gif');
  assert.equal(sniffExtension(Buffer.from('RIFF1234WEBPVP8 ')), '.webp');
  assert.equal(sniffExtension(Buffer.from('unknown')), '.bin');
  assert.equal(sniffExtension(Buffer.alloc(0)), '.bin');
});

test('safeDownloadPath rejects traversal and control characters', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-safe-'));
  t.after(async () => { /* temp dirs are cleaned by the OS test sweep */ });
  for (const bad of ['..', '../escape', 'a/b', 'a\\b', '/etc/passwd', '\0', '.', ' ', 'x\0y']) {
    await assert.rejects(() => safeDownloadPath(bad, dir));
  }
  const ok = await safeDownloadPath('报告 final.v2.pdf', dir);
  assert.ok(ok.startsWith(dir));
  assert.ok(ok.endsWith('报告 final.v2.pdf'));
});

test('Media.download fetches from the CDN URL, decrypts and writes a sniffed extension', async t => {
  const img = aesKeyFixture();
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-media-'));
  const urls = [];
  const transport = async url => {
    urls.push(String(url));
    return new Response(encryptForCdn(fakeJpeg, img.keyHex), { status: 200 });
  };
  const media = new Media({ transport, downloadDir: dir });
  const att = { kind: 'image', id: '99-image-0', name: '', encryptQueryParam: 'enc-abc', aesKeyBase64: img.keyB64 };
  const { path, size } = await media.download(att, undefined);
  assert.equal(urls[0], DEFAULT_CDN_BASE + '/download?encrypted_query_param=' + encodeURIComponent('enc-abc'));
  assert.ok(path.startsWith(dir + '/') && path.endsWith('.jpg'));
  assert.deepEqual(await readFile(path), fakeJpeg);
  assert.equal(size, fakeJpeg.length);
  const again = await media.download(att, undefined);
  assert.equal(again.path, path); // deterministic name: retries overwrite
});

test('Media.download prefers a valid full_url and rejects foreign hosts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-media-'));
  const urls = [];
  const transport = async url => {
    urls.push(String(url));
    return new Response(encryptForCdn(fakeMp4, 'aa'.repeat(16)), { status: 200 });
  };
  const media = new Media({ transport, downloadDir: dir });
  const att = { kind: 'video', id: '98-video-0', name: 'clip', encryptQueryParam: 'x',
    aesKeyBase64: Buffer.from('aa'.repeat(16), 'ascii').toString('base64'),
    fullUrl: 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=direct' };
  const { path } = await media.download(att, undefined);
  assert.equal(urls[0], att.fullUrl);
  assert.ok(path.endsWith('.mp4'));
  await assert.rejects(() => media.download({ ...att, fullUrl: 'https://evil.example.com/download' }, undefined));
  await assert.rejects(() => media.download({ kind: 'image', id: 'z', name: '', encryptQueryParam: '',
    aesKeyBase64: '' }, undefined));
});

test('inbound() classifies text, voice, image, video and file items', () => {
  const text = message('701', '多条文本');
  assert.deepEqual(inbound(account, text),
    { id: '701', peer: 'fixture-owner', session: 'fixture-private', context: 'fixture-route-701',
      text: '多条文本', attachments: [] });

  const voice = inbound(account, voiceMessage('702', '转写内容'));
  assert.equal(voice.text, '[语音转写] 转写内容');
  assert.equal(voice.attachments.length, 0);
  assert.equal(inbound(account, voiceMessageWithoutTranscript('703')).text, '[语音]（微信未提供转写文本）');

  const keyB64 = Buffer.from('ab'.repeat(16), 'ascii').toString('base64');
  const media = inbound(account, mediaMessage('704', [
    { type: 2, param: 'p-img', aesKey: keyB64 },
    { type: 5, param: 'p-vid', aesKey: keyB64 },
    { type: 4, param: 'p-file', aesKey: keyB64, name: '资料.zip' },
  ]));
  assert.equal(media.text, '');
  assert.deepEqual(media.attachments.map(a => [a.kind, a.encryptQueryParam, a.name]),
    [['image', 'p-img', ''], ['video', 'p-vid', ''], ['file', 'p-file', '资料.zip']]);
  assert.ok(media.attachments.every(a => a.aesKeyBase64 === keyB64));
  assert.deepEqual(media.attachments.map(a => a.id), ['704-image-0', '704-video-1', '704-file-2']);

  // Mixed text + media keeps both.
  const mixed = message('705', '看这个', 'fixture-owner');
  const inner = mediaMessage('705', [{ type: 2, param: 'p2', aesKey: keyB64 }]);
  mixed.item_list = [{ type: 1, text_item: { text: '看这个' } }, ...inner.item_list];
  const mixedParsed = inbound(account, mixed);
  assert.equal(mixedParsed.text, '看这个');
  assert.equal(mixedParsed.attachments.length, 1);
});

test('inbound() rejects undeliverable traffic', () => {
  const base = message('801', 'x');
  const patches = [
    { message_type: 2 },                       // outgoing
    { group_id: 'g' },                          // group traffic
    { from_user_id: '' },                       // no sender
    { from_user_id: 'fixture-account' },        // echo of the bot itself
    { context_token: '' },                      // no route
    { delete_time_ms: 1 },                      // recalled
    { item_list: [] },                          // empty
    { item_list: [{ type: 11, tool_call_start_item: {} }] }, // unsupported item
    { item_list: [{ type: 2, image_item: {} }] }, // media item without a CDN reference
  ];
  for (const patch of patches) assert.equal(inbound(account, { ...base, ...patch }), null);
  // id falls back to the first item's msg_id (the CLI layer keeps uint64 ids as strings)
  const noId = message('802', 'y');
  delete noId.message_id;
  const parsed = inbound(account, { ...noId,
    item_list: [{ type: 1, text_item: { text: 'y' }, msg_id: '18446744073709551615' }] });
  assert.equal(parsed.id, '18446744073709551615');
});
