// Inbound delivery: long-poll WeChat, download media, hand each message to the
// peer's dedicated Orca chat, attribute the reply and send it back. The loop,
// dedupe and attribution strategy are adapted from loqiu/Orca-WeChat-Bridge
// (MIT, Copyright (c) 2026 loqiu); v1 adds all-type message bodies, media
// downloads, per-peer session mapping and a storage-held cursor; v2 adds the
// dispatch retry queue (bounded auto-retry with exponential backoff, then a
// panel-visible parked list with manual redelivery).
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { CliError, hash } from './orca.mjs';
import { inbound } from './ilink.mjs';

const paused = (ms, signal) => sleep(ms, undefined, { signal });
const finalStages = new Set(['refused', 'sending', 'sent', 'send-unknown', 'submitting', 'dispatch-unknown', 'dispatch-failed']);
const labels = { image: '[图片]', video: '[视频]', file: '[文件]' };
// How long a mail-only request tolerates a done-but-silent turn before giving
// up: after immediate delivery the bot picks the handoff up at once, so a long
// done stretch means it finished without mailing anything back.
const REPLY_GRACE_MS = 180000;
// A handoff the CLI definitely refused (the process answered, nothing was
// sent) is retried verbatim with exponential backoff before it parks.
const DISPATCH_ATTEMPTS = 3;
const DISPATCH_BACKOFF_MS = [5000, 20000];
// storage:own keys of the mailbox-reconciliation pending list and the ignore
// tombstones (v0.2.3). Inbox reads never mark mail handled, so ignoring or
// redelivering a mail must be remembered or later sweeps would re-park it.
export const MAIL_PENDING_KEY = 'mailbox.pending';
export const MAIL_IGNORED_KEY = 'mailbox.ignored';
const MAIL_PENDING_MAX = 50;
const MAIL_IGNORED_MAX = 200;
// storage:own key of the parked-dispatch ignore tombstones (v0.2.4). The
// request record itself stays in storage — deleting it would let a later
// WeChat page replay re-dispatch the message from scratch — so every
// automatic pull-up (startup recover, startup drain, batch replay) must
// consult the tombstone instead.
export const DISPATCH_IGNORED_KEY = 'dispatch.ignored';
const DISPATCH_IGNORED_MAX = 200;
const mailReasonLabels = { 'ticket-closed': '票已完结后的迟到回信', unattributed: '归属不到的回信' };

const describeError = error => {
  const text = String(error?.message || error || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 160);
  return error?.code ? String(error.code) + '：' + text : text;
};
const summarize = body => {
  const text = String(body || '').replace(/\s+/g, ' ').trim();
  return text.length > 80 ? text.slice(0, 80) + '…' : text;
};

// Merge reply-mail bodies oldest first, with the same NO_REPLY rules the
// chat-text channel applies to trailing assistant segments.
function mailVerdict(replies) {
  const parts = [];
  for (const [index, reply] of replies.entries()) {
    const text = typeof reply.body === 'string' ? reply.body : '';
    if (text === 'NO_REPLY') {
      if (index !== replies.length - 1) return { reason: 'ambiguous-control', state: 'done', limited: false };
    } else if (text.length) parts.push(text);
  }
  if (!parts.length) return { reason: 'no-visible-body', state: 'done', limited: false };
  return { reason: 'complete', state: 'done', limited: false, anchor: null, parts, body: parts.join('\n\n') };
}

// One receiver per confirmed account. Batches, handoffs and sends run in arrival
// order. The cursor advances only after the whole batch, allowing a restarted
// worker to resume a receipt. Media downloads happen before state changes:
// they are idempotent GETs, so a crash mid-download simply replays the batch.
export class Receiver {
  constructor({ account, secrets, storage, bot, ilink, media, trace = () => {}, pause = paused,
    log = () => {}, now = Date.now, onUnknown = () => {}, onMapping = () => {}, onResolved = () => {},
    onMails = () => {} }) {
    Object.assign(this, { account, secrets, storage, bot, ilink, media, trace, pause, log, now,
      onUnknown, onMapping, onResolved, onMails });
    this.botKey = hash(JSON.stringify([account.epoch, account.bot]));
  }
  async recover(signal) {
    const ignored = new Set(await this.storage.get(DISPATCH_IGNORED_KEY) || []);
    for (const entryKey of await this.storage.keys()) {
      signal.throwIfAborted();
      if (!entryKey.startsWith('request.')) continue;
      const record = await this.storage.get(entryKey);
      if (record?.bot !== this.botKey) continue;
      if (record.stage === 'observing') {
        // A worker restart mid-conversation must not strand the reply: resume
        // the observation with the persisted WeChat routing. Runs detached, so
        // a slow settle never delays the receive loop.
        const { ticket, outbox } = record;
        if (typeof outbox?.peer !== 'string' || typeof outbox?.context !== 'string' ||
            typeof outbox?.session !== 'string' || typeof ticket?.chat !== 'string' ||
            typeof ticket?.request !== 'string') continue;
        void this.observeLoop(entryKey, record, outbox.peer, outbox.session, outbox.context, signal)
          .catch(error => { if (!signal.aborted && !error.sessionExpired) this.trace({ event: 'resume-failed', key: entryKey.slice('request.'.length), error: String(error?.message || error).slice(0, 120) }); });
        continue;
      }
      // A dismissed parked entry stays parked silently: the tombstone keeps
      // this startup re-listing from overriding the person's decision.
      if (ignored.has(entryKey.slice('request.'.length))) continue;
      await this.reportUnknown(entryKey, record);
    }
  }
  async reportUnknown(entryKey, record) {
    let stage = record.stage;
    if (stage === 'submitting') stage = 'dispatch-unknown';
    if (stage === 'sending') stage = 'send-unknown';
    if (stage !== 'dispatch-unknown' && stage !== 'send-unknown' && stage !== 'dispatch-failed') return;
    if (stage !== record.stage || record.bot !== this.botKey) {
      await this.storage.set(entryKey, { ...record, bot: this.botKey, stage });
    }
    this.onUnknown(entryKey.slice('request.'.length), {
      stage,
      summary: typeof record.summary === 'string' ? record.summary : '',
      updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt
        : (Number.isFinite(record.createdAt) ? record.createdAt : null),
    });
  }
  // Panel-initiated replay of a parked request: redo the handoff (the person
  // decides for unknown outcomes; definite failures are simply replayed) or
  // the WeChat send. A replayed handoff returns to the normal observation.
  async redeliver(key, signal) {
    signal.throwIfAborted();
    const entryKey = 'request.' + key;
    const record = await this.storage.get(entryKey);
    if (!record || record.bot !== this.botKey) throw new Error('没有这条待处理的记录');
    if (record.stage === 'send-unknown') {
      if (typeof record.reply !== 'string' || !record.reply ||
          typeof record.outbox?.peer !== 'string' || typeof record.outbox?.context !== 'string') {
        throw new Error('该记录缺少回复正文或微信路由（旧格式），无法重发');
      }
      const attempts = (Number.isInteger(record.attempts) ? record.attempts : 1) + 1;
      await this.storage.set(entryKey, { ...record, stage: 'sending', attempts });
      let stage;
      try {
        await this.ilink.send(this.account, { peer: record.outbox.peer, context: record.outbox.context },
          record.reply, key, signal, async () => {
            await this.storage.set(entryKey, { ...record, stage: 'sending', attempts });
          });
        stage = 'sent';
      } catch {
        stage = 'send-unknown';
      }
      await this.storage.set(entryKey, { ...record, stage, attempts });
      this.trace({ event: stage, key, redelivered: true, attempts });
      return stage === 'sent';
    }
    if (record.stage !== 'dispatch-failed' && record.stage !== 'dispatch-unknown') {
      throw new Error('该记录不在可重投状态');
    }
    if (typeof record.body !== 'string' || !record.body || typeof record.outbox?.peer !== 'string') {
      throw new Error('该记录缺少投递正文（旧格式），无法重投');
    }
    if (record.stage === 'dispatch-failed' && Number.isInteger(record.attempts) &&
        record.attempts > 0 && record.attempts < DISPATCH_ATTEMPTS) {
      // The batch replay (the cursor never advanced past an unfinished retry)
      // auto-resumes these records; a manual replay on top could dispatch twice.
      throw new Error('该记录还有自动重试余量（' + record.attempts + '/' + DISPATCH_ATTEMPTS +
        '），重启后微信侧重放会自动续试');
    }
    return this.replay(entryKey, record, signal);
  }
  // Re-run one parked handoff through the fixed dispatch path and hand it back
  // to the normal observation. Safe for definite refusals (nothing was ever
  // sent); the caller decides for unknown outcomes.
  async replay(entryKey, record, signal) {
    signal.throwIfAborted();
    const key = entryKey.slice('request.'.length);
    this.log('重投派工（' + key.slice(0, 8) + '，已试 ' + (record.attempts || 0) + ' 次）');
    const chat = await this.storage.get('chat.' + this.account.epoch + '.' + record.outbox.peer);
    const baseline = await this.bot.boundary(chat).catch(() => null);
    const ticket = await this.submitWithBusy(this.account.bot, chat, randomUUID(), record.body, baseline, key, signal);
    const next = { stage: 'observing', bot: this.botKey, signature: record.signature, body: record.body, ticket,
      outbox: record.outbox, attempts: 0 };
    await this.storage.set(entryKey, next);
    this.trace({ event: 'redelivered', key, attempts: (Number.isInteger(record.attempts) ? record.attempts : 0) + 1 });
    this.log('重投派工成功（' + key.slice(0, 8) + '）→ 会话 ' + String(ticket.chat).slice(0, 8) + '…');
    this.onResolved(key);
    void this.observeLoop(entryKey, next, record.outbox.peer, record.outbox.session || '', record.outbox.context, signal)
      .catch(error => { if (!signal.aborted && !error.sessionExpired) this.trace({ event: 'redeliver-failed', key, error: String(error?.message || error).slice(0, 120) }); });
    return true;
  }
  // One startup replay per definitely-refused dispatch: a fixed dispatch (or a
  // recovered bot) heals parked records without anyone clicking. Unknown
  // outcomes stay parked — a replay could deliver twice. Only exhausted
  // records drain: a crash mid-backoff leaves attempts unspent, and the batch
  // replay (the cursor never advanced past it) owns resuming those. Runs
  // detached, so a slow replay never delays the receive loop.
  async drainParked(signal) {
    const ignored = new Set(await this.storage.get(DISPATCH_IGNORED_KEY) || []);
    for (const entryKey of await this.storage.keys()) {
      signal.throwIfAborted();
      if (!entryKey.startsWith('request.')) continue;
      const record = await this.storage.get(entryKey);
      if (record?.bot !== this.botKey || record.stage !== 'dispatch-failed' ||
          (Number.isInteger(record.attempts) ? record.attempts : 0) < DISPATCH_ATTEMPTS ||
          typeof record.body !== 'string' || !record.body || typeof record.outbox?.peer !== 'string') continue;
      const key = entryKey.slice('request.'.length);
      if (ignored.has(key)) continue; // dismissed by the person: never auto-redelivered

      this.log('启动重试派工（' + key.slice(0, 8) + '，此前失败 ' + (record.attempts || 0) + ' 次：' +
        (record.error || '未知错误').slice(0, 120) + '）');
      try {
        await this.replay(entryKey, record, signal);
        this.trace({ event: 'drained', key });
      } catch (error) {
        if (signal.aborted) return;
        const described = describeError(error);
        await this.storage.set(entryKey, { ...record, attempts: (record.attempts || 0) + 1,
          updatedAt: this.now(), error: '启动重试仍失败：' + described });
        this.log('启动重试派工失败（' + key.slice(0, 8) + '）：' + described + '；保留在待处理列表。');
        this.trace({ event: 'drain-failed', key, error: described });
        this.onUnknown(key, { stage: 'dispatch-failed',
          summary: typeof record.summary === 'string' ? record.summary : '', updatedAt: this.now() });
      }
    }
  }
  // Panel-initiated dismissal of a parked dispatch (dispatch-unknown /
  // dispatch-failed / send-unknown, legacy stubs included): the request
  // record stays (deleting it would let a WeChat page replay re-dispatch the
  // message from scratch) but the tombstone keeps every automatic pull-up —
  // startup recover, startup drain, batch replay — from re-raising it.
  async ignoreDispatch(key) {
    const entryKey = 'request.' + key;
    const record = await this.storage.get(entryKey);
    if (!record || record.bot !== this.botKey) throw new Error('没有这条待处理的记录');
    const ignored = await this.storage.get(DISPATCH_IGNORED_KEY) || [];
    if (!ignored.includes(key)) {
      ignored.unshift(key);
      if (ignored.length > DISPATCH_IGNORED_MAX) ignored.length = DISPATCH_IGNORED_MAX;
      await this.storage.set(DISPATCH_IGNORED_KEY, ignored);
    }
    this.log('已忽略待处理派发（' + key.slice(0, 8) + (record.summary ? '）：' + record.summary : '）'));
    this.trace({ event: 'dispatch-ignored', key, stage: record.stage, attempts: record.attempts });
    return ignored;
  }
  // Collect this request's reply mails from the plugin's mailbox. Orca names
  // each reply with the botRequest requestId, so attribution needs no chat
  // window; the inbox lists newest first and is re-read in full every poll.
  async collectReplies(entryKey, ticket, record) {
    const known = new Set((record.replies || []).map(reply => reply.id));
    // Recheck the complete envelope against the live mailbox even for records
    // persisted by older versions, which stored only id, body and sequence.
    const verified = new Map();
    let mails;
    try { mails = await this.bot.pluginMailbox(); }
    catch (error) {
      this.trace({ event: 'reply-mail', key: entryKey.slice('request.'.length),
        error: String(error?.message || error).slice(0, 120) });
      return { replies: record.replies || [], explicit: false };
    }
    const fresh = [];
    for (const mail of mails) {
      if (!mail || typeof mail.id !== 'string' || !mail.id || mail.type !== 'status' ||
          typeof mail.body !== 'string' || mail.from_handle !== 'orca_session_id:' + ticket.chat) continue;
      let payload;
      try { payload = JSON.parse(mail.payload); } catch { continue; }
      if (!ticket.request || payload?.requestId !== ticket.request) continue;
      const answer = payload.botAnswer;
      if (answer !== undefined || mail.thread_id || mail.subject) {
        if (!ticket.source || mail.to_handle !== ticket.source || mail.thread_id !== ticket.request ||
            !ticket.subject || mail.subject !== 'Re: ' + ticket.subject ||
            !answer || !['from', 'answers', 'next'].every(k => typeof answer[k] === 'string')) continue;
        if (ticket.bot === this.account.bot && ticket.source === this.bot.mailbox.peek() &&
            ticket.subject.startsWith('微信 · ') && mail.body.trim()) verified.set(mail.id, mail.body);
      }
      if (known.has(mail.id)) continue;
      known.add(mail.id);
      fresh.push({ id: mail.id, body: mail.body, sequence: mail.sequence });
    }
    const snapshot = replies => ({ replies, explicit: replies.length > 0 &&
      replies.every(reply => verified.get(reply.id) === reply.body) });
    if (!fresh.length) return snapshot(record.replies || []);
    fresh.reverse();
    const replies = [...(record.replies || []), ...fresh];
    if (replies.every(reply => Number.isSafeInteger(reply.sequence))) {
      replies.sort((a, b) => a.sequence - b.sequence);
    }
    record.replies = replies;
    await this.storage.set(entryKey, record);
    this.trace({ event: 'reply-mail', key: entryKey.slice('request.'.length),
      mails: replies.map(reply => reply.id) });
    return snapshot(replies);
  }
  // Mailbox reconciliation (v0.2.3). The claim loop only runs while a request
  // record is `observing`, so a bot that keeps mailing status updates for a
  // finished handoff — or a mail whose requestId matches no record at all —
  // used to pile up in the inbox invisibly. The sweep runs once at startup and
  // with every mailbox keep-alive tick: mails an in-flight ticket can still
  // claim are left to it, everything else is parked for the panel with the
  // reason logged, never silently dropped.
  async sweepMailbox(signal) {
    if (!this.bot?.mailbox) return;
    let mails;
    try { mails = await this.bot.pluginMailbox(); }
    catch (error) {
      this.trace({ event: 'mail-sweep', error: String(error?.message || error).slice(0, 120) });
      return;
    }
    signal.throwIfAborted();
    const pending = await this.storage.get(MAIL_PENDING_KEY) || [];
    const ignored = new Set(await this.storage.get(MAIL_IGNORED_KEY) || []);
    const parked = new Set(pending.map(entry => entry.id));
    const byRequest = new Map();
    let dispatchInFlight = false;
    for (const key of await this.storage.keys()) {
      signal.throwIfAborted();
      if (!key.startsWith('request.')) continue;
      const record = await this.storage.get(key);
      if (record?.bot !== this.botKey) continue;
      // A dispatch mid-flight has no ticket yet, so none of the inbox mails
      // can be attributed safely this pass — defer the whole sweep to the
      // next tick instead of parking a mail its ticket is about to own.
      if (record.stage === 'submitting') { dispatchInFlight = true; continue; }
      // Terminal records carry the request digest in `request`; an in-flight
      // `observing` record only has its ticket, so digest the ticket's id.
      const requestDigest = typeof record.request === 'string' ? record.request
        : typeof record.ticket?.request === 'string'
          ? hash(JSON.stringify([this.account.epoch, record.ticket.request])) : null;
      if (requestDigest) byRequest.set(requestDigest, record);
    }
    if (dispatchInFlight) return;
    let changed = false;
    for (const mail of mails) {
      if (!mail || typeof mail.id !== 'string' || mail.type !== 'status' ||
          typeof mail.body !== 'string' || parked.has(mail.id) || ignored.has(mail.id)) continue;
      let requestId = null;
      try { requestId = JSON.parse(mail.payload || '')?.requestId ?? null; } catch { requestId = null; }
      const record = typeof requestId === 'string'
        ? byRequest.get(hash(JSON.stringify([this.account.epoch, requestId]))) : null;
      let reason = 'unattributed';
      if (record) {
        if (record.stage === 'observing') {
          // Its claim loop owns mails it can attribute; a reply from another
          // session can never be claimed and must not wait forever either.
          if (record.ticket && mail.from_handle === 'orca_session_id:' + record.ticket.chat) continue;
        } else if (record.stage === 'submitting' || record.stage === 'sending') {
          continue; // mid-flight: the claim loop is holding this ticket
        } else if (record.stage === 'dispatch-unknown' || record.stage === 'dispatch-failed') {
          continue; // the parked handoff has its own panel entry; a reply only
          // becomes deliverable after the person redelivers the handoff itself
        } else if ((record.replies || []).some(reply => reply.id === mail.id) ||
            (typeof record.bodyHash === 'string' && record.bodyHash === hash(mail.body))) {
          continue; // this mail WAS the verdict that ticket already delivered
        } else if (typeof mail.from_handle === 'string' && mail.from_handle.startsWith('orca_session_id:') &&
            record.chat === hash(JSON.stringify([this.account.epoch, mail.from_handle.slice('orca_session_id:'.length)]))) {
          reason = 'ticket-closed';
        }
      }
      const outbox = reason === 'ticket-closed' && record?.outbox &&
        typeof record.outbox.peer === 'string' && typeof record.outbox.context === 'string'
        ? { peer: record.outbox.peer, session: record.outbox.session, context: record.outbox.context }
        : null;
      const entry = { id: mail.id, requestId: typeof requestId === 'string' ? requestId : null,
        chat: typeof mail.from_handle === 'string' ? mail.from_handle : null,
        summary: summarize(mail.body), body: String(mail.body).slice(0, 4000),
        arrivedAt: Number.isFinite(Date.parse(mail.created_at)) ? Date.parse(mail.created_at) : null,
        sequence: mail.sequence, reason, outbox };
      pending.unshift(entry);
      this.log('回信无人认领（' + (mailReasonLabels[reason] || reason) + '，' + mail.id.slice(0, 12) +
        '），已转入面板待处理：' + entry.summary);
      this.trace({ event: 'mail-parked', id: mail.id, reason, requestId: entry.requestId });
      changed = true;
    }
    if (!changed) return;
    while (pending.length > MAIL_PENDING_MAX) {
      this.log('待处理回信超过 ' + MAIL_PENDING_MAX + ' 条，最旧的已移出列表：' + pending.pop().summary);
    }
    await this.storage.set(MAIL_PENDING_KEY, pending);
    this.onMails(pending);
  }
  // Panel projection of the pending mailbox entries (no bodies, no routing).
  async mailView() {
    const pending = await this.storage.get(MAIL_PENDING_KEY) || [];
    return pending.map(({ id, summary, arrivedAt, reason, outbox }) =>
      ({ id, summary, arrivedAt, reason, routable: !!outbox }));
  }
  // Panel-initiated dismissal of a pending mail. The tombstone keeps later
  // sweeps from re-parking it, since the inbox listing never marks it handled.
  async ignoreMail(mailId) {
    const pending = await this.storage.get(MAIL_PENDING_KEY) || [];
    const at = pending.findIndex(entry => entry.id === mailId);
    if (at < 0) throw new Error('没有这条待处理回信');
    const [entry] = pending.splice(at, 1);
    const ignored = await this.storage.get(MAIL_IGNORED_KEY) || [];
    ignored.unshift(mailId);
    if (ignored.length > MAIL_IGNORED_MAX) ignored.length = MAIL_IGNORED_MAX;
    await this.storage.set(MAIL_IGNORED_KEY, ignored);
    await this.storage.set(MAIL_PENDING_KEY, pending);
    this.log('已忽略待处理回信（' + mailId.slice(0, 12) + '）：' + entry.summary);
    this.trace({ event: 'mail-ignored', id: mailId });
    this.onMails(pending);
    return pending;
  }
  // Panel-initiated WeChat delivery of a late mail: reuses the finished
  // ticket's persisted routing (peer/context), no handoff replay involved.
  async redeliverMail(mailId, signal) {
    signal.throwIfAborted();
    const pending = await this.storage.get(MAIL_PENDING_KEY) || [];
    const entry = pending.find(item => item.id === mailId);
    if (!entry) throw new Error('没有这条待处理回信');
    if (!entry.outbox || typeof entry.outbox.peer !== 'string' ||
        typeof entry.outbox.context !== 'string') {
      throw new Error('该回信缺少微信路由（无所属票据），无法重发');
    }
    entry.attempts = (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1;
    await this.storage.set(MAIL_PENDING_KEY, pending);
    await this.ilink.send(this.account, { peer: entry.outbox.peer, context: entry.outbox.context },
      entry.body, mailId, signal, async () => {
        await this.storage.set(MAIL_PENDING_KEY, pending);
      });
    const left = (await this.storage.get(MAIL_PENDING_KEY) || []).filter(item => item.id !== mailId);
    const ignored = await this.storage.get(MAIL_IGNORED_KEY) || [];
    ignored.unshift(mailId);
    if (ignored.length > MAIL_IGNORED_MAX) ignored.length = MAIL_IGNORED_MAX;
    await this.storage.set(MAIL_IGNORED_KEY, ignored);
    await this.storage.set(MAIL_PENDING_KEY, left);
    this.log('迟到回信已补发微信（' + mailId.slice(0, 12) + '）');
    this.trace({ event: 'mail-redelivered', id: mailId, attempts: entry.attempts });
    this.onMails(left);
    return left;
  }
  stats = {};
  nextEmptyLog = 0;
  count = name => { this.stats[name] = Math.min(999999, (this.stats[name] || 0) + 1); };
  reportPage(empty) {
    if (empty && this.now() < this.nextEmptyLog) return;
    if (empty) this.nextEmptyLog = this.now() + 60000;
    this.log('微信收件统计 ' + JSON.stringify(this.stats));
    this.stats = {};
  }
  async run(signal) {
    while (!signal.aborted) {
      try {
        const cursor = await this.storage.get('cursor.' + this.account.epoch) || '';
        signal.throwIfAborted();
        const page = await this.ilink.updates(this.account, cursor, signal);
        if (page.msgs != null && !Array.isArray(page.msgs)) throw new Error('微信消息列表无效');
        const messages = (page.msgs || []).map(msg => inbound(this.account, msg, this.count));
        if (messages.length) this.reportPage(false);
        for (const message of messages) {
          signal.throwIfAborted();
          if (message) await this.process(message, signal);
        }
        signal.throwIfAborted();
        if (typeof page.get_updates_buf === 'string' && page.get_updates_buf !== cursor) {
          if (!page.msgs?.length) {
            this.count('emptyCursorChange');
            this.reportPage(true);
          }
          this.cursorWrite = this.storage.set('cursor.' + this.account.epoch, page.get_updates_buf);
          try { await this.cursorWrite; } finally { this.cursorWrite = null; }
        }
        if (!page.msgs?.length) await this.pause(750, signal);
      } catch (error) {
        if (error.sessionExpired || signal.aborted) throw error;
        await this.pause(1500, signal);
      }
    }
  }
  // Handoff body: message text (including the voice transcript line) plus one
  // line per attachment pointing at the downloaded local file. The bot reads
  // those files itself with its local Read tool.
  async assemble(message, signal) {
    const parts = [];
    if (message.text.trim()) parts.push(message.text.trim());
    for (const [index, att] of message.attachments.entries()) {
      signal.throwIfAborted();
      const label = labels[att.kind] || '[附件]';
      try {
        const { path } = await this.media.download({ ...att, id: message.id + '-' + att.kind + '-' + index }, signal);
        parts.push(label + ' ' + path);
      } catch (error) {
        parts.push(label + (att.name ? ' ' + att.name : '') + '（下载失败：' +
          String(error?.message || error).slice(0, 80) + '）');
      }
    }
    return parts.join('\n');
  }
  // One bot.submit with the busy-retry regime: a busy chat was sent nothing,
  // so retrying verbatim is safe; after 200 refusals the error propagates to
  // the caller's dispatch retry accounting.
  async submitWithBusy(bot, chat, marker, body, baseline, key, signal) {
    for (let busyAttempts = 0;;) {
      try { return await this.bot.submit(bot, chat, marker, body, baseline); }
      catch (error) {
        if (!error?.busy || signal.aborted || ++busyAttempts > 200) throw error;
        this.trace({ event: 'submit-busy', key, attempts: busyAttempts });
        await this.pause(3000, signal);
      }
    }
  }
  async process(message, signal) {
    const account = this.account;
    const digest = (...v) => hash(JSON.stringify([account.epoch, ...v]));
    const key = digest(account.account, message.peer, message.id);
    const entryKey = 'request.' + key;
    // Every WeChat peer gets its own dedicated chat with the target bot.
    const chatKey = 'chat.' + account.epoch + '.' + message.peer;
    let record = await this.storage.get(entryKey);
    // A dismissed parked record must never be pulled back up by a WeChat page
    // replay — neither re-listed nor resumed into its unspent retry budget.
    if (record && finalStages.has(record.stage) &&
        ((await this.storage.get(DISPATCH_IGNORED_KEY)) || []).includes(key)) {
      this.trace({ event: 'duplicate', key, stage: record.stage, attempts: record.attempts, ignored: true });
      return;
    }
    const signature = digest(message.text, message.session, message.context);
    // A crash during the dispatch backoff leaves attempts unspent: the batch
    // replays (the cursor never advanced), so the retry budget resumes.
    const resuming = record?.stage === 'dispatch-failed' && record.signature === signature &&
      Number.isInteger(record.attempts) && record.attempts > 0 && record.attempts < DISPATCH_ATTEMPTS;
    if (record && finalStages.has(record.stage) && !resuming) {
      await this.reportUnknown(entryKey, record);
      this.trace({ event: 'duplicate', key, stage: record.stage, attempts: record.attempts });
      return;
    }
    if (record && record.signature !== signature && !resuming) return;
    if (!record && message.notice) {
      const reply = '收到一条暂时无法读取的分享或消息。请改发文字链接或视频文件。';
      const { peer, session, context } = message;
      return this.sendReply(entryKey, { key, bot: this.botKey, reply, summary: reply,
        outbox: { peer, session, context } }, { key }, signal);
    }
    if (!record || resuming) {
      const body = resuming ? record.body : await this.assemble(message, signal);
      const chat = await this.storage.get(chatKey);
      const baseline = await this.bot.boundary(chat).catch(() => null);
      const marker = randomUUID();
      if (!resuming) {
        this.trace({ event: 'inbound', key, marker, bot: digest(account.bot), peer: digest(message.peer),
          session: digest(message.session), body, previous: baseline?.previous && digest(baseline.previous) });
        this.log('收到微信消息（' + key.slice(0, 8) + '），正在派发');
      }
      signal.throwIfAborted();
      const base = { bot: this.botKey, signature, body, summary: summarize(body),
        outbox: { peer: message.peer, session: message.session, context: message.context } };
      const createdAt = resuming ? (record.createdAt ?? this.now()) : this.now();
      // Mark in-flight before the CLI call, so a worker crash at this exact
      // point parks the request (with its body and routing) for the panel
      // instead of losing it silently. The attempts field reflects attempts
      // already consumed, so a crash mid-resume keeps its accounting.
      await this.storage.set(entryKey, { ...base, stage: 'submitting',
        attempts: resuming ? record.attempts : 0, createdAt, updatedAt: this.now() });
      signal.throwIfAborted();
      let ticket;
      let attempt = resuming ? record.attempts : 0;
      try {
        for (;;) {
          attempt++;
          try {
            ticket = await this.submitWithBusy(account.bot, chat, marker, body, baseline, key, signal);
            break;
          } catch (error) {
            if (signal.aborted) throw error;
            signal.throwIfAborted();
            const described = describeError(error);
            if (!(error instanceof CliError)) {
              // No CLI verdict (timeout, killed process): the handoff may
              // already sit in the bot's chat, so an automatic verbatim retry
              // could deliver it twice. Park it at once for the person.
              const updatedAt = this.now();
              await this.storage.set(entryKey, { ...base, stage: 'dispatch-unknown', attempts: attempt,
                createdAt, updatedAt, error: described });
              this.log('派发结果未知（' + key.slice(0, 8) + '，第 ' + attempt + ' 次）：' + described +
                '；请在面板确认后重投或忽略。');
              this.trace({ event: 'dispatch-unknown', key, attempts: attempt, error: described });
              this.onUnknown(key, { stage: 'dispatch-unknown', summary: base.summary, updatedAt });
              return;
            }
            const updatedAt = this.now();
            await this.storage.set(entryKey, { ...base, stage: 'dispatch-failed', attempts: attempt,
              createdAt, updatedAt, error: described });
            this.log('派发失败（' + key.slice(0, 8) + '，第 ' + attempt + '/' + DISPATCH_ATTEMPTS + ' 次）：' + described);
            this.trace({ event: 'dispatch-failed', key, attempts: attempt, error: described });
            if (attempt >= DISPATCH_ATTEMPTS) {
              this.onUnknown(key, { stage: 'dispatch-failed', summary: base.summary, updatedAt });
              return;
            }
            await this.pause(DISPATCH_BACKOFF_MS[Math.min(attempt - 1, DISPATCH_BACKOFF_MS.length - 1)], signal);
          }
        }
      } catch (error) {
        // Aborted while retrying: keep the parked record with its attempt
        // count; the restart resumes the budget through the batch replay.
        if (signal.aborted) return;
        throw error;
      }
      signal.throwIfAborted();
      // `outbox` keeps the WeChat routing, so a worker restart mid-conversation
      // can resume the observation and still deliver the answer.
      record = { stage: 'observing', bot: this.botKey, signature, body, ticket,
        outbox: base.outbox, attempts: 0 };
      await this.storage.set(entryKey, record);
      this.log('派发成功（' + key.slice(0, 8) + '）→ 会话 ' + String(ticket.chat).slice(0, 8) + '…');
      // A retry that finally landed clears the panel's parked entry.
      this.onResolved(key);
    }
    const { ticket } = record;
    if (ticket.bot !== account.bot) return;
    const chat = await this.storage.get(chatKey);
    if (chat && chat !== ticket.chat) return;
    if (!chat) { await this.storage.set(chatKey, ticket.chat); this.onMapping(message.peer, ticket.chat); }
    await this.observeLoop(entryKey, record, message.peer, message.session, message.context, signal);
  }
  async sendReply(entryKey, proof, identity, signal) {
    const { key } = identity;
    const { peer, context } = proof.outbox;
    const account = this.account;
    await this.storage.set(entryKey, { ...proof, stage: 'sending', attempts: 0 });
    signal.throwIfAborted();
    let stage;
    try {
      await this.ilink.send(account, { peer, context }, proof.reply, key, signal, async () => {
        this.trace({ event: 'send-entry', ...proof, body: proof.reply, attempts: 1 });
        await this.storage.set(entryKey, { ...proof, stage: 'sending', attempts: 1 });
      });
      stage = 'sent';
    } catch (error) {
      stage = 'send-unknown';
      if (!signal.aborted) this.log('回信发送结果未知（' + key.slice(0, 8) + '）：' + describeError(error) + '；请在面板确认后重投。');
    }
    await this.storage.set(entryKey, { ...proof, stage, attempts: 1 });
    if (stage === 'send-unknown') this.onUnknown(key, { stage, summary: summarize(proof.reply),
      updatedAt: this.now() });
    else this.log('回信已发回微信（' + key.slice(0, 8) + '）');
    this.trace({ event: stage, ...identity, attempts: 1 });
  }
  // Startup recovery and a replay of the uncommitted page can overlap.
  observations = new Map();
  observeLoop(entryKey, ...args) {
    if (!this.observations.has(entryKey)) {
      const task = this.observe(entryKey, ...args).finally(() => this.observations.delete(entryKey));
      this.observations.set(entryKey, task);
    }
    return this.observations.get(entryKey);
  }
  async observe(entryKey, record, peer, session, context, signal) {
    const account = this.account;
    const digest = (...v) => hash(JSON.stringify([account.epoch, ...v]));
    const key = entryKey.slice('request.'.length);
    const { ticket } = record;
    const identity = { key, bot: digest(ticket.bot), chat: digest(ticket.chat), request: digest(ticket.request) };
    const evidence = { ...identity, source: ticket.source ?? this.bot.source, peer: digest(peer),
      route: digest(peer, session, context), inputHash: hash(record.body),
      previous: ticket.baseline?.previous ? digest(ticket.baseline.previous) : null };
    this.trace({ event: 'receipt', ...evidence, dedicated: true });
    // Redirected receipts and windowed-out chats have no attributable chat
    // boundary, so the reply mail is those requests' only content channel.
    const mailOnly = !!ticket.redirected || !ticket.baseline;
    let maillessDoneMs = 0;
    let stableReplies = null, stablePolls = 0;
    for (;;) {
      signal.throwIfAborted();
      if ((await this.storage.get(entryKey))?.stage !== 'observing') return;
      let result;
      const { replies, explicit } = this.bot.mailbox
        ? await this.collectReplies(entryKey, ticket, record) : { replies: [] };
      if (replies.length) {
        const state = await this.bot.turnState(ticket.chat);
        signal.throwIfAborted();
        if (state !== 'done') {
          // A shared chat may stay working after replying to this handoff.
          // Require four quiet intervals with every part independently proven.
          stablePolls = explicit && state === 'working' && stableReplies === replies ? stablePolls + 1 : 0;
          stableReplies = explicit && state === 'working' ? replies : null;
          this.trace({ event: 'read', ...identity, channel: 'mailbox', mails: replies.length, state, attempts: 0 });
          if (stablePolls < 4) {
            await this.pause(800, signal);
            continue;
          }
          result = mailVerdict(replies);
          result.state = state;
        } else {
          await this.pause(800, signal);
          result = mailVerdict((await this.collectReplies(entryKey, ticket, record)).replies);
        }
        this.trace({ event: 'read', ...identity, channel: 'mailbox', mails: replies.length,
          reason: result.reason, state, attempts: 0 });
      } else if (mailOnly || record.mailOnly) {
        const state = await this.bot.turnState(ticket.chat);
        signal.throwIfAborted();
        maillessDoneMs = state === 'done' ? maillessDoneMs + 800 : 0;
        this.trace({ event: 'read', ...identity, channel: 'mailbox-await', state, maillessDoneMs, attempts: 0 });
        if (maillessDoneMs < REPLY_GRACE_MS) {
          await this.pause(800, signal);
          continue;
        }
        result = { reason: 'mailbox-unanswered', state, limited: false };
      } else {
        for (const limit of [40, 100]) {
          result = await this.bot.observe(ticket, record.body, limit, record.foreign, record.workingUserHash, record.completedPage);
          signal.throwIfAborted();
          this.trace({ event: 'read', ...identity, limit, ...result, foreign: undefined, workingUserHash: undefined,
            completedPage: undefined, attempts: 0 });
          if (result.foreign || result.workingUserHash || result.completedPage) {
            if (result.foreign) record.foreign = result.foreign;
            if (result.workingUserHash) record.workingUserHash = result.workingUserHash;
            if (result.completedPage) record.completedPage = result.completedPage;
            await this.storage.set(entryKey, record);
          }
          if (!result.limited || result.reason === 'complete' || result.reason === 'working') break;
        }
      }
      signal.throwIfAborted();
      // Another handoff invalidates chat text, but the exact request and
      // sender still identify reply mail. Keep that restriction on restart.
      if (result.reason === 'intervening-user' && this.bot.mailbox) {
        record.mailOnly = true;
        await this.storage.set(entryKey, record);
        continue;
      }
      if (result.reason === 'complete') {
        // Persist the claim before crossing the non-idempotent network boundary.
        // `reply` and `outbox` stay with the record so a send-unknown outcome
        // can be replayed to WeChat from the panel.
        const proof = { ...evidence, state: result.state, limited: result.limited, anchor: result.anchor,
          parts: result.parts.map(hash), bodyHash: hash(result.body), reply: result.body,
          replies: record.replies || [], outbox: { peer, session, context } };
        await this.sendReply(entryKey, proof, identity, signal);
        return;
      }
      // A previous done page can be returned before the new handoff opens in the journal.
      if (result.reason === 'working' || result.reason === 'no-explicit-done' ||
          result.reason === 'other-request-working' || result.reason === 'other-request-ended' ||
          result.reason === 'awaiting-input' || result.reason === 'awaiting-foreign-boundary' ||
          (result.state === 'working' && result.reason === 'missing-or-ambiguous-anchor')) {
        await this.pause(800, signal);
        continue;
      }
      await this.storage.set(entryKey, { ...evidence, replies: record.replies || [], outbox: { peer, session, context },
        stage: 'refused', reason: result.reason, attempts: 0 });
      this.trace({ event: 'refused', ...identity, reason: result.reason, attempts: 0 });
      return;
    }
  }
}
