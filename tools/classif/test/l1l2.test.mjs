import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { krippendorffAlpha, majority, stopDecision } from '../l2/agreement.mjs';
import { buildPrompt, itemValidity, locateQuote, parseAnswers, toExtraction } from '../l2/annotation.mjs';
import { compareCodebook } from '../l1/profile.mjs';
import { bestExcerpt, sourceUrlOf } from '../l2/scrape.mjs';
import { vibeConfig, vibeHome } from '../lib/vibe-home.mjs';
import { makeLots } from '../l2/run.mjs';

const near = (a, b, e = 1e-4) => assert.ok(Math.abs(a - b) < e, `${a} !~ ${b}`);

test('Krippendorff alpha (nominal, missing values) and majority', () => {
  near(krippendorffAlpha([['a', 'a'], ['b', 'b'], ['a', 'b']]), 1 - 2 / 3.6);
  assert.equal(krippendorffAlpha([['a', 'a', 'a'], ['b', 'b', null]]), 1);
  assert.equal(krippendorffAlpha([['a', null, null]]), null);
  assert.deepEqual(majority(['x', 'x', null]), { value: 'x', count: 2, of: 2 });
  assert.equal(majority(['x', 'y', 'z']), null);
  assert.equal(majority(['x', null, null]), null);
});

test('stop rule v3: α never stops alone, <2 % of valid re-annotated votes + classified + amend traced, cap at pass 5', () => {
  // α thresholds alone never stop the phase (they are reported only).
  assert.equal(stopDecision({ changedShare: 0.5, pass: 2, residualsClassified: true, hasAmend: true }).stop, false);
  // < 2 % changed but residuals lack a cause class: continue (map first).
  assert.equal(stopDecision({ changedShare: 0.01, pass: 2, residualsClassified: false, hasAmend: true }).stop, false);
  // < 2 % changed and every residual classified but no amendment traced: continue (§7).
  assert.equal(stopDecision({ changedShare: 0.01, pass: 3, residualsClassified: true, hasAmend: false }).stop, false);
  // < 2 % changed, classified, amendment traced: stop.
  assert.equal(stopDecision({ changedShare: 0.01, pass: 3, residualsClassified: true, hasAmend: true }).stop, true);
  // Null share (no re-annotation): continue.
  assert.equal(stopDecision({ changedShare: null, pass: 3, residualsClassified: true, hasAmend: true }).stop, false);
  // Cap at pass 5 (chain loops 1–5).
  assert.equal(stopDecision({ changedShare: 0.5, pass: 4, residualsClassified: false, hasAmend: true }).stop, false);
  assert.equal(stopDecision({ changedShare: 0.5, pass: 5, residualsClassified: false, hasAmend: true }).stop, true);
  // §7b: fallback definition-gap residuals are not classified — they block the stop.
  assert.equal(stopDecision({ changedShare: 0.01, pass: 3, residualsClassified: true, hasAmend: true, fallbackToDefinitionGap: 2 }).stop, false);
  assert.match(stopDecision({ changedShare: 0.01, pass: 3, residualsClassified: true, hasAmend: true, fallbackToDefinitionGap: 2 }).why, /fallback/);
  // At the 4-pass cap they are reported as such instead of blocking.
  const capped = stopDecision({ changedShare: 0.01, pass: 5, residualsClassified: true, hasAmend: true, fallbackToDefinitionGap: 2 });
  assert.equal(capped.stop, true);
  assert.match(capped.why, /fallback/);
});

test('codebook comparison detects missing, unexpected and duplicates', () => {
  const a = [{ code: 'P-DENSITE', verdict: 'pertinent' }];
  assert.ok(compareCodebook(a, a).equal);
  assert.ok(!compareCodebook(a, [{ code: 'P-DENSITE', verdict: 'a_surveiller' }]).equal);
  assert.ok(!compareCodebook(a, [...a, ...a]).equal);
});

const codes = new Map([['S-PLANIFIE', 'a_surveiller'], ['P-DENSITE', 'pertinent']]);
const items = [
  { itemId: 'dev-sig-a', kind: 'signal', anchor: { type: 'DesignationEvent', id: 'event-x-a', citySlug: 'ville-b' }, input: 'Avis de motion du règlement 1-2 afin de permettre six logements.' },
  { itemId: 'dev-pv-b', kind: 'pv', anchor: { type: 'Source', id: 'source-x-b', citySlug: 'ville-a' }, input: 'page un\fpage deux : adoption du règlement 3-4 afin d’augmenter la densité.' },
];

test('quote location gives the page after form feeds and tolerates typography', () => {
  assert.deepEqual(locateQuote(items[1].input, "adoption du règlement 3-4 afin d'augmenter"), { found: true, page: 2 });
  assert.equal(locateQuote(items[0].input, 'texte absent du document source').found, false);
});

test('compact answers become an Engram extraction with the four profile relations', () => {
  const pairs = parseAnswers('```json\n{"annotations":[{"item_id":"dev-sig-a","code":"S-PLANIFIE","ambiguous":false,"ambiguity_cause":null,"quote":"afin de permettre six logements","reason":"r"}]}\n```', items);
  assert.equal(pairs[1].answer, null);
  const ex = toExtraction({ annotator: 'x', pass: 1, guideVersion: 'G0', pairs, codes });
  assert.deepEqual(ex.edges.map((e) => e.relation).sort(), ['cites', 'has_verdict', 'justified_by', 'targets']);
  assert.ok(ex.nodes.every((n) => n.id && n.label && n.file_type && n.source_file));
  const reg = ex.nodes.find((n) => n.node_type === 'ReasonCode');
  assert.equal(reg.registry_record_id, 'S-PLANIFIE');
  const v = itemValidity(ex, { valid: true, issues: [] }, pairs, codes);
  assert.deepEqual(v.map((x) => x.valid), [true, false]);
  const bad = parseAnswers('{"annotations":[{"item_id":"dev-sig-a","code":"P-NOPE","quote":"x"}]}', items);
  assert.deepEqual(itemValidity(toExtraction({ annotator: 'x', pass: 1, guideVersion: 'G0', pairs: bad, codes }), { issues: [] }, bad, codes)[0].issues, ['unknown_registry_record_ref']);
});

test('prompt carries the Engram profile prompt, the pack and every item; reconcile adds context', () => {
  const pack = { criteria: 'C', definitions: 'D', guide: 'G', guideVersion: 'G0' };
  const p = buildPrompt({ profilePrompt: '# Engram Ontology Dataprep Extraction Prompt', pack, items });
  assert.ok(p.startsWith('# Engram Ontology Dataprep Extraction Prompt'));
  assert.ok(p.includes('item_id: dev-sig-a') && p.includes('item_id: dev-pv-b'));
  const r = buildPrompt({ profilePrompt: 'E', pack, items: [items[0]], mode: 'reconcile', context: new Map([['dev-sig-a', 'CTX-A']]) });
  assert.ok(r.includes('## Reconciliation') && r.includes('CTX-A'));
});

test('lots: signals grouped by city in tens, one PV per lot', () => {
  const many = Array.from({ length: 23 }, (_, i) => ({ itemId: `s${String(i).padStart(2, '0')}`, kind: 'signal', anchor: { citySlug: `c${i % 3}` } }));
  const lots = makeLots([...many, { itemId: 'p1', kind: 'pv', anchor: {} }]);
  assert.deepEqual(lots.map((l) => l.items.length), [10, 10, 3, 1]);
  assert.equal(lots[3].lotId, 'p-p1');
});

test('scrape helpers: source URL lookup and best-matching pages', () => {
  assert.equal(sourceUrlOf({ props: { refs: [{ sourceUrl: 'https://x.invalid/a.pdf' }] } }), 'https://x.invalid/a.pdf');
  assert.equal(sourceUrlOf({ props: {} }), null);
  const ex = bestExcerpt('rien\fle règlement 1234-5 permet six logements\fautre chose', 'règlement 1234-5 logements');
  assert.ok(ex.startsWith('[page 2]'));
});

test('per-effort vibe config drops MCP servers and sets the thinking level', () => {
  const base = 'active_model = "x"\n[[providers]]\nname = "mistral"\n\n[[mcp_servers]]\nname = "h2a"\n';
  const c = vibeConfig(base, 'low');
  assert.ok(!c.includes('mcp_servers'));
  assert.ok(c.includes('active_model = ""'));
  assert.equal((c.match(/thinking = "low"/g) ?? []).length, 6);
});

test('vibe config carries the effort-low flash and mistral-5 aliases with no invented price', () => {
  const c = vibeConfig('active_model = "x"\n', 'low');
  for (const [model, alias] of [
    ['zai-glm-5-3-flash', 'glm-5-3-flash-classif'],
    ['deepseek-v4-1-flash-1017', 'deepseek-4-1-flash-classif'],
    ['mistral-5-flash', 'mistral-5-flash-classif'],
    ['mistral-5-nano', 'mistral-5-nano-classif'],
  ]) {
    const start = c.indexOf(`name = "${model}"`);
    assert.ok(start >= 0, `${model} alias block present`);
    const next = c.indexOf('\n[[models]]', start);
    const block = next >= 0 ? c.slice(start, next) : c.slice(start);
    assert.ok(block.includes(`alias = "${alias}"`), `${model} alias named`);
    assert.ok(block.includes('thinking = "low"'), `${model} alias follows the level`);
    assert.ok(!block.includes('_price'), `${model} price left at 0 (unknown)`);
  }
});

test('seat catalogue exposes mistral-5-flash and mistral-5-nano on the vibe route', async () => {
  const { ROUTES } = await import('../run-seat.mjs');
  for (const [label, alias, family] of [
    ['mistral-5-flash', 'mistral-5-flash-classif', 'Mistral 5 Flash'],
    ['mistral-5-nano', 'mistral-5-nano-classif', 'Mistral 5 Nano'],
  ]) {
    const r = ROUTES[label];
    assert.ok(r, `${label} present in ROUTES`);
    assert.equal(r.family, family);
    assert.equal(r.model, alias);
    assert.equal(r.effort, 'low');
    assert.ok(r.route.includes(`VIBE_ACTIVE_MODEL=${alias}`), `${label} route names its alias`);
    assert.ok(r.route.includes('VIBE_HOME=<classif>/vibe/low'), `${label} route uses low VIBE_HOME`);
  }
});

test('vibeHome refreshes an existing config.toml missing newly added aliases', () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'vibe-home-refresh-'));
  try {
    const src = path.join(tmpRoot, 'src.toml');
    writeFileSync(src, 'active_model = "x"\n[[providers]]\nname = "mistral"\n\n[[mcp_servers]]\nname = "h2a"\n', { mode: 0o600 });
    const staleDir = path.join(tmpRoot, 'vibe', 'low');
    mkdirSync(staleDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(staleDir, 'config.toml'), 'active_model = ""\nalias = "glm-5-3-classif"\n', { mode: 0o600 });
    const dir = vibeHome(tmpRoot, 'low', { source: src });
    const refreshed = readFileSync(path.join(dir, 'config.toml'), 'utf8');
    assert.ok(refreshed.includes('alias = "mistral-5-flash-classif"'));
    assert.ok(refreshed.includes('alias = "mistral-5-nano-classif"'));
    assert.ok(!refreshed.includes('mcp_servers'));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('looksLikeAuthFailure detects locked Vibe system keyring without flagging code 0', async () => {
  const { looksLikeAuthFailure } = await import('../run-seat.mjs');
  const msg = "Can't read MISTRAL_API_KEY from the system keyring for mistral provider (Failed to unlock the collection!).";
  assert.equal(looksLikeAuthFailure(1, msg), true);
  assert.equal(looksLikeAuthFailure(0, msg), false);
  assert.equal(looksLikeAuthFailure(3, 'turn_limit'), false);
});

test('quota denials are detected with their reset delay', async () => {
  const { quotaWaitMs } = await import('../l2/run.mjs');
  assert.equal(quotaWaitMs({ code: 1, error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 10m57s.' }), (10 * 60 + 57) * 1000 + 30000);
  assert.equal(quotaWaitMs({ code: 0, text: '{"annotations":[]}' }), null);
  assert.equal(quotaWaitMs({ code: 1, error: 'invalid model selection' }), null);
});

test('L3: PV act agreement needs two annotators citing the same passage', async () => {
  const { quotesOverlap, actMatched } = await import('../l3/reference.mjs');
  assert.ok(quotesOverlap('adoption du règlement 3-4 afin d’augmenter la densité', 'règlement 3-4 afin d’augmenter la densité résidentielle'));
  assert.ok(!quotesOverlap('levée de la séance', 'adoption du règlement de zonage'));
  const item = { input: 'page un\fpage deux : adoption du règlement 3-4 afin d’augmenter la densité.' };
  const v = (quote) => ({ valid: true, quote });
  assert.ok(actMatched(item, [v('adoption du règlement 3-4 afin d’augmenter'), v('règlement 3-4 afin d’augmenter la densité'), null]));
  assert.ok(!actMatched(item, [v('adoption du règlement 3-4 afin d’augmenter'), v('page un'), null]));
});
