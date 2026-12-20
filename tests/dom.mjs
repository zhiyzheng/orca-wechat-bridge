// jsdom-backed panel loader. Kept apart from helpers.mjs because Orca's plugin
// test loader forbids external packages; only the node --test suites use this.
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

export async function sidebar(bridge) {
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'dangerously', beforeParse(window) {
    window.orca = { plugin: bridge };
    window.TextEncoder = TextEncoder;
  } });
  const doc = dom.window.document;
  return { doc, close: () => dom.window.close(),
    submit(id) { doc.getElementById(id).dispatchEvent(new dom.window.Event('submit', { cancelable: true })); } };
}
