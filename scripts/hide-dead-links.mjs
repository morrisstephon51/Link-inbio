#!/usr/bin/env node
// Hide the link buttons on index.html whose target is down for visitors.
//
// The deploy workflow runs this on the checked-out copy just before the upload,
// so the change is in the published page only. index.html in the repo keeps
// every button, and a button comes back by itself on the next run once its
// target answers again.
//
// A link counts as down only when its own server says so:
//   401  sign-in required (a Google Doc that is not shared, a protected deploy)
//   402  payment required (a paused Vercel account answers this on every URL)
//   404 / 410  gone
//   a redirect to accounts.google.com (the Google sign-in page)
// Anything else keeps the button: 403, 429, 5xx and LinkedIn's 999 are what
// sites send to machines, and a timeout or a network error says nothing about
// what a visitor would see. Redirects are not followed.
//
// A button inside an HTML comment is not on the page: it is not asked and not
// touched.
//
// Usage: node scripts/hide-dead-links.mjs index.html [--dry-run]

import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEAD_STATUSES = new Set([401, 402, 404, 410]);
const SIGN_IN_HOSTS = new Set(['accounts.google.com']);
const USER_AGENT = 'Mozilla/5.0 (compatible; link-check)';
const NOTE = 'hidden by scripts/hide-dead-links.mjs';

// An opening tag, with quoted attribute values allowed to contain ">".
const ATTRS = `((?:[^>"']|"[^"]*"|'[^']*')*)`;
const ANCHOR = new RegExp(`<a\\b${ATTRS}>[\\s\\S]*?</a>`, 'gi');
// A heading is a <div> holding plain text. "[^<]*" keeps the match from starting
// at an outer <div> and swallowing the first heading inside it.
const DIV = new RegExp(`<div\\b${ATTRS}>([^<]*)</div>`, 'gi');

// Text a browser does not read as tags: comments, and what sits inside <script>
// and <style>. A button the owner has commented out is not on the page, and a
// note written inside a comment would end that comment early and print its
// tail as text. Blanked with spaces, so every position still fits the page.
// A comment that is never closed runs to the end, as it does in a browser.
const NOT_TAGS = new RegExp(
  `<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))|<(script|style)\\b${ATTRS}>[\\s\\S]*?</\\1\\b[^>]*>`, 'gi');
const tagsOnly = (html) => html.replace(NOT_TAGS, (m) => ' '.repeat(m.length));

// "&amp;" is how "&" is spelled inside an attribute. The browser opens the
// address with a plain "&", so that is the address to ask. Covers the five
// basic names and the numeric forms; anything else is left as written.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeRefs = (s) => s.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g, (whole, dec, hex, name) => {
  if (name) return NAMED[name];
  const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
  const usable = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return usable ? String.fromCodePoint(code) : whole;
});

function attr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}
const hasClass = (attrs, cls) => (attr(attrs, 'class') ?? '').split(/\s+/).includes(cls);

/** Every <a class="link-btn"> on the page, in order. `href` is the address a browser would open. */
export function findButtons(html) {
  const out = [];
  for (const m of tagsOnly(html).matchAll(ANCHOR)) {
    // The attributes as written in the page ("<a" is two characters).
    const attrs = html.slice(m.index + 2, m.index + 2 + m[1].length);
    if (!hasClass(attrs, 'link-btn')) continue;
    const href = decodeRefs(attr(attrs, 'href') ?? '');
    out.push({ start: m.index, end: m.index + m[0].length, href, external: /^https?:\/\//i.test(href) });
  }
  return out;
}

function findLabels(html) {
  const out = [];
  for (const m of tagsOnly(html).matchAll(DIV)) {
    if (!hasClass(m[1], 'section-label')) continue;
    out.push({ start: m.index, end: m.index + m[0].length, text: m[2].trim() });
  }
  return out;
}

/** Is this answer an explicit "a visitor cannot open this"? */
export function classify(answer) {
  const { status, location, error } = answer ?? {};
  let dead = DEAD_STATUSES.has(status);
  if (!dead && status >= 300 && status < 400 && location) {
    try { dead = SIGN_IN_HOSTS.has(new URL(location).hostname); } catch { /* not a URL: no verdict */ }
  }
  return { dead, status, error };
}

/** Ask the server once. Never throws; no answer comes back as { error }. */
export async function probe(url, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(url, {
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const location = res.headers.get('location') ?? undefined;
    try { await res.body?.cancel(); } catch { /* the status is all we need */ }
    return { status: res.status, location };
  } catch (e) {
    return { error: String(e?.cause?.code ?? e?.name ?? e) };
  }
}

// Text that is safe inside an HTML comment: no "--", no "<" or ">".
const forComment = (s) => String(s).replace(/</g, '%3C').replace(/>/g, '%3E').replace(/-(?=-)/g, '%2D');

/**
 * Take the down buttons out of the page. `verdicts` maps an href to
 * { dead, status }; a button with no verdict stays. A section heading goes
 * only when this call removed every button under it.
 */
export function applyVerdicts(html, verdicts) {
  const buttons = findButtons(html);
  const isDead = (b) => b.external && verdicts.get(b.href)?.dead === true;
  const edits = buttons.filter(isDead).map((b) => ({
    start: b.start,
    end: b.end,
    text: `<!-- ${NOTE}: ${forComment(verdicts.get(b.href).status ?? 'down')} ${forComment(b.href)} -->`,
  }));
  if (edits.length === 0) return html;

  const labels = findLabels(html);
  labels.forEach((label, i) => {
    const until = i + 1 < labels.length ? labels[i + 1].start : Infinity;
    const under = buttons.filter((b) => b.start >= label.end && b.start < until);
    if (under.length > 0 && under.every(isDead)) {
      edits.push({
        start: label.start,
        end: label.end,
        text: `<!-- ${NOTE}: every link under "${forComment(label.text)}" is down -->`,
      });
    }
  });

  // Last edit first, so the earlier positions stay valid.
  edits.sort((a, b) => b.start - a.start);
  let out = html;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/** Ask every outside link once and return the edited page plus what was found. */
export async function hideDeadLinks(html, { probeImpl = probe } = {}) {
  const hrefs = [...new Set(findButtons(html).filter((b) => b.external).map((b) => b.href))];
  const answers = await Promise.all(hrefs.map((h) => probeImpl(h)));
  const verdicts = new Map(hrefs.map((h, i) => [h, classify(answers[i])]));
  const report = hrefs.map((href) => ({ href, ...verdicts.get(href) }));
  return { html: applyVerdicts(html, verdicts), report };
}

async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const file = argv.find((a) => !a.startsWith('--'));
  if (!file) throw new Error('usage: node scripts/hide-dead-links.mjs <page.html> [--dry-run]');

  const before = readFileSync(file, 'utf8');
  if (findButtons(before).length === 0) {
    throw new Error(`no link buttons found in ${file}; if the page layout changed, update findButtons`);
  }

  const { html: after, report } = await hideDeadLinks(before);
  for (const r of report) {
    const what = r.status ?? '---';
    console.log(`${r.dead ? 'HIDE' : 'keep'}  ${String(what).padEnd(3)}  ${r.href}${r.error ? `  (${r.error})` : ''}`);
  }
  const hidden = report.filter((r) => r.dead);
  console.log(`${hidden.length} of ${report.length} outside links hidden${dryRun ? ' (dry run, file not changed)' : ''}`);

  if (!dryRun && after !== before) writeFileSync(file, after);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = hidden.length
      ? ['### Link buttons hidden on this deploy', '', ...hidden.map((r) => `- ${r.status} ${r.href}`), '',
         'Each one comes back by itself on the next run after its target answers again.', '']
      : ['### Link buttons: none hidden', ''];
    const silent = report.filter((r) => r.status === undefined).length;
    if (silent) lines.push(`${silent} of ${report.length} links gave no answer and were kept.`, '');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (e) => { console.error(`hide-dead-links: ${e.message}`); process.exit(1); },
  );
}
