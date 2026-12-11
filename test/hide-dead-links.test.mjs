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
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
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
  assert.match(yml, /\n  schedule:\n\s+- cron: '[^']+'/, 'runs on a schedule so the page heals by itself');
  assert.match(yml, /\n  push:\n\s+branches: \[main\]/);
  assert.match(yml, /\n  workflow_dispatch:/);
});
