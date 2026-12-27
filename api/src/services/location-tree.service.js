'use strict';

const { ObjectId } = require('mongodb');
const BaseModel = require('../models/base.model');

const DEFAULT_NODE_TYPES = ['Room', 'Section', 'Portion', 'Shelf', 'Bin', 'Box', 'Custom'];

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeWall(context) {
  if (!context?.branchId || !ObjectId.isValid(String(context.branchId))) {
    const err = new Error('Branch ID not found');
    err.status = 400;
    throw err;
  }
  const wall = {
    branch_id: new ObjectId(String(context.branchId)),
    isDeleted: { $ne: true },
  };
  if (context.licenseId && ObjectId.isValid(String(context.licenseId))) {
    wall.license = new ObjectId(String(context.licenseId));
  }
  return wall;
}

class LocationTreeService extends BaseModel {
  constructor() {
    super('locations');
  }

  async nextBarcode(context, isSealedContainer, nodeType) {
    const isBox = !!isSealedContainer || String(nodeType || '').toLowerCase() === 'box';
    const prefix = isBox ? 'BOX' : 'LOC';
    const counters = await this.getCollection('counters');
    const branchKey = String(context.branchId);
    const key = `location_barcode_${branchKey}_${prefix}`;
    const result = await counters.findOneAndUpdate(
      { _id: key },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' }
    );
    const doc = result?.value || result;
    const seq = Number(doc?.seq) || 1;
    return `${prefix}-${String(seq).padStart(4, '0')}`;
  }

  async createNode(payload, context) {
    const wall = makeWall(context);
    const name = String(payload?.name || '')
      .trim()
      .slice(0, 120);
    if (!name) {
      const err = new Error('Location name is required.');
      err.status = 400;
      throw err;
    }
    const nodeType =
      String(payload?.nodeType || 'Custom')
        .trim()
        .slice(0, 40) || 'Custom';
    const isSealedContainer = Boolean(payload?.isSealedContainer);
    const collection = await this.getCollection('locations');

    let parent = null;
    if (payload?.parentId) {
      if (!ObjectId.isValid(String(payload.parentId))) {
        const err = new Error('Invalid parent location ID.');
        err.status = 400;
        throw err;
      }
      parent = await collection.findOne({ _id: new ObjectId(String(payload.parentId)), ...wall });
      if (!parent) {
        const err = new Error('Parent location not found in this branch.');
        err.status = 404;
        throw err;
      }
    }

    const customBarcode = String(payload?.barcode || '')
      .trim()
      .toUpperCase();
    const barcode = customBarcode || (await this.nextBarcode(context, isSealedContainer, nodeType));

    const existing = await collection.findOne({
      branch_id: wall.branch_id,
      ...(wall.license ? { license: wall.license } : {}),
      barcode,
      isDeleted: { $ne: true },
    });
    if (existing) {
      const err = new Error(`Barcode "${barcode}" is already assigned to "${existing.name}".`);
      err.status = 409;
      throw err;
    }

    const _id = new ObjectId();
    const parentPath = parent ? (parent.path.endsWith('/') ? parent.path : `${parent.path}/`) : '/';
    const path = `${parentPath}${String(_id)}/`;
    const depth = parent ? (Number(parent.depth) || 0) + 1 : 0;
    const now = new Date();

    const doc = {
      _id,
      branch_id: wall.branch_id,
      ...(wall.license ? { license: wall.license } : {}),
      parentId: parent ? parent._id : null,
      name,
      nodeType,
      barcode,
      path,
      depth,
      isSealedContainer,
      layoutX: Number.isFinite(Number(payload?.layoutX))
        ? Math.max(0, Math.round(Number(payload.layoutX)))
        : null,
      layoutY: Number.isFinite(Number(payload?.layoutY))
        ? Math.max(0, Math.round(Number(payload.layoutY)))
        : null,
      layoutW: Number.isFinite(Number(payload?.layoutW))
        ? Math.max(120, Math.round(Number(payload.layoutW)))
        : 180,
      layoutH: Number.isFinite(Number(payload?.layoutH))
        ? Math.max(80, Math.round(Number(payload.layoutH)))
        : 110,
      isDeleted: false,
      createdAt: now,
      updatedAt: now,
      createdBy: context.userId || null,
    };

    await collection.insertOne(doc);
    return doc;
  }

  async updateNode(id, payload, context) {
    const wall = makeWall(context);
    if (!ObjectId.isValid(String(id))) {
      const err = new Error('Invalid location ID.');
      err.status = 400;
      throw err;
    }
    const collection = await this.getCollection('locations');
    const node = await collection.findOne({ _id: new ObjectId(String(id)), ...wall });
    if (!node) {
      const err = new Error('Location not found.');
      err.status = 404;
      throw err;
    }

    const updates = { updatedAt: new Date() };
    if (payload.name !== undefined) {
      const name = String(payload.name || '')
        .trim()
        .slice(0, 120);
      if (!name) {
        const err = new Error('Location name cannot be empty.');
        err.status = 400;
        throw err;
      }
      updates.name = name;
    }
    if (payload.nodeType !== undefined) {
      updates.nodeType =
        String(payload.nodeType || 'Custom')
          .trim()
          .slice(0, 40) || 'Custom';
    }
    if (payload.isSealedContainer !== undefined) {
      updates.isSealedContainer = Boolean(payload.isSealedContainer);
    }
    for (const [key, min] of [
      ['layoutX', 0],
      ['layoutY', 0],
      ['layoutW', 120],
      ['layoutH', 80],
    ]) {
      if (payload[key] !== undefined && Number.isFinite(Number(payload[key]))) {
        updates[key] = Math.max(min, Math.round(Number(payload[key])));
      }
    }

    // Handle re-parenting with cycle prevention and materialized path cascade
    if (Object.prototype.hasOwnProperty.call(payload, 'parentId')) {
      const newParentIdRaw = payload.parentId ? String(payload.parentId) : null;
      const oldParentIdRaw = node.parentId ? String(node.parentId) : null;
      if (newParentIdRaw !== oldParentIdRaw) {
        let newParent = null;
        if (newParentIdRaw) {
          if (!ObjectId.isValid(newParentIdRaw)) {
            const err = new Error('Invalid target parent location ID.');
            err.status = 400;
            throw err;
          }
          if (newParentIdRaw === String(node._id)) {
            const err = new Error('A location cannot be moved inside itself.');
            err.status = 400;
            throw err;
          }
          newParent = await collection.findOne({ _id: new ObjectId(newParentIdRaw), ...wall });
          if (!newParent) {
            const err = new Error('Target parent location not found in this branch.');
            err.status = 404;
            throw err;
          }
          const selfPrefix = node.path.endsWith('/') ? node.path : `${node.path}/`;
          if (String(newParent.path || '').startsWith(selfPrefix)) {
            const err = new Error('Cannot move a location into one of its own descendants.');
            err.status = 400;
            throw err;
          }
        }

        const oldPath = node.path.endsWith('/') ? node.path : `${node.path}/`;
        const newParentPath = newParent
          ? newParent.path.endsWith('/')
            ? newParent.path
            : `${newParent.path}/`
          : '/';
        const newPath = `${newParentPath}${String(node._id)}/`;
        const newDepth = newParent ? (Number(newParent.depth) || 0) + 1 : 0;
        const depthDelta = newDepth - (Number(node.depth) || 0);

        updates.parentId = newParent ? newParent._id : null;
        updates.path = newPath;
        updates.depth = newDepth;

        // Update all descendants' path & depth
        const descendants = await collection
          .find({
            ...wall,
            _id: { $ne: node._id },
            path: { $regex: `^${escapeRegex(oldPath)}` },
          })
          .toArray();

        if (descendants.length) {
          const ops = descendants.map((desc) => ({
            updateOne: {
              filter: { _id: desc._id, ...wall },
              update: {
                $set: {
                  path: String(desc.path).replace(oldPath, newPath),
                  depth: Math.max(0, (Number(desc.depth) || 0) + depthDelta),
                  updatedAt: updates.updatedAt,
                },
              },
            },
          }));
          await collection.bulkWrite(ops);
        }
      }
    }

    await collection.updateOne({ _id: node._id, ...wall }, { $set: updates });
    return collection.findOne({ _id: node._id, ...wall });
  }

  async deleteNode(id, context) {
    const wall = makeWall(context);
    if (!ObjectId.isValid(String(id))) {
      const err = new Error('Invalid location ID.');
      err.status = 400;
      throw err;
    }
    const collection = await this.getCollection('locations');
    const node = await collection.findOne({ _id: new ObjectId(String(id)), ...wall });
    if (!node) {
      const err = new Error('Location not found.');
      err.status = 404;
      throw err;
    }

    const child = await collection.findOne({ parentId: node._id, ...wall });
    if (child) {
      const err = new Error('Move or delete child locations before deleting this node.');
      err.status = 400;
      throw err;
    }

    const allocations = await this.getCollection('inventory_allocations');
    const activeAlloc = await allocations.findOne({
      branch_id: wall.branch_id,
      ...(wall.license ? { license: wall.license } : {}),
      nodeId: node._id,
      expectedQty: { $gt: 0 },
    });
    if (activeAlloc) {
      const err = new Error('Remove or relocate assigned stock before deleting this location.');
      err.status = 400;
      throw err;
    }

    await collection.updateOne(
      { _id: node._id, ...wall },
      { $set: { isDeleted: true, updatedAt: new Date() } }
    );
    return { deleted: true, id: String(node._id) };
  }

  async findByBarcode(barcode, context) {
    const wall = makeWall(context);
    const code = String(barcode || '')
      .trim()
      .toUpperCase();
    if (!code) return null;
    const collection = await this.getCollection('locations');
    return collection.findOne({ ...wall, barcode: code });
  }

  async getDescendantNodes(rootNode, context) {
    const wall = makeWall(context);
    const collection = await this.getCollection('locations');
    const prefix = rootNode.path.endsWith('/') ? rootNode.path : `${rootNode.path}/`;
    return collection
      .find({ ...wall, path: { $regex: `^${escapeRegex(prefix)}` } })
      .sort({ path: 1 })
      .toArray();
  }

  /**
   * Build the branch location list + nested tree with recursive item rollups.
   */
  async getTreeWithRollups(context, { search = '' } = {}) {
    const wall = makeWall(context);
    const locationsCol = await this.getCollection('locations');
    const allocCol = await this.getCollection('inventory_allocations');

    const [nodes, allocAgg] = await Promise.all([
      locationsCol.find(wall).sort({ path: 1, name: 1 }).toArray(),
      allocCol
        .aggregate([
          {
            $match: {
              branch_id: wall.branch_id,
              ...(wall.license ? { license: wall.license } : {}),
            },
          },
          {
            $group: {
              _id: '$nodeId',
              directUnits: { $sum: { $ifNull: ['$expectedQty', 0] } },
              directSkus: {
                $sum: { $cond: [{ $gt: [{ $ifNull: ['$expectedQty', 0] }, 0] }, 1, 0] },
              },
            },
          },
        ])
        .toArray(),
    ]);

    const directMap = new Map();
    for (const row of allocAgg) {
      directMap.set(String(row._id), {
        directUnits: Math.round((Number(row.directUnits) || 0) * 1000) / 1000,
        directSkus: Number(row.directSkus) || 0,
      });
    }

    const byId = new Map();
    const flat = nodes.map((node) => {
      const id = String(node._id);
      const direct = directMap.get(id) || { directUnits: 0, directSkus: 0 };
      const entry = {
        id,
        _id: id,
        parentId: node.parentId ? String(node.parentId) : null,
        name: node.name,
        nodeType: node.nodeType,
        barcode: node.barcode,
        path: node.path,
        depth: Number(node.depth) || 0,
        isSealedContainer: Boolean(node.isSealedContainer),
        layoutX: Number.isFinite(Number(node.layoutX)) ? Number(node.layoutX) : null,
        layoutY: Number.isFinite(Number(node.layoutY)) ? Number(node.layoutY) : null,
        layoutW: Number.isFinite(Number(node.layoutW)) ? Number(node.layoutW) : 180,
        layoutH: Number.isFinite(Number(node.layoutH)) ? Number(node.layoutH) : 110,
        directUnits: direct.directUnits,
        directSkus: direct.directSkus,
        totalUnits: direct.directUnits,
        totalSkus: direct.directSkus,
        childCount: 0,
        children: [],
        createdAt: node.createdAt,
        updatedAt: node.updatedAt,
      };
      byId.set(id, entry);
      return entry;
    });

    const roots = [];
    for (const entry of flat) {
      if (entry.parentId && byId.has(entry.parentId)) {
        const parent = byId.get(entry.parentId);
        parent.children.push(entry);
        parent.childCount += 1;
      } else {
        roots.push(entry);
      }
    }

    // Post-order recursive rollup (unlimited depth)
    function rollup(node) {
      let units = node.directUnits;
      let skus = node.directSkus;
      let descendants = 0;
      for (const child of node.children) {
        const sub = rollup(child);
        units += sub.units;
        skus += sub.skus;
        descendants += 1 + sub.descendants;
      }
      node.totalUnits = Math.round(units * 1000) / 1000;
      node.totalSkus = skus;
      node.descendantCount = descendants;
      return { units: node.totalUnits, skus, descendants };
    }
    for (const root of roots) rollup(root);

    // Optional search filter (keep matching nodes)
    const term = String(search || '')
      .trim()
      .toLowerCase();
    const matchedIds = term
      ? new Set(
          flat
            .filter(
              (n) =>
                n.name.toLowerCase().includes(term) ||
                n.barcode.toLowerCase().includes(term) ||
                n.nodeType.toLowerCase().includes(term)
            )
            .map((n) => n.id)
        )
      : null;

    // Build human-readable full path labels
    for (const entry of flat) {
      const chain = [];
      let cur = entry;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        chain.unshift(cur.name);
        cur = cur.parentId ? byId.get(cur.parentId) : null;
      }
      entry.fullLabel = chain.join(' > ');
      entry.matchesSearch = matchedIds ? matchedIds.has(entry.id) : true;
    }

    return {
      nodeTypes: DEFAULT_NODE_TYPES,
      totalNodes: flat.length,
      nodes: flat,
      tree: roots,
    };
  }
}

LocationTreeService.DEFAULT_NODE_TYPES = DEFAULT_NODE_TYPES;
module.exports = LocationTreeService;
