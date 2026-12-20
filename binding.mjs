// QR login, PIN verification and receive-loop lifecycle. Adapted from
// loqiu/Orca-WeChat-Bridge (MIT, Copyright (c) 2026 loqiu); v1 moves the
// getupdates cursor to storage:own, renders the QR as an SVG data URL in the
// worker (qr-svg.mjs from WoYun520/orca-mira-plugins, MIT) and tracks the
// peer→chat session mapping in the panel view.
import { randomUUID } from 'node:crypto';
import { access, constants, mkdir, realpath } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { LOGIN_ORIGIN, nonempty, serviceOrigin } from './ilink.mjs';
import { Receiver } from './delivery.mjs';
import { DEFAULT_DOWNLOAD_DIR, Media } from './media.mjs';
import { renderQrSvgDataUrl } from './qr-svg.mjs';

// storage:own key of the panel-configured media download directory (v0.2.2).
// Missing or invalid values fall back to media.mjs's DEFAULT_DOWNLOAD_DIR.
export const MEDIA_DIR_KEY = 'media.downloadDir';

// Status-bar text for the phase the panel labels show. The manifest's
// contributes.statusBarItems entry keeps this worker running while the plugin
// is enabled, so the receive loop survives the panel closing.
const STATUS_TEXT = { idle: '未绑定', loading: '正在获取二维码', waiting: '等待扫码', pin: '等待输入 PIN',
  verifying: '正在验证 PIN', scanned: '已扫码，等待微信确认', expired: '二维码已过期', saving: '正在保存绑定',
  connected: '已连接微信', disconnecting: '正在断开绑定', disconnected: '已断开',
  'disconnect-error': '断开未完成', error: '连接失败，请重新扫码' };
const BUSY_PHASES = new Set(['loading', 'waiting', 'pin', 'verifying', 'scanned', 'saving', 'disconnecting']);

export class Binding {
  constructor({ ilink, media, bot, host, mailbox, now = Date.now, pause = (ms, signal) => sleep(ms, undefined, { signal }),
    trace, downloadDir, statusBarId = 'wechat-status', mailboxWatchMs = 20000 }) {
    Object.assign(this, { ilink, bot, host, mailbox, now, pause, trace, statusBarId, mailboxWatchMs,
      qrPainter: renderQrSvgDataUrl });
    this.media = media || new Media({ transport: ilink.transport, downloadDir });
    this.view = { phase: 'idle' };
    this.life = new AbortController();
    this.unknowns = new Map();
    this.paintBroken = false;
    // Load the configured download dir before the receive loop resumes, so
    // restored connections download into it from the first message on.
    this.ready = this.loadDownloadDir().then(() => this.restore());
  }
  // Worker-start read of the panel-configured media download directory. Only
  // valid absolute paths are applied; anything else (or a failed read) keeps
  // the default, so a broken setting can never break startup.
  async loadDownloadDir() {
    try {
      const saved = await this.host.storage.get(MEDIA_DIR_KEY);
      const dir = typeof saved === 'string' ? saved.trim() : '';
      if (!dir) return;
      if (isAbsolute(dir) && !dir.includes('\0')) { this.media.downloadDir = dir; return; }
      this.host.log?.('媒体下载目录设置无效（需为绝对路径），已回退默认目录');
    } catch (error) {
      this.host.log?.('读取媒体下载目录设置失败，使用默认目录：' +
        String(error?.message || error).slice(0, 120));
    }
  }
  // Panel read of the effective media download directory. Awaits the startup
  // load so the value shown is the one downloads actually use.
  async mediaDir() {
    await this.ready;
    return { dir: this.media.downloadDir, default: DEFAULT_DOWNLOAD_DIR };
  }
  // Panel save of the media download directory. Validates the path (absolute,
  // creatable, writable — nonexistent directories are created), persists it and
  // applies it at once: downloads resolve media.downloadDir per attachment, so
  // later media lands in the new directory without a rescan or reinstall.
  async saveMediaDir(value) {
    await this.ready;
    const dir = typeof value === 'string' ? value.trim() : '';
    if (!dir) throw new Error('请填写媒体下载目录');
    if (dir.includes('\0')) throw new Error('目录路径包含非法字符');
    if (!isAbsolute(dir)) throw new Error('必须是绝对路径：Linux/macOS 以 / 开头，Windows 以盘符或 \\\\ 开头');
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await access(await realpath(dir), constants.W_OK);
    } catch (error) {
      throw new Error('目录无法创建或不可写：' + String(error?.message || error).slice(0, 120));
    }
    await this.host.storage.set(MEDIA_DIR_KEY, dir);
    this.media.downloadDir = dir;
    return { dir, default: DEFAULT_DOWNLOAD_DIR };
  }
  async restore() {
    const stored = await this.host.secrets.get('binding');
    if (!stored || this.life.signal.aborted) return;
    const account = JSON.parse(stored);
    if (account.disconnected) {
      await this.host.storage.delete('cursor.' + account.disconnected);
      this.show({ phase: 'disconnected' });
    } else await this.receive(account, true);
  }
  show(view) {
    this.view = view;
    this.paint();
    this.host.panels.post('binding.changed', view);
  }
  // Reflects the bridge state on the manifest's status bar item. The item is
  // what keeps this worker alive while the plugin is enabled (panels close,
  // the status bar does not), so it doubles as the keep-alive contribution.
  paint() {
    const call = this.host?.host?.call;
    if (typeof call !== 'function' || this.paintBroken) return;
    const view = this.view || { phase: 'idle' };
    const unknown = Array.isArray(view.unknown) ? view.unknown.length : 0;
    const mails = Array.isArray(view.mails) ? view.mails.length : 0;
    const sessions = Array.isArray(view.sessions) ? view.sessions.length : 0;
    let tone = 'neutral', text = '微信桥';
    if (view.phase === 'connected') { tone = 'success'; text = '微信桥 · 已连接'; }
    else if (view.phase === 'error' || view.phase === 'disconnect-error') { tone = 'danger'; text = '微信桥 · 异常'; }
    else if (BUSY_PHASES.has(view.phase)) tone = 'accent';
    if (unknown + mails > 0) { tone = 'warning'; text = '微信桥 · ' + (unknown + mails) + ' 条待处理'; }
    const tooltip = (STATUS_TEXT[view.phase] || '未绑定') +
      (view.phase === 'connected' ? '，' + sessions + ' 个会话' : '') +
      '。插件启用期间后台收信，面板可关闭；待处理条目请在面板中重投或忽略。';
    call('statusBar.update', { id: this.statusBarId, text, tone, tooltip })
      .catch(error => {
        // One missing item id (older manifest, disabled status bar) must never
        // break the receive loop; log it once and stop painting.
        this.paintBroken = true;
        this.host.log?.('状态栏更新失败（已停用）：' + String(error?.message || error).slice(0, 160));
      });
  }
  // The plugin's reply mailbox terminal is deliverable only while its pane is
  // live; the platform has no durable plugin mailbox (only active Run/Dispatch
  // mailboxes are). With the worker kept alive by the status bar item, this
  // watch recreates a closed pane within one interval instead of waiting for
  // the next WeChat message to re-ensure it — and reconciles the inbox on the
  // same tick, so late or unattributable reply mails surface without waiting
  // for the next WeChat message to open a claim loop.
  async watchMailbox(signal) {
    while (!signal.aborted) {
      try { await this.mailbox?.ensure?.(); } catch { /* ensure never rejects */ }
      const receiver = this.connection?.receiver;
      if (receiver && !signal.aborted) {
        try { await receiver.sweepMailbox(signal); }
        catch { /* per-tick: a failed sweep retries on the next tick */ }
      }
      await sleep(this.mailboxWatchMs, undefined, { signal }).catch(() => {});
    }
  }
  async listSessions(account) {
    const prefix = 'chat.' + account.epoch + '.';
    const sessions = [];
    for (const key of await this.host.storage.keys()) {
      if (typeof key === 'string' && key.startsWith(prefix)) {
        sessions.push({ peer: key.slice(prefix.length), chat: await this.host.storage.get(key) });
      }
    }
    return sessions;
  }
  expire() {
    clearTimeout(this.expiryTimer);
    this.pending?.controller.abort();
    this.pending = null;
    this.show({ phase: 'expired' });
  }
  active(login) {
    if (this.life.signal.aborted || login !== this.pending) return false;
    if (login.expires <= this.now()) { this.expire(); return false; }
    return true;
  }
  state() {
    if (this.pending && this.view.phase !== 'saving') this.active(this.pending);
    return this.view;
  }
  async start(botId) {
    await this.ready;
    if (this.connection || this.view.phase === 'saving') throw new Error('绑定已确认');
    this.pending?.controller.abort();
    const controller = new AbortController();
    const login = { id: randomUUID(), bot: botId, origin: LOGIN_ORIGIN, controller,
      signal: controller.signal, expires: this.now() + 300000 };
    this.pending = login;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => {
      if (this.pending === login && this.view.phase !== 'saving') this.expire();
    }, 300000);
    this.show({ phase: 'loading', bot: botId });
    try {
      if (!(await this.bot.bots()).some(b => b.id === botId)) throw new Error('Bot 不可用');
      if (!this.active(login)) return this.view;
      const qr = await this.ilink.qr(login.signal);
      if (!this.active(login)) return this.view;
      if (!nonempty(qr.qrcode) || !nonempty(qr.qrcode_img_content)) throw new Error('微信未返回二维码');
      login.ticket = qr.qrcode;
      login.content = this.qrRender(qr.qrcode_img_content);
      this.loginState(login, 'waiting');
      void this.poll(login);
    } catch {
      if (this.active(login)) this.stopLogin('error');
    }
    return this.view;
  }
  // The WeChat service returns the QR payload as text; render it locally into
  // an SVG data URL so no image ever leaves the machine (qr-svg.mjs).
  qrRender(content) {
    return this.qrPainter(content, 6, 3);
  }
  loginState(login, phase) {
    this.show({ phase, bot: login.bot, generation: login.id, qr: login.content });
  }
  stopLogin(phase) {
    clearTimeout(this.expiryTimer);
    this.pending?.controller.abort();
    this.pending = null;
    this.show({ phase });
  }
  pin(generation, value) {
    const login = this.pending;
    if (!login || !this.active(login) || this.view.phase !== 'pin' || generation !== login.id ||
        typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('验证码无效或二维码已过期');
    this.loginState(login, 'verifying');
    void this.poll(login, value);
    return this.view;
  }
  async poll(login, pin) {
    try {
      while (this.active(login)) {
        let response;
        try { response = await this.ilink.poll(login, pin); }
        catch {
          if (!this.active(login)) return;
          await this.pause(1000, login.signal);
          continue;
        }
        if (!this.active(login)) return;
        const status = response.status;
        if (typeof status === 'string' && status.includes('need_verifycode')) {
          this.loginState(login, 'pin');
          return;
        }
        if (status === 'confirmed') {
          if (![response.bot_token, response.ilink_bot_id, response.ilink_user_id].every(nonempty)) {
            this.stopLogin('error'); return;
          }
          const account = { token: response.bot_token, owner: response.ilink_user_id,
            account: response.ilink_bot_id, origin: serviceOrigin(response.baseurl || LOGIN_ORIGIN),
            bot: login.bot, epoch: login.id };
          this.show({ phase: 'saving', bot: login.bot });
          clearTimeout(this.expiryTimer);
          await this.host.secrets.set('binding', JSON.stringify(account));
          if (this.life.signal.aborted) return;
          this.pending = null;
          await this.receive(account);
          return;
        }
        if (status === 'expired' || status === 'verify_code_blocked') { this.expire(); return; }
        if (status === 'scaned_but_redirect') login.origin = serviceOrigin('https://' + response.redirect_host);
        else if (status === 'scaned') { pin = undefined; this.loginState(login, 'scanned'); }
        else if (status !== 'wait') { this.stopLogin('error'); return; }
        await this.pause(800, login.signal);
      }
    } catch {
      if (login === this.pending && !this.life.signal.aborted) this.stopLogin('error');
    }
  }
  async receive(account, restored = false) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.life.signal]);
    this.unknowns = new Map();
    const connected = async () => this.show({ phase: 'connected', bot: account.bot, generation: account.epoch,
      sessions: await this.listSessions(account),
      unknown: Array.from(this.unknowns, ([key, entry]) => ({ key, ...entry })),
      mails: await receiver.mailView() });
    const receiver = new Receiver({ account, ilink: this.ilink, media: this.media, bot: this.bot,
      secrets: this.host.secrets, storage: this.host.storage, trace: this.trace, pause: this.pause,
      log: message => this.host.log?.(message), now: this.now,
      onMapping: () => { if (this.view.phase === 'connected') void connected(); },
      onUnknown: (key, entry) => {
        if (signal.aborted || this.unknowns.get(key)?.stage === entry.stage) return;
        this.unknowns.set(key, entry);
        if (this.view.phase === 'connected') void connected();
      },
      onResolved: key => {
        if (signal.aborted || !this.unknowns.delete(key)) return;
        if (this.view.phase === 'connected') void connected();
      },
      onMails: () => { if (this.view.phase === 'connected') void connected(); } });
    this.connection = { controller, receiver, epoch: account.epoch, signal, refresh: connected };
    // Bring the reply mailbox up with the connection, not with the first message,
    // and keep re-ensuring it in the background (see watchMailbox).
    void this.mailbox?.ensure?.();
    void this.watchMailbox(signal).catch(() => {});
    if (restored) await receiver.recover(signal);
    if (signal.aborted) return;
    // Heal parked definite-failure dispatches once per worker start (detached:
    // a slow replay must not delay the receive loop or the connected view).
    void receiver.drainParked(signal).catch(error => {
      if (!signal.aborted) this.host.log?.('启动重试派工中断：' + String(error?.message || error).slice(0, 120));
    });
    // Reconcile the reply mailbox once at startup too: mails that arrived
    // while no ticket was in flight surface in the panel without waiting for
    // the first keep-alive tick.
    void receiver.sweepMailbox(signal).catch(error => {
      if (!signal.aborted) this.host.log?.('回信邮箱对账中断：' + String(error?.message || error).slice(0, 120));
    });
    await connected();
    this.running = receiver.run(signal).catch(async error => {
      if (signal.aborted) return;
      if (error.sessionExpired) await this.host.secrets.delete('binding');
      if (signal.aborted) return;
      this.connection = null;
      this.show({ phase: 'error' });
    });
  }
  // Panel-initiated replay of a parked request (dispatch retry queue or
  // send-unknown); see Receiver.redeliver.
  async redeliver(key) {
    const connection = this.connection;
    if (!connection || !connection.receiver) throw new Error('当前未连接，无法重投');
    const settled = await connection.receiver.redeliver(key, connection.signal);
    if (settled) this.unknowns.delete(key);
    await connection.refresh?.();
    return this.view;
  }
  // Panel-initiated dismissal of a parked request (dispatch retry queue,
  // send-unknown, legacy stubs); see Receiver.ignoreDispatch.
  async ignore(key) {
    const connection = this.connection;
    if (!connection || !connection.receiver) throw new Error('当前未连接');
    if (typeof key !== 'string' || !key) throw new Error('缺少待忽略记录的标识');
    await connection.receiver.ignoreDispatch(key);
    this.unknowns.delete(key);
    await connection.refresh?.();
    return this.view;
  }
  // Panel-initiated WeChat delivery of a late reply mail from the pending
  // mailbox list; see Receiver.redeliverMail.
  async mailRedeliver(id) {
    const connection = this.connection;
    if (!connection || !connection.receiver) throw new Error('当前未连接，无法补发');
    if (typeof id !== 'string' || !id) throw new Error('缺少待处理回信的标识');
    await connection.receiver.redeliverMail(id, connection.signal);
    await connection.refresh?.();
    return this.view;
  }
  // Panel-initiated dismissal of a pending reply mail; see Receiver.ignoreMail.
  async mailIgnore(id) {
    const connection = this.connection;
    if (!connection || !connection.receiver) throw new Error('当前未连接');
    if (typeof id !== 'string' || !id) throw new Error('缺少待处理回信的标识');
    await connection.receiver.ignoreMail(id);
    await connection.refresh?.();
    return this.view;
  }
  async disconnect(generation) {
    const connection = this.connection;
    if (!connection || generation !== connection.epoch) throw new Error('绑定已变更');
    if (connection.disconnecting) return connection.disconnecting;
    connection.controller.abort();
    this.show({ phase: 'disconnecting', generation });
    connection.disconnecting = (async () => {
      // Replace the credential and persist revocation in the same secret write.
      await this.host.secrets.set('binding', JSON.stringify({ disconnected: generation }));
      await connection.receiver.cursorWrite?.catch(() => {});
      await this.host.storage.delete('cursor.' + generation);
      this.connection = null;
      this.show({ phase: 'disconnected' });
      return this.view;
    })();
    try { return await connection.disconnecting; } catch (error) {
      connection.disconnecting = null;
      this.show({ phase: 'disconnect-error', generation });
      throw error;
    }
  }
  close() {
    clearTimeout(this.expiryTimer);
    this.life.abort();
    this.pending?.controller.abort();
    return this.running;
  }
}
