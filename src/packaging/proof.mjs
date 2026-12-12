import { selectorInventory } from '../atlas/observations.mjs';
import { captureScene } from '../recorder/capture.mjs';
import { withBrowser } from '../recorder/chromium.mjs';
import { styleRequests } from '../recorder/network.mjs';
import { sceneDelivery, sceneFrameFiles } from './plan.mjs';

export function documentPath(version, scenario, plan = null) {
  const path = '/stage/' + version + '/' + scenario;
  return plan === null ? path : path + '?plan=' + encodeURIComponent(plan);
}

function addChange(changes, mark, field, original, combined) {
  if (original !== combined) {
    changes.push({ mark, field, original, combined });
  }
}

export function compareWitnesses(original, combined) {
  const changes = [];
  const byMark = new Map(combined.map(row => [row.mark, row]));
  for (const source of original) {
    const match = byMark.get(source.mark);
    byMark.delete(source.mark);
    if (!match) {
      changes.push({ mark: source.mark, field: 'presence', original: true, combined: false });
      continue;
    }
    addChange(changes, source.mark, 'text', source.text, match.text);
    for (const field of Object.keys(source.styles)) {
      addChange(changes, source.mark, field, source.styles[field], match.styles[field]);
    }
    for (const field of Object.keys(source.box)) {
      addChange(changes, source.mark, field, source.box[field], match.box[field]);
    }
  }
  for (const mark of byMark.keys()) {
    changes.push({ mark, field: 'presence', original: false, combined: true });
  }
  return changes;
}

function documentPathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function compareDocumentWitnesses(originalDocuments, combinedDocuments) {
  const changes = [];
  const indexByPath = new Map(
    combinedDocuments.map(document => [documentPathOf(document.url), document]),
  );
  for (const source of originalDocuments) {
    const path = documentPathOf(source.url);
    const candidate = indexByPath.get(path);
    changes.push(...compareWitnesses(source.witnesses, candidate?.witnesses ?? [])
      .map(change => ({ ...change, document: path, url: source.url })));
  }
  return changes;
}

export function compareRequests(plan, delivery, requests, frameFiles = []) {
  const missing = [];
  const errors = [];
  const actual = styleRequests(requests);
  const paths = new Set(actual.filter(row => row.status === 200).map(row => row.path));
  for (const name of [...delivery.files, ...frameFiles]) {
    const path = '/bundle/' + plan.id + '/' + name;
    if (!paths.has(path)) missing.push(path);
  }
  for (const request of actual) {
    if (request.status !== 200 || request.error) {
      errors.push(request);
    }
  }
  return { missing, errors, actual };
}

export function frameRuleLoss(plan, original, combined, expectedFrameFiles) {
  const usedFrameIds = new Set(original.usage.filter(range => range.used).map(range => range.frame));
  const topFrame = original.frames.find(frame => frame.parentId === null)?.id;
  const expectedDocuments = original.documents
    .filter(document => document.available
      && document.frame !== topFrame
      && usedFrameIds.has(document.frame)
      && document.matches.some(row => !row.unsupported && row.count > 0))
    .map(document => documentPathOf(document.url));
  const combinedTopFrame = combined.frames.find(frame => frame.parentId === null)?.id;
  const framePathById = new Map(
    combined.documents
      .filter(document => document.frame !== combinedTopFrame)
      .map(document => [document.frame, documentPathOf(document.url)]),
  );
  const expectedBundlePaths = new Set(
    expectedFrameFiles.map(name => '/bundle/' + plan.id + '/' + name),
  );
  const requestsByDocument = new Map();
  for (const request of combined.requests) {
    if (request.type !== 'Stylesheet') continue;
    const documentPath = framePathById.get(request.frame);
    if (documentPath === undefined) continue;
    const list = requestsByDocument.get(documentPath) ?? [];
    list.push(request);
    requestsByDocument.set(documentPath, list);
  }
  const lost = [];
  for (const documentPath of expectedDocuments) {
    const delivered = (requestsByDocument.get(documentPath) ?? []).map(request => request.path);
    const deliveredSet = new Set(delivered);
    const missing = [...expectedBundlePaths].filter(path => !deliveredSet.has(path));
    const legacyEmbedded = delivered.some(path => path.startsWith('/styles/'));
    if (missing.length || legacyEmbedded) {
      lost.push({
        document: documentPath,
        expected: [...expectedBundlePaths],
        actual: delivered,
        missing,
        legacyEmbedded,
      });
    }
  }
  return lost;
}

function viewRecording(result) {
  return {
    facts: result.facts,
    engine: result.engine,
    timeline: result.timeline,
    frames: result.frames,
    documents: result.documents,
    witnesses: result.witnesses,
    requests: styleRequests(result.requests),
    styleTransferBytes: result.styleTransferBytes,
    stylesheetTransport: result.stylesheetTransport,
  };
}

export async function verifyPlan({ catalog, plan, origin, selected }) {
  const version = catalog.version(plan.source.version);
  const selectors = selectorInventory(version);
  const scenarios = selected ? [selected] : plan.scenarios;
  return withBrowser(async browser => {
    const rows = [];
    for (const name of scenarios) {
      const delivery = sceneDelivery(plan, name);
      const frameFiles = sceneFrameFiles(plan, name);
      const scenario = catalog.scenario(name);
      const settings = { origin, scenario, selectors };
      const original = await captureScene(browser, {
        ...settings,
        target: documentPath(version.id, name),
      });
      const combined = await captureScene(browser, {
        ...settings,
        target: documentPath(version.id, name, plan.id),
      });
      const changes = compareDocumentWitnesses(original.documents, combined.documents);
      const requests = compareRequests(plan, delivery, combined.requests, frameFiles);
      const lostFrameRules = frameRuleLoss(plan, original, combined, frameFiles);
      const pass = changes.length === 0
        && requests.missing.length === 0
        && requests.errors.length === 0
        && lostFrameRules.length === 0;
      rows.push({
        scenario: name,
        pass,
        changes,
        requests,
        lostFrameRules,
        original: viewRecording(original),
        combined: viewRecording(combined),
      });
    }
    return {
      plan: plan.id,
      source: plan.source,
      rows,
      pass: rows.length > 0 && rows.every(row => row.pass),
      tested: scenarios.length,
      total: plan.scenarios.length,
    };
  });
}

export function releaseDecision(plan, proof) {
  const missing = plan.deliveries.filter(delivery => !proof?.rows.some(row => row.scenario === delivery.scenario));
  const problems = [];
  for (const delivery of missing) {
    problems.push({ scenario: delivery.scenario, reason: 'not-proofed' });
  }
  for (const row of proof?.rows ?? []) {
    if (!row.pass) problems.push({ scenario: row.scenario, reason: 'proof-differs' });
  }
  for (const delivery of plan.deliveries) {
    if (!delivery.withinBudget) problems.push({ scenario: delivery.scenario, reason: 'over-budget' });
  }
  return {
    eligible: problems.length === 0,
    plan: plan.id,
    proof: proof?.id ?? null,
    problems,
  };
}
