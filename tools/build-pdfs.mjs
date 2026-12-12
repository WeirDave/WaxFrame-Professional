#!/usr/bin/env node
// ============================================================
// WaxFrame — build-pdfs.mjs
//
// Rebuilds the two downloadable PDFs in the repo root from their HTML
// sources in docs/pdf-source/:
//
//   docs/pdf-source/getting-started.html  ->  WaxFrame-Getting-Started.pdf
//   docs/pdf-source/readme.html           ->  WaxFrame-README.pdf
//
// The version on each cover is read from js/version.js, so run this after
// the version bump on any release that changes what the PDFs describe.
// Rendering uses headless Edge or Chrome (Chromium 131+ for the CSS page
// numbers). Pure Node stdlib, no npm install.
//
//   node tools/build-pdfs.mjs            rebuild both PDFs
// ============================================================
import { readFileSync, writeFileSync, mkdtempSync, existsSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'docs', 'pdf-source');
const JOBS = [
  ['getting-started.html', 'WaxFrame-Getting-Started.pdf'],
  ['readme.html', 'WaxFrame-README.pdf'],
];

const version = (readFileSync(join(ROOT, 'js', 'version.js'), 'utf8')
  .match(/APP_VERSION\s*=\s*'(v[\d.]+)/) || [])[1];
if (!version) { console.error('Could not read APP_VERSION from js/version.js'); process.exit(1); }

const candidates = [
  process.env.EDGE_PATH, process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(Boolean);
const browser = candidates.find(p => existsSync(p));
if (!browser) { console.error('No Edge or Chrome found. Set EDGE_PATH or CHROME_PATH.'); process.exit(1); }

const rootUrl = pathToFileURL(ROOT).href.replace(/\/?$/, '/');
const tmp = mkdtempSync(join(tmpdir(), 'wf-pdf-'));
try {
  writeFileSync(join(tmp, 'pdf.css'),
    readFileSync(join(SRC, 'pdf.css'), 'utf8').replaceAll('{{ROOT}}', rootUrl));
  for (const [src, out] of JOBS) {
    const html = readFileSync(join(SRC, src), 'utf8')
      .replaceAll('{{ROOT}}', rootUrl).replaceAll('{{VERSION}}', version);
    const page = join(tmp, src);
    writeFileSync(page, html);
    const target = join(ROOT, out);
    execFileSync(browser, [
      '--headless=new', '--disable-gpu', '--no-sandbox',
      '--user-data-dir=' + join(tmp, 'profile'),
      '--no-pdf-header-footer', '--print-to-pdf-no-header',
      '--print-to-pdf=' + target,
      pathToFileURL(page).href,
    ], { stdio: 'ignore', timeout: 120000 });
    console.log(`${out}  (${version}, ${(statSync(target).size / 1024).toFixed(0)} KB)`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
