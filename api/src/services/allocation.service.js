'use strict';

const { ObjectId } = require('mongodb');
const BaseModel = require('../models/base.model');
const LocationTreeService = require('./location-tree.service');
const { normalizeBarcode, round3 } = require('./location-audit-metrics');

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

class AllocationService extends BaseModel {
  constructor() {
    super('inventory_allocations');
    this.treeService = new LocationTreeService();
  }

  async findProductByBarcode(barcode, context) {
    const wall = makeBranchWall(context);
    const raw = String(barcode || '').trim();
    if (!raw) return null;
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^${escaped}$`, 'i');
    const itemsCol = await this.getCollection('items');
    return itemsCol.findOne({
      ...wall,
      $or: [{ barcode_id: regex }, { sku: regex }],
    });
  }

  /**
   * Fast Stock-In: assign or increment/set product qty at a specific location node.
   * Supports mode: 'add' (default) | 'set'.
   */
  async stockIn({ nodeId, productBarcode, qty = 1, mode = 'add' }, context) {
    const wall = makeBranchWall(context);
    if (!ObjectId.isValid(String(nodeId))) {
      const err = new Error('Select or scan a valid location first.');
      err.status = 400;
      throw err;
    }
    const numericQty = Number(qty);
    if (!Number.isFinite(numericQty) || numericQty < 0 || (mode === 'add' && numericQty === 0)) {
      const err = new Error('Enter a valid quantity.');
      err.status = 400;
      throw err;
    }

    const locationsCol = await this.getCollection('locations');
    const node = await locationsCol.findOne({
      _id: new ObjectId(String(nodeId)),
      ...wall,
      isDeleted: { $ne: true },
    });
    if (!node) {
      const err = new Error('Location not found in this branch.');
      err.status = 404;
      throw err;
    }

    const item = await this.findProductByBarcode(productBarcode, context);
    if (!item) {
      const err = new Error(`Product barcode "${productBarcode}" not found in catalogue.`);
      err.status = 404;
      err.code = 'UNKNOWN_PRODUCT';
      throw err;
    }

    const normCode = normalizeBarcode(item.barcode_id || item.sku || productBarcode);
    const allocCol = await this.getCollection('inventory_allocations');
    const filter = { ...wall, nodeId: node._id, productId: item._id };
    const existing = await allocCol.findOne(filter);
    const prevHere = Number(existing?.expectedQty) || 0;

    // Single-entry mode: strictly prevent duplicate or incremented entry on the same location
    if (mode === 'single' && prevHere > 0) {
      const err = new Error(
        `"${item.name}" (${normCode}) is already assigned to "${node.name}" (qty: ${prevHere}). Remove it first to reassign.`
      );
      err.status = 409;
      err.code = 'ALREADY_ASSIGNED';
      throw err;
    }

    const nextQty =
      mode === 'set' || mode === 'single' ? round3(numericQty) : round3(prevHere + numericQty);

    // Prevent assigning more units across all locations than exist in live item stock
    const allForItem = await allocCol
      .find({ ...wall, productId: item._id, expectedQty: { $gt: 0 } })
      .toArray();
    const assignedElsewhere = round3(
      allForItem
        .filter((a) => String(a.nodeId) !== String(node._id))
        .reduce((sum, a) => sum + (Number(a.expectedQty) || 0), 0)
    );
    const totalStock = round3(Math.max(0, Number(item.quantity) || 0));
    const maxAllowedHere = round3(Math.max(0, totalStock - assignedElsewhere));

    if (nextQty > maxAllowedHere) {
      const err = new Error(
        `Cannot assign ${nextQty} of "${item.name}". Total stock: ${totalStock}, assigned elsewhere: ${assignedElsewhere}, available for this location: ${maxAllowedHere}.`
      );
      err.status = 400;
      err.code = 'STOCK_LIMIT_EXCEEDED';
      throw err;
    }

    const now = new Date();
    if (nextQty === 0 && existing) {
      await allocCol.deleteOne({ _id: existing._id });
    } else {
      await allocCol.updateOne(
        filter,
        {
          $set: {
            productBarcode: normCode,
            productName: item.name || normCode,
            expectedQty: nextQty,
            updatedAt: now,
            updatedBy: context.userId || null,
          },
          $setOnInsert: {
            ...wall,
            nodeId: node._id,
            productId: item._id,
            createdAt: now,
          },
        },
        { upsert: true }
      );
    }

    return {
      allocation: {
        id: existing ? String(existing._id) : null,
        nodeId: String(node._id),
        nodeName: node.name,
        nodeBarcode: node.barcode,
        productId: String(item._id),
        productBarcode: normCode,
        productName: item.name || normCode,
        previousQty: prevHere,
        expectedQty: nextQty,
        totalStock,
        assignedElsewhere,
        remainingAvailable: round3(Math.max(0, maxAllowedHere - nextQty)),
        mode,
        deltaApplied: round3(nextQty - prevHere),
      },
    };
  }

  /**
   * Remove a product allocation from a location node so its stock becomes unassigned/available again.
   */
  async removeAllocation({ nodeId, productId }, context) {
    const wall = makeBranchWall(context);
    if (!ObjectId.isValid(String(nodeId)) || !ObjectId.isValid(String(productId))) {
      const err = new Error('Valid location ID and product ID are required.');
      err.status = 400;
      throw err;
    }
    const allocCol = await this.getCollection('inventory_allocations');
    const result = await allocCol.deleteMany({
      ...wall,
      nodeId: new ObjectId(String(nodeId)),
      productId: new ObjectId(String(productId)),
    });
    return {
      removed: result.deletedCount > 0,
      deletedCount: result.deletedCount,
      nodeId: String(nodeId),
      productId: String(productId),
    };
  }

  /**
   * Move allocated stock from one node to another (used by one-click Misplaced resolution).
   */
  async moveAllocation({ fromNodeId, toNodeId, productId, productBarcode, qty }, context) {
    const wall = makeBranchWall(context);
    if (!ObjectId.isValid(String(fromNodeId)) || !ObjectId.isValid(String(toNodeId))) {
      const err = new Error('Both source and destination locations are required.');
      err.status = 400;
      throw err;
    }
    const moveQty = round3(Number(qty));
    if (!Number.isFinite(moveQty) || moveQty <= 0) {
      const err = new Error('Move quantity must be greater than zero.');
      err.status = 400;
      throw err;
    }
    const locationsCol = await this.getCollection('locations');
    const [fromNode, toNode] = await Promise.all([
      locationsCol.findOne({
        _id: new ObjectId(String(fromNodeId)),
        ...wall,
        isDeleted: { $ne: true },
      }),
      locationsCol.findOne({
        _id: new ObjectId(String(toNodeId)),
        ...wall,
        isDeleted: { $ne: true },
      }),
    ]);
    if (!fromNode || !toNode) {
      const err = new Error('Source or destination location not found.');
      err.status = 404;
      throw err;
    }

    const itemsCol = await this.getCollection('items');
    let item = null;
    if (productId && ObjectId.isValid(String(productId))) {
      item = await itemsCol.findOne({ _id: new ObjectId(String(productId)), ...wall });
    }
    if (!item && productBarcode) {
      item = await this.findProductByBarcode(productBarcode, context);
    }
    if (!item) {
      const err = new Error('Product not found in this branch.');
      err.status = 404;
      throw err;
    }

    const normCode = normalizeBarcode(item.barcode_id || item.sku || productBarcode);
    const allocCol = await this.getCollection('inventory_allocations');
    const now = new Date();

    const fromAlloc = await allocCol.findOne({
      ...wall,
      nodeId: fromNode._id,
      productId: item._id,
    });
    const newFromQty = round3(Math.max(0, (Number(fromAlloc?.expectedQty) || 0) - moveQty));
    if (fromAlloc) {
      await allocCol.updateOne(
        { _id: fromAlloc._id },
        { $set: { expectedQty: newFromQty, updatedAt: now, updatedBy: context.userId || null } }
      );
    }

    const toFilter = { ...wall, nodeId: toNode._id, productId: item._id };
    const toAlloc = await allocCol.findOne(toFilter);
    const newToQty = round3((Number(toAlloc?.expectedQty) || 0) + moveQty);
    await allocCol.updateOne(
      toFilter,
      {
        $set: {
          productBarcode: normCode,
          productName: item.name || normCode,
          expectedQty: newToQty,
          updatedAt: now,
          updatedBy: context.userId || null,
        },
        $setOnInsert: {
          ...wall,
          nodeId: toNode._id,
          productId: item._id,
          createdAt: now,
        },
      },
      { upsert: true }
    );

    return {
      moved: true,
      qty: moveQty,
      productBarcode: normCode,
      productName: item.name || normCode,
      from: {
        id: String(fromNode._id),
        name: fromNode.name,
        barcode: fromNode.barcode,
        expectedQty: newFromQty,
      },
      to: {
        id: String(toNode._id),
        name: toNode.name,
        barcode: toNode.barcode,
        expectedQty: newToQty,
      },
    };
  }

  async getNodeItems(nodeId, { includeDescendants = false } = {}, context) {
    const wall = makeBranchWall(context);
    if (!ObjectId.isValid(String(nodeId))) {
      const err = new Error('Invalid location ID.');
      err.status = 400;
      throw err;
    }
    const locationsCol = await this.getCollection('locations');
    const rootNode = await locationsCol.findOne({
      _id: new ObjectId(String(nodeId)),
      ...wall,
      isDeleted: { $ne: true },
    });
    if (!rootNode) {
      const err = new Error('Location not found.');
      err.status = 404;
      throw err;
    }

    const nodes = includeDescendants
      ? await this.treeService.getDescendantNodes(rootNode, context)
      : [rootNode];
    const nodeMap = new Map(nodes.map((n) => [String(n._id), n]));
    const nodeIds = nodes.map((n) => n._id);

    const allocCol = await this.getCollection('inventory_allocations');
    const itemsCol = await this.getCollection('items');
    const rows = await allocCol
      .find({ ...wall, nodeId: { $in: nodeIds }, expectedQty: { $gt: 0 } })
      .sort({ productName: 1 })
      .toArray();

    const prodIds = Array.from(new Set(rows.map((r) => String(r.productId)))).map(
      (id) => new ObjectId(id)
    );
    const [products, allAllocAgg] = prodIds.length
      ? await Promise.all([
          itemsCol
            .find({ ...wall, _id: { $in: prodIds } }, { projection: { quantity: 1 } })
            .toArray(),
          allocCol
            .aggregate([
              { $match: { ...wall, productId: { $in: prodIds }, expectedQty: { $gt: 0 } } },
              { $group: { _id: '$productId', totalAssigned: { $sum: '$expectedQty' } } },
            ])
            .toArray(),
        ])
      : [[], []];
    const stockMap = new Map(products.map((p) => [String(p._id), Number(p.quantity) || 0]));
    const assignedMap = new Map(
      allAllocAgg.map((a) => [String(a._id), round3(Number(a.totalAssigned) || 0)])
    );

    return {
      node: {
        id: String(rootNode._id),
        name: rootNode.name,
        barcode: rootNode.barcode,
        nodeType: rootNode.nodeType,
        isSealedContainer: Boolean(rootNode.isSealedContainer),
      },
      items: rows.map((r) => {
        const n = nodeMap.get(String(r.nodeId));
        const totalStock = round3(stockMap.get(String(r.productId)) || 0);
        const totalAssigned = round3(assignedMap.get(String(r.productId)) || 0);
        return {
          id: String(r._id),
          nodeId: String(r.nodeId),
          nodeName: n ? n.name : '',
          nodeBarcode: n ? n.barcode : '',
          productId: String(r.productId),
          productBarcode: r.productBarcode,
          productName: r.productName,
          expectedQty: r.expectedQty,
          totalStock,
          totalAssigned,
          remainingAvailable: round3(Math.max(0, totalStock - totalAssigned)),
          updatedAt: r.updatedAt,
        };
      }),
    };
  }

  /**
   * Track setup progress: barcoded products in catalogue that have no active location allocation yet.
   */
  async getUnassignedProducts(context, { search = '', limit = 100 } = {}) {
    const wall = makeBranchWall(context);
    const allocCol = await this.getCollection('inventory_allocations');
    const itemsCol = await this.getCollection('items');

    const assignedIds = await allocCol.distinct('productId', {
      ...wall,
      expectedQty: { $gt: 0 },
    });

    const baseQuery = {
      ...wall,
      $and: [
        {
          $or: [
            { barcode_id: { $exists: true, $nin: [null, ''] } },
            { sku: { $exists: true, $nin: [null, ''] } },
          ],
        },
      ],
    };

    const totalBarcoded = await itemsCol.countDocuments(baseQuery);
    const unassignedQuery = {
      ...baseQuery,
      ...(assignedIds.length ? { _id: { $nin: assignedIds } } : {}),
    };
    const totalUnassigned = await itemsCol.countDocuments(unassignedQuery);

    const listQuery = { ...unassignedQuery };
    const term = String(search || '').trim();
    if (term) {
      const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      listQuery.$and.push({ $or: [{ name: rx }, { barcode_id: rx }, { sku: rx }] });
    }

    const rows = await itemsCol
      .find(listQuery, {
        projection: { name: 1, barcode_id: 1, sku: 1, quantity: 1, unit: 1, cost_price: 1 },
      })
      .sort({ name: 1 })
      .limit(Math.min(500, Math.max(1, Number(limit) || 100)))
      .toArray();

    return {
      totalBarcoded,
      totalAssigned: Math.max(0, totalBarcoded - totalUnassigned),
      totalUnassigned,
      items: rows.map((item) => ({
        id: String(item._id),
        name: item.name,
        barcode: normalizeBarcode(item.barcode_id || item.sku),
        quantity: Number(item.quantity) || 0,
        unit: item.unit || '',
        costPrice: Number(item.cost_price) || 0,
      })),
    };
  }
}

module.exports = AllocationService;
