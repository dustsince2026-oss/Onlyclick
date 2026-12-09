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
    races: [], registrations: [], organizerPayouts: [],
    seq: { user: 100, event: 8, photo: 1000, download: 1, payment: 1, view: 1, payout: 1, announcement: 1, discountCode: 1, planPayment: 1, race: 1, registration: 1, organizerPayout: 1 },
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
  const created = await callErr('race-create', { name: 'Medio Maratón Prueba', eventDate: '2026-12-20', location: 'Ensenada, B.C.', description: 'Carrera de prueba', distances: [{ label: '5K', priceMxn: 350 }, { label: '10K', priceMxn: 400 }], maxRunners: 2, startBib: 1, registrationDeadline: '2026-12-15' }, orgId);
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
  check('frontend: index.html usa /app.js?v=20261208f', html.includes('/app.js?v=20261208f'));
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
  check('frontend: el regreso de Clip de una inscripción muestra el dorsal', appJs.includes('Tu dorsal es el') && appJs.includes('/api/registration-checkout-status'));
  check('frontend: el link ?race= abre la página de la carrera', appJs.includes("q.get('race')") && appJs.includes('loadRace('));
  check('frontend: el organizador comparte el link de su carrera', appJs.includes('function shareRace') && appJs.includes('onclick="shareRace(') && appJs.includes("/?race=' + r.id"));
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
  check('frontend: el organizador ve su comprobante en Mis pagos', appJs.includes('Ver comprobante') && appJs.includes('payoutReceiptUrl(p.id)'));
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
  check('pestañas: existen las tres (Próximas carreras, Calendario, Carreras finalizadas) en ese orden', html.includes('data-cal-tab="list"') && html.includes('data-cal-tab="month"') && html.includes('data-cal-tab="past"') && html.indexOf('data-cal-tab="list"') < html.indexOf('data-cal-tab="month"') && html.indexOf('data-cal-tab="month"') < html.indexOf('data-cal-tab="past"') && html.includes('>Próximas carreras<') && html.includes('>Calendario<') && html.includes('>Carreras finalizadas<'));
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
  check('pestañas: estilos de pestañas existen (barra + activa subrayada)', html.includes('.cal-tabs') && html.includes('.cal-tab.active') && html.includes('border-bottom-color: #d4af37'));

  cleanup();
  console.log('\nInscripciones: ' + pass + ' pasaron, ' + fail + ' fallaron.');
  for (const [s, c] of Object.entries(sectionCounts)) console.log('  ' + s + ': ' + c.pass + '/' + (c.pass + c.fail));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); try { cleanup(); } catch (_) {} process.exit(1); });
