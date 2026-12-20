// Compatibility probes only. Never dereference a URL or derive one from an ID.
const maxSize = 32768;
const marker = /^\s*\[(?:Channels|视频号)\]\s*/i;
const sph = /^https:\/\/(?:www\.)?weixin\.qq\.com\/sph\/[\w-]+\/?$/i;
const channels = /^https:\/\/channels\.weixin\.qq\.com\/(?:[\w-]+\/)*[\w-]+\/?$/i;

function link(value) {
  if (typeof value !== 'string' || value.length > 2048) return '';
  const base = value.trim().split(/[?#]/, 1)[0];
  return sph.test(base) || channels.test(base) ? base : '';
}

function label(value) {
  if (typeof value !== 'string' || value.length > maxSize || /[<>]/.test(value)) return '';
  return value.replace(/(?:https?:)?\/\/\S+/gi, '').split(/\s+/)
    .filter(word => !/[?&=]/.test(word)).join(' ')
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 512);
}

function render(title, description, url) {
  const parts = [...new Set([label(title), label(description), url].filter(Boolean))];
  return parts.length ? '[视频号分享]\n' + parts.join('\n') : '';
}

// Read only literal leaf tags. No XML parser, entity expansion or external resources.
function xmlCard(raw) {
  if (raw.length > maxSize || /<!\s*(?:DOCTYPE|ENTITY)|<\?(?!xml\s)/i.test(raw)) return '';
  const field = name => {
    const open = new RegExp('<' + name + '>', 'i').exec(raw);
    if (!open) return '';
    const tail = raw.slice(open.index + open[0].length);
    const end = tail.search(new RegExp('</' + name + '>', 'i'));
    return end < 0 ? '' : tail.slice(0, end).trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1');
  };
  if (!/<finderFeed\b/i.test(raw) && field('type') !== '51' && !link(field('url'))) return '';
  return render(field('title'), field('desc') || field('des') || field('description'),
    link(field('url')) || link(field('shareUrl')));
}

export function shareText(raw) {
  if (typeof raw !== 'string') return null;
  if (/<(?:finderFeed|appmsg)\b|<!DOCTYPE|<!ENTITY/i.test(raw)) return xmlCard(raw);
  const marked = marker.test(raw);
  if (!marked && !/https:\/\/(?:(?:www\.)?weixin\.qq\.com\/sph\/|channels\.weixin\.qq\.com\/)/i.test(raw)) return null;
  const sample = raw.slice(0, maxSize);
  const url = sample.match(/https?:\/\/[^\s，。！？、）】]+/gi)?.map(link).find(Boolean);
  return render(sample.replace(marker, ''), '', url);
}

export function shareItem(item) {
  const roots = [item, item.video_item, item.text_item, item.appmsg_item, item.app_msg_item,
    item.link_item, item.card_item, item.share_item, item.finder_item, item.channels_item,
    item.finder_feed_item, item.channel_item, item.channel_card, item.appmsg, item.app_msg, item.appmsg_item?.appmsg];
  for (const root of roots) {
    if (!root) continue;
    for (const raw of [root, root.xml, root.content, root.appmsg, root.text]) {
      if (typeof raw !== 'string') continue;
      const parsed = shareText(raw);
      if (parsed) return parsed;
    }
    const feed = root.finderFeed || root.finder_feed;
    const url = [feed, root].flatMap(obj => [obj?.url, obj?.shareUrl, obj?.share_url, obj?.link])
      .map(link).find(Boolean);
    if (!feed && !url && ![item.channels_item, item.channel_item, item.finder_item,
        item.finder_feed_item, item.channel_card, item.video_item].includes(root) &&
        ![51, '51', 'finderFeed', 'finder_feed', 'channels'].includes(root.card_type ?? root.type)) continue;
    const result = render(feed?.title || root.title, feed?.desc || feed?.description ||
      root.desc || root.description || root.des, url);
    if (result) return result;
  }
  return '';
}
