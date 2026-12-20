// Media download directory setting (v0.2.2): worker-start read from
// storage:own, panel save/apply, and invalid-path rejection. Runs under both
// node --test and Orca's plugin test loader (no external imports).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEDIA_DIR_KEY } from '../binding.mjs';
import { DEFAULT_DOWNLOAD_DIR } from '../media.mjs';
import { ILink } from '../ilink.mjs';
import { startWorker, deactivate } from '../worker.mjs';
import { hostStub } from './helpers.mjs';

async function boot(t, host = hostStub()) {
  await startWorker(host, { ilink: new ILink(async () => { throw new Error('服务不应被访问'); }),
    bot: { bots: async () => [] }, pause: async () => {} });
  t.after(() => deactivate());
  return host;
}

test('a fresh worker reports the default download directory', async t => {
  const host = await boot(t);
  assert.deepEqual(await host.bridge.request('binding.mediaDir', {}),
    { dir: DEFAULT_DOWNLOAD_DIR, default: DEFAULT_DOWNLOAD_DIR });
});

test('a stored directory is applied at worker start; invalid ones fall back', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-dir-'));
  for (const [saved, expected] of [
    [dir, dir],
    ['relative/dir', DEFAULT_DOWNLOAD_DIR],   // not absolute → default
    ['a\0b', DEFAULT_DOWNLOAD_DIR],           // control character → default
    ['', DEFAULT_DOWNLOAD_DIR],               // empty → default
    [null, DEFAULT_DOWNLOAD_DIR],             // missing → default
  ]) {
    const host = hostStub();
    if (saved !== null) await host.storage.set(MEDIA_DIR_KEY, saved);
    await startWorker(host, { ilink: new ILink(async () => { throw new Error('服务不应被访问'); }),
      bot: { bots: async () => [] }, pause: async () => {} });
    assert.equal((await host.bridge.request('binding.mediaDir', {})).dir, expected);
    await deactivate();
  }
});

test('saving a valid directory persists it and applies it to the running worker', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-dir-'));
  const host = await boot(t);
  assert.deepEqual(await host.bridge.request('binding.mediaDir.save', { dir }),
    { dir, default: DEFAULT_DOWNLOAD_DIR });
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), dir);
  assert.equal((await host.bridge.request('binding.mediaDir', {})).dir, dir);
  // A restarted worker on the same storage picks the saved directory up.
  await deactivate();
  await startWorker(host, { ilink: new ILink(async () => { throw new Error('服务不应被访问'); }),
    bot: { bots: async () => [] }, pause: async () => {} });
  t.after(() => deactivate());
  assert.equal((await host.bridge.request('binding.mediaDir', {})).dir, dir);
});

test('invalid directories are rejected with a clear error and change nothing', async t => {
  const host = await boot(t);
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bridge-dir-'));
  // A regular file used as a parent path: creatable never, deterministic failure.
  const blocked = join(dir, 'file');
  await writeFile(blocked, 'x', { mode: 0o600 });
  const cases = [['', '请填写'], ['   ', '请填写'], ['relative/dir', '绝对路径'],
    ['a\0b', '非法字符'], [42, '请填写'], [join(blocked, 'sub'), '无法创建或不可写']];
  for (const [value, expected] of cases) {
    await assert.rejects(() => host.bridge.request('binding.mediaDir.save', { dir: value }),
      error => {
        assert.match(String(error?.message || error), new RegExp(expected));
        return true;
      });
  }
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), null);
  assert.equal((await host.bridge.request('binding.mediaDir', {})).dir, DEFAULT_DOWNLOAD_DIR);
  // A trailing slash is stored verbatim; downloads resolve it per attachment.
  const withSlash = dir + '/';
  await host.bridge.request('binding.mediaDir.save', { dir: withSlash });
  assert.equal(await host.storage.get(MEDIA_DIR_KEY), withSlash);
});
