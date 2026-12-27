const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const { assess, payload, generateBarcode } = require('../frontend/static/script/js/modules/js/items_v2');
const base = { name: 'Tea', price: '25', cost: '', quantity: '', kind: 'product', stock: 'tracked', zeroStock: '', confirmZero: false, barcode: '', sku: '', description: '', taxType: 'inclusive' };

test('name alone cannot silently create a zero-price item', () => {
  assert.equal(assess({ ...base, price: '' }).field, 'iv2-confirm-zero');
});
test('zero stock needs an explicit choice even after confirming zero price', () => {
  assert.equal(assess({ ...base, price: '', confirmZero: true }).field, 'iv2-zero-stock');
});
test('save for later does not enable negative stock', () => {
  const item = payload({ ...base, price: '', confirmZero: true, zeroStock: 'later' });
  assert.equal(item.selling_price, 0); assert.equal(item.inventory, true); assert.equal(item.negative_stock, false);
});
test('untracked goods are products, not services, and do not retain stale quantities', () => {
  const item = payload({ ...base, stock: 'untracked', quantity: '17' });
  assert.equal(item.item_kind, 'product'); assert.equal(item.inventory, false); assert.equal(item.available_quantity, 0);
});
test('below-zero sales are enabled only by the explicit item choice', () => {
  assert.equal(payload({ ...base, zeroStock: 'negative' }).negative_stock, true);
  assert.equal(payload({ ...base, quantity: '2' }).negative_stock, false);
});
test('services cannot accidentally track stock', () => {
  assert.equal(payload({ ...base, kind: 'service' }).inventory, false);
});
test('invalid and negative prices and stock are blocked', () => {
  for (const price of ['-1', 'Infinity', 'bad']) assert.ok(assess({ ...base, price }).error);
  for (const quantity of ['-1', 'Infinity', 'bad']) assert.equal(assess({ ...base, quantity }).field, 'iv2-quantity');
});
test('tax and item codes use the existing API contract', () => {
  const item = payload({ ...base, quantity: '3', taxId: 'tax', taxName: 'GST', taxRate: '5', taxType: 'exclusive', sku: ' TE ', barcode: '12345' });
  assert.equal(item.tax, 5); assert.equal(item.tax_type, 'exclusive'); assert.equal(item.sku_id, 'TE'); assert.equal(item.available_quantity, 3);
});

const { list, combinations, validGtin } = require('../frontend/static/script/js/modules/js/items-v2-details');
test('open-price items explicitly defer price entry to the cashier', () => {
  assert.equal(assess({ ...base, price: '', openPrice: true, stock: 'untracked' }).error, undefined);
});
test('variant generation trims, deduplicates and combines values', () => {
  assert.deepEqual(list(' S, M, S, '), ['S','M']);
  assert.deepEqual(combinations('S,M', 'Blue, White'), ['S / Blue','S / White','M / Blue','M / White']);
});
test('optional GTIN validates length and check digit', () => {
  assert.equal(validGtin(''), true);
  assert.equal(validGtin('4006381333931'), true);
  assert.equal(validGtin('4006381333932'), false);
  assert.equal(validGtin('SOAP-123'), false);
});

test('all standard item edit and duplicate entry points use the new editor', () => {
    const source = require('node:fs').readFileSync('frontend/static/script/js/modules/js/items.js', 'utf8');
    for (const method of ['showEdit', 'editItem']) {
        assert.match(source, new RegExp(method + ': function \\(id\\) \\{\\s*(?:return )?PosnicPro.items_v2.showEdit\\(id\\)'));
    }
    for (const method of ['showClone', 'cloneItem']) {
        assert.match(source, new RegExp(method + ': function \\(id\\) \\{\\s*(?:return )?PosnicPro.items_v2.showClone\\(id\\)'));
    }
});

test('generateBarcode produces valid in-store EAN-13 codes with 200 prefix', () => {
  for (let i = 0; i < 10; i += 1) {
    const code = generateBarcode();
    assert.match(code, /^200\d{10}$/);
    assert.equal(validGtin(code), true);
  }
});

function bootItemsV2Dom() {
  const html = '<!doctype html><html><body>' + fs.readFileSync('frontend/modules/items_v2.html', 'utf8') + '</body></html>';
  const dom = new JSDOM(html, { url: 'http://localhost:3000/public/dashboard.html' });
  const $ = require('jquery')(dom.window);
  const requests = [];
  const PosnicPro = {
    local: { get: (k) => ({ currencySign: '$', tax_type: 'inclusive', username: 'admin', branch_id_set: 'b1' })[k] || null },
    i18n: { t: (_k, fallback) => fallback },
    HideSideBarModal: () => {},
    aclLoaded: () => true,
    checkAccess: () => true,
    get: (p, ok, fail, last) => {
      if (typeof p === 'string') { ok = fail; fail = last; p = { url: p }; }
      const url = String(p.url || '');
      if (url.includes('getTaxAll')) return ok({ data: [] });
      if (url.includes('Unit')) return ok({ suggestions: [] });
      if (url.includes('Suppliers')) return ok({ suggestions: [] });
      if (url.includes('Category')) return ok({ suggestions: [] });
      return ok({ type: 'success', data: [] });
    },
    post: (p, ok) => ok({ type: 'success', data: { total: 25 } }),
    request: (p, ok) => {
      const body = JSON.parse(p.data);
      requests.push(body);
      ok({ type: 'success', data: { id: 'item-1', itemid: body.sku_id || '1', barcode_id: body.barcode_id } });
    },
  };
  dom.window.PosnicPro = PosnicPro;
  dom.window.jQuery = dom.window.$ = $;
  dom.window.Element.prototype.scrollIntoView = () => {};
  const run = (file) => new dom.window.Function(
    'PosnicPro', '$', 'document', 'window', 'globalThis', 'localStorage', 'MutationObserver', 'Option', 'Event',
    fs.readFileSync(file, 'utf8')
  )(PosnicPro, $, dom.window.document, dom.window, dom.window, dom.window.localStorage, dom.window.MutationObserver, dom.window.Option, dom.window.Event);
  run('api/src/utils/item-localization.js');
  run('frontend/static/script/js/modules/js/item-translations-v2.js');
  run('frontend/static/script/js/modules/js/items-v2-details.js');
  run('frontend/static/script/js/modules/js/items-v2-workspace.js');
  run('frontend/static/script/js/modules/js/items_v2.js');
  return { dom, PosnicPro, requests };
}

test('Generate button creates an in-store EAN-13 and unchecks Same as SKU', () => {
  const { dom, PosnicPro } = bootItemsV2Dom();
  const doc = dom.window.document;
  PosnicPro.items_v2.showAdd();
  doc.getElementById('iv2-same-sku').checked = true;
  doc.getElementById('iv2-same-sku').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  doc.getElementById('iv2-generate-barcode').click();
  const code = doc.getElementById('iv2-barcode').value;
  assert.match(code, /^200\d{10}$/);
  assert.equal(validGtin(code), true);
  assert.equal(doc.getElementById('iv2-same-sku').checked, false);
  dom.window.close();
});

test('saving a new item with blank barcode auto-generates EAN-13, while custom barcodes are kept', async () => {
  const { dom, PosnicPro, requests } = bootItemsV2Dom();
  const doc = dom.window.document;
  PosnicPro.items_v2.showAdd();
  doc.getElementById('iv2-name').value = 'Coffee';
  doc.getElementById('iv2-price').value = '15';
  doc.getElementById('iv2-quantity').value = '5';
  doc.getElementById('iv2-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests.length, 1);
  assert.match(requests[0].barcode_id, /^200\d{10}$/);
  assert.equal(validGtin(requests[0].barcode_id), true);
  assert.equal(requests[0].auto_barcode, true);
  assert.match(doc.getElementById('iv2-success').textContent, new RegExp(requests[0].barcode_id));

  doc.querySelector('#iv2-success button').click();
  doc.getElementById('iv2-name').value = 'Manual barcode item';
  doc.getElementById('iv2-price').value = '20';
  doc.getElementById('iv2-quantity').value = '2';
  doc.getElementById('iv2-barcode').value = 'CUSTOM-999';
  doc.getElementById('iv2-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].barcode_id, 'CUSTOM-999');
  assert.equal(requests[1].auto_barcode, undefined);
  dom.window.close();
});
