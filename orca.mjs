// Orca side of the bridge: CLI invocation, handoff receipt verification and the
// reply-attribution algorithm. select() and the envelope matching are adapted
// from loqiu/Orca-WeChat-Bridge (MIT, Copyright (c) 2026 loqiu), with only the
// plugin source handle, subject prefix and temp prefix changed.
import { invoke, invalidateLauncher } from './launcher.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const mailId = /^msg_[a-z0-9]+$/;
export const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');

// A definite CLI verdict (the process answered, even with a non-zero exit)
// carries the server's error code; anything else is an unknown outcome.
export class CliError extends Error {
  constructor(code, message) {
    super(message || '本机 Orca CLI 拒绝请求');
    this.code = code || 'failed';
    // A busy recipient refuses immediate delivery without sending anything,
    // so the caller may retry the very same request verbatim.
    this.busy = this.code === 'recipient_busy';
  }
}

export async function cli(args, body, timeout = 30000) {
  let directory;
  try {
    if (body !== undefined) {
      directory = await mkdtemp(join(tmpdir(), 'wechat-bridge-handoff-'));
      const file = join(directory, 'body.txt');
      await writeFile(file, body, { encoding: 'utf8', mode: 0o600 });
      args = [...args, '--body-file', file];
    }
    const reply = await invoke(args, timeout);
    if (reply?.missingLocalBot) throw new CliError('bot_not_found', '本机 Bot 列表中没有绑定的目标，请检查本机 Bot 和微信绑定');
    if (reply.unavailable) throw new CliError('cli_unavailable',
      '无法验证本机 Orca CLI：' + reply.unavailable + '。请检查 resources/bin 启动器、执行权限及 ORCA_CLI_COMMAND，确认本机 Bot 列表可读取。');
    const result = JSON.parse(reply.stdout);
    if (result?.ok === true) return result.result;
    if (result?.ok === false && result.error?.code) throw refusal(result.error.code);
    throw new Error();
  } catch (error) {
    invalidateLauncher();
    if (error instanceof CliError) throw error;
    if (!error?.killed && !error?.signal && Number.isInteger(error?.code) && error.code > 0) {
      let parsed;
      try { parsed = JSON.parse(error.stdout); } catch { /* outcome unknown */ }
      if (parsed?.ok === false && parsed.error?.code) throw refusal(parsed.error.code);
    }
    if (error?.killed === true) throw new Error('本机 Orca CLI 超时未完成请求（结果未知）');
    throw new Error('本机 Orca CLI 未完成请求（结果未知），请核对 Bot 会话后再决定是否重投');
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

function refusal(code) {
  // Transport errors can be structured JSON too. Only explicit rejections
  // are eligible for the delivery queue's automatic retry.
  if (!['recipient_busy', 'invalid_argument', 'invalid_request', 'permission_denied',
    'runtime_access_denied', 'not_found', 'bot_not_found', 'recipient_not_found'].includes(code)) {
    return new Error('本机 Orca CLI 未确认结果，请核对 Bot 会话后再决定是否重投');
  }
  return new CliError(code, '本机 Orca CLI 拒绝请求，请检查 Bot 和本机服务状态');
}

function visibleEnvelope(entry, r) {
  if (!completeUser(entry)) return false;
  const first = entry.text.split('\n', 1)[0];
  const prefix = first + '\nSubject: ' + r.subject + '\n' + r.body + '\n';
  return first.startsWith('──── From: ') && first.endsWith(' (' + r.from_handle + ') (' + r.type + ') ────') &&
    entry.text.startsWith(prefix) && entry.text.slice(prefix.length).split('\n').some(line =>
      line.startsWith('[Reply: orca orchestration reply --id ' + r.id + ' --from ' + r.to_handle + ' '));
}

function completeUser(e) {
  return e?.kind === 'message' && e.role === 'user' && typeof e.text === 'string' &&
    !e.shortened && !e.truncated && !e.limited;
}

function nonUser(e) {
  return e?.kind === 'tool' || (e?.kind === 'message' && e.role === 'assistant');
}

// Match every user from the known mailbox envelope (or the start of a full chat)
// to the next request. An equal piece of local text alone cannot identify a turn.
function samePrior(entries, base, limited) {
  const expected = base.userHash ? [base.userHash, ...(base.localUsers || [])] : (base.localUsers || []);
  let index = expected.length - 1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (nonUser(e)) continue;
    if (!completeUser(e) || index < 0 || hash(e.text) !== expected[index]) return false;
    index--;
    if (index < 0 && base.userHash) {
      return !entries.slice(0, i).some(prior => completeUser(prior) && hash(prior.text) === base.userHash);
    }
  }
  return index < 0 && !limited;
}

export class BotSession {
  constructor(call = cli, source = 'plugin:wechat-bridge', mailbox = null) {
    this.call = call;
    this.source = source;
    this.mailbox = mailbox;
  }
  async bots() {
    const { bots } = await this.call(['bot', 'list']);
    return bots.filter(b => b?.server == null && uuid.test(b?.id)).map(({ id, name }) => ({ id, name }));
  }
  history(chat, limit) {
    return this.call(['agent', 'read', 'orca_session_id:' + chat, '--limit', String(limit)]);
  }
  async mail(chat, limit) {
    const { messages } = await this.call(['orchestration', 'inbox', '--terminal', 'orca_session_id:' + chat,
      '--limit', String(limit), '--full']);
    return messages;
  }
  async boundary(chat) {
    if (!chat) return { previous: null };
    const [last] = await this.mail(chat, 1);
    const h = await this.history(chat, 100);
    if (!validHistory(h, chat) || h.state !== 'done') return null;
    let base = { previous: null };
    let after = h.entries;
    if (last) {
      if (!Number.isSafeInteger(last.sequence) || !mailId.test(last.id) ||
          last.to_handle !== 'orca_session_id:' + chat) return null;
      const anchors = h.entries.filter(e => visibleEnvelope(e, last));
      if (anchors.length !== 1) return null;
      base = { previous: last.id, sequence: last.sequence, userHash: hash(anchors[0].text) };
      after = h.entries.slice(h.entries.indexOf(anchors[0]) + 1);
    } else if (h.limited) return null;
    const users = after.filter(e => !nonUser(e));
    if (!users.every(completeUser)) return null;
    return users.length ? { ...base, localUsers: users.map(e => hash(e.text)) } : base;
  }
  async submit(bot, chat, marker, text, baseline) {
    const subject = '微信 · ' + marker;
    // Replies route back only to a handle with a live pane, so the handoff is
    // sent from the plugin's mailbox terminal; without one the legacy
    // self-declared handle still delivers, but no reply can ever arrive.
    const from = this.mailbox ? await this.mailbox.ensure() || this.source : this.source;
    // Default queue delivery: Orca only allows --delivery immediate with
    // --to dispatch:<id> (invalid_argument for bot targets), and a busy bot
    // chat simply queues the handoff behind its active turn. If waiting for a
    // busy chat ever exceeds the CLI timeout, the outcome is unknown: the
    // caller parks the request instead of assuming failure. A fresh non-Home
    // chat is created atomically by the first bot-addressed handoff.
    const { message: r } = await this.call(['orchestration', 'send', '--from', from, '--to', 'bot:' + bot,
      '--chat', chat || 'new', '--type', 'handoff', '--subject', subject, '--full'], text);
    // A chat that coordinates a Run keeps the handoff out of the chat mailbox:
    // Orca queues it for `run:<id>` (the mailbox that chat reads) and the
    // reply still comes from the chat session itself.
    const redirected = typeof r?.to_handle === 'string' && r.to_handle.startsWith('run:');
    const actual = r?.to_handle?.replace(/^orca_session_id:/, '');
    const envelopeOk = r && mailId.test(r.id) && uuid.test(bot) && r.from_handle === from &&
      r.type === 'handoff' && r.subject === subject && r.body === text;
    if (!envelopeOk || (redirected ? !chat
        : !uuid.test(actual) || (chat && actual !== chat) || r.to_handle !== 'orca_session_id:' + actual)) {
      throw new Error('投递回执无法归属');
    }
    return { bot, chat: redirected ? chat : actual, request: r.id, subject, baseline, source: from, redirected };
  }
  // The bot's replies to our handoff land in the plugin's own mailbox, named by
  // the botRequest requestId. Newest first, --full carries payload and sequence.
  // The window covers the reconciliation sweep too: mails the bridge never
  // marks handled stay in the inbox, so a small limit would strand old ones.
  async pluginMailbox(limit = 100) {
    const handle = this.mailbox?.peek() ?? await this.mailbox?.ensure();
    if (!handle) return [];
    const { messages } = await this.call(['orchestration', 'inbox', '--terminal', handle,
      '--limit', String(limit), '--full']);
    return Array.isArray(messages) ? messages : [];
  }
  turnState(chat) {
    return this.history(chat, 20).then(h => validHistory(h, chat) ? h.state : 'unknown',
      () => 'unknown');
  }
  async observe(t, text, limit, foreign, workingUserHash, completedPage) {
    if (!t.baseline) return { reason: 'prior-boundary' };
    const h = await this.history(t.chat, limit);
    const rows = await this.mail(t.chat, 100);
    // Attribute against the handle this very handoff was sent from, so a
    // request still in flight survives a mailbox (and worker) restart.
    return select(t, text, t.source ?? this.source, h, rows, foreign, workingUserHash, completedPage);
  }
}

function validHistory(h, chat) {
  return h?.orcaSessionId === chat && h.kind === 'chat' && h.source === 'chat' &&
    typeof h.limited === 'boolean' && Array.isArray(h.entries);
}

export function select(t, text, source, h, rows, foreign, workingUserHash, completedPage) {
  const deny = reason => ({ reason, state: h?.state || 'unknown', limited: h?.limited });
  if (!validHistory(h, t.chat) || !Array.isArray(rows)) return deny('unknown-source');
  const dest = 'orca_session_id:' + t.chat;
  const r = rows.find(row => row.id === t.request);
  if (!r || r.to_handle !== dest || r.from_handle !== source || r.type !== 'handoff' ||
      r.subject !== t.subject || r.body !== text || !Number.isSafeInteger(r.sequence)) return deny('unattributed');
  const base = t.baseline;
  if (!base || (base.previous && r.sequence <= base.sequence)) return deny('prior-boundary');
  const relevant = rows.filter(row => row.to_handle === dest);
  if (relevant.some(row => !Number.isSafeInteger(row.sequence))) return deny('prior-boundary');
  // A full mailbox window must still cover the interval between the previous and current input.
  if (rows.length === 100 && (!base.previous || !relevant.some(row => row.id === base.previous &&
      row.sequence === base.sequence))) return deny('prior-boundary');
  const rivals = relevant.filter(row => row.id !== r.id && row.sequence > (base.sequence ?? 0));
  const anchors = h.entries.map((e, i) => visibleEnvelope(e, r) ? i : -1).filter(i => i >= 0);
  let prior = base;
  let later = [];
  if (rivals.length) {
    if (rivals.some(row => !row.from_handle || row.from_handle === source || !mailId.test(row.id))) {
      return deny('other-request');
    }
    const lastUser = h.entries.findLastIndex(e => !nonUser(e));
    const other = rivals.find(row => visibleEnvelope(h.entries[lastUser], row));
    if (rivals.length === 1 && other && !anchors.length && !h.limited &&
        samePrior(h.entries.slice(0, lastUser), base, false)) {
      if (h.state !== 'done') return deny('other-request-working');
      return { ...deny('other-request-ended'), foreign: { id: other.id, hash: hash(h.entries[lastUser].text) } };
    }
    if (foreign && rivals.some(row => row.id === foreign.id)) prior = { userHash: foreign.hash };
    later = rivals.filter(row => row.id !== foreign?.id);
    if (later.some(row => row.sequence <= r.sequence)) return deny('other-request');
  }
  if (!anchors.length && !h.limited && samePrior(h.entries, prior, false)) return deny('awaiting-input');
  if (anchors.length !== 1) return deny('missing-or-ambiguous-anchor');
  const anchor = anchors[0];
  if (!samePrior(h.entries.slice(0, anchor), prior, h.limited)) return deny('prior-boundary');
  let end = h.entries.length;
  if (completedPage) {
    end = completedPage.count;
    if (h.limited || later.length !== 1 || later[0].id !== completedPage.rival || end <= anchor + 1 ||
        end > h.entries.length || hash(JSON.stringify(h.entries.slice(0, end))) !== completedPage.hash) {
      return deny('changed-completion');
    }
    if (h.entries.length === end) return deny('awaiting-foreign-boundary');
    // The immutable prefix was explicitly done on an earlier read. The next user
    // must independently match the later receipt before that earlier reply can be sent.
    if (!visibleEnvelope(h.entries[end], later[0])) return deny('intervening-user');
  }
  const tail = h.entries.slice(anchor + 1, end);
  if (tail.some(e => e.kind === 'message' && e.role === 'user')) return deny('intervening-user');
  if (!completedPage && h.state !== 'done') {
    if (h.state === 'working' && !h.limited && !later.length && !workingUserHash) {
      // The full user envelope, seen working before any competing receipt existed.
      return { ...deny('working'), workingUserHash: hash(h.entries[anchor].text) };
    }
    return deny(h.state === 'working' ? 'working' : 'no-explicit-done');
  }
  if (later.length && (h.limited || workingUserHash !== hash(h.entries[anchor].text) ||
      tail.at(-1)?.kind !== 'message' || tail.at(-1).role !== 'assistant')) return deny('other-request');
  const parts = [];
  for (const [i, item] of tail.entries()) {
    if (item.kind === 'tool') continue;
    if (item.kind !== 'message' || item.role !== 'assistant' || item.shortened || item.truncated ||
        item.limited || typeof item.text !== 'string') return deny('incomplete-text');
    if (item.text === 'NO_REPLY') {
      if (i !== tail.length - 1) return deny('ambiguous-control');
    } else if (item.text.length) parts.push(item.text);
  }
  if (!parts.length) return deny('no-visible-body');
  // An acknowledged receipt can be ahead of its published user entry. An inbox read
  // after the done snapshot proves an untaken rival; otherwise wait for its own envelope.
  if (!completedPage && later.some(row => row.read !== 0 || row.delivered_at !== null)) {
    if (later.length !== 1) return deny('other-request');
    return { ...deny('awaiting-foreign-boundary'), completedPage: { count: end, rival: later[0].id,
      hash: hash(JSON.stringify(h.entries)) } };
  }
  return { reason: 'complete', state: 'done', limited: h.limited, anchor, parts, body: parts.join('\n\n') };
}
