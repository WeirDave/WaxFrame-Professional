#!/usr/bin/env node
// Build: 20261207-002
// check-help-bundle.mjs — what leaves the Help page carries no credential.
//
// help.html assembles its own diagnostic bundle (js/help-page.js) and its own
// prefilled GitHub issue, separately from the app's exports, so
// check-export-redaction.mjs says nothing about either. With "Include my
// document" ticked the bundle shipped the failure record, the Deep Dive ring
// buffer and the Live Console exactly as stored, under a status line saying
// keys were removed. The issue link carried the last error unscrubbed and, for
// a portable copy, the full folder path of the page.
//
// This loads the real help.html in a browser, seeds saved state with invented
// credentials, clicks the real buttons, and searches every byte that comes out:
//   • the bundle with the box unticked and ticked
//   • the prefilled issue URL and the copied environment block
//   • the same over file://, from a copy of the page opened from disk
//   • the bundle when scrubbing is unavailable (rules file blocked, or the
//     saved hive unreadable), where the debug channels must come out empty
//   • the provider model dumps, with the provider call stubbed to answer with
//     an error that echoes credentials
//   • the address line on a public host, a loopback host and a self-hosted one
//
// Method notes:
//   • Liveness before safety: each credential is first proven to be in the
//     seeded storage, and each artifact is asked for the diagnostic text it
//     exists to carry. An empty file passes every absence check.
//   • Credentials are ASSEMBLED at runtime, never written as literals, so no
//     credential-shaped string exists in this file. They are invented.
//   • Text in the user's document is the mirror image: when the box is ticked
//     it must arrive unchanged, even where it is shaped like a key or equals a
//     saved one.
//
// Usage:  node tools/check-help-bundle.mjs
// Exit 0 = clean. Needs Chrome, so it runs in the CI smoke job and by hand,
// not in release-check.mjs. The gate pins the calls in
// tools/test-debug-redaction.mjs.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { disposeChrome, listenOnFreePort } from './lib/chrome-profile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findChrome() {
  if (process.env.WF_CHROME && fs.existsSync(process.env.WF_CHROME)) return process.env.WF_CHROME;
  const c = [
    path.join(process.env['ProgramFiles'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['ProgramFiles'] || '', 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ];
  for (const p of c) { try { if (p && fs.existsSync(p)) return p; } catch {} }
  for (const cmd of ['google-chrome', 'chromium', 'chrome']) {
    try { return execFileSync('which', [cmd], { encoding: 'utf8' }).trim(); } catch {}
  }
  return null;
}

// ── Invented credentials ───────────────────────────────────────────────────
const keyish = (tag) => ['sk', 'ant', tag + 'A'.repeat(26)].join('-');
// No distinctive prefix: only the configured-key (by value) pass can find these.
const bare = (head, pair) => head + pair.repeat(16);

const SECRETS = {
  hiveShaped:    keyish('HIVEKEY'),
  hiveBare:      bare('Mk', 'q7'),
  hiveCustom:    bare('Cu', 'd4'),
  failShaped:    keyish('FAILMSG'),
  failRaw:       keyish('FAILRAW'),
  nestedBearer:  'tok' + 'N'.repeat(30),
  ringGoogle:    'AI' + 'za' + 'R'.repeat(35),
  consoleBearer: ['eyJ' + 'h'.repeat(20), 'eyJ' + 'c'.repeat(30), 'w'.repeat(40)].join('.'),
  failDetails:   'xai' + '-' + 'D'.repeat(30),
  urlPassword:   'Pw' + 'z9'.repeat(12),
  urlToken:      'Qt' + 'm3'.repeat(14),
  headerSecret:  'Hd' + 'k5'.repeat(14),
  pageQuery:     'Pg' + 'v8'.repeat(14),
  // Not saved in the hive, so only their shape or the name beside them says
  // what they are.
  githubPat:     ['github', 'pat', 'F'.repeat(40)].join('_'),
  groq:          'gsk' + '_' + 'G'.repeat(40),
  huggingFace:   'hf' + '_' + 'U'.repeat(34),
  bareJwt:       ['eyJ' + 'j'.repeat(20), 'eyJ' + 'k'.repeat(30), 'l'.repeat(40)].join('.'),
  apiKeyLine:    bare('Al', 'n4'),
  keyEquals:     bare('Ke', 'p6'),
  clientSecret:  bare('Cs', 'r1')
};
// How an error message would carry them.
const UNSAVED = [
  SECRETS.githubPat, SECRETS.groq, SECRETS.huggingFace, SECRETS.bareJwt,
  'api_key: ' + SECRETS.apiKeyLine, 'key=' + SECRETS.keyEquals,
  '?client_secret=' + SECRETS.clientSecret
].join(' / ');
// Credential-shaped text that is part of the user's own document.
const DOC = {
  docShaped:   keyish('DOCBODY'),
  docSavedKey: bare('Dc', 'r2')
};
const LOCAL_PATH = 'file:///' + ['C:', 'Users', 'invented-account', 'Desktop', 'draft.docx'].join('/');

const DOC_TEXT = `KEEPDOC working document, mentioning ${DOC.docShaped} and ${DOC.docSavedKey} in its body.`;

const HIVE = {
  activeAIIds: ['claude', 'mistral', 'custom_sample'],
  builder: 'claude',
  keys: {
    claude: SECRETS.hiveShaped,
    mistral: SECRETS.hiveBare,
    custom_sample: SECRETS.hiveCustom,
    grok: DOC.docSavedKey
  },
  models: {},
  customAIs: [{ id: 'custom_sample', name: 'Sample gateway', provider: 'custom_sample' }],
  customAIConfigs: {
    custom_sample: {
      label: 'Sample gateway',
      model: 'sample-model',
      format: 'openai',
      endpoint: 'https://' + 'svc-account' + ':' + SECRETS.urlPassword +
        '@gateway.example.invalid/v1/chat/completions?api_key=' + SECRETS.urlToken,
      headers: { Authorization: 'Bearer ' + SECRETS.headerSecret }
    }
  }
};
const PROJECT = {
  projectName: 'Sample Notes',
  pastedDocument: DOC_TEXT,
  referenceDocs: [{ name: 'reference', text: DOC_TEXT }]
};
// The saved key sits where the environment block's old fixed-length cut fell
// through the middle of it.
const FAIL_PADDING = 'KEEPMSG request rejected while reading ' + LOCAL_PATH + ' ';
const SESSION = {
  round: 2, phase: 'draft',
  docText: DOC_TEXT,
  notes: 'KEEPNOTES ' + DOC.docShaped,
  history: [{
    round: 1, doc: DOC_TEXT, outcome: 'round_failed',
    responses: { claude: 'KEEPREVIEW ' + DOC.docShaped },
    failDetails: `KEEPFAIL Builder error: rejected ${SECRETS.failDetails} and ${SECRETS.hiveBare} / ${UNSAVED}`
  }],
  lastFailure: {
    code: 'HTTP_ERROR', provider: 'mistral', status: 401,
    message: FAIL_PADDING + '.'.repeat(Math.max(0, 150 - FAIL_PADDING.length)) +
      ` ${SECRETS.hiveBare} then ${SECRETS.failShaped}`,
    raw: JSON.stringify({ error: { message: `KEEPRAW rejected ${SECRETS.failRaw} / ${SECRETS.hiveCustom} / ${UNSAVED}` } }),
    detail: { sent: ['KEEPNESTED Bearer ' + SECRETS.nestedBearer] }
  },
  ringBuffer: [{
    round: 1, prompt: 'KEEPRING the working document',
    response: `rejected ${SECRETS.ringGoogle} and ${SECRETS.hiveBare} / ${UNSAVED}`
  }],
  consoleHTML: `<div class="console-entry console-error">KEEPCONSOLE auth failed: Bearer ${SECRETS.consoleBearer} / ${SECRETS.hiveCustom} / ${UNSAVED}</div>`
};

// Diagnostic text that must survive, per mode. With content redacted the app's
// rules replace the three channels with a marker, so only failDetails remains.
const KEEP_TICKED = ['KEEPMSG', 'KEEPRAW', 'KEEPNESTED', 'KEEPRING', 'KEEPCONSOLE', 'KEEPFAIL', 'gateway.example.invalid'];
const KEEP_UNTICKED = ['KEEPFAIL', 'gateway.example.invalid'];

let bad = 0;
const check = (label, cond, detail) => {
  if (cond) console.log(`    ok  ${label}`);
  else {
    bad++; console.log(`    XX  ${label}`);
    if (detail !== undefined) console.log(`        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
};
// A whole credential, or its opening characters left behind by a truncation.
const leaked = (text, set = SECRETS) =>
  Object.entries(set).filter(([, v]) => text.includes(v.slice(0, 12))).map(([k]) => k);

const BROWSER = findChrome();
if (!BROWSER) { console.error('No Chrome or Chromium found. Set WF_CHROME to a browser binary.'); process.exit(2); }

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webp': 'image/webp' };
// Names that resolve to this machine inside the harness's browser only, so the
// address line can be read as it appears on a self-hosted and a public copy.
const SELF_HOST = 'wf-selfhost.test';
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'help.html';
  const f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream' });
  // The pages ask the browser to upgrade requests to https, which this plain
  // server cannot answer under a name that is not loopback.
  if (path.extname(f) === '.html' && !/^(127\.0\.0\.1|localhost)(:|$)/.test(req.headers.host || '')) {
    return res.end(fs.readFileSync(f, 'utf8').replace(/;\s*upgrade-insecure-requests/, ''));
  }
  fs.createReadStream(f).pipe(res);
});
const PORT = await listenOnFreePort(server, 8940 + (process.pid % 150));
const DEBUG_PORT = 9480 + (process.pid % 150);
const profile = path.join(os.tmpdir(), `wf-helpbundle-${process.pid}`);
console.log(`check-help-bundle — serving ${ROOT} on :${PORT}\n`);

const chrome = spawn(BROWSER, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1600,1000',
  `--host-resolver-rules=MAP ${SELF_HOST} 127.0.0.1,MAP waxframe.com 127.0.0.1`,
  '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── In-page routines ───────────────────────────────────────────────────────

async function seedStorage(s) {
  localStorage.setItem('waxframe_v2_hive', s.hive);
  localStorage.setItem('waxframe_v2_project', s.project);
  await idbSet(s.session);
  const back = await idbGet();
  return JSON.stringify({
    hive: localStorage.getItem('waxframe_v2_hive'),
    project: localStorage.getItem('waxframe_v2_project'),
    session: JSON.stringify(back)
  });
}

// Click the real button and read the bytes that would have been saved.
async function buildBundle(includeContent) {
  let captured = null;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = function (b) { captured = b; return 'blob:stub'; };
  URL.revokeObjectURL = function () {};
  HTMLAnchorElement.prototype.click = function () {};
  const status = document.getElementById('bundleStatus');
  try {
    document.getElementById('includeContent').checked = includeContent;
    status.textContent = '';
    document.getElementById('bundleBtn').click();
    for (let i = 0; i < 100; i++) {
      const t = status.textContent;
      if (t && t.indexOf('Building') !== 0) break;
      await new Promise(r => setTimeout(r, 50));
    }
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    HTMLAnchorElement.prototype.click = origClick;
  }
  return JSON.stringify({
    status: status.textContent, statusClass: status.className,
    text: captured ? await captured.text() : null
  });
}

async function readIssueAndEnvironment() {
  let opened = '';
  let copied = '';
  window.open = function (u) { opened = String(u); return null; };
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (t) => { copied = String(t); return Promise.resolve(); } }
  });
  document.getElementById('openIssueBtn').click();
  document.getElementById('copyEnvBtn').click();
  return JSON.stringify({
    url: opened,
    environment: opened ? new URL(opened).searchParams.get('environment') : '',
    copied,
    shown: document.getElementById('envBlock').textContent
  });
}

// Run both model dumps with the provider call answered locally by an error that
// repeats what it was sent. Nothing leaves the machine.
async function runModelDumps(echo) {
  const realFetch = window.fetch;
  const copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (t) => { copied.push(String(t)); return Promise.resolve(); } }
  });
  window.fetch = async () => new Response(
    JSON.stringify({ error: { message: 'KEEPDUMP rejected ' + echo } }),
    { status: 401, headers: { 'Content-Type': 'application/json' } });
  const settle = async (button) => {
    for (let i = 0; i < 200 && button.disabled; i++) await new Promise(r => setTimeout(r, 25));
  };
  try {
    document.getElementById('modelDumpProvider').value = 'mistral';
    const one = document.getElementById('modelDumpBtn');
    one.click();
    await settle(one);
    const panel = document.getElementById('liveDumpList').textContent;
    document.getElementById('copyLiveDump').click();
    const all = document.getElementById('modelDumpAllBtn');
    all.click();
    await settle(all);
    return JSON.stringify({ panel, single: copied[0] || '', all: copied[1] || '' });
  } finally {
    window.fetch = realFetch;
  }
}

function readAddressBox() {
  const row = document.getElementById('includeAddressRow');
  const box = document.getElementById('includeAddress');
  return JSON.stringify({
    present: !!row && !!box,
    visible: !!row && getComputedStyle(row).display !== 'none',
    ticked: !!box && box.checked
  });
}

function tickAddressBox() {
  const box = document.getElementById('includeAddress');
  if (box) box.click();
  return 'true';
}

let ws;
try {
  let wsUrl = null;
  for (let i = 0; i < 80 && !wsUrl; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const pg = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pg) wsUrl = pg.webSocketDebuggerUrl;
    } catch {}
    if (!wsUrl) await sleep(250);
  }
  if (!wsUrl) throw new Error('no page target appeared');

  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws failed')); });
  let id = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') {
      pageErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  };
  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, (m) => m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result));
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 60000 });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  };
  const callInPage = async (fn, arg) => JSON.parse(await evaluate(`(${fn.toString()})(${JSON.stringify(arg)})`));

  // Navigate and wait until help-page.js has filled the environment block.
  // The marker is set on the outgoing document so its filled block is never
  // mistaken for the new one's.
  const open = async (url) => {
    await evaluate('window.__wfStale = true');
    await cdp('Page.navigate', { url });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        if (await evaluate(`!window.__wfStale && document.readyState === 'complete' &&
              !!document.getElementById('envBlock') &&
              document.getElementById('envBlock').textContent.indexOf('WaxFrame version') === 0`)) return;
      } catch {}
      await sleep(100);
    }
    throw new Error(`the Help page never finished loading: ${url}`);
  };

  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Network.enable');
  await cdp('Network.setCacheDisabled', { cacheDisabled: true });

  const seed = { hive: JSON.stringify(HIVE), project: JSON.stringify(PROJECT), session: SESSION };
  const pageUrl = `http://127.0.0.1:${PORT}/help.html`;
  const queried = `${pageUrl}?api_key=${SECRETS.pageQuery}#section`;

  console.log('  > Seeding saved state (liveness)');
  await open(pageUrl);
  const seeded = await callInPage(seedStorage, seed);
  const stored = seeded.hive + seeded.session;
  const unseeded = Object.entries(SECRETS)
    .filter(([k, v]) => k !== 'pageQuery' && !stored.includes(v)).map(([k]) => k);
  check('every invented credential is in saved state', unseeded.length === 0, unseeded);
  check('the document carries its credential-shaped text',
    seeded.session.includes(DOC.docShaped) && seeded.project.includes(DOC.docSavedKey));
  await open(queried);

  for (const ticked of [false, true]) {
    console.log(`\n  > The bundle with "Include my document" ${ticked ? 'TICKED' : 'unticked'}`);
    const r = await callInPage(buildBundle, ticked);
    check('a bundle was produced (liveness)', typeof r.text === 'string', r.status);
    if (typeof r.text !== 'string') continue;
    const b = JSON.parse(r.text);
    check('no invented credential anywhere in the file', leaked(r.text).length === 0, leaked(r.text));
    const keep = ticked ? KEEP_TICKED : KEEP_UNTICKED;
    const lost = keep.filter(m => !r.text.includes(m));
    check('the diagnostic content is still there', lost.length === 0, `missing: ${lost.join(', ')}`);
    check('the debug logs are not marked as left out', b._waxframe_debug_logs_omitted === false);
    check('the status line reports success', /ok/.test(r.statusClass) && /keys removed/.test(r.status), r.status);
    if (ticked) {
      const s = b.IDB_SESSION || {};
      const p = JSON.parse(b.LS_PROJECT || '{}');
      check('the session document is unchanged', s.docText === SESSION.docText, s.docText);
      check('the history document, notes and responses are unchanged',
        s.history?.[0]?.doc === SESSION.history[0].doc && s.notes === SESSION.notes &&
        s.history?.[0]?.responses?.claude === SESSION.history[0].responses.claude);
      check('the project document and reference text are unchanged',
        b.LS_PROJECT === seeded.project && p.pastedDocument === DOC_TEXT);
    } else {
      check('no document text in the file', leaked(r.text, DOC).length === 0 && !r.text.includes('KEEPDOC'),
        leaked(r.text, DOC));
    }
  }

  console.log('\n  > The prefilled issue and the copied environment');
  const env = await callInPage(readIssueAndEnvironment);
  check('an issue link was opened (liveness)', env.url.startsWith('https://github.com/'), env.url);
  check('the last error is reported', env.environment.includes('KEEPMSG'), env.environment);
  const everything = env.url + decodeURIComponent(env.url) + env.environment + env.copied + env.shown;
  check('no invented credential in the link or the environment', leaked(everything).length === 0, leaked(everything));
  check('the page address has no query string or fragment',
    env.environment.includes(`Page URL         : ${pageUrl}\n`), env.environment);
  check('no local file path from the error text', !everything.includes('invented-account'), env.environment);
  check('the copied block matches the prefilled one', env.copied === env.environment);
  const loopback = await callInPage(readAddressBox);
  check('a loopback address offers no server-address box', loopback.present && !loopback.visible, loopback);

  console.log('\n  > The provider model dumps');
  const echo = `${SECRETS.hiveBare} ${SECRETS.failShaped} ${UNSAVED}`;
  const dumps = await callInPage(runModelDumps, echo);
  check('the provider error reached the panel and both copies (liveness)',
    [dumps.panel, dumps.single, dumps.all].every(t => t.includes('KEEPDUMP')), dumps);
  const dumped = dumps.panel + dumps.single + dumps.all;
  check('no invented credential on screen or in either copy', leaked(dumped).length === 0, leaked(dumped));

  console.log('\n  > Saved hive unreadable: scrubbing counts as unavailable');
  await callInPage(seedStorage, { ...seed, hive: '{not json' });
  await open(pageUrl);
  await expectClosed('hive unreadable');

  console.log('\n  > The scrub rules file does not load');
  await callInPage(seedStorage, seed);
  await cdp('Network.setBlockedURLs', { urls: ['*wf-debug.js*'] });
  await open(pageUrl);
  check('the rules really are missing (liveness)', await evaluate('typeof WF_DEBUG') === 'undefined');
  await expectClosed('rules missing');
  const blind = await callInPage(runModelDumps, `${SECRETS.hiveBare} ${UNSAVED}`);
  const blindText = blind.panel + blind.single + blind.all;
  check('rules missing: the model dumps leave the error text out',
    leaked(blindText).length === 0 && !blindText.includes('KEEPDUMP') && blind.all.includes('left out'),
    blind);
  await cdp('Network.setBlockedURLs', { urls: [] });

  console.log('\n  > A self-hosted copy');
  const hostedUrl = `http://${SELF_HOST}:${PORT}/help.html`;
  const hostedSession = { ...SESSION, lastFailure: { ...SESSION.lastFailure,
    message: `KEEPMSG request to https://${SELF_HOST}/v1 failed` } };
  await open(hostedUrl);
  await callInPage(seedStorage, { ...seed, session: hostedSession });
  await open(hostedUrl);
  const box = await callInPage(readAddressBox);
  check('the server-address box is shown and off', box.visible && !box.ticked, box);
  const hidden = await callInPage(readIssueAndEnvironment);
  const hiddenQuery = hidden.url ? new URL(hidden.url).search : '';
  const hiddenAll = hiddenQuery + decodeURIComponent(hiddenQuery) + hidden.copied + hidden.shown;
  check('the address is reported as left out',
    hidden.environment.includes('Page URL         : self-hosted copy (server address left out)'), hidden.environment);
  check('the server name is nowhere, the last error included',
    hidden.environment.includes('KEEPMSG') && !hiddenAll.includes(SELF_HOST), hidden.environment);
  await callInPage(tickAddressBox);
  const told = await callInPage(readIssueAndEnvironment);
  check('ticking the box adds the address to the block and the link',
    told.environment.includes(`Page URL         : ${hostedUrl}\n`) &&
    told.shown === told.environment && told.copied === told.environment &&
    told.environment.includes(`https://${SELF_HOST}/v1`), told.environment);

  console.log('\n  > The public site');
  const publicUrl = `http://waxframe.com:${PORT}/help.html`;
  await open(publicUrl);
  const pub = await callInPage(readAddressBox);
  const pubEnv = await callInPage(readIssueAndEnvironment);
  check('the public address is reported and no box is shown',
    pub.present && !pub.visible && pubEnv.environment.includes(`Page URL         : ${publicUrl}\n`),
    pubEnv.environment);

  console.log('\n  > A copy opened from disk (file://)');
  const filePage = pathToFileURL(path.join(ROOT, 'help.html')).href;
  await open(filePage);
  await callInPage(seedStorage, seed);
  await open(filePage);
  const local = await callInPage(readIssueAndEnvironment);
  // The link's query only: its address names the repository, which may also be
  // what the folder is called.
  const localQuery = local.url ? new URL(local.url).search : '';
  const localAll = localQuery + decodeURIComponent(localQuery) + local.environment + local.copied + local.shown;
  check('an issue link was opened (liveness)', local.url.startsWith('https://github.com/'), local.url);
  check('the page is reported as a local copy', local.environment.includes('Page URL         : file:// (local copy'), local.environment);
  const folder = pathToFileURL(ROOT).pathname;
  check('the folder path is nowhere in the link or the environment',
    !localAll.includes(folder) && !localAll.includes(decodeURIComponent(folder)) && !localAll.includes('file:///'),
    local.environment);
  check('no invented credential in the link or the environment', leaked(localAll).length === 0, leaked(localAll));
  const fileBundle = await callInPage(buildBundle, true);
  check('the portable copy builds a scrubbed bundle',
    typeof fileBundle.text === 'string' && leaked(fileBundle.text).length === 0 &&
    fileBundle.text.includes('KEEPRING'),
    fileBundle.text ? leaked(fileBundle.text) : fileBundle.status);

  console.log('\n  > Page health');
  check('no script error on any load', pageErrors.length === 0, pageErrors);

  async function expectClosed(why) {
    for (const ticked of [true, false]) {
      const r = await callInPage(buildBundle, ticked);
      const label = `${why}, box ${ticked ? 'ticked' : 'unticked'}`;
      check(`${label}: a bundle was produced`, typeof r.text === 'string', r.status);
      if (typeof r.text !== 'string') continue;
      const b = JSON.parse(r.text);
      const s = b.IDB_SESSION || {};
      check(`${label}: no invented credential anywhere in the file`, leaked(r.text).length === 0, leaked(r.text));
      check(`${label}: the debug channels hold nothing`,
        !/KEEP(MSG|RAW|NESTED|RING|CONSOLE|FAIL)/.test(r.text) && !s.history?.[0]?.failDetails);
      check(`${label}: the file and the status line say the logs were left out`,
        b._waxframe_debug_logs_omitted === true && /warn/.test(r.statusClass) && /left out/.test(r.status), r.status);
      if (ticked) check(`${label}: the document is unchanged`, s.docText === SESSION.docText);
    }
    const env = await callInPage(readIssueAndEnvironment);
    const all = env.url + decodeURIComponent(env.url) + env.copied + env.shown;
    check(`${why}: the issue link carries no error text`,
      leaked(all).length === 0 && !all.includes('KEEPMSG') && env.environment.includes('details left out'),
      env.environment);
  }
} catch (err) {
  bad++;
  console.log(`    XX  harness error: ${err.message}`);
} finally {
  try { ws && ws.close(); } catch {}
  await disposeChrome(chrome, profile, 'check-help-bundle');
  await new Promise(r => server.close(r));
}

console.log(bad
  ? `\nFAIL check-help-bundle: ${bad} check(s) failed.`
  : `\nPASS check-help-bundle: nothing from the Help page carries a credential.`);
process.exit(bad ? 1 : 0);
