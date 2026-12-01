// Inline-script tooling for the "no 'unsafe-inline' in script-src" policy
// (CSP hardening, 2026-12). Plain ESM with no dependencies so it runs both from
// node build steps (averrow-marketing/scripts/externalize-inline-scripts.mjs)
// and from vitest. Types: ./inline-scripts.d.mts.
//
// Policy: every executable script on every page we serve is an external file
// from 'self'. No inline executable <script>, no on*= handler attributes, no
// javascript: URLs. Data blocks (type application/ld+json | application/json)
// are never executed, so CSP does not apply to them and they are allowed.
//
// The scanner is a small tokenizer, not a full HTML parser: it skips comments,
// reads quoted attribute values (a `>` inside one does not end a tag) and does
// not look inside <script> / <style> bodies for tags. It is meant for
// machine-generated HTML (Astro, Vite, the Worker templates).

import { createHash } from 'node:crypto';

/** <script type=…> values that are data blocks the browser never executes. */
export const DATA_SCRIPT_TYPES = ['application/ld+json', 'application/json'];

// Groups: 1 script attrs, 2 script body, 3 style attrs, 4 other tag name, 5 other tag attrs.
const TOKEN_RE = /<!--[\s\S]*?-->|<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>|<style\b((?:"[^"]*"|'[^']*'|[^>"'])*)>[\s\S]*?<\/style\s*>|<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t', newline: '\n', nbsp: '\u00a0', lpar: '(', rpar: ')', sol: '/', num: '#' };

/** Decode the HTML character references a browser would decode in an attribute
 *  value (numeric, hex, and the few named ones that matter for URL schemes). A
 *  reference without its `;` is decoded too, as browsers do. */
export function decodeEntities(v) {
  return v.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (all, hex, dec, name) => {
    if (hex !== undefined || dec !== undefined) {
      const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    const k = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, k) ? NAMED_ENTITIES[k] : all;
  });
}

const URL_ATTRS = ['href', 'src', 'action', 'formaction', 'xlink:href', 'data', 'poster', 'background', 'ping'];

/** True when an attribute value is a javascript: URL after entity decoding,
 *  with the tab / newline / CR a browser strips inside the scheme removed. */
function isJavascriptUrl(value) {
  const d = decodeEntities(value).replace(/[\t\n\r]/g, '');
  return /^[\s\u0000-\u001f]*javascript:/i.test(d);
}

function attrViolations(tagName, attrsRaw, depth) {
  const out = [];
  for (const a of parseAttrs(attrsRaw)) {
    if (/^on[a-z]+$/.test(a.name)) out.push(`inline handler <${tagName} ${a.name}=…>`);
    else if (URL_ATTRS.includes(a.name) && isJavascriptUrl(a.value ?? '')) out.push(`javascript: URL <${tagName} ${a.name}=…>`);
    else if (a.name === 'srcdoc' && depth < 3) {
      for (const v of scan(decodeEntities(a.value ?? ''), depth + 1)) out.push(`srcdoc of <${tagName}>: ${v}`);
    }
  }
  return out;
}
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Parse an attribute string into [{ name (lowercase), value }]. */
export function parseAttrs(attrs) {
  const out = [];
  for (const m of attrs.matchAll(ATTR_RE)) {
    out.push({ name: m[1].toLowerCase(), value: m[2] ?? m[3] ?? m[4] ?? null });
  }
  return out;
}

function attr(list, name) {
  const a = list.find((x) => x.name === name);
  return a ? (a.value ?? '') : undefined;
}

/** Every <script> element: { start, end, attrs (raw), attrList, src, type, body, executable, data }. */
export function findScripts(html) {
  const out = [];
  for (const m of html.matchAll(TOKEN_RE)) {
    if (/^<script\b/i.test(m[0])) {
      const attrList = parseAttrs(m[1] ?? '');
      const type = (attr(attrList, 'type') ?? '').trim().toLowerCase();
      const src = attr(attrList, 'src');
      const data = DATA_SCRIPT_TYPES.includes(type);
      // Executable per the HTML spec: no type, empty type, module, or a
      // JavaScript MIME type. Anything else is a data block (or, for
      // importmap / speculationrules, flagged separately by the scanner).
      const executable = !data && (type === '' || type === 'module' || /^(text|application)\/(x-)?(java|ecma)script$/.test(type));
      out.push({
        start: m.index, end: m.index + m[0].length, attrs: m[1] ?? '', attrList,
        src, type, body: m[2] ?? '', executable, data,
      });
    }
  }
  return out;
}

/** Violations of the no-inline-script policy in one HTML document (empty = clean). */
export function findInlineScriptViolations(html) {
  return scan(html, 0);
}

function scan(html, depth) {
  const out = [];
  for (const m of html.matchAll(TOKEN_RE)) {
    if (/^<script\b/i.test(m[0])) {
      const s = findScripts(m[0])[0];
      if (s.src === undefined && !s.data && s.body.trim() !== '') {
        if (s.executable) out.push(`inline <script${s.type ? ` type="${s.type}"` : ''}>: ${s.body.trim().slice(0, 60).replace(/\s+/g, ' ')}`);
        else out.push(`inline <script type="${s.type}"> (not a data type we allow)`);
      }
      out.push(...attrViolations('script', m[1] ?? '', depth));
    } else if (/^<style\b/i.test(m[0])) {
      out.push(...attrViolations('style', m[3] ?? '', depth));
    } else if (m[4] !== undefined) {
      out.push(...attrViolations(m[4], m[5] ?? '', depth));
    }
  }
  return out;
}

/** Short content hash used in extracted file names. */
export function contentHash(source) {
  return createHash('sha256').update(source).digest('hex').slice(0, 12);
}

/** sha256 CSP source (`'sha256-…'`) for an inline script body, byte for byte. */
export function cspHash(source) {
  return `'sha256-${createHash('sha256').update(source).digest('base64')}'`;
}

/**
 * Replace every inline executable <script> with `<script src=…>` (other
 * attributes kept, e.g. type="module"). `emit(fileName, source)` is called once
 * per distinct body; the file is named `${prefix}-<hash12>.js` and referenced
 * at `${urlBase}${fileName}`. Returns the rewritten HTML.
 */
export function externalizeInlineScripts(html, { prefix = 'inline', urlBase = '/', emit }) {
  const scripts = findScripts(html).filter((s) => s.src === undefined && s.executable);
  let out = '';
  let last = 0;
  for (const s of scripts) {
    out += html.slice(last, s.start);
    last = s.end;
    // An empty inline script does nothing: drop it rather than mint an empty file.
    if (s.body.trim() === '') continue;
    const fileName = `${prefix}-${contentHash(s.body)}.js`;
    emit(fileName, s.body);
    // Classic: defer / async are ignored while the script is inline but take effect
    // once it has a src (they would change its timing), so they are not carried over.
    // Module: `defer` is a no-op either way, but `async` is meaningful on an inline
    // module (run as soon as ready, not after parse), so it is kept.
    const isModule = s.type === 'module';
    const rest = s.attrList
      .filter((a) => a.name !== 'src' && a.name !== 'defer' && !(a.name === 'async' && !isModule))
      .map((a) => (a.value === null ? a.name : `${a.name}="${a.value.replace(/"/g, '&quot;')}"`));
    out += `<script${rest.length ? ' ' + rest.join(' ') : ''} src="${urlBase}${fileName}"></script>`;
  }
  return out + html.slice(last);
}
