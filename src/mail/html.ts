/**
 * Converts message HTML to plain text for reading by an agent. Nothing is
 * rendered or fetched: scripts, styles and embedded resources are dropped, and
 * link targets are kept as text so the reader can see where a link points.
 */

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  shy: '',
  zwnj: '',
  zwj: '',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  bdquo: '„',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  deg: '°',
  times: '×',
  divide: '÷',
  sect: '§',
  para: '¶',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/gi, (m, ent: string) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
        return '';
      return String.fromCodePoint(code);
    }
    return NAMED[ent.toLowerCase()] ?? m;
  });
}

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'form',
  'fieldset',
  'address',
  'center',
]);
/** Elements whose content is never visible text. */
const SKIP_TAGS = new Set([
  'script',
  'style',
  'head',
  'title',
  'noscript',
  'template',
  'svg',
  'math',
  'object',
  'iframe',
]);

/**
 * Position of the ">" that ends the tag starting at `start`, ignoring ">"
 * inside quoted attribute values, or -1 if the tag never ends.
 */
function tagEnd(html: string, start: number): number {
  let quote = '';
  for (let p = start; p < html.length; p++) {
    const c = html[p];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return p;
    }
  }
  return -1;
}

/** Attribute value by exact (case-insensitive) name; `data-href` is not `href`. */
function attribute(tag: string, name: string): string | null {
  const re = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  // Skip the tag name itself.
  re.lastIndex = /^\/?[^\s/>]*/.exec(tag)?.[0].length ?? 0;
  for (let m = re.exec(tag); m; m = re.exec(tag)) {
    if (m[1]!.toLowerCase() === name) return decodeEntities(String(m[2] ?? m[3] ?? m[4] ?? '')).trim();
  }
  return null;
}

/** Raw-text elements: their content ends at the first matching end tag, as in browsers. */
const RAW_TEXT = new Set(['script', 'style', 'title']);
/** Foreign elements where "/>" really closes the element. */
const SELF_CLOSING_ALLOWED = new Set(['svg', 'math']);
const TAG_NAME = /^<(\/?)([a-zA-Z][^\s/>]*)/;

/**
 * End of a skipped element (script, style, template, …). Raw-text elements end
 * at the first `</name`; other elements honor nesting and comments. Every scan
 * moves forward only, so the total work stays linear.
 */
function skipElement(html: string, name: string, from: number): number {
  const n = html.length;
  let depth = 1;
  let i = from;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return n;
    if (!RAW_TEXT.has(name) && html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) return n;
      i = end + 3;
      continue;
    }
    const m = TAG_NAME.exec(html.slice(lt, lt + 64));
    if (!m || m[2]!.toLowerCase() !== name) {
      i = lt + 1;
      continue;
    }
    const gt = RAW_TEXT.has(name) ? html.indexOf('>', lt) : tagEnd(html, lt + 1);
    if (gt < 0) return n;
    i = gt + 1;
    if (m[1]) depth--;
    else if (!RAW_TEXT.has(name)) depth++;
    if (depth === 0) return i;
  }
  return n;
}

/**
 * Single pass over the input: every position is visited a bounded number of
 * times, so hostile markup (for example thousands of unclosed "<") costs
 * linear time.
 */
export function htmlToText(html: string): string {
  const out: string[] = [];
  let href: string | null = null;
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    const m = TAG_NAME.exec(html.slice(lt, lt + 64));
    if (!m) {
      // Not a tag: a literal "<", or "<!doctype>" / "<?xml?>" declarations.
      if (html[lt + 1] === '!' || html[lt + 1] === '?') {
        const gt = html.indexOf('>', lt);
        i = gt < 0 ? n : gt + 1;
      } else {
        out.push('<');
        i = lt + 1;
      }
      continue;
    }
    const gt = tagEnd(html, lt + 1);
    if (gt < 0) {
      // The tag never ends (or a quote never closes): the rest is text.
      out.push(html.slice(lt));
      break;
    }
    const tag = html.slice(lt + 1, gt);
    i = gt + 1;
    const closing = m[1] === '/';
    const name = m[2]!.toLowerCase();
    if (SKIP_TAGS.has(name)) {
      // HTML ignores "/>" on ordinary elements: <style/> still starts a style element.
      if (!closing && !(SELF_CLOSING_ALLOWED.has(name) && tag.endsWith('/'))) i = skipElement(html, name, i);
      continue;
    }
    if (name === 'a') {
      if (closing) {
        if (href) out.push(` (${href})`);
        href = null;
      } else {
        const target = attribute(tag, 'href') ?? '';
        href = /^(?:https?:|mailto:)/i.test(target) ? target : null;
      }
    } else if (name === 'br') {
      out.push('\n');
    } else if (name === 'li' && !closing) {
      out.push('\n- ');
    } else if ((name === 'td' || name === 'th') && closing) {
      out.push('\t');
    } else if (BLOCK_TAGS.has(name)) {
      out.push('\n');
    } else if (name === 'img' && !closing) {
      const alt = attribute(tag, 'alt');
      if (alt) out.push(`[image: ${alt}]`);
    }
  }
  return decodeEntities(out.join(''))
    .replace(/[ \t\f\v\u00a0]+/g, (w) => (w.includes('\t') ? '\t' : ' '))
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
