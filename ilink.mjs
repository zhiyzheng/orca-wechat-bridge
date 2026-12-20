// WeChat iLink Bot HTTP protocol wrapper.
// Adapted from loqiu/Orca-WeChat-Bridge (MIT, Copyright (c) 2026 loqiu) and
// WoYun520/orca-mira-plugins weixin-client (MIT), which wrap Tencent's
// MIT-licensed openclaw-weixin iLink Bot protocol. Unofficial community code,
// not affiliated with Tencent Weixin.
import { shareItem, shareText } from './channels.mjs';
import { randomBytes, randomUUID } from 'node:crypto';

export const LOGIN_ORIGIN = 'https://ilinkai.weixin.qq.com';
export const ItemType = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
const baseInfo = { channel_version: '2.4.10/orca-0.1.0', bot_agent: 'Orca/0.1.0' };
const idFields = new Set(['message_id', 'msg_id', 'svr_id']);
export const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export function serviceOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.pathname !== '/' || url.search || url.hash ||
      !['.weixin.qq.com', '.wechat.com'].some(suffix => url.hostname.endsWith(suffix))) {
    throw new Error('微信服务地址无效');
  }
  return url.origin;
}

// One media attachment descriptor. The inbound image item may carry its AES key
// as a bare 32-character hex string in `aeskey`; parseAesKey in media.mjs also
// accepts media.aes_key as base64 of a raw 16-byte key or of a hex key.
function attachment(item, index) {
  if (item.type === ItemType.IMAGE) {
    if (!item.image_item?.media) return null;
    return { kind: 'image', name: '', encryptQueryParam: item.image_item.media.encrypt_query_param || '',
      aesKeyBase64: /^[0-9a-fA-F]{32}$/.test(String(item.image_item.aeskey || ''))
        ? Buffer.from(item.image_item.aeskey, 'hex').toString('base64')
        : (item.image_item.media.aes_key || ''),
      fullUrl: item.image_item.media.full_url || undefined };
  }
  if (item.type === ItemType.VIDEO) {
    const media = item.video_item?.media;
    if (!nonempty(media?.encrypt_query_param) && !nonempty(media?.full_url)) return null;
    return { kind: 'video', name: '', encryptQueryParam: item.video_item.media.encrypt_query_param || '',
      aesKeyBase64: item.video_item.media.aes_key || '', fullUrl: item.video_item.media.full_url || undefined };
  }
  if (item.type === ItemType.FILE) {
    if (!item.file_item?.media) return null;
    return { kind: 'file', name: String(item.file_item.file_name || '').trim(),
      encryptQueryParam: item.file_item.media.encrypt_query_param || '',
      aesKeyBase64: item.file_item.media.aes_key || '', fullUrl: item.file_item.media.full_url || undefined };
  }
  return undefined;
}

const controlField = key => key !== 'revoke_time_ms' && /^(tool|system|sysmsg|sys_|revoke|recall|control)/i.test(key);

// Only content in an authenticated private user envelope can trigger a reply.
export function inbound(account, msg, count = () => {}) {
  const reject = reason => { count(reason); return null; };
  if (!msg || msg.message_type !== 1 || msg.delete_time_ms || msg.revoke_time_ms || Object.keys(msg).some(controlField) ||
      (msg.message_state != null && msg.message_state !== 2)) return reject('control');
  if (msg.group_id || msg.room_id || (nonempty(msg.from_user_id) && msg.from_user_id.trim().endsWith('@chatroom'))) return reject('group');
  if (!nonempty(msg.from_user_id) || msg.from_user_id.trim() === account.account ||
      msg.to_user_id !== account.account ||
      !nonempty(msg.context_token) || (msg.session_id != null && typeof msg.session_id !== 'string'))
    return reject('route');
  const items = msg.item_list;
  if (!Array.isArray(items) || !items.length) return reject('empty');
  const id = msg.message_id || items[0]?.msg_id;
  if (!nonempty(id)) return reject('invalid');
  const text = [];
  const attachments = [];
  let unsupported = false;
  for (const [index, item] of items.entries()) {
    if (!Number.isSafeInteger(item?.type) || item.type <= 0) return reject('invalid');
    if ([10, 11, 12].includes(item.type) || item.delete_time_ms || item.revoke_time_ms || Object.keys(item).some(controlField))
      return reject('control');
    if (item.type === ItemType.TEXT && nonempty(item.text_item?.text)) {
      const raw = item.text_item.text;
      if (/<(?:sysmsg|revokemsg)\b/i.test(raw)) return reject('control');
      const parsed = shareText(raw);
      if (parsed === '') unsupported = true;
      else text.push(parsed ?? raw);
      continue;
    }
    if (item.type === ItemType.VOICE) {
      const transcript = item.voice_item?.text;
      text.push(nonempty(transcript) ? '[语音转写] ' + String(transcript).trim() : '[语音]（微信未提供转写文本）');
      continue;
    }
    if (item.type > ItemType.VIDEO) count('unknown');
    const desc = attachment(item, index);
    if (desc) { attachments.push(desc); continue; }
    const card = shareItem(item);
    if (card) text.push(card);
    else if (item.type >= ItemType.VIDEO || item.finderFeed || item.finder_feed ||
        item.appmsg || item.card_item || item.channels_item || item.finder_item) unsupported = true;
  }
  if (!text.length && !attachments.length) {
    if (!unsupported) return reject('empty');
    count('notice');
    return { id, peer: msg.from_user_id, session: msg.session_id || '', context: msg.context_token,
      text: '', attachments, notice: true };
  }
  count('accepted');
  for (const [index, desc] of attachments.entries()) desc.id = id + '-' + desc.kind + '-' + index;
  return { id, peer: msg.from_user_id, session: msg.session_id || '', context: msg.context_token,
    text: text.join('\n'), attachments };
}

export class ILink {
  constructor(transport = fetch, onSendEntry = () => {}) {
    this.transport = transport;
    this.onSendEntry = onSendEntry;
  }
  async request(origin, path, { body, token, signal, timeout = 15000 } = {}) {
    const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x02040a) };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers.AuthorizationType = 'ilink_bot_token';
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
    }
    if (token) headers.Authorization = 'Bearer ' + token;
    const deadline = AbortSignal.timeout(timeout);
    const response = await this.transport(new URL('/ilink/bot/' + path, serviceOrigin(origin)), {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
      redirect: 'error', signal: signal ? AbortSignal.any([deadline, signal]) : deadline
    });
    if (!response.ok) throw new Error('微信服务请求失败');
    const result = JSON.parse(await response.text(), (key, value, context) =>
      idFields.has(key) && typeof value === 'number' ? context.source : value);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('微信响应无效');
    if (result.ret || result.errcode) {
      const error = new Error('微信服务拒绝请求');
      error.sessionExpired = result.ret === -14 || result.errcode === -14;
      throw error;
    }
    return result;
  }
  qr(signal) {
    return this.request(LOGIN_ORIGIN, 'get_bot_qrcode?bot_type=3', { body: { local_token_list: [] }, signal });
  }
  poll(login, pin) {
    const query = new URLSearchParams({ qrcode: login.ticket });
    if (pin) query.set('verify_code', pin);
    return this.request(login.origin, 'get_qrcode_status?' + query, { signal: login.signal, timeout: 35000 });
  }
  updates(account, cursor, signal) {
    return this.request(account.origin, 'getupdates', { token: account.token, signal, timeout: 35000,
      body: { get_updates_buf: cursor, base_info: baseInfo } });
  }
  async send(account, message, text, key, signal, countEntry) {
    this.onSendEntry(key, message, text);
    await countEntry();
    signal.throwIfAborted();
    return this.request(account.origin, 'sendmessage', { token: account.token, signal,
      body: { base_info: baseInfo, msg: { from_user_id: '', to_user_id: message.peer,
        client_id: randomUUID(), message_type: 2, message_state: 2, context_token: message.context,
        item_list: [{ type: 1, text_item: { text } }] } } });
  }
}
