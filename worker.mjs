// Plugin worker entry. Handler wiring is adapted from
// loqiu/Orca-WeChat-Bridge (MIT, Copyright (c) 2026 loqiu).
import { Binding } from './binding.mjs';
import { ILink } from './ilink.mjs';
import { BotSession } from './orca.mjs';
import { Mailbox } from './mailbox.mjs';

let current;
export function startWorker(host, options = {}) {
  // The worker API nests the host-call gateway under `host.host`.
  const call = host.host?.call;
  const mailbox = options.mailbox ?? (typeof call === 'function' ?
    new Mailbox({ call, storage: host.storage, log: host.log }) : null);
  const bot = options.bot || new BotSession(undefined, undefined, mailbox);
  if (mailbox && bot instanceof BotSession && !bot.mailbox) bot.mailbox = mailbox;
  current = new Binding({ ilink: new ILink(), ...options, bot, host, mailbox });
  const binding = current;
  // Panel handlers log their failures: the sidebar only shows a generic notice.
  const handles = (name, run) => async (...args) => {
    try { return await run(...args); }
    catch (error) {
      host.log?.(`${name} 失败：${String(error?.message || error).slice(0, 160)}`);
      throw error;
    }
  };
  host.panels.handle('binding.state', handles('binding.state', async () => {
    await binding.ready;
    return binding.state();
  }));
  host.panels.handle('binding.bots', handles('binding.bots', () => bot.bots()));
  host.panels.handle('binding.start', handles('binding.start', ({ bot }) => binding.start(bot)));
  host.panels.handle('binding.disconnect', handles('binding.disconnect', ({ generation }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏断开');
    return binding.disconnect(generation);
  }));
  host.panels.handle('binding.pin', handles('binding.pin', ({ generation, pin }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏输入');
    return binding.pin(generation, pin);
  }));
  host.panels.handle('binding.redeliver', handles('binding.redeliver', ({ key }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏操作');
    if (typeof key !== 'string' || !key) throw new Error('缺少待重投记录的标识');
    return binding.redeliver(key);
  }));
  host.panels.handle('binding.ignore', handles('binding.ignore', ({ key }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏操作');
    if (typeof key !== 'string' || !key) throw new Error('缺少待忽略记录的标识');
    return binding.ignore(key);
  }));
  host.panels.handle('binding.mailRedeliver', handles('binding.mailRedeliver', ({ id }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏操作');
    if (typeof id !== 'string' || !id) throw new Error('缺少待处理回信的标识');
    return binding.mailRedeliver(id);
  }));
  host.panels.handle('binding.mailIgnore', handles('binding.mailIgnore', ({ id }, { panel }) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'wechat') throw new Error('请在微信侧栏操作');
    if (typeof id !== 'string' || !id) throw new Error('缺少待处理回信的标识');
    return binding.mailIgnore(id);
  }));
  host.panels.handle('binding.mediaDir', handles('binding.mediaDir', () => binding.mediaDir()));
  host.panels.handle('binding.mediaDir.save', handles('binding.mediaDir.save',
    ({ dir }) => binding.saveMediaDir(dir)));
  return binding.ready;
}
export default function activate(host) { return startWorker(host); }
export function deactivate() { return current?.close(); }
