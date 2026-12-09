// Prueba de frontend: el panel pide todo en paralelo (jsdom).
// Carga public/index.html + public/app.js como <script> clásico (igual
// que el navegador), con fetch simulado. Comprueba:
// - Al abrir el panel del dueño, las 14 peticiones (events, sales,
//   stats, my-earnings, payouts-summary, payouts-history,
//   list-photographers, list-applications, plan-status, plan-payments,
//   list-organizers, organizer-payout-requests, onsite-fee-payments,
//   count-users)
//   salen TODAS antes de que responda ninguna (antes iban una por una).
// - Mientras espera ya se ve la cáscara del panel en lista (secciones
//   PANEL FOTÓGRAFO, etc.) y las secciones dicen "Cargando…".
// NOTA DE PORTE (2026-11-20): el rediseño del panel en lista (18 nov,
// aprobado por Orlan y confirmado en su teléfono) dibuja las secciones
// de inmediato y ya no usa el texto "Cargando panel…"; la fila de ventas
// ahora se llama "Fotos vendidas" (antes "Descargas y ventas"). Las 8
// peticiones en paralelo y el dibujo completo al responder no cambiaron.
// - Al responder todas, el panel se dibuja completo (botones,
//   Ventas, Estadísticas, Fotógrafos, Gestión).
// - Para una fotógrafa no-dueña solo salen 5 peticiones (sin las de
//   dueño) y el panel se dibuja igual.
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

const ORLAN = { id: 1, name: 'Ricardo Orlan López Velázquez', email: 'orlan@test.mx', role: 'photographer', isOwner: true, approved: true };
const SANDY = { id: 3, name: 'Sandy Tenorio', email: 'sandy@test.mx', role: 'photographer', isOwner: false, approved: true };

const PANEL_DATA = {
  '/api/events': { events: [{ id: 3, name: 'Triatlon/Duatlón TRIJEX', photographerId: 1, freeMode: true, priceMxn: 20, photoCount: 649, joined: false }] },
  '/api/sales': { sales: [], totalDownloads: 178, freeDownloads: 178, revenue: 0 },
  '/api/stats': { totals: { photoViews: 19, uniqueViewers: 12, eventViews: 3, totalDownloads: 178, freeDownloads: 178, revenue: 0 }, events: [], topPhotos: [], topBibs: [] },
  '/api/my-earnings': { totalSold: 0, clipFee: 0, orlanFee: 0, photographerShare: 0, pendingBalance: 0, paidShare: 0, lastPayout: null },
  '/api/payouts-summary': { totals: { totalSold: 0, clipFee: 0, orlanFee: 0, photographerShare: 0, pendingBalance: 0 }, photographers: [] },
  '/api/payouts-history': { payouts: [] },
  '/api/list-photographers': { photographers: [{ id: 1, name: 'Ricardo Orlan López Velázquez', email: 'orlan@test.mx', eventCount: 1, totalSold: 0, isOwner: true, approved: true, hasApplication: true }] },
  '/api/list-applications': { applications: [] },
  '/api/plan-status': { plan: 'gratis', label: 'Gratis', commissionRate: 0.15, monthlyFee: 0, uploadCap: 2000, uploadsUsed: 0, uploadsLeft: 2000, expiresAt: null, graceUntil: null, status: 'active', pendingPayment: null, plans: [{ id: 'gratis', label: 'Gratis', commissionRate: 0.15, monthlyFee: 0, uploadCap: 2000 }, { id: 'lite', label: 'Lite', commissionRate: 0.10, monthlyFee: 299, uploadCap: 4000 }, { id: 'pro', label: 'Pro', commissionRate: 0.07, monthlyFee: 499, uploadCap: 9000 }] },
  '/api/plan-payments': { planPayments: [] },
  '/api/list-organizers': { organizers: [] },
  '/api/organizer-payout-requests': { requests: [] },
  '/api/onsite-fee-payments': { feePayments: [] },
  '/api/count-users': { total: 5, fotografos: 4, atletas: 0, organizadores: 1, otros: 0 },
};
const PANEL_ROUTES = Object.keys(PANEL_DATA);
const OWNER_ONLY = ['/api/payouts-summary', '/api/payouts-history', '/api/list-photographers', '/api/list-applications', '/api/plan-payments', '/api/onsite-fee-payments', '/api/count-users'];

async function boot(user) {
  const calls = [];
  let pending = [];
  let defer = false;
  const dom = new JSDOM(html, { url: 'https://onlyclick-zeta.vercel.app/', runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  const d = window.document;
  window.fetch = async (url, opts) => {
    const [p] = String(url).split('?');
    calls.push(p);
    if (defer && PANEL_DATA[p]) {
      return new Promise(res => pending.push(() => res({ ok: true, json: async () => PANEL_DATA[p] })));
    }
    if (p === '/api/auth-status') return { ok: true, json: async () => ({ user }) };
    if (PANEL_DATA[p]) return { ok: true, json: async () => PANEL_DATA[p] };
    return { ok: true, json: async () => ({}) };
  };
  window.URL.createObjectURL = () => 'blob:fake';
  window.URL.revokeObjectURL = () => {};
  window.open = () => null;
  window.confirm = () => true;
  window.alert = () => {};
  window.HTMLElement.prototype.scrollIntoView = function () {};
  const s = d.createElement('script');
  s.textContent = appJs;
  d.body.appendChild(s);
  await sleep(400);
  return {
    window, d, calls,
    startDeferring() { defer = true; calls.length = 0; pending = []; },
    releaseAll() { const fns = pending; pending = []; fns.forEach(f => f()); },
  };
}

(async () => {
  // 1) Dueño: las 13 salen a la vez.
  {
    const t = await boot(ORLAN);
    const box = t.d.querySelector('#photoPanel');
    t.startDeferring();
    const loading = t.window.loadPhotographer();
    await sleep(200);
    check('dueño: las 14 peticiones ya salieron sin responder ninguna', t.calls.length === 14, t.calls);
    check('dueño: son las 14 rutas del panel', PANEL_ROUTES.every(r => t.calls.includes(r)) && t.calls.length === PANEL_ROUTES.length, t.calls);
    check('dueño: mientras espera ya se ve la cáscara del panel y "Cargando…"', box.innerHTML.includes('PANEL FOTÓGRAFO') && box.innerHTML.includes('Cargando…'), box.innerHTML.slice(0, 120));
    t.releaseAll();
    await loading;
    await sleep(100);
    check('dueño: el panel se dibuja (Crear evento)', box.innerHTML.includes('Crear evento'), box.innerHTML.slice(0, 200));
    check('dueño: se ve Fotos vendidas', box.innerHTML.includes('Fotos vendidas'));
    check('dueño: se ve Estadísticas', box.innerHTML.includes('Estadísticas'));
    check('dueño: se ve Fotógrafos / Pagos a fotógrafos', box.innerHTML.includes('Pagos a fotógrafos'));
    check('dueño: se ve Total de cuentas con desglose', box.innerHTML.includes('Total de cuentas') && box.innerHTML.includes('Fotógrafos') && box.innerHTML.includes('Atletas') && box.innerHTML.includes('Organizadores'));
    check('dueño: ya no está el "Cargando panel…"', !box.innerHTML.includes('Cargando panel'));
  }

  // 2) No-dueña: solo 5 peticiones, sin las de dueño.
  {
    const t = await boot(SANDY);
    const box = t.d.querySelector('#photoPanel');
    t.startDeferring();
    const loading = t.window.loadPhotographer();
    await sleep(200);
    check('Sandy: solo 5 peticiones', t.calls.length === 5, t.calls);
    check('Sandy: ninguna es de dueño', OWNER_ONLY.every(r => !t.calls.includes(r)), t.calls);
    t.releaseAll();
    await loading;
    await sleep(100);
    check('Sandy: el panel se dibuja (Crear evento)', box.innerHTML.includes('Crear evento'));
    check('Sandy: se ve Mis ganancias', box.innerHTML.includes('Mis ganancias'));
  }

  console.log(`\nResultado: ${pass} pasaron, ${fail} fallaron.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERROR:', e); process.exit(1); });
