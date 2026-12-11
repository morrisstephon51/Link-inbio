// Tests for scripts/hide-dead-links.mjs.
//
// The stand-in server below answers with whatever status the path names
// (/s/402 -> 402). Its rules were written from what the real hosts sent on
// 2026-12-10: a paused Vercel deployment answers 402, a private Google Doc
// answers 401, a public one 200, LinkedIn answers 999 to machines.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'hide-dead-links.mjs');
const { findButtons, classify, probe, applyVerdicts, hideDeadLinks } = await import(SCRIPT);

const SHIPPED = readFileSync(join(ROOT, 'index.html'), 'utf8');

function page(...rows) {
  return [
    '<head><style>.link-btn { display:flex }</style></head><body>',
    '  <div class="links">',
    ...rows.map((r) => '    ' + r),
    '  </div>',
    '  <footer><p>foot</p></footer>',
    "<script>document.querySelector('.links')</script></body>",
  ].join('\n');
}
const label = (t) => `<div class="section-label">${t}</div>`;
const btn = (href, text = 'A button') =>
  `<a class="link-btn" href="${href}" target="_blank" rel="noopener noreferrer">\n      <div class="label">${text}<span>sub</span></div>\n    </a>`;

// ---- stand-in server -------------------------------------------------------
let server, base;
const hits = [];
test.before(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url);
    const m = /^\/s\/(\d+)/.exec(req.url);
    if (m) { res.writeHead(Number(m[1]), { 'content-type': 'text/plain' }); return res.end('x'); }
    if (req.url === '/to-landing') { res.writeHead(301, { location: '/landing' }); return res.end(); }
    if (req.url === '/to-google-signin') {
      res.writeHead(302, { location: 'https://accounts.google.com/ServiceLogin?continue=x' });
      return res.end();
    }
    if (req.url === '/to-dead') { res.writeHead(302, { location: '/s/402' }); return res.end(); }
    if (req.url === '/slow') return; // never answers
    // Two routes that tell "&" from "&amp;": each has one answer for the exact
    // address and the opposite answer for anything else.
    if (req.url.startsWith('/q?')) { res.writeHead(req.url === '/q?a=1&b=2' ? 200 : 404); return res.end(); }
    if (req.url.startsWith('/paused?')) { res.writeHead(req.url === '/paused?a=1&b=2' ? 402 : 200); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<p>ok</p>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });

// ---- finding the buttons ---------------------------------------------------
test('finds every link button on the shipped page', () => {
  const found = findButtons(SHIPPED);
  const independent = SHIPPED.split('class="link-btn"').length - 1;
  assert.equal(independent, 11, 'the shipped page has 11 buttons; update this test if that changes');
  assert.equal(found.length, independent);
  for (const b of found) assert.ok(b.href.length > 0, 'every button has an href');
  const external = found.filter((b) => b.external).map((b) => b.href);
  assert.equal(external.length, 9);
  assert.ok(external.includes('https://theplugai.info'));
  const local = found.filter((b) => !b.external).map((b) => b.href).sort();
  assert.deepEqual(local, ['dashboard.html', 'resume.html']);
});

test('finds a button whatever the attribute order or quote style', () => {
  const html = page(
    `<a href='https://a.example/x' class='big link-btn'>one</a>`,
    `<a target="_blank" href="https://b.example/" class="link-btn wide">two</a>`,
    `<a class="other" href="https://c.example/">not a button</a>`,
    `<a class="link-btn-ish" href="https://d.example/">not a button either</a>`,
  );
  assert.deepEqual(findButtons(html).map((b) => b.href), ['https://a.example/x', 'https://b.example/']);
});

test('a button inside an HTML comment is not a button', () => {
  const html = page(
    `<!-- ${btn('https://off.example/', 'Switched off')} -->`,
    btn('https://a.example/'),
    `<!-- <a class="link-btn" href="https://half.example/"> an opening tag and no closing one -->`,
    btn('https://b.example/'),
    `<!-- one --> ${btn('https://c.example/')} <!-- two -->`,
  );
  assert.deepEqual(findButtons(html).map((b) => b.href), ['https://a.example/', 'https://b.example/', 'https://c.example/']);
  // The odd ways a comment can end.
  const found = (s) => findButtons(page(s)).map((b) => b.href);
  const a = btn('https://a.example/');
  assert.deepEqual(found(`<!-->${a}<!-- x -->`), ['https://a.example/'], '"<!-->" is a whole, empty comment');
  assert.deepEqual(found(`<!--->${a}<!-- x -->`), ['https://a.example/'], 'so is "<!--->"');
  assert.deepEqual(found(`<!-- x --!>${a}<!-- y -->`), ['https://a.example/'], '"--!>" ends a comment too');
  assert.deepEqual(found(`${a}<!-- never closed ${btn('https://b.example/')}`), ['https://a.example/'], 'an unclosed comment runs to the end of the page');
  // Comment-like text inside an address is part of the address.
  assert.deepEqual(found(btn('https://a.example/?q=<!--x-->')), ['https://a.example/?q=<!--x-->']);
});

test('script and style text is not read as tags', () => {
  const html = [
    '<head><style>/* <a class="link-btn" href="https://css.example/">x</a> */</style></head><body>',
    '<script>for (let i = 0; i<a.length; i++) { /* > */ }</script>',
    `<div class="links">${btn('https://first.example/')}${btn('https://second.example/')}</div>`,
    `<script>const s = '<a class="link-btn" href="https://js.example/">x</a>';</script></body>`,
  ].join('\n');
  assert.deepEqual(findButtons(html).map((b) => b.href), ['https://first.example/', 'https://second.example/']);
  // Tag names in capitals, and a style block that mentions the other closing tag.
  const found = (s) => findButtons(page(s)).map((b) => b.href);
  const a = btn('https://a.example/');
  assert.deepEqual(found(`<SCRIPT>'${btn('https://js.example/')}'</SCRIPT>${a}`), ['https://a.example/']);
  assert.deepEqual(found(`<style>/* </script> ${btn('https://css.example/')} */</style>${a}`), ['https://a.example/']);
});

test('the address of a button is the one a browser opens: &amp; is one &', () => {
  const hrefs = (...h) => findButtons(page(...h.map((x) => btn(x)))).map((b) => b.href);
  assert.deepEqual(hrefs('https://a.example/?x=1&amp;y=2'), ['https://a.example/?x=1&y=2']);
  assert.deepEqual(hrefs('https://a.example/?x=1&#38;y=2&#x26;z=3&#X26;w=4'), ['https://a.example/?x=1&y=2&z=3&w=4']);
  assert.deepEqual(hrefs('https://a.example/?q=&quot;hi&quot;&amp;r=&lt;&gt;&apos;'), [`https://a.example/?q="hi"&r=<>'`]);
  assert.deepEqual(hrefs('https://a.example/?x=&amp;amp;'), ['https://a.example/?x=&amp;'], 'decoded once, not twice');
  // Not character references: left exactly as written.
  for (const plain of ['https://a.example/?x=1&y=2', 'https://a.example/?a=1&region=us&amp=2', 'https://a.example/?a=1&bogus;b', 'https://a.example/?n=&#;&#x;&#0;&#xD800;&#x110000;']) {
    assert.deepEqual(hrefs(plain), [plain]);
  }
});

// ---- the rule --------------------------------------------------------------
test('only an explicit sign-in, payment or gone answer counts as down', () => {
  for (const s of [401, 402, 404, 410]) assert.equal(classify({ status: s }).dead, true, `status ${s}`);
  for (const s of [200, 204, 301, 302, 304, 400, 403, 405, 429, 500, 502, 503, 999]) {
    assert.equal(classify({ status: s }).dead, false, `status ${s}`);
  }
  assert.equal(classify({ error: 'timeout' }).dead, false);
  assert.equal(classify({ error: 'ECONNREFUSED' }).dead, false);
  assert.equal(classify({}).dead, false, 'no answer at all is not a verdict');
  assert.equal(classify(undefined).dead, false);
});

test('a redirect to the Google sign-in page counts as down, any other redirect does not', () => {
  const signin = { status: 302, location: 'https://accounts.google.com/ServiceLogin?x=1' };
  assert.equal(classify(signin).dead, true);
  assert.equal(classify({ status: 302, location: 'https://accounts.google.com.evil.example/' }).dead, false);
  assert.equal(classify({ status: 301, location: 'https://www.linkedin.com/in/someone' }).dead, false);
  assert.equal(classify({ status: 302, location: 'not a url' }).dead, false);
  assert.equal(classify({ status: 200, location: 'https://accounts.google.com/' }).dead, false);
});

// ---- asking a real server --------------------------------------------------
test('probe reports the status the server sent and does not follow redirects', async () => {
  assert.equal((await probe(`${base}/s/402`)).status, 402);
  assert.equal((await probe(`${base}/s/401`)).status, 401);
  assert.equal((await probe(`${base}/ok`)).status, 200);
  hits.length = 0;
  const r = await probe(`${base}/to-dead`);
  assert.equal(r.status, 302);
  assert.deepEqual(hits, ['/to-dead'], 'the redirect target was never requested');
  assert.equal(classify(r).dead, false);
  const g = await probe(`${base}/to-google-signin`);
  assert.equal(g.location, 'https://accounts.google.com/ServiceLogin?continue=x');
  assert.equal(classify(g).dead, true);
});

test('probe gives up on a silent server and on a closed port without throwing', async () => {
  const t0 = Date.now();
  const slow = await probe(`${base}/slow`, { timeoutMs: 300 });
  assert.ok(Date.now() - t0 < 3000, 'bounded by the timeout');
  assert.equal(slow.status, undefined);
  assert.ok(slow.error, 'carries an error note');
  assert.equal(classify(slow).dead, false);
  const refused = await probe('http://127.0.0.1:1/');
  assert.ok(refused.error);
  assert.equal(classify(refused).dead, false);
  const bad = await probe('http://[not-a-host/');
  assert.ok(bad.error);
});

// ---- editing the page ------------------------------------------------------
test('removes exactly the buttons that are down and nothing else', () => {
  const html = page(label('One'), btn('https://up.example/'), btn('https://down.example/', 'Gone one'), btn('resume.html'));
  const out = applyVerdicts(html, new Map([
    ['https://up.example/', { dead: false, status: 200 }],
    ['https://down.example/', { dead: true, status: 402 }],
  ]));
  assert.deepEqual(findButtons(out).map((b) => b.href), ['https://up.example/', 'resume.html']);
  assert.ok(!out.includes('Gone one'));
  assert.ok(out.includes('<!-- hidden by scripts/hide-dead-links.mjs: 402 https://down.example/ -->'));
  assert.ok(out.includes(label('One')), 'the section still has buttons, so its heading stays');
  const cut = (s) => [s.slice(0, s.indexOf('<div class="links">')), s.slice(s.indexOf('<footer>'))];
  assert.deepEqual(cut(out), cut(html), 'everything outside the link list is untouched');
});

test('a section heading goes when all of its buttons are down, and only then', () => {
  const html = page(
    label('First'), btn('https://down.example/1'), btn('https://down.example/2'),
    label('Second'), btn('https://down.example/3'), btn('https://up.example/'),
    label('Last'), btn('https://down.example/4'),
  );
  const dead = { dead: true, status: 402 };
  const out = applyVerdicts(html, new Map([
    ['https://down.example/1', dead], ['https://down.example/2', dead],
    ['https://down.example/3', dead], ['https://down.example/4', dead],
    ['https://up.example/', { dead: false, status: 200 }],
  ]));
  assert.ok(!out.includes(label('First')));
  assert.ok(out.includes(label('Second')));
  assert.ok(!out.includes(label('Last')), 'the last section has no heading after it to stop at');
  assert.deepEqual(findButtons(out).map((b) => b.href), ['https://up.example/']);
  assert.ok(out.includes('<footer><p>foot</p></footer>'));
});

test('a heading that was already empty in the source is left alone', () => {
  const html = page(label('Empty on purpose'), label('Full'), btn('https://up.example/'), btn('https://down.example/'));
  const quiet = applyVerdicts(html, new Map([['https://up.example/', { dead: false, status: 200 }]]));
  assert.equal(quiet, html);
  const out = applyVerdicts(html, new Map([['https://down.example/', { dead: true, status: 402 }]]));
  assert.ok(out.includes(label('Empty on purpose')), 'still there when another button is removed');
  assert.ok(out.includes(label('Full')));
  assert.deepEqual(findButtons(out).map((b) => b.href), ['https://up.example/']);
});

test('a page on this site is never removed, whatever verdict is handed in', () => {
  const html = page(label('One'), btn('resume.html'), btn('https://down.example/'));
  const dead = { dead: true, status: 404 };
  const out = applyVerdicts(html, new Map([['resume.html', dead], ['https://down.example/', dead]]));
  assert.deepEqual(findButtons(out).map((b) => b.href), ['resume.html']);
  assert.ok(out.includes(label('One')));
});

test('with nothing down the page comes back byte for byte', () => {
  const verdicts = new Map(findButtons(SHIPPED).filter((b) => b.external).map((b) => [b.href, { dead: false, status: 200 }]));
  assert.equal(applyVerdicts(SHIPPED, verdicts), SHIPPED);
  assert.equal(applyVerdicts(SHIPPED, new Map()), SHIPPED, 'no verdict for a button means keep it');
});

test('running it on its own output changes nothing more', () => {
  const html = page(label('One'), btn('https://down.example/'), btn('https://up.example/'));
  const v = new Map([['https://down.example/', { dead: true, status: 404 }]]);
  const once = applyVerdicts(html, v);
  assert.equal(applyVerdicts(once, v), once);
});

test('a link with two dashes or an angle bracket cannot break out of the note left behind', () => {
  const html = page(label('One'), btn('https://down.example/a--b-->x'), btn('https://up.example/'));
  const out = applyVerdicts(html, new Map([['https://down.example/a--b-->x', { dead: true, status: 410 }]]));
  const notes = out.match(/<!--[\s\S]*?-->/g);
  assert.equal(notes.length, 1);
  assert.ok(!notes[0].slice(4, -3).includes('--'));
  assert.ok(!notes[0].slice(4, -3).includes('>'));
  assert.deepEqual(findButtons(out).map((b) => b.href), ['https://up.example/']);
});

// What a browser shows once comments are gone. A browser ends a comment at the
// first "-->", so a note written inside a comment leaves its tail on the page.
const shown = (html) => html.replace(/<!--[\s\S]*?-->/g, '');

test('a commented-out button whose link is down is left alone and never asked', async () => {
  const off = `<!-- ${btn('https://down.example/off', 'Switched off')} -->`;
  const html = page(label('One'), off, btn('https://down.example/live', 'Live'), btn('https://up.example/'));
  const calls = [];
  const { html: out } = await hideDeadLinks(html, {
    probeImpl: async (u) => { calls.push(u); return { status: u.includes('down') ? 402 : 200 }; },
  });
  assert.deepEqual(calls, ['https://down.example/live', 'https://up.example/']);
  assert.ok(out.includes(off), 'the commented-out button is byte for byte as the owner left it');
  assert.ok(!out.includes('Live'));
  assert.ok(!shown(out).includes('-->'), 'no comment tail is printed on the page');
  assert.ok(!shown(out).includes('<!--'));
  assert.equal(shown(out).replace(/\s+/g, ''), shown(html.replace(btn('https://down.example/live', 'Live'), '')).replace(/\s+/g, ''),
    'the visible page is the original minus the one live button that is down');
});

test('a commented-out heading is not a heading', () => {
  const oldHeading = `<!-- ${label('Old section')} -->`;
  const html = page(label('Real'), btn('https://up.example/'), oldHeading, btn('https://down.example/'));
  const out = applyVerdicts(html, new Map([['https://down.example/', { dead: true, status: 402 }]]));
  assert.ok(out.includes(oldHeading));
  assert.ok(out.includes(label('Real')), 'Real still has a live button: the commented-out heading does not split the section');
  assert.ok(!shown(out).includes('-->'));
  // And the other way round: with the only live button under it down, Real goes.
  const all = applyVerdicts(html, new Map([['https://down.example/', { dead: true, status: 402 }], ['https://up.example/', { dead: true, status: 404 }]]));
  assert.ok(!shown(all).includes('Real'));
  assert.ok(all.includes(oldHeading));
  assert.ok(!shown(all).includes('-->'));
});

test('a button with &amp; in its link is asked at the real address and hidden by it', async () => {
  const calls = [];
  const html = page(label('One'), btn('https://x.example/p?a=1&amp;b=2', 'Amp'), btn('https://x.example/p?a=1&#38;b=2', 'Numeric'), btn('https://up.example/'));
  const { html: out, report } = await hideDeadLinks(html, {
    probeImpl: async (u) => { calls.push(u); return { status: u.includes('x.example') ? 402 : 200 }; },
  });
  assert.deepEqual(calls, ['https://x.example/p?a=1&b=2', 'https://up.example/'], 'two spellings of one address are asked once');
  assert.deepEqual(findButtons(out).map((b) => b.href), ['https://up.example/']);
  assert.ok(out.includes('<!-- hidden by scripts/hide-dead-links.mjs: 402 https://x.example/p?a=1&b=2 -->'));
  assert.equal(report.length, 2);
});

test('the same link on two buttons is asked once and both follow the answer', async () => {
  const calls = [];
  const html = page(label('One'), btn('https://twice.example/'), btn('https://twice.example/'), btn('resume.html'), btn('mailto:a@b.example'));
  const { html: out, report } = await hideDeadLinks(html, {
    probeImpl: async (u) => { calls.push(u); return { status: 402 }; },
  });
  assert.deepEqual(calls, ['https://twice.example/'], 'pages on this site and mail links are never asked');
  assert.deepEqual(findButtons(out).map((b) => b.href), ['resume.html', 'mailto:a@b.example']);
  assert.equal(report.filter((r) => r.dead).length, 1);
});

test('the shipped page against today\'s answers: 7 of 11 buttons go, 4 stay', async () => {
  // What each host answered on 2026-12-10 (no redirects followed).
  const today = (u) => {
    if (u.includes('vercel.app') || u.includes('theplugai.info')) return { status: 402 };
    if (u.includes('docs.google.com')) return { status: 401 };
    if (u.includes('linkedin.com')) return { status: 999 };
    return { status: 200 };
  };
  const { html: out, report } = await hideDeadLinks(SHIPPED, { probeImpl: async (u) => today(u) });
  assert.equal(report.filter((r) => r.dead).length, 7);
  assert.deepEqual(findButtons(out).map((b) => b.href), [
    'https://github.com/morrisstephon51', 'resume.html',
    'https://www.linkedin.com/in/stephonmorris51/', 'dashboard.html',
  ]);
  assert.ok(!out.includes('<div class="section-label">The Plug AI</div>'), 'all three of its buttons are down');
  assert.ok(out.includes('<div class="section-label">Work & Portfolio</div>'));
  assert.ok(out.includes('<div class="section-label">Connect</div>'));
});

// ---- the command the workflow runs -----------------------------------------
function tempPage(html) {
  const dir = mkdtempSync(join(tmpdir(), 'hide-dead-links-'));
  const file = join(dir, 'index.html');
  writeFileSync(file, html);
  return { dir, file };
}
// Not spawnSync: that would block this process, and the stand-in server lives in it.
function runWith(env, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const run = (...args) => runWith({ GITHUB_STEP_SUMMARY: '' }, ...args);

test('command: rewrites the file, prints one line per link, exits 0', async (t) => {
  const html = page(label('Paid'), btn(`${base}/s/402`, 'Paused'), label('Free'), btn(`${base}/ok`, 'Fine'), btn(`${base}/s/999`), btn('resume.html'));
  const { dir, file } = tempPage(html);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await run(file);
  assert.equal(r.status, 0, r.stderr);
  const out = readFileSync(file, 'utf8');
  assert.deepEqual(findButtons(out).map((b) => b.href), [`${base}/ok`, `${base}/s/999`, 'resume.html']);
  assert.ok(!out.includes(label('Paid')));
  assert.match(r.stdout, /HIDE\s+402\s+http:\/\/127\.0\.0\.1:\d+\/s\/402/);
  assert.match(r.stdout, /keep\s+999/);
  assert.match(r.stdout, /1 of 3 outside links hidden/);
});

test('command: --dry-run prints the same verdicts and leaves the file alone', async (t) => {
  const html = page(label('Paid'), btn(`${base}/s/402`), btn(`${base}/ok`));
  const { dir, file } = tempPage(html);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await run(file, '--dry-run');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /HIDE\s+402/);
  assert.equal(readFileSync(file, 'utf8'), html);
});

test('command: a link written with &amp; is asked the way a browser asks it', async (t) => {
  // /q answers 200 only at the exact address, /paused answers 402 only at the exact address.
  const html = page(label('One'), btn(`${base}/q?a=1&amp;b=2`, 'Works'), btn(`${base}/paused?a=1&amp;b=2`, 'Paused'));
  const { dir, file } = tempPage(html);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  hits.length = 0;
  const r = await run(file);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([...hits].sort(), ['/paused?a=1&b=2', '/q?a=1&b=2']);
  const out = readFileSync(file, 'utf8');
  assert.ok(out.includes('Works'), 'a working link is not hidden because of how it is spelled');
  assert.ok(!out.includes('Paused'), 'a paused one is not kept because of how it is spelled');
  assert.match(r.stdout, /1 of 2 outside links hidden/);
});

test('command: a commented-out button that is down does not put text on the page', async (t) => {
  const off = `<!-- ${btn(`${base}/s/402`, 'Switched off')} -->`;
  const html = page(label('One'), off, btn(`${base}/ok`, 'Fine'));
  const { dir, file } = tempPage(html);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  hits.length = 0;
  const r = await run(file);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(file, 'utf8'), html, 'nothing to hide: the file is not touched');
  assert.deepEqual(hits, ['/ok'], 'the commented-out link is not asked');
  assert.match(r.stdout, /0 of 1 outside links hidden/);
});

test('command: a missing file or no file exits non-zero and writes nothing', async (t) => {
  const { dir } = tempPage('x');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, 'nope.html');
  assert.notEqual((await run(missing)).status, 0);
  assert.equal(existsSync(missing), false);
  assert.notEqual((await run()).status, 0);
});

test('command: a page with no link buttons is refused, not rewritten', async (t) => {
  const html = '<html><body><p>nothing here</p></body></html>';
  const { dir, file } = tempPage(html);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await run(file);
  assert.notEqual(r.status, 0, 'the page layout changed and the script no longer sees the buttons');
  assert.equal(readFileSync(file, 'utf8'), html);
});

test('command: writes the list of hidden links to the run summary when asked', async (t) => {
  const html = page(label('Paid'), btn(`${base}/s/402`, 'Paused'), btn(`${base}/ok`));
  const { dir, file } = tempPage(html);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = join(dir, 'summary.md');
  const r = await runWith({ GITHUB_STEP_SUMMARY: summary }, file);
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(summary, 'utf8');
  assert.match(text, /402/);
  assert.match(text, /\/s\/402/);
});

test('command: a link that gives no answer is kept and the summary says so', async (t) => {
  const html = page(label('One'), btn('http://127.0.0.1:1/'), btn(`${base}/ok`));
  const { dir, file } = tempPage(html);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = join(dir, 'summary.md');
  const r = await runWith({ GITHUB_STEP_SUMMARY: summary }, file);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(file, 'utf8'), html);
  assert.match(r.stdout, /keep\s+---\s+http:\/\/127\.0\.0\.1:1\//);
  assert.match(readFileSync(summary, 'utf8'), /1 of 2 links gave no answer and were kept/);
});

// ---- the workflow that calls it --------------------------------------------
test('the deploy workflow runs the step before the upload, daily, and cannot be stopped by it', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'pages.yml'), 'utf8');
  // The whole line: a trailing --dry-run would turn the step into a no-op.
  const line = /^ +run: node scripts\/hide-dead-links\.mjs index\.html$/m.exec(yml);
  assert.ok(line, 'the step exists and runs for real on index.html');
  const step = line.index;
  const upload = yml.indexOf('actions/upload-pages-artifact');
  const checkout = yml.indexOf('actions/checkout');
  assert.ok(checkout < step && step < upload, 'after checkout, before the upload');
  const block = yml.slice(yml.lastIndexOf('\n      - ', step), step);
  assert.match(block, /continue-on-error: true/, 'a failure here must not stop the deploy');
  // The whole step, to the start of the next one: an "if:" can sit after "run:".
  const next = yml.indexOf('\n      - ', step);
  const whole = yml.slice(yml.lastIndexOf('\n      - ', step), next === -1 ? yml.length : next);
  assert.doesNotMatch(whole, /^\s*(?:- )?if\s*:/m, 'the step has no condition: an "if: false" would switch it off quietly');
  assert.match(yml, /\n  schedule:\n\s+- cron: '[^']+'/, 'runs on a schedule so the page heals by itself');
  assert.match(yml, /\n  push:\n\s+branches: \[main\]/);
  assert.match(yml, /\n  workflow_dispatch:/);
});

// ---- the command that runs these tests -------------------------------------
// The "test" line from package.json, run in a throwaway folder that holds one
// test of each kind. A line that names one extension (test/*.test.mjs) passes
// while a .ts test next to it never runs; "node --test test/" runs nothing on
// Node 22 and 24 (Cannot find module). Checked on 18, 20, 22, 24 and 26.
test('npm test runs every test file in test/ and nothing else', { skip: process.platform === 'win32' }, async (t) => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'npm-test-line-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(dir, 'test', 'one.test.mjs'), "import test from 'node:test';\ntest('ran-the-mjs-one', () => {});\n");
  writeFileSync(join(dir, 'test', 'helper.mjs'), "throw new Error('a helper is not a test');\n");
  // Node reads .ts by itself from 22.18 on; older ones cannot run such a test at all.
  const readsTs = Boolean(process.features.typescript);
  if (readsTs) {
    writeFileSync(join(dir, 'test', 'two.test.ts'), "import test from 'node:test';\nconst n: number = 1;\ntest('ran-the-ts-one', () => {});\n");
  }
  const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
  delete env.NODE_TEST_CONTEXT; // or the inner run thinks it is a child of this one and prints nothing
  const r = await new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', scripts.test], { cwd: dir, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, out }));
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ran-the-mjs-one/);
  if (readsTs) assert.match(r.out, /ran-the-ts-one/, 'a .ts test in test/ is run too');
  assert.match(r.out, new RegExp(`^(?:#|ℹ) tests ${readsTs ? 2 : 1}$`, 'm'), 'the helper file is not run as a test');
});
