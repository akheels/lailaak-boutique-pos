'use strict';

const PDFDocument = require('pdfkit');

function csvCell(value) {
  let text = value == null ? '' : String(value);
  // Prevent CSV formula injection in Excel/Sheets
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvRow(values) {
  return values.map(csvCell).join(',');
}

function buildCsvReport(detail) {
  const { session, summary, nodeMetrics, exceptions, items } = detail;
  const lines = [];

  lines.push(csvRow(['Inventory Location Audit Report']));
  lines.push(csvRow(['Audit ID', session.id]));
  lines.push(csvRow(['Scope', session.scopeLabel]));
  lines.push(csvRow(['Status', session.status]));
  lines.push(csvRow(['Started By', session.startedByName || '']));
  lines.push(
    csvRow(['Started At', session.startedAt ? new Date(session.startedAt).toISOString() : ''])
  );
  lines.push(csvRow(['Approved By', session.approvedByName || '']));
  lines.push(
    csvRow(['Completed At', session.completedAt ? new Date(session.completedAt).toISOString() : ''])
  );
  lines.push(csvRow(['Applied To Live Inventory', session.appliedToLiveInventory ? 'Yes' : 'No']));
  lines.push('');

  lines.push(csvRow(['OVERALL SUMMARY']));
  lines.push(
    csvRow([
      'Audit %',
      'Expected Units',
      'Scanned Units',
      'Matched Units',
      'Remaining Units',
      'Missing Items',
      'Missing Value',
      'Overage Items',
      'Misplaced',
      'Unknown',
    ])
  );
  lines.push(
    csvRow([
      `${summary.auditPct}%`,
      summary.expectedUnits,
      summary.scannedUnits,
      summary.matchedUnits,
      summary.remainingUnits,
      summary.missingItemsCount,
      summary.missingValue,
      summary.overageItemsCount,
      summary.misplacedCount,
      summary.unknownCount,
    ])
  );
  lines.push('');

  lines.push(csvRow(['NODE-BY-NODE PROGRESS']));
  lines.push(
    csvRow([
      'Node',
      'Type',
      'Barcode',
      'Audit %',
      'Expected',
      'Scanned',
      'Remaining',
      'Missing Value',
    ])
  );
  for (const n of nodeMetrics) {
    lines.push(
      csvRow([
        n.name,
        n.nodeType,
        n.barcode,
        `${n.auditPct}%`,
        n.expectedUnits,
        n.scannedUnits,
        n.remainingUnits,
        n.missingValue,
      ])
    );
  }
  lines.push('');

  lines.push(csvRow(['MISSING PRODUCTS']));
  lines.push(
    csvRow([
      'Location',
      'Barcode',
      'Product',
      'Expected',
      'Scanned',
      'Missing Qty',
      'Unit Cost',
      'Loss Value',
    ])
  );
  for (const r of exceptions.missing) {
    lines.push(
      csvRow([
        `${r.nodeName} (${r.nodeBarcode})`,
        r.productBarcode,
        r.productName,
        r.expectedQty,
        r.scannedQty,
        r.missingQty,
        r.unitCost,
        r.missingValue,
      ])
    );
  }
  lines.push('');

  lines.push(csvRow(['MISPLACED ITEMS']));
  lines.push(csvRow(['Barcode', 'Product', 'Qty', 'Expected Location', 'Found Location']));
  for (const m of exceptions.misplaced) {
    lines.push(
      csvRow([
        m.productBarcode,
        m.productName,
        m.qty,
        `${m.expectedNodeName} (${m.expectedNodeBarcode})`,
        `${m.foundNodeName} (${m.foundNodeBarcode})`,
      ])
    );
  }
  lines.push('');

  lines.push(csvRow(['UNKNOWN BARCODES']));
  lines.push(csvRow(['Barcode', 'Scan Count', 'Scanned Qty', 'Last Location']));
  for (const u of exceptions.unknown) {
    lines.push(
      csvRow([
        u.barcode,
        u.scanCount,
        u.scannedQty,
        u.lastNodeName ? `${u.lastNodeName} (${u.lastNodeBarcode})` : '',
      ])
    );
  }
  lines.push('');

  lines.push(csvRow(['FULL AUDIT LEDGER']));
  lines.push(
    csvRow([
      'Location',
      'Barcode',
      'Product',
      'Expected',
      'Scanned',
      'Matched',
      'Variance',
      'Status',
    ])
  );
  for (const r of items) {
    lines.push(
      csvRow([
        `${r.nodeName} (${r.nodeBarcode})`,
        r.productBarcode,
        r.productName,
        r.expectedQty,
        r.scannedQty,
        r.matchedQty,
        r.varianceQty,
        r.status,
      ])
    );
  }

  return lines.join('\r\n');
}

function buildPdfReport(detail) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const { session, summary, nodeMetrics, exceptions, items } = detail;

    doc.fontSize(18).font('Helvetica-Bold').text('Inventory Location Audit Report');
    doc.moveDown(0.3);
    doc
      .fontSize(10)
      .font('Helvetica')
      .fillColor('#444')
      .text(`Audit ID: ${session.id}`)
      .text(`Scope: ${session.scopeLabel}   |   Status: ${session.status.toUpperCase()}`)
      .text(
        `Started: ${session.startedAt ? new Date(session.startedAt).toLocaleString() : '-'} by ${session.startedByName || '-'}`
      )
      .text(
        `Completed: ${session.completedAt ? new Date(session.completedAt).toLocaleString() : 'In progress'}   |   Approved by: ${session.approvedByName || '-'}`
      )
      .text(`Applied to Live Inventory: ${session.appliedToLiveInventory ? 'Yes' : 'No'}`);
    doc.moveDown(0.8);

    // Summary box
    doc.fillColor('#000').fontSize(13).font('Helvetica-Bold').text('Overall Summary');
    doc
      .fontSize(10)
      .font('Helvetica')
      .text(
        `Audit %: ${summary.auditPct}%   |   Expected: ${summary.expectedUnits}   |   Scanned: ${summary.scannedUnits}   |   Matched: ${summary.matchedUnits}   |   Remaining: ${summary.remainingUnits}`
      )
      .text(
        `Missing Items: ${summary.missingItemsCount} (Loss Value: ${summary.missingValue})   |   Overages: ${summary.overageItemsCount}   |   Misplaced: ${summary.misplacedCount}   |   Unknown: ${summary.unknownCount}`
      );
    doc.moveDown(0.8);

    // Node-by-node
    doc.fontSize(12).font('Helvetica-Bold').text('Node-by-Node Progress');
    doc.fontSize(9).font('Helvetica');
    if (!nodeMetrics.length) {
      doc.text('No location nodes in scope.');
    } else {
      for (const n of nodeMetrics.slice(0, 120)) {
        doc.text(
          `${n.name} (${n.nodeType} · ${n.barcode}) — ${n.auditPct}% | Exp: ${n.expectedUnits} | Scanned: ${n.scannedUnits} | Rem: ${n.remainingUnits} | Loss: ${n.missingValue}`
        );
      }
    }
    doc.moveDown(0.8);

    // Missing Products
    doc.fontSize(12).font('Helvetica-Bold').text(`Missing Products (${exceptions.missing.length})`);
    doc.fontSize(9).font('Helvetica');
    if (!exceptions.missing.length) doc.text('None.');
    for (const r of exceptions.missing.slice(0, 200)) {
      doc.text(
        `${r.productBarcode} · ${r.productName} @ ${r.nodeName} (${r.nodeBarcode}) — Exp: ${r.expectedQty}, Scanned: ${r.scannedQty}, Missing: ${r.missingQty}, Loss: ${r.missingValue}`
      );
    }
    doc.moveDown(0.8);

    // Misplaced Items
    doc
      .fontSize(12)
      .font('Helvetica-Bold')
      .text(`Misplaced Items (${exceptions.misplaced.length})`);
    doc.fontSize(9).font('Helvetica');
    if (!exceptions.misplaced.length) doc.text('None.');
    for (const m of exceptions.misplaced.slice(0, 150)) {
      doc.text(
        `${m.productBarcode} · ${m.productName} — Qty: ${m.qty} (${m.expectedNodeName} → ${m.foundNodeName})`
      );
    }
    doc.moveDown(0.8);

    // Unknown Barcodes
    doc.fontSize(12).font('Helvetica-Bold').text(`Unknown Barcodes (${exceptions.unknown.length})`);
    doc.fontSize(9).font('Helvetica');
    if (!exceptions.unknown.length) doc.text('None.');
    for (const u of exceptions.unknown.slice(0, 100)) {
      doc.text(
        `${u.barcode} — Scans: ${u.scanCount}, Qty: ${u.scannedQty}, Last Node: ${u.lastNodeName || '-'}`
      );
    }
    doc.moveDown(0.8);

    // Full ledger
    doc.fontSize(12).font('Helvetica-Bold').text(`Full Scanned Ledger (${items.length})`);
    doc.fontSize(8).font('Helvetica');
    for (const r of items.slice(0, 400)) {
      doc.text(
        `${r.nodeBarcode} | ${r.productBarcode} | ${r.productName} | Exp ${r.expectedQty} | Scan ${r.scannedQty} | Var ${r.varianceQty} | ${r.status}`
      );
    }

    doc.end();
  });
}

module.exports = { buildCsvReport, buildPdfReport };
