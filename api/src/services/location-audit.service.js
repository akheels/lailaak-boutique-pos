'use strict';

const { ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const BaseModel = require('../models/base.model');
const LocationTreeService = require('./location-tree.service');
const { computeAuditMetrics, normalizeBarcode, round3 } = require('./location-audit-metrics');

function makeBranchWall(context) {
  if (!context?.branchId || !ObjectId.isValid(String(context.branchId))) {
    const err = new Error('Branch ID not found');
    err.status = 400;
    throw err;
  }
  const wall = { branch_id: new ObjectId(String(context.branchId)) };
  if (context.licenseId && ObjectId.isValid(String(context.licenseId))) {
    wall.license = new ObjectId(String(context.licenseId));
  }
  return wall;
}

class LocationAuditService extends BaseModel {
  constructor() {
    super('audit_sessions');
    this.treeService = new LocationTreeService();
  }

  async startAudit(
    { scopeType = 'store', scopeNodeId = null, blindModeDefault = false, notes = '' },
    context
  ) {
    const wall = makeBranchWall(context);
    const locationsCol = await this.getCollection('locations');
    const allocCol = await this.getCollection('inventory_allocations');
    const itemsCol = await this.getCollection('items');
    const sessionsCol = await this.getCollection('audit_sessions');
    const snapshotsCol = await this.getCollection('audit_snapshots');

    let nodes;
    let scopeNode = null;
    let scopeLabel = 'Entire Store';

    if (scopeType === 'node') {
      if (!scopeNodeId || !ObjectId.isValid(String(scopeNodeId))) {
        const err = new Error('Select a valid location node for node-scoped audit.');
        err.status = 400;
        throw err;
      }
      scopeNode = await locationsCol.findOne({
        _id: new ObjectId(String(scopeNodeId)),
        ...wall,
        isDeleted: { $ne: true },
      });
      if (!scopeNode) {
        const err = new Error('Selected location node not found.');
        err.status = 404;
        throw err;
      }
      nodes = await this.treeService.getDescendantNodes(scopeNode, context);
      scopeLabel = `${scopeNode.name} (${scopeNode.barcode})`;
    } else {
      nodes = await locationsCol
        .find({ ...wall, isDeleted: { $ne: true } })
        .sort({ path: 1 })
        .toArray();
    }

    const nodeIds = nodes.map((n) => n._id);
    const nodeMap = new Map(nodes.map((n) => [String(n._id), n]));
    const allocations = nodeIds.length
      ? await allocCol
          .find({ ...wall, nodeId: { $in: nodeIds }, expectedQty: { $gt: 0 } })
          .toArray()
      : [];

    const productIds = Array.from(new Set(allocations.map((a) => String(a.productId)))).map(
      (id) => new ObjectId(id)
    );
    const products = productIds.length
      ? await itemsCol
          .find(
            { ...wall, _id: { $in: productIds } },
            { projection: { name: 1, barcode_id: 1, sku: 1, cost_price: 1, quantity: 1 } }
          )
          .toArray()
      : [];
    const productMap = new Map(products.map((p) => [String(p._id), p]));

    const now = new Date();
    const sessionDoc = {
      ...wall,
      scopeType: scopeNode ? 'node' : 'store',
      scopeNodeId: scopeNode ? scopeNode._id : null,
      scopeNodePath: scopeNode ? scopeNode.path : null,
      scopeLabel,
      status: 'in_progress',
      blindModeDefault: Boolean(blindModeDefault),
      summary: null,
      nodeMetrics: [],
      appliedToLiveInventory: false,
      approvedBy: null,
      approvedByName: '',
      startedBy: context.userId || null,
      startedByName: context.userName || '',
      startedAt: now,
      completedAt: null,
      notes: String(notes || '')
        .trim()
        .slice(0, 500),
      createdAt: now,
      updatedAt: now,
    };

    const insertRes = await sessionsCol.insertOne(sessionDoc);
    const sessionId = insertRes.insertedId;

    if (allocations.length) {
      const snapDocs = allocations.map((alloc) => {
        const node = nodeMap.get(String(alloc.nodeId));
        const prod = productMap.get(String(alloc.productId));
        return {
          ...wall,
          sessionId,
          nodeId: alloc.nodeId,
          nodePath: node ? node.path : `/${String(alloc.nodeId)}/`,
          nodeName: node ? node.name : '',
          nodeBarcode: node ? node.barcode : '',
          isSealedContainer: node ? Boolean(node.isSealedContainer) : false,
          productId: alloc.productId,
          productBarcode: normalizeBarcode(alloc.productBarcode || prod?.barcode_id || prod?.sku),
          productName: prod?.name || alloc.productName || alloc.productBarcode,
          unitCost: Number(prod?.cost_price) || 0,
          expectedQty: round3(alloc.expectedQty),
          itemRevisionQty: Number(prod?.quantity) || 0,
          createdAt: now,
        };
      });
      await snapshotsCol.insertMany(snapDocs);
    }

    return this.getAuditDetail(sessionId, context);
  }

  async listAudits(context, { status, scopeType, search, from, to, limit = 100 } = {}) {
    const wall = makeBranchWall(context);
    const query = { ...wall };
    if (status && ['in_progress', 'pending_review', 'completed', 'cancelled'].includes(status)) {
      query.status = status;
    }
    if (scopeType && ['store', 'node'].includes(scopeType)) {
      query.scopeType = scopeType;
    }
    if (typeof search === 'string' && search.trim()) {
      const rx = new RegExp(
        search
          .trim()
          .slice(0, 120)
          .replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        'i'
      );
      query.$or = [
        { scopeLabel: rx },
        { startedByName: rx },
        { approvedByName: rx },
        { notes: rx },
      ];
      if (ObjectId.isValid(search.trim())) query.$or.push({ _id: new ObjectId(search.trim()) });
    }
    for (const [val, op] of [
      [from, '$gte'],
      [to, '$lte'],
    ]) {
      if (typeof val === 'string' && Number.isFinite(Date.parse(val))) {
        query.startedAt = { ...query.startedAt, [op]: new Date(val) };
      }
    }

    const sessionsCol = await this.getCollection('audit_sessions');
    const rows = await sessionsCol
      .find(query, { projection: { nodeMetrics: 0 } })
      .sort({ startedAt: -1 })
      .limit(Math.min(200, Math.max(1, Number(limit) || 100)))
      .toArray();

    return rows.map((r) => ({
      ...r,
      id: String(r._id),
    }));
  }

  async loadAuditData(sessionId, context) {
    const wall = makeBranchWall(context);
    if (!ObjectId.isValid(String(sessionId))) {
      const err = new Error('Invalid audit session ID.');
      err.status = 400;
      throw err;
    }
    const sid = new ObjectId(String(sessionId));
    const [sessionsCol, snapshotsCol, scansCol, locationsCol, itemsCol] = await Promise.all([
      this.getCollection('audit_sessions'),
      this.getCollection('audit_snapshots'),
      this.getCollection('audit_scans'),
      this.getCollection('locations'),
      this.getCollection('items'),
    ]);

    const session = await sessionsCol.findOne({ _id: sid, ...wall });
    if (!session) {
      const err = new Error('Audit session not found in this branch.');
      err.status = 404;
      throw err;
    }

    const [snapshots, scans, branchNodes] = await Promise.all([
      snapshotsCol.find({ sessionId: sid, ...wall }).toArray(),
      scansCol
        .find({ sessionId: sid, ...wall })
        .sort({ scannedAt: 1 })
        .toArray(),
      locationsCol
        .find({ ...wall, isDeleted: { $ne: true } })
        .sort({ path: 1 })
        .toArray(),
    ]);

    // Include scope nodes + any node where an out-of-scope scan landed
    let nodes = branchNodes;
    if (session.scopeType === 'node' && session.scopeNodePath) {
      const prefix = session.scopeNodePath.endsWith('/')
        ? session.scopeNodePath
        : `${session.scopeNodePath}/`;
      const extraNodeIds = new Set(
        scans.map((s) => (s.nodeId ? String(s.nodeId) : '')).filter(Boolean)
      );
      nodes = branchNodes.filter(
        (n) => String(n.path || '').startsWith(prefix) || extraNodeIds.has(String(n._id))
      );
    }

    // Lookup metadata for scanned barcodes not in snapshot
    const snapCodes = new Set(snapshots.map((s) => normalizeBarcode(s.productBarcode)));
    const extraCodes = Array.from(
      new Set(
        scans
          .filter((s) => s.scanMode === 'item' && !snapCodes.has(normalizeBarcode(s.barcode)))
          .map((s) => normalizeBarcode(s.barcode))
      )
    );
    const productLookup = {};
    if (extraCodes.length) {
      const regexes = extraCodes.map(
        (c) => new RegExp(`^${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      );
      const found = await itemsCol
        .find({ ...wall, $or: [{ barcode_id: { $in: regexes } }, { sku: { $in: regexes } }] })
        .toArray();
      for (const p of found) {
        const key = normalizeBarcode(p.barcode_id || p.sku);
        productLookup[key] = {
          productId: p._id,
          productName: p.name || key,
          unitCost: Number(p.cost_price) || 0,
        };
      }
    }

    return { session, snapshots, scans, nodes, productLookup };
  }

  async getAuditDetail(sessionId, context) {
    const { session, snapshots, scans, nodes, productLookup } = await this.loadAuditData(
      sessionId,
      context
    );
    const metrics = computeAuditMetrics({ nodes, snapshots, scans, productLookup });
    return {
      session: {
        ...session,
        id: String(session._id),
      },
      ...metrics,
      recentScans: scans
        .slice(-25)
        .reverse()
        .map((s) => ({
          id: String(s._id),
          clientScanId: s.clientScanId,
          nodeId: s.nodeId ? String(s.nodeId) : null,
          barcode: s.barcode,
          qty: s.qty,
          scanMode: s.scanMode,
          productName: s.productName || s.barcode,
          scannedByName: s.scannedByName || '',
          scannedAt: s.scannedAt,
        })),
    };
  }

  /**
   * Batch idempotent scan ingestion.
   * Supports:
   * - node_switch (LOC- / BOX- barcode)
   * - quick_box expansion (expands all frozen snapshot lines inside a sealed box in one scan)
   * - item scan
   * - unknown barcode logging (non-blocking)
   */
  async ingestScans(sessionId, incomingScans, context) {
    const wall = makeBranchWall(context);
    if (!ObjectId.isValid(String(sessionId))) {
      const err = new Error('Invalid audit session ID.');
      err.status = 400;
      throw err;
    }
    const sid = new ObjectId(String(sessionId));
    const sessionsCol = await this.getCollection('audit_sessions');
    const session = await sessionsCol.findOne({ _id: sid, ...wall });
    if (!session) {
      const err = new Error('Audit session not found.');
      err.status = 404;
      throw err;
    }
    if (session.status !== 'in_progress') {
      const err = new Error(`Cannot add scans when audit is "${session.status}".`);
      err.status = 409;
      throw err;
    }

    const list = Array.isArray(incomingScans) ? incomingScans : [];
    const locationsCol = await this.getCollection('locations');
    const snapshotsCol = await this.getCollection('audit_snapshots');
    const itemsCol = await this.getCollection('items');
    const scansCol = await this.getCollection('audit_scans');

    const results = [];
    for (const raw of list) {
      const clientScanId = String(raw?.clientScanId || '').trim() || new ObjectId().toHexString();
      const existing = await scansCol.findOne({ sessionId: sid, clientScanId, ...wall });
      if (existing) {
        results.push({ clientScanId, status: 'duplicate', scanMode: existing.scanMode });
        continue;
      }

      const code = normalizeBarcode(raw?.barcode);
      if (!code) {
        results.push({ clientScanId, status: 'ignored' });
        continue;
      }

      const scannedAt =
        raw?.scannedAt && Number.isFinite(Date.parse(raw.scannedAt))
          ? new Date(raw.scannedAt)
          : new Date();
      const baseMeta = {
        ...wall,
        sessionId: sid,
        scannedBy: context.userId || null,
        scannedByName: context.userName || '',
        scannedAt,
      };

      // Check if scanned barcode is a location node
      const node = await locationsCol.findOne({ ...wall, barcode: code, isDeleted: { $ne: true } });
      if (node) {
        if (raw?.action === 'quick_box' && node.isSealedContainer) {
          // Expand all frozen snapshot items inside this sealed container (and any nested descendants)
          const prefix = node.path.endsWith('/') ? node.path : `${node.path}/`;
          const childNodes = await locationsCol
            .find({
              ...wall,
              isDeleted: { $ne: true },
              path: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` },
            })
            .toArray();
          const childIds = childNodes.map((c) => c._id);
          const childSnaps = await snapshotsCol
            .find({ sessionId: sid, ...wall, nodeId: { $in: childIds } })
            .toArray();

          const docs = [];
          // Always record the container scan marker itself for idempotency
          docs.push({
            ...baseMeta,
            clientScanId,
            nodeId: node._id,
            productId: null,
            barcode: code,
            qty: 1,
            scanMode: 'node_switch',
            sourceNodeId: node._id,
            productName: `Sealed Box: ${node.name}`,
          });

          for (const snap of childSnaps) {
            docs.push({
              ...baseMeta,
              clientScanId: `${clientScanId}::${String(snap.nodeId)}::${snap.productBarcode}`,
              nodeId: snap.nodeId,
              productId: snap.productId,
              barcode: snap.productBarcode,
              qty: round3(snap.expectedQty),
              scanMode: 'sealed_box',
              sourceNodeId: node._id,
              productName: snap.productName,
            });
          }

          for (const doc of docs) {
            await scansCol.updateOne(
              { sessionId: sid, clientScanId: doc.clientScanId, ...wall },
              { $setOnInsert: doc },
              { upsert: true }
            );
          }

          results.push({
            clientScanId,
            status: 'sealed_box_expanded',
            scanMode: 'sealed_box',
            expandedLines: childSnaps.length,
            expandedUnits: round3(childSnaps.reduce((s, r) => s + (Number(r.expectedQty) || 0), 0)),
            node: {
              id: String(node._id),
              name: node.name,
              barcode: node.barcode,
              isSealedContainer: true,
            },
          });
          continue;
        }

        await scansCol.insertOne({
          ...baseMeta,
          clientScanId,
          nodeId: node._id,
          productId: null,
          barcode: code,
          qty: 1,
          scanMode: 'node_switch',
          sourceNodeId: null,
          productName: node.name,
        });

        results.push({
          clientScanId,
          status: 'node_switched',
          scanMode: 'node_switch',
          node: {
            id: String(node._id),
            name: node.name,
            barcode: node.barcode,
            nodeType: node.nodeType,
            isSealedContainer: Boolean(node.isSealedContainer),
          },
        });
        continue;
      }

      // Product or unknown barcode scan
      const activeNodeId =
        raw?.nodeId && ObjectId.isValid(String(raw.nodeId))
          ? new ObjectId(String(raw.nodeId))
          : null;
      const qty = Math.max(0.001, round3(Number(raw?.qty) || 1));

      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const itemRegex = new RegExp(`^${escaped}$`, 'i');
      const item = await itemsCol.findOne({
        ...wall,
        $or: [{ barcode_id: itemRegex }, { sku: itemRegex }],
      });

      if (item) {
        await scansCol.insertOne({
          ...baseMeta,
          clientScanId,
          nodeId: activeNodeId,
          productId: item._id,
          barcode: code,
          qty,
          scanMode: 'item',
          sourceNodeId: null,
          productName: item.name || code,
        });
        results.push({
          clientScanId,
          status: 'accepted',
          scanMode: 'item',
          productName: item.name || code,
          barcode: code,
          qty,
        });
      } else {
        await scansCol.insertOne({
          ...baseMeta,
          clientScanId,
          nodeId: activeNodeId,
          productId: null,
          barcode: code,
          qty,
          scanMode: 'unknown',
          sourceNodeId: null,
          productName: code,
        });
        results.push({
          clientScanId,
          status: 'unknown',
          scanMode: 'unknown',
          barcode: code,
          qty,
        });
      }
    }

    const detail = await this.getAuditDetail(sid, context);
    return { results, detail };
  }

  /**
   * Verify an authorized admin/manager password using bcryptjs against branch/tenant users.
   */
  async verifyAdminApproval(password, context) {
    const raw = String(password || '');
    if (!raw) {
      const err = new Error('Admin password is required to approve and close this audit.');
      err.status = 400;
      throw err;
    }
    const usersCol = await this.getCollection('users');
    let approver = null;
    if (context.userId && ObjectId.isValid(String(context.userId))) {
      approver = await usersCol.findOne({ _id: new ObjectId(String(context.userId)) });
    }
    if (!approver?.password) {
      const err = new Error('Unable to verify approver credentials.');
      err.status = 403;
      throw err;
    }
    const valid = await bcrypt.compare(raw, String(approver.password));
    if (!valid) {
      const err = new Error('Invalid admin approval password.');
      err.status = 403;
      throw err;
    }
    return approver;
  }

  /**
   * Permanently archive an audit and optionally apply approved adjustments to live inventory + stocklogs.
   */
  async commitAudit(
    sessionId,
    { adminPassword, applyToLiveInventory = false, adjustments = [], notes = '' },
    context
  ) {
    const wall = makeBranchWall(context);
    const sid = new ObjectId(String(sessionId));
    const sessionsCol = await this.getCollection('audit_sessions');
    const session = await sessionsCol.findOne({ _id: sid, ...wall });
    if (!session) {
      const err = new Error('Audit session not found.');
      err.status = 404;
      throw err;
    }
    if (session.status === 'completed') {
      const err = new Error('This audit has already been completed and archived.');
      err.status = 409;
      throw err;
    }

    const approver = await this.verifyAdminApproval(adminPassword, context);
    const detail = await this.getAuditDetail(sid, context);
    const now = new Date();

    const appliedAdjustments = [];
    if (applyToLiveInventory) {
      const allocCol = await this.getCollection('inventory_allocations');
      const itemsCol = await this.getCollection('items');
      const stockLogsCol = await this.getCollection('stocklogs');

      // Map of optional per-item reason overrides sent by UI
      const reasonMap = new Map();
      for (const adj of Array.isArray(adjustments) ? adjustments : []) {
        if (adj?.nodeId && adj?.productBarcode) {
          reasonMap.set(
            `${adj.nodeId}::${normalizeBarcode(adj.productBarcode)}`,
            String(adj.reason || 'audit_reconciliation')
          );
        }
      }

      const itemsToAdjust = detail.items.filter(
        (i) => i.varianceQty !== 0 && i.productId && ObjectId.isValid(i.productId)
      );
      for (const line of itemsToAdjust) {
        const nodeObjId = new ObjectId(line.nodeId);
        const prodObjId = new ObjectId(line.productId);
        const reason =
          reasonMap.get(`${line.nodeId}::${line.productBarcode}`) || 'audit_reconciliation';

        await allocCol.updateOne(
          { ...wall, nodeId: nodeObjId, productId: prodObjId },
          {
            $set: {
              productBarcode: line.productBarcode,
              productName: line.productName,
              expectedQty: round3(line.scannedQty),
              updatedAt: now,
              updatedBy: context.userId || null,
            },
            $setOnInsert: {
              ...wall,
              nodeId: nodeObjId,
              productId: prodObjId,
              createdAt: now,
            },
          },
          { upsert: true }
        );

        const item = await itemsCol.findOne({ _id: prodObjId, ...wall });
        if (item) {
          const opening = Number(item.quantity) || 0;
          const closing = round3(Math.max(0, opening + line.varianceQty));
          await itemsCol.updateOne(
            { _id: prodObjId, ...wall },
            { $set: { quantity: closing, available_quantity: closing, updated_date: now } }
          );
          await stockLogsCol.insertOne({
            ...wall,
            view_item_id: prodObjId,
            item_barcode_id: line.productBarcode,
            item_name: line.productName,
            item_quantity: String(Math.abs(line.varianceQty)),
            process: 'inventory_audit',
            reference: String(sid),
            note: `${line.nodeName} (${line.nodeBarcode}): ${reason}`,
            date: now,
            created_date: now,
            updated_date: now,
            action: line.varianceQty >= 0 ? 'add' : 'sub',
            stocklog: true,
            opening_balance: String(opening),
            closing_balance: String(closing),
            count: String(line.varianceQty),
            changed_by_userid: context.userId || null,
            changed_by: context.userName || approver.username || approver.email || '',
          });
          appliedAdjustments.push({
            nodeId: line.nodeId,
            productBarcode: line.productBarcode,
            varianceQty: line.varianceQty,
            opening,
            closing,
            reason,
          });
        }
      }
    }

    await sessionsCol.updateOne(
      { _id: sid, ...wall },
      {
        $set: {
          status: 'completed',
          summary: detail.summary,
          nodeMetrics: detail.nodeMetrics,
          appliedToLiveInventory: Boolean(applyToLiveInventory),
          appliedAdjustmentsCount: appliedAdjustments.length,
          approvedBy: approver._id,
          approvedByName: approver.username || approver.email || context.userName || '',
          completedAt: now,
          updatedAt: now,
          ...(notes ? { notes: String(notes).trim().slice(0, 500) } : {}),
        },
      }
    );

    return {
      committed: true,
      appliedAdjustmentsCount: appliedAdjustments.length,
      detail: await this.getAuditDetail(sid, context),
    };
  }
}

module.exports = LocationAuditService;
