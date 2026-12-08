// Pruebas de la navegación dentro de la vista ampliada (lightbox, jsdom).
// Carga public/index.html + public/app.js como <script> clásico (igual
// que el navegador), con fetch simulado. Comprueba (2026-12-08, Orlan):
//  1) Al abrir una foto del álbum se muestra el contador (ej. 2 / 10) y
//     los botones ‹ ›; en la primera ‹ está apagado y en la última ›.
//  2) Picar › cambia a la siguiente foto (imagen, dorsal y precio) sin
//     cerrar la vista ampliada, y no apila entradas en el historial.
//  3) Las flechas del teclado (← →) pasan de foto.
//  4) Deslizar con el dedo a la izquierda/derecha pasa de foto; el
//     deslizamiento vertical y el gesto con dos dedos no pasan.
//  5) En los resultados de la búsqueda por dorsal (5 fotos) se navega
//     solo dentro de esos 5, no del álbum completo.
//  6) Con una sola foto no se muestran los botones de navegación.
const { JSDOM } = require('/home/hatch/workspace/onlyclick-form-fotografos/node_modules/jsdom');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ FAIL: ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const EV3 = { id: 3, photographerId: 1, name: 'Triatlon/Duatlón TRIJEX', sport: 'Carrera', eventDate: '2026-11-15', location: 'Ensenada', freeMode: true, priceMxn: 20, photoCount: 10 };
const PHOTOS = Array.from({ length: 10 }, (_, i) => ({
  id: 101 + i, eventId: 3, bibs: ['058'], freeMode: true, priceMxn: 20,
  photographerName: 'Only Dust', owned: false, eventName: 'Triatlon/Duatlón TRIJEX',
}));
const SEARCH5 = Array.from({ length: 5 }, (_, i) => ({
  id: 201 + i, eventId: 3, bibs: ['058'], freeMode: true, priceMxn: 20,
  photographerName: 'Only Dust', owned: false, eventName: 'Triatlon/Duatlón TRIJEX',
}));

function makeMock() {
  return async (url, fetchOpts) => {
    const [p] = String(url).split('?');
    if (p === '/api/auth-status') return { ok: true, json: async () => ({ user: null }) };
    if (p === '/api/events') return { ok: true, json: async () => ({ events: [EV3] }) };
    if (p === '/api/event-get') return { ok: true, json: async () => ({ event: EV3, photos: PHOTOS.map(x => ({ ...x })), photographerName: 'Only Dust', participants: [{ photographerId: 1, displayName: 'Only Dust', photoCount: 10, priceMxn: 20 }], isOfficial: true, isShared: false, isParticipant: false, myPrice: null, tipClabe: '', tipName: 'Only Dust' }) };
    if (p === '/api/search') return { ok: true, json: async () => ({ photos: SEARCH5.map(x => ({ ...x })) }) };
    if (p === '/api/track-view') return { ok: true, json: async () => ({ ok: true }) };
    if (p === '/api/checkout-status') return { ok: true, json: async () => ({ photos: [] }) };
    return { ok: true, json: async () => ({}) };
  };
}

async function boot() {
  const dom = new JSDOM(html, { url: 'https://onlyclick-zeta.vercel.app/', runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  const d = window.document;
  window.fetch = makeMock();
  window.URL.createObjectURL = () => 'blob:fake';
  window.URL.revokeObjectURL = () => {};
  window.open = () => null;
  window.confirm = () => true;
  window.alert = () => {};
  window.HTMLElement.prototype.scrollIntoView = function () {};
  const s = d.createElement('script');
  s.textContent = appJs;
  d.body.appendChild(s);
  await sleep(400); // arranque: refreshAuth + loadHome
  return { window, d };
}

function lbImgId(d) {
  const src = d.querySelector('#lbImg').src || '';
  const m = src.match(/id=(\d+)/);
  return m ? Number(m[1]) : null;
}
function swipe(d, lbEl, x0, y0, x1, y1, touches) {
  const ts = new d.defaultView.Event('touchstart', { bubbles: true });
  ts.touches = touches || [{ clientX: x0, clientY: y0 }];
  lbEl.dispatchEvent(ts);
  const te = new d.defaultView.Event('touchend', { bubbles: true });
  te.changedTouches = [{ clientX: x1, clientY: y1 }];
  lbEl.dispatchEvent(te);
}
function key(d, k) {
  d.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', { key: k, bubbles: true }));
}

(async () => {
  const { window, d } = await boot();
  const lbEl = d.querySelector('#lightbox');

  // A) Álbum: abrir la 2a foto (102) picando su tarjeta.
  await window.loadEventDetail(3);
  await sleep(50);
  const card102 = d.querySelector('img[data-open="102"]');
  check('álbum: la tarjeta de la foto 102 existe', !!card102);
  card102.click();
  await sleep(20);
  check('álbum: se abre la foto 102 en la vista ampliada', lbImgId(d) === 102, lbImgId(d));
  check('álbum: contador 2 / 10', d.querySelector('#lbCounter').textContent === '2 / 10', d.querySelector('#lbCounter').textContent);
  check('álbum: botón › visible y activo', d.querySelector('#lbNext').style.display !== 'none' && !d.querySelector('#lbNext').disabled);
  check('álbum: botón ‹ visible y activo en la 2a foto', !d.querySelector('#lbPrev').disabled);
  check('álbum: la info muestra el dorsal 058', d.querySelector('#lbInfo').textContent.includes('058'), d.querySelector('#lbInfo').textContent);

  // B) Botón ›: pasa a la 103 sin cerrar y sin apilar historial.
  const histBefore = window.history.length;
  d.querySelector('#lbNext').click();
  await sleep(20);
  check('botón ›: cambia a la foto 103', lbImgId(d) === 103, lbImgId(d));
  check('botón ›: contador 3 / 10', d.querySelector('#lbCounter').textContent === '3 / 10', d.querySelector('#lbCounter').textContent);
  check('botón ›: la vista ampliada sigue abierta', d.querySelector('#lightbox').style.display === 'flex', d.querySelector('#lightbox').style.display);
  check('botón ›: no apila historial (misma longitud)', window.history.length === histBefore, { antes: histBefore, ahora: window.history.length });
  check('botón ›: la info se actualiza ($20 MXN, gratis)', d.querySelector('#lbInfo').textContent.includes('Descarga gratis'), d.querySelector('#lbInfo').textContent);

  // C) Teclado: → a la 104, ← de vuelta a la 103.
  key(d, 'ArrowRight');
  await sleep(20);
  check('teclado →: pasa a la foto 104', lbImgId(d) === 104, lbImgId(d));
  key(d, 'ArrowLeft');
  await sleep(20);
  check('teclado ←: vuelve a la foto 103', lbImgId(d) === 103, lbImgId(d));

  // D) Deslizar: a la izquierda pasa a la 104; a la derecha vuelve a la 103.
  swipe(d, lbEl, 300, 200, 200, 200);
  await sleep(20);
  check('deslizar ←: pasa a la foto 104', lbImgId(d) === 104, lbImgId(d));
  swipe(d, lbEl, 200, 200, 300, 200);
  await sleep(20);
  check('deslizar →: vuelve a la foto 103', lbImgId(d) === 103, lbImgId(d));

  // E) Deslizar vertical y con dos dedos no pasan de foto.
  swipe(d, lbEl, 200, 200, 210, 320);
  await sleep(20);
  check('deslizar vertical: no cambia de foto', lbImgId(d) === 103, lbImgId(d));
  swipe(d, lbEl, 300, 200, 200, 200, [{ clientX: 300, clientY: 200 }, { clientX: 320, clientY: 220 }]);
  await sleep(20);
  check('dos dedos: no cambia de foto', lbImgId(d) === 103, lbImgId(d));

  // F) Bordes: en la última › apagado y no avanza; en la primera ‹ apagado.
  window.openLightbox(PHOTOS[9], PHOTOS);
  await sleep(20);
  check('borde final: se abre la última (110)', lbImgId(d) === 110, lbImgId(d));
  check('borde final: botón › apagado', d.querySelector('#lbNext').disabled);
  d.querySelector('#lbNext').click();
  await sleep(20);
  check('borde final: picar › no avanza', lbImgId(d) === 110, lbImgId(d));
  window.openLightbox(PHOTOS[0], PHOTOS);
  await sleep(20);
  check('borde inicial: se abre la primera (101)', lbImgId(d) === 101, lbImgId(d));
  check('borde inicial: botón ‹ apagado', d.querySelector('#lbPrev').disabled);
  window.lightboxStep(-1);
  await sleep(20);
  check('borde inicial: ir atrás no retrocede', lbImgId(d) === 101, lbImgId(d));

  // G) Búsqueda por dorsal: 5 fotos, se navega solo dentro de esas 5.
  window.closeLightbox();
  await sleep(20);
  await window.runBibSearch('058');
  await sleep(50);
  const cards = d.querySelectorAll('#searchResults img[data-open]');
  check('búsqueda por dorsal: 5 fotos en los resultados', cards.length === 5, cards.length);
  d.querySelector('#searchResults img[data-open="202"]').click();
  await sleep(20);
  check('búsqueda: se abre la 202 con contador 2 / 5', lbImgId(d) === 202 && d.querySelector('#lbCounter').textContent === '2 / 5', { img: lbImgId(d), contador: d.querySelector('#lbCounter').textContent });
  d.querySelector('#lbNext').click();
  await sleep(20);
  check('búsqueda: › pasa a la 203 (dentro de los 5)', lbImgId(d) === 203, lbImgId(d));
  window.openLightbox(SEARCH5[4], SEARCH5);
  await sleep(20);
  check('búsqueda: en la última de los 5 (205) › apagado', lbImgId(d) === 205 && d.querySelector('#lbNext').disabled, lbImgId(d));

  // H) Una sola foto: no se muestran los botones ni el contador.
  window.openLightbox(PHOTOS[0], [PHOTOS[0]]);
  await sleep(20);
  check('una foto: botones ‹ › ocultos', d.querySelector('#lbPrev').style.display === 'none' && d.querySelector('#lbNext').style.display === 'none');
  check('una foto: contador oculto', d.querySelector('#lbCounter').style.display === 'none');

  console.log(`\nlightbox-nav.test.js: ${pass} pasaron, ${fail} fallaron.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERROR DEL TEST:', e); process.exit(1); });
