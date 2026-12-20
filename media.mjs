// WeChat CDN media download: AES-128-ECB decryption and safe local storage.
// Adapted from WoYun520/orca-mira-plugins weixin-client.mjs and worker.ts
// (MIT), which implement Tencent's MIT-licensed openclaw-weixin CDN flow.
import { createDecipheriv, createHash } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { nonempty } from './ilink.mjs';

export const DEFAULT_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const DEFAULT_DOWNLOAD_DIR = join(homedir(), 'Downloads', 'Weixin');
const DOWNLOAD_TIMEOUT = 60000;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const HOST_SUFFIXES = ['.weixin.qq.com', '.wechat.com'];
const KNOWN_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.mp4', '.mov',
  '.m4v', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.zip', '.wav', '.amr', '.bin']);

function checkWeixinUrl(url) {
  if (url.protocol !== 'https:' || url.username || url.password ||
      !HOST_SUFFIXES.some(suffix => url.hostname.endsWith(suffix))) {
    throw new Error('微信媒体地址无效');
  }
}

function cdnBaseHref(value) {
  const url = new URL(value);
  checkWeixinUrl(url);
  return url.href.endsWith('/') ? url.href : url.href + '/';
}

// Accepts base64 of a raw 16-byte key or base64 of a 32-character hex key.
export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(String(aesKeyBase64 || ''), 'base64');
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex');
  }
  throw new Error(`微信媒体 AES 密钥长度无效: ${decoded.length}`);
}

export function decryptAesEcb(ciphertext, key) {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// Content sniffing so bot-side Read tools see a correct extension even when the
// CDN reference carries no usable file name.
export function sniffExtension(data) {
  if (!data || data.length < 4) return '.bin';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return '.jpg';
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return '.png';
  if (data.subarray(0, 4).toString('ascii') === 'GIF8') return '.gif';
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (data.subarray(4, 8).toString('ascii') === 'ftyp') return '.mp4';
  if (data.subarray(0, 4).toString('ascii') === '%PDF') return '.pdf';
  return '.bin';
}

const forbiddenName = /[<>:"|?*\u0000-\u001f]/g;
// Only bare file names are allowed; the destination always stays inside baseDir.
export async function safeDownloadPath(fileName, baseDir = DEFAULT_DOWNLOAD_DIR) {
  const rootDir = resolve(baseDir);
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(rootDir);
  const raw = String(fileName || '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
    throw new Error('文件名无效：仅允许保存到下载目录下的安全文件名');
  }
  const clean = raw.replace(/^\.+/, '').replace(forbiddenName, '_').trim().slice(0, 110);
  if (!clean || clean === '.' || clean === '..') throw new Error('文件名无效');
  const dest = resolve(realRoot, clean);
  if (!dest.startsWith(realRoot + sep)) throw new Error('拒绝写入：路径超出下载目录');
  return dest;
}

export class Media {
  constructor({ transport = fetch, cdnBase = DEFAULT_CDN_BASE, downloadDir = DEFAULT_DOWNLOAD_DIR,
    limit = MAX_MEDIA_BYTES, timeout = DOWNLOAD_TIMEOUT } = {}) {
    this.transport = transport;
    this.base = cdnBaseHref(cdnBase);
    this.downloadDir = downloadDir;
    this.limit = limit;
    this.timeout = timeout;
  }
  downloadUrl(att) {
    if (nonempty(att.fullUrl)) {
      const url = new URL(String(att.fullUrl));
      checkWeixinUrl(url);
      return url;
    }
    if (!nonempty(att.encryptQueryParam)) throw new Error('微信媒体缺少下载参数');
    return new URL('download?encrypted_query_param=' + encodeURIComponent(att.encryptQueryParam), this.base);
  }
  // Deterministic per-attachment file name: <stem>-<tag><ext>, so retries of the
  // same message overwrite the same path and different messages never collide.
  fileName(att, data) {
    const tag = createHash('sha256').update(String(att.id || '')).digest('hex').slice(0, 6);
    let stem = 'file';
    let ext = '';
    if (att.kind === 'image' || att.kind === 'video') stem = att.kind;
    const declared = String(att.name || '').trim();
    if (declared) {
      const dot = declared.lastIndexOf('.');
      if (dot > 0) {
        stem = declared.slice(0, dot);
        ext = declared.slice(dot).toLowerCase();
        if (!KNOWN_EXTENSIONS.has(ext)) ext = '';
      } else stem = declared;
    }
    ext = ext || sniffExtension(data);
    stem = stem.replace(forbiddenName, '_').replace(/^\.+/, '').trim().slice(0, 80) || att.kind;
    return `${stem}-${tag}${ext}`;
  }
  async download(att, signal) {
    const url = this.downloadUrl(att);
    const deadline = AbortSignal.timeout(this.timeout);
    const response = await this.transport(url, { redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline });
    if (!response.ok) throw new Error('微信 CDN 下载失败 (HTTP ' + response.status + ')');
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.limit) throw new Error('媒体文件超过大小限制');
    const encrypted = Buffer.from(await response.arrayBuffer());
    if (encrypted.length > this.limit) throw new Error('媒体文件超过大小限制');
    const data = nonempty(att.aesKeyBase64) ? decryptAesEcb(encrypted, parseAesKey(att.aesKeyBase64)) : encrypted;
    const dest = await safeDownloadPath(this.fileName(att, data), this.downloadDir);
    await writeFile(dest, data, { mode: 0o600 });
    return { path: dest, size: data.length };
  }
}
