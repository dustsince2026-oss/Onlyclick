// Pruebas de notificaciones push web (Orlan, 2026-11-30): VAPID manual
// sin librerías (RFC 8292 + RFC 8291, solo node:crypto). Reglas:
// - El JWT VAPID se verifica con la llave pública (aud, exp 12 h, sub).
// - El payload cifrado hace round-trip: se cifra con la llave pública
//   de la suscripción y se descifra con su privada.
// - push-subscribe exige sesión y rechaza endpoint inválido; es
//   idempotente por endpoint (dos suscripciones iguales = una fila).
// - push-status / push-unsubscribe / push-test (solo dueño) funcionan.
// - notifyOwner dispara el push (solicitud de fotógrafo nueva) y la
//   venta confirmada avisa al dueño UNA vez ("Venta nueva: $X").
// - Sin llaves VAPID el envío es no-op y nada se rompe.
// - Frontend: el botón sale en el panel del dueño y también en Mi
//   cuenta y en Notificaciones para atletas y fotógrafos (2026-12-07);
//   el permiso nunca se pide automático al cargar. No toca la red ni
//   usa credenciales reales.
// - Aviso del dueño: el fan-out push llega a la audiencia suscrita
//   (atletas / fotógrafos / todos), nunca al autor; sin suscripción,
//   solo campanita.
'use strict';
const crypto = require('crypto');
const path = require('path');
const { JSDOM, VirtualConsole } = require('/home/hatch/workspace/onlyclick-form-fotografos/node_modules/jsdom');
const fs = require('fs');

process.env.AUTH_SECRET = 'test-secret-onlyclick';
process.env.CLIP_API_KEY = 'test-clip-key';
process.env.CLIP_API_SECRET = 'test-clip-secret';
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';

const libDir = path.join(__dirname, '..', 'api', '_lib');
const handlersPath = path.join(libDir, 'handlers.js');
const storePath = path.join(libDir, 'store.js');
const mailerPath = path.join(libDir, 'mailer.js');
const clipPath = path.join(libDir, 'clip.js');
const pushPath = path.join(libDir, 'push.js');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
const handlersSrc = fs.readFileSync(handlersPath, 'utf8');
const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

// Llaves VAPID de prueba (par P-256 nuevo en cada corrida).
const vapidKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const vapidPubJwk = vapidKeys.publicKey.export({ format: 'jwk' });
const vapidPrivJwk = vapidKeys.privateKey.export({ format: 'jwk' });
const VAPID_PUB = Buffer.concat([Buffer.from([0x04]), Buffer.from(vapidPubJwk.x, 'base64url'), Buffer.from(vapidPubJwk.y, 'base64url')]).toString('base64url');
process.env.VAPID_PUBLIC_KEY = VAPID_PUB;
process.env.VAPID_PRIVATE_KEY = vapidPrivJwk.d;
process.env.VAPID_SUBJECT = 'mailto:dust.since2026@gmail.com';

require.cache[clipPath] = { exports: {
  createCheckoutLink: async () => ({ payment_request_id: 'clip-test-1', payment_request_url: 'https://clip.test/pay' }),
  getCheckout: async () => ({ status: 'CHECKOUT_COMPLETED', receipt_no: 'TEST123' }),
} };
require.cache[mailerPath] = { exports: { sendResetEmail: async () => {}, sendSaleEmail: async () => {}, sendEmail: async () => {} } };

const { fileStore: realFileStore } = require(storePath);
require.cache[storePath] = { exports: { getStore: () => realFileStore } };

const { dispatch } = require(handlersPath);
const push = require(pushPath);
const { signToken } = require(path.join(libDir, 'auth.js'));

// Suscripción de prueba: par ECDH efímero + auth, como el navegador.
function makeTestSubscription(endpoint) {
  const keys = crypto.createECDH('prime256v1');
  keys.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    sub: { endpoint, keys: { p256dh: keys.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
    priv: { d: keys.getPrivateKey().toString('base64url'), auth: auth.toString('base64url') },
  };
}

const OWNER = { id: 1, name: 'Ricardo Orlan López Velázquez', email: 'dust.since2026@gmail.com', role: 'photographer', isOwner: true, approved: true, displayName: 'Only Dust' };
const BUYER = { id: 2, name: 'Comprador Prueba', email: 'comprador@test.mx', role: 'athlete', isOwner: false, approved: true, displayName: '' };

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ FAIL: ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
function seedDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function readDb() { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
function baseDb() {
  return {
    users: [OWNER, BUYER],
    events: [{ id: 5, name: 'Prueba 2', photographerId: 1, freeMode: false, priceMxn: 25, eventDate: '2027-06-01' }],
    photos: [{ id: 660, eventId: 5, filename: 'f660.jpg', bibs: ['354'], price: 25, photographerId: 1 }],
    payments: [],
    downloads: [], views: [], payouts: [], announcements: [], discountCodes: [],
    pushSubscriptions: [],
    seq: { user: 3, event: 6, photo: 661, download: 1, payment: 1, view: 1, payout: 1, announcement: 1, discountCode: 1, pushSubscription: 1 },
  };
}
async function call(route, body, userId) {
  return dispatch(route, { body: body || {}, query: {}, token: userId == null ? null : signToken(userId) });
}
async function callErr(route, body, userId) {
  try { await call(route, body, userId); return null; }
  catch (e) { return e; }
}

// El envío push real va por fetch global: se simula y se capturan los
// llamados (URL + cuerpo cifrado) para descifrarlos y verificarlos.
const pushCalls = [];
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  pushCalls.push({ url: String(url), headers: opts.headers || {}, body: opts.body });
  return { ok: true, status: 201 };
};
function decryptPushCall(c, priv) {
  return JSON.parse(push.decryptPayload(priv, c.body));
}

(async () => {
  // ---- A) JWT VAPID verificable con la llave pública ----
  const cfg = push.vapidConfig();
  check('vapid: la configuración carga con las llaves de prueba', !!cfg && cfg.subject === 'mailto:dust.since2026@gmail.com', cfg && cfg.subject);
  const jwt = push.buildVapidJwt(cfg, 'https://fcm.googleapis.com', 1796000000);
  const claims = push.verifyVapidJwt(jwt, VAPID_PUB);
  check('vapid: el JWT se verifica con la llave pública', claims.aud === 'https://fcm.googleapis.com' && claims.sub === 'mailto:dust.since2026@gmail.com', claims);
  check('vapid: el JWT expira 12 h después de emitido', claims.exp === 1796000000 + 12 * 60 * 60, claims.exp);
  let badJwt = false;
  try { push.verifyVapidJwt(jwt.slice(0, -4) + 'AAAA', VAPID_PUB); } catch (_) { badJwt = true; }
  check('vapid: un JWT manipulado NO se verifica', badJwt);

  // ---- B) Round-trip del cifrado de payload ----
  const t1 = makeTestSubscription('https://fcm.googleapis.com/fcm/send/t1');
  const enc = push.encryptPayload(t1.sub.keys, JSON.stringify({ title: 'Hola', body: 'prueba de push' }));
  const dec = push.decryptPayload(t1.priv, enc);
  check('cifrado: el payload hace round-trip (cifra con la pública, descifra con la privada)', dec === JSON.stringify({ title: 'Hola', body: 'prueba de push' }), dec);
  check('cifrado: el registro lleva salt(16) + tamaño(4) + llave(65)', enc.length > 16 + 4 + 1 + 65 && enc.readUInt32BE(16) === 4096 && enc[20] === 65, enc.length);

  // ---- C) push-subscribe: sesión, validación, idempotencia ----
  seedDb(baseDb());
  const eNoSession = await callErr('push-subscribe', { subscription: t1.sub }, null);
  check('subscribe sin sesión: 401', eNoSession && eNoSession.status === 401, eNoSession && eNoSession.status);
  const eBadEndpoint = await callErr('push-subscribe', { subscription: { endpoint: 'http://no-seguro.test/x', keys: t1.sub.keys } }, 1);
  check('subscribe con endpoint http (no https): 400', eBadEndpoint && eBadEndpoint.status === 400, eBadEndpoint && eBadEndpoint.status);
  const eMissingKeys = await callErr('push-subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x' } }, 1);
  check('subscribe sin p256dh/auth: 400', eMissingKeys && eMissingKeys.status === 400, eMissingKeys && eMissingKeys.status);
  const r1 = await call('push-subscribe', { subscription: t1.sub }, 1);
  check('subscribe válido: 200 y devuelve id', r1.data && r1.data.ok === true && r1.data.subscriptionId != null, r1.data);
  check('subscribe: la fila quedó guardada en el store', (readDb().pushSubscriptions || []).length === 1 && readDb().pushSubscriptions[0].endpoint === t1.sub.endpoint, readDb().pushSubscriptions);
  await call('push-subscribe', { subscription: t1.sub }, 1);
  check('subscribe repetido (mismo endpoint): sigue habiendo UNA sola fila', (readDb().pushSubscriptions || []).length === 1, (readDb().pushSubscriptions || []).length);
  const st1 = await call('push-status', {}, 1);
  check('push-status: subscribed true, count 1', st1.data && st1.data.subscribed === true && st1.data.count === 1, st1.data);
  const stBuyer = await call('push-status', {}, 2);
  check('push-status del comprador (sin suscripción): subscribed false', stBuyer.data && stBuyer.data.subscribed === false && stBuyer.data.count === 0, stBuyer.data);

  // ---- D) push-test: solo dueño, manda el push de verdad (simulado) ----
  pushCalls.length = 0;
  const eTestNoOwner = await callErr('push-test', {}, 2);
  check('push-test como no dueño: 403', eTestNoOwner && eTestNoOwner.status === 403, eTestNoOwner && eTestNoOwner.status);
  const rTest = await call('push-test', {}, 1);
  check('push-test como dueño: sent 1', rTest.data && rTest.data.ok === true && rTest.data.sent === 1, rTest.data);
  check('push-test: se llamó al endpoint del navegador', pushCalls.length === 1 && pushCalls[0].url === t1.sub.endpoint, pushCalls.map(c => c.url));
  const testPayload = decryptPushCall(pushCalls[0], t1.priv);
  check('push-test: el payload lleva título y cuerpo de prueba', testPayload.title && /prueba/i.test(testPayload.title) && testPayload.body, testPayload);
  check('push-test: el header lleva Authorization vapid', typeof pushCalls[0].headers.Authorization === 'string' && pushCalls[0].headers.Authorization.startsWith('vapid t='), pushCalls[0].headers.Authorization);

  // ---- E) notifyOwner dispara el push (solicitud de fotógrafo) ----
  pushCalls.length = 0;
  const rApp = await call('submit-application', { name: 'Foto Prueba', city: 'Ensenada, BC', phone: '6461234567', events: 'Carreras 5K', sampleLink: 'https://ejemplo.mx/fotos' }, null);
  check('solicitud de fotógrafo: se crea', rApp.data && rApp.data.ok === true && rApp.data.id != null, rApp.data);
  await sleep(300); // el push de notifyOwner es fire-and-forget
  check('notifyOwner: el push llegó al endpoint del dueño', pushCalls.length === 1 && pushCalls[0].url === t1.sub.endpoint, pushCalls.length);
  const appPayload = pushCalls.length ? decryptPushCall(pushCalls[0], t1.priv) : {};
  check('notifyOwner: el push lleva el mismo título de la campanita', appPayload.title === 'Nuevo fotógrafo quiere unirse: Foto Prueba', appPayload.title);
  const bell = await call('list-announcements', {}, 1);
  check('notifyOwner: la campanita también tiene el aviso', (bell.data.announcements || []).some(a => a.title === 'Nuevo fotógrafo quiere unirse: Foto Prueba'), (bell.data.announcements || []).map(a => a.title));

  // ---- F) Venta confirmada: UN aviso al dueño con el total ----
  const db2 = baseDb();
  db2.payments = [{ id: 1, userId: 2, photoId: 660, eventId: 5, amount: 25, status: 'pending', clipPaymentRequestId: 'clip-test-1', receiptNo: '', createdAt: '2026-11-30T00:00:00.000Z' }];
  db2.seq.payment = 2;
  seedDb(db2);
  // La suscripción se crea DESPUÉS de sembrar (sembrar borra la BD).
  await call('push-subscribe', { subscription: t1.sub }, 1);
  pushCalls.length = 0;
  const rPay = await call('checkout-status', { paymentRequestId: 'clip-test-1' }, 2);
  check('checkout-status: el pago se confirmó', rPay.data && rPay.data.paid === true, rPay.data);
  await sleep(300);
  const salePushes = pushCalls.map(c => decryptPushCall(c, t1.priv)).filter(p => /Venta nueva/.test(p.title || ''));
  check('venta: UN solo push al dueño con el total', salePushes.length === 1 && salePushes[0].title === 'Venta nueva: $25.00 MXN', salePushes.map(p => p.title));
  check('venta: el cuerpo dice quién vendió y cuántas fotos', salePushes[0] && /Only Dust/.test(salePushes[0].body) && /1 foto/.test(salePushes[0].body), salePushes[0] && salePushes[0].body);
  const bell2 = await call('list-announcements', {}, 1);
  check('venta: la campanita del dueño también tiene el aviso', (bell2.data.announcements || []).some(a => a.title === 'Venta nueva: $25.00 MXN'), (bell2.data.announcements || []).map(a => a.title));
  // Re-verificar no duplica el aviso de venta.
  await call('checkout-status', { paymentRequestId: 'clip-test-1' }, 2);
  await sleep(300);
  const bell3 = await call('list-announcements', {}, 1);
  check('venta re-verificada: el aviso sigue siendo uno solo', (bell3.data.announcements || []).filter(a => a.title === 'Venta nueva: $25.00 MXN').length === 1, (bell3.data.announcements || []).filter(a => a.title === 'Venta nueva: $25.00 MXN').length);

  // ---- G) Suscripción muerta (410) se borra sola ----
  global.fetch = async () => ({ ok: false, status: 410 });
  const rGone = await push.sendPushToUser(realFileStore, 1, { title: 'x', body: 'y' });
  check('endpoint 410: se reporta removed 1', rGone.removed === 1 && rGone.failed === 1, rGone);
  check('endpoint 410: la fila ya no está en el store', (readDb().pushSubscriptions || []).length === 0, readDb().pushSubscriptions);
  global.fetch = async (url, opts) => { pushCalls.push({ url: String(url), headers: opts.headers || {}, body: opts.body }); return { ok: true, status: 201 }; };

  // ---- H) Sin llaves VAPID: no-op, nada se rompe ----
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  const rNoKeys = await push.sendPushToUser(realFileStore, 1, { title: 'x', body: 'y' });
  check('sin llaves VAPID: sendPushToUser es no-op (disabled) y no lanza', rNoKeys.disabled === true && rNoKeys.sent === 0, rNoKeys);
  process.env.VAPID_PUBLIC_KEY = VAPID_PUB;
  process.env.VAPID_PRIVATE_KEY = vapidPrivJwk.d;

  // ---- I) push-unsubscribe ----
  await call('push-subscribe', { subscription: t1.sub }, 1);
  const rUn = await call('push-unsubscribe', { endpoint: t1.sub.endpoint }, 1);
  check('unsubscribe: 200 y borra la fila', rUn.data && rUn.data.ok === true && (readDb().pushSubscriptions || []).length === 0, rUn.data);
  const st2 = await call('push-status', {}, 1);
  check('unsubscribe: push-status vuelve a subscribed false', st2.data && st2.data.subscribed === false, st2.data);
  const eUnNoSession = await callErr('push-unsubscribe', { endpoint: t1.sub.endpoint }, null);
  check('unsubscribe sin sesión: 401', eUnNoSession && eUnNoSession.status === 401, eUnNoSession && eUnNoSession.status);

  // ---- L) Aviso del dueño: fan-out push a la audiencia (2026-12-07) ----
  // El aviso sale en la campanita (como antes) Y suena como push en
  // el teléfono de cada atleta/fotógrafo suscrito de esa audiencia.
  // El autor nunca se avisa a sí mismo; sin suscripción, solo campanita.
  const ATH2 = { id: 3, name: 'Atleta Dos', email: 'atleta2@test.mx', role: 'athlete', isOwner: false, approved: true, displayName: '' };
  const PHOTOG2 = { id: 4, name: 'Foto Dos', email: 'foto2@test.mx', role: 'photographer', isOwner: false, approved: true, displayName: '' };
  const dbL = baseDb();
  dbL.users = [OWNER, BUYER, ATH2, PHOTOG2];
  dbL.seq.user = 5;
  seedDb(dbL);
  const tAthlete = makeTestSubscription('https://fcm.googleapis.com/fcm/send/athlete');
  const tAthlete2 = makeTestSubscription('https://fcm.googleapis.com/fcm/send/athlete2');
  const tPhotog2 = makeTestSubscription('https://fcm.googleapis.com/fcm/send/photog2');
  await call('push-subscribe', { subscription: tAthlete.sub }, 2);
  await call('push-subscribe', { subscription: tAthlete2.sub }, 3);
  await call('push-subscribe', { subscription: tPhotog2.sub }, 4);
  await call('push-subscribe', { subscription: t1.sub }, 1); // el dueño también está suscrito
  const privByEndpoint = {
    'https://fcm.googleapis.com/fcm/send/athlete': tAthlete.priv,
    'https://fcm.googleapis.com/fcm/send/athlete2': tAthlete2.priv,
    'https://fcm.googleapis.com/fcm/send/photog2': tPhotog2.priv,
    [t1.sub.endpoint]: t1.priv,
  };
  const decodePushCalls = () => pushCalls.map(c => ({ url: c.url, p: decryptPushCall(c, privByEndpoint[c.url]) }));
  check('fan-out: listUsersByRole atleta devuelve 2 y 3', JSON.stringify((await realFileStore.listUsersByRole('athlete')).map(u => u.id)) === JSON.stringify([2, 3]), await realFileStore.listUsersByRole('athlete'));
  check('fan-out: listUsersByRole fotógrafo devuelve 1 y 4', JSON.stringify((await realFileStore.listUsersByRole('photographer')).map(u => u.id)) === JSON.stringify([1, 4]), await realFileStore.listUsersByRole('photographer'));
  pushCalls.length = 0;
  const rAn = await call('create-announcement', { title: 'Fotos listas', body: 'Ya están tus fotos del maratón.', audience: 'athletes' }, 1);
  check('aviso a atletas: se publica (201)', rAn.status === 201, rAn);
  await sleep(800); // el fan-out es fire-and-forget
  const decAthletes = decodePushCalls();
  check('aviso a atletas: el push llegó a los 2 atletas suscritos y a nadie más', decAthletes.length === 2 && decAthletes.every(d => d.url.includes('/athlete')), decAthletes.map(d => d.url));
  check('aviso a atletas: el push lleva el mismo título/cuerpo de la campanita', decAthletes.length === 2 && decAthletes.every(d => d.p.title === 'Fotos listas' && d.p.body === 'Ya están tus fotos del maratón.'), decAthletes.map(d => d.p));
  const bellAthlete = await call('list-announcements', {}, 2);
  check('aviso a atletas: la campanita del atleta también lo tiene', (bellAthlete.data.announcements || []).some(a => a.title === 'Fotos listas'), (bellAthlete.data.announcements || []).map(a => a.title));
  const bellPhotog = await call('list-announcements', {}, 4);
  check('aviso a atletas: el fotógrafo NO lo ve en su campanita', !(bellPhotog.data.announcements || []).some(a => a.title === 'Fotos listas'), (bellPhotog.data.announcements || []).map(a => a.title));
  pushCalls.length = 0;
  await call('create-announcement', { title: 'Aviso a todos', body: 'Para todos.', audience: 'all' }, 1);
  await sleep(800);
  const decAll = decodePushCalls();
  check('aviso a todos: el push llegó a atletas y fotógrafos, pero NO al dueño (autor)', decAll.length === 3 && decAll.some(d => d.url.includes('photog2')) && decAll.some(d => d.url.includes('/athlete')) && !decAll.some(d => d.url === t1.sub.endpoint), decAll.map(d => d.url));
  pushCalls.length = 0;
  await call('create-announcement', { title: 'Solo fotógrafos', body: 'Para fotógrafos.', audience: 'photographers' }, 1);
  await sleep(800);
  const decPhotog = decodePushCalls();
  check('aviso a fotógrafos: el push llegó solo al fotógrafo suscrito (no al dueño ni a atletas)', decPhotog.length === 1 && decPhotog[0].url.includes('photog2') && decPhotog[0].p.title === 'Solo fotógrafos', decPhotog.map(d => d.url));
  const eAnNoOwner = await callErr('create-announcement', { title: 'x', body: 'y', audience: 'all' }, 2);
  check('aviso como no dueño: 403', eAnNoOwner && eAnNoOwner.status === 403, eAnNoOwner && eAnNoOwner.status);

  // ---- J) Fuente: rutas, endpoints, frontend y service worker ----
  check('fuente server.js: las 4 rutas push están en ROUTES', /'push-subscribe': 'push-subscribe'/.test(serverSrc) && /'push-unsubscribe': 'push-unsubscribe'/.test(serverSrc) && /'push-test': 'push-test'/.test(serverSrc) && /'push-status': 'push-status'/.test(serverSrc));
  check('fuente handlers: dispatch tiene los 4 casos push', /case 'push-subscribe'/.test(handlersSrc) && /case 'push-unsubscribe'/.test(handlersSrc) && /case 'push-test'/.test(handlersSrc) && /case 'push-status'/.test(handlersSrc));
  check('fuente handlers: notifyOwner manda el push con el mismo título/cuerpo', /sendPushToUser\(store, ownerId, \{ title, body, url: '\/' \}\)/.test(handlersSrc));
  check('fuente handlers: la venta avisa al dueño con notifyOwnerSale', /notifyOwnerSale\(store, newlyPaid\)/.test(handlersSrc) && /Venta nueva: \$/.test(handlersSrc));
  check('fuente handlers: NO hay aviso de dueño por inscripción de carrera', !/notifyOwner\(store, 'Nueva inscripción/.test(handlersSrc));
  check('fuente app: la llave pública VAPID está como constante', /const VAPID_PUBLIC_KEY = '[A-Za-z0-9_-]{80,}'/.test(appJs));
  check('fuente app: el botón del dueño sigue en su panel', /pushEnableBtn/.test(appJs) && /Activar notificaciones en este teléfono/.test(appJs));
  check('fuente app: syncPushSubscription ya no es solo del dueño (sin guarda isOwner, sin requestPermission)', (() => { const m = appJs.match(/async function syncPushSubscription\(\) \{[\s\S]*?\n\}/); return !!m && !m[0].includes('isOwner') && !m[0].includes('requestPermission'); })());
  check('fuente app: botón de push en Mi cuenta reusa el toggle', /pushEnableBtnAcct/.test(appJs) && /wireAccountPushButton/.test(appJs) && /PUSH_ON_TEXT_ATHLETE/.test(appJs));
  check('fuente app: aviso suave en Notificaciones reusa el toggle y se esconde al suscribirse', /pushEnableBtnNotif/.test(appJs) && /wireNotifPushNudge/.test(appJs) && /pushNudge/.test(appJs));
  check('fuente index: botón de push en Mi cuenta con aviso suave', html.includes('pushEnableBtnAcct') && html.includes('¿Quieres que te avisemos cuando lleguen tus fotos'));
  check('fuente index: aviso suave en Notificaciones', html.includes('pushNudge') && html.includes('pushEnableBtnNotif'));
  check('fuente app: el permiso se pide solo al picar (requestPermission en el toggle)', /Notification\.requestPermission\(\)/.test(appJs) && /togglePushNotifications/.test(appJs));
  check('fuente app: la suscripción usa pushManager.subscribe con la llave VAPID', /pushManager\.subscribe\(\{ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array\(VAPID_PUBLIC_KEY\) \}\)/.test(appJs));
  check('fuente app: al arrancar con sesión de dueño se re-sincroniza la suscripción', /syncPushSubscription\(\)/.test(appJs) && /checkRewardsOnce\(\);\s*\n\s*syncPushSubscription\(\);/.test(appJs));
  check('fuente app: el navegador sin soporte no rompe (pushSupported)', /function pushSupported\(\)/.test(appJs) && /'PushManager' in window/.test(appJs));
  check('fuente sw: evento push con showNotification', /addEventListener\('push'/.test(swJs) && /showNotification\(title/.test(swJs));
  check('fuente sw: notificationclick abre o enfoca la URL', /addEventListener\('notificationclick'/.test(swJs) && /clients\.openWindow\(url\)/.test(swJs));
  check('fuente sw: el caché subió a onlyclick-shell-v4', /onlyclick-shell-v4/.test(swJs) && !/onlyclick-shell-v3/.test(swJs));
  check('fuente index: usa /app.js?v=20261209a', html.includes('/app.js?v=20261209a'));

  // ---- K) Frontend con jsdom: el botón sale en el panel del dueño ----
  async function makeDom(role) {
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', () => {});
    const dom = new JSDOM(html, { url: 'https://onlyclick.com.mx/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole });
    const { window } = dom;
    const d = window.document;
    window.fetch = async (url, fetchOpts) => {
      const [p] = String(url).split('?');
      const ok = (data) => ({ ok: true, json: async () => data });
      if (p === '/api/auth-status') {
        if (role === 'guest') return ok({ user: null });
        return ok({ user: { id: role === 'photographer' ? 1 : 2, name: role === 'photographer' ? 'Orlan' : 'Atleta', email: 'a@test.mx', role, isOwner: role === 'photographer', approved: true } });
      }
      if (p === '/api/list-announcements') return ok({ announcements: [], unreadCount: 0, expiring: [] });
      if (p === '/api/events') return ok({ events: [] });
      if (p === '/api/sales') return ok({ sales: [], totalDownloads: 0, freeDownloads: 0, revenue: 0 });
      if (p === '/api/stats') return ok({ totals: { photoViews: 0, uniqueViewers: 0, eventViews: 0, totalDownloads: 0, freeDownloads: 0, revenue: 0 }, events: [], topPhotos: [], topBibs: [] });
      if (p === '/api/my-earnings') return ok(null);
      if (p === '/api/payouts-summary') return ok({ totals: { totalSold: 0, clipFee: 0, orlanFee: 0, photographerShare: 0, pendingBalance: 0 }, photographers: [] });
      if (p === '/api/payouts-history') return ok({ payouts: [] });
      if (p === '/api/list-photographers') return ok({ photographers: [] });
      if (p === '/api/list-applications') return ok({ applications: [] });
      if (p === '/api/plan-status') return ok({});
      if (p === '/api/plan-payments') return ok({ planPayments: [] });
      if (p === '/api/list-organizers') return ok({ organizers: [] });
      if (p === '/api/organizer-payout-requests') return ok({ requests: [] });
      return ok({});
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
    await sleep(500);
    return { window, d };
  }
  const domOwner = await makeDom('photographer');
  try {
    // La sesión de dueño se confirma por el propio panel: el botón de
    // push solo se dibuja cuando me.isOwner (let no cuelga de window).
    check('frontend dueño: el perfil saluda al dueño', (domOwner.d.getElementById('profileTitle') || {}).textContent === 'Hola, Orlan', domOwner.d.getElementById('profileTitle') && domOwner.d.getElementById('profileTitle').textContent);
    if (typeof domOwner.window.loadPhotographer === 'function') {
      await domOwner.window.loadPhotographer();
      await sleep(400);
      const btn = domOwner.d.getElementById('pushEnableBtn');
      check('frontend dueño: el botón de notificaciones sale en el panel', !!btn, btn ? btn.textContent : 'sin botón');
      check('frontend dueño: el botón se dibuja con el texto de activar o de no soportado (jsdom no tiene Notification)', !!btn && /Activar notificaciones en este teléfono|no soporta notificaciones/.test(btn.textContent), btn ? btn.textContent : '');
      check('frontend dueño: el botón de prueba existe', !!domOwner.d.getElementById('pushTestBtn'));
      check('frontend dueño: sin soporte push (jsdom) el botón queda deshabilitado con explicación', !!btn && btn.disabled === true && /no soporta notificaciones/.test(btn.textContent), btn ? btn.textContent : 'sin botón');
    } else { check('frontend dueño: loadPhotographer accesible', false); }
    domOwner.window.close();
  } catch (e) { console.error('Error en K dueño:', e); fail++; try { domOwner.window.close(); } catch (_) {} }

  const domAthlete = await makeDom('athlete');
  try {
    if (typeof domAthlete.window.loadPhotographer === 'function') {
      await domAthlete.window.loadPhotographer();
      await sleep(300);
      check('frontend atleta: el botón NO sale (panel no es de fotógrafo)', !domAthlete.d.getElementById('pushEnableBtn'));
      check('frontend atleta: el botón de Mi cuenta SÍ sale', !!domAthlete.d.getElementById('pushEnableBtnAcct'));
      check('frontend atleta: el aviso suave de Notificaciones SÍ sale', !!domAthlete.d.getElementById('pushEnableBtnNotif'));
    } else { check('frontend atleta: loadPhotographer accesible', false); }
    domAthlete.window.close();
  } catch (e) { console.error('Error en K atleta:', e); fail++; try { domAthlete.window.close(); } catch (_) {} }

  // ---- L) Aviso de primer arranque (2026-12-07): se pregunta UNA vez
  // al abrir la app (Sí o Ahora no) y jamás se vuelve a preguntar en
  // ese teléfono. El permiso del navegador solo se pide al picar Sí.
  check('fuente index: aviso de primer arranque en el inicio', html.includes('pushFirstRun') && html.includes('pushFirstRunYes') && html.includes('pushFirstRunNo') && html.includes('Ahora no'));
  check('fuente app: decisión guardada en localStorage (oc-push-asked)', /PUSH_FIRST_RUN_KEY = 'oc-push-asked'/.test(appJs) && /localStorage\.getItem\(PUSH_FIRST_RUN_KEY\)/.test(appJs) && /localStorage\.setItem\(PUSH_FIRST_RUN_KEY, '1'\)/.test(appJs));
  check('fuente app: maybeShowPushFirstRun se llama al arrancar con sesión', /wireAccountPushButton\(\);\s*\n\s*maybeShowPushFirstRun\(\);/.test(appJs));
  check('fuente app: el aviso de primer arranque no pide el permiso solo (sin requestPermission)', (() => { const m = appJs.match(/async function maybeShowPushFirstRun\(\) \{[\s\S]*?\n\}/); return !!m && !m[0].includes('requestPermission'); })());
  check('fuente app: el Sí reusa el toggle y el No solo guarda la decisión', /pushFirstRunYes/.test(appJs) && /togglePushNotifications\('#pushFirstRunYes'/.test(appJs) && /pushFirstRunNo/.test(appJs) && /markPushFirstRunAnswered\(\)/.test(appJs));
  check('fuente app: tras contestar, el aviso de Notificaciones tampoco vuelve a salir', /if \(pushFirstRunAnswered\(\)\) \{ nudge\.style\.display = 'none'; return; \}/.test(appJs));

  // jsdom con soporte push simulado: el aviso sale, el "Ahora no" lo
  // guarda y no vuelve a salir; el "Sí" suscribe y también lo guarda.
  function stubPushSupport(dom) {
    const { window } = dom;
    window.Notification = { permission: 'default', requestPermission: async () => 'granted' };
    window.PushManager = function () {};
    const reg = { pushManager: { getSubscription: async () => null, subscribe: async () => ({ toJSON: () => ({ endpoint: 'https://fcm.test/first-run', keys: { p256dh: 'x', auth: 'y' } }), unsubscribe: async () => {} }) } };
    Object.defineProperty(window.navigator, 'serviceWorker', { value: { ready: Promise.resolve(reg) }, configurable: true });
    return reg;
  }
  const domNo = await makeDom('athlete');
  try {
    const card = domNo.d.getElementById('pushFirstRun');
    check('frontend atleta: el aviso de primer arranque existe pero sale oculto sin soporte push (jsdom)', !!card && card.style.display === 'none', card ? card.style.display : 'sin tarjeta');
    check('frontend atleta: sin soporte no se guarda decisión (se preguntará en un navegador que sí soporte)', domNo.window.localStorage.getItem('oc-push-asked') === null, domNo.window.localStorage.getItem('oc-push-asked'));
    stubPushSupport(domNo);
    await domNo.window.maybeShowPushFirstRun();
    await sleep(300);
    check('frontend atleta: con soporte, el aviso sale al abrir la app', card.style.display === '', card.style.display);
    domNo.d.getElementById('pushFirstRunNo').click();
    await sleep(100);
    check('frontend atleta: "Ahora no" guarda la decisión y esconde el aviso', domNo.window.localStorage.getItem('oc-push-asked') === '1' && card.style.display === 'none', domNo.window.localStorage.getItem('oc-push-asked'));
    await domNo.window.maybeShowPushFirstRun();
    await sleep(200);
    check('frontend atleta: tras contestar, el aviso NO vuelve a salir jamás', card.style.display === 'none', card.style.display);
    await domNo.window.wireNotifPushNudge();
    await sleep(100);
    check('frontend atleta: tras contestar "Ahora no", el aviso de Notificaciones tampoco sale', domNo.d.getElementById('pushNudge').style.display === 'none', domNo.d.getElementById('pushNudge').style.display);
    domNo.window.close();
  } catch (e) { console.error('Error en L (No):', e); fail++; try { domNo.window.close(); } catch (_) {} }

  const domYes = await makeDom('athlete');
  try {
    const card = domYes.d.getElementById('pushFirstRun');
    stubPushSupport(domYes);
    await domYes.window.maybeShowPushFirstRun();
    await sleep(300);
    check('frontend atleta (Sí): el aviso sale al abrir la app', card.style.display === '', card.style.display);
    domYes.d.getElementById('pushFirstRunYes').click();
    await sleep(600);
    check('frontend atleta (Sí): al picar Sí se guarda la decisión y el aviso se esconde', domYes.window.localStorage.getItem('oc-push-asked') === '1' && card.style.display === 'none', domYes.window.localStorage.getItem('oc-push-asked'));
    check('frontend atleta (Sí): el botón de Mi cuenta sigue existiendo para reactivar después', !!domYes.d.getElementById('pushEnableBtnAcct'));
    domYes.window.close();
  } catch (e) { console.error('Error en L (Sí):', e); fail++; try { domYes.window.close(); } catch (_) {} }

  global.fetch = realFetch;
  try { fs.unlinkSync(DB_FILE); } catch (_) {}
  console.log(`\npush.test.js: ${pass} pasaron, ${fail} fallaron.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); global.fetch = realFetch; process.exit(1); });
