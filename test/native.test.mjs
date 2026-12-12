import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCatalog } from '../src/catalog/workspace.mjs';
import { scenarioSpec } from '../src/catalog/validate.mjs';
import { parseStylesheet } from '../src/css/parse.mjs';
import { emitSheet, fileSizes, rewriteLocalReferences } from '../src/css/render.mjs';
import { declarationNames, segments } from '../src/css/scan.mjs';
import { alignRecording, selectorInventory } from '../src/atlas/observations.mjs';
import { makeMatrix, narrowMatrix } from '../src/atlas/matrix.mjs';
import { compareRevisions } from '../src/atlas/revision.mjs';
import { assemblePlan, sceneFrameFiles } from '../src/packaging/plan.mjs';
import { compareRequests, compareWitnesses, frameRuleLoss, releaseDecision } from '../src/packaging/proof.mjs';
import { downloadPlan } from '../src/packaging/delivery.mjs';
import { makeSerialQueue, openArchive } from '../src/service/archive.mjs';

async function sample() {
  const catalog = await openCatalog();
  const version = catalog.version('folio');
  const sheet = version.sheet('exhibits.css');
  const rule = sheet.tree.rules.find(item => item.selector === '.overflow-card');
  const atlas = alignRecording({
    usage: [{ path: sheet.url, start: rule.start, end: rule.end, used: true, frame: 'test-frame' }],
    sheets: [{ path: sheet.url }],
    frames: [{ id: 'test-frame', parentId: null, url: 'http://127.0.0.1/stage/folio/entry-desk' }],
    documents: [{
      frame: 'test-frame',
      url: 'http://127.0.0.1/stage/folio/entry-desk',
      available: true,
      matches: [{ selector: rule.selector, count: 1, nodes: ['entry-card'] }],
      witnesses: [],
    }],
    matches: [{ selector: rule.selector, count: 1, nodes: ['entry-card'] }],
  }, version);
  const run = { version: version.id, sourceHash: version.hash, atlas, scenario: 'entry-desk', id: 'run-sample' };
  return { catalog, version, sheet, rule, run };
}

test('catalog links owned styles and validates scene recipes', async () => {
  const { catalog, version } = await sample();
  const stage = catalog.scenario('gallery-reduced');
  assert.equal(stage.motion, 'reduce');
  assert.equal(version.entries.length, 2);
  assert.equal(version.sheets.length, 4);
  assert.throws(() => scenarioSpec({ ...stage, steps: [stage.steps[0], stage.steps[0]] }), /Duplicate step/);
  assert.throws(() => version.sheet('outside.css'), /Unknown stylesheet/);
  assert.match(version.hash, /^[0-9a-f]{64}$/);
});

test('CSS scanner handles quoted delimiters and nested groups using original offsets', () => {
  const text = '/* map 🗺 */\n@media screen {\n  [data-name="},"] { content: ";}"; --accent: #455; }\n}';
  const tree = parseStylesheet(text, 'map.css');
  const [rule] = tree.rules;
  assert.equal(rule.start, text.indexOf('[data'));
  assert.equal(rule.line, 3);
  assert.deepEqual(rule.context, ['@media screen']);
  assert.deepEqual(rule.properties, ['content', '--accent']);
  assert.deepEqual(segments(':is(.a,.b), [x="a,b"]', ','), [':is(.a,.b)', '[x="a,b"]']);
  assert.deepEqual(declarationNames('/* contrast */ Color: navy;'), ['color']);
  assert.throws(() => parseStylesheet('.x { color: olive;', 'bad.css'), SyntaxError);
});

test('emission preserves containing conditions and resolves owned relative URLs', () => {
  const text = '@import "./labels.css";\n@media screen { .a { color: red; } .b { color: black; } }';
  const tree = parseStylesheet(text, 'main.css');
  const css = emitSheet({ tree, text }, new Set(['main.css:0', 'main.css:1.1']));
  assert.match(css, /@media screen/);
  assert.match(css, /\.b/);
  assert.doesNotMatch(css, /\.a/);
  assert.match(rewriteLocalReferences(css, '/styles/v/main.css'), /"\/styles\/v\/labels.css"/);
  assert.equal(fileSizes('é').bytes, 2);
});

test('alignment uses owned source range and separates terminal matches', async () => {
  const { version, rule, run } = await sample();
  assert.ok(selectorInventory(version).includes(rule.selector));
  const row = run.atlas.observations.find(value => value.id === rule.id);
  assert.deepEqual(row.frames, ['test-frame']);
  assert.equal(row.matches, 1);
  assert.equal(run.atlas.evidence.groups['used-and-matched'], 1);
  assert.equal(run.atlas.summary.usedRules, 1);
});

test('matrix filters scoped rule evidence and checks source identity', async () => {
  const { rule, version, run } = await sample();
  const matrix = makeMatrix(version, [run]);
  const scoped = narrowMatrix(matrix, { term: 'overflow', use: 'single' });
  assert.deepEqual(scoped.rows.map(row => row.id), [rule.id]);
  assert.equal(matrix.perScenario[0].uniqueBytes, rule.bytes);
  assert.throws(() => makeMatrix(version, [{ ...run, sourceHash: 'old' }]), /single source/);
});

test('a source revision review records text changes and preserves evidence references', async () => {
  const { catalog, version, run } = await sample();
  const after = catalog.version('revised');
  const review = compareRevisions(version, after, [run], []);
  assert.deepEqual(review.before.runs, [run.id]);
  assert.ok(review.counts.edited > 0);
  assert.ok(review.rows.some(row => row.status === 'removed' && row.before.label === '.overflow-card'));
});

test('split plan files carry their own digest, reserve is excluded from installation', async () => {
  const { rule, version, run } = await sample();
  const plan = assemblePlan({ version, runs: [run], pins: [rule.id], budget: 2000 });
  plan.id = 'plan-test';
  assert.ok(plan.files.some(file => file.target === 'reserve'));
  assert.equal(plan.allocations.find(row => row.id === rule.id).reason, 'retained-by-editor');
  assert.equal(plan.deliveries[0].files.some(name => name.includes('reserve')), false);
  assert.equal(plan.files[0].sha256.length, 64);
  const archive = downloadPlan(plan, version);
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.ok(archive.includes(Buffer.from('manifest.json')));
  assert.ok(archive.includes(Buffer.from('css/' + plan.files[0].name)));
});

test('proof compares stored style and layout witnesses and release consumes the result', () => {
  const witness = { mark: 'p', text: 'Panel', styles: { color: 'green' }, box: { width: 300 } };
  const modified = { ...witness, styles: { color: 'orange' } };
  assert.equal(compareWitnesses([witness], [modified])[0].field, 'color');
  const plan = { id: 'plan-test', deliveries: [{ scenario: 'gallery', withinBudget: true }] };
  assert.equal(releaseDecision(plan, null).eligible, false);
  assert.equal(releaseDecision(plan, { id: 'proof-test', rows: [{ scenario: 'gallery', pass: true }] }).eligible, true);
});

test('frame rule usage is attributed to the subpage document, never the main window', async () => {
  const catalog = await openCatalog();
  const version = catalog.version('folio');
  const mounted = version.sheet('mounted.css');
  const legendRule = mounted.tree.rules.find(item => item.selector === '.legend-ink');
  const rootRule = mounted.tree.rules.find(item => item.selector === ':root');
  const topFrame = 'top-frame';
  const subFrame = 'legend-frame-id';
  const recording = {
    usage: [
      { path: mounted.url, start: legendRule.start, end: legendRule.end, used: true, frame: subFrame },
      { path: mounted.url, start: rootRule.start, end: rootRule.end, used: true, frame: subFrame },
    ],
    sheets: [{ path: mounted.url, frame: subFrame }],
    frames: [
      { id: topFrame, parentId: null, url: 'http://127.0.0.1/stage/folio/gallery-guide' },
      { id: subFrame, parentId: topFrame, url: 'http://127.0.0.1/stage/folio/legend-frame' },
    ],
    documents: [
      {
        frame: topFrame,
        url: 'http://127.0.0.1/stage/folio/gallery-guide',
        available: true,
        matches: [
          { selector: '.legend-ink', count: 0, nodes: [] },
          { selector: ':root', count: 1, nodes: ['html'] },
        ],
        witnesses: [],
      },
      {
        frame: subFrame,
        url: 'http://127.0.0.1/stage/folio/legend-frame',
        available: true,
        matches: [
          { selector: '.legend-ink', count: 1, nodes: ['mounted-ink'] },
          { selector: ':root', count: 1, nodes: ['html'] },
        ],
        witnesses: [],
      },
    ],
    matches: [],
  };
  const atlas = alignRecording(recording, version);
  const legend = atlas.observations.find(row => row.id === legendRule.id);
  assert.equal(legend.used, true);
  assert.equal(legend.matches, 1);
  assert.deepEqual(legend.frameDocuments.map(row => row.url), ['http://127.0.0.1/stage/folio/legend-frame']);
  assert.deepEqual(legend.frameDocuments[0].nodes, ['mounted-ink']);
  const root = atlas.observations.find(row => row.id === rootRule.id);
  assert.deepEqual(root.frameDocuments.map(row => row.url), ['http://127.0.0.1/stage/folio/legend-frame']);
  assert.equal(atlas.documents.length, 2);
  assert.deepEqual(atlas.documents.find(row => row.frame === subFrame).marks, []);
});

test('frame stylesheets generate scene subpage files kept out of the main delivery', async () => {
  const catalog = await openCatalog();
  const version = catalog.version('folio');
  const mounted = version.sheet('mounted.css');
  const topFrame = 'top-frame';
  const subFrame = 'legend-frame-id';
  const recording = {
    usage: mounted.tree.rules.map(rule => ({
      path: mounted.url, start: rule.start, end: rule.end, used: true, frame: subFrame,
    })),
    sheets: [{ path: mounted.url, frame: subFrame }],
    frames: [
      { id: topFrame, parentId: null, url: 'http://127.0.0.1/stage/folio/gallery-guide' },
      { id: subFrame, parentId: topFrame, url: 'http://127.0.0.1/stage/folio/legend-frame' },
    ],
    documents: [
      { frame: topFrame, url: 'http://127.0.0.1/stage/folio/gallery-guide', available: true, matches: [], witnesses: [] },
      {
        frame: subFrame,
        url: 'http://127.0.0.1/stage/folio/legend-frame',
        available: true,
        matches: mounted.tree.rules.filter(rule => rule.selector).map(rule => ({
          selector: rule.selector, count: 1, nodes: ['mounted-ink'],
        })),
        witnesses: [],
      },
    ],
    matches: [],
  };
  const atlas = alignRecording(recording, version);
  const run = {
    version: version.id, sourceHash: version.hash, atlas,
    scenario: 'gallery-guide', id: 'run-frame',
  };
  const plan = assemblePlan({ version, runs: [run], pins: [], budget: 4000 });
  const frameFiles = plan.files.filter(file => file.sourceKind === 'frame');
  assert.equal(frameFiles.length, 1);
  assert.equal(frameFiles[0].name, 'mounted--gallery-guide.css');
  assert.equal(frameFiles[0].target, 'gallery-guide');
  const delivery = plan.deliveries.find(row => row.scenario === 'gallery-guide');
  assert.ok(!delivery.files.some(name => name.startsWith('mounted--')));
  assert.deepEqual(sceneFrameFiles(plan, 'gallery-guide'), ['mounted--gallery-guide.css']);
  assert.deepEqual(sceneFrameFiles(plan, 'entry-desk'), []);
});

test('proof flags a subpage that keeps the embedded stylesheet while the main window is intact', () => {
  const plan = {
    id: 'plan-proof',
    deliveries: [{ scenario: 'gallery-guide', files: ['exhibits--gallery-guide.css'], withinBudget: true }],
  };
  const frames = [
    { id: 'top-a', parentId: null },
    { id: 'sub-a', parentId: 'top-a' },
  ];
  const original = {
    frames,
    usage: [{ frame: 'sub-a', used: true, path: '/styles/folio/mounted.css' }],
    documents: [
      { frame: 'top-a', url: 'http://x/stage/folio/gallery-guide', available: true, matches: [], witnesses: [] },
      {
        frame: 'sub-a', url: 'http://x/stage/folio/legend-frame', available: true,
        matches: [{ selector: '.legend-ink', count: 1, nodes: ['mounted-ink'], unsupported: false }],
        witnesses: [],
      },
    ],
    requests: [],
  };
  const combined = {
    frames: [
      { id: 'top-b', parentId: null },
      { id: 'sub-b', parentId: 'top-b' },
    ],
    documents: [
      { frame: 'top-b', url: 'http://x/stage/folio/gallery-guide?plan=plan-proof', available: true, matches: [], witnesses: [] },
      { frame: 'sub-b', url: 'http://x/stage/folio/legend-frame', available: true, matches: [], witnesses: [] },
    ],
    requests: [
      { type: 'Stylesheet', path: '/bundle/plan-proof/exhibits--gallery-guide.css', status: 200, frame: 'top-b' },
      { type: 'Stylesheet', path: '/styles/folio/mounted.css', status: 200, frame: 'sub-b' },
    ],
  };
  const lost = frameRuleLoss(plan, original, combined, ['mounted--gallery-guide.css']);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].document, '/stage/folio/legend-frame');
  assert.equal(lost[0].legacyEmbedded, true);
  assert.deepEqual(lost[0].expected, ['/bundle/plan-proof/mounted--gallery-guide.css']);
  const requestCheck = compareRequests(
    plan, plan.deliveries[0], combined.requests, ['mounted--gallery-guide.css'],
  );
  assert.deepEqual(requestCheck.missing, ['/bundle/plan-proof/mounted--gallery-guide.css']);
});

test('archive keeps independent records and serial queue survives rejected jobs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'css-atlas-unit-'));
  try {
    const archive = openArchive(directory);
    assert.deepEqual(await archive.gather('runs'), []);
    const entries = await Promise.all([archive.save('runs', { number: 1 }), archive.save('runs', { number: 2 })]);
    assert.notEqual(entries[0].id, entries[1].id);
    assert.equal((await openArchive(directory).get('runs', entries[0].id)).number, 1);
    const queue = makeSerialQueue();
    const order = [];
    const broken = queue.enter(() => { order.push(1); throw new Error('sample'); });
    const next = queue.enter(() => { order.push(2); return 'open'; });
    await assert.rejects(broken, /sample/);
    assert.equal(await next, 'open');
    assert.deepEqual(order, [1, 2]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
