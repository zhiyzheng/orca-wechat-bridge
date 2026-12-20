// Manifest contract tests (v2 hardening): `contributes.statusBarItems` is the
// platform's keep-alive hook — Orca starts a plugin's worker when it is
// enabled and keeps it running while it stays enabled when the manifest
// declares `main` plus status bar items, so the receive loop survives the
// panel closing. These tests pin that the manifest keeps declaring it and
// that the version/permissions match what v2 needs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('the manifest declares the keep-alive status bar item and v2 version', async () => {
  const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '0.3.0');
  assert.equal(manifest.execution, 'trusted-worker');
  assert.ok(manifest.main, 'the worker entry must stay for the status bar keep-alive to apply');
  const items = manifest.contributes.statusBarItems || [];
  assert.deepEqual(items.map(item => item.id), ['wechat-status']);
  assert.ok(items[0].text, 'the item needs initial text so it renders before the first paint');
  assert.ok(items[0].icon, 'the item needs an icon');
  // The same capabilities as v1: the status bar update needs none of its own.
  assert.deepEqual(manifest.capabilities.map(c => c.kind).sort(),
    ['secrets:own', 'storage:own', 'terminal:send', 'workspace:read']);
});
