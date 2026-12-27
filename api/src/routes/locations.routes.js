'use strict';

const router = require('express').Router();
const { protect } = require('../middleware/auth');
const LocationTreeService = require('../services/location-tree.service');
const AllocationService = require('../services/allocation.service');
const LocationAuditService = require('../services/location-audit.service');
const { buildCsvReport, buildPdfReport } = require('../services/location-audit-report.service');

router.use(protect);

const treeService = new LocationTreeService();
const allocationService = new AllocationService();
const auditService = new LocationAuditService();

function getContext(req) {
  return {
    branchId: req.tenantContext?.branchId || req.session?.selectedBranchId || req.user?.branch_id,
    licenseId: req.tenantContext?.licenseId || req.user?.license || req.user?.license_id,
    userId: req.user?._id,
    userName: req.user?.username || req.user?.email || '',
  };
}

function allowed(req, permission) {
  return req.user?.access?.item?.[permission] !== false;
}

function handle(permission, fn) {
  return async (req, res) => {
    if (permission && !allowed(req, permission)) {
      return res.status(403).json({ type: 'error', message: 'Unauthorized access', data: null });
    }
    try {
      const data = await fn(req, getContext(req));
      return res.json({ type: 'success', data });
    } catch (err) {
      return res.status(err.status || 400).json({
        type: 'error',
        message: err.message || 'Operation failed',
        code: err.code || undefined,
      });
    }
  };
}

// =====================================================
// Tree Node CRUD & Lookup
// =====================================================
router.get(
  '/tree',
  handle('read', (req, ctx) => treeService.getTreeWithRollups(ctx, { search: req.query.search }))
);
router.get(
  '/barcode/:code',
  handle('read', async (req, ctx) => {
    const node = await treeService.findByBarcode(req.params.code, ctx);
    if (!node) {
      const err = new Error('Location barcode not found.');
      err.status = 404;
      throw err;
    }
    return { ...node, id: String(node._id) };
  })
);
router.post(
  '/',
  handle('write', (req, ctx) => treeService.createNode(req.body || {}, ctx))
);
router.patch(
  '/:id',
  handle('write', (req, ctx) => treeService.updateNode(req.params.id, req.body || {}, ctx))
);
router.delete(
  '/:id',
  handle('delete', (req, ctx) => treeService.deleteNode(req.params.id, ctx))
);

// =====================================================
// Inventory Allocations (Fast Stock-In & Misplaced Move)
// =====================================================
router.get(
  '/allocations/unassigned',
  handle('read', (req, ctx) =>
    allocationService.getUnassignedProducts(ctx, {
      search: req.query.search,
      limit: req.query.limit,
    })
  )
);
router.post(
  '/allocations/stock-in',
  handle('write', (req, ctx) => allocationService.stockIn(req.body || {}, ctx))
);
router.post(
  '/allocations/move',
  handle('write', (req, ctx) => allocationService.moveAllocation(req.body || {}, ctx))
);
router.post(
  '/allocations/remove',
  handle('write', (req, ctx) => allocationService.removeAllocation(req.body || {}, ctx))
);
router.get(
  '/:id/items',
  handle('read', (req, ctx) =>
    allocationService.getNodeItems(
      req.params.id,
      { includeDescendants: req.query.includeDescendants === 'true' },
      ctx
    )
  )
);

// =====================================================
// Location-Based Barcode Audits & Permanent Reports
// =====================================================
router.get(
  '/audits',
  handle('read', (req, ctx) => auditService.listAudits(ctx, req.query || {}))
);
router.post(
  '/audits',
  handle('write', (req, ctx) => auditService.startAudit(req.body || {}, ctx))
);
router.get(
  '/audits/:id',
  handle('read', (req, ctx) => auditService.getAuditDetail(req.params.id, ctx))
);
router.post(
  '/audits/:id/scans',
  handle('write', (req, ctx) => auditService.ingestScans(req.params.id, req.body?.scans || [], ctx))
);
router.post(
  '/audits/:id/commit',
  handle('write', (req, ctx) => auditService.commitAudit(req.params.id, req.body || {}, ctx))
);

router.get('/audits/:id/export/csv', async (req, res) => {
  if (!allowed(req, 'read'))
    return res.status(403).json({ type: 'error', message: 'Unauthorized access' });
  try {
    const detail = await auditService.getAuditDetail(req.params.id, getContext(req));
    const csv = buildCsvReport(detail);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-${detail.session.id}.csv"`);
    return res.send(csv);
  } catch (err) {
    return res.status(err.status || 400).json({ type: 'error', message: err.message });
  }
});

router.get('/audits/:id/export/pdf', async (req, res) => {
  if (!allowed(req, 'read'))
    return res.status(403).json({ type: 'error', message: 'Unauthorized access' });
  try {
    const detail = await auditService.getAuditDetail(req.params.id, getContext(req));
    const pdfBuffer = await buildPdfReport(detail);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="audit-${detail.session.id}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    return res.status(err.status || 400).json({ type: 'error', message: err.message });
  }
});

module.exports = router;
