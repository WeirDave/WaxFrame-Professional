// ============================================================
//  WaxFrame — pricing Worker: price parsers
//  Build: 20261220-002
//  Author: WeirDave (R David Paine III) | License: AGPL-3.0
//  GitHub: github.com/WeirDave/WaxFrame-Professional
//
//  Reads a model's price straight off the provider's own pricing page,
//  with code, instead of asking a language model to read the page.
//
//  Why this exists. Every bad price proposal in 2026-09/10 was Perplexity
//  Sonar misreading a page that was itself correct: DeepSeek's two-column
//  table read from the wrong column (twice), another Gemini model's price
//  attributed to gemini-3.5-flash, a price taken off the wrong row. A parser
//  addresses the row or column by the model's id, so it cannot do that:
//  either it finds the model and reads that model's cells, or it reports
//  the model is not on the page.
//
//  Rules every parser follows:
//   - Fail closed. A page that does not have the expected shape, or does
//     not list the model, returns { ok:false, reason } and the row keeps
//     its last verified price. A parser never guesses and never falls back
//     to a neighbouring row.
//   - Address by the model's id (or its page label derived from the id),
//     never by position alone.
//   - Return the plain standard-tier price per 1M tokens: input and output.
//     Context window and output limit are not read here; those stay
//     hand-checked (v3.63.565).
//   - A price that changes on a known date reports the price in force NOW
//     and says what it becomes (Gemini Flash: $0.75/$3.75 through
//     2026-12-31, then $1.50/$7.50).
//
//  Covered: DeepSeek, xAI, OpenAI, Anthropic, Google (free and paid rows),
//  Together AI and Perplexity (both read from the provider's Markdown docs),
//  Mistral (read from the model data in its pricing page), and Cohere (read
//  from each model's docs page).
//
//  Pure and injectable: pages are passed in (or fetched through an injected
//  fetch), so tools/pricing-worker/test-prices.mjs runs on saved pages.
// ============================================================

const UA = 'Mozilla/5.0 (compatible; WaxFramePricingBot/1.0; +https://waxframe.com)';
const MIN_PAGE_TEXT = 500; // shorter than this is an error/redirect shell, not a pricing page
const MIN_COHERE_PAGE = 300; // a Cohere model page is read from its raw source, not its text

// ── helpers ──────────────────────────────────────────────────────────

export function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script[^>]*>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function price(n) {
  const v = Number(n);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function notListed(modelId, pageName) {
  return { ok: false, reason: `${modelId} is not listed on ${pageName} — the page changed or the model was retired; keeping the last verified price` };
}

function shapeChanged(what) {
  return { ok: false, reason: `${what} was not in the expected shape — the page layout probably changed; keeping the last verified price` };
}

function good(inputPerM, outputPerM, extra) {
  const i = price(inputPerM), o = price(outputPerM);
  if (i === null || o === null) return shapeChanged('the price cells');
  return { ok: true, inputPerM: i, outputPerM: o, contextWindow: null, maxOutput: null, ...extra };
}

// ── DeepSeek ─────────────────────────────────────────────────────────
// One table, a column per model:
//   MODEL deepseek-flash (1) deepseek-v4-pro BASE URL ...
//   1M INPUT TOKENS (CACHE MISS) OFF-PEAK $0.15 $0.66 PEAK $0.3 $1.32
//   1M OUTPUT TOKENS OFF-PEAK $0.6 $1.98 PEAK $1.2 $3.96
// The column is chosen from the header by model id, then the same column
// index is read from each row. The off-peak rate is the one the seed has
// always carried; peak is twice it.
export function parseDeepSeek(html, modelId) {
  const t = htmlToText(html);
  if (t.length < MIN_PAGE_TEXT) return shapeChanged('the DeepSeek pricing page');
  const head = t.match(/\bMODEL\s+(.+?)\s+BASE URL/);
  if (!head) return shapeChanged('the DeepSeek model header');
  const cols = head[1].split(/\s+/).filter(x => /^[a-z0-9][a-z0-9.\-]*$/i.test(x));
  if (cols.length < 1) return shapeChanged('the DeepSeek model header');
  const col = cols.indexOf(modelId);
  if (col < 0) return notListed(modelId, 'DeepSeek\'s pricing page');

  const row = (label, from) => {
    const at = t.indexOf(label, from);
    if (at < 0) return null;
    // Take the WHOLE run of prices after OFF-PEAK and require exactly one per model column: a
    // row with more or fewer cells means the table changed shape, and reading the first N of
    // them would be reading the wrong cells.
    const m = t.slice(at, at + 400).match(/OFF-PEAK((?:\s*\$\s*[0-9]+(?:\.[0-9]+)?)+)/);
    const cells = m ? m[1].match(/[0-9]+(?:\.[0-9]+)?/g) : null;
    return cells && cells.length === cols.length ? { at, cells } : null;
  };
  const inRow = row('(CACHE MISS)', 0);
  if (!inRow) return shapeChanged('the DeepSeek input-price row');
  const outRow = row('OUTPUT TOKENS', inRow.at);
  if (!outRow) return shapeChanged('the DeepSeek output-price row');
  return good(inRow.cells[col], outRow.cells[col], { pageLabel: modelId, note: 'off-peak rate (peak is twice this)' });
}

// ── xAI ──────────────────────────────────────────────────────────────
// The models page embeds its whole public model list as JSON:
//   globalThis.__XAI_PUBLIC_MODELS__={"clusterConfigs":[{"languageModels":[
//     {"name":"grok-4.7","promptTextTokenPrice":"20000","completionTextTokenPrice":"60000", ...
// Prices are in 1/10,000 of a dollar per 1M tokens (20000 -> $2.00).
export function extractJsonAfter(src, marker) {
  const at = src.indexOf(marker);
  if (at < 0) return null;
  let i = src.indexOf('{', at + marker.length);
  if (i < 0) return null;
  const start = i;
  let depth = 0, inStr = false, esc = false;
  for (; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(src.slice(start, i + 1)); } catch (e) { return null; } } }
  }
  return null;
}

export function parseXai(html, modelId) {
  const data = extractJsonAfter(String(html || ''), '__XAI_PUBLIC_MODELS__=');
  if (!data || !Array.isArray(data.clusterConfigs)) return shapeChanged('the xAI model data');
  const models = data.clusterConfigs.flatMap(c => (c && c.languageModels) || []);
  if (!models.length) return shapeChanged('the xAI model list');
  // The same model appears once per region cluster (us-east-1, us-west-2, us-central-1, ...), and
  // a regional cluster can charge more: grok-4.7 is 20000 in two clusters and 22000 (+10%) in a
  // third, while xAI's docs state $2.00. The standard rate is the lowest listed, and the note
  // says so when the clusters disagree.
  let hits = models.filter(m => m && m.name === modelId);
  if (!hits.length) hits = models.filter(m => m && Array.isArray(m.aliases) && m.aliases.includes(modelId));
  if (!hits.length) return notListed(modelId, 'xAI\'s models page');
  const priced = hits
    .map(m => ({ m, i: Number(m.promptTextTokenPrice) / 10000, o: Number(m.completionTextTokenPrice) / 10000 }))
    .filter(x => Number.isFinite(x.i) && Number.isFinite(x.o));
  if (!priced.length) return shapeChanged('the xAI price fields');
  priced.sort((a, b) => a.i - b.i || a.o - b.o);
  const best = priced[0];
  const differs = priced.some(x => x.i !== best.i || x.o !== best.o);
  const notes = [];
  if (differs) notes.push('standard rate; at least one regional cluster charges more');
  if (best.m.promptTextTokenPriceLongContext) notes.push('prices for prompts under the long-context threshold');
  return good(Math.round(best.i * 1e6) / 1e6, Math.round(best.o * 1e6) / 1e6, { pageLabel: best.m.name, note: notes.join('; ') || undefined });
}

// ── OpenAI ───────────────────────────────────────────────────────────
// The pricing page is an Astro page: each table is an <astro-island> whose `props` attribute
// carries the table as data, and only the first few rows are also drawn as HTML. The islands
// are the complete, structured source, so they are read first:
//   <astro-island component-export="TextTokenPricingTables"
//      props="{&quot;tier&quot;:[0,&quot;standard&quot;],&quot;rows&quot;:[1,[[1,[[0,&quot;gpt-6.1-sol&quot;],[0,2],[0,0.1],[0,2.5],[0,10]]], ...
// Astro wraps every value as [0, scalar] or [1, array]. A row is: id, input, cached input,
// (cache write,) output; older models have no cache-write cell, so output is always the last
// cell. The island's `tier` is standard / batch / fast / ultrafast, and a `modelGroup`
// ("cyber") marks a side table. Only the standard tier with no model group is read. A long
// context model is labelled "gpt-5.5 (<272K context length)": the row is the short-context rate.
//
// Pages saved before the islands existed drew every table as HTML text. That layout is still
// understood (readOpenAIText below) so an old capture, or a page that goes back, keeps working.
function decodeAttr(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function unwrapAstro(v) {
  if (!Array.isArray(v) || v.length !== 2) return v;
  const [tag, val] = v;
  if (tag === 1 && Array.isArray(val)) return val.map(unwrapAstro);
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const o = {};
    for (const k of Object.keys(val)) o[k] = unwrapAstro(val[k]);
    return o;
  }
  return val;
}

export function astroIslands(html, componentExport) {
  const out = [];
  const tagRe = /<astro-island\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  for (let m; (m = tagRe.exec(String(html || ''))); ) {
    const attrs = m[1];
    const exp = attrs.match(/\bcomponent-export="([^"]*)"/);
    if (!exp || exp[1] !== componentExport) continue;
    const raw = attrs.match(/\bprops="([^"]*)"/);
    if (!raw) continue;
    try {
      const props = unwrapAstro([0, JSON.parse(decodeAttr(raw[1]))]);
      if (props && typeof props === 'object') out.push(props);
    } catch (e) { /* an unreadable island is skipped; no readable island at all falls back to the text layout */ }
  }
  return out;
}

// The name cell is a plain string, or, for a model the page marks as deprecated, an object:
//   [0,{"label":[0,"gpt-5.4-nano"],"deprecated":[0,true]}]
// Reading only the plain-string form dropped every deprecated model from the page.
function openaiRowLabel(cell) {
  if (typeof cell === 'string') return { label: cell, deprecated: false };
  if (cell && typeof cell === 'object' && !Array.isArray(cell) && typeof cell.label === 'string') {
    return { label: cell.label, deprecated: cell.deprecated === true };
  }
  return null;
}

function readOpenAIIslands(html, modelId) {
  const islands = astroIslands(html, 'TextTokenPricingTables')
    .filter(p => p.tier === 'standard' && !p.modelGroup && Array.isArray(p.rows));
  if (!islands.length) return null;
  for (const isl of islands) {
    for (const row of isl.rows) {
      if (!Array.isArray(row)) continue;
      const name = openaiRowLabel(row[0]);
      if (!name) continue;
      if (name.label.replace(/\s*\([^)]*\)\s*$/, '') !== modelId) continue;
      const last = row[row.length - 1];
      // Both cells must be real numbers, and output is never below input for a text model: if it
      // is, the last cell is not the output price and the columns have moved.
      if (row.length < 3 || typeof row[1] !== 'number' || typeof last !== 'number' || last < row[1]) {
        return shapeChanged(`the OpenAI price row for ${modelId}`);
      }
      return good(row[1], last, { pageLabel: name.label, note: name.deprecated ? 'standard rate, short context; listed as deprecated on the page' : 'standard rate, short context' });
    }
  }
  return notListed(modelId, 'OpenAI\'s pricing page');
}

// The text layout. Each section is a set of tabs (Standard, Batch, Flex, Fast, Ultrafast), so
// a model's id appears in several tables with different prices. The text of
// the page reads, for a tabbed section:
//   ... Standard Short context Long context Model Input Cached input Cache writes Output ... gpt-6.1-sol $2.00 $0.10 $2.50 $10.00 $4.00 ...
//   ... All models Batch Short context Long context Model ... gpt-6.1-sol $1.00 ...
// and for an untabbed section just "Prices per 1M tokens. Short context ...".
// Only tables NOT introduced by "All models <Batch|Flex|Fast|Ultrafast>" are
// standard-rate tables. Within one, a row is: id, input, cached input, cache
// writes, output (then the long-context four).
export function parseOpenAI(html, modelId) {
  const t = htmlToText(html);
  if (t.length < MIN_PAGE_TEXT) return shapeChanged('the OpenAI pricing page');
  return readOpenAIIslands(html, modelId) || readOpenAIText(t, modelId);
}

function readOpenAIText(t, modelId) {
  const marker = 'Short context Long context Model';
  const starts = [];
  for (let i = t.indexOf(marker); i >= 0; i = t.indexOf(marker, i + 1)) starts.push(i);
  if (!starts.length) return shapeChanged('the OpenAI pricing tables');
  const re = new RegExp('(?:^|\\s)' + escapeRe(modelId) + '\\s+\\$\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)\\s+\\$\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)\\s+\\$\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)\\s+\\$\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)');
  for (let k = 0; k < starts.length; k++) {
    const label = t.slice(Math.max(0, starts[k] - 45), starts[k]);
    if (/All models (?:Batch|Flex|Fast|Ultrafast)\s*$/.test(label)) continue; // not the standard rate
    const body = t.slice(starts[k], k + 1 < starts.length ? starts[k + 1] : starts[k] + 4000);
    const m = body.match(re);
    if (m) return good(m[1].replace(/,/g, ''), m[4].replace(/,/g, ''), { pageLabel: modelId, note: 'standard rate, short context' });
  }
  return notListed(modelId, 'OpenAI\'s pricing page');
}

// ── Anthropic ────────────────────────────────────────────────────────
// Rows are keyed by display name: "Claude Sonnet 5.5 <description> $2 / MTok
// $10 / MTok $2.50 / MTok $4 / MTok $0.10 / MTok". The id maps to the name
// by a fixed rule, with a boundary so "Claude Opus 5" never matches
// "Claude Opus 5.5". A model priced in tiers by prompt size (Haiku 5.5)
// lists the lower tier first; that is the one read, and the note says so.
export function claudeDisplayName(id) {
  const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/);
  if (!m) return null;
  return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] !== undefined ? '.' + m[3] : ''}`;
}

export function parseAnthropic(html, modelId) {
  const t = htmlToText(html);
  if (t.length < MIN_PAGE_TEXT) return shapeChanged('the Anthropic pricing page');
  const name = claudeDisplayName(modelId);
  if (!name) return notListed(modelId, 'Anthropic\'s pricing page');
  const re = new RegExp(escapeRe(name) + '(?![0-9])(?!\\.[0-9])', 'g');
  const nextRow = /Claude (?:Fable|Opus|Sonnet|Haiku|Mythos) [0-9]/;
  let sawName = false;
  for (let m; (m = re.exec(t)); ) {
    sawName = true;
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 900);
    const stop = after.search(nextRow);
    const seg = stop >= 0 ? after.slice(0, stop) : after;
    const cells = [...seg.matchAll(/\$\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*MTok/g)].map(x => x[1]);
    if (cells.length < 5) continue; // a mention in prose, not the table row
    const tiered = /for prompts (?:up to|over)/i.test(seg);
    return good(cells[0], cells[1], { pageLabel: name, note: tiered ? 'priced in tiers by prompt size; this is the lower tier (up to 100K tokens)' : undefined });
  }
  return sawName ? shapeChanged(`the price row for ${name}`) : notListed(modelId, 'Anthropic\'s pricing page');
}

// ── Google (Gemini) ──────────────────────────────────────────────────
// A section per model, headed by the id:
//   "Gemini 3.8 Flash gemini-3.8-flash Try it in Google AI Studio <desc> Standard
//    Free Tier Paid Tier, per 1M tokens in USD Input price Free of charge $0.75 through
//    December 31, 2026. $1.50 starting January 1, 2027. Output price (including thinking
//    tokens) Free of charge $3.75 through December 31, 2026. $7.50 starting January 1,
//    2027. Context caching price ... Batch Free Tier ..."
// The section for the id is found by "<id> Try it in Google AI Studio", and
// only the Standard panel (before the first "Batch") is read. Each price cell
// is "<free-tier cell> <paid-tier cell>". A dated cell ("$A through DATE. $B
// starting DATE.") is resolved against today's date.
const MONTHS = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };

function geminiCell(cell, now) {
  const dated = cell.match(/\$\s*([0-9]+(?:\.[0-9]+)?)\s+through\s+([A-Za-z]+)\s+([0-9]{1,2}),\s+([0-9]{4})\.?\s+\$\s*([0-9]+(?:\.[0-9]+)?)\s+starting\s+([A-Za-z]+)\s+([0-9]{1,2}),\s+([0-9]{4})/);
  if (dated) {
    const mon = MONTHS[dated[2].toLowerCase()];
    const until = Date.UTC(Number(dated[4]), mon, Number(dated[3]), 23, 59, 59);
    const from = new Date(Date.UTC(Number(dated[8]), MONTHS[dated[6].toLowerCase()], Number(dated[7])));
    if (mon === undefined || MONTHS[dated[6].toLowerCase()] === undefined) return null;
    const useFirst = now.getTime() <= until;
    return { value: useFirst ? dated[1] : dated[5], later: useFirst ? { value: dated[5], date: from.toISOString().slice(0, 10) } : null };
  }
  const first = cell.match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
  return first ? { value: first[1], later: null } : null;
}

// Since 2026-11 ai.google.dev/gemini-api/docs/pricing redirects to aistudio.google.com/docs/pricing,
// whose ".md" form is the page as Markdoc source rather than HTML:
//   ## Gemini 3.8 Flash  {% id="gemini-3.8-flash" %}
//   {% left-column %} *[`gemini-3.8-flash`](/docs/models/gemini-3.8-flash)* {% /left-column %}
//   {% button href="..." %} Try it in Google AI Studio {% /button %}
//   {% tab title="Standard" %} {% table %} * Feature * Free Tier * Paid Tier ... * Input price * Free of charge * $0.75 ...
// Since 2026-12 the same URL serves plain Markdown with HTML tables instead:
//   ## Gemini 3.8 Flash {#gemini-3.8-flash}
//   *[`gemini-3.8-flash`](/docs/models/gemini-3.8-flash)*
//   Standard
//   <table> ... <th> Input price </th> <th> Free of charge </th> <th> $0.75 ... </th> ... </table>
// Both forms are read. Only real tags are dropped: "prompts <= 200k tokens" is text.
// Flattened to the same plain text the HTML page gave: tags dropped (a tab title is kept as text,
// since "Standard" and "Batch" mark the panels), links reduced to their text, list and rule marks removed.
function markdocToText(md) {
  return String(md || '')
    .replace(/\{%\s*tab\s+title="([^"]*)"\s*%\}/g, ' $1 ')
    .replace(/\{%[\s\S]*?%\}/g, ' ')
    .replace(/\{#[^}\n]*\}/g, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*]/g, ' ')
    .replace(/\\\\/g, ' ')
    .replace(/^\s*---\s*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// The Markdoc page has a "## " section per model, and under each heading an italic line of links
// naming the ids it prices: *[`id`](...)*. That line is what picks the section. The "Try it"
// button is not: Google removes it once a model is deprecated, while the price stays published
// (gemini-4-argon, 2026-12).
function markdocSection(md, modelId) {
  for (const section of String(md).split(/^(?=## )/m)) {
    const ids = section.match(/^\s*\*\[`[\s\S]*?\)\*/m);
    if (ids && ids[0].includes('[`' + modelId + '`]')) return section;
  }
  return null;
}

// The text after the heading of the HTML page's section for this id, or null.
function htmlSection(t, modelId) {
  // A section can be headed by more than one id ("gemini-3.1-pro-preview and
  // gemini-3.1-pro-preview-customtools Try it in ..."). The id must be a whole
  // token in that list: followed by a separator or the "Try it" text, never by
  // more of an id, so gemini-3.1-pro-preview cannot match its -customtools sibling.
  const idTok = '[a-z0-9][a-z0-9.\\-]*';
  const sep = '\\s*(?:,|and)\\s*';
  const head = new RegExp('(?:^|\\s)(?:' + idTok + sep + ')*' + escapeRe(modelId) + '(?:' + sep + idTok + ')*\\s+Try it in Google AI Studio', 'i').exec(t);
  return head ? t.slice(head.index + head[0].length) : null;
}

export function parseGemini(html, modelId, tier, now) {
  const source = String(html || '');
  const markdoc = /\{%\s*(?:button|table|tab)\b/.test(source) || /^## [^\n]*\{#[\w.\-]+\}\s*$/m.test(source);
  const t = markdoc ? markdocToText(html) : htmlToText(html);
  if (t.length < MIN_PAGE_TEXT) return shapeChanged('the Gemini pricing page');
  const md = markdoc ? markdocSection(html, modelId) : null;
  const section = markdoc ? (md && markdocToText(md)) : htmlSection(t, modelId);
  if (!section) return notListed(modelId, 'Google\'s Gemini pricing page');
  const deprecated = new RegExp('\\(\\s*' + escapeRe(modelId) + '\\s*\\)\\s+is\\s+deprecated').test(section);
  let block = section.slice(0, 5000);
  const batch = block.search(/\bBatch Free Tier\b|\bBatch\b/);
  if (batch >= 0) block = block.slice(0, batch);
  const iIn = block.indexOf('Input price');
  const iOut = block.indexOf('Output price');
  if (iIn < 0 || iOut < iIn) return shapeChanged(`the ${modelId} price cells`);
  const iCache = block.indexOf('Context caching price', iOut);
  const inCell = block.slice(iIn + 'Input price'.length, iOut).trim();
  const outCell = block.slice(iOut + 'Output price'.length, iCache > iOut ? iCache : undefined).replace(/^\s*\(including thinking tokens\)/, '').trim();

  const split = cell => {
    const m = cell.match(/^(Free of charge|Not available)\s*(.*)$/);
    return m ? { free: m[1], paid: m[2] } : null;
  };
  const a = split(inCell), b = split(outCell);
  if (!a || !b) return shapeChanged(`the ${modelId} free/paid price cells`);

  if (tier === 'free') {
    if (a.free === 'Free of charge' && b.free === 'Free of charge') return good(0, 0, { pageLabel: modelId, note: 'free tier: free of charge' });
    return { ok: false, reason: `${modelId} is not offered free of charge on Google's page; keeping the last verified entry` };
  }
  const pi = geminiCell(a.paid, now), po = geminiCell(b.paid, now);
  if (!pi || !po) return shapeChanged(`the ${modelId} paid-tier prices`);
  const later = pi.later || po.later;
  const notes = [];
  if (later) notes.push(`price changes on ${later.date} to $${pi.later ? pi.later.value : pi.value}/$${po.later ? po.later.value : po.value} per M`);
  if (deprecated) notes.push('listed as deprecated on the page');
  return good(pi.value, po.value, { pageLabel: modelId, note: notes.join('; ') || undefined });
}

// ── Together AI ──────────────────────────────────────────────────────
// docs.together.ai serves every docs page as Markdown when ".md" is added. The serverless
// models page is a set of tables, one row per model, with the id in an "API model string"
// column and the prices in "Input pricing" / "Output pricing" columns (the set of columns
// varies by table, so they are located by header name):
//   | Organization | Model name | API model string | Context length | Input pricing (per 1M tokens) | ... | Output pricing (per 1M tokens) | ...
//   | Z.ai | GLM-5.3 | zai-org/GLM-5.3 | 1048575 | \$1.40 | \$0.26 | \$4.40 | FP4 | Yes | Yes |
// A retired model drops out of the table, which is reported as "not listed".
function mdCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

function mdPrice(cell) {
  const c = String(cell || '').replace(/\\/g, '').trim();
  if (/^free$/i.test(c)) return 0;
  const m = c.match(/^\$\s*([0-9]+(?:\.[0-9]+)?)$/);
  return m ? Number(m[1]) : null;
}

export function parseTogether(md, modelId) {
  const text = String(md || '');
  if (text.length < MIN_PAGE_TEXT) return shapeChanged('the Together AI models page');
  const lines = text.split(/\r?\n/);
  let sawTable = false;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\|/.test(lines[i])) continue;
    const head = mdCells(lines[i]);
    const idCol = head.findIndex(h => /^API model string$/i.test(h));
    const inCol = head.findIndex(h => /^Input pricing/i.test(h));
    const outCol = head.findIndex(h => /^Output pricing/i.test(h));
    if (idCol < 0 || inCol < 0 || outCol < 0) continue;
    sawTable = true;
    for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) {
      const cells = mdCells(lines[j]);
      if (cells[idCol] !== modelId) continue;
      const inp = mdPrice(cells[inCol]), out = mdPrice(cells[outCol]);
      if (inp === null || out === null) return shapeChanged(`the Together AI price row for ${modelId}`);
      return good(inp, out, { pageLabel: cells[1] || modelId, note: 'standard serverless rate' });
    }
  }
  return sawTable ? notListed(modelId, 'Together AI\'s serverless models page') : shapeChanged('the Together AI price tables');
}

// ── Perplexity ───────────────────────────────────────────────────────
// Perplexity ended Sonar chat support on 2026-09-27 and moved its main pricing page to the Agent
// API, which does not list Sonar. Each Sonar model keeps a legacy docs page of its own, served as
// Markdown when ".md" is added, with the token rates as headed blocks:
//   ### Input Tokens  \$3  Per 1M Tokens  ### Output Tokens  \$15  Per 1M Tokens  ### Price Per 1K Requests ...
// sonar-deep-research adds citation, reasoning and search-query rates after these two; they are
// not read (the seed carries the base token rate only, and says so).
export function parsePerplexity(md, modelId) {
  const text = String(md || '').replace(/\\/g, '');
  if (text.length < MIN_PAGE_TEXT) return shapeChanged('the Perplexity model page');
  const rate = label => {
    const m = text.match(new RegExp('###\\s*' + label + '\\s+\\$\\s*([0-9]+(?:\\.[0-9]+)?)\\s+Per 1M Tokens'));
    return m ? m[1] : null;
  };
  const inp = rate('Input Tokens'), out = rate('Output Tokens');
  if (inp === null || out === null) return shapeChanged(`the ${modelId} price blocks`);
  return good(inp, out, { pageLabel: modelId, note: 'legacy Sonar page; Perplexity ended Sonar chat support on 2026-09-27' });
}

// ── Mistral ──────────────────────────────────────────────────────────
// docs.mistral.ai/inference/pricing draws its tables from model data the page itself carries, in
// the framework's script pushes: self.__next_f.push([1,"..."]). Joined and unescaped, those are
// lines of "<row id>:<JSON>", and each model in them is
//   { "name": "Mistral Large 4", "status": "ga",
//     "modelIds": ["mistral-large-4", "mistral-large-4-0", "mistral-large-latest"],
//     "pricing": [ { "label": "Input", "direction": "input", "priceUsd": 0.7, "unit": "/M Tokens" },
//                  { "label": "Cached input", "direction": "input", ... },
//                  { "label": "Output", "direction": "output", "priceUsd": 2.1, ... } ] }
// A model is found by the seed id in its own modelIds list, so a "-latest" alias reads whichever
// model Mistral says it points at. Only the "Input" and "Output" rates stated per "/M Tokens" are
// read; a model priced per minute, page or character has no such pair and is not read.
//
// The ".md" form of the page, read until 2026-11, no longer carries the tables.
function nextFlightText(html) {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let out = '';
  for (let m; (m = re.exec(html)); ) out += JSON.parse(m[1]);
  return out;
}

function mistralModels(html) {
  const found = [];
  const walk = v => {
    if (!v || typeof v !== 'object') return;
    // A model's own record is not searched further: it nests copies of other models
    // (relatedModels, replacedBy), including ones the page itself no longer lists.
    if (Array.isArray(v.modelIds)) { found.push(v); return; }
    Object.values(v).forEach(walk);
  };
  for (const line of nextFlightText(html).split('\n')) {
    if (!line.includes('"modelIds"')) continue;
    // A row that names models but cannot be read would make them look retired, so it throws.
    walk(JSON.parse(line.replace(/^[0-9a-f]+:/, '')));
  }
  return found;
}

function mistralRates(model) {
  const pick = (label, direction) => {
    const hits = model.pricing.filter(r => r && r.label === label && r.direction === direction && r.unit === '/M Tokens');
    return hits.length === 1 && typeof hits[0].priceUsd === 'number' ? hits[0].priceUsd : null;
  };
  const inp = pick('Input', 'input'), out = pick('Output', 'output');
  return inp === null || out === null ? null : { inp, out };
}

export function parseMistral(html, modelId) {
  const raw = String(html || '');
  if (raw.length < MIN_PAGE_TEXT) return shapeChanged('the Mistral pricing page');
  let models;
  try { models = mistralModels(raw); }
  catch (e) { return shapeChanged('the Mistral model data'); }
  if (!models.length) return shapeChanged('the Mistral model data');
  const listed = models.filter(m => m.modelIds.includes(modelId));
  const current = listed.filter(m => m.status !== 'retired');
  if (!current.length) return notListed(modelId, 'Mistral\'s pricing page');
  // Every entry that claims the id has to give the same two rates. One that cannot be read, or two
  // that disagree, leaves no way to know which is charged.
  const rates = current.map(m => Array.isArray(m.pricing) ? mistralRates(m) : null);
  if (rates.some(r => !r || r.inp !== rates[0].inp || r.out !== rates[0].out)) return shapeChanged(`the Mistral price for ${modelId}`);
  const model = current[0];
  return good(rates[0].inp, rates[0].out, {
    pageLabel: typeof model.name === 'string' ? model.name : modelId,
    note: model.status === 'deprecated' ? 'standard rate; listed as deprecated on the page' : 'standard rate'
  });
}

// ── Cohere ───────────────────────────────────────────────────────────
// One docs page per model (docs.cohere.com/v2/docs/<slug>). The pricing card is drawn in the
// browser, but the page also ships its own source, HTML-escaped, and that source carries the
// model block the card is built from:
//   <ModelShowcase model={{ name: 'Command R+', id: 'command-r-plus-08-2024', ...,
//     pricing: { input: 2.50, output: 10.0 }, specs: {...}, ... }} />
// The model's id there must be the seed id (the seed drops a dated suffix on the older rows:
// seed `command-r-plus` is `command-r-plus-08-2024` on the page), so a page address that ends
// up on a sibling's page is refused instead of read. A free model has no `pricing` entry; the
// card says "<name> is free until rate limits are reached", and that exact sentence for that
// exact name is the only thing read as $0.
const COHERE_GAP = '(?:\\s|\\\\n)*';

export function cohereSlug(modelId) {
  const slug = String(modelId).replace(/-\d{2}-\d{4}$/, '');
  return /^[a-z0-9][a-z0-9-]*$/i.test(slug) ? slug : null;
}

export function parseCohere(html, modelId) {
  const raw = String(html || '');
  if (raw.length < MIN_COHERE_PAGE) return shapeChanged('the Cohere model page');
  const src = decodeAttr(raw);
  const head = src.match(new RegExp('ModelShowcase' + COHERE_GAP + 'model=\\{\\{' + COHERE_GAP + 'name:\\s*\'(.*?)\',' + COHERE_GAP + 'id:\\s*\'([^\']+)\''));
  if (!head) return shapeChanged('the Cohere model block');
  const [, pageName, pageId] = head;
  if (pageId !== modelId && !new RegExp('^' + escapeRe(modelId) + '-\\d{2}-\\d{4}$').test(pageId)) {
    return notListed(modelId, `the Cohere page it was read from (that page is ${pageId})`);
  }
  const rest = src.slice(head.index);
  const end = rest.indexOf('/>');
  const block = end >= 0 ? rest.slice(0, end) : rest;
  const num = '([0-9]+(?:\\.[0-9]+)?)';
  const priced = block.match(new RegExp('pricing:\\s*\\{\\s*input:\\s*' + num + '\\s*,\\s*output:\\s*' + num + '\\s*\\}'));
  if (priced) return good(priced[1], priced[2], { pageLabel: pageName, note: 'standard rate' });
  const text = htmlToText(raw);
  if (text.includes(pageName + ' is free until rate limits are reached')) {
    return good(0, 0, { pageLabel: pageName, note: 'free until rate limits are reached' });
  }
  return shapeChanged(`the Cohere price for ${modelId}`);
}

// ── Registry & reading ───────────────────────────────────────────────
// Keyed by the seed's provider id. `name` appears in "not listed" reasons.
export const PRICE_SOURCES = {
  // Trailing slash on purpose: without it DeepSeek's static host can answer with the Quick Start page, which has no table.
  deepseek:      { url: 'https://api-docs.deepseek.com/quick_start/pricing/', parse: (h, id) => parseDeepSeek(h, id) },
  grok:          { url: 'https://docs.x.ai/developers/models',               parse: (h, id) => parseXai(h, id) },
  chatgpt:       { url: 'https://developers.openai.com/api/docs/pricing',    parse: (h, id) => parseOpenAI(h, id) },
  claude:        { url: 'https://platform.claude.com/docs/en/about-claude/pricing', parse: (h, id) => parseAnthropic(h, id) },
  // ai.google.dev/gemini-api/docs/pricing now redirects to aistudio.google.com/docs/pricing, an app shell whose HTML holds no price tables; the ".md" form is the whole page.
  'gemini-paid': { url: 'https://aistudio.google.com/docs/pricing.md',       parse: (h, id, now) => parseGemini(h, id, 'paid', now) },
  'gemini-free': { url: 'https://aistudio.google.com/docs/pricing.md',       parse: (h, id, now) => parseGemini(h, id, 'free', now) },
  together:      { url: 'https://docs.together.ai/docs/serverless/models.md', parse: (h, id) => parseTogether(h, id) },
  mistral:       { url: 'https://docs.mistral.ai/inference/pricing',         parse: (h, id) => parseMistral(h, id) },
  // One page per model, so `url` is a function of the model id (null when the id cannot be a page name).
  perplexity:    { url: id => /^[a-z0-9][a-z0-9.-]*$/i.test(id) ? `https://docs.perplexity.ai/docs/legacy/sonar/models/${id}.md` : null, parse: (h, id) => parsePerplexity(h, id) },
  // One docs page per model; the slug is the id without its date suffix.
  cohere:        { url: id => cohereSlug(id) ? `https://docs.cohere.com/v2/docs/${cohereSlug(id)}` : null, parse: (h, id) => parseCohere(h, id) }
};

// A provider page (or a hijacked one) must not be able to hang a refresh or
// feed it an unbounded body. Both limits are generous for a real pricing page.
export const PAGE_TIMEOUT_MS = 15000;
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;

// Reads a response body as text but gives up past `maxBytes`, without first
// buffering the whole thing when the runtime can stream it. Fakes in tests may
// have neither `body` nor `headers`, so both are optional.
export async function readTextCapped(resp, maxBytes) {
  const tooLarge = () => Object.assign(new Error(`response larger than ${maxBytes} bytes`), { name: 'ResponseTooLargeError' });
  const declared = Number(resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-length') : 0);
  if (declared > maxBytes) throw tooLarge();
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { try { await reader.cancel(); } catch (e) { /* already closed */ } throw tooLarge(); }
      chunks.push(value);
    }
    const all = new Uint8Array(total);
    let at = 0;
    chunks.forEach(c => { all.set(c, at); at += c.byteLength; });
    return new TextDecoder().decode(all);
  }
  const text = await resp.text();
  if (text.length > maxBytes) throw tooLarge();
  return text;
}

// JSON body with the same cap. A fake with only .json() (older tests) is read directly.
export async function readJsonCapped(resp, maxBytes) {
  if (typeof resp.text !== 'function' && !resp.body) return resp.json();
  return JSON.parse(await readTextCapped(resp, maxBytes));
}

async function loadPage(url, fetchImpl) {
  let last = 'request failed';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
      if (resp.ok) return { ok: true, html: await readTextCapped(resp, MAX_PAGE_BYTES) };
      last = `HTTP ${resp.status}`;
    } catch (e) {
      last = e && e.name === 'ResponseTooLargeError' ? 'page too large' : 'network error or timeout';
    }
    if (attempt === 0) await new Promise(r => setTimeout(r, 1500));
  }
  return { ok: false, reason: `could not read ${url} (${last}); keeping the last verified price` };
}

// Reads every parser-covered, non-`unsupported` row. Each page is fetched
// once however many rows use it. Returns Map<"providerId::modelId", outcome>
// where outcome is the parser's { ok, inputPerM, ... } or { ok:false, reason }.
// Rows of providers with no parser are simply absent from the map.
export async function readPrices({ providers, fetchImpl, now = new Date() }) {
  const out = new Map();
  const pages = new Map();
  for (const p of providers || []) {
    const src = PRICE_SOURCES[p.id];
    if (!src) continue;
    for (const m of p.models || []) {
      if (m.status === 'unsupported') continue;
      const url = typeof src.url === 'function' ? src.url(m.id) : src.url;
      if (!url) { out.set(`${p.id}::${m.id}`, { ...shapeChanged(`the page address for ${m.id}`), source: null }); continue; }
      if (!pages.has(url)) pages.set(url, await loadPage(url, fetchImpl));
      const page = pages.get(url);
      let outcome;
      if (!page.ok) outcome = { ok: false, reason: page.reason };
      else {
        try { outcome = src.parse(page.html, m.id, now); }
        catch (e) { outcome = shapeChanged('the pricing page'); }
      }
      out.set(`${p.id}::${m.id}`, { ...outcome, source: url });
    }
  }
  return out;
}
