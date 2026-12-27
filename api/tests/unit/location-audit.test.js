'use strict';

const {
  computeAuditMetrics,
  calculateCappedAuditPct,
} = require('../../src/services/location-audit-metrics');
const {
  buildCsvReport,
  buildPdfReport,
} = require('../../src/services/location-audit-report.service');

describe('Location Tree & Barcode Audit Metrics', () => {
  test('1. Unlimited tree nesting (6 levels) and recursive descendant rollups', () => {
    const nodes = [
      {
        _id: 'n1',
        parentId: null,
        name: 'Main Room',
        nodeType: 'Room',
        barcode: 'LOC-0001',
        path: '/n1/',
      },
      {
        _id: 'n2',
        parentId: 'n1',
        name: 'Section A',
        nodeType: 'Section',
        barcode: 'LOC-0002',
        path: '/n1/n2/',
      },
      {
        _id: 'n3',
        parentId: 'n2',
        name: 'Portion 1',
        nodeType: 'Portion',
        barcode: 'LOC-0003',
        path: '/n1/n2/n3/',
      },
      {
        _id: 'n4',
        parentId: 'n3',
        name: 'Shelf 2',
        nodeType: 'Shelf',
        barcode: 'LOC-0004',
        path: '/n1/n2/n3/n4/',
      },
      {
        _id: 'n5',
        parentId: 'n4',
        name: 'Bin B',
        nodeType: 'Bin',
        barcode: 'LOC-0005',
        path: '/n1/n2/n3/n4/n5/',
      },
      {
        _id: 'n6',
        parentId: 'n5',
        name: 'Sealed Box 9',
        nodeType: 'Box',
        barcode: 'BOX-0001',
        path: '/n1/n2/n3/n4/n5/n6/',
        isSealedContainer: true,
      },
    ];

    const snapshots = [
      {
        nodeId: 'n6',
        nodePath: '/n1/n2/n3/n4/n5/n6/',
        nodeName: 'Sealed Box 9',
        nodeBarcode: 'BOX-0001',
        productId: 'p1',
        productBarcode: 'SKU-001',
        productName: 'Bolt M6',
        unitCost: 2,
        expectedQty: 10,
      },
      {
        nodeId: 'n4',
        nodePath: '/n1/n2/n3/n4/',
        nodeName: 'Shelf 2',
        nodeBarcode: 'LOC-0004',
        productId: 'p2',
        productBarcode: 'SKU-002',
        productName: 'Nut M6',
        unitCost: 1,
        expectedQty: 5,
      },
    ];

    const scans = [
      {
        nodeId: 'n6',
        barcode: 'SKU-001',
        productId: 'p1',
        qty: 10,
        scanMode: 'sealed_box',
        sourceNodeId: 'n6',
      },
      { nodeId: 'n4', barcode: 'SKU-002', productId: 'p2', qty: 2, scanMode: 'item' },
    ];

    const result = computeAuditMetrics({ nodes, snapshots, scans });

    // Overall: expected 15, matched 12 => 80%
    expect(result.summary.expectedUnits).toBe(15);
    expect(result.summary.scannedUnits).toBe(12);
    expect(result.summary.matchedUnits).toBe(12);
    expect(result.summary.remainingUnits).toBe(3);
    expect(result.summary.auditPct).toBe(80);
    expect(result.summary.missingValue).toBe(3);

    // Root Room rolls up all 6 nested levels
    const room = result.nodeMetrics.find((n) => n.id === 'n1');
    expect(room.expectedUnits).toBe(15);
    expect(room.scannedUnits).toBe(12);
    expect(room.auditPct).toBe(80);

    // Deepest Box has only its own 10/10 = 100%
    const box = result.nodeMetrics.find((n) => n.id === 'n6');
    expect(box.expectedUnits).toBe(10);
    expect(box.scannedUnits).toBe(10);
    expect(box.auditPct).toBe(100);
  });

  test('2. Audit % capping logic: overage on SKU A never masks missing SKU B', () => {
    const pct = calculateCappedAuditPct([
      { expectedQty: 2, scannedQty: 10 }, // capped at 2
      { expectedQty: 2, scannedQty: 0 }, // 0
    ]);
    expect(pct).toBe(50);

    const nodes = [
      {
        _id: 'a',
        parentId: null,
        name: 'Shelf A',
        nodeType: 'Shelf',
        barcode: 'LOC-0001',
        path: '/a/',
      },
    ];
    const snapshots = [
      {
        nodeId: 'a',
        nodePath: '/a/',
        nodeName: 'Shelf A',
        nodeBarcode: 'LOC-0001',
        productId: 'pa',
        productBarcode: 'SKU-A',
        productName: 'Item A',
        unitCost: 5,
        expectedQty: 2,
      },
      {
        nodeId: 'a',
        nodePath: '/a/',
        nodeName: 'Shelf A',
        nodeBarcode: 'LOC-0001',
        productId: 'pb',
        productBarcode: 'SKU-B',
        productName: 'Item B',
        unitCost: 10,
        expectedQty: 2,
      },
    ];
    const scans = [{ nodeId: 'a', barcode: 'SKU-A', productId: 'pa', qty: 10, scanMode: 'item' }];

    const result = computeAuditMetrics({ nodes, snapshots, scans });
    expect(result.summary.auditPct).toBe(50);
    expect(result.summary.matchedUnits).toBe(2);
    expect(result.summary.remainingUnits).toBe(2);
    expect(result.summary.missingUnits).toBe(2);
    expect(result.summary.missingValue).toBe(20);
    expect(result.summary.overageUnits).toBe(8);
  });

  test('3. Cross-node Misplaced item detection (Expected Node -> Found Node)', () => {
    const nodes = [
      {
        _id: 'nA',
        parentId: null,
        name: 'Showroom Shelf A',
        nodeType: 'Shelf',
        barcode: 'LOC-0001',
        path: '/nA/',
      },
      {
        _id: 'nB',
        parentId: null,
        name: 'Stockroom Box 2',
        nodeType: 'Box',
        barcode: 'BOX-0002',
        path: '/nB/',
      },
    ];
    const snapshots = [
      {
        nodeId: 'nA',
        nodePath: '/nA/',
        nodeName: 'Showroom Shelf A',
        nodeBarcode: 'LOC-0001',
        productId: 'px',
        productBarcode: 'SKU-X',
        productName: 'Charger',
        unitCost: 15,
        expectedQty: 3,
      },
    ];
    const scans = [
      { nodeId: 'nA', barcode: 'SKU-X', productId: 'px', qty: 1, scanMode: 'item' }, // 2 short at nA
      { nodeId: 'nB', barcode: 'SKU-X', productId: 'px', qty: 2, scanMode: 'item' }, // 2 extra at nB
    ];

    const result = computeAuditMetrics({ nodes, snapshots, scans });
    expect(result.exceptions.misplaced).toHaveLength(1);
    expect(result.exceptions.misplaced[0]).toMatchObject({
      productBarcode: 'SKU-X',
      qty: 2,
      expectedNodeId: 'nA',
      expectedNodeName: 'Showroom Shelf A',
      foundNodeId: 'nB',
      foundNodeName: 'Stockroom Box 2',
    });
  });

  test('4. Sealed Box quick scan expansion & unknown barcode logging', () => {
    const nodes = [
      {
        _id: 'box',
        parentId: null,
        name: 'Sealed Pouch',
        nodeType: 'Box',
        barcode: 'BOX-0042',
        path: '/box/',
        isSealedContainer: true,
      },
    ];
    const snapshots = [
      {
        nodeId: 'box',
        nodePath: '/box/',
        nodeName: 'Sealed Pouch',
        nodeBarcode: 'BOX-0042',
        productId: 'p1',
        productBarcode: 'PART-1',
        productName: 'Screw',
        unitCost: 0.5,
        expectedQty: 20,
      },
      {
        nodeId: 'box',
        nodePath: '/box/',
        nodeName: 'Sealed Pouch',
        nodeBarcode: 'BOX-0042',
        productId: 'p2',
        productBarcode: 'PART-2',
        productName: 'Washer',
        unitCost: 0.25,
        expectedQty: 10,
      },
    ];
    const scans = [
      { nodeId: 'box', barcode: 'BOX-0042', qty: 1, scanMode: 'node_switch' },
      {
        nodeId: 'box',
        barcode: 'PART-1',
        productId: 'p1',
        qty: 20,
        scanMode: 'sealed_box',
        sourceNodeId: 'box',
      },
      {
        nodeId: 'box',
        barcode: 'PART-2',
        productId: 'p2',
        qty: 10,
        scanMode: 'sealed_box',
        sourceNodeId: 'box',
      },
      { nodeId: 'box', barcode: 'MYSTERY-999', qty: 1, scanMode: 'unknown' },
    ];

    const result = computeAuditMetrics({ nodes, snapshots, scans });
    expect(result.summary.auditPct).toBe(100);
    expect(result.summary.scannedUnits).toBe(30);
    expect(result.summary.unknownCount).toBe(1);
    expect(result.exceptions.unknown[0]).toMatchObject({
      barcode: 'MYSTERY-999',
      scanCount: 1,
      scannedQty: 1,
      lastNodeName: 'Sealed Pouch',
    });
  });

  test('5. CSV & PDF report generators produce valid output', async () => {
    const nodes = [
      {
        _id: 'n1',
        parentId: null,
        name: 'Room 1',
        nodeType: 'Room',
        barcode: 'LOC-0001',
        path: '/n1/',
      },
    ];
    const snapshots = [
      {
        nodeId: 'n1',
        nodePath: '/n1/',
        nodeName: 'Room 1',
        nodeBarcode: 'LOC-0001',
        productId: 'p1',
        productBarcode: 'SKU-1',
        productName: '=FormulaRisk',
        unitCost: 5,
        expectedQty: 4,
      },
    ];
    const scans = [{ nodeId: 'n1', barcode: 'SKU-1', productId: 'p1', qty: 3, scanMode: 'item' }];
    const metrics = computeAuditMetrics({ nodes, snapshots, scans });
    const detail = {
      session: {
        id: 'audit-123',
        scopeLabel: 'Room 1 (LOC-0001)',
        status: 'completed',
        startedByName: 'admin',
        startedAt: new Date('2026-12-25T10:00:00Z'),
        approvedByName: 'admin',
        completedAt: new Date('2026-12-25T10:30:00Z'),
        appliedToLiveInventory: true,
      },
      ...metrics,
    };

    const csv = buildCsvReport(detail);
    expect(csv).toContain('Inventory Location Audit Report');
    expect(csv).toContain('75%');
    expect(csv).toContain("'=FormulaRisk"); // CSV formula injection guard

    const pdf = await buildPdfReport(detail);
    expect(Buffer.isBuffer(pdf)).toBe(true);
    expect(pdf.subarray(0, 4).toString('ascii')).toBe('%PDF');
  });
});
