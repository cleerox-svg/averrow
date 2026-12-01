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

const TOKEN_RE = /<!--[\s\S]*?-->|<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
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
  const out = [];
  for (const s of findScripts(html)) {
    if (s.src !== undefined) continue; // external: fine (origin is CSP's job)
    if (s.data) continue;
    if (s.executable) out.push(`inline <script${s.type ? ` type="${s.type}"` : ''}>: ${s.body.trim().slice(0, 60).replace(/\s+/g, ' ')}`);
    else out.push(`inline <script type="${s.type}"> (not a data type we allow)`);
  }
  for (const m of html.matchAll(TOKEN_RE)) {
    if (m[3] === undefined) continue;
    for (const a of parseAttrs(m[4] ?? '')) {
      if (/^on[a-z]+$/.test(a.name)) out.push(`inline handler <${m[3]} ${a.name}=…>`);
      else if (['href', 'src', 'action', 'formaction', 'xlink:href', 'data'].includes(a.name) &&
        /^[\s\u0000-\u001f]*javascript:/i.test(a.value ?? '')) out.push(`javascript: URL <${m[3]} ${a.name}=…>`);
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
  const scripts = findScripts(html).filter((s) => s.src === undefined && s.executable && s.body.trim() !== '');
  let out = '';
  let last = 0;
  for (const s of scripts) {
    const fileName = `${prefix}-${contentHash(s.body)}.js`;
    emit(fileName, s.body);
    const rest = s.attrList.filter((a) => a.name !== 'src').map((a) => (a.value === null ? a.name : `${a.name}="${a.value.replace(/"/g, '&quot;')}"`));
    out += html.slice(last, s.start) + `<script${rest.length ? ' ' + rest.join(' ') : ''} src="${urlBase}${fileName}"></script>`;
    last = s.end;
  }
  return out + html.slice(last);
}
