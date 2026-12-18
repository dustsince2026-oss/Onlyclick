// Pruebas del sistema de INSCRIPCIONES a carreras (v1, 2026-11-29).
// Decidido por Orlan 2026-11-29:
//  1. Gross-up: OnlyClick NO cobra comisión por ahora; la comisión de
//     Clip (4.06%) la paga el ATLETA: total = precio / 0.9594,
//     redondeado a centavos; el organizador recibe el precio íntegro.
//     $200 -> total $208.46, Clip $8.46.
//  2. Categorías: derivan de fecha de nacimiento + género, a la fecha
//     de la carrera.
//  3. Dorsales: en orden de pago confirmado, desde el dorsal inicial
//     que eligió el organizador.
//  4. Rol organizador: registro entra PENDIENTE (approved=false); Orlan
//     lo aprueba en su panel; solo aprobado crea carreras.
//  5. Inscripción: requiere cuenta; el link de Clip se crea ANTES de
//     guardar la fila; un pendiente con link vigente se reutiliza.
//  6. Totales del organizador: neto = suma de priceMxn de las
//     inscripciones confirmadas; "Solicitar pago" (a pedido, sin 72 h)
//     marca las inscripciones con el payout; el dueño marca pagado.
//  7. Webhook y retorno de Clip confirman la inscripción y asignan el
//     dorsal; la confirmación es idempotente (no reasigna dorsal).
//  8. Frontend (app.js real, sin jsdom): página pública de carrera,
//     formulario con desglose, panel organizador, sección del dueño.
//  9. Portada (v1.1, 2026-11-29): la carrera puede llevar portada
//     (races.cover_path), como los álbumes; el organizador la sube al
//     crear o la cambia después; se sirve pública por /api/race-cover.
// 10. Comprobante de pago (2026-11-29): el dueño sube la captura de su
//     transferencia al pagarle a un organizador (organizer_payouts.
//     receipt_path, bucket photos/payout-receipts/); el archivo es
//     PRIVADO: solo el dueño o el organizador dueño de ese pago lo ven
//     (terceros → 403, sin sesión → 401, sin comprobante → 404).
// 11. WhatsApp del organizador (2026-11-29): obligatorio al registrarse
//     como organizador (users.whatsapp, 10 dígitos normalizados); el
//     dueño lo edita en su panel (POST /api/set-organizer-whatsapp).
//     El botón "Compartir por WhatsApp" del comprobante abre DIRECTO
//     el chat wa.me/52 + número; sin número guardado, selector genérico.
// 12. Calendario de carreras (2026-12-08, Orlan): las inscripciones
//     viven APARTE de las fotos. Pestaña "Calendario" en la navegación
//     (arriba y abajo) que abre la vista con las carreras próximas
//     (fecha, lugar, distancias, precios, cupo); el inicio sigue
//     siendo solo fotos; la tarjeta de organizadores enlaza al calendario.
// 13. Deslinde digital (2026-12-08, Orlan): el corredor acepta la carta
//     responsiva ANTES de pagar (casilla + nombre completo de quien
//     firma); la aceptación con fecha/hora se guarda en la inscripción
//     (registrations.waiver_accepted / waiver_name / waiver_accepted_at)
//     y el organizador ve quién firmó y quién falta. Sin deslinde no
//     se crea la inscripción; un pendiente creado antes del deslinde
//     puede firmarlo después (POST /api/registration-waiver) mientras
//     siga pendiente; una confirmada ya no se puede firmar.
// 15. Eliminar carrera (2026-12-08, Orlan): el organizador dueño (o el
//     dueño de la plataforma) borra su carrera de prueba (POST
//     /api/race-delete). Si tiene inscripciones CONFIRMADAS (pagadas)
//     no se puede borrar: hay que pausarla o cerrarla. Las pendientes
//     se borran junto con la carrera (y su portada).
// 16. Precios por fecha / pronto pago (2026-12-08, Orlan): cada
//     distancia puede llevar earlyPriceMxn + earlyUntil (opcional).
//     El precio EFECTIVO se decide en el SERVIDOR según la fecha de
//     hoy (America/Tijuana): antes de la fecha límite se cobra el
//     pronto pago, después el precio normal; el gross-up de Clip se
//     calcula sobre el precio efectivo. El organizador edita el pronto
//     pago (race-update) sin poder cambiar el precio base. El reuso de
//     un pendiente cobra lo que ya se cobró al crearlo, aunque el
//     pronto pago haya cambiado después.
// Patrón de test/planes.test.js: clip.js y mailer.js mockeados con
// require.cache, fileStore real, dispatch, contadores manuales.
// No toca la red ni usa credenciales reales. Al final borra data/db.json.
'use strict';
const path = require('path');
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

// ---- Mocks: Clip (con captura de llamadas) y mailer. ----
let clipStatus = 'CHECKOUT_COMPLETED';
let clipCalls = [];
let clipFail = false;
require.cache[clipPath] = { exports: {
  createCheckoutLink: async (opts) => { if (clipFail) throw new Error('Clip no disponible'); clipCalls.push(opts); return { payment_request_id: 'clip-test-' + clipCalls.length, payment_request_url: 'https://clip.test/pay/' + clipCalls.length }; },
  getCheckout: async () => ({ status: clipStatus, receipt_no: 'TEST123' }),
} };
require.cache[mailerPath] = { exports: {
  sendResetEmail: async () => {},
  sendSaleEmail: async () => {},
  sendEmail: async () => {},
} };

// El adaptador local REAL se carga ANTES de instalar el mock del store.
const { fileStore: realFileStore } = require(storePath);
require.cache[storePath] = { exports: { getStore: () => realFileStore } };

const H = require(handlersPath);
const { dispatch } = H;
const { signToken } = require(path.join(libDir, 'auth.js'));

const OWNER = { id: 1, name: 'Ricardo Orlan López Velázquez', email: 'dust.since2026@gmail.com', role: 'photographer', isOwner: true, approved: true, displayName: 'Only Dust' };
const ATHLETE1 = { id: 2, name: 'Atleta Uno', email: 'atleta1@test.mx', role: 'athlete', isOwner: false, approved: true, displayName: '' };
const ATHLETE2 = { id: 3, name: 'Atleta Dos', email: 'atleta2@test.mx', role: 'athlete', isOwner: false, approved: true, displayName: '' };

let pass = 0, fail = 0;
const sectionCounts = {};
let section = '';
function check(name, cond, extra) {
  sectionCounts[section] = sectionCounts[section] || { pass: 0, fail: 0 };
  if (cond) { pass++; sectionCounts[section].pass++; console.log('  ✓ ' + name); }
  else { fail++; sectionCounts[section].fail++; console.log('  ✗ FAIL: ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
}

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
function seedDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function readDb() { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
function baseDb(overrides) {
  const db = {
    users: [OWNER, ATHLETE1, ATHLETE2],
    events: [], photos: [], payments: [], downloads: [],
    views: [], payouts: [], announcements: [], discountCodes: [],
    eventPhotographers: [], planPayments: [],
    races: [], registrations: [], organizerPayouts: [], onsiteFeePayments: [],
    seq: { user: 100, event: 8, photo: 1000, download: 1, payment: 1, view: 1, payout: 1, announcement: 1, discountCode: 1, planPayment: 1, race: 1, registration: 1, organizerPayout: 1, onsiteFeePayment: 1 },
  };
  if (overrides) Object.assign(db, overrides);
  return db;
}

async function call(route, body, userId, query) {
  return dispatch(route, { body: body || {}, query: query || {}, token: userId === null ? null : signToken(userId === undefined ? 2 : userId) });
}
async function callErr(route, body, userId, query) {
  try { const r = await call(route, body, userId, query); return { ok: true, result: r }; }
  catch (e) { return { ok: false, status: e.status, message: e.message }; }
}
function cleanup() {
  try { fs.unlinkSync(DB_FILE); } catch (_) {}
}

const REG_BODY = (over) => Object.assign({
  fullName: 'Atleta Uno', birthDate: '1990-05-01', gender: 'M',
  distanceLabel: '10K', shirtSize: 'M', whatsapp: '6461234567',
  emergencyName: 'Mamá', emergencyPhone: '6467654321',
  waiverAccepted: true, waiverName: 'Atleta Uno',
}, over || {});

(async () => {
  // ================= 1. Gross-up =================
  section = '1-grossup';
  console.log('\n[1] Gross-up: el atleta paga la comisión de Clip (4.06%)');
  check('gross-up: función exportada', typeof H.grossUpRegTotal === 'function');
  const g200 = H.grossUpRegTotal(200);
  check('gross-up: $200 → total $208.46, Clip $8.46, precio $200', g200.total === 208.46 && g200.clipFee === 8.46 && g200.price === 200, g200);
  const g100 = H.grossUpRegTotal(100);
  check('gross-up: $100 → total $104.23, Clip $4.23', g100.total === 104.23 && g100.clipFee === 4.23, g100);
  const g350 = H.grossUpRegTotal(350);
  check('gross-up: $350 → total $364.81, Clip $14.81', g350.total === 364.81 && g350.clipFee === 14.81, g350);
  const g400 = H.grossUpRegTotal(400);
  check('gross-up: $400 → total $416.93, Clip $16.93', g400.total === 416.93 && g400.clipFee === 16.93, g400);
  check('gross-up: total = precio + comisión exacto a centavos', [100, 200, 350, 400].every(p => { const g = H.grossUpRegTotal(p); return Math.round((g.price + g.clipFee) * 100) / 100 === g.total; }));
  check('gross-up: el organizador recibe el precio íntegro (sin descuento)', H.grossUpRegTotal(200).price === 200);
  check('gross-up: CLIP_FEE_RATE sigue siendo 0.0406', H.CLIP_FEE_RATE === 0.0406, H.CLIP_FEE_RATE);

  // ================= 2. Categorías =================
  section = '2-categorias';
  console.log('\n[2] Categorías por edad y rama');
  check('categoría: exportada', typeof H.raceCategory === 'function');
  check('categoría: M 36 años → Varonil Máster', H.raceCategory('1990-05-01', 'M', '2026-12-06') === 'Varonil Máster', H.raceCategory('1990-05-01', 'M', '2026-12-06'));
  check('categoría: F 14 años → Femenil Infantil', H.raceCategory('2012-03-01', 'F', '2026-12-06') === 'Femenil Infantil');
  check('categoría: M 25 años → Varonil Libre', H.raceCategory('2001-01-01', 'M', '2026-12-06') === 'Varonil Libre');
  check('categoría: F 45 años → Femenil Veteranos', H.raceCategory('1981-01-01', 'F', '2026-12-06') === 'Femenil Veteranos');
  check('categoría: F 65 años → Femenil 60 y más', H.raceCategory('1961-01-01', 'F', '2026-12-06') === 'Femenil 60 y más');
  check('categoría: M 17 años → Varonil Juvenil', H.raceCategory('2009-01-01', 'M', '2026-12-06') === 'Varonil Juvenil');
  check('categoría: sin fecha válida → General', H.raceCategory('', 'M', '2026-12-06') === 'General');
  check('edad: cumpleaños aún no llegado resta un año', H.ageAtDate('1990-12-10', '2026-12-06') === 35, H.ageAtDate('1990-12-10', '2026-12-06'));
  check('edad: cumpleaños ya pasado no resta', H.ageAtDate('1990-05-01', '2026-12-06') === 36);

  // ================= 3. Dorsales =================
  section = '3-dorsales';
  console.log('\n[3] Dorsales en orden de pago');
  check('dorsal: exportado', typeof H.nextBib === 'function');
  check('dorsal: sin confirmados → dorsal inicial 1', H.nextBib({ startBib: 1 }, []) === 1);
  check('dorsal: confirmados 1,2 → 3', H.nextBib({ startBib: 1 }, [{ bib: 1 }, { bib: 2 }]) === 3);
  check('dorsal: inicial 100 sin confirmados → 100', H.nextBib({ startBib: 100 }, []) === 100);
  check('dorsal: con hueco (1,5) → 6, no rellena huecos', H.nextBib({ startBib: 1 }, [{ bib: 1 }, { bib: 5 }]) === 6);
  check('dorsal: sin carrera → inicial 1', H.nextBib(null, []) === 1);

  // ================= 4. Rol organizador =================
  section = '4-rol';
  console.log('\n[4] Rol organizador: registro pendiente, aprobación del dueño');
  seedDb(baseDb());
  const regNoWa = await callErr('register', { name: 'Org Sin Wa', email: 'orgsinwa@test.mx', password: 'secreto1', role: 'organizer' }, null);
  check('rol: registro como organizador SIN WhatsApp → 400', !regNoWa.ok && regNoWa.status === 400, regNoWa);
  const regBadWa = await callErr('register', { name: 'Org Mal Wa', email: 'orgmalwa@test.mx', password: 'secreto1', role: 'organizer', whatsapp: '646123456' }, null);
  check('rol: registro como organizador con WhatsApp de 9 dígitos → 400', !regBadWa.ok && regBadWa.status === 400, regBadWa);
  const reg = await callErr('register', { name: 'Org Prueba', email: 'org@test.mx', password: 'secreto1', role: 'organizer', whatsapp: '646 123-4567' }, null);
  check('rol: registro como organizador → 201', reg.ok && reg.result.status === 201, reg);
  const orgId = reg.ok ? reg.result.data.user.id : null;
  check('rol: el WhatsApp se guarda normalizado a 10 dígitos', reg.ok && readDb().users.find(u => u.id === orgId).whatsapp === '6461234567', reg.result && reg.result.data.user);
  check('rol: el organizador nuevo entra PENDIENTE (approved=false)', reg.ok && reg.result.data.user.approved === false, reg.result && reg.result.data.user);
  check('rol: register con rol organizador NO aprueba solo', readDb().users.find(u => u.id === orgId).approved === false);
  const createPending = await callErr('race-create', { name: 'Carrera X', eventDate: '2026-12-20', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  check('rol: organizador pendiente NO puede crear carrera (403)', !createPending.ok && createPending.status === 403, createPending);
  const athleteCreate = await callErr('race-create', { name: 'Carrera X', eventDate: '2026-12-20', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, 2);
  check('rol: un atleta NO puede crear carrera (403)', !athleteCreate.ok && athleteCreate.status === 403, athleteCreate);
  const approveAthlete = await callErr('approve-organizer', { userId: 2, approve: true }, 1);
  check('rol: aprobar a un atleta como organizador → 400', !approveAthlete.ok && approveAthlete.status === 400, approveAthlete);
  const approveOrg = await callErr('approve-organizer', { userId: orgId, approve: true }, 1);
  check('rol: el dueño aprueba al organizador', approveOrg.ok && approveOrg.result.data.organizer.approved === true, approveOrg.result && approveOrg.result.data);
  const approveByAthlete = await callErr('approve-organizer', { userId: orgId, approve: true }, 2);
  check('rol: un atleta NO puede aprobar organizadores (403)', !approveByAthlete.ok && approveByAthlete.status === 403, approveByAthlete);
  const listByAthlete = await callErr('list-organizers', {}, 2);
  check('rol: list-organizers solo el dueño (403 para atleta)', !listByAthlete.ok && listByAthlete.status === 403, listByAthlete);
  const listByOwner = await callErr('list-organizers', {}, 1);
  check('rol: el dueño lista organizadores con su estado', listByOwner.ok && (listByOwner.result.data.organizers || []).some(o => o.id === orgId && o.approved === true), listByOwner.result && listByOwner.result.data);

  // ================= 5. Crear carrera =================
  section = '5-carrera';
  console.log('\n[5] Crear carrera: validación y valores');
  const noDist = await callErr('race-create', { name: 'Sin distancias', eventDate: '2026-12-20', location: 'Ensenada', distances: [] }, orgId);
  check('carrera: sin distancias → 400', !noDist.ok && noDist.status === 400, noDist);
  const dupDist = await callErr('race-create', { name: 'Dup', eventDate: '2026-12-20', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }, { label: '5k', priceMxn: 400 }] }, orgId);
  check('carrera: distancia repetida (sin importar mayúsculas) → 400', !dupDist.ok && dupDist.status === 400, dupDist);
  const badPrice = await callErr('race-create', { name: 'Precio', eventDate: '2026-12-20', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 0 }] }, orgId);
  check('carrera: precio $0 → 400', !badPrice.ok && badPrice.status === 400, badPrice);
  const badBib = await callErr('race-create', { name: 'Dorsal', eventDate: '2026-12-20', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }], startBib: 0 }, orgId);
  check('carrera: dorsal inicial 0 → 400', !badBib.ok && badBib.status === 400, badBib);
  const created = await callErr('race-create', { name: 'Medio Maratón Prueba', eventDate: '2026-12-20', location: 'Ensenada, B.C.', description: 'Carrera de prueba', distances: [{ label: '5K', priceMxn: 350 }, { label: '10K', priceMxn: 400 }], maxRunners: 2, startBib: 1, registrationDeadline: '2027-12-15' }, orgId);
  check('carrera: creada → 201 con distancias y dorsal inicial', created.ok && created.result.status === 201 && created.result.data.race.distances.length === 2 && created.result.data.race.startBib === 1, created.result && created.result.data);
  const raceId = created.ok ? created.result.data.race.id : null;
  check('carrera: tallas por defecto CH, M, G, XG', created.ok && JSON.stringify(created.result.data.race.shirtSizes) === JSON.stringify(['CH', 'M', 'G', 'XG']), created.result && created.result.data.race);
  check('carrera: el dueño recibe aviso (campanita) al crearla', (readDb().announcements || []).some(a => String(a.title || '').includes('Medio Maratón Prueba')));
  const racesPub = await callErr('races', {}, null);
  check('carrera: lista pública sin sesión, abierta', racesPub.ok && (racesPub.result.data.races || []).some(r => r.id === raceId && r.open === true), racesPub.result && racesPub.result.data);
  const otherUpdate = await callErr('race-update', { raceId, description: 'Cambio ajeno' }, 2);
  check('carrera: un atleta no puede editar la carrera (403)', !otherUpdate.ok && otherUpdate.status === 403, otherUpdate);
  const closeIt = await callErr('race-update', { raceId, status: 'closed' }, orgId);
  check('carrera: el organizador puede cerrarla', closeIt.ok && closeIt.result.data.race.status === 'closed', closeIt.result && closeIt.result.data);
  const openIt = await callErr('race-update', { raceId, status: 'open' }, orgId);
  check('carrera: el organizador puede reabrirla', openIt.ok && openIt.result.data.race.status === 'open');

  // ================= 6. Inscripción y checkout =================
  section = '6-inscripcion';
  console.log('\n[6] Inscripción del atleta: checkout con gross-up');
  const anon = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY()), null);
  check('inscripción: sin sesión → 401', !anon.ok && anon.status === 401, anon);
  const missing = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ whatsapp: '' })), 2);
  check('inscripción: falta WhatsApp → 400 con la lista de campos', !missing.ok && missing.status === 400 && /WhatsApp/.test(missing.message || ''), missing);
  const badDist = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ distanceLabel: '21K' })), 2);
  check('inscripción: distancia que no existe → 400', !badDist.ok && badDist.status === 400, badDist);
  const badGender = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ gender: 'X' })), 2);
  check('inscripción: género inválido → 400', !badGender.ok && badGender.status === 400, badGender);
  clipCalls = [];
  const co1 = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY()), 2);
  check('inscripción: checkout creado → 201 con desglose $400 / $16.93 / $416.93', co1.ok && co1.result.status === 201 && co1.result.data.price === 400 && co1.result.data.clipFee === 16.93 && co1.result.data.total === 416.93 && co1.result.data.checkoutUrl, co1.result && co1.result.data);
  const regId1 = co1.ok ? co1.result.data.registrationId : null;
  check('inscripción: el link de Clip se creó con el total gross-up', clipCalls.length === 1 && clipCalls[0].amount === 416.93, clipCalls[0]);
  check('inscripción: la fila queda pending, sin dorsal todavía', (() => { const r = readDb().registrations.find(x => x.id === regId1); return r && r.status === 'pending' && r.bib == null && r.category === 'Varonil Máster'; })());
  const reuse = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY()), 2);
  check('inscripción: segundo intento con pendiente vigente reutiliza el link', reuse.ok && reuse.result.data.reused === true && reuse.result.data.registrationId === regId1 && reuse.result.data.checkoutUrl === co1.result.data.checkoutUrl, reuse.result && reuse.result.data);
  check('inscripción: el reuso NO crea otra fila', readDb().registrations.filter(x => x.userId === 2).length === 1);
  clipFail = true;
  const coFail = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ distanceLabel: '5K' })), 3);
  check('inscripción: Clip caído → 502 y NO deja fila huérfana', !coFail.ok && coFail.status === 502 && readDb().registrations.filter(x => x.userId === 3).length === 0, coFail);
  clipFail = false;
  const co2 = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ distanceLabel: '5K', birthDate: '2012-03-01', gender: 'F', fullName: 'Atleta Dos' })), 3);
  check('inscripción: segundo atleta (5K $350) → total $364.81', co2.ok && co2.result.data.total === 364.81 && co2.result.data.clipFee === 14.81, co2.result && co2.result.data);
  const regId2 = co2.ok ? co2.result.data.registrationId : null;

  // ================= 7. Confirmación y dorsales =================
  section = '7-confirmacion';
  console.log('\n[7] Confirmación por webhook: dorsal en orden de pago');
  clipStatus = 'CHECKOUT_COMPLETED';
  const wh1 = await callErr('clip-webhook', { id: 'clip-test-1' }, null);
  check('confirmación: webhook confirma la inscripción 1', wh1.ok && wh1.result.data.paid === true && wh1.result.data.bib === 1, wh1.result && wh1.result.data);
  check('confirmación: dorsal 1 asignado a la inscripción 1', readDb().registrations.find(x => x.id === regId1).bib === 1 && readDb().registrations.find(x => x.id === regId1).status === 'completed');
  const wh1again = await callErr('clip-webhook', { id: 'clip-test-1' }, null);
  check('confirmación: webhook repetido es idempotente (already)', wh1again.ok && wh1again.result.data.already === true && readDb().registrations.find(x => x.id === regId1).bib === 1, wh1again.result && wh1again.result.data);
  const wh2 = await callErr('clip-webhook', { id: 'clip-test-2' }, null);
  check('confirmación: webhook confirma la inscripción 2 con dorsal 2', wh2.ok && wh2.result.data.paid === true && wh2.result.data.bib === 2, wh2.result && wh2.result.data);
  const dupAfter = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY()), 2);
  check('confirmación: atleta ya confirmado no puede inscribirse de nuevo (400)', !dupAfter.ok && dupAfter.status === 400 && /dorsal 1/.test(dupAfter.message || ''), dupAfter);
  const myReg = await callErr('race-get', {}, 2, { raceId });
  check('confirmación: race-get trae mi inscripción con dorsal', myReg.ok && myReg.result.data.myRegistration && myReg.result.data.myRegistration.bib === 1, myReg.result && myReg.result.data);
  const status1 = await callErr('registration-checkout-status', { registrationId: regId1 }, 2);
  check('confirmación: checkout-status de una confirmada → paid + bib', status1.ok && status1.result.data.paid === true && status1.result.data.bib === 1, status1.result && status1.result.data);
  const statusOther = await callErr('registration-checkout-status', { registrationId: regId1 }, 3);
  check('confirmación: otro atleta no puede consultar mi inscripción (403)', !statusOther.ok && statusOther.status === 403, statusOther);

  // ================= 8. Totales y pago al organizador =================
  section = '8-pagos';
  console.log('\n[8] Totales: neto = suma de inscripciones; pago a pedido');
  const regs = await callErr('race-registrations', {}, orgId, { raceId });
  check('totales: tabla con 2 inscritos confirmados', regs.ok && regs.result.data.registrations.length === 2 && regs.result.data.totals.confirmed === 2, regs.result && regs.result.data.totals);
  check('totales: neto $750 (400 + 350) = suma de inscripciones', regs.ok && regs.result.data.totals.net === 750, regs.result && regs.result.data.totals);
  check('totales: Clip $31.74 (16.93 + 14.81)', regs.ok && regs.result.data.totals.clipFees === 31.74, regs.result && regs.result.data.totals);
  check('totales: cobrado bruto $781.74 (416.93 + 364.81)', regs.ok && regs.result.data.totals.grossCollected === 781.74, regs.result && regs.result.data.totals);
  check('totales: pendiente por cobrar $750 antes de pedir el pago', regs.ok && regs.result.data.totals.pendingPayout === 750, regs.result && regs.result.data.totals);
  const regsAthlete = await callErr('race-registrations', {}, 2, { raceId });
  check('totales: un atleta no ve la tabla de inscritos (403)', !regsAthlete.ok && regsAthlete.status === 403, regsAthlete);
  const reqByAthlete = await callErr('organizer-payout-request', { raceId }, 2);
  check('pagos: un atleta no puede pedir el pago (403)', !reqByAthlete.ok && reqByAthlete.status === 403, reqByAthlete);
  const payout = await callErr('organizer-payout-request', { raceId }, orgId);
  check('pagos: "Solicitar pago" → 201, $750, 2 inscripciones', payout.ok && payout.result.status === 201 && payout.result.data.payout.amountMxn === 750 && payout.result.data.payout.registrationsCount === 2 && payout.result.data.registrationsSettled === 2, payout.result && payout.result.data);
  const payoutId = payout.ok ? payout.result.data.payout.id : null;
  check('pagos: las inscripciones quedan marcadas con el payout', readDb().registrations.every(r => r.payoutId === payoutId));
  const regsAfter = await callErr('race-registrations', {}, orgId, { raceId });
  check('pagos: pendiente por cobrar $0 después de pedir el pago', regsAfter.ok && regsAfter.result.data.totals.pendingPayout === 0 && regsAfter.result.data.totals.paidOut === 750, regsAfter.result && regsAfter.result.data.totals);
  const reqAgain = await callErr('organizer-payout-request', { raceId }, orgId);
  check('pagos: segunda solicitud sin pendientes → 400 (no se paga dos veces)', !reqAgain.ok && reqAgain.status === 400, reqAgain);
  const ownerList = await callErr('organizer-payout-requests', {}, 1);
  check('pagos: el dueño lista la solicitud con organizador y carrera', ownerList.ok && (ownerList.result.data.requests || []).some(r => r.id === payoutId && r.amountMxn === 750 && r.raceName === 'Medio Maratón Prueba'), ownerList.result && ownerList.result.data);
  const markByOrg = await callErr('organizer-payout-mark-paid', { payoutId }, orgId);
  check('pagos: el organizador NO puede marcarse pagado (403)', !markByOrg.ok && markByOrg.status === 403, markByOrg);
  const mark = await callErr('organizer-payout-mark-paid', { payoutId }, 1);
  check('pagos: el dueño marca pagado', mark.ok && mark.result.data.payout.status === 'paid' && mark.result.data.payout.paidAt, mark.result && mark.result.data);
  check('pagos: el organizador recibe aviso de pago (campanita)', (readDb().announcements || []).some(a => a.userId === orgId && String(a.title || '').includes('pago')));
  const markAgain = await callErr('organizer-payout-mark-paid', { payoutId }, 1);
  check('pagos: marcar pagado dos veces → 400', !markAgain.ok && markAgain.status === 400, markAgain);
  const orgPayouts = await callErr('organizer-payouts', {}, orgId);
  check('pagos: el organizador ve su historial de pagos', orgPayouts.ok && (orgPayouts.result.data.payouts || []).some(p => p.id === payoutId && p.status === 'paid'), orgPayouts.result && orgPayouts.result.data);
  const clabe = await callErr('set-payout-clabe', { clabe: '012345678901234567' }, orgId);
  check('pagos: el organizador puede guardar su CLABE (18 dígitos)', clabe.ok && clabe.result.data.payoutClabe === '012345678901234567', clabe.result && clabe.result.data);
  const clabeBad = await callErr('set-payout-clabe', { clabe: '123' }, orgId);
  check('pagos: CLABE inválida → 400', !clabeBad.ok && clabeBad.status === 400, clabeBad);

  // ================= 9. Cupo y cierre =================
  section = '9-cupo';
  console.log('\n[9] Cupo y cierre de inscripciones');
  check('cupo: raceIsOpen con cupo lleno → false', H.raceIsOpen({ status: 'open', maxRunners: 2 }, 2) === false);
  check('cupo: raceIsOpen con lugar → true', H.raceIsOpen({ status: 'open', maxRunners: 2 }, 1) === true);
  check('cupo: raceIsOpen cerrada → false', H.raceIsOpen({ status: 'closed', maxRunners: null }, 0) === false);
  check('cupo: raceIsOpen con fecha límite pasada → false', H.raceIsOpen({ status: 'open', registrationDeadline: '2020-01-01', maxRunners: null }, 0) === false);
  check('cupo: raceIsOpen con fecha límite futura → true', H.raceIsOpen({ status: 'open', registrationDeadline: '2999-01-01', maxRunners: null }, 0) === true);
  // Carrera de cupo 2 ya llena (2 confirmados): un tercer atleta no entra.
  const full = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ fullName: 'Tercero', birthDate: '1995-01-01' })), 1);
  check('cupo: tercer atleta con cupo lleno → 400', !full.ok && full.status === 400, full);
  // Carrera cerrada por el organizador: nadie se inscribe.
  await callErr('race-update', { raceId, status: 'closed' }, orgId);
  const closedReg = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ fullName: 'Cuarto' })), 1);
  check('cupo: carrera cerrada → 400', !closedReg.ok && closedReg.status === 400, closedReg);
  // Pausa: temporal, se puede reanudar; distinta de cerrar.
  const badStatus = await callErr('race-update', { raceId, status: 'bogus' }, orgId);
  check('pausa: race-update rechaza un estado inválido (400)', !badStatus.ok && badStatus.status === 400, badStatus);
  const pauseOk = await callErr('race-update', { raceId, status: 'paused' }, orgId);
  check('pausa: race-update acepta paused y lo guarda', pauseOk.ok && pauseOk.result.data.race.status === 'paused', pauseOk.result && pauseOk.result.data);
  check('pausa: raceIsOpen en pausa → false', H.raceIsOpen({ status: 'paused', maxRunners: null }, 0) === false);
  const pausedReg = await callErr('registration-checkout-create', Object.assign({ raceId }, REG_BODY({ fullName: 'Quinto' })), 1);
  check('pausa: inscribirse en carrera en pausa → 400 con mensaje de pausa', !pausedReg.ok && pausedReg.status === 400 && /en pausa/i.test(pausedReg.message || ''), pausedReg);
  await callErr('race-update', { raceId, status: 'open' }, orgId);

  // ================= 10. Frontend =================
  section = '10-frontend';
  console.log('\n[10] Frontend: página de carrera y paneles');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  check('frontend: index.html usa /app.js con versión', /\/app\.js\?v=\d{8}[a-z]/.test(html));
  check('frontend: registro ofrece el rol organizador', html.includes('value="organizer"'));
  check('frontend: aviso de aprobación para organizadores', html.includes('id="orgNotice"'));
  check('frontend: existe la vista de carrera (view-race)', html.includes('id="view-race"'));
  check('frontend: existe el panel organizador (view-organizer)', html.includes('id="view-organizer"'));
  check('frontend: el inicio ya NO mezcla carreras (viven en el calendario)', !html.includes('id="homeRaces"') && !appJs.includes("$('#homeRaces')"));
  check('frontend: app.js carga la página de carrera', appJs.includes('function loadRace') && appJs.includes('/api/race-get'));
  check('frontend: el formulario muestra el desglose (inscripción + Clip = total)', appJs.includes('Inscripción $') && appJs.includes('comisión Clip $') && appJs.includes('regGrossUp'));
  check('frontend: el calendario lista inscripciones abiertas', appJs.includes('Próximas carreras') && appJs.includes('function loadCalendar') && appJs.includes('/api/races'));
  check('frontend: el panel organizador crea carreras y pide el pago', appJs.includes('function loadOrganizer') && appJs.includes('/api/race-create') && appJs.includes('Solicitar pago'));
  check('frontend: el panel organizador exporta CSV', appJs.includes('Exportar CSV') && appJs.includes('downloadRaceCsv'));
  check('frontend: el deslinde incluye autorización de imagen (punto 7)', appJs.includes('licencia de uso personal') && appJs.includes('no se venderán a terceros para publicidad'));
  check('frontend: el dueño ve organizadores y sus pagos en Gestión', appJs.includes('organizersHtml') && appJs.includes('/api/list-organizers') && appJs.includes('/api/organizer-payout-requests'));
  check('frontend: el comprobante de pago ya NO se muestra como imagen grande en línea', !appJs.includes('<img src="${payoutReceiptUrl'));
  check('frontend: Mis pagos del organizador muestra el comprobante como fila compacta con Abrir y Descargar', appJs.includes('Mis pagos') && appJs.includes("shareOrgPayoutReceipt(${Number(p.id)}, 'organizer')") && appJs.includes('📎 Comprobante.jpg') && appJs.includes('target="_blank" rel="noopener">Abrir</a>') && appJs.includes('download="comprobante-pago-${Number(p.id)}.jpg">Descargar</a>'));
  check('frontend: Gestión del dueño muestra el comprobante como fila compacta con Abrir y Descargar', appJs.includes('Pagos de inscripciones a organizadores') && appJs.includes("shareOrgPayoutReceipt(${Number(r.id)}, 'owner')") && appJs.includes('download="comprobante-pago-${Number(r.id)}.jpg">Descargar</a>'));
  check('frontend: el regreso de Clip de una inscripción muestra el dorsal', appJs.includes('Tu dorsal es el') && appJs.includes('/api/registration-checkout-status'));
  check('frontend: el link ?race= abre la página de la carrera', appJs.includes("q.get('race')") && appJs.includes('loadRace('));
  check('frontend: el organizador comparte el link bonito de su carrera (subdominio carreras, 2026-12-11)', appJs.includes('function shareRace') && appJs.includes('onclick="shareRace(') && appJs.includes('raceShareUrl(r, orgRaces)') && appJs.includes('carreras.onlyclick.com.mx/'));
  check('frontend: la CLABE del organizador se guarda por /api/set-payout-clabe', appJs.includes('saveOrgClabe') && appJs.includes('/api/set-payout-clabe'));
  check('frontend: la confirmación de inscripción se reintenta sola cada minuto', appJs.includes('function pollRegistrationStatus') && appJs.includes('REG_POLL_INTERVAL_MS = 60000') && appJs.includes("api('/api/registration-checkout-status'"));
  check('frontend: el reintento tiene tope de 10 intentos y un solo temporizador', appJs.includes('REG_POLL_MAX_ATTEMPTS = 10') && appJs.includes('let regPollTimer = null') && appJs.includes('function stopRegPoll'));
  check('frontend: el regreso de Clip y Verificar pago arrancan el reintento', appJs.includes('pollRegistrationStatus(raceId, REG_POLL_MAX_ATTEMPTS)') && appJs.includes('startRegPoll(raceId)'));
  check('frontend: al agotarse los intentos se avisa en la página', appJs.includes('Sigue sin confirmarse, vuelve a intentarlo más tarde.') && appJs.includes('reg-poll-status'));
  check('frontend: el formulario de crear carrera tiene campo de portada', appJs.includes('id="rcCover"') && appJs.includes("'/api/race-cover-upload'"));
  check('frontend: el panel organizador tiene botón Cambiar portada', appJs.includes('Cambiar portada') && appJs.includes('function uploadRaceCoverFile'));
  check('frontend: la portada se sirve por /api/race-cover', appJs.includes('function raceCoverUrl') && appJs.includes("'/api/race-cover?raceId=' + raceId"));
  check('frontend: tarjeta, página pública y panel muestran la portada', (appJs.split('raceCoverUrl(r.id)').length - 1) >= 3);
  check('frontend: el panel organizador tiene botón Editar por carrera', appJs.includes('onclick="toggleRaceEdit(') && appJs.includes('function toggleRaceEdit') && appJs.includes('function saveRaceEdit'));
  check('frontend: editar carrera cambia descripción, fecha límite, cupo y estado', appJs.includes("'/api/race-update'") && appJs.includes('reDesc-') && appJs.includes('reDeadline-') && appJs.includes('reMax-') && appJs.includes('reStatus-'));
  check('frontend: el formulario de editar viene prellenado con los valores actuales', appJs.includes('id="raceEdit-') && appJs.includes('${esc(r.description') && appJs.includes('${esc(r.registrationDeadline'));
  check('frontend: el panel organizador tiene pestañas Mis eventos y Crear evento', appJs.includes("setOrgTab('mis-eventos')") && appJs.includes("setOrgTab('crear')") && appJs.includes('>Mis eventos<') && appJs.includes('>Crear evento<'));
  check('frontend: la pestaña activa por defecto es Mis eventos', appJs.includes("let orgTab = 'mis-eventos'"));
  check('frontend: cambiar de pestaña re-renderiza sin volver a pedir los datos', appJs.includes('function setOrgTab') && appJs.includes('loadOrganizer(true)'));
  check('frontend: al crear una carrera se muestra la pestaña Mis eventos', appJs.includes("orgTab = 'mis-eventos'"));
  check('frontend: el select de editar tiene las 3 opciones (abiertas, pausa, cerrada)', appJs.includes('value="paused"') && appJs.includes('>En pausa<') && appJs.includes('value="closed"'));
  check('frontend: el select de editar preselecciona el estado actual', appJs.includes("r.status === 'paused' ? ' selected'") && appJs.includes("r.status === 'closed' ? ' selected'"));
  check('frontend: la lista de carreras muestra En pausa para carreras pausadas', appJs.includes("r.status === 'paused'") && appJs.includes('badge warn'));
  check('frontend: la página pública avisa Inscripciones en pausa', appJs.includes('están en pausa por el momento') && appJs.includes("r.status === 'paused'"));

  // ================= 11. Portada de carrera =================
  section = '11-portada';
  console.log('\n[11] Portada de la carrera: subida, lectura y permisos');
  const noCoverYet = await callErr('race-cover-file', {}, null, { raceId });
  check('portada: carrera sin portada → 404', !noCoverYet.ok && noCoverYet.status === 404, noCoverYet);
  const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const coverAthlete = await callErr('race-cover-upload', { raceId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, 2);
  check('portada: un atleta NO puede subir portada (403)', !coverAthlete.ok && coverAthlete.status === 403, coverAthlete);
  const coverAnon = await callErr('race-cover-upload', { raceId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, null);
  check('portada: sin sesión → 401', !coverAnon.ok && coverAnon.status === 401, coverAnon);
  const coverEmpty = await callErr('race-cover-upload', { raceId, dataBase64: '', mimeType: 'image/jpeg' }, orgId);
  check('portada: sin foto → 400', !coverEmpty.ok && coverEmpty.status === 400, coverEmpty);
  const coverBadType = await callErr('race-cover-upload', { raceId, dataBase64: tinyJpegB64, mimeType: 'text/plain' }, orgId);
  check('portada: archivo que no es imagen → 400', !coverBadType.ok && coverBadType.status === 400, coverBadType);
  const coverOk = await callErr('race-cover-upload', { raceId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, orgId);
  check('portada: el organizador dueño sube la portada → 200', coverOk.ok && coverOk.result.status === 200, coverOk);
  const afterCover = await callErr('race-get', {}, null, { raceId });
  check('portada: race-get devuelve coverPath', afterCover.ok && !!afterCover.result.data.race.coverPath, afterCover.result && afterCover.result.data.race);
  const racesWithCover = await callErr('races', {}, null);
  check('portada: races devuelve coverPath', racesWithCover.ok && (racesWithCover.result.data.races || []).some(r => r.id === raceId && !!r.coverPath), racesWithCover.result && racesWithCover.result.data);
  const coverFile = await callErr('race-cover-file', {}, null, { raceId });
  check('portada: /api/race-cover sirve los bytes subidos', coverFile.ok && coverFile.result.file && Buffer.from(coverFile.result.file.bytes).equals(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), coverFile.result && coverFile.result.file && coverFile.result.file.bytes && coverFile.result.file.bytes.length);
  const coverAgain = await callErr('race-cover-upload', { raceId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, orgId);
  check('portada: subir otra portada reemplaza sin error', coverAgain.ok && coverAgain.result.status === 200, coverAgain);
  // Limpieza: borrar el archivo de portada que escribió el fileStore.
  try { const row = readDb().races.find(x => x.id === raceId); if (row && row.coverPath) fs.unlinkSync(row.coverPath); } catch (_) {}

  // ================= 12. Comprobante de pago =================
  section = '12-comprobante';
  console.log('\n[12] Comprobante de pago: subida solo el dueño, lectura privada');
  const noReceiptYet = await callErr('organizer-payout-receipt-file', {}, 1, { payoutId });
  check('comprobante: pago sin comprobante → 404', !noReceiptYet.ok && noReceiptYet.status === 404, noReceiptYet);
  const recAthlete = await callErr('organizer-payout-receipt-upload', { payoutId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, 2);
  check('comprobante: un atleta NO puede subir comprobante (403)', !recAthlete.ok && recAthlete.status === 403, recAthlete);
  const recAnon = await callErr('organizer-payout-receipt-upload', { payoutId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, null);
  check('comprobante: sin sesión → 401', !recAnon.ok && recAnon.status === 401, recAnon);
  const recOrg = await callErr('organizer-payout-receipt-upload', { payoutId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, orgId);
  check('comprobante: el organizador NO puede subir su propio comprobante (403, solo el dueño)', !recOrg.ok && recOrg.status === 403, recOrg);
  const recEmpty = await callErr('organizer-payout-receipt-upload', { payoutId, dataBase64: '', mimeType: 'image/jpeg' }, 1);
  check('comprobante: sin foto → 400', !recEmpty.ok && recEmpty.status === 400, recEmpty);
  const recBadType = await callErr('organizer-payout-receipt-upload', { payoutId, dataBase64: tinyJpegB64, mimeType: 'text/plain' }, 1);
  check('comprobante: archivo que no es imagen → 400', !recBadType.ok && recBadType.status === 400, recBadType);
  const recMissing = await callErr('organizer-payout-receipt-upload', { payoutId: 99999, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, 1);
  check('comprobante: pago inexistente → 404', !recMissing.ok && recMissing.status === 404, recMissing);
  const recOk = await callErr('organizer-payout-receipt-upload', { payoutId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, 1);
  check('comprobante: el dueño sube la captura → 200 con receiptPath', recOk.ok && recOk.result.status === 200 && !!recOk.result.data.receiptPath, recOk.result && recOk.result.data);
  const orgWithRec = await callErr('organizer-payouts', {}, orgId);
  check('comprobante: organizer-payouts incluye receiptPath', orgWithRec.ok && (orgWithRec.result.data.payouts || []).some(p => p.id === payoutId && !!p.receiptPath), orgWithRec.result && orgWithRec.result.data);
  const reqsWithRec = await callErr('organizer-payout-requests', {}, 1);
  check('comprobante: organizer-payout-requests incluye receiptPath', reqsWithRec.ok && (reqsWithRec.result.data.requests || []).some(r => r.id === payoutId && !!r.receiptPath), reqsWithRec.result && reqsWithRec.result.data);
  const fileOwner = await callErr('organizer-payout-receipt-file', {}, 1, { payoutId });
  check('comprobante: el dueño ve el comprobante (bytes iguales)', fileOwner.ok && fileOwner.result.file && Buffer.from(fileOwner.result.file.bytes).equals(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), fileOwner.result && fileOwner.result.file && fileOwner.result.file.bytes && fileOwner.result.file.bytes.length);
  const fileOrg = await callErr('organizer-payout-receipt-file', {}, orgId, { payoutId });
  check('comprobante: el organizador dueño ve su comprobante', fileOrg.ok && fileOrg.result.file && Buffer.from(fileOrg.result.file.bytes).equals(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), fileOrg.result && fileOrg.result.file && fileOrg.result.file.bytes && fileOrg.result.file.bytes.length);
  const fileAthlete = await callErr('organizer-payout-receipt-file', {}, 2, { payoutId });
  check('comprobante: un atleta NO ve el comprobante (403)', !fileAthlete.ok && fileAthlete.status === 403, fileAthlete);
  const fileAnon = await callErr('organizer-payout-receipt-file', {}, null, { payoutId });
  check('comprobante: sin sesión NO se ve el comprobante (401)', !fileAnon.ok && fileAnon.status === 401, fileAnon);
  const reg2 = await callErr('register', { name: 'Org Dos', email: 'org2@test.mx', password: 'secreto1', role: 'organizer', whatsapp: '6469998877' }, null);
  const orgId2 = reg2.ok ? reg2.result.data.user.id : null;
  const fileOtherOrg = await callErr('organizer-payout-receipt-file', {}, orgId2, { payoutId });
  check('comprobante: otro organizador NO ve el comprobante (403)', !fileOtherOrg.ok && fileOtherOrg.status === 403, fileOtherOrg);
  const recAgain = await callErr('organizer-payout-receipt-upload', { payoutId, dataBase64: tinyJpegB64, mimeType: 'image/jpeg' }, 1);
  check('comprobante: subir otro comprobante reemplaza sin error', recAgain.ok && recAgain.result.status === 200, recAgain);
  check('frontend: el panel del dueño tiene Adjuntar comprobante', appJs.includes('Adjuntar comprobante') && appJs.includes('function uploadOrgPayoutReceipt') && appJs.includes("'/api/organizer-payout-receipt-upload'"));
  check('frontend: el comprobante se sirve por /api/organizer-payout-receipt', appJs.includes('function payoutReceiptUrl') && appJs.includes("'/api/organizer-payout-receipt?payoutId=' + payoutId"));
  check('frontend: el organizador ve su comprobante en Mis pagos', appJs.includes('Mis pagos') && appJs.includes('📎 Comprobante.jpg') && appJs.includes('payoutReceiptUrl(p.id)') && appJs.includes('>Abrir</a>') && appJs.includes('>Descargar</a>'));
  check('frontend: el comprobante se comparte por WhatsApp', appJs.includes('Compartir por WhatsApp') && appJs.includes('function shareOrgPayoutReceipt') && appJs.includes('https://wa.me/?text='));
  // ================= 13. WhatsApp del organizador =================
  section = '13-whatsapp';
  console.log('\n[13] WhatsApp del organizador: edición del dueño y compartir directo');
  const regAth = await callErr('register', { name: 'Atleta Nuevo', email: 'atletanuevo@test.mx', password: 'secreto1', role: 'athlete' }, null);
  check('whatsapp: un atleta se registra sin WhatsApp → 201', regAth.ok && regAth.result.status === 201, regAth);
  const setByAthlete = await callErr('set-organizer-whatsapp', { userId: orgId, whatsapp: '6461112233' }, 2);
  check('whatsapp: un atleta NO puede cambiar el WhatsApp de un organizador (403)', !setByAthlete.ok && setByAthlete.status === 403, setByAthlete);
  const setByOrg = await callErr('set-organizer-whatsapp', { userId: orgId, whatsapp: '6461112233' }, orgId);
  check('whatsapp: el propio organizador NO puede cambiarse el WhatsApp (403, solo el dueño)', !setByOrg.ok && setByOrg.status === 403, setByOrg);
  const setAnon = await callErr('set-organizer-whatsapp', { userId: orgId, whatsapp: '6461112233' }, null);
  check('whatsapp: sin sesión → 401', !setAnon.ok && setAnon.status === 401, setAnon);
  const setBad = await callErr('set-organizer-whatsapp', { userId: orgId, whatsapp: '64611122' }, 1);
  check('whatsapp: número de 8 dígitos → 400', !setBad.ok && setBad.status === 400, setBad);
  const setAthleteTarget = await callErr('set-organizer-whatsapp', { userId: 2, whatsapp: '6461112233' }, 1);
  check('whatsapp: ponerle WhatsApp a un atleta → 400', !setAthleteTarget.ok && setAthleteTarget.status === 400, setAthleteTarget);
  const setMissing = await callErr('set-organizer-whatsapp', { userId: 99999, whatsapp: '6461112233' }, 1);
  check('whatsapp: cuenta inexistente → 404', !setMissing.ok && setMissing.status === 404, setMissing);
  const setOk = await callErr('set-organizer-whatsapp', { userId: orgId, whatsapp: '646 111-2233' }, 1);
  check('whatsapp: el dueño guarda el WhatsApp → 200 normalizado', setOk.ok && setOk.result.status === 200 && setOk.result.data.whatsapp === '6461112233', setOk.result && setOk.result.data);
  check('whatsapp: el número quedó guardado en la cuenta', readDb().users.find(u => u.id === orgId).whatsapp === '6461112233');
  const listWa = await callErr('list-organizers', {}, 1);
  check('whatsapp: list-organizers incluye el WhatsApp', listWa.ok && (listWa.result.data.organizers || []).some(o => o.id === orgId && o.whatsapp === '6461112233'), listWa.result && listWa.result.data);
  const reqsWa = await callErr('organizer-payout-requests', {}, 1);
  check('whatsapp: organizer-payout-requests incluye organizerWhatsapp', reqsWa.ok && (reqsWa.result.data.requests || []).some(r => r.id === payoutId && r.organizerWhatsapp === '6461112233'), reqsWa.result && reqsWa.result.data);
  check('frontend: el registro de organizador tiene campo WhatsApp', html.includes('id="authWhatsapp"') && html.includes('WhatsApp (10 dígitos'));
  check('frontend: el registro valida 10 dígitos antes de enviar', appJs.includes('authWhatsapp') && appJs.includes('El WhatsApp debe tener 10 dígitos.'));
  check('frontend: el panel del dueño muestra y edita el WhatsApp del organizador', appJs.includes('Guardar WhatsApp') && appJs.includes("'/api/set-organizer-whatsapp'") && appJs.includes('orgWa-'));
  check('frontend: compartir abre directo el chat con 52 + número cuando hay WhatsApp', appJs.includes("'https://wa.me/52' + digits") && appJs.includes('organizerWhatsapp'));
  check('frontend: compartir usa el selector genérico cuando no hay número', appJs.includes("'https://wa.me/?text=' + encodeURIComponent(text)"));
  // Limpieza: borrar el archivo de comprobante que escribió el fileStore.
  try { const row = (readDb().organizerPayouts || []).find(x => x.id === payoutId); if (row && row.receiptPath) fs.unlinkSync(row.receiptPath); } catch (_) {}

  // ================= 14. Calendario + deslinde =================
  section = '14-calendario-deslinde';
  console.log('\n[14] Calendario de carreras y deslinde digital');
  const race14 = await callErr('race-create', { name: 'Carrera Deslinde', eventDate: '2027-02-06', location: 'Tecate', distances: [{ label: '5K', priceMxn: 500 }] }, orgId);
  check('calendario: carrera de prueba creada para el deslinde', race14.ok && race14.result.data.race.id, race14.result && race14.result.data);
  const raceId14 = race14.ok ? race14.result.data.race.id : null;
  const noWaiver = await callErr('registration-checkout-create', Object.assign({ raceId: raceId14 }, REG_BODY({ distanceLabel: '5K', waiverAccepted: false })), 2);
  check('deslinde: sin casilla de aceptación → 400 con "deslinde"', !noWaiver.ok && noWaiver.status === 400 && /deslinde/i.test(noWaiver.message || ''), noWaiver);
  const noWaiverName = await callErr('registration-checkout-create', Object.assign({ raceId: raceId14 }, REG_BODY({ distanceLabel: '5K', waiverName: '' })), 2);
  check('deslinde: sin nombre de quien firma → 400 con "deslinde"', !noWaiverName.ok && noWaiverName.status === 400 && /deslinde/i.test(noWaiverName.message || ''), noWaiverName);
  check('deslinde: los intentos sin deslinde NO dejan fila', readDb().registrations.filter(x => x.raceId === raceId14).length === 0);
  clipCalls = [];
  const co14 = await callErr('registration-checkout-create', Object.assign({ raceId: raceId14 }, REG_BODY({ distanceLabel: '5K', waiverName: 'Atleta Uno Firma' })), 2);
  check('deslinde: con deslinde firmado → 201', co14.ok && co14.result.status === 201, co14.result && co14.result.data);
  const regId14 = co14.ok ? co14.result.data.registrationId : null;
  check('deslinde: la fila guarda aceptación + nombre + fecha/hora', (() => { const r = readDb().registrations.find(x => x.id === regId14); return r && r.waiverAccepted === true && r.waiverName === 'Atleta Uno Firma' && typeof r.waiverAcceptedAt === 'string' && r.waiverAcceptedAt.length > 0; })());
  const my14 = await callErr('race-get', {}, 2, { raceId: raceId14 });
  check('deslinde: race-get trae mi deslinde firmado', my14.ok && my14.result.data.myRegistration && my14.result.data.myRegistration.waiverAccepted === true && my14.result.data.myRegistration.waiverName === 'Atleta Uno Firma' && !!my14.result.data.myRegistration.waiverAcceptedAt, my14.result && my14.result.data.myRegistration);
  const regs14 = await callErr('race-registrations', {}, orgId, { raceId: raceId14 });
  check('deslinde: el organizador ve quién firmó el deslinde', regs14.ok && (regs14.result.data.registrations || []).some(x => x.id === regId14 && x.waiverAccepted === true && x.waiverName === 'Atleta Uno Firma'), regs14.result && regs14.result.data.registrations);
  // Reuso: quitarle el deslinde a la fila pendiente y reenviar; el
  // reenvío debe firmarlo para que ninguna inscripción quede sin firmar.
  const db14 = readDb(); const row14 = db14.registrations.find(x => x.id === regId14); row14.waiverAccepted = false; row14.waiverName = ''; row14.waiverAcceptedAt = null; seedDb(db14);
  const reuse14 = await callErr('registration-checkout-create', Object.assign({ raceId: raceId14 }, REG_BODY({ distanceLabel: '5K', waiverName: 'Atleta Uno Firma' })), 2);
  check('deslinde: reuso de pendiente sin deslinde lo firma al reenviar', reuse14.ok && reuse14.result.data.reused === true && readDb().registrations.find(x => x.id === regId14).waiverAccepted === true, reuse14.result && reuse14.result.data);
  // Endpoint registration-waiver: pendiente viejo sin deslinde.
  const coOld = await callErr('registration-checkout-create', Object.assign({ raceId: raceId14 }, REG_BODY({ fullName: 'Atleta Dos', birthDate: '2012-03-01', gender: 'F', distanceLabel: '5K' })), 3);
  check('deslinde: segunda inscripción (pendiente) creada con deslinde', coOld.ok && coOld.result.status === 201, coOld.result && coOld.result.data);
  const regIdOld = coOld.ok ? coOld.result.data.registrationId : null;
  const dbOld = readDb(); const rowOld = dbOld.registrations.find(x => x.id === regIdOld); rowOld.waiverAccepted = false; rowOld.waiverName = ''; rowOld.waiverAcceptedAt = null; seedDb(dbOld);
  const waAnon = await callErr('registration-waiver', { registrationId: regIdOld, waiverName: 'Atleta Dos Firma' }, null);
  check('deslinde: firmar sin sesión → 401', !waAnon.ok && waAnon.status === 401, waAnon);
  const waOther = await callErr('registration-waiver', { registrationId: regIdOld, waiverName: 'Atleta Dos Firma' }, 2);
  check('deslinde: otro atleta no puede firmar mi deslinde (403)', !waOther.ok && waOther.status === 403, waOther);
  const waNoName = await callErr('registration-waiver', { registrationId: regIdOld, waiverName: '' }, 3);
  check('deslinde: firmar sin nombre → 400', !waNoName.ok && waNoName.status === 400, waNoName);
  const waOk = await callErr('registration-waiver', { registrationId: regIdOld, waiverName: 'Atleta Dos Firma' }, 3);
  check('deslinde: el dueño de la inscripción firma → 200 con fecha/hora', waOk.ok && waOk.result.data.waiverAccepted === true && !!waOk.result.data.waiverAcceptedAt, waOk.result && waOk.result.data);
  check('deslinde: la firma quedó guardada en la fila', (() => { const r = readDb().registrations.find(x => x.id === regIdOld); return r && r.waiverAccepted === true && r.waiverName === 'Atleta Dos Firma' && !!r.waiverAcceptedAt; })());
  const waAgain = await callErr('registration-waiver', { registrationId: regIdOld, waiverName: 'Atleta Dos Firma' }, 3);
  check('deslinde: firmar dos veces → 400', !waAgain.ok && waAgain.status === 400, waAgain);
  const waMissing = await callErr('registration-waiver', { registrationId: 99999, waiverName: 'X' }, 3);
  check('deslinde: inscripción inexistente → 404', !waMissing.ok && waMissing.status === 404, waMissing);
  const waDone = await callErr('registration-waiver', { registrationId: regId1, waiverName: 'Atleta Uno' }, 2);
  check('deslinde: inscripción confirmada ya no se puede firmar (400)', !waDone.ok && waDone.status === 400, waDone);
  // Frontend: calendario y deslinde.
  check('calendario: pestaña en navegación superior e inferior', (html.match(/data-view="calendar"/g) || []).length >= 2);
  check('calendario: existe la vista (view-calendar) con título', html.includes('id="view-calendar"') && html.includes('Calendario de carreras'));
  check('calendario: la tarjeta de organizadores enlaza al calendario', html.includes("showView('calendar')") && html.includes('Ver calendario de carreras'));
  check('calendario: showView reconoce calendar y carga el calendario', appJs.includes("'calendar'") && appJs.includes("if (v === 'calendar') loadCalendar();"));
  check('calendario: el calendario separa próximas de finalizadas', appJs.includes('Próximas carreras') && appJs.includes('Carreras finalizadas'));
  check('calendario: el inicio ya no mezcla carreras', !html.includes('id="homeRaces"') && !appJs.includes('homeRaces'));
  check('deslinde: el formulario tiene casilla + nombre + texto de la carta', appJs.includes('regWaiverCheck') && appJs.includes('regWaiverName') && appJs.includes('Carta responsiva'));
  check('deslinde: sin aceptar no se genera el link de pago', appJs.includes('Para inscribirte tienes que aceptar el deslinde'));
  check('deslinde: el checkout manda la aceptación y el nombre', appJs.includes('waiverAccepted') && appJs.includes('waiverName') && appJs.includes('/api/registration-checkout-create'));
  check('deslinde: pendiente sin firmar puede firmar antes de pagar', appJs.includes('signMyWaiver') && appJs.includes('/api/registration-waiver'));
  check('deslinde: el organizador ve columna Deslinde (+ CSV)', appJs.includes('<th>Deslinde</th>') && appJs.includes('Deslinde firmado'));
  check('deslinde: la inscripción confirmada muestra la firma', appJs.includes('Deslinde firmado el'));

  // ================= 15. Eliminar carrera =================
  section = '15-race-delete';
  console.log('\n[15] Eliminar carrera: dueño, bloqueo con pagadas, pendientes');
  // Aprobar al segundo organizador (creado en la sección 12) para el 403.
  const approveOrg2 = await callErr('approve-organizer', { userId: orgId2, approve: true }, 1);
  check('eliminar: el dueño aprueba al segundo organizador', approveOrg2.ok && approveOrg2.result.data.organizer.approved === true, approveOrg2.result && approveOrg2.result.data);
  // Carrera con confirmadas (sección 5): no se puede borrar.
  const delConfirmed = await callErr('race-delete', { raceId }, orgId);
  check('eliminar: con inscripciones pagadas → 400 con el motivo', !delConfirmed.ok && delConfirmed.status === 400 && /pagada/.test(delConfirmed.message || ''), delConfirmed);
  const stillThere = await callErr('race-get', {}, 1, { raceId });
  check('eliminar: la carrera con pagadas sigue existiendo', stillThere.ok && stillThere.result.data.race.id === raceId, stillThere.result && stillThere.result.data);
  // Carrera sin inscripciones: permisos.
  const raceDelA = await callErr('race-create', { name: 'Carrera A Borrar', eventDate: '2027-03-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  check('eliminar: carrera de prueba sin inscripciones creada', raceDelA.ok && raceDelA.result.data.race.id, raceDelA.result && raceDelA.result.data);
  const raceDelAId = raceDelA.ok ? raceDelA.result.data.race.id : null;
  const delAnon = await callErr('race-delete', { raceId: raceDelAId }, null);
  check('eliminar: sin sesión → 401', !delAnon.ok && delAnon.status === 401, delAnon);
  const delAthlete = await callErr('race-delete', { raceId: raceDelAId }, 2);
  check('eliminar: un atleta no puede borrar la carrera (403)', !delAthlete.ok && delAthlete.status === 403, delAthlete);
  const delOther = await callErr('race-delete', { raceId: raceDelAId }, orgId2);
  check('eliminar: otro organizador no puede borrarla (403)', !delOther.ok && delOther.status === 403, delOther);
  const delMissing = await callErr('race-delete', { raceId: 99999 }, orgId);
  check('eliminar: carrera inexistente → 404', !delMissing.ok && delMissing.status === 404, delMissing);
  const delOwner = await callErr('race-delete', { raceId: raceDelAId }, 1);
  check('eliminar: el dueño (Orlan) borra una carrera sin inscripciones → 200', delOwner.ok && delOwner.result.data.ok === true && delOwner.result.data.deletedPending === 0, delOwner.result && delOwner.result.data);
  const goneA = await callErr('race-get', {}, 1, { raceId: raceDelAId });
  check('eliminar: la carrera borrada ya no existe (404)', !goneA.ok && goneA.status === 404, goneA);
  check('eliminar: la carrera borrada ya no sale en la lista pública', !(await callErr('races', {}, null)).result.data.races.some(r => r.id === raceDelAId));
  // Carrera solo con pendientes: el organizador la borra y se borran las pendientes.
  const raceDelB = await callErr('race-create', { name: 'Carrera Solo Pendientes', eventDate: '2027-03-02', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  const raceDelBId = raceDelB.ok ? raceDelB.result.data.race.id : null;
  clipCalls = [];
  const coB = await callErr('registration-checkout-create', Object.assign({ raceId: raceDelBId }, REG_BODY({ distanceLabel: '5K' })), 2);
  check('eliminar: pendiente creado en la carrera B → 201', coB.ok && coB.result.status === 201, coB.result && coB.result.data);
  const regIdB = coB.ok ? coB.result.data.registrationId : null;
  const delB = await callErr('race-delete', { raceId: raceDelBId }, orgId);
  check('eliminar: solo pendientes → 200 y dice cuántas borró', delB.ok && delB.result.data.ok === true && delB.result.data.deletedPending === 1, delB.result && delB.result.data);
  check('eliminar: la pendiente se borró con la carrera', !readDb().registrations.some(x => x.id === regIdB) && !readDb().races.some(x => x.id === raceDelBId));
  // Carrera con una confirmada: bloqueo y la carrera sigue.
  const raceDelC = await callErr('race-create', { name: 'Carrera Con Pagada', eventDate: '2027-03-03', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  const raceDelCId = raceDelC.ok ? raceDelC.result.data.race.id : null;
  const coC = await callErr('registration-checkout-create', Object.assign({ raceId: raceDelCId }, REG_BODY({ distanceLabel: '5K' })), 2);
  check('eliminar: pendiente creado en la carrera C → 201', coC.ok && coC.result.status === 201, coC.result && coC.result.data);
  const regIdC = coC.ok ? coC.result.data.registrationId : null;
  // La confirmación por webhook ya se prueba en la sección 7; aquí se
  // siembra la confirmación directo en la BD porque el mock de Clip
  // reutiliza los ids 'clip-test-N' entre secciones y el webhook
  // encontraría la inscripción vieja ya confirmada.
  const dbC = readDb(); const rowC = dbC.registrations.find(x => x.id === regIdC); rowC.status = 'completed'; rowC.bib = 1; rowC.paidAt = new Date().toISOString(); seedDb(dbC);
  check('eliminar: la inscripción de la carrera C quedó confirmada', (() => { const r = readDb().registrations.find(x => x.id === regIdC); return r && r.status === 'completed' && r.bib === 1; })());
  const delC = await callErr('race-delete', { raceId: raceDelCId }, orgId);
  check('eliminar: con 1 pagada → 400 con el motivo', !delC.ok && delC.status === 400 && /pagada/.test(delC.message || ''), delC);
  const stillC = await callErr('race-get', {}, 1, { raceId: raceDelCId });
  check('eliminar: la carrera con 1 pagada sigue existiendo', stillC.ok && stillC.result.data.race.id === raceDelCId, stillC.result && stillC.result.data);
  // Frontend: botón, confirmación y motivo.
  check('eliminar: el panel del organizador tiene botón Eliminar carrera', appJs.includes('Eliminar carrera') && appJs.includes("'/api/race-delete'") && appJs.includes('function deleteRace'));
  check('eliminar: la confirmación pregunta antes de borrar', appJs.includes('¿Seguro que quieres eliminar esta carrera?'));
  check('eliminar: con pagadas el botón muestra el motivo', appJs.includes('Tiene inscripciones pagadas: no se puede eliminar'));
  check('eliminar: la página de la carrera muestra el botón a su dueño', appJs.includes('canDeleteRace') && appJs.includes('deleteRaceHtml'));
  const delFn = appJs.slice(appJs.indexOf('async function deleteRace'));
  check('eliminar: tras borrar se refrescan panel y calendario', delFn.includes('loadOrganizer(true)') && delFn.includes('loadCalendar()') && delFn.includes("showView('calendar')"));

  // ================= 16. Precios por fecha / pronto pago =================
  section = '16-early-bird';
  console.log('\n[16] Pronto pago: precio efectivo en el servidor, edición del organizador');
  // Validación al crear: pronto pago mayor o igual que el normal, solo
  // precio sin fecha, solo fecha sin precio, fecha inválida → 400.
  const ebBadHigh = await callErr('race-create', { name: 'EB Malo 1', eventDate: '2027-06-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 550, earlyPriceMxn: 550, earlyUntil: '2999-01-01' }] }, orgId);
  check('pronto pago: precio igual al normal → 400', !ebBadHigh.ok && ebBadHigh.status === 400 && /menor/.test(ebBadHigh.message || ''), ebBadHigh);
  const ebBadNoDate = await callErr('race-create', { name: 'EB Malo 2', eventDate: '2027-06-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 550, earlyPriceMxn: 500 }] }, orgId);
  check('pronto pago: precio sin fecha límite → 400', !ebBadNoDate.ok && ebBadNoDate.status === 400, ebBadNoDate);
  const ebBadNoPrice = await callErr('race-create', { name: 'EB Malo 3', eventDate: '2027-06-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 550, earlyUntil: '2999-01-01' }] }, orgId);
  check('pronto pago: fecha sin precio → 400', !ebBadNoPrice.ok && ebBadNoPrice.status === 400, ebBadNoPrice);
  const ebBadDate = await callErr('race-create', { name: 'EB Malo 4', eventDate: '2027-06-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 550, earlyPriceMxn: 500, earlyUntil: '2027-13-40' }] }, orgId);
  check('pronto pago: fecha inválida → 400', !ebBadDate.ok && ebBadDate.status === 400, ebBadDate);
  // Carrera con pronto pago activo (5K), vencido (10K) y sin pronto pago (15K).
  const ebRace = await callErr('race-create', { name: 'Carrera Pronto Pago', eventDate: '2027-06-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 550, earlyPriceMxn: 500, earlyUntil: '2999-01-01' }, { label: '10K', priceMxn: 700, earlyPriceMxn: 650, earlyUntil: '2000-01-01' }, { label: '15K', priceMxn: 800 }] }, orgId);
  check('pronto pago: carrera con pronto pago creada → 201', ebRace.ok && ebRace.result.status === 201, ebRace.result && ebRace.result.data);
  const ebRaceId = ebRace.ok ? ebRace.result.data.race.id : null;
  const ebGet = await callErr('race-get', {}, null, { raceId: ebRaceId });
  const ebDists = ebGet.ok ? ebGet.result.data.race.distances : [];
  const eb5 = ebDists.find(d => d.label === '5K');
  const eb10 = ebDists.find(d => d.label === '10K');
  const eb15 = ebDists.find(d => d.label === '15K');
  check('pronto pago: race-get muestra precio vigente 5K $500 activo', eb5 && eb5.effectivePriceMxn === 500 && eb5.earlyActive === true && eb5.earlyPriceMxn === 500 && eb5.earlyUntil === '2999-01-01', eb5);
  check('pronto pago: race-get muestra 10K vencido a precio normal $700', eb10 && eb10.effectivePriceMxn === 700 && eb10.earlyActive === false, eb10);
  check('pronto pago: race-get muestra 15K sin pronto pago a $800', eb15 && eb15.effectivePriceMxn === 800 && eb15.earlyActive === false && eb15.earlyPriceMxn == null, eb15);
  // Checkout: el precio efectivo viene del servidor.
  clipCalls = [];
  const ebCo1 = await callErr('registration-checkout-create', Object.assign({ raceId: ebRaceId }, REG_BODY({ distanceLabel: '5K' })), 2);
  check('pronto pago: checkout 5K activo cobra $500 → total $521.16', ebCo1.ok && ebCo1.result.data.price === 500 && ebCo1.result.data.clipFee === 21.16 && ebCo1.result.data.total === 521.16 && ebCo1.result.data.earlyActive === true, ebCo1.result && ebCo1.result.data);
  check('pronto pago: el link de Clip se creó con el total del pronto pago', clipCalls.length === 1 && clipCalls[0].amount === 521.16, clipCalls[0]);
  const ebRegId1 = ebCo1.ok ? ebCo1.result.data.registrationId : null;
  check('pronto pago: la fila guarda el precio efectivo $500', (() => { const r = readDb().registrations.find(x => x.id === ebRegId1); return r && r.priceMxn === 500 && r.totalMxn === 521.16; })());
  clipCalls = [];
  const ebCo2 = await callErr('registration-checkout-create', Object.assign({ raceId: ebRaceId }, REG_BODY({ distanceLabel: '10K' })), 3);
  check('pronto pago: checkout 10K vencido cobra el normal $700 → total $729.62', ebCo2.ok && ebCo2.result.data.price === 700 && ebCo2.result.data.total === 729.62 && ebCo2.result.data.earlyActive === false, ebCo2.result && ebCo2.result.data);
  // El cliente no decide el precio: manda priceMxn/totalMxn y el
  // servidor los ignora.
  const ebCoForce = await callErr('registration-checkout-create', Object.assign({ raceId: ebRaceId }, REG_BODY({ distanceLabel: '5K' }), { priceMxn: 1, totalMxn: 1 }), 1);
  check('pronto pago: el cliente no puede forzar otro precio (manda $1, cobra $500)', ebCoForce.ok && ebCoForce.result.data.price === 500 && ebCoForce.result.data.total === 521.16, ebCoForce.result && ebCoForce.result.data);
  // Edición por el organizador: cambia el pronto pago, no el base.
  const ebUpdBad = await callErr('race-update', { raceId: ebRaceId, distances: [{ label: '5K', earlyPriceMxn: 600, earlyUntil: '2999-01-01' }] }, orgId);
  check('pronto pago: editar a precio mayor que el normal → 400', !ebUpdBad.ok && ebUpdBad.status === 400, ebUpdBad);
  const ebUpdUnknown = await callErr('race-update', { raceId: ebRaceId, distances: [{ label: '21K', earlyPriceMxn: 500, earlyUntil: '2999-01-01' }] }, orgId);
  check('pronto pago: editar una distancia que no existe → 400', !ebUpdUnknown.ok && ebUpdUnknown.status === 400, ebUpdUnknown);
  const ebUpdOther = await callErr('race-update', { raceId: ebRaceId, distances: [{ label: '5K', earlyPriceMxn: 450, earlyUntil: '2999-06-01' }] }, 2);
  check('pronto pago: otro usuario no puede editar el pronto pago (403)', !ebUpdOther.ok && ebUpdOther.status === 403, ebUpdOther);
  const ebUpd = await callErr('race-update', { raceId: ebRaceId, distances: [{ label: '5K', earlyPriceMxn: 450, earlyUntil: '2999-06-01' }] }, orgId);
  check('pronto pago: el organizador cambia el pronto pago → 200', ebUpd.ok && ebUpd.result.data.race.distances.find(d => d.label === '5K').earlyPriceMxn === 450, ebUpd.result && ebUpd.result.data);
  const ebGet2 = await callErr('race-get', {}, null, { raceId: ebRaceId });
  const eb5b = ebGet2.ok ? ebGet2.result.data.race.distances.find(d => d.label === '5K') : null;
  check('pronto pago: el precio base sigue en $550 tras editar el pronto pago', eb5b && eb5b.priceMxn === 550 && eb5b.effectivePriceMxn === 450, eb5b);
  clipCalls = [];
  const ebCo3 = await callErr('registration-checkout-create', Object.assign({ raceId: ebRaceId }, REG_BODY({ distanceLabel: '5K' })), orgId2);
  check('pronto pago: checkout con el nuevo pronto pago cobra $450 → total $469.04', ebCo3.ok && ebCo3.result.data.price === 450 && ebCo3.result.data.total === 469.04, ebCo3.result && ebCo3.result.data);
  // Quitar el pronto pago: campos vacíos lo borran, el base no cambia.
  const ebClear = await callErr('race-update', { raceId: ebRaceId, distances: [{ label: '5K', earlyPriceMxn: null, earlyUntil: null }] }, orgId);
  check('pronto pago: quitarlo con campos vacíos → 200', ebClear.ok, ebClear.result && ebClear.result.data);
  const ebGet3 = await callErr('race-get', {}, null, { raceId: ebRaceId });
  const eb5c = ebGet3.ok ? ebGet3.result.data.race.distances.find(d => d.label === '5K') : null;
  check('pronto pago: sin pronto pago el vigente vuelve al normal $550', eb5c && eb5c.effectivePriceMxn === 550 && eb5c.earlyActive === false && eb5c.earlyPriceMxn == null, eb5c);
  // Reuso: el pendiente creado con pronto pago $500 sigue cobrando $500
  // aunque el pronto pago ya se haya quitado.
  const ebReuse = await callErr('registration-checkout-create', Object.assign({ raceId: ebRaceId }, REG_BODY({ distanceLabel: '5K' })), 2);
  check('pronto pago: el reuso cobra lo ya cobrado ($500), no el precio nuevo', ebReuse.ok && ebReuse.result.data.reused === true && ebReuse.result.data.price === 500 && ebReuse.result.data.total === 521.16 && ebReuse.result.data.registrationId === ebRegId1, ebReuse.result && ebReuse.result.data);
  // Sin pronto pago (carrera vieja de la sección 5): todo igual que antes.
  const oldGet = await callErr('race-get', {}, null, { raceId });
  const oldDists = oldGet.ok ? oldGet.result.data.race.distances : [];
  check('pronto pago: carreras viejas sin pronto pago no cambian (vigente = normal)', oldDists.length === 2 && oldDists.every(d => d.effectivePriceMxn === Number(d.priceMxn) && d.earlyActive === false), oldDists);
  // Frontend: precio vigente, fecha límite y edición.
  check('pronto pago: el calendario muestra el precio vigente y la fecha límite', appJs.includes('raceDistText') && appJs.includes('pronto pago hasta el') && appJs.includes('raceDistPrice'));
  check('pronto pago: la página de la carrera muestra el vigente en el selector y el desglose', appJs.includes('Pronto pago hasta el') && appJs.includes('raceDistPrice(d)'));
  check('pronto pago: el formulario de crear carrera tiene precio + fecha de pronto pago', appJs.includes('rcD1E') && appJs.includes('rcD1U') && appJs.includes('Pronto pago (opcional)'));
  check('pronto pago: el panel del organizador edita el pronto pago por distancia', appJs.includes('reEarlyP-') && appJs.includes('reEarlyU-') && appJs.includes('El pronto pago (precio y fecha límite) sí se puede cambiar'));

  // ================= 17. Calendario mensual =================
  section = '17-month-calendar';
  console.log('\n[17] Calendario mensual: cuadrícula, flechas y círculos de carrera');
  check('mes: la vista tiene el contenedor de la cuadrícula debajo de la lista', html.includes('id="calendarList"') && html.includes('id="calendarMonth"') && html.indexOf('id="calendarMonth"') > html.indexOf('id="calendarList"'));
  check('mes: existe la función que dibuja la cuadrícula', appJs.includes('function renderMonthCalendar') && appJs.includes("$('#calendarMonth')"));
  check('mes: el encabezado lleva mes y año con flechas ‹ › para cambiar de mes', appJs.includes('function changeCalendarMonth') && appJs.includes("changeCalendarMonth(-1)") && appJs.includes("changeCalendarMonth(1)") && appJs.includes('Mes anterior') && appJs.includes('Mes siguiente'));
  check('mes: la semana empieza en lunes (Lun-Dom)', appJs.includes("'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'"));
  check('mes: los días con carrera llevan círculo dorado (race-circle + has-race)', appJs.includes('class="month-day has-race') && appJs.includes('class="race-circle"'));
  check('mes: las fechas de las carreras se toman de la misma lista del calendario', appJs.includes('calendarRaces = races') && appJs.includes('function loadCalendar') && appJs.includes('renderMonthCalendar()'));
  check('mes: el mes inicial es el mes actual', appJs.includes("calendarMonth = { y: n.getFullYear(), m: n.getMonth() }"));
  check('mes: picar un día con una carrera la abre', appJs.includes('function openMonthDay') && appJs.includes("dayRaces.length === 1") && appJs.includes("showView('race'); loadRace("));
  check('mes: picar un día con varias carreras las lista debajo de la cuadrícula', appJs.includes("dayRaces.length > 1") && appJs.includes("$('#monthDayRaces')") && appJs.includes('raceCard(r)'));
  check('mes: los estilos de la cuadrícula existen (grid 7 columnas, círculo, flechas)', html.includes('.month-grid') && html.includes('grid-template-columns: repeat(7, 1fr)') && html.includes('.race-circle') && html.includes('.month-cal-nav'));
  // Lógica de fechas (mismas fórmulas del render): diciembre 2026
  // empieza en martes (2 huecos tras el lunes) y tiene 31 días.
  check('mes: diciembre 2026 empieza en martes y tiene 31 días', (new Date(Date.UTC(2026, 11, 1)).getUTCDay() + 6) % 7 === 1 && new Date(Date.UTC(2026, 11 + 1, 0)).getUTCDate() === 31);
  check('mes: febrero 2027 empieza en lunes y tiene 28 días', (new Date(Date.UTC(2027, 1, 1)).getUTCDay() + 6) % 7 === 0 && new Date(Date.UTC(2027, 1 + 1, 0)).getUTCDate() === 28);

  // ================= 18. Pestañas Próximas carreras / Calendario / Carreras finalizadas =================
  section = '18-calendar-tabs';
  console.log('\n[18] Pestañas del calendario de carreras (Próximas carreras / Calendario / Carreras finalizadas)');
  check('pestañas: existen las tres (Próximas carreras, Calendario, Carreras finalizadas) en ese orden', html.includes('data-cal-tab="list"') && html.includes('data-cal-tab="month"') && html.includes('data-cal-tab="past"') && html.indexOf('data-cal-tab="list"') < html.indexOf('data-cal-tab="month"') && html.indexOf('data-cal-tab="month"') < html.indexOf('data-cal-tab="past"') && html.includes('<span>Próximas</span><span>carreras</span>') && html.includes('<span>Calendario</span>') && html.includes('<span>Carreras</span><span>finalizadas</span>'));
  check('pestañas: la barra está dentro de la vista del calendario', html.indexOf('class="cal-tabs"') > html.indexOf('id="view-calendar"') && html.indexOf('class="cal-tabs"') < html.indexOf('id="calendarList"'));
  check('pestañas: Próximas carreras activa por defecto en el HTML', html.includes('class="cal-tab active" data-cal-tab="list"'));
  check('pestañas: la cuadrícula del mes y las finalizadas empiezan ocultas', html.includes('id="calendarMonth" class="hidden"') && html.includes('id="calendarPast" class="hidden"'));
  check('pestañas: existe el contenedor de carreras finalizadas', html.includes('id="calendarPast"'));
  check('pestañas: existe setCalendarTab y la pestaña por defecto es Próximas carreras', appJs.includes('function setCalendarTab') && appJs.includes("let calendarTab = 'list'"));
  check('pestañas: cambiar de pestaña muestra solo su sección y marca la activa', appJs.includes("classList.toggle('hidden', tab !== 'list')") && appJs.includes("classList.toggle('hidden', tab !== 'month')") && appJs.includes("classList.toggle('hidden', tab !== 'past')") && appJs.includes("b.classList.toggle('active', b.dataset.calTab === tab)"));
  check('pestañas: al abrir Calendario se dibuja la cuadrícula del mes', appJs.includes("if (tab === 'month') renderMonthCalendar()"));
  check('pestañas: loadCalendar separa próximas de finalizadas', appJs.includes("const pastBox = $('#calendarPast')") && appJs.includes('pastBox.innerHTML = pastHtml') && appJs.includes('Carreras finalizadas</h3>'));
  check('pestañas: la lista ya no mezcla las finalizadas en el mismo bloque', !/if \(past\.length\) html \+=/.test(appJs));
  check('pestañas: al cargar se aplica la pestaña (Próximas carreras por defecto)', appJs.includes("setCalendarTab(calendarTab || 'list')"));
  check('pestañas: botones verdes que caben sin scroll lateral', html.includes('.cal-tabs { display: flex; gap: 8px;') && html.includes('.cal-tab { flex: 1 1 0; min-width: 0;') && html.includes('.cal-tab.active { background: linear-gradient(180deg, #3ddc84, #1f9d57);') && !html.includes('.cal-tabs { display: flex; gap: 24px;'));

  // ================= 19. Contacto de emergencia =================
  section = '19-emergency-contact';
  console.log('\n[19] Contacto de emergencia: obligatorio, guardado y visible');
  const emRace = await callErr('race-create', { name: 'Carrera Emergencia', eventDate: '2027-04-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  check('emergencia: carrera de prueba creada', emRace.ok && emRace.result.data.race.id, emRace.result && emRace.result.data);
  const emRaceId = emRace.ok ? emRace.result.data.race.id : null;
  const emNoName = await callErr('registration-checkout-create', Object.assign({ raceId: emRaceId }, REG_BODY({ emergencyName: '' })), 2);
  check('emergencia: sin nombre del contacto → 400', !emNoName.ok && emNoName.status === 400 && /emergencia/i.test(emNoName.message || ''), emNoName);
  const emNoPhone = await callErr('registration-checkout-create', Object.assign({ raceId: emRaceId }, REG_BODY({ emergencyPhone: '' })), 2);
  check('emergencia: sin teléfono del contacto → 400', !emNoPhone.ok && emNoPhone.status === 400 && /emergencia/i.test(emNoPhone.message || ''), emNoPhone);
  clipCalls = [];
  const emCo = await callErr('registration-checkout-create', Object.assign({ raceId: emRaceId }, REG_BODY({ distanceLabel: '5K', emergencyName: 'Mamá', emergencyPhone: '6467654321' })), 2);
  check('emergencia: con contacto completo → 201', emCo.ok && emCo.result.status === 201, emCo.result && emCo.result.data);
  const emRegId = emCo.ok ? emCo.result.data.registrationId : null;
  check('emergencia: la fila guarda nombre y teléfono del contacto', (() => { const r = readDb().registrations.find(x => x.id === emRegId); return r && r.emergencyName === 'Mamá' && r.emergencyPhone === '6467654321'; })());
  const emRegs = await callErr('race-registrations', {}, orgId, { raceId: emRaceId });
  const emRow = emRegs.ok ? (emRegs.result.data.registrations || []).find(x => x.id === emRegId) : null;
  check('emergencia: el organizador ve el contacto en su panel', emRow && emRow.emergencyName === 'Mamá' && emRow.emergencyPhone === '6467654321', emRow);
  check('emergencia: el formulario pide nombre y teléfono del contacto', appJs.includes('regEmName') && appJs.includes('regEmPhone') && appJs.includes('Contacto de emergencia — nombre'));
  check('emergencia: la tabla del organizador tiene columna de contacto', appJs.includes('<th>Contacto emergencia</th>') && appJs.includes('esc(r.emergencyName)'));
  check('emergencia: el CSV incluye nombre y teléfono del contacto', appJs.includes('Contacto emergencia,Teléfono emergencia'));

  // ================= 20. Cupones de inscripción =================
  section = '20-race-coupons';
  console.log('\n[20] Cupones de inscripción: el organizador crea, el total baja antes de Clip');
  const cpRace = await callErr('race-create', { name: 'Carrera Cupones', eventDate: '2027-05-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }, { label: '10K', priceMxn: 400 }] }, orgId);
  const cpRaceId = cpRace.ok ? cpRace.result.data.race.id : null;
  check('cupón: carrera de prueba creada', cpRace.ok && cpRaceId, cpRace.result && cpRace.result.data);
  const cpByAthlete = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'EQUIPO10', discountPercent: 10 }, 2);
  check('cupón: un atleta no puede crear cupones (403)', !cpByAthlete.ok && cpByAthlete.status === 403, cpByAthlete);
  const cpAnon = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'EQUIPO10', discountPercent: 10 }, null);
  check('cupón: sin sesión → 401', !cpAnon.ok && cpAnon.status === 401, cpAnon);
  const cpShort = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'AB', discountPercent: 10 }, orgId);
  check('cupón: código de 2 letras → 400', !cpShort.ok && cpShort.status === 400, cpShort);
  const cpPct0 = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'CERO', discountPercent: 0 }, orgId);
  check('cupón: 0% → 400', !cpPct0.ok && cpPct0.status === 400, cpPct0);
  const cpPct101 = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'CIENTOUNO', discountPercent: 101 }, orgId);
  check('cupón: 101% → 400', !cpPct101.ok && cpPct101.status === 400, cpPct101);
  const cpMax0 = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'MAXCERO', discountPercent: 10, maxUses: 0 }, orgId);
  check('cupón: tope de usos 0 → 400', !cpMax0.ok && cpMax0.status === 400, cpMax0);
  const cpBadDate = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'FECHAMALA', discountPercent: 10, expiresAt: '2027-13-40' }, orgId);
  check('cupón: fecha de expiración inválida → 400', !cpBadDate.ok && cpBadDate.status === 400, cpBadDate);
  const cpOk = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'equipo10', discountPercent: 10, maxUses: 2, expiresAt: '2999-01-01' }, orgId);
  check('cupón: el organizador crea EQUIPO10 10% con tope 2 → 201 (el código se guarda en mayúsculas)', cpOk.ok && cpOk.result.status === 201 && cpOk.result.data.coupon.code === 'EQUIPO10' && cpOk.result.data.coupon.discountPercent === 10 && cpOk.result.data.coupon.maxUses === 2 && cpOk.result.data.coupon.uses === 0, cpOk.result && cpOk.result.data);
  const cpId = cpOk.ok ? cpOk.result.data.coupon.id : null;
  const cpDup = await callErr('race-coupon-create', { raceId: raceId, code: 'EQUIPO10', discountPercent: 20 }, orgId);
  check('cupón: el código es único en toda la plataforma (otra carrera, mismo código → 400)', !cpDup.ok && cpDup.status === 400, cpDup);
  const cpOtherRace = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'OTRACARRERA', discountPercent: 5 }, orgId2);
  check('cupón: otro organizador no crea cupones en mi carrera (403)', !cpOtherRace.ok && cpOtherRace.status === 403, cpOtherRace);
  const cpValBad = await callErr('validate-race-coupon', { raceId: cpRaceId, code: 'NOEXISTE' }, 2);
  check('cupón: validar un código que no existe → 400', !cpValBad.ok && cpValBad.status === 400, cpValBad);
  const cpVal = await callErr('validate-race-coupon', { raceId: cpRaceId, code: 'equipo10' }, 2);
  check('cupón: validar EQUIPO10 (en minúsculas) → 200 con 10% y 2 usos', cpVal.ok && cpVal.result.data.discountPercent === 10 && cpVal.result.data.maxUses === 2 && cpVal.result.data.usesLeft === 2, cpVal.result && cpVal.result.data);
  const cpValWrongRace = await callErr('validate-race-coupon', { raceId: raceId, code: 'EQUIPO10' }, 2);
  check('cupón: el cupón no vale para otra carrera → 400', !cpValWrongRace.ok && cpValWrongRace.status === 400, cpValWrongRace);
  clipCalls = [];
  const cpCoBad = await callErr('registration-checkout-create', Object.assign({ raceId: cpRaceId }, REG_BODY(), { couponCode: 'NOEXISTE' }), 2);
  check('cupón: checkout con código inválido → 400 y no deja fila', !cpCoBad.ok && cpCoBad.status === 400 && readDb().registrations.filter(x => x.userId === 2 && x.raceId === cpRaceId).length === 0, cpCoBad);
  const cpCo = await callErr('registration-checkout-create', Object.assign({ raceId: cpRaceId }, REG_BODY({ distanceLabel: '5K' }), { couponCode: 'equipo10', priceMxn: 1, totalMxn: 1 }), 2);
  check('cupón: checkout 5K $350 −10% = $315 → total $328.33, Clip $13.33 (el cliente no fuerza el precio)', cpCo.ok && cpCo.result.data.price === 315 && cpCo.result.data.clipFee === 13.33 && cpCo.result.data.total === 328.33 && cpCo.result.data.couponCode === 'EQUIPO10' && cpCo.result.data.couponDiscountPercent === 10, cpCo.result && cpCo.result.data);
  check('cupón: el link de Clip se creó con el total ya descontado', clipCalls.length === 1 && clipCalls[0].amount === 328.33, clipCalls[0]);
  const cpRegId = cpCo.ok ? cpCo.result.data.registrationId : null;
  check('cupón: la fila guarda el cupón y el precio descontado', (() => { const r = readDb().registrations.find(x => x.id === cpRegId); return r && r.couponCode === 'EQUIPO10' && r.priceMxn === 315 && r.totalMxn === 328.33 && r.status === 'pending'; })());
  const cpList0 = await callErr('list-race-coupons', {}, orgId, { raceId: cpRaceId });
  check('cupón: un pendiente NO quema el cupón (usos sigue en 0)', cpList0.ok && (cpList0.result.data.coupons || []).some(c => c.id === cpId && c.uses === 0), cpList0.result && cpList0.result.data);
  check('cupón: sin canje registrado mientras está pendiente', !(readDb().raceCouponRedemptions || []).some(x => x.registrationId === cpRegId));
  // Confirmación por webhook: el cupón se canjea SOLO al confirmarse.
  // El mock de Clip reutiliza los ids 'clip-test-N' entre secciones, así
  // que se siembra un id único (patrón de la sección 15).
  const cpDb = readDb(); const cpRow = cpDb.registrations.find(x => x.id === cpRegId); cpRow.clipPaymentRequestId = 'clip-coupon-20a'; seedDb(cpDb);
  const cpWh = await callErr('clip-webhook', { id: 'clip-coupon-20a' }, null);
  check('cupón: el webhook confirma la inscripción con cupón y asigna dorsal 1', cpWh.ok && cpWh.result.data.paid === true && cpWh.result.data.bib === 1, cpWh.result && cpWh.result.data);
  const cpList1 = await callErr('list-race-coupons', {}, orgId, { raceId: cpRaceId });
  check('cupón: al confirmarse el pago el cupón se quema (usos 1 de 2)', cpList1.ok && (cpList1.result.data.coupons || []).some(c => c.id === cpId && c.uses === 1), cpList1.result && cpList1.result.data);
  check('cupón: quedó el canje registrado con la inscripción', (readDb().raceCouponRedemptions || []).some(x => x.couponId === cpId && x.registrationId === cpRegId));
  const cpCo2 = await callErr('registration-checkout-create', Object.assign({ raceId: cpRaceId }, REG_BODY({ distanceLabel: '10K', fullName: 'Atleta Dos' }), { couponCode: 'EQUIPO10' }), 3);
  check('cupón: segundo atleta con el cupón: 10K $400 −10% = $360 → total $375.23', cpCo2.ok && cpCo2.result.data.price === 360 && cpCo2.result.data.total === 375.23, cpCo2.result && cpCo2.result.data);
  const cpRegId2 = cpCo2.ok ? cpCo2.result.data.registrationId : null;
  const cpDb2 = readDb(); const cpRow2 = cpDb2.registrations.find(x => x.id === cpRegId2); cpRow2.clipPaymentRequestId = 'clip-coupon-20b'; seedDb(cpDb2);
  const cpWh2 = await callErr('clip-webhook', { id: 'clip-coupon-20b' }, null);
  check('cupón: el segundo pago se confirma con dorsal 2', cpWh2.ok && cpWh2.result.data.paid === true && cpWh2.result.data.bib === 2, cpWh2.result && cpWh2.result.data);
  const cpList2 = await callErr('list-race-coupons', {}, orgId, { raceId: cpRaceId });
  check('cupón: usos 2 de 2 tras el segundo pago', cpList2.ok && (cpList2.result.data.coupons || []).some(c => c.id === cpId && c.uses === 2), cpList2.result && cpList2.result.data);
  const cpCo3 = await callErr('registration-checkout-create', Object.assign({ raceId: cpRaceId }, REG_BODY({ distanceLabel: '5K' }), { couponCode: 'EQUIPO10' }), 1);
  check('cupón: con el tope de usos alcanzado → 400', !cpCo3.ok && cpCo3.status === 400 && /acabó|tope|usos/i.test(cpCo3.message || ''), cpCo3);
  const cpValUsed = await callErr('validate-race-coupon', { raceId: cpRaceId, code: 'EQUIPO10' }, 1);
  check('cupón: validar un cupón agotado → 400', !cpValUsed.ok && cpValUsed.status === 400, cpValUsed);
  const cpExp = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'VENCIDO1', discountPercent: 10, expiresAt: '2000-01-01' }, orgId);
  check('cupón: cupón vencido creado (para probar la validación)', cpExp.ok && cpExp.result.data.coupon.code === 'VENCIDO1', cpExp.result && cpExp.result.data);
  const cpValExp = await callErr('validate-race-coupon', { raceId: cpRaceId, code: 'VENCIDO1' }, 2);
  check('cupón: validar un cupón vencido → 400', !cpValExp.ok && cpValExp.status === 400, cpValExp);
  const cpOff = await callErr('race-coupon-create', { raceId: cpRaceId, code: 'APAGADO1', discountPercent: 10 }, orgId);
  const cpOffId = cpOff.ok ? cpOff.result.data.coupon.id : null;
  const cpDeactAth = await callErr('deactivate-race-coupon', { couponId: cpOffId }, 2);
  check('cupón: un atleta no puede apagar un cupón (403)', !cpDeactAth.ok && cpDeactAth.status === 403, cpDeactAth);
  const cpDeact = await callErr('deactivate-race-coupon', { couponId: cpOffId }, orgId);
  check('cupón: el organizador apaga su cupón → 200', cpDeact.ok && cpDeact.result.data.coupon.active === false, cpDeact.result && cpDeact.result.data);
  const cpValOff = await callErr('validate-race-coupon', { raceId: cpRaceId, code: 'APAGADO1' }, 2);
  check('cupón: validar un cupón apagado → 400', !cpValOff.ok && cpValOff.status === 400, cpValOff);
  check('cupón: el formulario tiene campo de código + botón Aplicar', appJs.includes('regCoupon') && appJs.includes('applyRegCoupon') && appJs.includes('Código de descuento'));
  check('cupón: el desglose muestra el descuento aplicado', appJs.includes('regCoupon.discountPercent'));
  check('cupón: el panel del organizador crea y apaga cupones', appJs.includes('toggleRaceCoupons') && appJs.includes('submitRaceCoupon') && appJs.includes('deactivateRaceCoupon') && appJs.includes("'/api/race-coupon-create'"));

  // ================= 21. Boleto QR =================
  section = '21-qr-ticket';
  console.log('\n[21] Boleto QR: solo inscripciones confirmadas, token con HMAC');
  const qr = require(path.join(libDir, 'qr.js'));
  check('qr: el codificador vendored existe y exporta encodeQr/qrSvg', qr && typeof qr.encodeQr === 'function' && typeof qr.qrSvg === 'function');
  const qrCode = H.ticketCodeFor(cpRegId);
  check('qr: el código del boleto tiene formato OC-<id>-<8 hex>', typeof qrCode === 'string' && /^OC-\d+-[0-9a-f]{8}$/.test(qrCode), qrCode);
  check('qr: parseTicketCode recupera el id del código válido', H.parseTicketCode(qrCode) === cpRegId, H.parseTicketCode(qrCode));
  const qrForged = qrCode.slice(0, -1) + (qrCode.slice(-1) === '0' ? '1' : '0');
  check('qr: un código falsificado (último dígito cambiado) no valida', H.parseTicketCode(qrForged) === null, H.parseTicketCode(qrForged));
  check('qr: un código de otra inscripción no valida para esta', H.parseTicketCode(H.ticketCodeFor(cpRegId2)) === cpRegId2 && H.parseTicketCode(H.ticketCodeFor(cpRegId2)) !== cpRegId);
  check('qr: basura y códigos cortos no validan', H.parseTicketCode('OC-1-abc') === null && H.parseTicketCode('hola') === null && H.parseTicketCode('') === null && H.parseTicketCode(null) === null);
  const qrMat = qr.encodeQr(qrCode);
  check('qr: el código se codifica en una matriz cuadrada (versión 1-3)', qrMat && qrMat.size >= 21 && qrMat.size <= 29 && qrMat.modules.length === qrMat.size, qrMat && qrMat.size);
  check('qr: la matriz tiene los 3 patrones de búsqueda (esquinas)', qrMat && !!qrMat.modules[0][0] && !!qrMat.modules[0][qrMat.size - 1] && !!qrMat.modules[qrMat.size - 1][0]);
  const qrSvg = qr.qrSvg(qrCode);
  // qrSvg pinta un path con un segmento "M x y h1v1h-1z" por módulo oscuro.
  check('qr: el SVG pinta un segmento por módulo oscuro', qrSvg.includes('<svg') && (qrSvg.match(/M\d+ \d+h1v1h-1z/g) || []).length === qrMat.modules.flat().filter(v => v).length, (qrSvg.match(/M\d+ \d+h1v1h-1z/g) || []).length);
  const tkAnon = await callErr('registration-ticket', {}, null, { registrationId: cpRegId });
  check('qr: sin sesión → 401', !tkAnon.ok && tkAnon.status === 401, tkAnon);
  const tkOther = await callErr('registration-ticket', {}, 3, { registrationId: cpRegId });
  check('qr: otro atleta no ve mi boleto (403)', !tkOther.ok && tkOther.status === 403, tkOther);
  const tkMine = await callErr('registration-ticket', {}, 2, { registrationId: cpRegId });
  check('qr: el dueño de la inscripción ve su boleto con QR y código', tkMine.ok && tkMine.result.data.code === qrCode && tkMine.result.data.qrSvg.includes('<svg') && tkMine.result.data.bib === 1 && tkMine.result.data.raceName === 'Carrera Cupones', tkMine.result && tkMine.result.data);
  const tkOrg = await callErr('registration-ticket', {}, orgId, { registrationId: cpRegId });
  check('qr: el organizador ve el boleto de su inscrito', tkOrg.ok && tkOrg.result.data.code === qrCode, tkOrg.result && tkOrg.result.data);
  const tkOwner = await callErr('registration-ticket', {}, 1, { registrationId: cpRegId });
  check('qr: el dueño de la plataforma ve cualquier boleto', tkOwner.ok && tkOwner.result.data.code === qrCode, tkOwner.result && tkOwner.result.data);
  const tkPend = await callErr('registration-ticket', {}, 2, { registrationId: emRegId });
  check('qr: una inscripción PENDIENTE no tiene boleto (400)', !tkPend.ok && tkPend.status === 400, tkPend);
  const myAnon = await callErr('my-registrations', {}, null);
  check('qr: Mis inscripciones sin sesión → 401', !myAnon.ok && myAnon.status === 401, myAnon);
  const myRegs = await callErr('my-registrations', {}, 2);
  check('qr: Mis inscripciones trae la confirmada con dorsal y carrera', myRegs.ok && (myRegs.result.data.registrations || []).some(r => r.id === cpRegId && r.bib === 1 && r.status === 'completed' && r.raceName === 'Carrera Cupones'), myRegs.result && myRegs.result.data);
  check('qr: Mi cuenta tiene la tarjeta Mis inscripciones', html.includes('Mis inscripciones') && html.includes('id="myRegsBox"'));
  check('qr: el frontend carga Mis inscripciones al abrir Mi cuenta', appJs.includes('loadMyRegistrations'));
  check('qr: el boleto se muestra grande con QR y código', appJs.includes('function showMyTicket') && appJs.includes("'/api/registration-ticket?registrationId='") && appJs.includes('Ver mi boleto QR'));

  // ================= 22. Entrega de kits con QR =================
  section = '22-kit-delivery';
  console.log('\n[22] Entrega de kits: solo con código válido o dorsal, validado en el servidor');
  const kdAnon = await callErr('kit-deliver', { raceId: cpRaceId, code: qrCode }, null);
  check('kit: sin sesión → 401', !kdAnon.ok && kdAnon.status === 401, kdAnon);
  const kdAth = await callErr('kit-deliver', { raceId: cpRaceId, code: qrCode }, 2);
  check('kit: un atleta no entrega kits (403)', !kdAth.ok && kdAth.status === 403, kdAth);
  const kdForged = await callErr('kit-deliver', { raceId: cpRaceId, code: qrForged }, orgId);
  check('kit: código falsificado → 400 y el kit sigue pendiente', !kdForged.ok && kdForged.status === 400 && !readDb().registrations.find(x => x.id === cpRegId).kitDeliveredAt, kdForged);
  const kdOther = await callErr('kit-deliver', { raceId: raceId, code: qrCode }, orgId);
  check('kit: el código de otra carrera no entrega en esta (404)', !kdOther.ok && kdOther.status === 404, kdOther);
  const kdPend = await callErr('kit-deliver', { raceId: emRaceId, bib: 1 }, orgId);
  check('kit: entregar por dorsal una inscripción pendiente → 404', !kdPend.ok && kdPend.status === 404, kdPend);
  const kdBibWrong = await callErr('kit-deliver', { raceId: cpRaceId, bib: 99 }, orgId);
  check('kit: dorsal que no existe → 404', !kdBibWrong.ok && kdBibWrong.status === 404, kdBibWrong);
  const kdOk = await callErr('kit-deliver', { raceId: cpRaceId, code: qrCode }, orgId);
  check('kit: con el código válido el kit queda Entregado', kdOk.ok && kdOk.result.data.kitDelivered === true && kdOk.result.data.registration.id === cpRegId && kdOk.result.data.registration.bib === 1, kdOk.result && kdOk.result.data);
  check('kit: la fila guarda fecha y quién entregó', (() => { const r = readDb().registrations.find(x => x.id === cpRegId); return r && r.kitDeliveredAt && Number(r.kitDeliveredBy) === orgId; })());
  const kdAgain = await callErr('kit-deliver', { raceId: cpRaceId, code: qrCode }, orgId);
  check('kit: entregar dos veces → 400 (ya entregado, con fecha)', !kdAgain.ok && kdAgain.status === 400 && /ya fue entregado/i.test(kdAgain.message || ''), kdAgain);
  const kdBib = await callErr('kit-deliver', { raceId: cpRaceId, bib: 2 }, orgId);
  check('kit: por dorsal (respaldo sin QR) también entrega', kdBib.ok && kdBib.result.data.registration.id === cpRegId2 && kdBib.result.data.registration.bib === 2, kdBib.result && kdBib.result.data);
  const kdRegs = await callErr('race-registrations', {}, orgId, { raceId: cpRaceId });
  const kdRow1 = kdRegs.ok ? (kdRegs.result.data.registrations || []).find(x => x.id === cpRegId) : null;
  const kdRow2 = kdRegs.ok ? (kdRegs.result.data.registrations || []).find(x => x.id === cpRegId2) : null;
  check('kit: el panel muestra Entregado + fecha en ambos', kdRow1 && kdRow1.kitDeliveredAt && kdRow2 && kdRow2.kitDeliveredAt, [kdRow1 && kdRow1.kitDeliveredAt, kdRow2 && kdRow2.kitDeliveredAt]);
  check('kit: el panel tiene caja de entrega de kits con código y dorsal', appJs.includes('Entrega de kits') && appJs.includes('deliverKitByCode') && appJs.includes('deliverKitByBib'));
  check('kit: el escaneo usa la cámara (BarcodeDetector) con entrada manual de respaldo', appJs.includes('scanKitQr') && appJs.includes('BarcodeDetector') && appJs.includes('escribe el código del boleto a mano'));
  check('kit: la tabla tiene columna Kit (Pendiente / Entregado)', appJs.includes('<th>Kit</th>') && appJs.includes("kitDeliveredAt ? 'Entregado '"));
  check('kit: el CSV incluye la columna Kit entregado', appJs.includes('Kit entregado'));
  check('kit: la página de la carrera tiene botón Ver mi boleto QR', appJs.includes("showMyTicket(${Number(my.id)}, 'ticketBox')"));

  // ================= 23. Registro manual =================
  section = '23-manual-registration';
  console.log('\n[23] Registro manual: el organizador agrega corredores en persona (efectivo, confirmado)');
  const mrRace = await callErr('race-create', { name: 'Carrera Manual', eventDate: '2027-06-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  const mrRaceId = mrRace.ok ? mrRace.result.data.race.id : null;
  check('manual: carrera de prueba creada', mrRace.ok && mrRaceId, mrRace.result && mrRace.result.data);
  const mrBody = (over) => Object.assign({ raceId: mrRaceId, fullName: 'Corredor Manual', birthDate: '1985-03-10', gender: 'M', distanceLabel: '5K', shirtSize: 'M', whatsapp: '6461112233', emergencyName: 'Esposa', emergencyPhone: '6464445566', waiverName: 'Corredor Manual' }, over || {});
  const mrAth = await callErr('registration-manual', mrBody(), 2);
  check('manual: un atleta no agrega corredores (403)', !mrAth.ok && mrAth.status === 403, mrAth);
  const mrAnon = await callErr('registration-manual', mrBody(), null);
  check('manual: sin sesión → 401', !mrAnon.ok && mrAnon.status === 401, mrAnon);
  const mrOther = await callErr('registration-manual', mrBody(), orgId2);
  check('manual: otro organizador no agrega en mi carrera (403)', !mrOther.ok && mrOther.status === 403, mrOther);
  const mrNoName = await callErr('registration-manual', mrBody({ fullName: '' }), orgId);
  check('manual: sin nombre → 400', !mrNoName.ok && mrNoName.status === 400, mrNoName);
  const mrNoEm = await callErr('registration-manual', mrBody({ emergencyName: '' }), orgId);
  check('manual: sin contacto de emergencia → 400', !mrNoEm.ok && mrNoEm.status === 400, mrNoEm);
  const mrNoWaiver = await callErr('registration-manual', mrBody({ waiverName: '' }), orgId);
  check('manual: sin nombre de quien firmó el deslinde en persona → 400', !mrNoWaiver.ok && mrNoWaiver.status === 400, mrNoWaiver);
  const mrBadDist = await callErr('registration-manual', mrBody({ distanceLabel: '21K' }), orgId);
  check('manual: distancia que no existe → 400', !mrBadDist.ok && mrBadDist.status === 400, mrBadDist);
  const mrBadSize = await callErr('registration-manual', mrBody({ shirtSize: 'XXL' }), orgId);
  check('manual: talla que no existe → 400', !mrBadSize.ok && mrBadSize.status === 400, mrBadSize);
  const mrOk = await callErr('registration-manual', mrBody(), orgId);
  check('manual: el organizador agrega un corredor → 201 confirmado con dorsal 1', mrOk.ok && mrOk.result.status === 201 && mrOk.result.data.registration.status === 'completed' && mrOk.result.data.registration.bib === 1, mrOk.result && mrOk.result.data);
  const mrRegId = mrOk.ok ? mrOk.result.data.registration.id : null;
  check('manual: pago presencial: precio $350, Clip $0, total $350, origen manual', mrOk.ok && mrOk.result.data.registration.priceMxn === 350 && mrOk.result.data.registration.clipFeeMxn === 0 && mrOk.result.data.registration.totalMxn === 350 && mrOk.result.data.registration.origin === 'manual', mrOk.result && mrOk.result.data);
  check('manual: el deslinde queda firmado en persona con fecha', (() => { const r = readDb().registrations.find(x => x.id === mrRegId); return r && r.waiverAccepted === true && r.waiverName === 'Corredor Manual' && r.waiverAcceptedAt; })());
  check('manual: sin correo no se liga a ninguna cuenta (userId null)', (() => { const r = readDb().registrations.find(x => x.id === mrRegId); return r && r.userId == null && r.athleteEmail === ''; })());
  const mrRegs = await callErr('race-registrations', {}, orgId, { raceId: mrRaceId });
  const mrRow = mrRegs.ok ? (mrRegs.result.data.registrations || []).find(x => x.id === mrRegId) : null;
  check('manual: aparece en la lista del panel con origen manual y sin cupón', mrRow && mrRow.origin === 'manual' && mrRow.couponCode === '' && mrRow.kitDeliveredAt == null, mrRow);
  const mrTk = await callErr('registration-ticket', {}, orgId, { registrationId: mrRegId });
  check('manual: el organizador ve/comparte su boleto QR', mrTk.ok && mrTk.result.data.code && mrTk.result.data.qrSvg.includes('<svg'), mrTk.result && mrTk.result.data);
  const mrKd = await callErr('kit-deliver', { raceId: mrRaceId, bib: 1 }, orgId);
  check('manual: el kit se entrega por dorsal como cualquier inscrito', mrKd.ok && mrKd.result.data.registration.id === mrRegId, mrKd.result && mrKd.result.data);
  const mrLinked = await callErr('registration-manual', mrBody({ fullName: 'Atleta Dos Manual', email: 'atleta2@test.mx', birthDate: '2012-03-01', gender: 'F' }), orgId);
  check('manual: con correo de cuenta existente se liga (userId 3) y toma dorsal 2', mrLinked.ok && mrLinked.result.data.registration.bib === 2 && mrLinked.result.data.registration.athleteEmail === 'atleta2@test.mx' && (() => { const r = readDb().registrations.find(x => x.id === (mrLinked.ok ? mrLinked.result.data.registration.id : null)); return r && Number(r.userId) === 3; })(), mrLinked.result && mrLinked.result.data);
  const mrLinkedId = mrLinked.ok ? mrLinked.result.data.registration.id : null;
  const mrMy = await callErr('my-registrations', {}, 3);
  check('manual: la ligada por correo aparece en Mis inscripciones de esa cuenta', mrMy.ok && (mrMy.result.data.registrations || []).some(r => r.id === mrLinkedId && r.origin === 'manual'), mrMy.result && mrMy.result.data);
  const mrTkLinked = await callErr('registration-ticket', {}, 3, { registrationId: mrLinkedId });
  check('manual: la cuenta ligada ve su propio boleto QR', mrTkLinked.ok && mrTkLinked.result.data.bib === 2, mrTkLinked.result && mrTkLinked.result.data);
  const mrFuture = await callErr('registration-manual', mrBody({ fullName: 'Corredor Futuro', email: 'nuevo@test.mx' }), orgId);
  const mrFutureId = mrFuture.ok ? mrFuture.result.data.registration.id : null;
  check('manual: con correo nuevo queda sin cuenta (userId null, correo guardado)', mrFuture.ok && mrFuture.result.data.registration.userId == null && mrFuture.result.data.registration.athleteEmail === 'nuevo@test.mx', mrFuture.result && mrFuture.result.data);
  const dbF = readDb(); dbF.users.push({ id: 200, name: 'Corredor Futuro', email: 'nuevo@test.mx', role: 'athlete', isOwner: false, approved: true, displayName: '' }); seedDb(dbF);
  const mrMyFuture = await callErr('my-registrations', {}, 200);
  check('manual: al registrarse con ese correo, la inscripción aparece en su cuenta', mrMyFuture.ok && (mrMyFuture.result.data.registrations || []).some(r => r.id === mrFutureId), mrMyFuture.result && mrMyFuture.result.data);
  const mrCapRace = await callErr('race-create', { name: 'Carrera Cupo Manual', eventDate: '2027-06-02', location: 'Ensenada', maxRunners: 1, distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  const mrCapId = mrCapRace.ok ? mrCapRace.result.data.race.id : null;
  const mrCap1 = await callErr('registration-manual', mrBody({ raceId: mrCapId }), orgId);
  check('manual: con cupo 1 el primero entra', mrCap1.ok && mrCap1.result.data.registration.bib === 1, mrCap1.result && mrCap1.result.data);
  const mrCap2 = await callErr('registration-manual', mrBody({ raceId: mrCapId, fullName: 'Segundo Corredor' }), orgId);
  check('manual: con el cupo lleno el segundo no entra (400)', !mrCap2.ok && mrCap2.status === 400 && /cupo/i.test(mrCap2.message || ''), mrCap2);
  const mrClose = await callErr('race-update', { raceId: mrRaceId, status: 'closed' }, orgId);
  const mrClosed = await callErr('registration-manual', mrBody(), orgId);
  check('manual: carrera cerrada → 400', mrClose.ok && !mrClosed.ok && mrClosed.status === 400, mrClosed);
  check('manual: el panel tiene el formulario Agregar corredor manualmente', appJs.includes('Agregar corredor manualmente') && appJs.includes('toggleManualReg') && appJs.includes('submitManualReg') && appJs.includes("'/api/registration-manual'"));
  check('manual: el CSV incluye la columna Origen', appJs.includes('Cupón,Origen,Fecha inscripción'));

  // ================= 24. Resultados: captura y publicación =================
  section = '24-race-results';
  console.log('\n[24] Resultados: el organizador captura tiempos; la tabla pública sale solo al publicar');
  check('resultados: parseFinishTime acepta HH:MM:SS y MM:SS', H.parseFinishTime('01:23:45') === 5025000 && H.parseFinishTime('58:20') === 3500000 && H.parseFinishTime('1:05:30') === 3930000, [H.parseFinishTime('01:23:45'), H.parseFinishTime('58:20')]);
  check('resultados: parseFinishTime rechaza basura y ceros', H.parseFinishTime('hola') === null && H.parseFinishTime('25:99') === null && H.parseFinishTime('00:00') === null && H.parseFinishTime('') === null && H.parseFinishTime('123:45:67') === null);
  check('resultados: formatFinishTime 5025000 → 01:23:45 y 3500000 → 00:58:20', H.formatFinishTime(5025000) === '01:23:45' && H.formatFinishTime(3500000) === '00:58:20');
  const rsRace = await callErr('race-create', { name: 'Carrera Resultados', eventDate: '2027-07-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }, { label: '10K', priceMxn: 400 }] }, orgId);
  const rsRaceId = rsRace.ok ? rsRace.result.data.race.id : null;
  check('resultados: carrera de prueba creada', rsRace.ok && rsRaceId, rsRace.result && rsRace.result.data);
  const rsBody = (over) => Object.assign({ raceId: rsRaceId, fullName: 'Corredor Manual', birthDate: '1985-03-10', gender: 'M', distanceLabel: '5K', shirtSize: 'M', whatsapp: '6461112233', emergencyName: 'Esposa', emergencyPhone: '6464445566', waiverName: 'Corredor Manual' }, over || {});
  const rsM1 = await callErr('registration-manual', rsBody({ fullName: 'Atleta Uno', email: 'atleta1@test.mx' }), orgId);
  const rsReg1 = rsM1.ok ? rsM1.result.data.registration.id : null;
  check('resultados: manual 5K Atleta Uno → dorsal 1', rsM1.ok && rsM1.result.data.registration.bib === 1, rsM1.result && rsM1.result.data);
  const rsM2 = await callErr('registration-manual', rsBody({ fullName: 'Corredor Dos', birthDate: '1992-07-20' }), orgId);
  const rsReg2 = rsM2.ok ? rsM2.result.data.registration.id : null;
  check('resultados: manual 5K Corredor Dos → dorsal 2', rsM2.ok && rsM2.result.data.registration.bib === 2, rsM2.result && rsM2.result.data);
  const rsM3 = await callErr('registration-manual', rsBody({ fullName: 'Atleta Dos', email: 'atleta2@test.mx', distanceLabel: '10K', gender: 'F', birthDate: '1995-01-15' }), orgId);
  const rsReg3 = rsM3.ok ? rsM3.result.data.registration.id : null;
  check('resultados: manual 10K Atleta Dos → dorsal 3', rsM3.ok && rsM3.result.data.registration.bib === 3, rsM3.result && rsM3.result.data);
  // Pendiente (sin pagar) para probar que no acepta tiempos.
  const db4 = readDb(); db4.users.push({ id: 4, name: 'Atleta Cuatro', email: 'atleta4@test.mx', role: 'athlete', isOwner: false, approved: true, displayName: '' }); seedDb(db4);
  const rsPend = await callErr('registration-checkout-create', Object.assign({ raceId: rsRaceId }, REG_BODY({ distanceLabel: '10K', fullName: 'Atleta Cuatro' })), 4);
  const rsPendId = rsPend.ok ? rsPend.result.data.registrationId : null;
  check('resultados: pendiente 10K creada para probar el bloqueo', rsPend.ok && rsPendId, rsPend.result && rsPend.result.data);
  const rsAnon = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsReg1, finishTime: '00:25:30' }, null);
  check('resultados: sin sesión → 401', !rsAnon.ok && rsAnon.status === 401, rsAnon);
  const rsAth = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsReg1, finishTime: '00:25:30' }, 2);
  check('resultados: un atleta no captura tiempos (403)', !rsAth.ok && rsAth.status === 403, rsAth);
  const rsOther = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsReg1, finishTime: '00:25:30' }, orgId2);
  check('resultados: otro organizador no captura en mi carrera (403)', !rsOther.ok && rsOther.status === 403, rsOther);
  const rsBadTime = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsReg1, finishTime: 'hola' }, orgId);
  check('resultados: tiempo inválido → 400', !rsBadTime.ok && rsBadTime.status === 400, rsBadTime);
  const rsPendSet = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsPendId, finishTime: '00:50:00' }, orgId);
  check('resultados: inscripción pendiente no acepta tiempo (400)', !rsPendSet.ok && rsPendSet.status === 400, rsPendSet);
  const rsBib404 = await callErr('race-result-set', { raceId: rsRaceId, bib: 99, finishTime: '00:50:00' }, orgId);
  check('resultados: dorsal que no existe → 404', !rsBib404.ok && rsBib404.status === 404, rsBib404);
  const rsSet1 = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsReg1, finishTime: '00:25:30' }, orgId);
  check('resultados: el organizador captura 00:25:30 al dorsal 1 → 200 con el tiempo guardado', rsSet1.ok && rsSet1.result.data.registration.finishTimeMs === 1530000, rsSet1.result && rsSet1.result.data);
  check('resultados: la fila guarda finishTimeMs', (() => { const r = readDb().registrations.find(x => x.id === rsReg1); return r && r.finishTimeMs === 1530000; })());
  const rsSet2 = await callErr('race-result-set', { raceId: rsRaceId, bib: 2, finishTime: '23:10' }, orgId);
  check('resultados: por dorsal con MM:SS (23:10) al dorsal 2 → 200', rsSet2.ok && rsSet2.result.data.registration.finishTimeMs === 1390000, rsSet2.result && rsSet2.result.data);
  const rsSet3 = await callErr('race-result-set', { raceId: rsRaceId, bib: 3, finishTime: '00:52:00' }, orgId);
  check('resultados: 10K dorsal 3 con 00:52:00 → 200', rsSet3.ok && rsSet3.result.data.registration.finishTimeMs === 3120000, rsSet3.result && rsSet3.result.data);
  const rsPubAnon = await callErr('race-results', {}, null, { raceId: rsRaceId });
  check('resultados: sin publicar, el público no ve la tabla (published:false, sin filas)', rsPubAnon.ok && rsPubAnon.result.data.published === false && (rsPubAnon.result.data.results || []).length === 0, rsPubAnon.result && rsPubAnon.result.data);
  const rsPreOrg = await callErr('race-results', {}, orgId, { raceId: rsRaceId });
  check('resultados: sin publicar, el organizador sí ve posiciones (5K: dorsal 2 lugar 1, dorsal 1 lugar 2; 10K: dorsal 3 lugar 1)', rsPreOrg.ok && rsPreOrg.result.data.published === false && (rsPreOrg.result.data.results || []).length === 3 && (() => { const rs = rsPreOrg.result.data.results; const r1 = rs.find(x => x.registrationId === rsReg1); const r2 = rs.find(x => x.registrationId === rsReg2); const r3 = rs.find(x => x.registrationId === rsReg3); return r2 && r2.position === 1 && r1 && r1.position === 2 && r3 && r3.position === 1 && r1.finishTime === '00:25:30'; })(), rsPreOrg.result && rsPreOrg.result.data);
  const rsPubAth = await callErr('race-results-publish', { raceId: rsRaceId, published: true }, 2);
  check('resultados: un atleta no publica (403)', !rsPubAth.ok && rsPubAth.status === 403, rsPubAth);
  const rsPub = await callErr('race-results-publish', { raceId: rsRaceId, published: true }, orgId);
  check('resultados: el organizador publica → 200', rsPub.ok && rsPub.result.data.published === true && rsPub.result.data.race.resultsPublished === true, rsPub.result && rsPub.result.data);
  const rsPubAnon2 = await callErr('race-results', {}, null, { raceId: rsRaceId });
  check('resultados: publicados, el público ve la tabla ordenada por tiempo', rsPubAnon2.ok && rsPubAnon2.result.data.published === true && (rsPubAnon2.result.data.results || []).length === 3 && rsPubAnon2.result.data.results[0].bib === 2 && rsPubAnon2.result.data.results[0].position === 1, rsPubAnon2.result && rsPubAnon2.result.data);
  const rsGet = await callErr('race-get', {}, 2, { raceId: rsRaceId });
  check('resultados: mi inscripción trae tiempo, lugar y publicado', rsGet.ok && rsGet.result.data.myRegistration && rsGet.result.data.myRegistration.finishTimeMs === 1530000 && rsGet.result.data.myRegistration.position === 2 && rsGet.result.data.myRegistration.resultsPublished === true, rsGet.result && rsGet.result.data.myRegistration);
  const rsEdit = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsReg1, finishTime: '00:22:00' }, orgId);
  check('resultados: editar el tiempo a 00:22:00 → 200', rsEdit.ok && rsEdit.result.data.registration.finishTimeMs === 1320000, rsEdit.result && rsEdit.result.data);
  const rsAfterEdit = await callErr('race-results', {}, null, { raceId: rsRaceId });
  check('resultados: al editar, las posiciones se reordenan (dorsal 1 ahora lugar 1)', rsAfterEdit.ok && (() => { const rs = rsAfterEdit.result.data.results; const r1 = rs.find(x => x.registrationId === rsReg1); const r2 = rs.find(x => x.registrationId === rsReg2); return r1 && r1.position === 1 && r2 && r2.position === 2; })(), rsAfterEdit.result && rsAfterEdit.result.data);
  const rsClear = await callErr('race-result-set', { raceId: rsRaceId, registrationId: rsReg2, finishTime: '' }, orgId);
  check('resultados: tiempo vacío borra el tiempo (null)', rsClear.ok && rsClear.result.data.registration.finishTimeMs == null, rsClear.result && rsClear.result.data);
  const rsAfterClear = await callErr('race-results', {}, null, { raceId: rsRaceId });
  check('resultados: sin tiempo, el corredor sale de la tabla', rsAfterClear.ok && (rsAfterClear.result.data.results || []).length === 2 && !rsAfterClear.result.data.results.some(x => x.registrationId === rsReg2), rsAfterClear.result && rsAfterClear.result.data);
  const rsUnpub = await callErr('race-results-publish', { raceId: rsRaceId, published: false }, orgId);
  const rsPubAnon3 = await callErr('race-results', {}, null, { raceId: rsRaceId });
  check('resultados: al quitar la publicación el público deja de ver la tabla', rsUnpub.ok && rsUnpub.result.data.published === false && rsPubAnon3.ok && rsPubAnon3.result.data.published === false && (rsPubAnon3.result.data.results || []).length === 0, rsPubAnon3.result && rsPubAnon3.result.data);

  // ================= 25. Importar tiempos por CSV =================
  section = '25-results-import';
  console.log('\n[25] Importar tiempos por CSV: las líneas malas se reportan sin romper las demás');
  const imAnon = await callErr('race-results-import', { raceId: rsRaceId, csv: '1,00:21:30' }, null);
  check('import: sin sesión → 401', !imAnon.ok && imAnon.status === 401, imAnon);
  const imAth = await callErr('race-results-import', { raceId: rsRaceId, csv: '1,00:21:30' }, 2);
  check('import: un atleta no importa (403)', !imAth.ok && imAth.status === 403, imAth);
  const imOther = await callErr('race-results-import', { raceId: rsRaceId, csv: '1,00:21:30' }, orgId2);
  check('import: otro organizador no importa en mi carrera (403)', !imOther.ok && imOther.status === 403, imOther);
  const imCsv = 'dorsal,tiempo\n2,00:24:00\n99,00:30:00\n3,mal\n1,00:21:30';
  const imOk = await callErr('race-results-import', { raceId: rsRaceId, csv: imCsv }, orgId);
  check('import: 2 líneas buenas entran y 2 malas se reportan (dorsal 99 y tiempo "mal")', imOk.ok && imOk.result.data.imported === 2 && (imOk.result.data.errors || []).length === 2 && imOk.result.data.errors.some(e => e.bib === '99') && imOk.result.data.errors.some(e => e.bib === '3'), imOk.result && imOk.result.data);
  check('import: el dorsal 1 quedó en 00:21:30 y el 2 en 00:24:00; el 3 sigue en 00:52:00', (() => { const db = readDb(); const r1 = db.registrations.find(x => x.id === rsReg1); const r2 = db.registrations.find(x => x.id === rsReg2); const r3 = db.registrations.find(x => x.id === rsReg3); return r1 && r1.finishTimeMs === 1290000 && r2 && r2.finishTimeMs === 1440000 && r3 && r3.finishTimeMs === 3120000; })());
  const imSemi = await callErr('race-results-import', { raceId: rsRaceId, csv: '2;00:23:00' }, orgId);
  check('import: con punto y coma también entra (dorsal 2 → 00:23:00)', imSemi.ok && imSemi.result.data.imported === 1 && readDb().registrations.find(x => x.id === rsReg2).finishTimeMs === 1380000, imSemi.result && imSemi.result.data);
  const imBadLine = await callErr('race-results-import', { raceId: rsRaceId, csv: '5\n1,00:20:00' }, orgId);
  check('import: una línea incompleta se reporta y la buena sí entra', imBadLine.ok && imBadLine.result.data.imported === 1 && (imBadLine.result.data.errors || []).length === 1 && readDb().registrations.find(x => x.id === rsReg1).finishTimeMs === 1200000, imBadLine.result && imBadLine.result.data);
  const rsAfterImport = await callErr('race-results', {}, orgId, { raceId: rsRaceId });
  check('import: la tabla queda ordenada (5K: dorsal 1 lugar 1, dorsal 2 lugar 2)', rsAfterImport.ok && (() => { const rs = rsAfterImport.result.data.results; const r1 = rs.find(x => x.registrationId === rsReg1); const r2 = rs.find(x => x.registrationId === rsReg2); return r1 && r1.position === 1 && r2 && r2.position === 2; })(), rsAfterImport.result && rsAfterImport.result.data);

  // ================= 26. Certificado =================
  section = '26-certificate';
  console.log('\n[26] Certificado: datos correctos, solo el dueño (o el organizador) lo ve');
  const ctPub = await callErr('race-results-publish', { raceId: rsRaceId, published: true }, orgId);
  check('certificado: se publican los resultados para probar', ctPub.ok && ctPub.result.data.published === true, ctPub.result && ctPub.result.data);
  const ctAnon = await callErr('registration-certificate', {}, null, { registrationId: rsReg1 });
  check('certificado: sin sesión → 401', !ctAnon.ok && ctAnon.status === 401, ctAnon);
  const ctOther = await callErr('registration-certificate', {}, 3, { registrationId: rsReg1 });
  check('certificado: un corredor no ve el certificado de otro (403)', !ctOther.ok && ctOther.status === 403, ctOther);
  const ctMine = await callErr('registration-certificate', {}, 2, { registrationId: rsReg1 });
  check('certificado: el dueño ve su certificado con nombre, tiempo y lugar correctos', ctMine.ok && ctMine.result.data.fullName === 'Atleta Uno' && ctMine.result.data.finishTime === '00:20:00' && ctMine.result.data.position === 1 && ctMine.result.data.distanceLabel === '5K' && ctMine.result.data.bib === 1 && ctMine.result.data.raceName === 'Carrera Resultados', ctMine.result && ctMine.result.data);
  const ctOrg = await callErr('registration-certificate', {}, orgId, { registrationId: rsReg1 });
  check('certificado: el organizador ve el certificado de su inscrito', ctOrg.ok && ctOrg.result.data.fullName === 'Atleta Uno', ctOrg.result && ctOrg.result.data);
  const rsM4 = await callErr('registration-manual', rsBody({ fullName: 'Corredor Sin Tiempo', birthDate: '1990-01-01' }), orgId);
  const rsReg4 = rsM4.ok ? rsM4.result.data.registration.id : null;
  check('certificado: manual 5K sin tiempo → dorsal 4', rsM4.ok && rsM4.result.data.registration.bib === 4, rsM4.result && rsM4.result.data);
  const ctNoTime = await callErr('registration-certificate', {}, orgId, { registrationId: rsReg4 });
  check('certificado: sin tiempo registrado → 400', !ctNoTime.ok && ctNoTime.status === 400, ctNoTime);
  const ctUnpub = await callErr('race-results-publish', { raceId: rsRaceId, published: false }, orgId);
  const ctMineUnpub = await callErr('registration-certificate', {}, 2, { registrationId: rsReg1 });
  check('certificado: sin publicar, el corredor no lo ve (403)', ctUnpub.ok && !ctMineUnpub.ok && ctMineUnpub.status === 403, ctMineUnpub);
  const ctOrgUnpub = await callErr('registration-certificate', {}, orgId, { registrationId: rsReg1 });
  check('certificado: sin publicar, el organizador sí lo ve', ctOrgUnpub.ok && ctOrgUnpub.result.data.position === 1, ctOrgUnpub.result && ctOrgUnpub.result.data);
  await callErr('race-results-publish', { raceId: rsRaceId, published: true }, orgId);
  const ctMy = await callErr('my-registrations', {}, 2);
  const ctMyRow = ctMy.ok ? (ctMy.result.data.registrations || []).find(r => r.id === rsReg1) : null;
  check('certificado: Mis inscripciones trae tiempo, lugar y publicado', ctMyRow && ctMyRow.finishTimeMs === 1200000 && ctMyRow.position === 1 && ctMyRow.resultsPublished === true, ctMyRow);
  check('certificado: el frontend dibuja el certificado en canvas y lo descarga', appJs.includes('function drawCertificate') && appJs.includes('function showCertificate') && appJs.includes('function downloadCertificate') && appJs.includes("'/api/registration-certificate?registrationId='") && appJs.includes('certificado-dorsal-') && appJs.includes('CERTIFICADO DE FINALIZACIÓN'));
  check('certificado: Mis inscripciones y la página de la carrera tienen botón Ver mi certificado', appJs.includes('Ver mi certificado') && appJs.includes("showCertificate(${Number(r.id)}, 'myCertBox')") && appJs.includes("showCertificate(${Number(my.id)}, 'certBox')"));
  check('resultados: el panel del organizador captura tiempos, importa CSV y publica', appJs.includes('Resultados y certificados') && appJs.includes('loadRaceResultsPanel') && appJs.includes('saveRaceResult') && appJs.includes('importResultsCsv') && appJs.includes('togglePublishResults') && appJs.includes("'/api/race-result-set'") && appJs.includes("'/api/race-results-import'") && appJs.includes("'/api/race-results-publish'") && appJs.includes('Publicar resultados'));
  check('resultados: la página de la carrera carga la tabla pública', appJs.includes('loadRaceResults') && appJs.includes('raceResultsBox') && appJs.includes("'/api/race-results?raceId='") && appJs.includes('function resultsTableHtml'));

  // ================= 27. Venta en sitio =================
  section = '27-onsite-sale';
  console.log('\n[27] Venta en sitio: interruptor por carrera; efectivo confirma al momento, tarjeta deja pendiente');
  const osRace = await callErr('race-create', { name: 'Carrera Venta en Sitio', eventDate: '2027-08-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }], onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  const osRaceId = osRace.ok ? osRace.result.data.race.id : null;
  check('venta: carrera creada con venta en sitio PRENDIDA', osRace.ok && osRace.result.data.race.onsiteSale === true, osRace.result && osRace.result.data);
  check('venta: al prender con zona ciudad se crea el cobro de la cuota $800 con link de Clip (total $833.85, Clip $33.85)', (() => { const f = (readDb().onsiteFeePayments || []).find(x => Number(x.raceId) === Number(osRaceId)); return f && f.zone === 'city' && f.amountMxn === 800 && f.clipFeeMxn === 33.85 && f.totalMxn === 833.85 && f.status === 'pending' && f.paymentUrl; })());
  // Paga la cuota por webhook (Clip mockeado en COMPLETED): sin esto
  // la venta en sitio no funciona aunque el interruptor esté prendido.
  const payFee = async (raceId) => { clipStatus = 'CHECKOUT_COMPLETED'; const row = (readDb().onsiteFeePayments || []).find(x => Number(x.raceId) === Number(raceId) && x.status === 'pending'); if (!row) return null; return callErr('clip-webhook', { id: row.clipPaymentRequestId }, null); };
  const osFeeWh = await payFee(osRaceId);
  check('venta: el webhook confirma la cuota de $800 y la venta queda activa', osFeeWh && osFeeWh.ok && osFeeWh.result.data.paid === true && osFeeWh.result.data.status === 'completed', osFeeWh && osFeeWh.result && osFeeWh.result.data);
  check('venta: la carrera queda con la cuota pagada', (() => { const r = readDb().races.find(x => x.id === osRaceId); return r && r.onsiteFeeStatus === 'paid'; })());
  const osRaceOff = await callErr('race-create', { name: 'Carrera Sin Venta', eventDate: '2027-08-02', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  const osRaceOffId = osRaceOff.ok ? osRaceOff.result.data.race.id : null;
  check('venta: sin el interruptor la venta en sitio nace APAGADA (por defecto)', osRaceOff.ok && osRaceOff.result.data.race.onsiteSale === false, osRaceOff.result && osRaceOff.result.data);
  const osBody = (over) => Object.assign({ raceId: osRaceId, fullName: 'Corredor Sitio', birthDate: '1988-04-12', gender: 'M', distanceLabel: '5K', shirtSize: 'M', whatsapp: '6462223344', emergencyName: 'Hermana', emergencyPhone: '6465556677', waiverName: 'Corredor Sitio', paymentMethod: 'cash' }, over || {});
  const osAnon = await callErr('onsite-sale', osBody(), null);
  check('venta: sin sesión → 401', !osAnon.ok && osAnon.status === 401, osAnon);
  const osAth = await callErr('onsite-sale', osBody(), 2);
  check('venta: un atleta no vende en sitio (403)', !osAth.ok && osAth.status === 403, osAth);
  const osOther = await callErr('onsite-sale', osBody(), orgId2);
  check('venta: otro organizador no vende en mi carrera (403)', !osOther.ok && osOther.status === 403, osOther);
  const osOff = await callErr('onsite-sale', osBody({ raceId: osRaceOffId }), orgId);
  check('venta: con el interruptor apagado el servidor rechaza la venta (400)', !osOff.ok && osOff.status === 400 && /venta en sitio/i.test(osOff.message || ''), osOff);
  const osNoPay = await callErr('onsite-sale', osBody({ paymentMethod: '' }), orgId);
  check('venta: sin forma de pago → 400', !osNoPay.ok && osNoPay.status === 400, osNoPay);
  const osBadPay = await callErr('onsite-sale', osBody({ paymentMethod: 'trueque' }), orgId);
  check('venta: forma de pago inventada → 400', !osBadPay.ok && osBadPay.status === 400, osBadPay);
  const osNoName = await callErr('onsite-sale', osBody({ fullName: '' }), orgId);
  check('venta: sin nombre → 400', !osNoName.ok && osNoName.status === 400, osNoName);
  const osNoEm = await callErr('onsite-sale', osBody({ emergencyPhone: '' }), orgId);
  check('venta: sin contacto de emergencia → 400', !osNoEm.ok && osNoEm.status === 400, osNoEm);
  const osBadDist = await callErr('onsite-sale', osBody({ distanceLabel: '21K' }), orgId);
  check('venta: distancia que no existe → 400', !osBadDist.ok && osBadDist.status === 400, osBadDist);
  const osBadSize = await callErr('onsite-sale', osBody({ shirtSize: 'XXL' }), orgId);
  check('venta: talla que no existe → 400', !osBadSize.ok && osBadSize.status === 400, osBadSize);
  const osCash = await callErr('onsite-sale', osBody(), orgId);
  check('venta: efectivo → 201 confirmado con dorsal 1 al momento', osCash.ok && osCash.result.status === 201 && osCash.result.data.registration.status === 'completed' && osCash.result.data.registration.bib === 1 && osCash.result.data.paymentMethod === 'cash', osCash.result && osCash.result.data);
  const osRegId = osCash.ok ? osCash.result.data.registration.id : null;
  check('venta: efectivo: $350, Clip $0, total $350, origen en sitio, deslinde firmado', osCash.ok && osCash.result.data.registration.priceMxn === 350 && osCash.result.data.registration.clipFeeMxn === 0 && osCash.result.data.registration.totalMxn === 350 && osCash.result.data.registration.origin === 'onsite' && osCash.result.data.registration.waiverAccepted === true, osCash.result && osCash.result.data);
  check('venta: la fila guarda origen en sitio', (() => { const r = readDb().registrations.find(x => x.id === osRegId); return r && r.origin === 'onsite'; })());
  const osKit = await callErr('onsite-sale', osBody({ fullName: 'Corredor Kit', email: 'kit@test.mx', deliverKit: true }), orgId);
  const osKitId = osKit.ok ? osKit.result.data.registration.id : null;
  check('venta: efectivo con Entregar kit ahora → dorsal 2 y kit entregado ahí mismo', osKit.ok && osKit.result.data.registration.bib === 2 && osKit.result.data.registration.kitDeliveredAt, osKit.result && osKit.result.data);
  check('venta: la fila guarda fecha y quién entregó el kit', (() => { const r = readDb().registrations.find(x => x.id === osKitId); return r && r.kitDeliveredAt && Number(r.kitDeliveredBy) === orgId; })());
  const osDup = await callErr('onsite-sale', osBody({ fullName: 'Corredor Kit Otra Vez', email: 'kit@test.mx' }), orgId);
  check('venta: el mismo correo dos veces → 400 (ya tiene confirmada)', !osDup.ok && osDup.status === 400 && /dorsal/i.test(osDup.message || ''), osDup);
  const osCoupon = await callErr('race-coupon-create', { raceId: osRaceId, code: 'SITIO10', discountPercent: 10 }, orgId);
  const osCouponId = osCoupon.ok ? osCoupon.result.data.coupon.id : null;
  check('venta: cupón SITIO10 10% creado para probar el descuento en sitio', osCoupon.ok && osCouponId, osCoupon.result && osCoupon.result.data);
  const osCashCoupon = await callErr('onsite-sale', osBody({ fullName: 'Corredor Cupón', email: 'cupon@test.mx', couponCode: 'sitio10' }), orgId);
  check('venta: efectivo con cupón 10%: $350 → $315, total $315, Clip $0', osCashCoupon.ok && osCashCoupon.result.data.registration.priceMxn === 315 && osCashCoupon.result.data.registration.totalMxn === 315 && osCashCoupon.result.data.registration.clipFeeMxn === 0 && osCashCoupon.result.data.registration.couponCode === 'SITIO10', osCashCoupon.result && osCashCoupon.result.data);
  check('venta: el cupón se canjea al momento en efectivo (usos 1)', (() => { const c = (readDb().raceCoupons || []).find(x => x.id === osCouponId); return c && c.uses === 1; })());
  clipCalls = [];
  const osCard = await callErr('onsite-sale', osBody({ fullName: 'Corredor Tarjeta', email: 'tarjeta@test.mx', paymentMethod: 'card' }), orgId);
  const osCardId = osCard.ok ? osCard.result.data.registrationId : null;
  check('venta: tarjeta → 201 PENDIENTE con link de Clip ($350 → total $364.81, Clip $14.81)', osCard.ok && osCard.result.status === 201 && osCard.result.data.checkoutUrl && osCard.result.data.price === 350 && osCard.result.data.clipFee === 14.81 && osCard.result.data.total === 364.81 && osCard.result.data.paymentMethod === 'card', osCard.result && osCard.result.data);
  check('venta: el link de Clip se creó con el total', clipCalls.length === 1 && clipCalls[0].amount === 364.81, clipCalls[0]);
  check('venta: la fila queda pendiente con el link y origen en sitio', (() => { const r = readDb().registrations.find(x => x.id === osCardId); return r && r.status === 'pending' && r.paymentUrl && r.origin === 'onsite'; })());
  const osDb = readDb(); const osRow = osDb.registrations.find(x => x.id === osCardId); osRow.clipPaymentRequestId = 'clip-onsite-27a'; seedDb(osDb);
  const osWh = await callErr('clip-webhook', { id: 'clip-onsite-27a' }, null);
  check('venta: el webhook confirma la venta con tarjeta y asigna dorsal 4', osWh.ok && osWh.result.data.paid === true && osWh.result.data.bib === 4, osWh.result && osWh.result.data);
  check('venta: al confirmarse sigue con origen en sitio', (() => { const r = readDb().registrations.find(x => x.id === osCardId); return r && r.status === 'completed' && r.origin === 'onsite'; })());
  const osClose = await callErr('race-update', { raceId: osRaceId, status: 'closed' }, orgId);
  const osClosedSale = await callErr('onsite-sale', osBody({ fullName: 'Corredor Cerrada', email: 'cerrada@test.mx' }), orgId);
  check('venta: carrera CERRADA en línea sigue vendiendo en sitio (el candado es el interruptor)', osClose.ok && osClosedSale.ok && osClosedSale.result.data.registration.status === 'completed' && osClosedSale.result.data.registration.bib === 5, osClosedSale.result && osClosedSale.result.data);
  const osCapRace = await callErr('race-create', { name: 'Carrera Cupo Sitio', eventDate: '2027-08-03', location: 'Ensenada', maxRunners: 1, distances: [{ label: '5K', priceMxn: 350 }], onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  const osCapId = osCapRace.ok ? osCapRace.result.data.race.id : null;
  const osCapFeeWh = await payFee(osCapId);
  check('venta: cuota de la carrera de cupo pagada por webhook', osCapFeeWh && osCapFeeWh.ok && osCapFeeWh.result.data.paid === true, osCapFeeWh && osCapFeeWh.result && osCapFeeWh.result.data);
  const osCap1 = await callErr('onsite-sale', osBody({ raceId: osCapId }), orgId);
  check('venta: con cupo 1 el primero entra', osCap1.ok && osCap1.result.data.registration.bib === 1, osCap1.result && osCap1.result.data);
  const osCap2 = await callErr('onsite-sale', osBody({ raceId: osCapId, fullName: 'Segundo Sitio' }), orgId);
  check('venta: con el cupo lleno el segundo no entra (400)', !osCap2.ok && osCap2.status === 400 && /cupo/i.test(osCap2.message || ''), osCap2);
  const osToggleOn = await callErr('race-update', { raceId: osRaceOffId, onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  check('venta: el organizador PRENDE la venta en sitio desde Editar → 200', osToggleOn.ok && osToggleOn.result.data.race.onsiteSale === true, osToggleOn.result && osToggleOn.result.data);
  const osToggleFeeWh = await payFee(osRaceOffId);
  check('venta: cuota de la carrera prendida pagada por webhook', osToggleFeeWh && osToggleFeeWh.ok && osToggleFeeWh.result.data.paid === true, osToggleFeeWh && osToggleFeeWh.result && osToggleFeeWh.result.data);
  const osToggleSale = await callErr('onsite-sale', osBody({ raceId: osRaceOffId, fullName: 'Corredor Prendida' }), orgId);
  check('venta: ya prendida, la venta en sitio funciona en esa carrera', osToggleSale.ok && osToggleSale.result.data.registration.status === 'completed', osToggleSale.result && osToggleSale.result.data);
  const osToggleOff = await callErr('race-update', { raceId: osRaceOffId, onsiteSale: false }, orgId);
  const osToggleOffSale = await callErr('onsite-sale', osBody({ raceId: osRaceOffId, fullName: 'Corredor Apagada' }), orgId);
  check('venta: el organizador la APAGA y el servidor vuelve a rechazar (400)', osToggleOff.ok && osToggleOff.result.data.race.onsiteSale === false && !osToggleOffSale.ok && osToggleOffSale.status === 400, osToggleOffSale);
  const osFeeCountBefore = (readDb().onsiteFeePayments || []).filter(x => Number(x.raceId) === Number(osRaceOffId)).length;
  const osToggleOnAgain = await callErr('race-update', { raceId: osRaceOffId, onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  const osFeeCountAfter = (readDb().onsiteFeePayments || []).filter(x => Number(x.raceId) === Number(osRaceOffId)).length;
  check('venta: con la cuota pagada, apagar y prender NO crea otro cobro', osToggleOnAgain.ok && osFeeCountAfter === osFeeCountBefore, { antes: osFeeCountBefore, despues: osFeeCountAfter });
  const osToggleName = await callErr('race-get', {}, orgId, { raceId: osRaceOffId });
  check('venta: el interruptor no toca lo demás de la carrera (nombre intacto)', osToggleName.ok && osToggleName.result.data.race.name === 'Carrera Sin Venta', osToggleName.result && osToggleName.result.data);
  check('venta: el formulario de crear tiene el interruptor Venta en sitio', appJs.includes('rcOnsite') && appJs.includes('Venta en sitio el día de la carrera'));
  check('venta: el formulario de editar tiene el interruptor Venta en sitio', appJs.includes('reOnsite-') && appJs.includes('onsiteSale: !!('));
  check('venta: el panel muestra el modo Venta en sitio solo cuando está prendido', appJs.includes('data.race.onsiteSale') && appJs.includes('Venta en sitio') && appJs.includes('submitOnsiteSale') && appJs.includes("'/api/onsite-sale'"));
  check('venta: el modo pide forma de pago (efectivo/tarjeta) y entrega de kit', appJs.includes('osPay') && appJs.includes('Efectivo (confirmado al momento)') && appJs.includes('Tarjeta (link de Clip)') && appJs.includes('osKit') && appJs.includes('Entregar el kit ahora mismo'));
  check('venta: la tabla marca (en sitio) y el CSV dice En sitio', appJs.includes('(en sitio)') && appJs.includes("'En sitio'"));
  const reqText = 'Requisitos: se necesita señal e internet en el lugar del evento para vender en vivo. Costo del servicio (nos trasladamos al evento): $800 MXN dentro de la ciudad, $1,500 MXN fuera de la ciudad dentro del estado.';
  const reqIdx = []; let reqPos = -1; while ((reqPos = appJs.indexOf(reqText, reqPos + 1)) !== -1) reqIdx.push(reqPos);
  check('venta: requisitos (señal/internet, $800 y $1,500) en el formulario de crear', reqIdx.length === 3 && reqIdx[0] > appJs.indexOf('rcOnsite') && reqIdx[0] < appJs.indexOf('reOnsite-'));
  check('venta: requisitos (señal/internet, $800 y $1,500) en el formulario de editar', reqIdx.length === 3 && reqIdx[1] > appJs.indexOf('reOnsite-') && reqIdx[1] < appJs.indexOf('<h4>Venta en sitio</h4>'));
  check('venta: requisitos (señal/internet, $800 y $1,500) en el modo Venta en sitio del panel', reqIdx.length === 3 && reqIdx[2] > appJs.indexOf('<h4>Venta en sitio</h4>'));

  // ================= 28. Cuota de venta en sitio por Clip =================
  section = '28-onsite-fee';
  console.log('\n[28] Cuota de venta en sitio por Clip: $800 dentro de la ciudad, $1,500 fuera dentro del estado');
  // (b) Prender sin zona → 400 (crear y editar).
  const feeNoZone = await callErr('race-create', { name: 'Carrera Sin Zona', eventDate: '2027-08-10', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }], onsiteSale: true }, orgId);
  check('cuota: prender sin zona al crear → 400', !feeNoZone.ok && feeNoZone.status === 400 && /zona/i.test(feeNoZone.message || ''), feeNoZone);
  const feeRace2 = await callErr('race-create', { name: 'Carrera Sin Zona 2', eventDate: '2027-08-11', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }] }, orgId);
  const feeRace2Id = feeRace2.ok ? feeRace2.result.data.race.id : null;
  const feeNoZoneUp = await callErr('race-update', { raceId: feeRace2Id, onsiteSale: true }, orgId);
  check('cuota: prender sin zona desde Editar → 400', !feeNoZoneUp.ok && feeNoZoneUp.status === 400 && /zona/i.test(feeNoZoneUp.message || ''), feeNoZoneUp);
  // (c) Zona fuera de la ciudad → cobro $1,500 con gross-up.
  clipCalls = [];
  const feeOut = await callErr('race-create', { name: 'Carrera Fuera Ciudad', eventDate: '2027-08-12', location: 'Tijuana', distances: [{ label: '5K', priceMxn: 350 }], onsiteSale: true, onsiteFeeZone: 'out_of_city' }, orgId);
  const feeOutId = feeOut.ok ? feeOut.result.data.race.id : null;
  check('cuota: zona fuera → cobro $1,500, total $1,563.48, Clip $63.48, pendiente con link', feeOut.ok && (() => { const f = (readDb().onsiteFeePayments || []).find(x => Number(x.raceId) === Number(feeOutId)); return f && f.zone === 'out_of_city' && f.amountMxn === 1500 && f.clipFeeMxn === 63.48 && f.totalMxn === 1563.48 && f.status === 'pending' && f.paymentUrl; })(), feeOut.result && feeOut.result.data);
  check('cuota: el link de Clip de la cuota se creó con el total gross-up', clipCalls.length === 1 && clipCalls[0].amount === 1563.48, clipCalls[0]);
  check('cuota: la carrera guarda zona, monto y estado pendiente', feeOut.ok && feeOut.result.data.race.onsiteFeeZone === 'out_of_city' && feeOut.result.data.race.onsiteFeeAmountMxn === 1500 && feeOut.result.data.race.onsiteFeeStatus === 'pending', feeOut.result && feeOut.result.data);
  // (d) Con la cuota pendiente, la venta en sitio se rechaza.
  const feeSalePend = await callErr('onsite-sale', osBody({ raceId: feeOutId, fullName: 'Corredor Pendiente', email: 'pendiente@test.mx' }), orgId);
  check('cuota: con la cuota pendiente la venta en sitio se rechaza (400)', !feeSalePend.ok && feeSalePend.status === 400 && /cuota/i.test(feeSalePend.message || ''), feeSalePend);
  // (e) El webhook confirma la cuota y la venta ya funciona.
  const feeOutWh = await payFee(feeOutId);
  check('cuota: el webhook confirma la cuota de $1,500', feeOutWh && feeOutWh.ok && feeOutWh.result.data.paid === true && feeOutWh.result.data.status === 'completed', feeOutWh && feeOutWh.result && feeOutWh.result.data);
  check('cuota: la carrera queda con la cuota pagada', (() => { const r = readDb().races.find(x => x.id === feeOutId); return r && r.onsiteFeeStatus === 'paid'; })());
  const feeOutSale = await callErr('onsite-sale', osBody({ raceId: feeOutId, fullName: 'Corredor Cuota', email: 'cuota@test.mx' }), orgId);
  check('cuota: pagada la cuota, la venta en efectivo funciona', feeOutSale.ok && feeOutSale.result.data.registration.status === 'completed' && feeOutSale.result.data.registration.bib === 1, feeOutSale.result && feeOutSale.result.data);
  // (f) Otro organizador / atleta no pueden crear ni pagar la cuota ajena.
  const feePendRace = await callErr('race-create', { name: 'Carrera Cuota Ajena', eventDate: '2027-08-13', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }], onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  const feePendRaceId = feePendRace.ok ? feePendRace.result.data.race.id : null;
  const feePendRow = (readDb().onsiteFeePayments || []).find(x => Number(x.raceId) === Number(feePendRaceId) && x.status === 'pending');
  const feeCreateOther = await callErr('onsite-fee-create', { raceId: feePendRaceId }, orgId2);
  check('cuota: otro organizador no genera el link de mi cuota (403)', !feeCreateOther.ok && feeCreateOther.status === 403, feeCreateOther);
  const feeCreateAth = await callErr('onsite-fee-create', { raceId: feePendRaceId }, 2);
  check('cuota: un atleta no genera el link de la cuota (403)', !feeCreateAth.ok && feeCreateAth.status === 403, feeCreateAth);
  const feeCreateAnon = await callErr('onsite-fee-create', { raceId: feePendRaceId }, null);
  check('cuota: sin sesión no se genera el link (401)', !feeCreateAnon.ok && feeCreateAnon.status === 401, feeCreateAnon);
  const feeStatusOther = await callErr('onsite-fee-status', { raceId: feePendRaceId }, orgId2);
  check('cuota: otro organizador no consulta mi cuota (403)', !feeStatusOther.ok && feeStatusOther.status === 403, feeStatusOther);
  const feeMarkOther = await callErr('onsite-fee-mark-paid', { feePaymentId: feePendRow ? feePendRow.id : 0 }, orgId);
  check('cuota: un organizador no marca pagada la cuota (403, solo el dueño)', !feeMarkOther.ok && feeMarkOther.status === 403, feeMarkOther);
  // (g) "Marcar pagado" del dueño activa la venta.
  const feeMark = await callErr('onsite-fee-mark-paid', { feePaymentId: feePendRow ? feePendRow.id : 0 }, 1);
  check('cuota: el dueño marca pagada la cuota', feeMark.ok && feeMark.result.data.feePayment.status === 'completed', feeMark.result && feeMark.result.data);
  const feeMarkSale = await callErr('onsite-sale', osBody({ raceId: feePendRaceId, fullName: 'Corredor Marcado', email: 'marcado@test.mx' }), orgId);
  check('cuota: marcada pagada por el dueño, la venta funciona', feeMarkSale.ok && feeMarkSale.result.data.registration.status === 'completed', feeMarkSale.result && feeMarkSale.result.data);
  // (h) Apagar con pendiente cancela; volver a prender crea uno nuevo y solo ese queda vivo.
  const feeReRace = await callErr('race-create', { name: 'Carrera Reprender', eventDate: '2027-08-14', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350 }], onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  const feeReId = feeReRace.ok ? feeReRace.result.data.race.id : null;
  const feeReA = (readDb().onsiteFeePayments || []).find(x => Number(x.raceId) === Number(feeReId) && x.status === 'pending');
  const feeReOff = await callErr('race-update', { raceId: feeReId, onsiteSale: false }, orgId);
  check('cuota: al apagar con pendiente, el pendiente se cancela', feeReOff.ok && feeReA && (() => { const f = readDb().onsiteFeePayments.find(x => x.id === feeReA.id); return f && f.status === 'cancelled'; })());
  check('cuota: al apagar, la carrera queda sin cuota pendiente', (() => { const r = readDb().races.find(x => x.id === feeReId); return r && r.onsiteFeeStatus === 'none'; })());
  const feeReOn = await callErr('race-update', { raceId: feeReId, onsiteSale: true, onsiteFeeZone: 'out_of_city' }, orgId);
  check('cuota: al volver a prender con otra zona se crea un cobro nuevo de $1,500', feeReOn.ok && (() => { const f = (readDb().onsiteFeePayments || []).find(x => Number(x.raceId) === Number(feeReId) && x.status === 'pending'); return f && f.zone === 'out_of_city' && f.amountMxn === 1500 && f.totalMxn === 1563.48; })(), feeReOn.result && feeReOn.result.data);
  check('cuota: solo queda vivo un pendiente por carrera', (() => { const ps = (readDb().onsiteFeePayments || []).filter(x => Number(x.raceId) === Number(feeReId) && x.status === 'pending'); return ps.length === 1; })());
  // Frontend: radios de zona, caja de cuota y sección del dueño.
  check('cuota: el formulario de crear muestra las dos zonas ($800 / $1,500)', appJs.includes('rcFeeZone') && appJs.includes('Dentro de la ciudad — $800 MXN') && appJs.includes('Fuera de la ciudad, dentro del estado — $1,500 MXN'));
  check('cuota: el formulario de editar muestra las dos zonas', appJs.includes('reFeeZone-') && appJs.includes('Dentro de la ciudad — $800 MXN'));
  check('cuota: el panel muestra la caja de la cuota pendiente con el link y Verificar pago', appJs.includes('onsiteFeeBoxHtml') && appJs.includes('Cuota de venta en sitio pendiente') && appJs.includes('Verificar pago'));
  check('cuota: el modo Venta en sitio muestra la caja de la cuota mientras no esté pagada', appJs.includes('data.onsiteFeePayment') && appJs.includes('onsiteFeeBoxHtml(data.onsiteFeePayment'));
  check('cuota: Gestión del dueño lista las cuotas con Marcar pagado', appJs.includes('Cuotas de venta en sitio') && appJs.includes('data-onsite-fee-markpaid'));

  // --- 29. Categorías personalizadas por distancia (2026-12-09, Orlan) ---
  // Las bandas fijas quedan como base por defecto; el organizador puede
  // cambiar los rangos por distancia con "Modificar categorías" (más o
  // menos rangos). Si no toca nada, todo sigue igual.
  section = '29-categorias-personalizadas';
  const throws400 = (fn) => { try { fn(); return false; } catch (e) { return e && e.status === 400; } };
  // Funciones puras.
  check('categorías: categoryForDistance y normalizeCategories exportadas', typeof H.categoryForDistance === 'function' && typeof H.normalizeCategories === 'function');
  check('categorías: mujer de 22 años en 18-25 → Femenil 18-25', H.categoryForDistance('2005-01-01', 'F', '2027-09-01', [{ minAge: 18, maxAge: 25 }, { minAge: 26, maxAge: 35 }]) === 'Femenil 18-25');
  check('categorías: hombre de 30 años en 26-35 → Varonil 26-35', H.categoryForDistance('1997-01-01', 'M', '2027-09-01', [{ minAge: 18, maxAge: 25 }, { minAge: 26, maxAge: 35 }]) === 'Varonil 26-35');
  check('categorías: edad fuera de todos los rangos → banda fija de respaldo', H.categoryForDistance('1982-01-01', 'M', '2027-09-01', [{ minAge: 18, maxAge: 25 }, { minAge: 26, maxAge: 35 }]) === 'Varonil Veteranos');
  check('categorías: sin categorías → bandas fijas de hoy', H.categoryForDistance('2003-06-01', 'M', '2027-09-01') === 'Varonil Libre' && H.categoryForDistance('2003-06-01', 'M', '2027-09-01', []) === 'Varonil Libre');
  check('categorías: sin fecha de nacimiento → General', H.categoryForDistance('', 'M', '2027-09-01', [{ minAge: 18, maxAge: 25 }]) === 'General');
  check('categorías: normalizeCategories ordena los rangos', JSON.stringify(H.normalizeCategories([{ minAge: 26, maxAge: 35 }, { minAge: 18, maxAge: 25 }])) === JSON.stringify([{ minAge: 18, maxAge: 25 }, { minAge: 26, maxAge: 35 }]));
  check('categorías: normalizeCategories acepta lista vacía y undefined', JSON.stringify(H.normalizeCategories([])) === '[]' && H.normalizeCategories(undefined) === null);
  check('categorías: traslape → 400', throws400(() => H.normalizeCategories([{ minAge: 18, maxAge: 25 }, { minAge: 25, maxAge: 35 }])));
  check('categorías: min > max → 400', throws400(() => H.normalizeCategories([{ minAge: 30, maxAge: 20 }])));
  check('categorías: edad fuera de 0-99 → 400', throws400(() => H.normalizeCategories([{ minAge: 18, maxAge: 100 }])) && throws400(() => H.normalizeCategories([{ minAge: -1, maxAge: 10 }])));
  check('categorías: más de 10 → 400', throws400(() => H.normalizeCategories(Array.from({ length: 11 }, (_, i) => ({ minAge: i * 9, maxAge: i * 9 + 8 })))));
  check('categorías: no es arreglo → 400', throws400(() => H.normalizeCategories('18-25')));
  // Rangos inválidos al crear carrera → 400.
  const catBad1 = await callErr('race-create', { name: 'Carrera Mala 1', eventDate: '2027-09-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350, categories: [{ minAge: 18, maxAge: 25 }, { minAge: 25, maxAge: 35 }] }] }, orgId);
  check('categorías: crear con rangos traslapados → 400', !catBad1.ok && catBad1.status === 400, catBad1.result);
  const catBad2 = await callErr('race-create', { name: 'Carrera Mala 2', eventDate: '2027-09-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350, categories: [{ minAge: 30, maxAge: 20 }] }] }, orgId);
  check('categorías: crear con min > max → 400', !catBad2.ok && catBad2.status === 400, catBad2.result);
  const catBad3 = await callErr('race-create', { name: 'Carrera Mala 3', eventDate: '2027-09-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350, categories: [{ minAge: 18, maxAge: 100 }] }] }, orgId);
  check('categorías: crear con edad fuera de rango → 400', !catBad3.ok && catBad3.status === 400, catBad3.result);
  // Crear carrera con categorías en 5K y sin ellas en 10K (con venta en
  // sitio para probar el flujo en sitio más abajo).
  const catRace = await callErr('race-create', { name: 'Carrera Categorías', eventDate: '2027-09-01', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 350, categories: [{ minAge: 18, maxAge: 25 }, { minAge: 26, maxAge: 35 }] }, { label: '10K', priceMxn: 400 }], onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  const catRaceId = catRace.ok ? catRace.result.data.race.id : null;
  check('categorías: crear carrera con categorías por distancia → 201', catRace.ok && catRace.result.status === 201, catRace.result);
  const catGet = await callErr('race-get', {}, null, { raceId: catRaceId });
  check('categorías: race-get muestra las categorías de la 5K y null en la 10K', catGet.ok && JSON.stringify(catGet.result.data.race.distances.find(d => d.label === '5K').categories) === JSON.stringify([{ minAge: 18, maxAge: 25 }, { minAge: 26, maxAge: 35 }]) && catGet.result.data.race.distances.find(d => d.label === '10K').categories === null, catGet.result && catGet.result.data);
  check('categorías: crear con categorías no cambia los precios base', catGet.ok && catGet.result.data.race.distances.find(d => d.label === '5K').priceMxn === 350 && catGet.result.data.race.distances.find(d => d.label === '10K').priceMxn === 400);
  await payFee(catRaceId);
  // Inscripción en línea: 5K personalizada y 10K con bandas fijas.
  const catOnline = await callErr('registration-checkout-create', Object.assign({ raceId: catRaceId }, REG_BODY({ distanceLabel: '5K', birthDate: '2003-06-01' })), 2);
  check('categorías: en línea, 24 años en 5K → Varonil 18-25', catOnline.ok && (() => { const r = readDb().registrations.find(x => Number(x.raceId) === Number(catRaceId) && Number(x.userId) === 2); return r && r.category === 'Varonil 18-25'; })(), catOnline);
  const catOnline10 = await callErr('registration-checkout-create', Object.assign({ raceId: catRaceId }, REG_BODY({ distanceLabel: '10K', birthDate: '2003-06-01', gender: 'F', fullName: 'Atleta Dos' })), 3);
  check('categorías: en línea, 24 años en 10K sin personalizar → Femenil Libre', catOnline10.ok && (() => { const r = readDb().registrations.find(x => Number(x.raceId) === Number(catRaceId) && Number(x.userId) === 3); return r && r.category === 'Femenil Libre'; })(), catOnline10);
  const catOnlineOld = await callErr('registration-checkout-create', Object.assign({ raceId: catRaceId }, REG_BODY({ distanceLabel: '5K', birthDate: '1982-01-01', fullName: 'Atleta Cuatro' })), 4);
  check('categorías: en línea, 45 años fuera de los rangos → Varonil Veteranos', catOnlineOld.ok && (() => { const r = readDb().registrations.find(x => Number(x.raceId) === Number(catRaceId) && Number(x.userId) === 4); return r && r.category === 'Varonil Veteranos'; })(), catOnlineOld);
  // Inscripción manual.
  const ctBody = (o) => ({ raceId: catRaceId, fullName: 'Corredor Manual', birthDate: '1990-05-01', gender: 'M', distanceLabel: '5K', shirtSize: 'M', emergencyName: 'Emergencia Manual', emergencyPhone: '5550000000', waiverName: 'Corredor Manual', ...o });
  const catManual = await callErr('registration-manual', ctBody({ fullName: 'Corredor Manual 27', birthDate: '2000-01-01' }), orgId);
  check('categorías: manual, 27 años en 5K → Varonil 26-35', catManual.ok && catManual.result.data.registration.category === 'Varonil 26-35', catManual);
  // Venta en sitio: efectivo y tarjeta.
  const catCash = await callErr('onsite-sale', osBody({ raceId: catRaceId, fullName: 'Corredor Sitio 20', birthDate: '2007-01-01', email: 'sitio20@test.mx' }), orgId);
  check('categorías: en sitio efectivo, 20 años en 5K → Varonil 18-25', catCash.ok && catCash.result.data.registration.category === 'Varonil 18-25' && catCash.result.data.registration.status === 'completed', catCash.result && catCash.result.data);
  const catCard = await callErr('onsite-sale', osBody({ raceId: catRaceId, fullName: 'Corredor Sitio 30', birthDate: '1997-01-01', email: 'sitio30@test.mx', paymentMethod: 'card' }), orgId);
  const catCardId = catCard.ok ? catCard.result.data.registrationId : null;
  check('categorías: en sitio tarjeta, 30 años en 5K → Varonil 26-35 (pendiente)', catCard.ok && (() => { const r = readDb().registrations.find(x => x.id === catCardId); return r && r.category === 'Varonil 26-35' && r.status === 'pending'; })(), catCard);
  if (catCardId) {
    const dbCard = readDb(); const rowCard = dbCard.registrations.find(x => x.id === catCardId); rowCard.clipPaymentRequestId = 'clip-catcard-29'; seedDb(dbCard);
    const whCard = await callErr('clip-webhook', { id: 'clip-catcard-29' }, null);
    check('categorías: en sitio tarjeta se confirma y conserva su categoría', whCard.ok && (() => { const r = readDb().registrations.find(x => x.id === catCardId); return r && r.status === 'completed' && r.category === 'Varonil 26-35' && r.bib != null; })(), whCard.result);
  }
  // Editar categorías sin cambiar precios base; la inscripción ya hecha
  // conserva la categoría que se le calculó al inscribirse.
  const catEdit = await callErr('race-update', { raceId: catRaceId, distances: [{ label: '5K', categories: [{ minAge: 18, maxAge: 29 }, { minAge: 30, maxAge: 39 }] }] }, orgId);
  check('categorías: editar categorías sin tocar precios → 200', catEdit.ok && catEdit.result.status === 200, catEdit.result);
  const catGet2 = await callErr('race-get', {}, null, { raceId: catRaceId });
  check('categorías: después de editar, la 5K trae los rangos nuevos y el precio sigue $350', catGet2.ok && JSON.stringify(catGet2.result.data.race.distances.find(d => d.label === '5K').categories) === JSON.stringify([{ minAge: 18, maxAge: 29 }, { minAge: 30, maxAge: 39 }]) && catGet2.result.data.race.distances.find(d => d.label === '5K').priceMxn === 350);
  check('categorías: la inscripción ya hecha conserva su categoría al editar', (() => { const r = readDb().registrations.find(x => Number(x.raceId) === Number(catRaceId) && Number(x.userId) === 2); return r && r.category === 'Varonil 18-25'; })());
  const catEditBad = await callErr('race-update', { raceId: catRaceId, distances: [{ label: '5K', categories: [{ minAge: 18, maxAge: 25 }, { minAge: 20, maxAge: 30 }] }] }, orgId);
  check('categorías: editar con rangos traslapados → 400', !catEditBad.ok && catEditBad.status === 400, catEditBad.result);
  // Quitar las personalizadas (lista vacía) vuelve a las bandas fijas;
  // luego se vuelven a poner para el resto de la sección.
  const catClear = await callErr('race-update', { raceId: catRaceId, distances: [{ label: '5K', categories: [] }] }, orgId);
  const catGet3 = await callErr('race-get', {}, null, { raceId: catRaceId });
  check('categorías: mandar la lista vacía quita las personalizadas (null)', catClear.ok && catGet3.ok && catGet3.result.data.race.distances.find(d => d.label === '5K').categories === null);
  const catSetBack = await callErr('race-update', { raceId: catRaceId, distances: [{ label: '5K', categories: [{ minAge: 18, maxAge: 25 }, { minAge: 26, maxAge: 35 }] }] }, orgId);
  check('categorías: se pueden volver a poner después de quitarlas', catSetBack.ok);
  // Permisos: otro organizador y atleta → 403; sin sesión → 401.
  const catOther = await callErr('race-update', { raceId: catRaceId, distances: [{ label: '5K', categories: [{ minAge: 18, maxAge: 25 }] }] }, orgId2);
  check('categorías: otro organizador no puede editarlas → 403', !catOther.ok && catOther.status === 403, catOther.result);
  const catAth = await callErr('race-update', { raceId: catRaceId, distances: [{ label: '5K', categories: [{ minAge: 18, maxAge: 25 }] }] }, 2);
  check('categorías: un atleta no puede editarlas → 403', !catAth.ok && catAth.status === 403, catAth.result);
  const catAnon = await callErr('race-update', { raceId: catRaceId, distances: [{ label: '5K', categories: [{ minAge: 18, maxAge: 25 }] }] }, null);
  check('categorías: sin sesión no se pueden editar → 401', !catAnon.ok && catAnon.status === 401, catAnon.result);
  // Resultados por categoría: en 5K el lugar es por distancia Y categoría;
  // en 10K (sin personalizar) sigue siendo por distancia.
  const catResA = await callErr('registration-manual', ctBody({ fullName: 'Resultado A 24', birthDate: '2003-06-01' }), orgId);
  const catResB = await callErr('registration-manual', ctBody({ fullName: 'Resultado B 23', birthDate: '2004-01-01' }), orgId);
  const catResC = await callErr('registration-manual', ctBody({ fullName: 'Resultado C 35', birthDate: '1992-01-01' }), orgId);
  const catResD = await callErr('registration-manual', ctBody({ fullName: 'Resultado D 37', birthDate: '1990-01-01', distanceLabel: '10K' }), orgId);
  const catIdA = catResA.ok ? catResA.result.data.registration.id : null;
  const catIdB = catResB.ok ? catResB.result.data.registration.id : null;
  const catIdC = catResC.ok ? catResC.result.data.registration.id : null;
  const catIdD = catResD.ok ? catResD.result.data.registration.id : null;
  check('categorías: los 4 corredores de resultados se crearon con su categoría', catResA.ok && catResA.result.data.registration.category === 'Varonil 18-25' && catResB.ok && catResB.result.data.registration.category === 'Varonil 18-25' && catResC.ok && catResC.result.data.registration.category === 'Varonil 26-35' && catResD.ok && catResD.result.data.registration.category === 'Varonil Máster');
  await callErr('race-result-set', { raceId: catRaceId, registrationId: catIdA, finishTime: '00:25:00' }, orgId);
  await callErr('race-result-set', { raceId: catRaceId, registrationId: catIdB, finishTime: '00:27:00' }, orgId);
  await callErr('race-result-set', { raceId: catRaceId, registrationId: catIdC, finishTime: '00:26:00' }, orgId);
  await callErr('race-result-set', { raceId: catRaceId, registrationId: catIdD, finishTime: '00:50:00' }, orgId);
  const catPub = await callErr('race-results-publish', { raceId: catRaceId, publish: true }, orgId);
  check('categorías: publicar resultados de la carrera de categorías', catPub.ok, catPub.result);
  const catResults = await callErr('race-results', {}, null, { raceId: catRaceId });
  const cr = catResults.ok ? catResults.result.data.results : [];
  const catRowA = cr.find(x => Number(x.registrationId) === Number(catIdA));
  const catRowB = cr.find(x => Number(x.registrationId) === Number(catIdB));
  const catRowC = cr.find(x => Number(x.registrationId) === Number(catIdC));
  const catRowD = cr.find(x => Number(x.registrationId) === Number(catIdD));
  check('categorías: en 5K el lugar es por categoría (A 1° y B 2° en 18-25)', catRowA && catRowA.position === 1 && catRowA.positionScope === 'category' && catRowB && catRowB.position === 2 && catRowB.positionScope === 'category', cr);
  check('categorías: C es 1° en 26-35 aunque fue más rápido que B', catRowC && catRowC.position === 1 && catRowC.positionScope === 'category' && catRowC.category === 'Varonil 26-35', cr);
  check('categorías: en 10K sin personalizar el lugar sigue siendo por distancia', catRowD && catRowD.position === 1 && catRowD.positionScope === 'distance', cr);
  // Certificado: muestra la categoría y el lugar dentro de ella.
  const catCertA = await callErr('registration-certificate', {}, orgId, { registrationId: catIdA });
  check('certificado: A trae posición 1, scope category y su categoría', catCertA.ok && catCertA.result.data.position === 1 && catCertA.result.data.positionScope === 'category' && catCertA.result.data.category === 'Varonil 18-25', catCertA.result && catCertA.result.data);
  const catCertD = await callErr('registration-certificate', {}, orgId, { registrationId: catIdD });
  check('certificado: D trae posición 1, scope distance y su categoría', catCertD.ok && catCertD.result.data.position === 1 && catCertD.result.data.positionScope === 'distance' && catCertD.result.data.category === 'Varonil Máster', catCertD.result && catCertD.result.data);
  // Frontend: botón "Modificar categorías" por distancia, editor de
  // rangos, bandas actuales como punto de partida y texto en la página
  // de la carrera; certificado con lugar por categoría.
  check('categorías: el frontend tiene el control "Modificar categorías"', appJs.includes('Modificar categorías') && appJs.includes('toggleRaceCatCreate') && appJs.includes('toggleRaceCatEdit'));
  check('categorías: el frontend prellena las bandas actuales como punto de partida', appJs.includes('DEFAULT_RACE_CATEGORIES') && appJs.includes('Infantil (0-14)') && appJs.includes('60 y más (60-99)'));
  check('categorías: el frontend tiene el editor de rangos (agregar/quitar)', appJs.includes('addRaceCatRow') && appJs.includes('raceCatRowsHtml') && appJs.includes('+ Agregar rango') && appJs.includes('rcCatRows-') && appJs.includes('reCatRows-'));
  check('categorías: la página de la carrera muestra las categorías por distancia', appJs.includes('raceDistCategoriesText') && appJs.includes('categorías: '));
  check('categorías: el certificado y la tarjeta muestran el lugar dentro de la categoría', appJs.includes("positionScope === 'category'") && appJs.includes('Lugar: '));
  check('categorías: el frontend valida rangos (máximo 10, sin traslaparse)', appJs.includes('raceCatValidateRanges') && appJs.includes('Máximo 10 categorías por distancia'));

  // ================= Informativa (2026-12-12) =================
  section = 'informativa';
  console.log('\n[informativa] Carrera solo informativa sin inscripción en línea');
  const INFO_TXT = 'Inscripciones en oficinas CICE y Calicopy. Participa con tu donativo: Kilo, Lata o Litro. Más información al 646 136 5550.';
  const infoNoTxt = await callErr('race-create', { name: 'Info Sin Texto', eventDate: '2026-12-20', location: 'CICE Ensenada', distances: [{ label: '6K' }], infoOnly: true }, orgId);
  check('informativa: sin texto de dónde inscribirse → 400', !infoNoTxt.ok && infoNoTxt.status === 400, infoNoTxt);
  const infoCreated = await callErr('race-create', { name: '12va. Carrera Atlética 6K CICE 2026', eventDate: '2026-12-20', location: 'CICE, Calle Lisboa #53, Col. Ampliación Moderna, Ensenada', distances: [{ label: '6K' }], infoOnly: true, infoText: INFO_TXT, onsiteSale: true, onsiteFeeZone: 'city' }, orgId);
  check('informativa: creada sin precio, infoOnly + texto guardados', infoCreated.ok && infoCreated.result.data.race.infoOnly === true && infoCreated.result.data.race.infoText === INFO_TXT && infoCreated.result.data.race.distances[0].priceMxn === 0, infoCreated.result && infoCreated.result.data);
  check('informativa: venta en sitio forzada apagada', infoCreated.ok && infoCreated.result.data.race.onsiteSale === false, infoCreated.result && infoCreated.result.data.race);
  const infoId = infoCreated.ok ? infoCreated.result.data.race.id : null;
  const infoList = await callErr('races', {}, null);
  const infoRow = infoList.ok ? (infoList.result.data.races || []).find(r => r.id === infoId) : null;
  check('informativa: sale en la lista pública, open=false, texto público', !!infoRow && infoRow.open === false && infoRow.infoOnly === true && infoRow.infoText === INFO_TXT, infoRow);
  const infoGet = await callErr('race-get', {}, null, { raceId: infoId });
  check('informativa: página pública con info y open=false', infoGet.ok && infoGet.result.data.race.infoOnly === true && infoGet.result.data.race.open === false && infoGet.result.data.race.infoText === INFO_TXT, infoGet.result && infoGet.result.data);
  const infoCheckout = await callErr('registration-checkout-create', REG_BODY({ raceId: infoId, distanceLabel: '6K' }), 2);
  check('informativa: checkout en línea rechazado con el texto presencial', !infoCheckout.ok && infoCheckout.status === 400 && String(infoCheckout.message || '').includes('solo informativa') && String(infoCheckout.message || '').includes('Kilo, Lata o Litro'), infoCheckout);
  check('informativa: raceIsOpen false aunque status open', H.raceIsOpen({ status: 'open', infoOnly: true }, 0) === false && H.raceIsOpen({ status: 'open' }, 0) === true);
  // Editar: apagar informativa y volver a prenderla.
  const infoOff = await callErr('race-update', { raceId: infoId, infoOnly: false }, orgId);
  check('informativa: se puede apagar al editar', infoOff.ok && infoOff.result.data.race.infoOnly === false, infoOff.result && infoOff.result.data);
  const infoOnNoTxt = await callErr('race-update', { raceId: infoId, infoOnly: true, infoText: '' }, orgId);
  check('informativa: prenderla sin texto → 400', !infoOnNoTxt.ok && infoOnNoTxt.status === 400, infoOnNoTxt);
  const infoOn = await callErr('race-update', { raceId: infoId, infoOnly: true, infoText: INFO_TXT }, orgId);
  check('informativa: se puede volver a prender con texto', infoOn.ok && infoOn.result.data.race.infoOnly === true && infoOn.result.data.race.infoText === INFO_TXT, infoOn.result && infoOn.result.data);
  const infoOther = await callErr('race-update', { raceId: infoId, infoOnly: false }, 2);
  check('informativa: un atleta no puede editarla → 403', !infoOther.ok && infoOther.status === 403, infoOther);
  // Normal sigue con inscripción: la carrera de prueba sigue abierta.
  const normalList = await callErr('races', {}, null);
  check('informativa: la carrera normal sigue abierta con inscripción', normalList.ok && (normalList.result.data.races || []).some(r => r.infoOnly === false && r.open === true), normalList.result && normalList.result.data.races);
  // Frontend: casilla + campo en crear/editar, tarjeta y página pública.
  check('informativa: frontend crear/editar con casilla y campo de texto', appJs.includes('Solo informativa (sin inscripción en línea)') && appJs.includes('Dónde inscribirse / información') && appJs.includes('rcInfoOnly') && appJs.includes('reInfoOnly-') && appJs.includes('infoText'));
  check('informativa: tarjeta del calendario marca Inscripción presencial y Ver información', appJs.includes('Inscripción presencial') && appJs.includes('Ver información →'));
  check('informativa: página pública muestra el texto sin formulario de pago', appJs.includes('r.infoOnly') && appJs.includes('Dónde inscribirse / información</strong>'));
  check('informativa: migración SQL presente', fs.existsSync(path.join(__dirname, '..', 'migration-carreras-informativas-2026-12-12.sql')));

  // ================= 12. El dueño crea carreras =================
  section = '12-dueno-crea';
  console.log('\n[12] El dueño también crea carreras (2026-12-12)');
  const ownerInfo = await callErr('race-create', { name: 'CICE Informativa del Dueño', eventDate: '2026-12-20', location: 'CICE, Ensenada', distances: [{ label: '6K' }], infoOnly: true, infoText: INFO_TXT }, 1);
  check('dueño: crea carrera informativa → 201, organizerId = dueño', ownerInfo.ok && ownerInfo.result.status === 201 && ownerInfo.result.data.race.organizerId === 1 && ownerInfo.result.data.race.infoOnly === true, ownerInfo.result && ownerInfo.result.data);
  const ownerRaceId = ownerInfo.ok ? ownerInfo.result.data.race.id : null;
  check('dueño: no se auto-notifica al crear su carrera', !(readDb().announcements || []).some(a => String(a.title || '').includes('CICE Informativa del Dueño')));
  const ownerPubList = await callErr('races', {}, null);
  const ownerRow = ownerPubList.ok ? (ownerPubList.result.data.races || []).find(r => r.id === ownerRaceId) : null;
  check('dueño: su carrera sale en el calendario público con su nombre', !!ownerRow && ownerRow.infoOnly === true && ownerRow.open === false && !!ownerRow.organizerName, ownerRow);
  const ownerMine = await callErr('organizer-races', {}, 1);
  check('dueño: organizer-races lista las suyas para editarlas', ownerMine.ok && (ownerMine.result.data.races || []).some(r => r.id === ownerRaceId), ownerMine.result && ownerMine.result.data);
  const ownerEdit = await callErr('race-update', { raceId: ownerRaceId, description: 'Editada por el dueño' }, 1);
  check('dueño: edita su carrera', ownerEdit.ok && ownerEdit.result.data.race.description === 'Editada por el dueño', ownerEdit.result && ownerEdit.result.data);
  const orgTouchOwner = await callErr('race-update', { raceId: ownerRaceId, description: 'Cambio del organizador' }, orgId);
  check('dueño: un organizador NO toca la carrera del dueño (403)', !orgTouchOwner.ok && orgTouchOwner.status === 403, orgTouchOwner);
  const orgDeleteOwner = await callErr('race-delete', { raceId: ownerRaceId }, orgId);
  check('dueño: un organizador NO borra la carrera del dueño (403)', !orgDeleteOwner.ok && orgDeleteOwner.status === 403, orgDeleteOwner);
  const ownerRegs = await callErr('race-registrations', {}, 1, { raceId: ownerRaceId });
  check('dueño: ve inscritos de su carrera', ownerRegs.ok && ownerRegs.result.data.race.id === ownerRaceId, ownerRegs.result && ownerRegs.result.data);
  const ownerNormal = await callErr('race-create', { name: 'Carrera Normal del Dueño', eventDate: '2027-01-10', location: 'Ensenada', distances: [{ label: '5K', priceMxn: 200 }] }, 1);
  check('dueño: también crea carrera normal con inscripción', ownerNormal.ok && ownerNormal.result.data.race.open !== false && ownerNormal.result.data.race.organizerId === 1, ownerNormal.result && ownerNormal.result.data);
  const ownerDelete = await callErr('race-delete', { raceId: ownerNormal.ok ? ownerNormal.result.data.race.id : -1 }, 1);
  check('dueño: borra su carrera sin pagados', ownerDelete.ok && ownerDelete.result.data.ok === true, ownerDelete);
  check('dueño: frontend panel del dueño en carreras con Crear carrera', appJs.includes('ownerRacePanel') && appJs.includes('function ownerRaceMode') && appJs.includes("loadOrganizer(false, '#ownerRacePanel')") && appJs.includes('reloadOrgPanel'));


  // ================= 13. Carrera gratis $0 sin Clip =================
  section = '13-gratis';
  console.log('\n[13] Carrera gratis $0: confirma directo sin Clip (2026-12-17)');
  const freeRace = await callErr('race-create', { name: 'CICE Gratis Prueba', eventDate: '2026-12-20', location: 'Ensenada', distances: [{ label: '6K', priceMxn: 0 }], startBib: 100, infoOnly: true, infoText: 'Donativo en especie' }, orgId);
  const freeRaceId = freeRace.ok ? freeRace.result.data.race.id : null;
  const freeUpd = await callErr('race-update', { raceId: freeRaceId, infoOnly: false }, orgId);
  check('gratis: carrera $0 queda con inscripción en línea al apagar informativa', freeUpd.ok, freeUpd);
  clipCalls = []; clipFail = true;
  const freeCo = await callErr('registration-checkout-create', REG_BODY({ raceId: freeRaceId, distanceLabel: '6K', shirtSize: 'M' }), 2);
  clipFail = false;
  check('gratis: checkout $0 confirma directo (201, confirmed, dorsal) sin llamar a Clip', freeCo.ok && freeCo.result.status === 201 && freeCo.result.data.confirmed === true && freeCo.result.data.total === 0 && freeCo.result.data.bib === 100 && clipCalls.length === 0, freeCo.result && freeCo.result.data);
  check('gratis: la fila queda completed con dorsal y sin link de Clip', (() => { const r = readDb().registrations.find(x => x.id === (freeCo.result && freeCo.result.data.registrationId)); return r && r.status === 'completed' && r.bib === 100 && !r.paymentUrl && !r.clipPaymentRequestId && r.waiverAccepted === true; })());
  const freeDup = await callErr('registration-checkout-create', REG_BODY({ raceId: freeRaceId, distanceLabel: '6K', shirtSize: 'M' }), 2);
  check('gratis: segundo intento del mismo atleta → 400 ya inscrito', !freeDup.ok && freeDup.status === 400, freeDup);
  check('gratis: frontend confirma sin abrir Clip y botón dice Inscribirse', appJs.includes('r.confirmed') && appJs.includes('Inscribirse') && appJs.includes('Inscripción gratuita'));


  cleanup();
  console.log('\nInscripciones: ' + pass + ' pasaron, ' + fail + ' fallaron.');
  for (const [s, c] of Object.entries(sectionCounts)) console.log('  ' + s + ': ' + c.pass + '/' + (c.pass + c.fail));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); try { cleanup(); } catch (_) {} process.exit(1); });
