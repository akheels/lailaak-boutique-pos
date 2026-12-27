/* global PosnicPro, $, JsBarcode, swal, moment */
PosnicPro.locationAudit = {
  state: {
    view: null,
    locDisplayMode: 'layout', // 'layout' | 'boxes' | 'tree'
    locCurrentParentId: null,
    nodes: [],
    tree: [],
    nodeTypes: ['Room', 'Section', 'Portion', 'Shelf', 'Bin', 'Box', 'Custom'],
    selectedLabelIds: {},
    activeStockNode: null,
    stockInMode: 'single', // 'single' | 'add' | 'set'
    activeNodeItemsMap: {},
    stockInSessionLog: [],
    activeAudit: null,
    activeAuditNode: null,
    pendingSealedNode: null,
    blindMode: false,
    reconTab: 'missing',
    offlineQueue: [],
    flushing: false,
    audioCtx: null,
  },

  BUFFER_KEY: 'posnic_location_audit_scan_buffer_v1',

  esc: function (v) {
    return $('<span>').text(v == null ? '' : String(v)).html();
  },

  // ---------------- Web Audio Feedback (non-blocking) ----------------
  playTone: function (type) {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!this.state.audioCtx) this.state.audioCtx = new Ctx();
      var ctx = this.state.audioCtx;
      if (ctx.state === 'suspended') ctx.resume().catch(function () {});
      var now = ctx.currentTime;
      var beep = function (freq, start, dur, wave) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = wave || 'sine';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.14, start);
        gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + dur);
      };
      if (type === 'valid') beep(1050, now, 0.08, 'sine');
      else if (type === 'node') {
        beep(740, now, 0.07, 'triangle');
        beep(1110, now + 0.08, 0.11, 'triangle');
      } else if (type === 'unknown') {
        beep(200, now, 0.12, 'sawtooth');
        beep(160, now + 0.15, 0.15, 'sawtooth');
      }
    } catch (_) {
      // Ignore audio errors when device lacks audio output
    }
  },

  // ---------------- Offline Scan Buffer (localStorage fallback + IndexedDB sync ready) ----------------
  loadBuffer: function () {
    try {
      var raw = localStorage.getItem(this.BUFFER_KEY);
      this.state.offlineQueue = raw ? JSON.parse(raw) : [];
    } catch (_) {
      this.state.offlineQueue = [];
    }
    return this.state.offlineQueue;
  },
  saveBuffer: function () {
    try {
      localStorage.setItem(this.BUFFER_KEY, JSON.stringify(this.state.offlineQueue));
    } catch (_) {}
    this.updatePendingBadge();
  },
  enqueueScan: function (entry) {
    this.state.offlineQueue.push(entry);
    this.saveBuffer();
    this.flushBuffer();
  },
  updatePendingBadge: function () {
    var count = this.state.offlineQueue.length;
    var el = $('#la_pending_sync_badge');
    if (!el.length) return;
    if (count > 0) el.text(count + ' pending sync').removeClass('badge-success').addClass('badge-warning').show();
    else el.text(PosnicPro.i18n.t('lang_synced', 'Synced')).removeClass('badge-warning').addClass('badge-success').show();
  },
  genUuid: function () {
    return 'sc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  },

  // ---------------- Navigation ----------------
  toggleSidebar: function () {
    try {
      document.body.classList.toggle('posnic-menu-detail-hidden');
      var btn = document.getElementById('posnic_menu_detail_toggle');
      if (btn) btn.textContent = document.body.classList.contains('posnic-menu-detail-hidden') ? '›' : '‹';
    } catch (_) {}
  },
  collapseSidebarOnSmallScreen: function () {
    try {
      if (window.innerWidth < 1100) {
        document.body.classList.add('posnic-menu-detail-hidden');
        var btn = document.getElementById('posnic_menu_detail_toggle');
        if (btn) btn.textContent = '›';
      }
    } catch (_) {}
  },
  openView: function (view) {
    this.collapseSidebarOnSmallScreen();
    this.state.view = view;
    this.loadBuffer();
    var map = { locations: 'locations', stockin: 'stockin', audit: 'locaudit', history: 'lochistory' };
    $('#inventorycounts .count-tab').removeAttr('aria-current');
    $('#inventorycounts .count-tab[data-count-view="' + (map[view] || view) + '"]').attr('aria-current', 'page');
    $('#inventorycounts').removeClass('count-editing count-reviewing').addClass('count-section').show();
    $('#inventorycounts .count-workspace, #inventory_section_host').hide();
    $('#location_audit_host').show();
    if (view === 'locations') this.renderLocations();
    else if (view === 'stockin') this.renderStockIn();
    else if (view === 'audit') this.renderAuditWorkspace();
    else if (view === 'history') this.renderHistory();
  },

  hideHost: function () {
    $('#location_audit_host').hide();
  },

  // ---------------- API Helpers (uses PosnicPro.request for API_URL, Branch, CSRF, Electron JWT) ----------------
  apiUrl: function (path) {
    var base = typeof API_URL !== 'undefined' ? API_URL : '/api/';
    if (base && base.charAt(base.length - 1) !== '/') base += '/';
    return base + 'locations' + path;
  },
  apiGet: function (path, cb, errCb) {
    PosnicPro.request({ url: 'locations' + path, method: 'GET' }, function (res) {
      if (res && res.type === 'error') {
        if (errCb) errCb(res.message || 'Request failed');
        else swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: res.message || 'Request failed', type: 'error' });
        return;
      }
      if (cb) cb(res);
    }, function (xhr) {
      var msg = (xhr && xhr.responseJSON && xhr.responseJSON.message) || 'Request failed';
      if (errCb) errCb(msg, xhr);
      else swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: msg, type: 'error' });
    });
  },
  apiPost: function (path, body, cb, errCb) {
    PosnicPro.request(
      { url: 'locations' + path, method: 'POST', data: JSON.stringify(body || {}) },
      function (res) {
        if (res && res.type === 'error') {
          if (errCb) errCb(res.message || 'Request failed');
          else swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: res.message || 'Request failed', type: 'error' });
          return;
        }
        if (cb) cb(res);
      },
      function (xhr) {
        var msg = (xhr && xhr.responseJSON && xhr.responseJSON.message) || 'Request failed';
        if (errCb) errCb(msg, xhr);
        else swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: msg, type: 'error' });
      }
    );
  },
  apiPatch: function (path, body, cb) {
    PosnicPro.request(
      { url: 'locations' + path, method: 'PATCH', data: JSON.stringify(body || {}) },
      function (res) {
        if (res && res.type === 'error') {
          swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: res.message || 'Update failed', type: 'error' });
          return;
        }
        if (cb) cb(res);
      },
      function (xhr) {
        var msg = (xhr && xhr.responseJSON && xhr.responseJSON.message) || 'Update failed';
        swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: msg, type: 'error' });
      }
    );
  },
  apiDelete: function (path, cb) {
    PosnicPro.request(
      { url: 'locations' + path, method: 'DELETE' },
      function (res) {
        if (res && res.type === 'error') {
          swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: res.message || 'Delete failed', type: 'error' });
          return;
        }
        if (cb) cb(res);
      },
      function (xhr) {
        var msg = (xhr && xhr.responseJSON && xhr.responseJSON.message) || 'Delete failed';
        swal({ title: PosnicPro.i18n.t('lang_error', 'Error'), text: msg, type: 'error' });
      }
    );
  },

  // =========================================================================
  // 1. LOCATIONS TREE EXPLORER + CODE 128 LABEL PRINTING (SINGLE & BATCH)
  // =========================================================================
  fetchTree: function (search, cb) {
    var self = this;
    var q = search ? '?search=' + encodeURIComponent(search) : '';
    this.apiGet('/tree' + q, function (res) {
      var data = (res && res.data) || { nodes: [], tree: [], nodeTypes: self.state.nodeTypes };
      self.state.nodes = data.nodes || [];
      self.state.tree = data.tree || [];
      self.state.nodeTypes = data.nodeTypes || self.state.nodeTypes;
      if (cb) cb(data);
    });
  },

  renderLocations: function (search) {
    var self = this;
    var host = $('#location_audit_host');
    host.html(
      '<div class="loc-card">' +
      '<div class="d-flex flex-wrap align-items-center justify-content-between mb-3" style="gap:8px">' +
      '<div><h5 class="mb-0"><lang class="lang_locations">Locations</lang></h5><small class="text-muted">Click any box to open inside · Add empty spaces freely for future stock</small></div>' +
      '<div class="d-flex flex-wrap align-items-center" style="gap:6px">' +
      '<input id="la_tree_search" class="form-control form-control-sm" style="width:190px" placeholder="Search name or barcode…" data-t-placeholder="lang_search_name_or_barcode" value="' + self.esc(search || '') + '">' +
      '<div class="btn-group btn-group-sm" role="group">' +
      '<button class="btn ' + (self.state.locDisplayMode === 'layout' ? 'btn-primary' : 'btn-outline-secondary') + '" id="la_mode_layout">Layout</button>' +
      '<button class="btn ' + (self.state.locDisplayMode === 'boxes' ? 'btn-primary' : 'btn-outline-secondary') + '" id="la_mode_boxes">Boxes</button>' +
      '<button class="btn ' + (self.state.locDisplayMode === 'tree' ? 'btn-primary' : 'btn-outline-secondary') + '" id="la_mode_tree">Tree</button>' +
      '</div>' +
      '<button class="btn btn-sm btn-primary" id="la_add_root_btn">+ Add Location</button>' +
      '<button class="btn btn-sm btn-outline-secondary" id="la_add_empty_btn">+ Empty Space</button>' +
      '<button class="btn btn-sm btn-outline-primary" id="la_print_batch_btn"><lang class="lang_print_labels_2">Print Labels</lang></button>' +
      '</div></div>' +
      '<div id="la_loc_breadcrumb"></div>' +
      '<div id="la_tree_container"><div class="text-muted p-3">Loading locations…</div></div>' +
      '</div>'
    );

    $('#la_mode_layout').on('click', function () {
      self.state.locDisplayMode = 'layout';
      self.renderLocations($('#la_tree_search').val());
    });
    $('#la_mode_boxes').on('click', function () {
      self.state.locDisplayMode = 'boxes';
      self.renderLocations($('#la_tree_search').val());
    });
    $('#la_mode_tree').on('click', function () {
      self.state.locDisplayMode = 'tree';
      self.renderLocations($('#la_tree_search').val());
    });
    $('#la_add_root_btn').on('click', function () {
      self.openNodeModal(null, self.state.locDisplayMode !== 'tree' ? self.state.locCurrentParentId : null);
    });
    $('#la_add_empty_btn').on('click', function () {
      self.openEmptySpaceModal(self.state.locDisplayMode !== 'tree' ? self.state.locCurrentParentId : null);
    });
    $('#la_print_batch_btn').on('click', function () { self.printSelectedLabels(); });
    $('#la_tree_search').on('input', function () {
      // Lightweight client-side filter (no extra API call while typing)
      self.paintLocations(this.value);
    });
    this.loadTreeRows(search || '');
  },

  loadTreeRows: function (search) {
    var self = this;
    this.fetchTree('', function () {
      self.paintLocations(search || $('#la_tree_search').val() || '');
    });
  },

  paintLocations: function (search) {
    var self = this;
    var box = $('#la_tree_container');
    var bcHost = $('#la_loc_breadcrumb');
    var term = String(search || '').trim().toLowerCase();

    if (self.state.locDisplayMode === 'layout') {
      self.renderLocationLayout(box, bcHost, term);
    } else if (self.state.locDisplayMode === 'boxes') {
      self.renderLocationBoxes(box, bcHost, term);
    } else {
      bcHost.empty();
      self.renderLocationTree(box, term);
    }
  },

  renderLocationLayout: function (box, bcHost, term) {
    var self = this;
    var all = self.state.nodes || [];
    var byId = {};
    all.forEach(function (n) { byId[n.id] = n; });

    var parentId = self.state.locCurrentParentId && byId[self.state.locCurrentParentId] ? self.state.locCurrentParentId : null;
    self.state.locCurrentParentId = parentId;

    // Breadcrumb bar
    var trail = [];
    var cur = parentId ? byId[parentId] : null;
    var seen = {};
    while (cur && !seen[cur.id]) {
      seen[cur.id] = true;
      trail.unshift(cur);
      cur = cur.parentId ? byId[cur.parentId] : null;
    }
    bcHost.html(
      '<div class="loc-breadcrumb"><button type="button" class="la-bc" data-id=""><lang class="lang_store_floor">Store Floor</lang></button>' +
      trail.map(function (t) {
        return '<span class="text-muted">›</span><button type="button" class="la-bc" data-id="' + self.esc(t.id) + '">' + self.esc(t.name) + '</button>';
      }).join('') +
      '<span class="ml-auto small text-muted">Drag any box to arrange · Double-click to open inside · Positions auto-save</span></div>'
    );
    bcHost.find('.la-bc').on('click', function () {
      self.state.locCurrentParentId = $(this).data('id') || null;
      self.paintLocations($('#la_tree_search').val());
    });

    var visible = term
      ? all.filter(function (n) {
          return n.name.toLowerCase().indexOf(term) !== -1 ||
            n.barcode.toLowerCase().indexOf(term) !== -1 ||
            n.nodeType.toLowerCase().indexOf(term) !== -1;
        })
      : all.filter(function (n) { return (n.parentId || null) === parentId; });

    if (!visible.length) {
      box.html(
        '<div class="loc-canvas-wrap"><div class="loc-canvas d-flex flex-column align-items-center justify-content-center">' +
        '<div class="text-muted mb-2">' + (term ? PosnicPro.i18n.t('lang_no_matching_locations', 'No matching locations.') : PosnicPro.i18n.t('lang_this_floor_is_empty_add_rooms_shelves_boxe', 'This floor is empty. Add Rooms, Shelves, Boxes, or Empty Spaces and drag them into place.')) + '</div>' +
        (term ? '' : '<div class="d-flex" style="gap:8px"><button class="btn btn-sm btn-primary" id="la_empty_add_loc">+ Add Location</button><button class="btn btn-sm btn-outline-secondary" id="la_empty_add_space">+ Empty Space</button></div>') +
        '</div></div>'
      );
      box.find('#la_empty_add_loc').on('click', function () { self.openNodeModal(null, parentId); });
      box.find('#la_empty_add_space').on('click', function () { self.openEmptySpaceModal(parentId); });
      return;
    }

    var blocks = visible.map(function (n, idx) {
      var x = Number.isFinite(Number(n.layoutX)) && n.layoutX !== null ? Number(n.layoutX) : 20 + (idx % 4) * 220;
      var y = Number.isFinite(Number(n.layoutY)) && n.layoutY !== null ? Number(n.layoutY) : 20 + Math.floor(idx / 4) * 140;
      var w = Number.isFinite(Number(n.layoutW)) ? Math.max(120, Number(n.layoutW)) : 180;
      var h = Number.isFinite(Number(n.layoutH)) ? Math.max(80, Number(n.layoutH)) : 110;
      var isEmpty = (Number(n.totalUnits) || 0) === 0;
      var typeCls = 'type-' + String(n.nodeType || 'custom').toLowerCase().replace(/[^a-z0-9]/g, '');
      var cls = 'loc-block ' + typeCls + (isEmpty ? ' is-empty' : '') + (n.isSealedContainer ? ' is-sealed' : '');

      return (
        '<div class="' + cls + '" data-id="' + self.esc(n.id) + '" style="left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px">' +
        '<div>' +
        '<div class="loc-block-title" title="' + self.esc(n.name) + '">' + self.esc(n.name) + '</div>' +
        '<div class="small text-muted">' + self.esc(n.nodeType) + (n.isSealedContainer ? ' · Sealed' : '') + ' · <code>' + self.esc(n.barcode) + '</code></div>' +
        '</div>' +
        '<div>' +
        '<div class="loc-block-foot">' +
        '<span>' + (isEmpty ? '<em><lang class="lang_empty">Empty</lang></em>' : '<strong>' + self.esc(n.totalUnits) + '</strong> units') + '</span>' +
        '<span>' + (n.childCount ? self.esc(n.childCount) + ' inside' : '') + '</span>' +
        '</div>' +
        '<div class="loc-block-tools">' +
        '<button type="button" class="la-blk-open" data-id="' + self.esc(n.id) + '">Open</button>' +
        '<button type="button" class="la-blk-size" data-id="' + self.esc(n.id) + '" title="Cycle box size" data-t-title="lang_cycle_box_size">Size</button>' +
        '<button type="button" class="la-act-edit" data-id="' + self.esc(n.id) + '">Edit</button>' +
        '<button type="button" class="la-act-label" data-id="' + self.esc(n.id) + '">Label</button>' +
        '</div></div></div>'
      );
    }).join('');

    box.html('<div class="loc-canvas-wrap"><div class="loc-canvas" id="la_floor_canvas">' + blocks + '</div></div>');
    self.bindLocationActions(box);

    box.find('.la-blk-open').on('click', function (e) {
      e.stopPropagation();
      self.state.locCurrentParentId = $(this).data('id');
      self.paintLocations($('#la_tree_search').val());
    });
    box.find('.la-blk-size').on('click', function (e) {
      e.stopPropagation();
      var id = $(this).data('id');
      var node = self.state.nodes.find(function (n) { return n.id === id; });
      if (!node) return;
      var presets = [
        [160, 100],
        [240, 110],
        [240, 180],
        [320, 200],
      ];
      var curIdx = presets.findIndex(function (p) { return p[0] === Number(node.layoutW) && p[1] === Number(node.layoutH); });
      var next = presets[(curIdx + 1) % presets.length];
      node.layoutW = next[0];
      node.layoutH = next[1];
      self.apiPatch('/' + encodeURIComponent(id), { layoutW: next[0], layoutH: next[1] }, function () {
        self.paintLocations($('#la_tree_search').val());
      });
    });

    // Double-click opens inside the node
    box.find('.loc-block').on('dblclick', function (e) {
      if ($(e.target).closest('button').length) return;
      self.state.locCurrentParentId = $(this).data('id');
      self.paintLocations($('#la_tree_search').val());
    });

    // Smooth pointer drag-and-drop with 20px snap-to-grid + auto-save
    var canvasEl = document.getElementById('la_floor_canvas');
    box.find('.loc-block').on('pointerdown', function (e) {
      if (e.button !== 0 || $(e.target).closest('button').length) return;
      var el = this;
      var id = $(el).data('id');
      var startX = e.clientX;
      var startY = e.clientY;
      var origLeft = parseInt(el.style.left, 10) || 0;
      var origTop = parseInt(el.style.top, 10) || 0;
      var moved = false;
      $(el).addClass('dragging');
      if (el.setPointerCapture) {
        try { el.setPointerCapture(e.pointerId); } catch (_) {}
      }

      var onMove = function (ev) {
        var dx = ev.clientX - startX;
        var dy = ev.clientY - startY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
        var nx = Math.max(0, Math.round((origLeft + dx) / 20) * 20);
        var ny = Math.max(0, Math.round((origTop + dy) / 20) * 20);
        el.style.left = nx + 'px';
        el.style.top = ny + 'px';
        if (canvasEl) {
          var maxW = Math.max(960, nx + el.offsetWidth + 40);
          var maxH = Math.max(520, ny + el.offsetHeight + 40);
          canvasEl.style.minWidth = maxW + 'px';
          canvasEl.style.minHeight = maxH + 'px';
        }
      };

      var onUp = function () {
        $(el).removeClass('dragging');
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        if (!moved) return;
        var finalX = parseInt(el.style.left, 10) || 0;
        var finalY = parseInt(el.style.top, 10) || 0;
        var node = self.state.nodes.find(function (n) { return n.id === id; });
        if (node) {
          node.layoutX = finalX;
          node.layoutY = finalY;
        }
        self.apiPatch('/' + encodeURIComponent(id), { layoutX: finalX, layoutY: finalY });
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });
  },

  renderLocationBoxes: function (box, bcHost, term) {
    var self = this;
    var all = self.state.nodes || [];
    var byId = {};
    all.forEach(function (n) { byId[n.id] = n; });

    // Breadcrumb trail for current drilled-in parent
    var parentId = self.state.locCurrentParentId && byId[self.state.locCurrentParentId] ? self.state.locCurrentParentId : null;
    self.state.locCurrentParentId = parentId;

    var trail = [];
    var cur = parentId ? byId[parentId] : null;
    var seen = {};
    while (cur && !seen[cur.id]) {
      seen[cur.id] = true;
      trail.unshift(cur);
      cur = cur.parentId ? byId[cur.parentId] : null;
    }
    var bcHtml = '<div class="loc-breadcrumb"><button type="button" class="la-bc" data-id=""><lang class="lang_all_locations">All Locations</lang></button>' +
      trail.map(function (t) {
        return '<span class="text-muted">›</span><button type="button" class="la-bc" data-id="' + self.esc(t.id) + '">' + self.esc(t.name) + '</button>';
      }).join('') + '</div>';
    bcHost.html(bcHtml);
    bcHost.find('.la-bc').on('click', function () {
      self.state.locCurrentParentId = $(this).data('id') || null;
      self.paintLocations($('#la_tree_search').val());
    });

    // When searching, show all matching nodes across the whole store; otherwise direct children of current parent
    var visible = term
      ? all.filter(function (n) {
          return n.name.toLowerCase().indexOf(term) !== -1 ||
            n.barcode.toLowerCase().indexOf(term) !== -1 ||
            n.nodeType.toLowerCase().indexOf(term) !== -1;
        })
      : all.filter(function (n) { return (n.parentId || null) === parentId; });

    var cards = visible.map(function (n) {
      var isEmpty = (Number(n.totalUnits) || 0) === 0;
      var checked = self.state.selectedLabelIds[n.id] ? 'checked' : '';
      var cls = 'loc-box' + (isEmpty ? ' is-empty' : '') + (n.isSealedContainer ? ' is-sealed' : '');
      return (
        '<div class="' + cls + '" data-open-id="' + self.esc(n.id) + '">' +
        '<div class="loc-box-head">' +
        '<div class="loc-box-name">' + self.esc(n.name) + '</div>' +
        '<input type="checkbox" class="la-label-chk" data-id="' + self.esc(n.id) + '" ' + checked + ' title="Select for batch label print" data-t-title="lang_select_for_batch_label_print">' +
        '</div>' +
        '<div class="loc-box-meta">' +
        '<span class="loc-badge m-0">' + self.esc(n.nodeType) + '</span>' +
        (n.isSealedContainer ? '<span class="loc-badge sealed m-0"><lang class="lang_sealed">Sealed</lang></span>' : '') +
        '<code>' + self.esc(n.barcode) + '</code>' +
        '</div>' +
        '<div class="loc-box-stats">' +
        '<span>' + (isEmpty ? '<em class="text-muted"><lang class="lang_empty_space">Empty space</lang></em>' : '<strong>' + self.esc(n.totalUnits) + '</strong> units · ' + self.esc(n.totalSkus) + ' SKUs') + '</span>' +
        '<span class="text-muted">' + (n.childCount ? self.esc(n.childCount) + ' inside' : '') + '</span>' +
        '</div>' +
        '<div class="loc-box-actions">' +
        '<button class="btn btn-outline-primary la-act-child" data-id="' + self.esc(n.id) + '">+ Inside</button>' +
        '<button class="btn btn-outline-secondary la-act-label" data-id="' + self.esc(n.id) + '">Label</button>' +
        '<button class="btn btn-outline-secondary la-act-edit" data-id="' + self.esc(n.id) + '">Edit</button>' +
        '<button class="btn btn-outline-danger la-act-del" data-id="' + self.esc(n.id) + '">Del</button>' +
        '</div></div>'
      );
    });

    // Always offer a quick dashed tile to add a new location or empty space right here
    if (!term) {
      cards.push(
        '<button type="button" class="loc-box-add" id="la_tile_add_loc">' +
        '<span style="font-size:22px;line-height:1">+</span>' +
        '<span><lang class="lang_add_box_space_here">Add Box / Space Here</lang></span>' +
        '<small class="text-muted font-weight-normal">' + (parentId ? 'Inside ' + self.esc(byId[parentId].name) : 'Top level') + '</small>' +
        '</button>'
      );
    }

    if (!visible.length && term) {
      box.html('<div class="text-muted p-4 text-center">No locations match "' + self.esc(term) + '".</div>');
      return;
    }

    box.html('<div class="loc-box-grid">' + cards.join('') + '</div>');
    self.bindLocationActions(box);
    box.find('#la_tile_add_loc').on('click', function () {
      self.openNodeModal(null, parentId);
    });
    box.find('.loc-box').on('click', function (e) {
      if ($(e.target).closest('button,input,label').length) return;
      self.state.locCurrentParentId = $(this).data('open-id');
      self.paintLocations($('#la_tree_search').val());
    });
  },

  renderLocationTree: function (box, term) {
    var self = this;
    if (!self.state.tree.length) {
      box.html('<div class="text-muted p-4 text-center">No locations yet. Click <strong>+ Add Location</strong> to create your first Room or Space.</div>');
      return;
    }
    var rows = [];
    var walk = function (node, level) {
      var match = term
        ? (node.name.toLowerCase().indexOf(term) !== -1 || node.barcode.toLowerCase().indexOf(term) !== -1 || node.nodeType.toLowerCase().indexOf(term) !== -1)
        : false;
      var checked = self.state.selectedLabelIds[node.id] ? 'checked' : '';
      var pad = level * 20;
      var isEmpty = (Number(node.totalUnits) || 0) === 0;
      rows.push(
        '<div class="loc-tree-row' + (match ? ' match' : '') + '">' +
        '<div style="padding-inline-start:' + pad + 'px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
        '<input type="checkbox" class="la-label-chk" data-id="' + self.esc(node.id) + '" ' + checked + '>' +
        '<strong>' + self.esc(node.name) + '</strong>' +
        '<span class="loc-badge">' + self.esc(node.nodeType) + '</span>' +
        (node.isSealedContainer ? '<span class="loc-badge sealed"><lang class="lang_sealed">Sealed</lang></span>' : '') +
        (isEmpty ? '<span class="loc-badge" style="background:#f3f4f6;color:#6b7280"><lang class="lang_empty">Empty</lang></span>' : '') +
        '<code class="ml-1">' + self.esc(node.barcode) + '</code>' +
        '</div>' +
        '<div class="d-flex align-items-center flex-wrap" style="gap:4px">' +
        '<span class="text-muted small mr-2">' + self.esc(node.totalUnits) + ' units</span>' +
        '<button class="btn btn-sm btn-outline-secondary la-act-label" data-id="' + self.esc(node.id) + '">Label</button>' +
        '<button class="btn btn-sm btn-outline-primary la-act-child" data-id="' + self.esc(node.id) + '">+ Inside</button>' +
        '<button class="btn btn-sm btn-outline-secondary la-act-edit" data-id="' + self.esc(node.id) + '">Edit</button>' +
        '<button class="btn btn-sm btn-outline-danger la-act-del" data-id="' + self.esc(node.id) + '">Del</button>' +
        '</div></div>'
      );
      (node.children || []).forEach(function (c) { walk(c, level + 1); });
    };
    self.state.tree.forEach(function (r) { walk(r, 0); });
    box.html(rows.join(''));
    self.bindLocationActions(box);
  },

  bindLocationActions: function (box) {
    var self = this;
    box.find('.la-label-chk').on('change', function () {
      var id = $(this).data('id');
      if (this.checked) self.state.selectedLabelIds[id] = true;
      else delete self.state.selectedLabelIds[id];
    });
    box.find('.la-act-child').on('click', function () {
      self.openNodeModal(null, $(this).data('id'));
    });
    box.find('.la-act-edit').on('click', function () {
      var id = $(this).data('id');
      var found = self.state.nodes.find(function (n) { return n.id === id; });
      if (found) self.openNodeModal(found, found.parentId);
    });
    box.find('.la-act-label').on('click', function () {
      var id = $(this).data('id');
      var found = self.state.nodes.find(function (n) { return n.id === id; });
      if (found) self.openLabelPrintWindow([found]);
    });
    box.find('.la-act-del').on('click', function () {
      var id = $(this).data('id');
      self.apiDelete('/' + encodeURIComponent(id), function () {
        delete self.state.selectedLabelIds[id];
        self.loadTreeRows($('#la_tree_search').val());
      });
    });
  },

  openEmptySpaceModal: function (parentId) {
    var self = this;
    var existingCount = self.state.nodes.filter(function (n) { return (n.parentId || null) === (parentId || null); }).length;
    var suggested = 'Empty Space ' + (existingCount + 1);
    self.apiPost('', {
      name: suggested,
      nodeType: 'Custom',
      parentId: parentId || null,
      isSealedContainer: false,
    }, function () {
      self.loadTreeRows($('#la_tree_search').val());
    });
  },

  openNodeModal: function (existing, defaultParentId) {
    var self = this;
    var parentOpts = ['<option value="">(Root / Top Level)</option>'];
    self.state.nodes.forEach(function (n) {
      if (existing && (n.id === existing.id || String(n.path || '').indexOf(existing.path) === 0)) return;
      var sel = String(defaultParentId || '') === n.id ? 'selected' : '';
      parentOpts.push('<option value="' + self.esc(n.id) + '" ' + sel + '>' + self.esc(n.fullLabel || n.name) + ' (' + self.esc(n.barcode) + ')</option>');
    });
    var typeOpts = self.state.nodeTypes.map(function (t) {
      var sel = existing && existing.nodeType === t ? 'selected' : '';
      return '<option value="' + self.esc(t) + '" ' + sel + '>' + self.esc(t) + '</option>';
    }).join('');

    swal({
      title: existing ? PosnicPro.i18n.t('lang_edit_move_location', 'Edit / Move Location') : PosnicPro.i18n.t('lang_new_location_node', 'New Location Node'),
      html:
        '<div class="text-left">' +
        '<label class="small font-weight-bold"><lang class="lang_name_title">Name</lang></label>' +
        '<input id="la_m_name" class="form-control mb-2" value="' + self.esc(existing ? existing.name : '') + '" placeholder="e.g. Shelf A, Box 2">' +
        '<label class="small font-weight-bold"><lang class="lang_node_type">Node Type</lang></label>' +
        '<select id="la_m_type" class="form-control mb-2">' + typeOpts + '</select>' +
        '<label class="small font-weight-bold"><lang class="lang_parent_location">Parent Location</lang></label>' +
        '<select id="la_m_parent" class="form-control mb-2">' + parentOpts.join('') + '</select>' +
        '<label class="d-flex align-items-start mt-2 mb-0" style="gap:8px;cursor:pointer">' +
        '<input type="checkbox" id="la_m_sealed" style="margin-top:4px;flex:none" ' + (existing && existing.isSealedContainer ? 'checked' : '') + '>' +
        '<span class="small"><lang class="lang_sealed_container_enables_1_scan_quick_box">Sealed Container (enables 1-scan Quick Box Scan during audit)</lang></span>' +
        '</label></div>',
      showCancelButton: true,
      confirmButtonText: existing ? PosnicPro.i18n.t('lang_save_title', 'Save') : PosnicPro.i18n.t('lang_po_create', 'Create'),
      preConfirm: function () {
        var name = $('#la_m_name').val().trim();
        if (!name) {
          return Promise.reject('Name is required');
        }
        return Promise.resolve({
          name: name,
          nodeType: $('#la_m_type').val(),
          parentId: $('#la_m_parent').val() || null,
          isSealedContainer: $('#la_m_sealed').is(':checked'),
        });
      },
    }).then(function (result) {
      if (!result || result.dismiss) return;
      var payload = (result && typeof result === 'object' && 'value' in result) ? result.value : result;
      if (!payload || !payload.name) return;
      if (existing) {
        self.apiPatch('/' + encodeURIComponent(existing.id), payload, function () {
          self.loadTreeRows($('#la_tree_search').val());
        });
      } else {
        self.apiPost('', payload, function () {
          self.loadTreeRows($('#la_tree_search').val());
        });
      }
    }).catch(function () {});
  },

  printSelectedLabels: function () {
    var self = this;
    var selected = self.state.nodes.filter(function (n) { return self.state.selectedLabelIds[n.id]; });
    if (!selected.length) selected = self.state.nodes;
    if (!selected.length) return swal({ title: PosnicPro.i18n.t('lang_no_locations', 'No locations'), text: 'Create locations first.', type: 'info' });
    this.openLabelPrintWindow(selected);
  },

  openLabelPrintWindow: function (nodes) {
    var self = this;
    var cards = nodes.map(function (n, idx) {
      return (
        '<div class="la-lbl-card">' +
        '<div class="la-lbl-title">' + self.esc(n.name) + '</div>' +
        '<div class="la-lbl-meta">' + self.esc(n.nodeType) + (n.isSealedContainer ? ' · SEALED' : '') + '</div>' +
        '<svg id="la_bc_' + idx + '"></svg>' +
        '</div>'
      );
    }).join('');

    $('#la_label_modal').remove();
    $('body').append(
      '<div id="la_label_modal" class="modal fade" tabindex="-1" role="dialog" aria-modal="true">' +
      '<div class="modal-dialog modal-lg" role="document"><div class="modal-content">' +
      '<div class="modal-header"><h5 class="modal-title">Location Barcode Labels (' + nodes.length + ')</h5>' +
      '<button type="button" class="close" data-dismiss="modal" aria-label="Close" data-t-aria-label="lang_close_title">&times;</button></div>' +
      '<div class="modal-body" style="max-height:65vh;overflow:auto">' +
      '<style>' +
      '.la-lbl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px}' +
      '.la-lbl-card{border:1px dashed #666;border-radius:8px;padding:12px;text-align:center;background:#fff;page-break-inside:avoid}' +
      '.la-lbl-title{font-weight:700;font-size:14px;color:#111}.la-lbl-meta{font-size:11px;color:#555;margin-bottom:6px}' +
      '.la-lbl-card svg{max-width:100%;height:56px}' +
      '</style>' +
      '<div class="la-lbl-grid" id="la_label_grid">' + cards + '</div>' +
      '</div>' +
      '<div class="modal-footer">' +
      '<button type="button" class="btn btn-primary" id="la_label_print_btn"><lang class="lang_print_labels_2">Print Labels</lang></button>' +
      '<button type="button" class="btn btn-outline-secondary" data-dismiss="modal"><lang class="lang_close_title">Close</lang></button>' +
      '</div></div></div></div>'
    );

    nodes.forEach(function (n, idx) {
      var svg = document.getElementById('la_bc_' + idx);
      if (svg && typeof JsBarcode === 'function') {
        try {
          JsBarcode(svg, n.barcode, { format: 'CODE128', displayValue: true, fontSize: 13, margin: 4 });
        } catch (_) {}
      }
    });

    $('#la_label_print_btn').on('click', function () {
      var html = document.getElementById('la_label_grid').outerHTML;
      var old = document.getElementById('la_print_iframe');
      if (old) old.remove();
      var iframe = document.createElement('iframe');
      iframe.id = 'la_print_iframe';
      iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
      document.body.appendChild(iframe);
      var doc = iframe.contentWindow.document;
      doc.open();
      doc.write(
        '<!doctype html><html><head><title>Location Barcode Labels</title><style>' +
        'body{font-family:Arial,sans-serif;margin:14px}' +
        '.la-lbl-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}' +
        '.la-lbl-card{border:1px dashed #555;border-radius:6px;padding:10px;text-align:center;page-break-inside:avoid}' +
        '.la-lbl-title{font-weight:700;font-size:14px}.la-lbl-meta{font-size:11px;color:#555;margin-bottom:4px}' +
        '.la-lbl-card svg{max-width:100%;height:56px}' +
        '</style></head><body>' + html + '</body></html>'
      );
      doc.close();
      setTimeout(function () {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      }, 150);
    });

    if ($.fn.modal) $('#la_label_modal').modal('show');
  },

  // =========================================================================
  // 2. FAST STOCK-IN (SCAN LOC/BOX -> RAPID-FIRE SCAN PRODUCTS)
  // =========================================================================
  renderStockIn: function () {
    var self = this;
    var host = $('#location_audit_host');
    host.html(
      '<div class="loc-card">' +
      '<div class="d-flex flex-wrap justify-content-between align-items-center mb-3" style="gap:8px">' +
      '<div><h5 class="mb-0"><lang class="lang_fast_stock_in_shelf_assignment">Fast Stock-In / Shelf Assignment</lang></h5><small class="text-muted">Scan a <code>LOC-</code>/<code>BOX-</code> barcode to select the shelf, then rapid-fire scan product barcodes.</small></div>' +
      '<button class="btn btn-sm btn-outline-primary" id="la_unassigned_btn">Unassigned Products (<span id="la_unassigned_cnt">…</span>)</button>' +
      '</div>' +
      '<div class="row mb-3">' +
      '<div class="col-md-5 mb-2"><label class="small font-weight-bold"><lang class="lang_active_location">Active Location</lang></label>' +
      '<div id="la_active_stock_node" class="p-2 border rounded bg-light">Scan a location barcode to start…</div></div>' +
      '<div class="col-md-3 mb-2"><label class="small font-weight-bold"><lang class="lang_mode">Mode</lang></label>' +
      '<select id="la_stockin_mode" class="form-control">' +
      '<option value="single" data-t="lang_single_entry_no_duplicate_scan">Single entry (no duplicate scan)</option>' +
      '<option value="add">Add (+qty per scan)</option>' +
      '<option value="set" data-t="lang_set_exact_qty">Set exact qty</option>' +
      '</select></div>' +
      '<div class="col-md-2 mb-2"><label class="small font-weight-bold"><lang class="lang_qty_per_scan">Qty per scan</lang></label>' +
      '<input id="la_stockin_qty" type="number" step="0.001" min="0.001" value="1" class="form-control"></div>' +
      '</div>' +
      '<input id="la_stockin_scan" class="form-control loc-scan-input mb-3" autocomplete="off" placeholder="Scan LOC-/BOX- or Product Barcode…" data-t-placeholder="lang_scan_loc_box_or_product_barcode">' +
      '<div id="la_stockin_status" class="mb-2 small"></div>' +
      '<div id="la_stockin_log"></div>' +
      '</div>'
    );

    self.updateStockNodeBanner();
    self.refreshUnassignedCount();
    self.renderStockInLog();

    $('#la_stockin_mode').val(self.state.stockInMode).on('change', function () { self.state.stockInMode = this.value; });
    $('#la_unassigned_btn').on('click', function () { self.openUnassignedModal(); });
    $('#la_stockin_scan').on('keydown', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var code = this.value.trim();
      this.value = '';
      if (!code) return;
      self.handleStockInScan(code);
    }).trigger('focus');
  },

  updateStockNodeBanner: function () {
    var n = this.state.activeStockNode;
    var el = $('#la_active_stock_node');
    if (!el.length) return;
    if (!n) el.html('Scan a <code>LOC-</code> or <code>BOX-</code> barcode first…');
    else {
      el.html('<strong>' + this.esc(n.name) + '</strong> <code class="ml-1">' + this.esc(n.barcode) + '</code>');
      this.loadActiveNodeItems();
    }
  },

  loadActiveNodeItems: function () {
    var self = this;
    var n = self.state.activeStockNode;
    if (!n || !n.id) {
      $('#la_stockin_log').empty();
      return;
    }
    self.apiGet('/' + encodeURIComponent(n.id) + '/items', function (res) {
      var items = (res && res.data && res.data.items) || [];
      self.state.activeNodeItemsMap = {};
      items.forEach(function (it) {
        self.state.activeNodeItemsMap[String(it.productBarcode || '').toUpperCase()] = it;
      });
      if (!items.length) {
        $('#la_stockin_log').html('<div class="text-muted small p-3 border rounded">No products assigned to <strong>' + self.esc(n.name) + '</strong> yet. Scan a product barcode above.</div>');
        return;
      }
      var rows = items.map(function (it) {
        return (
          '<tr>' +
          '<td><code>' + self.esc(it.productBarcode) + '</code></td>' +
          '<td>' + self.esc(it.productName) + '</td>' +
          '<td class="text-right">' + self.esc(it.totalStock) + '</td>' +
          '<td class="text-right"><strong>' + self.esc(it.expectedQty) + '</strong></td>' +
          '<td class="text-right">' + self.esc(it.remainingAvailable) + ' left</td>' +
          '<td class="text-right" style="white-space:nowrap">' +
          '<button class="btn btn-sm btn-outline-danger la-si-rem" data-node="' + self.esc(it.nodeId) + '" data-prod="' + self.esc(it.productId) + '">Remove</button>' +
          '</td></tr>'
        );
      }).join('');
      $('#la_stockin_log').html(
        '<h6 class="mt-2">Items in ' + self.esc(n.name) + ' (' + items.length + ')</h6>' +
        '<div class="table-responsive"><table class="table table-sm"><thead><tr>' +
        '<th><lang class="lang_barcode_title">Barcode</lang></th><th><lang class="lang_product">Product</lang></th><th class="text-right"><lang class="lang_total_stock">Total Stock</lang></th><th class="text-right"><lang class="lang_assigned_here">Assigned Here</lang></th><th class="text-right"><lang class="lang_unassigned">Unassigned</lang></th><th></th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>'
      );
      $('#la_stockin_log .la-si-dec').on('click', function () {
        var code = $(this).data('code');
        var cur = Number($(this).data('qty')) || 0;
        var next = Math.max(0, Math.round((cur - 1) * 1000) / 1000);
        self.apiPost('/allocations/stock-in', { nodeId: n.id, productBarcode: code, qty: next, mode: 'set' }, function () {
          self.loadActiveNodeItems();
          self.refreshUnassignedCount();
        });
      });
      $('#la_stockin_log .la-si-inc').on('click', function () {
        var code = $(this).data('code');
        self.apiPost('/allocations/stock-in', { nodeId: n.id, productBarcode: code, qty: 1, mode: 'add' }, function () {
          self.loadActiveNodeItems();
          self.refreshUnassignedCount();
        }, function (msg) {
          self.playTone('unknown');
          $('#la_stockin_status').html('<span class="text-danger">' + self.esc(msg) + '</span>');
        });
      });
      $('#la_stockin_log .la-si-rem').on('click', function () {
        var nodeId = $(this).data('node');
        var productId = $(this).data('prod');
        self.apiPost('/allocations/remove', { nodeId: nodeId, productId: productId }, function () {
          self.loadActiveNodeItems();
          self.refreshUnassignedCount();
          $('#la_stockin_status').html('<span class="text-muted"><lang class="lang_removed_item_from_location">Removed item from location.</lang></span>');
        });
      });
    });
  },

  refreshUnassignedCount: function () {
    this.apiGet('/allocations/unassigned?limit=1', function (res) {
      var d = res && res.data;
      if (d) $('#la_unassigned_cnt').text(d.totalUnassigned + ' / ' + d.totalBarcoded);
    });
  },

  openUnassignedModal: function () {
    var self = this;
    this.apiGet('/allocations/unassigned?limit=200', function (res) {
      var d = (res && res.data) || { items: [], totalUnassigned: 0, totalBarcoded: 0 };
      var rows = d.items.map(function (it) {
        return '<tr><td><code>' + self.esc(it.barcode) + '</code></td><td>' + self.esc(it.name) + '</td><td class="text-right">' + self.esc(it.quantity) + '</td></tr>';
      }).join('');
      swal({
        title: PosnicPro.i18n.t('lang_unassigned_products', 'Unassigned Products (') + d.totalUnassigned + ' of ' + d.totalBarcoded + ')',
        width: '680px',
        html: rows
          ? '<div style="max-height:360px;overflow:auto"><table class="table table-sm text-left"><thead><tr><th><lang class="lang_barcode_title">Barcode</lang></th><th><lang class="lang_product">Product</lang></th><th class="text-right"><lang class="lang_stock">Stock</lang></th></tr></thead><tbody>' + rows + '</tbody></table></div>'
          : '<p class="text-success mb-0"><lang class="lang_all_barcoded_products_have_at_least_one_as">All barcoded products have at least one assigned location.</lang></p>',
      });
    });
  },

  handleStockInScan: function (code) {
    var self = this;
    var upper = code.toUpperCase();
    // Try location lookup first when prefix matches or no active node
    if (/^(LOC|BOX)-/.test(upper) || !self.state.activeStockNode) {
      self.apiGet('/barcode/' + encodeURIComponent(upper), function (res) {
        self.state.activeStockNode = res.data;
        self.updateStockNodeBanner();
        self.playTone('node');
        $('#la_stockin_status').html('<span class="text-primary">Switched active location to <strong>' + self.esc(res.data.name) + '</strong></span>');
      }, function () {
        if (!self.state.activeStockNode) {
          self.playTone('unknown');
          $('#la_stockin_status').html('<span class="text-danger">Unknown location barcode: ' + self.esc(upper) + '</span>');
          return;
        }
        self.postStockInProduct(code);
      });
      return;
    }
    self.postStockInProduct(code);
  },

  postStockInProduct: function (code) {
    var self = this;
    var upper = String(code || '').trim().toUpperCase();
    var qty = Number($('#la_stockin_qty').val()) || 1;
    var mode = self.state.stockInMode || 'single';

    // Single entry mode: prevent duplicate / accidental re-scan on the same shelf
    if (mode === 'single' && self.state.activeNodeItemsMap && self.state.activeNodeItemsMap[upper]) {
      var existing = self.state.activeNodeItemsMap[upper];
      self.playTone('unknown');
      $('#la_stockin_status').html(
        '<span class="text-warning"><strong>' + self.esc(existing.productName) + '</strong> (<code>' + self.esc(upper) +
        '</code>) is already assigned here (qty: <strong>' + self.esc(existing.expectedQty) +
        '</strong>). Use <strong>+</strong> / <strong>−</strong> in the table below to change quantity.</span>'
      );
      return;
    }

    self.apiPost('/allocations/stock-in', {
      nodeId: self.state.activeStockNode.id,
      productBarcode: code,
      qty: mode === 'single' ? 1 : qty,
      mode: mode,
    }, function (res) {
      var a = res.data.allocation;
      self.playTone('valid');
      self.loadActiveNodeItems();
      self.refreshUnassignedCount();
      $('#la_stockin_status').html(
        '<span class="text-success"><strong>' + self.esc(a.productName) + '</strong> → ' + self.esc(a.nodeName) +
        ' (assigned: ' + self.esc(a.expectedQty) + ' of ' + self.esc(a.totalStock) + ' stock, ' + self.esc(a.remainingAvailable) + ' left)</span>'
      );
    }, function (msg) {
      self.playTone('unknown');
      $('#la_stockin_status').html('<span class="text-danger">' + self.esc(msg) + '</span>');
    });
  },

  renderStockInLog: function () {
    this.loadActiveNodeItems();
  },

  // =========================================================================
  // 3. EYES-FREE BARCODE AUDIT + SEALED BOX + BLIND MODE + RECONCILIATION
  // =========================================================================
  renderAuditWorkspace: function () {
    var self = this;
    if (!self.state.activeAudit) {
      return self.renderStartAuditForm();
    }
    var detail = self.state.activeAudit;
    var s = detail.summary;
    var ses = detail.session;
    var host = $('#location_audit_host');
    var activeNode = self.state.activeAuditNode;

    host.html(
      '<div class="loc-card">' +
      '<div class="d-flex flex-wrap justify-content-between align-items-center mb-3" style="gap:8px">' +
      '<div><h5 class="mb-0">Audit: ' + self.esc(ses.scopeLabel) + ' <span class="loc-badge">' + self.esc(ses.status) + '</span></h5>' +
      '<span id="la_pending_sync_badge" class="badge badge-success mt-1"><lang class="lang_synced">Synced</lang></span></div>' +
      '<div class="d-flex flex-wrap" style="gap:6px">' +
      '<button class="btn btn-sm btn-outline-secondary" id="la_toggle_blind">' + (self.state.blindMode ? PosnicPro.i18n.t('lang_switch_to_admin_view', 'Switch to Admin View') : PosnicPro.i18n.t('lang_blind_staff_mode', 'Blind Staff Mode')) + '</button>' +
      (ses.status === 'in_progress' ? '<button class="btn btn-sm btn-success" id="la_commit_btn"><lang class="lang_approve_close">Approve & Close</lang></button>' : '') +
      '<a class="btn btn-sm btn-outline-primary" href="' + self.apiUrl('/audits/' + encodeURIComponent(ses.id) + '/export/csv') + '" target="_blank">CSV</a>' +
      '<a class="btn btn-sm btn-outline-primary" href="' + self.apiUrl('/audits/' + encodeURIComponent(ses.id) + '/export/pdf') + '" target="_blank">PDF</a>' +
      '<button class="btn btn-sm btn-outline-secondary" id="la_leave_audit"><lang class="lang_back_title">Back</lang></button>' +
      '</div></div>' +
      (self.state.pendingSealedNode
        ? '<div class="alert alert-warning d-flex justify-content-between align-items-center flex-wrap" style="gap:8px">' +
          '<div><strong><lang class="lang_sealed_box_scanned">Sealed Box Scanned:</lang></strong> ' + self.esc(self.state.pendingSealedNode.name) + ' (<code>' + self.esc(self.state.pendingSealedNode.barcode) + '</code>)</div>' +
          '<div style="gap:6px;display:flex">' +
          '<button class="btn btn-sm btn-primary" id="la_box_quick">1 · Quick Box Scan (count all)</button>' +
          '<button class="btn btn-sm btn-outline-dark" id="la_box_open">2 · Open & Verify</button>' +
          '</div></div>'
        : '') +
      (ses.status === 'in_progress'
        ? '<input id="la_audit_scan_input" class="form-control loc-scan-input mb-3" autocomplete="off" placeholder="Scan LOC-/BOX- or Product Barcode… (auto-focused)" data-t-placeholder="lang_scan_loc_box_or_product_barcode_auto_focus">'
        : '') +
      '<div id="la_audit_scan_feedback" class="small mb-2"></div>' +
      (self.state.blindMode
        ? '<div class="loc-blind-banner">' +
          '<div><lang class="lang_active_location_2">ACTIVE LOCATION</lang></div><div class="big">' + self.esc(activeNode ? activeNode.name + ' (' + activeNode.barcode + ')' : 'Scan a location barcode') + '</div>' +
          '<div class="mt-2">Total Scanned Units: <strong>' + self.esc(s.scannedUnits) + '</strong></div>' +
          '<div class="small mt-1" style="opacity:.8"><lang class="lang_blind_mode_active_expected_quantities_are">Blind Mode active - expected quantities are hidden.</lang></div></div>'
        : self.renderAdminAuditPanels(detail)) +
      '</div>'
    );

    self.updatePendingBadge();
    $('#la_toggle_blind').on('click', function () { self.state.blindMode = !self.state.blindMode; self.renderAuditWorkspace(); });
    $('#la_leave_audit').on('click', function () { self.state.activeAudit = null; self.renderHistory(); });
    $('#la_commit_btn').on('click', function () { self.openCommitModal(); });
    $('#la_box_quick').on('click', function () { self.resolveSealedBox('quick_box'); });
    $('#la_box_open').on('click', function () { self.resolveSealedBox('open'); });

    var scanInput = $('#la_audit_scan_input');
    if (scanInput.length) {
      scanInput.on('keydown', function (e) {
        if (self.state.pendingSealedNode && (e.key === '1' || e.key === '2')) {
          e.preventDefault();
          self.resolveSealedBox(e.key === '1' ? 'quick_box' : 'open');
          return;
        }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        var code = this.value.trim();
        this.value = '';
        if (!code) return;
        self.handleAuditScan(code);
      }).trigger('focus');
    }

    $('#location_audit_host .la-recon-tab').on('click', function () {
      self.state.reconTab = $(this).data('tab');
      self.renderAuditWorkspace();
    });
    $('#location_audit_host .la-move-misplaced').on('click', function () {
      var idx = Number($(this).data('idx'));
      var m = self.state.activeAudit.exceptions.misplaced[idx];
      if (!m) return;
      self.apiPost('/allocations/move', {
        fromNodeId: m.expectedNodeId,
        toNodeId: m.foundNodeId,
        productId: m.productId,
        productBarcode: m.productBarcode,
        qty: m.qty,
      }, function () {
        swal({ title: PosnicPro.i18n.t('lang_moved', 'Moved'), text: 'Updated location to ' + m.foundNodeName, type: 'success' });
      });
    });
  },

  renderAdminAuditPanels: function (detail) {
    var self = this;
    var s = detail.summary;
    var kpis =
      '<div class="loc-kpi-grid">' +
      '<div class="loc-kpi"><small><lang class="lang_audit_capped">Audit % (capped)</lang></small><strong>' + self.esc(s.auditPct) + '%</strong></div>' +
      '<div class="loc-kpi"><small><lang class="lang_scanned_units">Scanned Units</lang></small><strong>' + self.esc(s.scannedUnits) + '</strong></div>' +
      '<div class="loc-kpi"><small><lang class="lang_remaining">Remaining</lang></small><strong>' + self.esc(s.remainingUnits) + '</strong></div>' +
      '<div class="loc-kpi"><small><lang class="lang_missing_loss">Missing (Loss)</lang></small><strong>' + self.esc(s.missingItemsCount) + ' (' + self.esc(s.missingValue) + ')</strong></div>' +
      '<div class="loc-kpi"><small><lang class="lang_overages">Overages</lang></small><strong>' + self.esc(s.overageItemsCount) + '</strong></div>' +
      '<div class="loc-kpi"><small><lang class="lang_misplaced">Misplaced</lang></small><strong>' + self.esc(s.misplacedCount) + '</strong></div>' +
      '<div class="loc-kpi"><small><lang class="lang_unknown">Unknown</lang></small><strong>' + self.esc(s.unknownCount) + '</strong></div>' +
      '</div>';

    var nodeRows = (detail.nodeMetrics || []).map(function (n) {
      return '<tr><td>' + self.esc(n.name) + ' <span class="loc-badge">' + self.esc(n.nodeType) + '</span> <code>' + self.esc(n.barcode) + '</code></td>' +
        '<td class="text-right"><strong>' + self.esc(n.auditPct) + '%</strong></td>' +
        '<td class="text-right">' + self.esc(n.scannedUnits) + ' / ' + self.esc(n.expectedUnits) + '</td>' +
        '<td class="text-right">' + self.esc(n.remainingUnits) + '</td>' +
        '<td class="text-right">' + self.esc(n.missingValue) + '</td></tr>';
    }).join('');

    var tab = self.state.reconTab || 'missing';
    var tabs = ['missing', 'misplaced', 'overages', 'unknown', 'all'];
    var labels = {
      missing: 'Missing (' + s.missingItemsCount + ')',
      misplaced: 'Misplaced (' + s.misplacedCount + ')',
      overages: 'Overages (' + s.overageItemsCount + ')',
      unknown: 'Unknown (' + s.unknownCount + ')',
      all: 'All Items (' + s.totalLines + ')',
    };
    var nav = '<ul class="nav nav-tabs mb-2">' + tabs.map(function (t) {
      return '<li class="nav-item"><a href="#" class="nav-link la-recon-tab' + (tab === t ? ' active' : '') + '" data-tab="' + t + '" onclick="return false">' + self.esc(labels[t]) + '</a></li>';
    }).join('') + '</ul>';

    var body = '';
    if (tab === 'missing') {
      body = self.renderItemTable(detail.exceptions.missing, 'No missing products.');
    } else if (tab === 'overages') {
      body = self.renderItemTable(detail.exceptions.overages, 'No overages.');
    } else if (tab === 'all') {
      body = self.renderItemTable(detail.items, 'No items in scope.');
    } else if (tab === 'misplaced') {
      body = detail.exceptions.misplaced.length
        ? '<table class="table table-sm"><thead><tr><th><lang class="lang_barcode_title">Barcode</lang></th><th><lang class="lang_product">Product</lang></th><th class="text-right"><lang class="lang_qty_title">Qty</lang></th><th>Expected → Found</th><th></th></tr></thead><tbody>' +
          detail.exceptions.misplaced.map(function (m, i) {
            return '<tr><td><code>' + self.esc(m.productBarcode) + '</code></td><td>' + self.esc(m.productName) + '</td><td class="text-right">' + self.esc(m.qty) + '</td><td>' + self.esc(m.expectedNodeName) + ' → <strong>' + self.esc(m.foundNodeName) + '</strong></td><td class="text-right"><button class="btn btn-sm btn-outline-primary la-move-misplaced" data-idx="' + i + '">Move Location</button></td></tr>';
          }).join('') + '</tbody></table>'
        : '<div class="text-muted p-2"><lang class="lang_no_misplaced_items_detected">No misplaced items detected.</lang></div>';
    } else if (tab === 'unknown') {
      body = detail.exceptions.unknown.length
        ? '<table class="table table-sm"><thead><tr><th><lang class="lang_barcode_title">Barcode</lang></th><th class="text-right"><lang class="lang_scans">Scans</lang></th><th class="text-right"><lang class="lang_qty_title">Qty</lang></th><th><lang class="lang_last_node">Last Node</lang></th></tr></thead><tbody>' +
          detail.exceptions.unknown.map(function (u) {
            return '<tr><td><code>' + self.esc(u.barcode) + '</code></td><td class="text-right">' + self.esc(u.scanCount) + '</td><td class="text-right">' + self.esc(u.scannedQty) + '</td><td>' + self.esc(u.lastNodeName || '—') + '</td></tr>';
          }).join('') + '</tbody></table>'
        : '<div class="text-muted p-2"><lang class="lang_no_unknown_barcodes_scanned">No unknown barcodes scanned.</lang></div>';
    }

    return kpis +
      '<h6 class="mt-2">Exception Reconciliation <small class="text-muted">(exact matches hidden by default)</small></h6>' +
      nav + '<div class="table-responsive mb-3">' + body + '</div>' +
      '<h6><lang class="lang_node_by_node_progress">Node-by-Node Progress</lang></h6>' +
      '<div class="table-responsive"><table class="table table-sm"><thead><tr><th><lang class="lang_location">Location</lang></th><th class="text-right"><lang class="lang_audit">Audit %</lang></th><th class="text-right"><lang class="lang_scanned_expected">Scanned / Expected</lang></th><th class="text-right"><lang class="lang_remaining">Remaining</lang></th><th class="text-right"><lang class="lang_loss_value">Loss Value</lang></th></tr></thead><tbody>' +
      (nodeRows || '<tr><td colspan="5" class="text-muted"><lang class="lang_no_location_nodes_in_scope">No location nodes in scope.</lang></td></tr>') + '</tbody></table></div>';
  },

  renderItemTable: function (rows, emptyMsg) {
    var self = this;
    if (!rows.length) return '<div class="text-muted p-2">' + self.esc(emptyMsg) + '</div>';
    return '<table class="table table-sm"><thead><tr><th><lang class="lang_location">Location</lang></th><th><lang class="lang_barcode_title">Barcode</lang></th><th><lang class="lang_product">Product</lang></th><th class="text-right"><lang class="lang_expected">Expected</lang></th><th class="text-right"><lang class="lang_scanned">Scanned</lang></th><th class="text-right"><lang class="lang_variance">Variance</lang></th><th class="text-right"><lang class="lang_loss">Loss</lang></th></tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr><td>' + self.esc(r.nodeName) + ' <code>' + self.esc(r.nodeBarcode) + '</code></td><td><code>' + self.esc(r.productBarcode) + '</code></td><td>' + self.esc(r.productName) + '</td><td class="text-right">' + self.esc(r.expectedQty) + '</td><td class="text-right">' + self.esc(r.scannedQty) + '</td><td class="text-right">' + self.esc(r.varianceQty) + '</td><td class="text-right">' + self.esc(r.missingValue) + '</td></tr>';
      }).join('') + '</tbody></table>';
  },

  handleAuditScan: function (code) {
    var self = this;
    var upper = code.toUpperCase();
    // Check if sealed box barcode
    var matchedNode = self.state.nodes.find(function (n) { return String(n.barcode).toUpperCase() === upper; });
    if (matchedNode && matchedNode.isSealedContainer) {
      self.state.pendingSealedNode = matchedNode;
      self.playTone('node');
      self.renderAuditWorkspace();
      return;
    }
    if (matchedNode) {
      self.state.activeAuditNode = matchedNode;
      self.playTone('node');
    }
    self.enqueueScan({
      clientScanId: self.genUuid(),
      sessionId: self.state.activeAudit.session.id,
      barcode: upper,
      nodeId: self.state.activeAuditNode ? self.state.activeAuditNode.id : null,
      qty: 1,
      scannedAt: new Date().toISOString(),
    });
  },

  resolveSealedBox: function (action) {
    var self = this;
    var node = self.state.pendingSealedNode;
    self.state.pendingSealedNode = null;
    if (!node) return;
    self.state.activeAuditNode = node;
    if (action === 'quick_box') {
      self.enqueueScan({
        clientScanId: self.genUuid(),
        sessionId: self.state.activeAudit.session.id,
        barcode: node.barcode,
        nodeId: node.id,
        action: 'quick_box',
        qty: 1,
        scannedAt: new Date().toISOString(),
      });
    }
    self.renderAuditWorkspace();
  },

  flushBuffer: function () {
    var self = this;
    if (self.state.flushing || !self.state.offlineQueue.length) return;
    var sessionId = self.state.activeAudit && self.state.activeAudit.session.id;
    if (!sessionId) return;
    var batch = self.state.offlineQueue.filter(function (s) { return s.sessionId === sessionId; }).slice(0, 20);
    if (!batch.length) return;
    self.state.flushing = true;
    self.apiPost('/audits/' + encodeURIComponent(sessionId) + '/scans', { scans: batch }, function (res) {
      var doneIds = {};
      batch.forEach(function (b) { doneIds[b.clientScanId] = true; });
      self.state.offlineQueue = self.state.offlineQueue.filter(function (s) { return !doneIds[s.clientScanId]; });
      self.saveBuffer();
      self.state.flushing = false;
      var last = (res.data.results || [])[res.data.results.length - 1];
      if (last) {
        if (last.scanMode === 'unknown') self.playTone('unknown');
        else if (last.scanMode === 'node_switch' || last.scanMode === 'sealed_box') {
          self.playTone('node');
          if (last.node) self.state.activeAuditNode = last.node;
        } else self.playTone('valid');
      }
      self.state.activeAudit = res.data.detail;
      self.renderAuditWorkspace();
      if (self.state.offlineQueue.length) self.flushBuffer();
    }, function () {
      self.state.flushing = false;
      self.updatePendingBadge();
    });
  },

  renderStartAuditForm: function () {
    var self = this;
    self.fetchTree('', function (data) {
      var opts = (data.nodes || []).map(function (n) {
        return '<option value="' + self.esc(n.id) + '">' + self.esc(n.fullLabel || n.name) + ' (' + self.esc(n.barcode) + ')</option>';
      }).join('');
      $('#location_audit_host').html(
        '<div class="loc-card" style="max-width:620px">' +
        '<h5><lang class="lang_start_new_location_audit">Start New Location Audit</lang></h5>' +
        '<p class="text-muted small">Starting an audit freezes a snapshot of expected quantities so ongoing sales never corrupt your baseline.</p>' +
        '<label class="small font-weight-bold"><lang class="lang_audit_scope">Audit Scope</lang></label>' +
        '<select id="la_scope_type" class="form-control mb-2"><option value="store" data-t="lang_entire_store_all_locations">Entire Store (all locations)</option><option value="node" data-t="lang_specific_tree_node_includes_all_descendant">Specific Tree Node (includes all descendants)</option></select>' +
        '<div id="la_scope_node_wrap" style="display:none" class="mb-2"><label class="small font-weight-bold"><lang class="lang_select_location">Select Location</lang></label><select id="la_scope_node_id" class="form-control">' + opts + '</select></div>' +
        '<div class="custom-control custom-checkbox mb-2"><input type="checkbox" class="custom-control-input" id="la_blind_default"><label class="custom-control-label" for="la_blind_default"><lang class="lang_start_in_blind_staff_mode_hide_expected_qt">Start in Blind Staff Mode (hide expected qty)</lang></label></div>' +
        '<label class="small font-weight-bold"><lang class="lang_notes_optional">Notes (optional)</lang></label><input id="la_audit_notes" class="form-control mb-3" placeholder="e.g. Monthly showroom audit">' +
        '<button class="btn btn-primary" id="la_start_audit_btn"><lang class="lang_start_audit">Start Audit</lang></button></div>'
      );
      $('#la_scope_type').on('change', function () {
        $('#la_scope_node_wrap').toggle(this.value === 'node');
      });
      $('#la_start_audit_btn').on('click', function () {
        var scopeType = $('#la_scope_type').val();
        var blind = $('#la_blind_default').is(':checked');
        self.apiPost('/audits', {
          scopeType: scopeType,
          scopeNodeId: scopeType === 'node' ? $('#la_scope_node_id').val() : null,
          blindModeDefault: blind,
          notes: $('#la_audit_notes').val(),
        }, function (res) {
          self.state.activeAudit = res.data;
          self.state.blindMode = blind;
          self.state.activeAuditNode = null;
          self.renderAuditWorkspace();
        });
      });
    });
  },

  openCommitModal: function () {
    var self = this;
    var ses = self.state.activeAudit.session;
    swal({
      title: PosnicPro.i18n.t('lang_approve_close_audit', 'Approve & Close Audit'),
      html:
        '<div class="text-left">' +
        '<p class="small text-muted"><lang class="lang_enter_your_admin_manager_password_to_perma">Enter your admin/manager password to permanently archive this audit report.</lang></p>' +
        '<label class="small font-weight-bold"><lang class="lang_adminpass_title">Admin Password</lang></label>' +
        '<input id="la_admin_pw" type="password" class="form-control mb-2" placeholder="Password" data-t-placeholder="lang_password_title">' +
        '<label class="d-flex align-items-start mt-2 mb-0" style="gap:8px;cursor:pointer">' +
        '<input type="checkbox" id="la_apply_live" style="margin-top:4px;flex:none">' +
        '<span class="small"><lang class="lang_apply_approved_variances_to_live_inventory">Apply approved variances to live inventory &amp; Stock Logs</lang></span>' +
        '</label></div>',
      showCancelButton: true,
      confirmButtonText: 'Approve & Archive',
      preConfirm: function () {
        var pw = $('#la_admin_pw').val();
        if (!pw) {
          return Promise.reject('Admin password is required');
        }
        return Promise.resolve({ adminPassword: pw, applyToLiveInventory: $('#la_apply_live').is(':checked') });
      },
    }).then(function (result) {
      if (!result || result.dismiss) return;
      var payload = (result && typeof result === 'object' && 'value' in result) ? result.value : result;
      if (!payload || !payload.adminPassword) return;
      self.apiPost('/audits/' + encodeURIComponent(ses.id) + '/commit', payload, function (res) {
        self.state.activeAudit = res.data.detail;
        swal({ title: PosnicPro.i18n.t('lang_audit_completed', 'Audit Completed'), text: 'Permanently archived (' + res.data.appliedAdjustmentsCount + ' stock adjustments applied).', type: 'success' });
        self.renderAuditWorkspace();
      });
    }).catch(function () {});
  },

  // =========================================================================
  // 4. PERMANENT AUDIT HISTORY
  // =========================================================================
  renderHistory: function () {
    var self = this;
    $('#location_audit_host').html(
      '<div class="loc-card">' +
      '<div class="d-flex justify-content-between align-items-center mb-3">' +
      '<h5 class="mb-0"><lang class="lang_permanent_audit_history">Permanent Audit History</lang></h5>' +
      '<button class="btn btn-sm btn-primary" id="la_hist_new">+ Start New Audit</button>' +
      '</div><div id="la_history_list">Loading audit history…</div></div>'
    );
    $('#la_hist_new').on('click', function () { self.state.activeAudit = null; self.openView('audit'); });
    this.apiGet('/audits', function (res) {
      var rows = (res && res.data) || [];
      if (!rows.length) {
        $('#la_history_list').html('<div class="text-muted p-4 text-center"><lang class="lang_no_location_audits_yet">No location audits yet.</lang></div>');
        return;
      }
      var html = rows.map(function (r) {
        var pct = r.summary ? r.summary.auditPct + '%' : 'In progress';
        var loss = r.summary ? r.summary.missingValue : '—';
        return '<tr><td>' + self.esc(moment(r.startedAt).format('LLL')) + '</td><td>' + self.esc(r.scopeLabel) + '</td><td><span class="loc-badge">' + self.esc(r.status) + '</span></td><td class="text-right">' + self.esc(pct) + '</td><td class="text-right">' + self.esc(loss) + '</td>' +
          '<td class="text-right"><button class="btn btn-sm btn-outline-primary la-open-audit" data-id="' + self.esc(r.id) + '">Open</button> ' +
          '<a class="btn btn-sm btn-outline-secondary" href="' + self.apiUrl('/audits/' + encodeURIComponent(r.id) + '/export/csv') + '" target="_blank">CSV</a> ' +
          '<a class="btn btn-sm btn-outline-secondary" href="' + self.apiUrl('/audits/' + encodeURIComponent(r.id) + '/export/pdf') + '" target="_blank">PDF</a></td></tr>';
      }).join('');
      $('#la_history_list').html('<div class="table-responsive"><table class="table table-sm"><thead><tr><th><lang class="lang_started">Started</lang></th><th><lang class="lang_scope">Scope</lang></th><th><lang class="lang_userstatus">Status</lang></th><th class="text-right"><lang class="lang_audit">Audit %</lang></th><th class="text-right"><lang class="lang_loss_value">Loss Value</lang></th><th></th></tr></thead><tbody>' + html + '</tbody></table></div>');
      $('.la-open-audit').on('click', function () {
        var id = $(this).data('id');
        self.apiGet('/audits/' + encodeURIComponent(id), function (d) {
          self.state.activeAudit = d.data;
          self.state.blindMode = false;
          self.openView('audit');
        });
      });
    });
  },
};
