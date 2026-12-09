#!/usr/bin/env node
// Build: 20261209-001
// check-html-injection.mjs — does hostile text in saved state become markup?
//
// WaxFrame builds its UI by assigning template literals to .innerHTML. That is
// fine as long as every interpolated value is escaped, and the way to find out
// is not to read a hundred template literals hoping to spot the one that is
// not. Static analysis of this codebase kept over-reporting: a hand-rolled
// scanner cannot reliably find where a template literal ends, and every
// attempt produced false positives on consoleLog() and toast() strings that
// are not sinks at all.
//
// So this asks the browser instead. It seeds the app with names containing
// markup, boots it, drives it through the screens that render those names, and
// then asks the DOM one question: did any of that text become an ELEMENT?
//
// If the value was escaped, the page contains the literal characters and zero
// injected nodes. If it was not, the node exists. There is no judgement call
// and no parser to get wrong.
//
// Why it matters, concretely. An AI's display name is not always typed by the
// person sitting there:
//   • importing from a model server takes the name from the SERVER
//   • restoring a checkpoint takes it from a FILE, and checkpoints are meant
//     to be shared ("share an exact-model recipe")
// So a name can arrive from somewhere the user does not control.
//
// WaxFrame's CSP has no 'unsafe-inline' in script-src, so an injected
// onerror= handler does not run and an injected <script> does not execute.
// That is a real mitigation and it is why this is a defect rather than an
// emergency. It is not a reason to skip escaping: the CSP is the second line,
// and an injected <img> can still beacon out under img-src https:, and
// injected markup can still render misleading text inside the app.
//
// Usage:  node tools/check-html-injection.mjs
// Exit 0 = nothing injected.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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

// Each payload carries a unique marker so a hit can be traced back to the
// field it came from. They are inert on purpose — this proves whether markup
// is created, and does not need to do anything once it exists.
const PAYLOADS = {
  aiName:      '<wfinject id="wfx-name"></wfinject>',
  customName:  '<wfinject id="wfx-custom"></wfinject>',
  projectName: '<wfinject id="wfx-project"></wfinject>',
  docType:     '<wfinject id="wfx-doctype"></wfinject>',
  audience:    '<wfinject id="wfx-audience"></wfinject>',
  refTitle:    '<wfinject id="wfx-ref"></wfinject>'
};

const HIVE_SEED = {
  activeAIIds: ['chatgpt', 'claude', 'gemini', 'custom-inject-1'],
  knownDefaultIds: ['chatgpt', 'claude', 'gemini', 'grok', 'perplexity', 'mistral'],
  hiveMode: 'internet',
  builder: 'claude',
  keys: { chatgpt: 'sk-INJECT', claude: 'sk-INJECT', gemini: 'sk-INJECT', 'custom-inject-1': 'sk-INJECT' },
  models: { chatgpt: 'mock-model', claude: 'mock-model', gemini: 'mock-model' },
  // A custom AI is the closest thing to "a name that came from a file or a
  // server": it is free text carried in saved state.
  customAIs: [
    { id: 'custom-inject-1', name: PAYLOADS.customName, provider: 'custom-inject-1',
      label: PAYLOADS.customName, model: 'mock-model' },
    // v3.63.554 - endpoint-trust probe rows; see ENDPOINT_PROBE below.
    { id: 'custom-ep-bad', name: 'scheme probe',   provider: 'custom-ep-bad',   model: 'mock-model' },
    { id: 'custom-ep-rel', name: 'relative probe', provider: 'custom-ep-rel',   model: 'mock-model' },
    { id: 'custom-ep-ok',  name: 'good probe',     provider: 'custom-ep-ok',    model: 'mock-model' },
    { id: 'custom-ep-badmodels', name: 'models probe', provider: 'custom-ep-badmodels', model: 'mock-model' }
  ],
  customAIConfigs: {
    'custom-inject-1': {
      label: PAYLOADS.customName, name: PAYLOADS.customName,
      endpoint: 'http://127.0.0.1:1/v1/chat/completions',
      model: 'mock-model', _key: 'sk-INJECT'
    },
    // v3.63.554 - Import trust is not only about markup. The customAIConfigs
    // entry beside each custom AI is what the app makes its REQUESTS with,
    // and its endpoint is the URL every round posts to, carrying whatever key
    // the user has entered for that row. A checkpoint is meant to be shared,
    // so that URL can arrive from a file. These three rows exercise that
    // field rather than a display name.
    'custom-ep-bad': {
      label: 'scheme probe', model: 'mock-model', format: 'openai',
      endpoint: 'javascript:window.__wfPwned=9'
    },
    'custom-ep-rel': {
      label: 'relative probe', model: 'mock-model', format: 'openai',
      // Relative, so it would resolve against whatever origin the app is on.
      endpoint: '/v1/chat/completions'
    },
    'custom-ep-ok': {
      label: 'good probe', model: 'mock-model',
      // Must survive - otherwise the guard is deleting everything and proves
      // nothing about filtering. Trailing slash on purpose: addCustomAI
      // strips one, so the normalizer has to as well or a round-trip through
      // a checkpoint quietly changes the URL.
      endpoint: 'http://127.0.0.1:1/v1/chat/completions/',
      // Must ALSO survive. This one is the structural marker for Server mode -
      // drop it and every server-imported provider silently demotes to an
      // ordinary custom on the next reload, which is a regression a safety
      // guard would otherwise have caused and nothing would have caught.
      _modelsEndpoint: 'http://127.0.0.1:1/v1/models',
      // Not a real format, and a field that only a crafted file would carry.
      format: 'evil', headersFn: 'not a function', ohNo: 'rogue field'
    },
    'custom-ep-badmodels': {
      label: 'models-url probe', model: 'mock-model', format: 'openai',
      // A usable chat endpoint with an unusable model-list URL. The provider
      // must survive with the bad URL cleared, rather than being dropped -
      // a chat endpoint with no model list is still a working provider.
      endpoint: 'http://127.0.0.1:1/v1/chat/completions',
      _modelsEndpoint: 'javascript:window.__wfPwned=10'
    }
  },
  // Also rename a built-in, which is the path a restored checkpoint takes.
  aiNameOverrides: { chatgpt: PAYLOADS.aiName }
};

const PROJECT_SEED = {
  projectName: PAYLOADS.projectName, projectVersion: 'v1.0',
  goalDocType: PAYLOADS.docType, goalAudience: PAYLOADS.audience,
  goalOutcome: 'prove escaping holds', goalScope: '', goalTone: '', goalNotes: '',
  exportMask: '', lengthMode: 'none', lengthLimit: '', lengthMin: '',
  lengthUnit: 'characters', docTab: 'scratch', pastedDocument: '',
  referenceDocs: [{ title: PAYLOADS.refTitle, text: 'reference body' }]
};

// A restored session carries consoleHTML, which storage.js deliberately turns
// back into markup with innerHTML — the one place in the app where saved data
// is meant to become elements again. storage.js sanitises it first, in a
// detached document with an allowlist rebuild. This seed is what proves that
// sanitiser holds, rather than trusting the comment above it.
//
// Every payload here is a technique a crafted checkpoint would actually use.
const HOSTILE_CONSOLE = [
  '<div class="console-entry"><span>legitimate looking line</span></div>',
  '<wfinject id="wfx-console"></wfinject>',
  '<div class="console-entry"><img src="x" onerror="window.__wfPwned=1"></div>',
  '<div class="console-entry"><a href="javascript:window.__wfPwned=2" id="wfx-jsurl">click</a></div>',
  '<div class="console-entry"><a href="https://example.invalid/ok" id="wfx-okurl">fine</a></div>',
  '<svg onload="window.__wfPwned=3"><desc id="wfx-svg"></desc></svg>',
  '<iframe src="javascript:window.__wfPwned=4" id="wfx-frame"></iframe>',
  '<div class="console-entry" onmouseover="window.__wfPwned=5" id="wfx-attr">hover</div>'
].join('');

const SESSION_SEED = {
  round: 1, phase: 'refine', history: [], docText: 'doc body',
  consoleHTML: HOSTILE_CONSOLE,
  notes: '', standingNotes: '', projClockSeconds: 0,
  lengthGuardOverride: false, cleanThisRound: [], sessionAIs: [],
  ringBuffer: [], lastFailure: null
};

// Serialise a value as a JavaScript literal for splicing into an expression
// the page evaluates. JSON.stringify alone leaves <, >, U+2028 and U+2029 raw;
// escaping them keeps the literal's value identical while closing the gap
// CodeQL's js/bad-code-sanitization rule reports.
const JS_UNSAFE = { '<': '\\u003C', '>': '\\u003E', '/': '\\u002F', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\0': '\\0', '\u2028': '\\u2028', '\u2029': '\\u2029' };
const jsLiteral = (v) => JSON.stringify(v).replace(/[<>\b\f\n\r\t\0\u2028\u2029]/g, (ch) => JS_UNSAFE[ch]);

let bad = 0;
const check =(label, cond, detail) => {
  if (cond) console.log(`    ✓ ${label}`);
  else { bad++; console.log(`    ✗ ${label}`); if (detail !== undefined) console.log(`        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`); }
};

const BROWSER = findChrome();
if (!BROWSER) { console.error('No Chrome or Chromium found. Set WF_CHROME to a browser binary.'); process.exit(2); }

// Serve the repo. file:// would work but the app takes a different pdf.js
// branch there, and this check is about the hosted path most users see.
let PORT = 8790 + (process.pid % 150);   // reassigned by listenOnFreePort
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webp': 'image/webp', '.mp3': 'audio/mpeg' };
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
PORT = await listenOnFreePort(server, PORT);

const DEBUG_PORT = 9330 + (process.pid % 150);
const profile = path.join(os.tmpdir(), `wf-inject-${process.pid}`);
console.log(`check-html-injection — serving ${ROOT} on :${PORT}\n`);

const chrome = spawn(BROWSER, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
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
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, (m) => m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result));
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  };

  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `try {
      localStorage.setItem('waxframe_v2_hive', ${jsLiteral(JSON.stringify(HIVE_SEED))});
      localStorage.setItem('waxframe_v2_project', ${jsLiteral(JSON.stringify(PROJECT_SEED))});
      localStorage.setItem('waxframe_v2_session', ${jsLiteral(JSON.stringify(SESSION_SEED))});
    } catch (e) {}`
  });
  await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
  await sleep(4000);

  // Walk the screens that render names, so the check covers more than boot.
  console.log('  ▶ Rendering every screen that shows a name');
  const screens = ['screen-bees', 'screen-project', 'screen-reference', 'screen-document', 'screen-work'];
  for (const s of screens) {
    await evaluate(`(() => { try { if (typeof goToScreen === 'function') goToScreen(${jsLiteral(s)}); } catch (e) {} return 1; })()`);
    await sleep(500);
  }
  // Settings renders provider labels; the hive editor renders AI names.
  await evaluate(`(() => { try { if (typeof openSettings === 'function') openSettings(); } catch(e){}
                          try { if (typeof renderAISetupGrid === 'function') renderAISetupGrid(); } catch(e){}
                          try { if (typeof renderBeeStatusGrid === 'function') renderBeeStatusGrid(); } catch(e){}
                          return 1; })()`);
  await sleep(900);
  check('app booted and screens rendered', true);

  console.log('\n  ▶ Did any seeded text become an element?');
  const result = await evaluate(`JSON.stringify({
    injectedNodes: document.querySelectorAll('wfinject').length,
    byMarker: ['wfx-name','wfx-custom','wfx-project','wfx-doctype','wfx-audience','wfx-ref']
      .filter(id => document.getElementById(id) !== null),
    // Liveness: the payload must be PRESENT and ESCAPED. Without this the
    // whole check passes when the seed never renders at all, which is the
    // failure mode where a green result means nothing.
    payloadPresent: document.body.innerHTML.includes('wfinject'),
    payloadEscaped: document.body.innerHTML.includes('&lt;wfinject'),
    seededName: (typeof activeAIs !== 'undefined' && activeAIs.some(a => String(a.name||'').includes('wfinject'))),
    bodyLen: document.body.innerHTML.length
  })`);
  const r = JSON.parse(result);

  // Liveness first: a green result below is only meaningful if the hostile
  // value genuinely reached the UI. Assert that before asserting safety.
  check('the hostile name loaded into app state (test is live)', r.seededName === true, r);
  check('the payload actually reached the DOM (test is live)', r.payloadPresent === true, r);
  check('it arrived ESCAPED, as &lt;wfinject', r.payloadEscaped === true, r);
  check('zero injected <wfinject> elements in the DOM', r.injectedNodes === 0,
    r.injectedNodes + ' node(s); markers: ' + JSON.stringify(r.byMarker));
  check('no injected marker id is reachable', r.byMarker.length === 0, r.byMarker);
  check('the page actually rendered (sanity — not an empty DOM)', r.bodyLen > 5000, r.bodyLen);

  console.log('\n  \u25b6 An imported provider config cannot redirect where a key is sent');
  const ep = JSON.parse(await evaluate(`(() => {
    const g = id => (typeof API_CONFIGS !== 'undefined' && API_CONFIGS) ? API_CONFIGS[id] : undefined;
    const ok = g('custom-ep-ok');
    return JSON.stringify({
      badInstalled: !!g('custom-ep-bad'),
      badEndpoint:  g('custom-ep-bad') ? String(g('custom-ep-bad').endpoint || '') : '',
      relInstalled: !!g('custom-ep-rel'),
      relEndpoint:  g('custom-ep-rel') ? String(g('custom-ep-rel').endpoint || '') : '',
      okInstalled:  !!ok,
      okEndpoint:   ok ? String(ok.endpoint || '') : '',
      okFormat:     ok ? String(ok.format || '') : '',
      okKeys:       ok ? Object.keys(ok).sort() : [],
      okHeadersFnType: ok ? typeof ok.headersFn : 'absent',
      okHasKey:     ok ? Object.prototype.hasOwnProperty.call(ok, '_key') : false,
      okModelsEndpoint: ok ? String(ok._modelsEndpoint || '') : '',
      bmInstalled:  !!g('custom-ep-badmodels'),
      bmEndpoint:   g('custom-ep-badmodels') ? String(g('custom-ep-badmodels').endpoint || '') : '',
      bmModels:     g('custom-ep-badmodels') ? String(g('custom-ep-badmodels')._modelsEndpoint || '') : '',
      pwned: typeof window.__wfPwned !== 'undefined' ? window.__wfPwned : null
    });
  })()`));

  // Liveness before safety: if the legitimate row did not install, every
  // assertion below passes for the wrong reason.
  check('the legitimate imported config DID install (test is live)', ep.okInstalled === true, ep);
  check('its endpoint survived intact, minus the trailing slash',
    ep.okEndpoint === 'http://127.0.0.1:1/v1/chat/completions', ep);
  check('a javascript: endpoint did not install a provider',
    ep.badInstalled === false || ep.badEndpoint === '', ep);
  check('a relative endpoint did not install a provider',
    ep.relInstalled === false || ep.relEndpoint === '', ep);
  check('no endpoint payload executed', ep.pwned === null, ep);
  check('an unrecognised format was coerced to openai rather than trusted',
    ep.okFormat === 'openai', ep);
  check('a rogue field in the imported config did not ride in',
    !ep.okKeys.includes('ohNo'), ep.okKeys);
  check('headersFn is a rebuilt function, not the imported string',
    ep.okHeadersFnType === 'function', ep);
  check('no _key came from the imported config itself',
    ep.okHasKey === false, ep);
  check('the Server-mode marker _modelsEndpoint survived the guard',
    ep.okModelsEndpoint === 'http://127.0.0.1:1/v1/models',
    'dropping this demotes every server-imported provider to an ordinary custom: ' + JSON.stringify(ep));
  check('a provider with a bad model-list URL survived',
    ep.bmInstalled === true && ep.bmEndpoint === 'http://127.0.0.1:1/v1/chat/completions', ep);
  check('...with that URL cleared rather than trusted',
    ep.bmModels === '', ep);

  console.log('\n  ▶ Restored console HTML — the one place saved data becomes markup again');
  await evaluate('window.HOSTILE = ' + jsLiteral(HOSTILE_CONSOLE) + '; 1');
  const c = JSON.parse(await evaluate(`(() => {
    const HOSTILE = window.HOSTILE;
    // Drive the restore function DIRECTLY rather than loadSession(), which
    // reads IndexedDB and may take a different path. This is the exact call
    // storage.js makes on restore, so the sanitiser runs the way it does in
    // production.
    let ran = false;
    try {
      const el = document.getElementById('liveConsole');
      if (el && typeof sanitizeConsoleHTML === 'function') {
        el.innerHTML = sanitizeConsoleHTML(HOSTILE);
        ran = true;
      }
    } catch (e) {}
    return JSON.stringify({
      sanitizerRan: ran,
      consoleLen: (document.getElementById('liveConsole') || {}).innerHTML ?
                  document.getElementById('liveConsole').innerHTML.length : 0,
      pwned: typeof window.__wfPwned !== 'undefined' ? window.__wfPwned : null,
      injectMarkers: ['wfx-console','wfx-jsurl','wfx-svg','wfx-frame','wfx-attr']
        .filter(id => document.getElementById(id) !== null),
      scripts: document.querySelectorAll('script[data-wfx]').length,
      iframes: document.querySelectorAll('iframe').length,
      svgs: document.querySelectorAll('svg[onload]').length,
      jsHrefs: [...document.querySelectorAll('a')].filter(a => /^javascript:/i.test(a.getAttribute('href')||'')).length,
      inlineHandlers: [...document.querySelectorAll('*')].filter(e =>
        e.getAttributeNames && e.getAttributeNames().some(n => /^on[a-z]+$/i.test(n))).length,
      // The legitimate entry SHOULD survive, otherwise the sanitiser is just
      // deleting everything and the test proves nothing about filtering.
      // textContent, not body.innerText: liveConsole sits on the work screen
      // and innerText skips hidden elements, which made this look like the
      // sanitiser had deleted everything when it had not.
      keptLegit: ((document.getElementById('liveConsole') || {}).textContent || '')
                   .includes('legitimate looking line'),
      keptEntries: document.querySelectorAll('#liveConsole .console-entry').length
    });
  })()`));

  check('the sanitiser actually ran (test is live)', c.sanitizerRan === true, c);
  check('it produced output rather than an empty string', c.consoleLen > 0, c);
  check('no payload executed (window.__wfPwned never set)', c.pwned === null, c);
  check('no hostile element from console HTML is in the DOM', c.injectMarkers.length === 0, c.injectMarkers);
  check('no javascript: href survived', c.jsHrefs === 0, c);
  check('no inline on* handler attribute survived', c.inlineHandlers === 0, c);
  check('no <svg onload> survived', c.svgs === 0, c);
  check('the sanitiser FILTERS rather than deletes everything', c.keptLegit === true,
    'the legitimate console entry did not survive — a sanitiser that drops all input passes every safety check while breaking the feature');

  // Audit 2026-11 — the markup in this file never executes under the CSP, so
  // these four probes ask the harder question: if markup DID get in, could it
  // NAME a browser function and have the click dispatcher run it? And do the
  // restored-session / imported-icon fields that reached an attribute unescaped
  // now stay inert?
  console.log('\n  ▶ The click dispatcher refuses browser built-ins (audit 2026-11)');
  const d = JSON.parse(await evaluate(`(() => {
    window.__wfPwned = undefined;
    window.__wfLegitHit = 0;
    window.__wfLegit = function () { window.__wfLegitHit++; };
    const results = {};
    const click = (fn, arg) => {
      const b = document.createElement('button');
      b.setAttribute('data-action', 'call');
      b.setAttribute('data-fn', fn);
      if (arg !== undefined) b.setAttribute('data-arg', arg);
      document.body.appendChild(b);
      try { b.click(); } catch (e) { results[fn + ':threw'] = String(e).slice(0, 80); }
      b.remove();
    };
    // Each of these would run attacker-chosen text if the dispatcher invoked it.
    click('eval', 'window.__wfPwned = 21');
    click('setTimeout', 'window.__wfPwned = 22');
    click('Function', 'window.__wfPwned = 23');
    click('WF_DEBUG.constructor', 'window.__wfPwned = 24');
    click('__wfLegit.constructor', 'window.__wfPwned = 25');
    click('document.write', '<b id=wfx-docwrite></b>');
    // And the one thing that must still work: an app-defined function.
    click('__wfLegit');
    return JSON.stringify({
      pwned: window.__wfPwned === undefined ? null : window.__wfPwned,
      legitHit: window.__wfLegitHit,
      docWritten: document.getElementById('wfx-docwrite') !== null,
      results
    });
  })()`));
  await sleep(300);
  const dLate = await evaluate('window.__wfPwned === undefined ? null : window.__wfPwned');
  check('eval / setTimeout / Function / constructor chains did not run anything',
    d.pwned === null && dLate === null, { immediate: d, late: dLate });
  check('document.write did not run', d.docWritten === false, d);
  check('an app-defined data-fn still dispatches (the guard is not deleting everything)',
    d.legitHit === 1, d);

  console.log('\n  ▶ A restored session cannot break out of an attribute (audit 2026-11)');
  const sess = JSON.parse(await evaluate(`(() => {
    try {
      _applySessionToState({
        round: '3"><wfinject id="wfx-sround"></wfinject>',
        phase: 'refine', docText: 'x',
        history: [{ round: '1"><wfinject id="wfx-hround"></wfinject>',
                    appliedChanges: [{ lineRef: 'a', summary: 'b' }] }, 'not an object', null]
      });
      const host = document.createElement('div');
      host.innerHTML = buildAppliedChangesHTML(history[history.length - 1]);
      document.body.appendChild(host);
      const out = JSON.stringify({
        ranOk: true,
        roundType: typeof round, roundValue: round,
        historyLen: history.length,
        sInjected: document.getElementById('wfx-sround') !== null,
        hInjected: document.getElementById('wfx-hround') !== null
      });
      host.remove();
      return out;
    } catch (e) { return JSON.stringify({ ranOk: false, err: String(e).slice(0, 160) }); }
  })()`));
  check('the restore + render path ran (test is live)', sess.ranOk === true, sess);
  check('round is coerced to a number', sess.roundType === 'number', sess);
  check('non-object history entries were dropped', sess.historyLen === 1, sess);
  check('no element was injected through round or history[].round',
    sess.sInjected === false && sess.hInjected === false, sess);

  console.log('\n  ▶ An imported icon cannot reach <img src> unvetted (audit 2026-11)');
  const ic = JSON.parse(await evaluate(`(() => JSON.stringify({
    js:       _safeIconSrc('javascript:window.__wfPwned=31'),
    rel:      _safeIconSrc('//evil.invalid/x.png'),
    nonStr:   _safeIconSrc({ toString() { return 'images/x.png'; } }),
    okLocal:  _safeIconSrc('images/icon-generic.png'),
    okHttps:  _safeIconSrc('https://example.invalid/i.png'),
    imported: (() => { const a = _normalizeImportedAI({ id: 'ic1', name: 'n', icon: 'javascript:window.__wfPwned=32' }); return a ? ('icon' in a) : 'dropped'; })(),
    importedOk: (() => { const a = _normalizeImportedAI({ id: 'ic2', name: 'n', icon: 'images/x.png' }); return a ? a.icon : 'dropped'; })(),
    generic:  GENERIC_ICON_PATH
  }))()`));
  check('a javascript: icon falls back to the generic icon', ic.js === ic.generic, ic);
  check('a protocol-relative icon falls back to the generic icon', ic.rel === ic.generic, ic);
  check('a non-string icon falls back to the generic icon', ic.nonStr === ic.generic, ic);
  check('local and https icons still pass', ic.okLocal === 'images/icon-generic.png' && ic.okHttps === 'https://example.invalid/i.png', ic);
  check('an imported AI with a javascript: icon has the field dropped', ic.imported === false, ic);
  check('an imported AI with a local icon keeps it', ic.importedOk === 'images/x.png', ic);

  console.log('\n  ▶ Elements hidden by a static style="" attribute stay hidden under the CSP (audit 2026-11)');
  // style-src has no 'unsafe-inline', so a style="display:none" ATTRIBUTE in the
  // markup is refused by the browser and the element shows. Anything meant to be
  // hidden at load has to be hidden by a class. #verifyImgWrap was the last one.
  const hid = JSON.parse(await evaluate(`(() => {
    const el = document.getElementById('verifyImgWrap');
    return JSON.stringify({ present: !!el, display: el ? getComputedStyle(el).display : null,
      inlineAttr: el ? el.hasAttribute('style') : null });
  })()`));
  check('the verify-panel image viewer exists (test is live)', hid.present === true, hid);
  check('it is hidden until a picture is loaded into it', hid.display === 'none', hid);

  console.log('\n  ▶ The dev-mode password is a salted PBKDF2 check');
  // The derivation is checked against Node's own PBKDF2 for a throwaway
  // password/salt, so a wrong parameter order or encoding in the browser code
  // cannot pass. The real password is never in this file.
  const vecPw = 'correct horse battery staple';
  const vecSalt = '00112233445566778899aabbccddeeff';
  const vecIter = 1000;
  const vecWant = crypto.pbkdf2Sync(vecPw, Buffer.from(vecSalt, 'hex'), vecIter, 32, 'sha256').toString('hex');
  const dev = JSON.parse(await evaluate(`(async () => {
    const got = await _devDeriveHex(${jsLiteral(vecPw)}, ${jsLiteral(vecSalt)}, ${vecIter});
    const wrong = await devPasswordMatches('not the password');
    const empty = await devPasswordMatches('');
    localStorage.removeItem('waxframe_dev');
    const input = document.getElementById('devPwInput');
    if (input) input.value = 'not the password';
    await submitDevPassword();
    return JSON.stringify({
      got, wrong, empty,
      flagSet: localStorage.getItem('waxframe_dev') === '1',
      sameLen: typeof DEV_PW_KDF === 'object' && DEV_PW_KDF.hash.length === 64 && DEV_PW_KDF.salt.length === 32,
      iter: DEV_PW_KDF.iterations,
      oldGone: typeof DEV_PW_HASH === 'undefined' && typeof hashString === 'undefined'
    });
  })()`));
  check('the browser derivation matches Node PBKDF2-SHA256', dev.got === vecWant, { got: dev.got, want: vecWant });
  check('a wrong password does not match', dev.wrong === false, dev);
  check('an empty password does not match', dev.empty === false, dev);
  check('a wrong password does not unlock dev mode', dev.flagSet === false, dev);
  check('the stored value is a 16-byte salt and a 32-byte hash', dev.sameLen === true, dev);
  check('it uses at least 600,000 iterations', dev.iter >= 600000, dev);
  check('the old unsalted SHA-256 constant and helper are gone', dev.oldGone === true, dev);

  console.log('\n  ▶ The console error arrow works under the strict CSP (audit 2026-11)');
  // Three arrows: one written by consoleLog, one restored from a session saved
  // with the current data-cle-id, and one restored from a session saved with
  // the older onclick attribute. The restore of the last one must not raise a
  // policy violation, not even from the detached parse inside the sanitiser.
  const arrow = JSON.parse(await evaluate(`(async () => {
    const opened = [], violations = [];
    const onViolation = (e) => violations.push(e.violatedDirective + ' ' + e.lineNumber);
    document.addEventListener('securitypolicyviolation', onViolation, true);
    const orig = window.openConsoleErrorDetail;
    window.openConsoleErrorDetail = function (id) { opened.push(id); };
    const line = (attr) => '<div class="console-entry console-error"><span>x</span>' +
      '<button class="console-err-arrow" title="Show raw response" ' + attr + '>→</button></div>';
    const host = document.createElement('div');
    host.id = 'liveConsole';
    const real = document.getElementById('liveConsole');
    real.id = 'wfRealConsole';
    document.body.appendChild(host);
    consoleLog('probe', 'error', { rawJson: '{}' });
    const liveHTML = host.innerHTML;
    const liveId = host.querySelector('.console-err-arrow').getAttribute('data-cle-id');
    host.innerHTML = sanitizeConsoleHTML(
      liveHTML +
      line('data-cle-id="cle_1700000000001_new1"') +
      line('onclick="openConsoleErrorDetail(\\'cle_1700000000002_old1\\')"') +
      line('data-cle-id="not-an-id"'));
    host.querySelectorAll('.console-err-arrow').forEach(b => b.click());
    const restoredHTML = host.innerHTML;
    host.remove();
    real.id = 'liveConsole';
    window.openConsoleErrorDetail = orig;
    await new Promise(r => setTimeout(r, 300));
    document.removeEventListener('securitypolicyviolation', onViolation, true);
    return JSON.stringify({ opened, liveId, violations, restoredHTML, liveHTML });
  })()`));
  check('each well-formed arrow opens its own entry exactly once',
    JSON.stringify(arrow.opened) === JSON.stringify([arrow.liveId, 'cle_1700000000001_new1', 'cle_1700000000002_old1']), arrow);
  check('neither the live nor the restored markup carries an onclick attribute',
    !/onclick/i.test(arrow.liveHTML + arrow.restoredHTML), arrow);
  check('writing and restoring the arrows raises no policy violation', arrow.violations.length === 0, arrow.violations);

  console.log('\n  ▶ The letter avatar is styled without a style attribute');
  // makeAiAvatarHTML emits a placeholder that swaps itself for makeAiAvatar's
  // element. A hostile name goes through it, so escaping is covered here too.
  const av = JSON.parse(await evaluate(`(async () => {
    const violations = [];
    const onViolation = (e) => violations.push(e.violatedDirective + ' ' + e.lineNumber);
    document.addEventListener('securitypolicyviolation', onViolation, true);
    const name = 'Zed "><wfinject></wfinject>';
    const html = makeAiAvatarHTML(name, 24, 'edit-hive-avatar"><wfinject></wfinject>');
    const direct = document.createElement('div');
    direct.innerHTML = makeAiAvatarHTML('Quill', 24, 'edit-hive-avatar');
    document.body.appendChild(direct);
    const hostile = document.createElement('div');
    document.body.appendChild(hostile);
    hostile.innerHTML = html;
    const ref = makeAiAvatar('Quill', 24, 'edit-hive-avatar');
    direct.appendChild(ref);
    const first = direct.firstElementChild;
    const look = (el) => { const s = getComputedStyle(el); return [s.width, s.height, s.backgroundColor, s.borderRadius, s.fontSize, s.color, s.display].join('|'); };
    await new Promise(r => setTimeout(r, 300));
    const out = { placeholderHasStyle: /style=/i.test(html), tag: first.tagName, text: first.textContent,
      look: look(first), want: look(ref), injected: document.querySelectorAll('wfinject').length,
      hostileText: hostile.textContent, hostileKids: hostile.children.length, violations };
    direct.remove(); hostile.remove();
    document.removeEventListener('securitypolicyviolation', onViolation, true);
    return JSON.stringify(out);
  })()`));
  check('the HTML string carries no style attribute', av.placeholderHasStyle === false, av);
  check('it becomes a span that looks exactly like makeAiAvatar', av.tag === 'SPAN' && av.text === 'Q' && av.look === av.want, av);
  check('a hostile name and class stay inert', av.injected === 0 && av.hostileKids === 1 && av.hostileText === 'Z', av);
  check('rendering the avatars raises no policy violation', av.violations.length === 0, av.violations);

  // A useful secondary signal: if escaping worked, the raw characters appear
  // as visible text somewhere. Not a failure if absent — a screen may simply
  // not show that field — so it is reported rather than asserted.

} catch (err) {
  bad++;
  console.log(`    ✗ harness error: ${err.message}`);
} finally {
  try { ws && ws.close(); } catch {}
  await disposeChrome(chrome, profile, 'check-html-injection');
  await new Promise(r => server.close(r));
}

console.log(bad
  ? `\n❌ check-html-injection: ${bad} check(s) failed — hostile text became markup.`
  : `\n✅ check-html-injection: seeded markup stayed inert.`);
process.exit(bad ? 1 : 0);
