'use strict';

/**
 * Pure metrics engine for location-based barcode audits.
 * No database dependencies so every rule is fast and directly unit-testable.
 */

function round3(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function normalizeBarcode(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

function normalizeId(value) {
  return value == null ? '' : String(value);
}

/**
 * Compute capped audit percentage:
 *   sum(min(scannedQty, expectedQty)) / sum(expectedQty) * 100
 * Overages on one SKU never mask missing units on another.
 */
function calculateCappedAuditPct(rows) {
  let expectedUnits = 0;
  let matchedUnits = 0;
  let scannedUnits = 0;
  for (const row of rows) {
    const expected = Math.max(0, Number(row.expectedQty) || 0);
    const scanned = Math.max(0, Number(row.scannedQty) || 0);
    expectedUnits += expected;
    scannedUnits += scanned;
    matchedUnits += Math.min(scanned, expected);
  }
  if (expectedUnits === 0) {
    return scannedUnits === 0 ? 100 : 0;
  }
  return round2((matchedUnits / expectedUnits) * 100);
}

/**
 * Compute full audit metrics both overall and rolled up per tree node.
 *
 * @param {Object} input
 * @param {Array<Object>} input.nodes       Locations in scope ({ _id, name, nodeType, barcode, parentId, path, isSealedContainer })
 * @param {Array<Object>} input.snapshots   Frozen expected baseline ({ nodeId, productId, productBarcode, productName, unitCost, expectedQty })
 * @param {Array<Object>} input.scans       Recorded scans ({ nodeId, barcode, productId, qty, scanMode, sourceNodeId })
 * @param {Object} [input.productLookup]    Optional map of normalized barcode -> { productId, productName, unitCost }
 */
function computeAuditMetrics({ nodes = [], snapshots = [], scans = [], productLookup = {} } = {}) {
  const nodeMap = new Map();
  for (const node of nodes) {
    const id = normalizeId(node._id || node.id);
    if (!id) continue;
    nodeMap.set(id, {
      id,
      parentId: node.parentId ? normalizeId(node.parentId) : null,
      name: String(node.name || ''),
      nodeType: String(node.nodeType || 'Custom'),
      barcode: String(node.barcode || ''),
      path: String(node.path || `/${id}/`),
      isSealedContainer: !!node.isSealedContainer,
    });
  }

  // Key: `${nodeId}::${normalizedBarcode}`
  const lineMap = new Map();
  const ensureLine = (nodeId, barcode, defaults = {}) => {
    const nId = normalizeId(nodeId);
    const normCode = normalizeBarcode(barcode);
    const key = `${nId}::${normCode}`;
    if (!lineMap.has(key)) {
      const node = nodeMap.get(nId);
      lineMap.set(key, {
        key,
        nodeId: nId,
        nodeName: node ? node.name : defaults.nodeName || '',
        nodeBarcode: node ? node.barcode : defaults.nodeBarcode || '',
        nodePath: node ? node.path : defaults.nodePath || (nId ? `/${nId}/` : ''),
        productId: defaults.productId ? normalizeId(defaults.productId) : null,
        productBarcode: normCode,
        productName: defaults.productName || normCode,
        unitCost: Number(defaults.unitCost) || 0,
        expectedQty: 0,
        scannedQty: 0,
      });
    }
    return lineMap.get(key);
  };

  for (const snap of snapshots) {
    const line = ensureLine(snap.nodeId, snap.productBarcode, {
      nodeName: snap.nodeName,
      nodeBarcode: snap.nodeBarcode,
      nodePath: snap.nodePath,
      productId: snap.productId,
      productName: snap.productName,
      unitCost: snap.unitCost,
    });
    line.expectedQty = round3(line.expectedQty + (Number(snap.expectedQty) || 0));
    if (snap.unitCost != null && Number(snap.unitCost) >= 0) {
      line.unitCost = Number(snap.unitCost) || 0;
    }
  }

  const unknownMap = new Map();
  for (const scan of scans) {
    if (!scan || scan.scanMode === 'node_switch') continue;
    const normCode = normalizeBarcode(scan.barcode);
    const qty = Number(scan.qty);
    if (!normCode || !Number.isFinite(qty) || qty <= 0) continue;

    if (scan.scanMode === 'unknown') {
      const node = nodeMap.get(normalizeId(scan.nodeId));
      const existing = unknownMap.get(normCode) || {
        barcode: normCode,
        scannedQty: 0,
        scanCount: 0,
        lastNodeId: null,
        lastNodeName: '',
        lastNodeBarcode: '',
      };
      existing.scannedQty = round3(existing.scannedQty + qty);
      existing.scanCount += 1;
      existing.lastNodeId = scan.nodeId ? normalizeId(scan.nodeId) : existing.lastNodeId;
      existing.lastNodeName = node ? node.name : existing.lastNodeName;
      existing.lastNodeBarcode = node ? node.barcode : existing.lastNodeBarcode;
      unknownMap.set(normCode, existing);
      continue;
    }

    const meta = productLookup[normCode] || {};
    const line = ensureLine(scan.nodeId, normCode, {
      productId: scan.productId || meta.productId || null,
      productName: scan.productName || meta.productName || normCode,
      unitCost: meta.unitCost || 0,
    });
    line.scannedQty = round3(line.scannedQty + qty);
  }

  // Enrich each line with derived variance fields
  const items = [];
  const missing = [];
  const overages = [];
  const exactMatches = [];

  for (const line of lineMap.values()) {
    const matchedQty = round3(Math.min(line.scannedQty, line.expectedQty));
    const remainingQty = round3(Math.max(0, line.expectedQty - line.scannedQty));
    const varianceQty = round3(line.scannedQty - line.expectedQty);
    const missingQty = remainingQty;
    const overageQty = round3(Math.max(0, line.scannedQty - line.expectedQty));
    const missingValue = round2(missingQty * line.unitCost);
    const status = varianceQty === 0 ? 'match' : varianceQty < 0 ? 'missing' : 'overage';

    const enriched = {
      ...line,
      matchedQty,
      remainingQty,
      varianceQty,
      missingQty,
      overageQty,
      missingValue,
      status,
    };
    items.push(enriched);
    if (status === 'missing') missing.push(enriched);
    else if (status === 'overage') overages.push(enriched);
    else exactMatches.push(enriched);
  }

  // Cross-node Misplaced detection: pair shortfall node -> surplus node for same productBarcode
  const shortfallsByBarcode = new Map();
  const surplusesByBarcode = new Map();
  for (const item of items) {
    if (item.missingQty > 0) {
      if (!shortfallsByBarcode.has(item.productBarcode))
        shortfallsByBarcode.set(item.productBarcode, []);
      shortfallsByBarcode.get(item.productBarcode).push({ item, remaining: item.missingQty });
    }
    if (item.overageQty > 0) {
      if (!surplusesByBarcode.has(item.productBarcode))
        surplusesByBarcode.set(item.productBarcode, []);
      surplusesByBarcode.get(item.productBarcode).push({ item, remaining: item.overageQty });
    }
  }

  const misplaced = [];
  for (const [barcode, shortfalls] of shortfallsByBarcode.entries()) {
    const surpluses = surplusesByBarcode.get(barcode);
    if (!surpluses || !surpluses.length) continue;

    // Deterministic ordering by nodePath then nodeId
    shortfalls.sort(
      (a, b) =>
        a.item.nodePath.localeCompare(b.item.nodePath) || a.item.nodeId.localeCompare(b.item.nodeId)
    );
    surpluses.sort(
      (a, b) =>
        a.item.nodePath.localeCompare(b.item.nodePath) || a.item.nodeId.localeCompare(b.item.nodeId)
    );

    let sIdx = 0;
    let oIdx = 0;
    while (sIdx < shortfalls.length && oIdx < surpluses.length) {
      const sf = shortfalls[sIdx];
      const sp = surpluses[oIdx];
      if (sf.item.nodeId === sp.item.nodeId) {
        oIdx++;
        continue;
      }
      const qty = round3(Math.min(sf.remaining, sp.remaining));
      if (qty > 0) {
        misplaced.push({
          productId: sf.item.productId || sp.item.productId,
          productBarcode: barcode,
          productName: sf.item.productName || sp.item.productName,
          unitCost: sf.item.unitCost,
          qty,
          expectedNodeId: sf.item.nodeId,
          expectedNodeName: sf.item.nodeName,
          expectedNodeBarcode: sf.item.nodeBarcode,
          foundNodeId: sp.item.nodeId,
          foundNodeName: sp.item.nodeName,
          foundNodeBarcode: sp.item.nodeBarcode,
        });
        sf.remaining = round3(sf.remaining - qty);
        sp.remaining = round3(sp.remaining - qty);
      }
      if (sf.remaining <= 0) sIdx++;
      if (sp.remaining <= 0) oIdx++;
    }
  }

  const unknown = Array.from(unknownMap.values()).sort(
    (a, b) => b.scanCount - a.scanCount || a.barcode.localeCompare(b.barcode)
  );

  // Overall summary
  const expectedUnits = round3(items.reduce((sum, r) => sum + r.expectedQty, 0));
  const scannedUnits = round3(items.reduce((sum, r) => sum + r.scannedQty, 0));
  const matchedUnits = round3(items.reduce((sum, r) => sum + r.matchedQty, 0));
  const remainingUnits = round3(items.reduce((sum, r) => sum + r.remainingQty, 0));
  const missingUnits = round3(missing.reduce((sum, r) => sum + r.missingQty, 0));
  const missingValue = round2(missing.reduce((sum, r) => sum + r.missingValue, 0));
  const overageUnits = round3(overages.reduce((sum, r) => sum + r.overageQty, 0));
  const auditPct = calculateCappedAuditPct(items);

  // Per-node rollups (each node includes its own items + all descendant nodes' items via path prefix)
  const nodeMetrics = [];
  for (const node of nodeMap.values()) {
    const prefix = node.path.endsWith('/') ? node.path : `${node.path}/`;
    const scoped = items.filter((item) => {
      const p = item.nodePath.endsWith('/') ? item.nodePath : `${item.nodePath}/`;
      return item.nodeId === node.id || p.startsWith(prefix);
    });
    const nodeExpected = round3(scoped.reduce((sum, r) => sum + r.expectedQty, 0));
    const nodeScanned = round3(scoped.reduce((sum, r) => sum + r.scannedQty, 0));
    const nodeMatched = round3(scoped.reduce((sum, r) => sum + r.matchedQty, 0));
    const nodeRemaining = round3(scoped.reduce((sum, r) => sum + r.remainingQty, 0));
    const nodeMissingRows = scoped.filter((r) => r.status === 'missing');
    const nodeOverageRows = scoped.filter((r) => r.status === 'overage');

    nodeMetrics.push({
      ...node,
      auditPct: calculateCappedAuditPct(scoped),
      expectedUnits: nodeExpected,
      scannedUnits: nodeScanned,
      matchedUnits: nodeMatched,
      remainingUnits: nodeRemaining,
      missingItemsCount: nodeMissingRows.length,
      missingValue: round2(nodeMissingRows.reduce((sum, r) => sum + r.missingValue, 0)),
      overageItemsCount: nodeOverageRows.length,
      totalLines: scoped.length,
    });
  }

  nodeMetrics.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));

  return {
    summary: {
      auditPct,
      expectedUnits,
      scannedUnits,
      matchedUnits,
      remainingUnits,
      missingUnits,
      missingItemsCount: missing.length,
      missingValue,
      overageUnits,
      overageItemsCount: overages.length,
      misplacedCount: misplaced.length,
      unknownCount: unknown.length,
      exactMatchCount: exactMatches.length,
      totalLines: items.length,
    },
    nodeMetrics,
    items,
    exceptions: {
      missing,
      misplaced,
      overages,
      unknown,
    },
  };
}

module.exports = {
  computeAuditMetrics,
  calculateCappedAuditPct,
  normalizeBarcode,
  round2,
  round3,
};
