const DETAIL_MARKER = '<<<详情>>>';
const BUBBLE_LIMIT = 145;

export function replyIncludesSummary(text, details) {
  const prefix = text.replace(/…$/, '');
  return Boolean(prefix && details?.startsWith(prefix));
}

export function projectReply(raw, finished = false) {
  const divider = raw.indexOf(DETAIL_MARKER);
  if (divider >= 0) {
    const text = raw.slice(0, divider).trim();
    const details = raw.slice(divider + DETAIL_MARKER.length).trim();
    return text ? { text, details } : compactReply(details);
  }
  if (!finished) {
    for (let length = DETAIL_MARKER.length - 1; length > 0; length--) {
      if (raw.endsWith(DETAIL_MARKER.slice(0, length))) {
        raw = raw.slice(0, -length);
        break;
      }
    }
  }
  return compactReply(raw.trim());
}

function compactReply(text) {
  const chars = Array.from(text);
  if (chars.length <= BUBBLE_LIMIT) return { text, details: '' };
  const prefix = chars.slice(0, BUBBLE_LIMIT).join('');
  const sentence = [...prefix.matchAll(/[。！？!?]/g)].at(-1);
  return {
    text: sentence?.index >= 45 ? prefix.slice(0, sentence.index + 1) : prefix + '…',
    details: text,
  };
}
