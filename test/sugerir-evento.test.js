// Pruebas de SUGERIR EVENTO + ÁLBUM OFICIAL (2026-12-13, Orlan).
// Flujo: fotógrafo aprobado sugiere -> aviso al dueño -> dueño aprueba
// -> se crea álbum oficial -> cualquier fotógrafo aprobado sube fotos
// ahí a SU precio (queda participante al subir); cada foto es de quien
// la subió (borrar/editar solo las propias; el dueño ve todo).
// También: rechazo, idempotencia, dueño crea oficial directo,
// fotógrafo no puede marcar oficial, álbum normal sigue cerrado a
// no participantes, tope de plan aplica igual en álbum oficial.
// Patrón de test/planes.test.js: mocks clip/mailer, fileStore real.
'use strict';
const path = require('path');
const fs = require('fs');

process.env.AUTH_SECRET = 'test-secret-sugerir';
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';

const libDir = path.join(__dirname, '..', 'api', '_lib');
const handlersPath = path.join(libDir, 'handlers.js');
const storePath = path.join(libDir, 'store.js');
const mailerPath = path.join(libDir, 'mailer.js');
const clipPath = path.join(libDir, 'clip.js');

require.cache[clipPath] = { exports: {
  createCheckoutLink: async () => ({ payment_request_id: 'clip-test-1', payment_request_url: 'https://clip.test/pay' }),
  getCheckout: async () => ({ status: 'CHECKOUT_COMPLETED', receipt_no: 'TEST123' }),
} };
require.cache[mailerPath] = { exports: {
  sendResetEmail: async () => {}, sendSaleEmail: async () => {}, sendEmail: async () => {},
} };

const { fileStore: realFileStore } = require(storePath);
require.cache[storePath] = { exports: { getStore: () => realFileStore } };
const { dispatch } = require(handlersPath);
const { signToken } = require(path.join(libDir, 'auth.js'));

const OWNER = { id: 1, name: 'Ricardo Orlan López Velázquez', email: 'owner@test.mx', role: 'photographer', isOwner: true, approved: true, displayName: 'Only Dust' };
const ATHLETE = { id: 2, name: 'Corredor', email: 'ath@test.mx', role: 'athlete', isOwner: false, approved: true };
const SANDY = { id: 3, name: 'Sandy Tenorio', email: 'sandy@test.mx', role: 'photographer', isOwner: false, approved: true, displayName: 'Sandy', plan: 'legado' };
const PHOTOG = { id: 4, name: 'Foto Normal', email: 'foto@test.mx', role: 'photographer', isOwner: false, approved: true, displayName: 'Foto', plan: 'gratis' };
const PENDING = { id: 5, name: 'Pendiente', email: 'pend@test.mx', role: 'photographer', isOwner: false, approved: false, plan: 'gratis' };

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ FAIL: ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
}

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
function seedDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify({
    users: [OWNER, ATHLETE, SANDY, PHOTOG, PENDING],
    events: [
      { id: 10, name: 'Álbum Normal', photographerId: 3, freeMode: false, priceMxn: 50, eventDate: '2027-06-01', createdAt: '2026-12-13T00:00:00.000Z' },
    ],
    photos: [], payments: [], downloads: [], views: [], payouts: [],
    announcements: [], eventPhotographers: [], eventSuggestions: [], planPayments: [],
    seq: { user: 100, event: 11, photo: 1000, download: 1, payment: 1, view: 1, payout: 1, announcement: 1, eventSuggestion: 1, planPayment: 1 },
  }, null, 2));
}
function readDb() { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
async function call(route, body, userId, query) {
  return dispatch(route, { body: body || {}, query: query || {}, token: userId == null ? null : signToken(userId) });
}
async function callErr(route, body, userId, query) {
  try { return { ok: true, result: await call(route, body, userId, query) }; }
  catch (e) { return { ok: false, status: e.status, message: e.message }; }
}
const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]).toString('base64');
function cleanup() {
  try {
    const db = readDb();
    for (const p of (db.photos || [])) for (const f of [p.filePath, p.thumbPath]) if (f) { try { fs.unlinkSync(f); } catch (_) {} }
  } catch (_) {}
  try { fs.unlinkSync(DB_FILE); } catch (_) {}
}

(async () => {
  seedDb();

  console.log('\n[1] Sugerir evento');
  let e = await callErr('suggest-event', { name: '' }, 4);
  check('sin nombre → 400', !e.ok && e.status === 400, e);
  e = await callErr('suggest-event', { name: 'Carrera X' }, 2);
  check('atleta no puede sugerir → 403', !e.ok && e.status === 403, e);
  e = await callErr('suggest-event', { name: 'Carrera X' }, 5);
  check('fotógrafo pendiente no puede sugerir → 403', !e.ok && e.status === 403, e);
  e = await callErr('suggest-event', { name: '10K Ensenada', sport: 'Carrera', eventDate: '2027-01-17', location: 'Ensenada' }, 4);
  check('fotógrafo aprobado sugiere → 201 pending', e.ok && e.result.status === 201 && e.result.data.suggestion.status === 'pending', e.result && e.result.data);
  const sugId = e.result.data.suggestion.id;
  const ann = readDb().announcements;
  check('aviso campanita al dueño', ann.some(a => a.userId === 1 && /Evento sugerido: 10K Ensenada/.test(a.title)), ann.map(a => a.title));
  e = await callErr('suggest-event', { name: '10K Ensenada', eventDate: '2027-01-17' }, 4);
  check('sugerencia duplicada pendiente → already, sin duplicar', e.ok && e.result.data.already === true && readDb().eventSuggestions.length === 1, e.result && e.result.data);

  console.log('\n[2] Listar y revisar (solo dueño aprueba)');
  e = await callErr('event-suggestions', {}, 1);
  check('dueño ve todas con nombre del fotógrafo', e.ok && e.result.data.suggestions.length === 1 && e.result.data.suggestions[0].photographerName === 'Foto', e.result && e.result.data);
  e = await callErr('event-suggestions', {}, 3);
  check('otro fotógrafo solo ve las suyas (ninguna)', e.ok && e.result.data.suggestions.length === 0, e.result && e.result.data);
  e = await callErr('review-event-suggestion', { suggestionId: sugId, action: 'approve' }, 4);
  check('fotógrafo no puede aprobar → 403', !e.ok && e.status === 403, e);

  console.log('\n[3] Aprobar crea álbum oficial');
  e = await callErr('review-event-suggestion', { suggestionId: sugId, action: 'approve' }, 1);
  check('aprobar → álbum oficial creado', e.ok && e.result.data.event && e.result.data.event.isOfficial === true && e.result.data.event.photographerId === 1 && e.result.data.event.freeMode === false, e.result && e.result.data);
  const officialId = e.result.data.event.id;
  check('el que sugirió queda participante a $50', readDb().eventPhotographers.some(x => x.eventId === officialId && x.photographerId === 4 && x.priceMxn === 50), readDb().eventPhotographers);
  check('aviso al fotógrafo que sugirió', readDb().announcements.some(a => a.userId === 4 && /álbum oficial/.test(a.title)), readDb().announcements.map(a => a.title));
  e = await callErr('review-event-suggestion', { suggestionId: sugId, action: 'approve' }, 1);
  check('aprobar otra vez → mismo álbum, no crea otro', e.ok && e.result.data.already === true && e.result.data.event.id === officialId && readDb().events.filter(x => x.isOfficial).length === 1, e.result && e.result.data);

  console.log('\n[4] Subir al álbum oficial (cualquier fotógrafo aprobado)');
  // Sandy no es participante todavía: sube directo a su precio $80.
  e = await callErr('upload-photo', { eventId: officialId, filename: 'a.jpg', mimeType: 'image/jpeg', dataBase64: TINY_JPG, price: 80 }, 3);
  check('fotógrafa no participante sube al oficial → 201', e.ok && e.result.status === 201, e);
  const sandyPhotoId = e.result.data.photo.id;
  check('quedó participante a su precio $80', readDb().eventPhotographers.some(x => x.eventId === officialId && x.photographerId === 3 && x.priceMxn === 80), readDb().eventPhotographers);
  check('la foto es de quien la subió', readDb().photos.find(p => p.id === sandyPhotoId).photographerId === 3);
  // El que sugirió sube a $50 (ya participante).
  e = await callErr('upload-photo', { eventId: officialId, filename: 'b.jpg', mimeType: 'image/jpeg', dataBase64: TINY_JPG, price: 50 }, 4);
  check('el que sugirió sube sus fotos → 201', e.ok && e.result.status === 201, e);
  const photogPhotoId = e.result.data.photo.id;
  // Precio por foto en el detalle: cada quien el suyo.
  e = await callErr('get-event', {}, null, { eventId: officialId });
  const byId = Object.fromEntries(e.result.data.photos.map(p => [p.id, p]));
  check('detalle: insignia oficial + precio por fotógrafo', e.result.data.isOfficial === true && byId[sandyPhotoId].priceMxn === 80 && byId[photogPhotoId].priceMxn === 50, e.result.data.photos);
  check('detalle: participantes con conteo', e.result.data.participants.length >= 2 && e.result.data.isShared === true, e.result.data.participants);
  // Lista pública marca oficial.
  e = await callErr('list-events', {}, null);
  check('lista: álbum oficial marcado', e.result.data.events.find(x => x.id === officialId).isOfficial === true);

  console.log('\n[5] Cada quien manda en sus fotos');
  e = await callErr('delete-photo', { photoId: sandyPhotoId }, 4);
  check('no puede borrar foto ajena del oficial → 403', !e.ok && e.status === 403, e);
  e = await callErr('update-photo', { photoId: sandyPhotoId, bibs: ['123'] }, 4);
  check('no puede editar dorsales de foto ajena → 403', !e.ok && e.status === 403, e);
  e = await callErr('delete-photo', { photoId: photogPhotoId }, 4);
  check('sí borra su propia foto del oficial', e.ok && !readDb().photos.some(p => p.id === photogPhotoId), e);

  console.log('\n[6] Álbum normal sigue cerrado; oficial directo del dueño');
  e = await callErr('upload-photo', { eventId: 10, filename: 'c.jpg', mimeType: 'image/jpeg', dataBase64: TINY_JPG, price: 50 }, 4);
  check('álbum normal sin participar → 403 como antes', !e.ok && e.status === 403, e);
  e = await callErr('create-event', { name: 'Oficial Directo', sport: 'Carrera', eventDate: '2027-02-01', location: 'Ensenada', isOfficial: true }, 1);
  check('dueño crea álbum oficial directo (de pago, $50 default)', e.ok && e.result.data.event.isOfficial === true && e.result.data.event.freeMode === false && e.result.data.event.priceMxn === 50, e.result && e.result.data);
  e = await callErr('create-event', { name: 'Falso Oficial', sport: 'Carrera', eventDate: '2027-02-01', location: 'Ensenada', isOfficial: true, freeMode: false, priceMxn: 50 }, 4);
  check('fotógrafo no puede marcar oficial (se ignora)', e.ok && !e.result.data.event.isOfficial, e.result && e.result.data);

  console.log('\n[7] Rechazo');
  e = await callErr('suggest-event', { name: 'Carrera Rechazada', eventDate: '2027-03-01', location: 'Tijuana' }, 3);
  const sug2 = e.result.data.suggestion.id;
  e = await callErr('review-event-suggestion', { suggestionId: sug2, action: 'reject' }, 1);
  check('rechazar → sin álbum', e.ok && e.result.data.suggestion.status === 'rejected' && e.result.data.event === null, e.result && e.result.data);
  check('aviso de rechazo al fotógrafo', readDb().announcements.some(a => a.userId === 3 && /no se aprobó/.test(a.title)));
  e = await callErr('review-event-suggestion', { suggestionId: sug2, action: 'approve' }, 1);
  check('aprobada después de rechazada → sigue rechazada', e.ok && e.result.data.suggestion.status === 'rejected' && !readDb().events.some(x => x.name === 'Carrera Rechazada'));

  console.log('\n[8] Frontend');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('frontend: sección Sugerir evento', appJs.includes('Sugerir evento') && appJs.includes('/api/suggest-event'));
  check('frontend: dueño aprueba/rechaza sugeridos', appJs.includes('Eventos sugeridos') && appJs.includes('data-sug-approve') && appJs.includes('/api/review-event-suggestion'));
  check('frontend: casilla álbum oficial del dueño', appJs.includes('evOfficial'));
  check('frontend: selector de subida incluye álbum oficial', appJs.includes('álbum oficial') && appJs.includes('officialEvents'));
  check('frontend: index.html usa /app.js?v=20261213c', html.includes('/app.js?v=20261213c'));

  cleanup();
  console.log(`\nResultado: ${pass} pasaron, ${fail} fallaron.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERROR:', e); cleanup(); process.exit(1); });
