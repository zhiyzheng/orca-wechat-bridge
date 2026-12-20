// The reply mailbox: a live terminal pane this plugin owns, so Orca can route
// the bot's `orchestration reply` back to the bridge. Orca 1.4.x delivers a
// reply only to a handle that has a live pane or a durable Run/Dispatch
// mailbox; a self-declared `plugin:<id>` handle has neither, so every reply
// failed with terminal_not_found. The bridge therefore sends each handoff
// `--from` its own background terminal (host `terminal.create`), persists that
// handle in storage:own and re-adopts it after a worker restart, so replies
// keep routing across restarts until the plugin is disabled (Orca closes a
// plugin's terminals when it is disabled or removed).
export const MAILBOX_KEY = 'mailbox.terminal';
const handleShape = /^term_[a-f\d-]{10,64}$/;

export class Mailbox {
  constructor({ call, storage, platform = process.platform, now = Date.now, log = () => {} }) {
    Object.assign(this, { call, storage, platform, now, log });
    this.handle = null;
    this.workspaceId = null;
    this.acquiring = null;
  }
  // Never rejects: a degraded mailbox only means replies fall back to the
  // legacy unroutable handle while receiving keeps working.
  async ensure() {
    if (typeof this.call !== 'function') return null;
    if (!this.acquiring) {
      this.acquiring = this.refresh().catch(error => {
        this.log('回信邮箱终端不可用：' + String(error?.message || error).slice(0, 200));
        return null;
      }).finally(() => { this.acquiring = null; });
    }
    return this.acquiring;
  }
  // The memoized handle without a liveness round-trip, for frequent readers.
  peek() {
    return this.handle;
  }
  async refresh() {
    if (this.handle && await this.live(this.workspaceId, this.handle)) return this.handle;
    const stored = await this.storage.get(MAILBOX_KEY);
    if (stored && stored.handle !== this.handle && typeof stored.workspaceId === 'string' &&
        await this.live(stored.workspaceId, stored.handle)) {
      this.handle = stored.handle;
      this.workspaceId = stored.workspaceId;
      return this.handle;
    }
    const workspace = await this.pickWorkspace();
    const { terminalId } = await this.call('terminal.create', {
      workspaceId: workspace.id,
      title: '微信双向桥 · 回信邮箱',
      ...(this.platform === 'win32' ? {} : { command: 'sleep infinity' }),
    });
    if (typeof terminalId !== 'string' || !handleShape.test(terminalId)) {
      throw new Error('Orca 未返回回信邮箱终端句柄');
    }
    this.handle = terminalId;
    this.workspaceId = workspace.id;
    await this.storage.set(MAILBOX_KEY, { handle: terminalId, workspaceId: workspace.id, createdAt: this.now() });
    this.log('回信邮箱终端已建立，回复将路由回该面板');
    return terminalId;
  }
  async pickWorkspace() {
    const { workspaces } = await this.call('workspace.list');
    const local = (workspaces || []).filter(w => typeof w.id === 'string' && w.id && (w.hostId ?? 'local') === 'local');
    // A folder workspace is a stable, unobtrusive home for the hidden pane.
    const workspace = local.find(w => w.kind === 'folder') ?? local[0];
    if (!workspace) throw new Error('没有可放置回信邮箱终端的工作区');
    return workspace;
  }
  async live(workspaceId, handle) {
    if (typeof workspaceId !== 'string' || !handleShape.test(handle)) return false;
    try {
      const { terminals } = await this.call('terminal.list', { workspaceId });
      return (terminals || []).some(t => t.id === handle);
    } catch {
      return false;
    }
  }
}
