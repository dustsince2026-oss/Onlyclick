// Pruebas del CRONOMETRAJE QR privado (2026-12-10, Orlan).
// Evento de prueba: 12va. Carrera Atlética 6K CICE 2026, 6 km,
// domingo 20 dic 2026, salida 08:30 (fecha confirmada tras el flyer
// del 13). Solo el dueño (Orlan) lo crea y lo administra; los datos
// se meten a mano conforme se inscriben (formato en papel: dorsal,
// nombre, sexo F/V, edad, categoría, teléfono; sin playera).
// Los QR de las calcomanías codifican "OC-T-<dorsal>".
//
// Reglas probadas:
//  1. parseTimingCode: solo el formato exacto OC-T-<n> vale.
//  2. Crear evento: solo el dueño; sin nombre → 400; sin sesión →
//     401; atleta → 403. Sin categorías, se precargan las 9
//     completas (Discapacidad, bandas 15-19 a 70-79 sin saltos
//     —30-39 y 50-59 incluidas—, CICE).
//  3. Editar evento: fecha/hora/distancia/organizador/categorías
//     editables (Orlan confirma las categorías cuando las sepa).
//  4. Generar dorsales 1..450 de un clic; repetir no duplica.
//  5. Agregar un corredor es upsert: dorsal nuevo crea; dorsal ya
//     existente (generado) actualiza sus datos sin duplicar; un
//     campo en blanco no pisa el dato guardado. Sexo distinto de
//     F/V → 400; edad fuera de 1..120 → 400.
//  6. Carga masiva en el orden del formato (dorsal, nombre, sexo,
//     edad, categoría, teléfono): las líneas con dorsal existente
//     actualizan; las líneas malas se reportan en errors y no
//     rompen las demás. Reporta creados y actualizados.
//  7. Escaneo: solo con la carrera iniciada (antes de iniciar → 400
//     avisando que primero hay que iniciar); QR inválido → 400;
//     dorsal sin corredor → 404; duplicado → 400 con mensaje claro;
//     tiempo = escaneo menos inicio real, en HH:MM:SS.
//  8. Resultados: lugar general + lugar por categoría + lugar por
//     categoría y rama (medallas: 3 primeros de cada categoría y
//     rama, sin contar a los ganadores generales); 👕 a los
//     primeros 100. Borrar un escaneo deja volver a escanear (así
//     se corrige).
//  9. Solo el dueño ve y escanea: atleta → 403, sin sesión → 401.
// 10. Frontend (app.js real, sin jsdom): sección "Cronometraje QR"
//     solo para el dueño, formulario con los datos CICE, cámara con
//     BarcodeDetector + entrada manual, lugares por categoría y CSV.
// 11. Iniciar carrera: el evento nace Programada; "Iniciar carrera"
//     arranca de inmediato con la hora actual, sin diálogo de
//     elección (decisión de Orlan 2026-12-10; la hora programada
//     queda solo como referencia) y pasa a En curso; con llegadas
//     no se puede reiniciar; terminar exige haber iniciado; al
//     reabrir vuelve a En curso.
// 12. Hora en Tijuana: lo guardado es el instante UTC correcto
//     (08:30 Tijuana = 16:30Z); la pantalla lo muestra en hora de
//     Tijuana con timingStartTimeLocal (nunca el slice UTC, que
//     mostraba 16:30); el formulario de edición prellena la hora de
//     Tijuana, para no corromper el inicio al guardar.
// 13. Sin edición fantasma: refreshTimingEvent/renderTimingDetail
//     resetean timingEditId; el formulario re-renderizado nace en
//     modo agregar (el bug: "Agregar corredor" llamaba update con
//     un runnerId viejo y el servidor respondía 404 "Ese corredor
//     no es de este evento.").
// 14. Categoría automática por edad: al escribir la edad se llena
//     sola la banda "NN-NN" del evento (38 → 30-39), en el
//     formulario y en el servidor (agregar y carga masiva), sin
//     pisar una manual (CICE, Discapacidad) ni una ya guardada;
//     edad fuera de las bandas no inventa categoría.
// 15. Paginación de corredores: la lista se muestra de 50 en 50
//     (Anterior/Siguiente + "1-50 de 450 · Página 1 de 9"); el
//     buscador filtra sobre todos y pagina las coincidencias,
//     volviendo a la página 1 al cambiar la búsqueda; al refrescar
//     se conserva la página, al abrir otro evento se resetea; con
//     50 o menos no hay controles.
// 16. Sonido/vibración + cola sin señal (2026-12-11): cada llegada
//     registrada pita agudo y vibra corto; un rechazo suena grave
//     y vibra doble. Sin señal el escaneo se guarda en localStorage
//     con su hora exacta y se sube solo al volver la conexión
//     (online, periódico en la pestaña de escaneo, al abrir el
//     evento); un duplicado al sincronizar se descarta con aviso.
//     El servidor usa scannedAt del teléfono para el tiempo final:
//     inválido se ignora, futuro >2 min se ajusta a ahora, anterior
//     al inicio se rechaza, y un escaneo encolado de antes de
//     finalizar se acepta al subir. Finalizar/compartir con cola
//     pendiente avisa cuántos faltan.
// 17. DNF (2026-12-11): solo al terminar, el corredor con nombre
//     nunca escaneado va después de los que cruzaron, agrupado por
//     categoría, sin tiempo ni lugares; el dorsal vacío no sale.
//     En curso y al reabrir no hay DNF. WhatsApp terminado lleva
//     el conteo y el CSV las filas DNF al final, sin mover lugares,
//     podios, camisetas ni el conteo de los que cruzaron.
// 18. Ganadores generales separados (2026-12-11): los 3 primeros
//     de cada rama (V/F) no cuentan para categoría ni categoría/
//     rama; el 4º de cada rama empieza su categoría. Aplica a
//     Discapacidad y CICE igual. Sin sexo no entra al top 3 de
//     rama. WhatsApp: podio general varonil y femenil por
//     separado y podios de categoría/rama sin generales. Pantalla
//     y CSV marcan "General".
// 20. Solicitud de cronometraje desde carreras (2026-12-11): el
//     organizador marca la casilla al crear/editar, queda pendiente
//     de presupuesto, al dueño le llega notificación, solo el dueño
//     activa (crea el evento vinculado) o rechaza; el organizador
//     no puede activar ni apagar uno ya activo.
// 19. Consulta pública de tiempos (2026-12-11): interruptor por
//     evento (solo el dueño, apagado por defecto); apagado el
//     evento no aparece ni responde (404 sin filtrar); encendido,
//     sin sesión se consulta por dorsal con lugares correctos
//     (incluido ganador general y camiseta), también en curso;
//     sin cruzar / inexistente / sin nombre dan mensaje sin
//     filtrar datos; nunca sale el teléfono.
//
// Patrón de test/planes.test.js: clip.js y mailer.js mockeados con
// require.cache, fileStore real, dispatch, contadores manuales.
// No toca la red ni usa credenciales reales. Al final restaura
// data/db.json si existía antes.
'use strict';
const path = require('path');
const fs = require('fs');

process.env.AUTH_SECRET = 'test-secret';
process.env.CLIP_API_KEY = 'test';
process.env.CLIP_API_SECRET = 'test';
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';

const libDir = path.join(__dirname, '..', 'api', '_lib');
const handlersPath = path.join(libDir, 'handlers.js');
const storePath = path.join(libDir, 'store.js');
const mailerPath = path.join(libDir, 'mailer.js');
const clipPath = path.join(libDir, 'clip.js');

// ---- Mocks: Clip y mailer (el cronometraje no los usa, pero
// handlers.js los requiere al cargar). ----
require.cache[clipPath] = { exports: {
  createCheckoutLink: async () => { throw new Error('Clip no disponible en tests'); },
  getCheckout: async () => ({ status: 'CHECKOUT_COMPLETED' }),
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
let dbBackup = null;
try { dbBackup = fs.readFileSync(DB_FILE); } catch (_) {}
function seedDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function cleanup() {
  try {
    if (dbBackup) fs.writeFileSync(DB_FILE, dbBackup);
    else fs.unlinkSync(DB_FILE);
  } catch (_) {}
}
function baseDb(overrides) {
  const db = {
    users: [OWNER, ATHLETE1],
    events: [], photos: [], payments: [], downloads: [],
    views: [], payouts: [], announcements: [], discountCodes: [],
    eventPhotographers: [], planPayments: [],
    races: [], registrations: [], organizerPayouts: [], onsiteFeePayments: [],
    timingEvents: [], timingRunners: [], timingScans: [],
    seq: { user: 100, event: 8, photo: 1000, download: 1, payment: 1, view: 1, payout: 1, announcement: 1, discountCode: 1, planPayment: 1, race: 1, registration: 1, organizerPayout: 1, onsiteFeePayment: 1, timingEvent: 1, timingRunner: 1, timingScan: 1 },
  };
  if (overrides) Object.assign(db, overrides);
  return db;
}

async function call(route, body, userId, query) {
  return dispatch(route, { body: body || {}, query: query || {}, token: userId === null ? null : signToken(userId === undefined ? 2 : userId) });
}
async function callErr(route, body, userId, query) {
  try { const r = await call(route, body, userId, query); return { ok: true, result: r }; }
  catch (e) { return { ok: false, status: e.status || 500, message: e.message }; }
}

(async () => {
  seedDb(baseDb());

  // ---- 1) parseTimingCode ----
  section = 'parseo OC-T-N';
  check('OC-T-123 → 123', H.parseTimingCode('OC-T-123') === 123);
  check('oc-t-7 en minúsculas → 7', H.parseTimingCode('oc-t-7') === 7);
  check('con espacios alrededor → 45', H.parseTimingCode('  OC-T-45 ') === 45);
  check('OC-123-x (boleto, no cronometraje) → null', H.parseTimingCode('OC-123-abcdef12') === null);
  check('OC-T-abc → null', H.parseTimingCode('OC-T-abc') === null);
  check('OC-T- (sin número) → null', H.parseTimingCode('OC-T-') === null);
  check('OC-T-0 → null (dorsal mínimo 1)', H.parseTimingCode('OC-T-0') === null);
  check('texto vacío → null', H.parseTimingCode('') === null);

  // ---- 2) computeTimingResults: lugares general / categoría / categoría+rama ----
  section = 'lugares por categoría';
  const runners = [
    { bib: 1, name: 'Ana', gender: 'F', category: '15-19' },
    { bib: 2, name: 'Beto', gender: 'V', category: '15-19' },
    { bib: 3, name: 'Carmen', gender: 'F', category: '15-19' },
    { bib: 4, name: 'David', gender: 'V', category: '20-29' },
  ];
  const scans = [
    { id: 1, bib: 2, finishTimeMs: 60000, scannedAt: '2026-12-20T15:31:00.000Z' },
    { id: 2, bib: 1, finishTimeMs: 90000, scannedAt: '2026-12-20T15:31:30.000Z' },
    { id: 3, bib: 3, finishTimeMs: 120000, scannedAt: '2026-12-20T15:32:00.000Z' },
    { id: 4, bib: 4, finishTimeMs: 70000, scannedAt: '2026-12-20T15:31:10.000Z' },
  ];
  const rows = H.computeTimingResults({}, runners, scans);
  const byBib = new Map(rows.map(r => [r.bib, r]));
  check('orden general por tiempo (2, 4, 1, 3)', rows.map(r => r.bib).join(',') === '2,4,1,3', rows);
  check('Beto lugar general 1 y ganador general varonil, sin lugar de categoría', byBib.get(2).position === 1 && byBib.get(2).genderPosition === 1 && byBib.get(2).generalWinner === true && byBib.get(2).categoryPosition === null && byBib.get(2).categoryGenderPosition === null, byBib.get(2));
  check('David lugar general 2 y 2º varonil general, sin lugar 20-29', byBib.get(4).position === 2 && byBib.get(4).genderPosition === 2 && byBib.get(4).generalWinner === true && byBib.get(4).categoryPosition === null, byBib.get(4));
  check('Ana lugar general 3 y 1ª femenil general, sin lugar 15-19', byBib.get(1).position === 3 && byBib.get(1).genderPosition === 1 && byBib.get(1).generalWinner === true && byBib.get(1).categoryPosition === null && byBib.get(1).categoryGenderPosition === null, byBib.get(1));
  check('Carmen lugar general 4 y 2ª femenil general, sin lugar 15-19', byBib.get(3).position === 4 && byBib.get(3).genderPosition === 2 && byBib.get(3).generalWinner === true && byBib.get(3).categoryPosition === null, byBib.get(3));
  check('tiempo en HH:MM:SS', byBib.get(2).finishTime === '00:01:00' && byBib.get(1).finishTime === '00:01:30', byBib.get(2));
  check('los 4 llevan camiseta (primeros 100)', rows.every(r => r.shirt === true), rows);
  const rowsNoStart = H.computeTimingResults({}, runners, [{ id: 9, bib: 1, finishTimeMs: null, scannedAt: '2026-12-20T15:31:30.000Z' }]);
  check('sin hora de inicio: sin lugar y al final', rowsNoStart[0].position === null && rowsNoStart[0].finishTime === '', rowsNoStart);

  // ---- 3) Crear evento ----
  section = 'crear evento';
  const created = await callErr('timing-event-create', { name: '12va. Carrera Atlética 6K CICE 2026', eventDate: '2026-12-20', startAt: new Date('2026-12-20T08:30:00-08:00').toISOString(), location: 'Colegio de Ingenieros Civiles de Ensenada, A.C. (Calle Lisboa #53, Col. Ampliación Moderna)', distance: '6 km', organizer: 'Colegio de Ingenieros Civiles de Ensenada, A.C.' }, 1);
  check('el dueño crea el evento (201)', created.ok && created.result.status === 201, created);
  const evId = created.ok ? created.result.data.event.id : 0;
  check('el evento guarda fecha, distancia y organizador', created.ok && created.result.data.event.eventDate === '2026-12-20' && created.result.data.event.distance === '6 km' && created.result.data.event.organizer === 'Colegio de Ingenieros Civiles de Ensenada, A.C.', created.ok && created.result.data.event);
  check('sin categorías, se precargan las 9 completas', created.ok && JSON.stringify(created.result.data.event.categories) === JSON.stringify(H.DEFAULT_TIMING_CATEGORIES), created.ok && created.result.data.event.categories);
  check('categorías precargadas completas, sin saltarse 30-39 ni 50-59', created.ok && created.result.data.event.categories.join(',') === 'Discapacidad,15-19,20-29,30-39,40-49,50-59,60-69,70-79,CICE', created.ok && created.result.data.event.categories);
  const noName = await callErr('timing-event-create', { eventDate: '2026-12-20' }, 1);
  check('sin nombre → 400', !noName.ok && noName.status === 400, noName);
  const athleteCreate = await callErr('timing-event-create', { name: 'X' }, 2);
  check('un atleta no puede crear → 403', !athleteCreate.ok && athleteCreate.status === 403, athleteCreate);
  const anonCreate = await callErr('timing-event-create', { name: 'X' }, null);
  check('sin sesión no puede crear → 401', !anonCreate.ok && anonCreate.status === 401, anonCreate);

  // ---- 4) Editar evento (fecha/hora/categorías) ----
  section = 'editar evento';
  const upd = await callErr('timing-event-update', { eventId: evId, categories: ['Discapacidad', '15-19', '20-29', '30-39', '40-49', '50-59', '60-69', '70-79', 'CICE'] }, 1);
  check('el dueño puede editar la lista de categorías', upd.ok && upd.result.data.event.categories.join(',') === 'Discapacidad,15-19,20-29,30-39,40-49,50-59,60-69,70-79,CICE', upd.ok && upd.result.data.event.categories);
  const updAthlete = await callErr('timing-event-update', { eventId: evId, name: 'X' }, 2);
  check('un atleta no puede editar → 403', !updAthlete.ok && updAthlete.status === 403, updAthlete);
  const updMissing = await callErr('timing-event-update', { eventId: 9999, name: 'X' }, 1);
  check('evento inexistente → 404', !updMissing.ok && updMissing.status === 404, updMissing);

  // ---- 5) Generar dorsales ----
  section = 'generar dorsales';
  const gen = await callErr('timing-runners-generate', { eventId: evId, count: 450 }, 1);
  check('genera 450 dorsales de un clic', gen.ok && gen.result.data.created === 450 && gen.result.data.total === 450, gen.ok && gen.result.data);
  const gen2 = await callErr('timing-runners-generate', { eventId: evId, count: 450 }, 1);
  check('generar de nuevo no duplica (0 nuevos, 450 saltados)', gen2.ok && gen2.result.data.created === 0 && gen2.result.data.skipped === 450, gen2.ok && gen2.result.data);
  const genBig = await callErr('timing-runners-generate', { eventId: evId, count: 5000 }, 1);
  check('más de 2000 → 400', !genBig.ok && genBig.status === 400, genBig);

  // ---- 6) Agregar / editar / borrar corredor ----
  section = 'corredores uno por uno';
  const add = await callErr('timing-runner-add', { eventId: evId, bib: 451, name: 'Ana López', gender: 'F', age: 17, category: '15-19', phone: '6461234567' }, 1);
  check('agrega corredor con todos los campos del formato (created)', add.ok && add.result.status === 201 && add.result.data.created === true && add.result.data.updated === false && add.result.data.runner.bib === 451 && add.result.data.runner.name === 'Ana López' && add.result.data.runner.gender === 'F' && add.result.data.runner.age === 17 && add.result.data.runner.category === '15-19' && add.result.data.runner.phone === '6461234567', add.ok && add.result.data.runner);
  const dup = await callErr('timing-runner-add', { eventId: evId, bib: 451, name: 'Otro' }, 1);
  check('dorsal ya existente: actualiza el nombre y conserva el resto (upsert, sin 400)', dup.ok && dup.result.status === 200 && dup.result.data.updated === true && dup.result.data.created === false && dup.result.data.runner.name === 'Otro' && dup.result.data.runner.gender === 'F' && dup.result.data.runner.age === 17 && dup.result.data.runner.category === '15-19' && dup.result.data.runner.phone === '6461234567', dup.ok && dup.result.data.runner);
  const badGender = await callErr('timing-runner-add', { eventId: evId, bib: 452, name: 'X', gender: 'M' }, 1);
  check('sexo distinto de F/V → 400', !badGender.ok && badGender.status === 400, badGender);
  const badAge = await callErr('timing-runner-add', { eventId: evId, bib: 452, name: 'X', age: 200 }, 1);
  check('edad fuera de rango → 400', !badAge.ok && badAge.status === 400, badAge);
  const runnerId = add.ok ? add.result.data.runner.id : 0;
  const updRunner = await callErr('timing-runner-update', { eventId: evId, runnerId, category: '20-29', phone: '' }, 1);
  check('edita categoría y teléfono del corredor', updRunner.ok && updRunner.result.data.runner.category === '20-29' && updRunner.result.data.runner.phone === '', updRunner);
  const delRunner = await callErr('timing-runner-delete', { eventId: evId, runnerId }, 1);
  check('borra corredor sin tiempo', delRunner.ok, delRunner);

  // ---- 7) Carga masiva (orden del formato) ----
  section = 'carga masiva';
  const bulk = await callErr('timing-runners-bulk', { eventId: evId, lines: '451, Ana López, F, 17, 15-19, 6461234567\n452, Juan Pérez, V, 34, 30-39,\n453, Sin Sexo, X, 25, 20-29,\n1, Duplicado, F, 20, 20-29,\n454, Viejo, V, 200, 40-49,\n455, Sin Edad, V, , 40-49, 6460000000' }, 1);
  check('carga 3 nuevos y actualiza 1 existente de 6 líneas', bulk.ok && bulk.result.data.created === 3 && bulk.result.data.updated === 1 && bulk.result.data.total === 6, bulk.ok && bulk.result.data);
  check('reporta 2 errores (sexo y edad); el dorsal existente ya no es error', bulk.ok && bulk.result.data.errors.length === 2, bulk.ok && bulk.result.data.errors);
  check('el error de sexo dice F o V', bulk.ok && bulk.result.data.errors.some(e => /F o V/.test(e.reason)), bulk.ok && bulk.result.data.errors);
  const getAfterBulk = await callErr('timing-event-get', {}, 1, { id: evId });
  const r455 = getAfterBulk.ok && getAfterBulk.result.data.runners.find(r => r.bib === 455);
  check('el 455 quedó con edad null y teléfono guardado', r455 && r455.age === null && r455.phone === '6460000000', r455);

  // ---- 8) Escaneo (solo con la carrera iniciada) ----
  section = 'escaneo en meta';
  // Evento SIN iniciar: el escaneo se rechaza avisando que primero
  // hay que iniciar la carrera. El reloj oficial arranca con
  // "Iniciar carrera"; la hora programada sola ya no basta.
  const evNoStart = await callErr('timing-event-create', { name: 'Prueba sin inicio', eventDate: '2026-12-20' }, 1);
  const evNoStartId = evNoStart.ok ? evNoStart.result.data.event.id : 0;
  await callErr('timing-runners-generate', { eventId: evNoStartId, count: 5 }, 1);
  const scanBeforeStart = await callErr('timing-scan', { eventId: evNoStartId, code: 'OC-T-3' }, 1);
  check('antes de iniciar: escaneo rechazado → 400 avisando que hay que iniciar', !scanBeforeStart.ok && scanBeforeStart.status === 400 && /inicia la carrera/.test(scanBeforeStart.message), scanBeforeStart);
  const startNoProg = await callErr('timing-event-start', { eventId: evNoStartId, useProgrammed: true }, 1);
  check('iniciar con hora programada sin haberla puesto → 400', !startNoProg.ok && startNoProg.status === 400, startNoProg);
  // Iniciar es automático (sin selector): el frontend manda solo el
  // eventId y el servidor fija started_at en la hora actual.
  const beforeStart = Date.now();
  const startNow = await callErr('timing-event-start', { eventId: evNoStartId }, 1);
  const afterStart = Date.now();
  const startedMs = startNow.ok ? new Date(startNow.result.data.startedAt).getTime() : NaN;
  check('iniciar fija startedAt en la hora actual (tolerancia de segundos)', startNow.ok && startedMs >= beforeStart - 5000 && startedMs <= afterStart + 5000 && startNow.result.data.event.startedAt === startNow.result.data.startedAt, startNow.ok && startNow.result.data);
  const scanNoStart = await callErr('timing-scan', { eventId: evNoStartId, code: 'OC-T-3' }, 1);
  check('tras iniciar: escaneo ok, tiempo ≈ 0 (recién iniciada)', scanNoStart.ok && scanNoStart.result.data.finishTimeMs != null && scanNoStart.result.data.finishTimeMs >= 0 && scanNoStart.result.data.finishTimeMs < 120000 && scanNoStart.result.data.hasStartTime === true, scanNoStart.ok && scanNoStart.result.data);
  const dupNoStart = await callErr('timing-scan', { eventId: evNoStartId, code: 'OC-T-3' }, 1);
  check('duplicado → 400 con mensaje claro', !dupNoStart.ok && dupNoStart.status === 400 && /ya tiene su llegada registrada/.test(dupNoStart.message), dupNoStart);
  // Evento CON hora programada: se inicia con la programada y el
  // tiempo = escaneo menos inicio.
  const startAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const evTimed = await callErr('timing-event-create', { name: 'Prueba con inicio', eventDate: '2026-12-20', startAt }, 1);
  const evTimedId = evTimed.ok ? evTimed.result.data.event.id : 0;
  const startProg = await callErr('timing-event-start', { eventId: evTimedId, useProgrammed: true }, 1);
  check('iniciar con la hora programada fija startedAt = startAt', startProg.ok && startProg.result.data.startedAt === startAt, startProg.ok && startProg.result.data);
  await callErr('timing-runners-generate', { eventId: evTimedId, count: 5 }, 1);
  await callErr('timing-runner-update', { eventId: evTimedId, runnerId: (await callErr('timing-event-get', {}, 1, { id: evTimedId })).result.data.runners.find(r => r.bib === 1).id, name: 'Ana', gender: 'F', category: '15-19' }, 1);
  await callErr('timing-runner-update', { eventId: evTimedId, runnerId: (await callErr('timing-event-get', {}, 1, { id: evTimedId })).result.data.runners.find(r => r.bib === 2).id, name: 'Beto', gender: 'V', category: '15-19' }, 1);
  const scan1 = await callErr('timing-scan', { eventId: evTimedId, code: 'OC-T-1' }, 1);
  check('con hora de inicio: tiempo ≈ 10 min', scan1.ok && scan1.result.data.finishTimeMs > 590000 && scan1.result.data.finishTimeMs < 660000, scan1.ok && scan1.result.data);
  check('tiempo en HH:MM:SS (00:10:xx)', scan1.ok && /^00:10:\d\d$/.test(scan1.result.data.finishTime), scan1.ok && scan1.result.data);
  check('el escaneo devuelve lugar general 1, ganadora general femenil y sin lugar de categoría', scan1.ok && scan1.result.data.position === 1 && scan1.result.data.genderPosition === 1 && scan1.result.data.generalWinner === true && scan1.result.data.categoryPosition === null && scan1.result.data.categoryGenderPosition === null, scan1.ok && scan1.result.data);
  const scan2 = await callErr('timing-scan', { eventId: evTimedId, bib: 2 }, 1);
  check('respaldo manual por dorsal también registra como ganador general varonil', scan2.ok && scan2.result.data.bib === 2 && scan2.result.data.position === 2 && scan2.result.data.genderPosition === 1 && scan2.result.data.generalWinner === true && scan2.result.data.categoryGenderPosition === null, scan2.ok && scan2.result.data);
  const badCode = await callErr('timing-scan', { eventId: evTimedId, code: 'OC-2-abcdef12' }, 1);
  check('QR que no es OC-T-<n> → 400', !badCode.ok && badCode.status === 400, badCode);
  const noRunner = await callErr('timing-scan', { eventId: evTimedId, code: 'OC-T-99' }, 1);
  check('dorsal sin corredor → 404', !noRunner.ok && noRunner.status === 404, noRunner);
  const noCode = await callErr('timing-scan', { eventId: evTimedId }, 1);
  check('sin código ni dorsal → 400', !noCode.ok && noCode.status === 400, noCode);

  // ---- 9) Resultados y corrección ----
  section = 'resultados y corrección';
  const res = await callErr('timing-results', {}, 1, { eventId: evTimedId });
  check('resultados ordenados por tiempo (1 antes que 2)', res.ok && res.result.data.results.map(r => r.bib).join(',') === '1,2', res.ok && res.result.data.results);
  check('resultados traen lugar general y marca de ganadora general sin categoría', res.ok && res.result.data.results[0].position === 1 && res.result.data.results[0].generalWinner === true && res.result.data.results[0].categoryPosition === null, res.ok && res.result.data.results);
  check('resultados traen las categorías del evento', res.ok && res.result.data.categories.join(',') === 'Discapacidad,15-19,20-29,30-39,40-49,50-59,60-69,70-79,CICE', res.ok && res.result.data.categories);
  const scanId1 = res.ok ? res.result.data.results[0].scanId : 0;
  const delScan = await callErr('timing-scan-delete', { eventId: evTimedId, scanId: scanId1 }, 1);
  check('borrar un escaneo (corrección)', delScan.ok, delScan);
  const rescan = await callErr('timing-scan', { eventId: evTimedId, code: 'OC-T-1' }, 1);
  check('tras borrarlo, el dorsal se puede volver a escanear', rescan.ok && rescan.result.data.bib === 1, rescan);
  const resAthlete = await callErr('timing-results', {}, 2, { eventId: evTimedId });
  check('un atleta no ve resultados → 403', !resAthlete.ok && resAthlete.status === 403, resAthlete);
  const resAnon = await callErr('timing-results', {}, null, { eventId: evTimedId });
  check('sin sesión no ve resultados → 401', !resAnon.ok && resAnon.status === 401, resAnon);
  const scanAthlete = await callErr('timing-scan', { eventId: evTimedId, code: 'OC-T-3' }, 2);
  check('un atleta no puede escanear → 403', !scanAthlete.ok && scanAthlete.status === 403, scanAthlete);

  // ---- 10) Borrar evento ----
  section = 'borrar evento';
  const delEv = await callErr('timing-event-delete', { eventId: evNoStartId }, 1);
  check('el dueño borra el evento de prueba', delEv.ok && delEv.result.data.deleted.runners === 5, delEv.ok && delEv.result.data);
  const getDeleted = await callErr('timing-event-get', {}, 1, { id: evNoStartId });
  check('el evento borrado ya no existe → 404', !getDeleted.ok && getDeleted.status === 404, getDeleted);

  // ---- 11) Finalizar carrera y compartir por WhatsApp ----
  section = 'finalizar y compartir';
  check('fecha en español: 2026-12-20 → domingo 20 de diciembre de 2026', H.formatTimingDateEs('2026-12-20') === 'domingo 20 de diciembre de 2026');
  check('fecha inválida se devuelve tal cual', H.formatTimingDateEs('x') === 'x');
  const shareRows = [
    { bib: 12, name: 'Ana López', gender: 'F', category: '15-19', finishTimeMs: 1471000, finishTime: '00:24:31', position: 1, genderPosition: 1, generalWinner: true, categoryPosition: null, categoryGenderPosition: null },
    { bib: 45, name: 'Juan Pérez', gender: 'V', category: '20-29', finishTimeMs: 1502000, finishTime: '00:25:02', position: 2, genderPosition: 1, generalWinner: true, categoryPosition: null, categoryGenderPosition: null },
    { bib: 8, name: 'María Ruiz', gender: 'F', category: '15-19', finishTimeMs: 1570000, finishTime: '00:26:10', position: 3, genderPosition: 2, generalWinner: true, categoryPosition: null, categoryGenderPosition: null },
    { bib: 21, name: 'Luis Gómez', gender: 'V', category: '15-19', finishTimeMs: 1600000, finishTime: '00:26:40', position: 4, genderPosition: 2, generalWinner: true, categoryPosition: null, categoryGenderPosition: null },
    { bib: 33, name: 'Sofía Díaz', gender: 'F', category: '15-19', finishTimeMs: 1700000, finishTime: '00:28:20', position: 5, genderPosition: 3, generalWinner: true, categoryPosition: null, categoryGenderPosition: null },
  ];
  const shareEv = { name: '12va. Carrera Atlética 6K CICE 2026', eventDate: '2026-12-20', categories: ['Discapacidad', '15-19', '20-29', '30-39', '40-49', '50-59', '60-69', '70-79', 'CICE'], startedAt: '2026-12-20T16:30:00.000Z', finishedAt: '2026-12-20T17:00:00.000Z' };
  const shareText = H.buildTimingWhatsAppText(shareEv, shareRows, 450);
  check('el texto lleva nombre y fecha en español', shareText.includes('12va. Carrera Atlética 6K CICE 2026') && shareText.includes('domingo 20 de diciembre de 2026'), shareText);
  check('el texto dice "Carrera terminada" cuando está finalizada', shareText.includes('✅ Carrera terminada') && !shareText.includes('en curso'), shareText);
  check('el texto lleva podio general varonil y femenil por separado', shareText.includes('🥇 Podio general varonil:') && shareText.includes('1. Juan Pérez (#45) — 00:25:02') && shareText.includes('2. Luis Gómez (#21) — 00:26:40') && shareText.includes('🥇 Podio general femenil:') && shareText.includes('1. Ana López (#12) — 00:24:31') && shareText.includes('2. María Ruiz (#8) — 00:26:10') && shareText.includes('3. Sofía Díaz (#33) — 00:28:20'), shareText);
  check('con puros ganadores generales no hay podio de categoría', !shareText.includes('📋'), shareText);
  check('el texto lleva el total que cruzó la meta', shareText.includes('Cruzaron la meta: 5 de 450 corredores.'), shareText);
  const shareTextLive = H.buildTimingWhatsAppText({ ...shareEv, finishedAt: null }, shareRows, 450);
  check('en curso el texto dice "Carrera en curso (avance)"', shareTextLive.includes('⏳ Carrera en curso (avance)') && !shareTextLive.includes('Carrera terminada'), shareTextLive);
  const shareProg = H.buildTimingWhatsAppText({ ...shareEv, finishedAt: null, startedAt: null }, shareRows, 450);
  check('programada el texto dice "Carrera programada (todavía no inicia)"', shareProg.includes('📅 Carrera programada (todavía no inicia)') && !shareProg.includes('en curso') && !shareProg.includes('Carrera terminada'), shareProg);
  const shareEmpty = H.buildTimingWhatsAppText({ ...shareEv, finishedAt: null }, [], 450);
  check('sin llegadas: el texto lo dice y no inventa podio', shareEmpty.includes('Todavía no hay llegadas registradas.') && !shareEmpty.includes('Podio general'), shareEmpty);
  // Flujo: finalizar → escaneo bloqueado → compartir → reabrir → escaneo libre.
  const finish = await callErr('timing-event-finish', { eventId: evTimedId, finished: true }, 1);
  check('el dueño finaliza la carrera', finish.ok && finish.result.data.finished === true && !!finish.result.data.event.finishedAt, finish.ok && finish.result.data);
  const scanClosed = await callErr('timing-scan', { eventId: evTimedId, code: 'OC-T-3' }, 1);
  check('con la carrera terminada el escaneo se rechaza → 400', !scanClosed.ok && scanClosed.status === 400 && /terminó/.test(scanClosed.message), scanClosed);
  const share = await callErr('timing-share', {}, 1, { eventId: evTimedId });
  check('compartir devuelve texto y link wa.me', share.ok && share.result.data.waUrl.startsWith('https://wa.me/?text=') && share.result.data.text.includes('Carrera terminada'), share.ok && share.result.data);
  check('compartir dice 2 de 5 cruzaron la meta', share.ok && share.result.data.text.includes('Cruzaron la meta: 2 de 5 corredores.'), share.ok && share.result.data.text);
  check('compartir marca finished: true', share.ok && share.result.data.finished === true, share.ok && share.result.data);
  const shareAthlete = await callErr('timing-share', {}, 2, { eventId: evTimedId });
  check('un atleta no puede compartir → 403', !shareAthlete.ok && shareAthlete.status === 403, shareAthlete);
  const reopen = await callErr('timing-event-finish', { eventId: evTimedId, finished: false }, 1);
  check('reabrir quita la fecha de terminado', reopen.ok && reopen.result.data.finished === false && reopen.result.data.event.finishedAt === null, reopen.ok && reopen.result.data);
  const scanAfterReopen = await callErr('timing-scan', { eventId: evTimedId, code: 'OC-T-3' }, 1);
  check('tras reabrir, el escaneo vuelve a funcionar', scanAfterReopen.ok && scanAfterReopen.result.data.bib === 3, scanAfterReopen);
  const shareLive = await callErr('timing-share', {}, 1, { eventId: evTimedId });
  check('tras reabrir, el texto dice en curso y 3 de 5', shareLive.ok && shareLive.result.data.text.includes('Carrera en curso (avance)') && shareLive.result.data.text.includes('Cruzaron la meta: 3 de 5 corredores.'), shareLive.ok && shareLive.result.data.text);

  // ---- 12) Frontend ----
  section = 'frontend';
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('el panel tiene la sección "Cronometraje QR" solo para el dueño', appJs.includes('Cronometraje QR') && appJs.includes("me.isOwner ? `<div class=\"panel-sec\" id=\"secCronometraje\">"));
  check('el formulario trae los datos CICE (nombre, fecha 2026-12-20, 08:30, 6 km)', appJs.includes('12va. Carrera Atlética 6K CICE 2026') && appJs.includes("date: '2026-12-20'") && appJs.includes("time: '08:30'") && appJs.includes("distance: '6 km'"));
  check('el formulario trae las 9 categorías precargadas, con 30-39 y 50-59', appJs.includes("TM_DEFAULT_CATS = ['Discapacidad', '15-19', '20-29', '30-39', '40-49', '50-59', '60-69', '70-79', 'CICE']"));
  check('el escaneo usa la cámara (BarcodeDetector) y entrada manual', appJs.includes('scanTimingQr') && appJs.includes('BarcodeDetector') && appJs.includes('timingScanByCode') && appJs.includes('timingScanByBib'));
  check('el resultado del escaneo muestra lugar general, por categoría y por categoría+rama', appJs.includes('Lugar general:') && appJs.includes('categoryPosition') && appJs.includes('categoryGenderPosition'));
  check('los resultados muestran la camiseta de los primeros 100', appJs.includes('Camiseta (entre los primeros 100)') && appJs.includes('r.shirt'));
  check('la carga masiva explica el orden del formato (dorsal, nombre, sexo, edad, categoría, teléfono)', appJs.includes('dorsal, nombre, sexo, edad, categoría, teléfono'));
  check('el CSV de resultados lleva lugares y camiseta', appJs.includes('Lugar categoría y rama,Camiseta') && appJs.includes('downloadTimingCsv'));
  const tmStart = appJs.indexOf('Cronometraje QR privado');
  const tmEnd = appJs.indexOf('Registro manual por el organizador', tmStart);
  const tmJs = tmStart >= 0 && tmEnd > tmStart ? appJs.slice(tmStart, tmEnd) : '';
  check('no hay campo de playera en el cronometraje (solo el aviso "Sin playera")', tmJs.length > 0 && !/shirtSize|tmShirt/i.test(tmJs) && tmJs.includes('Sin playera'));
  check('el detalle muestra Finalizar / Reabrir carrera y Compartir por WhatsApp', appJs.includes('Finalizar carrera') && appJs.includes('Reabrir carrera') && appJs.includes('Compartir por WhatsApp') && appJs.includes('finishTimingEvent') && appJs.includes('reopenTimingEvent') && appJs.includes('shareTimingWhatsApp'));
  check('compartir abre wa.me con el texto del servidor', appJs.includes('/api/timing-share') && appJs.includes("window.open(r.waUrl, '_blank')"));
  check('con la carrera terminada el escaneo muestra aviso de cerrado', appJs.includes('El escaneo está cerrado') && appJs.includes('if (ev.finishedAt)'));
  check('index.html carga la versión nueva de app.js', indexHtml.includes('/app.js?v=20261212b'));

  // ---- 13) Iniciar carrera y hora de Tijuana ----
  section = 'iniciar carrera y hora de Tijuana';
  // Extrae una función pura de app.js (por nombre, con balance de
  // llaves) para probarla en Node sin DOM.
  function extractFn(src, name) {
    const start = src.indexOf('function ' + name + '(');
    if (start < 0) return null;
    let i = src.indexOf('{', start);
    if (i < 0) return null;
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) return new Function('return (' + src.slice(start, i + 1) + ')')(); }
    }
    return null;
  }
  // El bug reportado: Orlan creó el evento con salida 08:30 Tijuana
  // y la pantalla mostraba 16:30. El valor guardado era el instante
  // correcto (08:30 Tijuana = 16:30 UTC); solo la pantalla cortaba
  // el ISO y mostraba la hora UTC.
  const evTj = await callErr('timing-event-create', { name: '12va. Carrera Atlética 6K CICE 2026', eventDate: '2026-12-20', startAt: '2026-12-20T16:30:00.000Z', location: 'Colegio de Ingenieros Civiles de Ensenada, A.C. (Calle Lisboa #53, Col. Ampliación Moderna)', distance: '6 km', organizer: 'Colegio de Ingenieros Civiles de Ensenada, A.C.' }, 1);
  const evTjId = evTj.ok ? evTj.result.data.event.id : 0;
  check('crear con 08:30 Tijuana guarda 16:30Z (instante correcto)', evTj.ok && evTj.result.data.event.startAt === '2026-12-20T16:30:00.000Z', evTj.ok && evTj.result.data.event);
  check('el evento nace Programada (sin startedAt ni finishedAt)', evTj.ok && evTj.result.data.event.startedAt === null && evTj.result.data.event.finishedAt === null, evTj.ok && evTj.result.data.event);
  const finishNoStart = await callErr('timing-event-finish', { eventId: evTjId, finished: true }, 1);
  check('terminar sin haber iniciado → 400', !finishNoStart.ok && finishNoStart.status === 400 && /inicia la carrera/.test(finishNoStart.message), finishNoStart);
  const scanTjBefore = await callErr('timing-scan', { eventId: evTjId, code: 'OC-T-1' }, 1);
  check('escanear antes de iniciar → 400 avisando que hay que iniciar', !scanTjBefore.ok && scanTjBefore.status === 400 && /inicia la carrera/.test(scanTjBefore.message), scanTjBefore);
  const startTj = await callErr('timing-event-start', { eventId: evTjId, useProgrammed: true }, 1);
  check('iniciar con la programada fija startedAt = 16:30Z', startTj.ok && startTj.result.data.startedAt === '2026-12-20T16:30:00.000Z', startTj.ok && startTj.result.data);
  // Escaneo determinista: reloj congelado a las 09:00 Tijuana.
  await callErr('timing-runners-generate', { eventId: evTjId, count: 5 }, 1);
  const RealDate = Date;
  const fakeNow = new RealDate('2026-12-20T17:00:00.000Z').getTime(); // 09:00 Tijuana
  global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [fakeNow])); } static now() { return fakeNow; } };
  let scanTj;
  try { scanTj = await callErr('timing-scan', { eventId: evTjId, code: 'OC-T-1' }, 1); } finally { global.Date = RealDate; }
  check('escaneo a las 09:00 Tijuana → tiempo 00:30:00 exacto', scanTj.ok && scanTj.result.data.finishTimeMs === 1800000 && scanTj.result.data.finishTime === '00:30:00', scanTj.ok && scanTj.result.data);
  const restartTj = await callErr('timing-event-start', { eventId: evTjId, useProgrammed: false }, 1);
  check('con llegadas no se puede reiniciar → 400', !restartTj.ok && restartTj.status === 400 && /llegadas registradas/.test(restartTj.message), restartTj);
  const startAthlete = await callErr('timing-event-start', { eventId: evTjId, useProgrammed: false }, 2);
  check('un atleta no puede iniciar → 403', !startAthlete.ok && startAthlete.status === 403, startAthlete);
  const startAnon = await callErr('timing-event-start', { eventId: evTjId, useProgrammed: false }, null);
  check('sin sesión no puede iniciar → 401', !startAnon.ok && startAnon.status === 401, startAnon);
  // Hora en pantalla: el helper de app.js convierte a Tijuana.
  const timingStartTimeLocal = extractFn(appJs, 'timingStartTimeLocal');
  check('el helper timingStartTimeLocal existe en app.js', typeof timingStartTimeLocal === 'function');
  check('16:30Z se muestra como 08:30 (Tijuana)', timingStartTimeLocal && timingStartTimeLocal('2026-12-20T16:30:00.000Z') === '08:30');
  check('17:00Z se muestra como 09:00 (Tijuana)', timingStartTimeLocal && timingStartTimeLocal('2026-12-20T17:00:00.000Z') === '09:00');
  check('el formato de Supabase (+00:00) también da 08:30', timingStartTimeLocal && timingStartTimeLocal('2026-12-20T16:30:00+00:00') === '08:30');
  check('sin hora o inválida → cadena vacía', timingStartTimeLocal && timingStartTimeLocal(null) === '' && timingStartTimeLocal('x') === '');
  check('el detalle ya no corta el ISO con slice(11, 16)', !/String\(ev\.startAt\)\.slice\(11, 16\)/.test(appJs));
  check('el detalle usa timingStartTimeLocal para la salida', appJs.includes('timingStartTimeLocal(ev.startAt)'));
  check('el formulario de edición prellena la hora de Tijuana', !/const startTime = ev\.startAt \? String\(ev\.startAt\)/.test(appJs));
  check('el detalle separa Lugar y Organiza sin repetir el nombre', appJs.includes('Lugar:') && appJs.includes('Organiza:') && appJs.includes('indexOf(ev.organizer)'));
  check('el detalle muestra Iniciar carrera solo cuando está Programada', appJs.includes('Iniciar carrera') && appJs.includes("state === 'Programada'") && appJs.includes('onclick="startTimingEvent(this)"'));
  check('iniciar es automático: sin selector de hora en el frontend', !appJs.includes('tmStartBox') && !appJs.includes('toggleTimingStart') && !appJs.includes('Usar la hora de ahorita') && !appJs.includes('¿Desde qué hora corre el reloj oficial?') && !appJs.includes('startTimingEvent(true)') && !appJs.includes('startTimingEvent(false)') && !appJs.includes('useProgrammed'));
  check('iniciar manda solo el eventId (el servidor pone la hora actual)', appJs.includes("api('/api/timing-event-start', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId }) })"));
  check('en curso se muestra la hora real de inicio en hora de Tijuana', appJs.includes('Carrera en curso') && appJs.includes('inició ') && appJs.includes('timingStartTimeLocal(ev.startedAt)'));
  check('el escáner avisa que primero hay que iniciar', appJs.includes('Primero inicia la carrera') && appJs.includes('todavía no inicia'));
  check('el estado Programada / En curso / Terminada está en el detalle', appJs.includes("timingState(ev)") && appJs.includes('Carrera programada') && appJs.includes('Carrera en curso') && appJs.includes('Carrera terminada'));

  // ---- 14) Agregar es upsert: generar dorsales y llenar después ----
  section = 'agregar es upsert';
  // El flujo de Orlan: genera los 450 dorsales y luego va llenando
  // los nombres conforme se inscriben. Agregar un dorsal ya
  // generado actualiza sus datos; no duplica ni da error.
  const evUp = await callErr('timing-event-create', { name: 'Prueba upsert', eventDate: '2026-12-20' }, 1);
  const evUpId = evUp.ok ? evUp.result.data.event.id : 0;
  await callErr('timing-runners-generate', { eventId: evUpId, count: 450 }, 1);
  const addNew = await callErr('timing-runner-add', { eventId: evUpId, bib: 501, name: 'Nuevo', gender: 'V', age: 40, category: '40-49', phone: '6461111111' }, 1);
  check('agregar dorsal nuevo crea (201, created)', addNew.ok && addNew.result.status === 201 && addNew.result.data.created === true && addNew.result.data.updated === false, addNew.ok && addNew.result.data);
  const addGen = await callErr('timing-runner-add', { eventId: evUpId, bib: 1, name: 'Pedro Juárez', gender: 'V', age: 38, category: '30-39' }, 1);
  check('agregar dorsal ya generado actualiza (200, updated, sin 400)', addGen.ok && addGen.result.status === 200 && addGen.result.data.updated === true && addGen.result.data.created === false && addGen.result.data.runner.name === 'Pedro Juárez' && addGen.result.data.runner.age === 38 && addGen.result.data.runner.category === '30-39', addGen.ok && addGen.result.data);
  const getUp = await callErr('timing-event-get', {}, 1, { id: evUpId });
  check('no se duplicó el dorsal 1 (451 corredores: 450 generados + 1 nuevo)', getUp.ok && getUp.result.data.runners.length === 451 && getUp.result.data.runners.filter(r => r.bib === 1).length === 1, getUp.ok && getUp.result.data.runners.length);
  const addBlank = await callErr('timing-runner-add', { eventId: evUpId, bib: 1, name: '', gender: '', age: '', category: '', phone: '6462222222' }, 1);
  check('campo vacío no pisa el dato guardado (solo entra el teléfono nuevo)', addBlank.ok && addBlank.result.data.updated === true && addBlank.result.data.runner.name === 'Pedro Juárez' && addBlank.result.data.runner.gender === 'V' && addBlank.result.data.runner.age === 38 && addBlank.result.data.runner.category === '30-39' && addBlank.result.data.runner.phone === '6462222222', addBlank.ok && addBlank.result.data.runner);
  // Carga masiva con dorsales ya generados: actualiza y reporta
  // creados y actualizados por separado. La última línea repite el
  // dorsal 2 con el teléfono en blanco: no pisa el ya guardado.
  const bulkUp = await callErr('timing-runners-bulk', { eventId: evUpId, lines: '2, Ana López, F, 17, 15-19, 6463333333\n3, Juan Pérez, V, 34, 30-39,\n601, Nuevo Seis, V, 50, 50-59,\n1, , , , , 6464444444\n2, Ana López, F, 17, 15-19,' }, 1);
  check('carga masiva: 1 creado y 4 actualizados de 5 líneas, sin errores', bulkUp.ok && bulkUp.result.data.created === 1 && bulkUp.result.data.updated === 4 && bulkUp.result.data.errors.length === 0 && bulkUp.result.data.total === 5, bulkUp.ok && bulkUp.result.data);
  const getUp2 = await callErr('timing-event-get', {}, 1, { id: evUpId });
  const upByBib = new Map(getUp2.ok ? getUp2.result.data.runners.map(r => [r.bib, r]) : []);
  check('la carga masiva llenó el dorsal 2 y conservó su teléfono al repetirlo en blanco', upByBib.get(2) && upByBib.get(2).name === 'Ana López' && upByBib.get(2).phone === '6463333333', upByBib.get(2));
  check('la carga masiva no pisó el nombre del 1 y sí guardó su teléfono nuevo', upByBib.get(1) && upByBib.get(1).name === 'Pedro Juárez' && upByBib.get(1).phone === '6464444444', upByBib.get(1));
  check('la carga masiva creó el 601', upByBib.get(601) && upByBib.get(601).name === 'Nuevo Seis', upByBib.get(601));
  check('total tras la carga: 452 corredores, sin duplicados', getUp2.ok && getUp2.result.data.runners.length === 452, getUp2.ok && getUp2.result.data.runners.length);
  // Frontend: sin modo edición fantasma tras un re-render.
  const refreshSrc = appJs.slice(appJs.indexOf('async function refreshTimingEvent'), appJs.indexOf('function timingShowTab'));
  check('refreshTimingEvent resetea timingEditId (sin edición fantasma)', refreshSrc.includes('timingEditId = null'));
  const renderSrc = appJs.slice(appJs.indexOf('function renderTimingDetail'), appJs.indexOf('function timingRunnersHtml'));
  check('renderTimingDetail resetea timingEditId (el formulario nace en modo agregar)', renderSrc.includes('timingEditId = null'));
  check('agregar distingue creado de actualizado en el mensaje', appJs.includes('Datos guardados: ') && appJs.includes('r.updated'));
  check('la carga masiva reporta nuevos y actualizados', appJs.includes('nuevos y ') && appJs.includes('actualizados de '));

  // ---- 15) Categoría automática según la edad ----
  section = 'categoría automática por edad';
  // Orlan: "¿por qué no automáticamente si pongo una edad que se
  // ponga la categoría automáticamente?" Servidor y formulario.
  check('timingCategoryForAge: 38 → 30-39 y 55 → 50-59', H.timingCategoryForAge(H.DEFAULT_TIMING_CATEGORIES, 38) === '30-39' && H.timingCategoryForAge(H.DEFAULT_TIMING_CATEGORIES, 55) === '50-59');
  check('timingCategoryForAge: fuera de bandas no inventa (12 y 85 → vacío)', H.timingCategoryForAge(H.DEFAULT_TIMING_CATEGORIES, 12) === '' && H.timingCategoryForAge(H.DEFAULT_TIMING_CATEGORIES, 85) === '' && H.timingCategoryForAge(H.DEFAULT_TIMING_CATEGORIES, null) === '');
  const evCat = await callErr('timing-event-create', { name: 'Prueba categoría automática', eventDate: '2026-12-20' }, 1);
  const evCatId = evCat.ok ? evCat.result.data.event.id : 0;
  check('el evento nuevo ya trae 30-39 y 50-59 en la precarga', evCat.ok && evCat.result.data.event.categories.includes('30-39') && evCat.result.data.event.categories.includes('50-59'), evCat.ok && evCat.result.data.event.categories);
  await callErr('timing-runners-generate', { eventId: evCatId, count: 10 }, 1);
  const addAuto = await callErr('timing-runner-add', { eventId: evCatId, bib: 801, name: 'Auto', gender: 'V', age: 38 }, 1);
  check('agregar con edad 38 sin categoría guarda 30-39', addAuto.ok && addAuto.result.data.runner.category === '30-39', addAuto.ok && addAuto.result.data.runner);
  const addManual = await callErr('timing-runner-add', { eventId: evCatId, bib: 802, name: 'Manual', gender: 'V', age: 38, category: 'CICE' }, 1);
  check('agregar con categoría manual CICE y edad 38 guarda CICE', addManual.ok && addManual.result.data.runner.category === 'CICE', addManual.ok && addManual.result.data.runner);
  const addGenAuto = await callErr('timing-runner-add', { eventId: evCatId, bib: 1, name: 'Generado', gender: 'F', age: 55 }, 1);
  check('dorsal generado con edad 55 sin categoría guarda 50-59', addGenAuto.ok && addGenAuto.result.data.updated === true && addGenAuto.result.data.runner.category === '50-59', addGenAuto.ok && addGenAuto.result.data.runner);
  const addYoung = await callErr('timing-runner-add', { eventId: evCatId, bib: 803, name: 'Chico', gender: 'V', age: 12 }, 1);
  check('edad 12 fuera de bandas: categoría vacía, no inventada', addYoung.ok && addYoung.result.data.runner.category === '', addYoung.ok && addYoung.result.data.runner);
  const addOld = await callErr('timing-runner-add', { eventId: evCatId, bib: 804, name: 'Mayor', gender: 'F', age: 85 }, 1);
  check('edad 85 fuera de bandas: categoría vacía, no inventada', addOld.ok && addOld.result.data.runner.category === '', addOld.ok && addOld.result.data.runner);
  const keepManual = await callErr('timing-runner-add', { eventId: evCatId, bib: 802, age: 44, category: '' }, 1);
  check('categoría guardada CICE no se pisa al agregar edad sin categoría', keepManual.ok && keepManual.result.data.runner.age === 44 && keepManual.result.data.runner.category === 'CICE', keepManual.ok && keepManual.result.data.runner);
  const keepSaved = await callErr('timing-runner-add', { eventId: evCatId, bib: 1, age: 38, category: '' }, 1);
  check('categoría guardada no se recalcula con la edad nueva (solo deriva si no hay ninguna)', keepSaved.ok && keepSaved.result.data.runner.age === 38 && keepSaved.result.data.runner.category === '50-59', keepSaved.ok && keepSaved.result.data.runner);
  const bulkCat = await callErr('timing-runners-bulk', { eventId: evCatId, lines: '805, Bulk Uno, V, 38, ,\n2, Bulk Dos, F, 52, ,\n806, Bulk Tres, V, 38, CICE,\n807, Bulk Cuatro, F, 10, ,' }, 1);
  check('carga masiva con categoría vacía: 3 creados y 1 actualizado, sin errores', bulkCat.ok && bulkCat.result.data.created === 3 && bulkCat.result.data.updated === 1 && bulkCat.result.data.errors.length === 0, bulkCat.ok && bulkCat.result.data);
  const getCat = await callErr('timing-event-get', {}, 1, { id: evCatId });
  const catByBib = new Map(getCat.ok ? getCat.result.data.runners.map(r => [r.bib, r]) : []);
  check('carga masiva deriva la banda: 805 (38) → 30-39 y dorsal 2 (52) → 50-59', catByBib.get(805) && catByBib.get(805).category === '30-39' && catByBib.get(2) && catByBib.get(2).category === '50-59', [catByBib.get(805), catByBib.get(2)]);
  check('carga masiva respeta la manual CICE y no inventa para edad 10', catByBib.get(806) && catByBib.get(806).category === 'CICE' && catByBib.get(807) && catByBib.get(807).category === '', [catByBib.get(806), catByBib.get(807)]);
  // Frontend: autollenado al escribir la edad, sin pisar manual.
  check('el campo edad autollena la categoría (oninput) y el de categoría marca manual', appJs.includes('oninput="timingAgeTyped()"') && appJs.includes('oninput="timingCategoryTyped()"'));
  const feCatForAge = extractFn(appJs, 'timingCategoryForAge');
  const feAgeTyped = extractFn(appJs, 'timingAgeTyped');
  const feCatTyped = extractFn(appJs, 'timingCategoryTyped');
  check('las funciones de autollenado existen en app.js', typeof feCatForAge === 'function' && typeof feAgeTyped === 'function' && typeof feCatTyped === 'function');
  check('frontend: banda por edad igual que el servidor (38 → 30-39, 12 → vacío)', feCatForAge && feCatForAge(H.DEFAULT_TIMING_CATEGORIES, 38) === '30-39' && feCatForAge(H.DEFAULT_TIMING_CATEGORIES, 12) === '');
  const feAge = { value: '' };
  const feCat = { value: '' };
  global.document = { getElementById: id => (id === 'tmAge' ? feAge : id === 'tmCategory' ? feCat : null) };
  global.timingCurrent = { event: { categories: H.DEFAULT_TIMING_CATEGORIES.slice() } };
  global.TM_DEFAULT_CATS = H.DEFAULT_TIMING_CATEGORIES.slice();
  global.timingAutoCategory = '';
  global.timingCategoryForAge = feCatForAge;
  feAge.value = '38'; feAgeTyped();
  check('frontend: escribir edad 38 llena sola la categoría 30-39', feCat.value === '30-39', feCat.value);
  feAge.value = '52'; feAgeTyped();
  check('frontend: cambiar la edad actualiza la banda autollenada (52 → 50-59)', feCat.value === '50-59', feCat.value);
  feCat.value = 'CICE'; feCatTyped();
  feAge.value = '38'; feAgeTyped();
  check('frontend: categoría manual CICE no se pisa al cambiar la edad', feCat.value === 'CICE', feCat.value);
  feCat.value = 'Discapacidad'; feCatTyped();
  feAge.value = '25'; feAgeTyped();
  check('frontend: categoría manual Discapacidad no se pisa al cambiar la edad', feCat.value === 'Discapacidad', feCat.value);
  feCat.value = ''; global.timingAutoCategory = '';
  feAge.value = '10'; feAgeTyped();
  check('frontend: edad fuera de bandas deja la categoría vacía', feCat.value === '', feCat.value);
  delete global.document; delete global.timingCurrent; delete global.TM_DEFAULT_CATS; delete global.timingAutoCategory; delete global.timingCategoryForAge;

  // ---- 16) Paginación de la lista de corredores (50 en 50) ----
  section = 'paginación de corredores';
  // Orlan generó los 450 dorsales y la lista salía completita:
  // quiere verla de 50 en 50. Se prueban las funciones reales de
  // app.js con DOM simulado, como en la categoría automática.
  const feRunnerRows = extractFn(appJs, 'timingRunnerRows');
  const feFilteredRunners = extractFn(appJs, 'timingFilteredRunners');
  const fePaginationHtml = extractFn(appJs, 'timingRunnerPaginationHtml');
  const feRunnerListHtml = extractFn(appJs, 'timingRunnerListHtml');
  const feFilterRunners = extractFn(appJs, 'timingFilterRunners');
  const feChangeRunnerPage = extractFn(appJs, 'timingChangeRunnerPage');
  check('las funciones de paginación existen en app.js', [feRunnerRows, feFilteredRunners, fePaginationHtml, feRunnerListHtml, feFilterRunners, feChangeRunnerPage].every(f => typeof f === 'function'));
  check('la página es de 50 corredores', appJs.includes('const TM_RUNNERS_PER_PAGE = 50'));
  global.TM_RUNNERS_PER_PAGE = 50;
  global.esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  global.timingRunnerRows = feRunnerRows;
  global.timingFilteredRunners = feFilteredRunners;
  global.timingRunnerPaginationHtml = fePaginationHtml;
  global.timingRunnerListHtml = feRunnerListHtml;
  global.timingRunnerPage = 1;
  global.timingRunnerQuery = '';
  const manyRunners = Array.from({ length: 450 }, (_, i) => ({ id: i + 1, bib: i + 1, name: 'Corredor ' + (i + 1), gender: i % 2 ? 'F' : 'V', age: 30, category: '30-39', phone: '' }));
  const countRows = html => (String(html).match(/tm-runner"/g) || []).length;
  let pageHtml = feRunnerListHtml(manyRunners);
  check('con 450 corredores la primera página trae 50 filas (#1 a #50, sin #51)', countRows(pageHtml) === 50 && pageHtml.includes('<strong>#1</strong>') && pageHtml.includes('<strong>#50</strong>') && !pageHtml.includes('<strong>#51</strong>'), countRows(pageHtml));
  check('el indicador dice "1-50 de 450 · Página 1 de 9"', pageHtml.includes('1-50 de 450 · Página 1 de 9'));
  check('en la primera página Anterior está deshabilitado y Siguiente no', pageHtml.includes('onclick="timingChangeRunnerPage(-1)" disabled') && pageHtml.includes('onclick="timingChangeRunnerPage(1)">Siguiente'));
  check('las filas conservan Editar y Borrar', pageHtml.includes('onclick="timingEditRunner(1)"') && pageHtml.includes('onclick="timingDeleteRunner(1)"'));
  const listEl = { innerHTML: '', scrolled: 0, scrollIntoView() { this.scrolled++; } };
  const searchEl = { value: '', scrolled: 0, scrollIntoView() { this.scrolled++; } };
  global.$ = sel => (sel === '#tmRunnerList' ? listEl : sel === '#tmSearch' ? searchEl : null);
  global.timingCurrent = { runners: manyRunners };
  feChangeRunnerPage(1);
  check('Siguiente pasa a la página 2 (51-100 de 450, sin #50 ni #101)', global.timingRunnerPage === 2 && countRows(listEl.innerHTML) === 50 && listEl.innerHTML.includes('51-100 de 450 · Página 2 de 9') && listEl.innerHTML.includes('<strong>#51</strong>') && listEl.innerHTML.includes('<strong>#100</strong>') && !listEl.innerHTML.includes('<strong>#50</strong>') && !listEl.innerHTML.includes('<strong>#101</strong>'), global.timingRunnerPage);
  check('en una página intermedia ni Anterior ni Siguiente están deshabilitados', listEl.innerHTML.includes('onclick="timingChangeRunnerPage(-1)">Anterior') && listEl.innerHTML.includes('onclick="timingChangeRunnerPage(1)">Siguiente'));
  feChangeRunnerPage(-1);
  check('Anterior regresa a la página 1 (1-50 de 450)', global.timingRunnerPage === 1 && listEl.innerHTML.includes('1-50 de 450 · Página 1 de 9'), global.timingRunnerPage);
  feChangeRunnerPage(-1);
  check('Anterior en la primera página no se sale (sigue en la 1)', global.timingRunnerPage === 1 && listEl.innerHTML.includes('1-50 de 450'), global.timingRunnerPage);
  global.timingRunnerPage = 9;
  pageHtml = feRunnerListHtml(manyRunners);
  check('la última página de 450 trae 401-450 y Siguiente deshabilitado', countRows(pageHtml) === 50 && pageHtml.includes('401-450 de 450 · Página 9 de 9') && pageHtml.includes('<strong>#450</strong>') && pageHtml.includes('onclick="timingChangeRunnerPage(1)" disabled') && pageHtml.includes('onclick="timingChangeRunnerPage(-1)">Anterior'), countRows(pageHtml));
  const runners451 = manyRunners.concat([{ id: 451, bib: 451, name: 'Corredor 451', gender: 'V', age: 30, category: '30-39', phone: '' }]);
  global.timingRunnerPage = 10;
  pageHtml = feRunnerListHtml(runners451);
  check('la última página trae el resto (451: página 10 con 1 fila, 451-451 de 451)', countRows(pageHtml) === 1 && pageHtml.includes('451-451 de 451 · Página 10 de 10') && pageHtml.includes('<strong>#451</strong>'), countRows(pageHtml));
  global.timingRunnerPage = 99;
  pageHtml = feRunnerListHtml(manyRunners);
  check('una página que ya no existe se ajusta a la última', global.timingRunnerPage === 9 && pageHtml.includes('401-450 de 450'), global.timingRunnerPage);
  // Buscador: filtra sobre TODOS y pagina las coincidencias.
  global.timingRunnerPage = 5;
  searchEl.value = 'corredor 4';
  feFilterRunners();
  check('buscar vuelve a la página 1 y pagina las coincidencias (62: 1-50 de 62, Página 1 de 2)', global.timingRunnerPage === 1 && countRows(listEl.innerHTML) === 50 && listEl.innerHTML.includes('1-50 de 62 · Página 1 de 2'), [global.timingRunnerPage, countRows(listEl.innerHTML)]);
  feChangeRunnerPage(1);
  check('la página 2 de la búsqueda trae el resto e incluye el #450 (filtra sobre todos)', global.timingRunnerPage === 2 && countRows(listEl.innerHTML) === 12 && listEl.innerHTML.includes('51-62 de 62 · Página 2 de 2') && listEl.innerHTML.includes('<strong>#450</strong>') && listEl.innerHTML.includes('onclick="timingChangeRunnerPage(1)" disabled'), [global.timingRunnerPage, countRows(listEl.innerHTML)]);
  searchEl.value = '001';
  feFilterRunners();
  check('buscar "001" encuentra el dorsal 1', countRows(listEl.innerHTML) >= 1 && listEl.innerHTML.includes('<strong>#1</strong>'), countRows(listEl.innerHTML));
  searchEl.value = 'zzz sin coincidencias';
  feFilterRunners();
  check('sin coincidencias: mensaje claro, sin filas ni controles', listEl.innerHTML.includes('No hay corredores que coincidan con la búsqueda.') && countRows(listEl.innerHTML) === 0 && !listEl.innerHTML.includes('Anterior') && global.timingRunnerPage === 1, listEl.innerHTML);
  // Con 50 o menos no hay controles de paginación.
  global.timingRunnerQuery = '';
  global.timingRunnerPage = 3;
  pageHtml = feRunnerListHtml(manyRunners.slice(0, 50));
  check('con 50 corredores no hay paginación y la página se ajusta a 1', countRows(pageHtml) === 50 && !pageHtml.includes('Anterior') && !pageHtml.includes('Siguiente') && global.timingRunnerPage === 1, [countRows(pageHtml), global.timingRunnerPage]);
  pageHtml = feRunnerListHtml(manyRunners.slice(0, 3));
  check('con 3 corredores no hay paginación', countRows(pageHtml) === 3 && !pageHtml.includes('Anterior'), countRows(pageHtml));
  pageHtml = feRunnerListHtml([]);
  check('sin corredores se conserva el mensaje de generar dorsales', pageHtml.includes('Todavía no hay corredores. Genera los dorsales o agrégalos a mano.'), pageHtml);
  // Página y búsqueda se conservan al refrescar; otro evento resetea.
  check('refreshTimingEvent no resetea página ni búsqueda (se conservan al guardar)', !refreshSrc.includes('timingRunnerPage = 1') && !refreshSrc.includes("timingRunnerQuery = ''"));
  check('renderTimingDetail no resetea página ni búsqueda, pero sí timingEditId', !renderSrc.includes('timingRunnerPage = 1') && !renderSrc.includes("timingRunnerQuery = ''") && renderSrc.includes('timingEditId = null'));
  const openSrc = appJs.slice(appJs.indexOf('async function openTimingEvent'), appJs.indexOf('async function refreshTimingEvent'));
  check('abrir otro evento resetea a página 1 sin búsqueda', openSrc.includes('Number(id) !== Number(timingCurrentId)') && openSrc.includes('timingRunnerPage = 1') && openSrc.includes("timingRunnerQuery = ''"));
  check('el buscador conserva su texto tras el re-render', appJs.includes('value="${esc(timingRunnerQuery)}"') && appJs.includes('oninput="timingFilterRunners()"'));
  delete global.$; delete global.esc; delete global.timingCurrent; delete global.TM_RUNNERS_PER_PAGE;
  delete global.timingRunnerRows; delete global.timingFilteredRunners; delete global.timingRunnerPaginationHtml; delete global.timingRunnerListHtml;
  delete global.timingRunnerPage; delete global.timingRunnerQuery;

  // ---- 17) Sonido/vibración + cola sin señal + hora del teléfono ----
  section = 'sonido y cola sin señal';
  // Servidor: scannedAt del teléfono manda en el tiempo final.
  const qStartMs = Date.now() - 30 * 60 * 1000;
  const qStartAt = new Date(qStartMs).toISOString();
  const evQueue = await callErr('timing-event-create', { name: 'Prueba cola sin señal', eventDate: '2026-12-20', startAt: qStartAt }, 1);
  const evQueueId = evQueue.ok ? evQueue.result.data.event.id : 0;
  await callErr('timing-event-start', { eventId: evQueueId, useProgrammed: true }, 1);
  await callErr('timing-runners-generate', { eventId: evQueueId, count: 10 }, 1);
  const crossedAt = new Date(qStartMs + 25 * 60 * 1000).toISOString();
  const scanQueued = await callErr('timing-scan', { eventId: evQueueId, code: 'OC-T-1', scannedAt: crossedAt }, 1);
  check('servidor: el tiempo usa scannedAt del teléfono (cruce 25:00, no la subida ~30:00)', scanQueued.ok && scanQueued.result.data.finishTimeMs === 25 * 60 * 1000 && scanQueued.result.data.finishTime === '00:25:00' && scanQueued.result.data.scan.scannedAt === crossedAt, scanQueued.ok && scanQueued.result.data);
  const scanBadTime = await callErr('timing-scan', { eventId: evQueueId, bib: 2, scannedAt: 'no-es-una-hora' }, 1);
  check('servidor: scannedAt inválido se ignora y se usa la hora del servidor (~30:00)', scanBadTime.ok && scanBadTime.result.data.finishTimeMs > 29 * 60 * 1000 && scanBadTime.result.data.finishTimeMs < 31 * 60 * 1000, scanBadTime.ok && scanBadTime.result.data);
  const futureAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const scanFuture = await callErr('timing-scan', { eventId: evQueueId, bib: 3, scannedAt: futureAt }, 1);
  check('servidor: scannedAt futuro más allá de 2 min se ajusta a ahora (no da ~40:00)', scanFuture.ok && scanFuture.result.data.finishTimeMs > 29 * 60 * 1000 && scanFuture.result.data.finishTimeMs < 31 * 60 * 1000 && Date.parse(scanFuture.result.data.scan.scannedAt) < Date.now() + 60000, scanFuture.ok && scanFuture.result.data);
  const slightFutureAt = new Date(Date.now() + 60 * 1000).toISOString();
  const scanSlightFuture = await callErr('timing-scan', { eventId: evQueueId, bib: 4, scannedAt: slightFutureAt }, 1);
  check('servidor: scannedAt dentro de la tolerancia (1 min) se respeta', scanSlightFuture.ok && scanSlightFuture.result.data.scan.scannedAt === slightFutureAt, scanSlightFuture.ok && scanSlightFuture.result.data);
  const beforeStartAt = new Date(qStartMs - 60 * 1000).toISOString();
  const scanBeforeStartTime = await callErr('timing-scan', { eventId: evQueueId, bib: 5, scannedAt: beforeStartAt }, 1);
  check('servidor: scannedAt anterior al inicio se rechaza con mensaje claro (no se ajusta a 0)', !scanBeforeStartTime.ok && scanBeforeStartTime.status === 400 && /anterior al inicio/.test(scanBeforeStartTime.message), scanBeforeStartTime);
  const resQueueMid = await callErr('timing-results', {}, 1, { eventId: evQueueId });
  check('servidor: el escaneo anterior al inicio no quedó registrado', resQueueMid.ok && !resQueueMid.result.data.results.some(r => r.bib === 5), resQueueMid.ok && resQueueMid.result.data.results.map(r => r.bib));
  check('resolveTimingScannedAt: vacío e inválido → null', H.resolveTimingScannedAt('', Date.now()) === null && H.resolveTimingScannedAt('x', Date.now()) === null && H.resolveTimingScannedAt(null, Date.now()) === null);
  const helperNow = Date.now();
  check('resolveTimingScannedAt: futuro lejano se ajusta a ahora', H.resolveTimingScannedAt(new Date(helperNow + 3600000).toISOString(), helperNow) === helperNow);
  // Finalizar con cola pendiente: el escaneo que ocurrió ANTES de
  // finalizar se acepta al subir; uno posterior no.
  const finishQueue = await callErr('timing-event-finish', { eventId: evQueueId, finished: true }, 1);
  check('servidor: finalizar para probar la subida tardía', finishQueue.ok && finishQueue.result.data.finished === true, finishQueue);
  const lateUploadAt = new Date(qStartMs + 26 * 60 * 1000).toISOString();
  const scanLateUpload = await callErr('timing-scan', { eventId: evQueueId, bib: 6, scannedAt: lateUploadAt }, 1);
  check('servidor: escaneo encolado de antes de finalizar se acepta al subir (26:00)', scanLateUpload.ok && scanLateUpload.result.data.finishTimeMs === 26 * 60 * 1000, scanLateUpload.ok && scanLateUpload.result.data);
  const afterFinishAt = new Date(Date.now() + 60 * 1000).toISOString();
  const scanAfterFinishTime = await callErr('timing-scan', { eventId: evQueueId, bib: 7, scannedAt: afterFinishAt }, 1);
  check('servidor: escaneo con hora posterior a finalizar se rechaza', !scanAfterFinishTime.ok && scanAfterFinishTime.status === 400 && /terminó/.test(scanAfterFinishTime.message), scanAfterFinishTime);
  const scanClosedNoTime = await callErr('timing-scan', { eventId: evQueueId, bib: 8 }, 1);
  check('servidor: sin scannedAt y carrera terminada sigue rechazado', !scanClosedNoTime.ok && scanClosedNoTime.status === 400 && /terminó/.test(scanClosedNoTime.message), scanClosedNoTime);

  // Frontend: funciones reales de app.js con DOM/red simulados.
  function extractFnAsync(src, name) {
    let start = src.indexOf('async function ' + name + '(');
    if (start < 0) return extractFn(src, name);
    let i = src.indexOf('{', start);
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) return new Function('return (' + src.slice(start, i + 1) + ')')(); }
    }
    return null;
  }
  const feQueueFns = {};
  for (const fnName of ['timingScanQueueLoad', 'timingScanQueueSave', 'timingBibFromScanEntry', 'timingScanQueueCount', 'timingScanQueueText', 'timingScanQueueAdd', 'timingScanQueueRemove', 'timingScanQueueId', 'timingUpdateScanQueueUi', 'timingEnsureScanAudio', 'timingScanFeedback', 'timingIsNetworkError', 'timingShowQueuedScan', 'timingShowScanResult', 'timingConfirmPendingScans', 'timingStopScanQueueSync']) {
    feQueueFns[fnName] = extractFn(appJs, fnName);
  }
  for (const fnName of ['timingSubmitScan', 'timingSyncScanQueue', 'timingScanByBib', 'timingScanByCode']) {
    feQueueFns[fnName] = extractFnAsync(appJs, fnName);
  }
  feQueueFns.timingStartScanQueueSync = extractFn(appJs, 'timingStartScanQueueSync');
  check('las funciones de sonido/cola existen en app.js', Object.values(feQueueFns).every(f => typeof f === 'function'), Object.keys(feQueueFns).filter(k => typeof feQueueFns[k] !== 'function'));
  // Mocks: localStorage, DOM, audio, vibración, red y confirm.
  const lsStore = new Map();
  const vibrations = [];
  const oscillators = [];
  const onlineHandlers = [];
  let intervalCb = null;
  let intervalMs = null;
  let confirmAnswer = true;
  const confirmMsgs = [];
  let apiBehavior = async () => ({ bib: 1, name: 'Ana', category: '30-39', finishTime: '00:25:00', position: 1, totalScanned: 1 });
  const apiCalls = [];
  let refreshListCalls = 0;
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createOscillator() {
      const osc = { type: '', frequency: { value: 0 }, connect() {}, start(t) { this.startedAt = t; }, stop(t) { this.stoppedAt = t; oscillators.push(this); } };
      return osc;
    }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  }
  const queueStatusEl = { textContent: '', style: {} };
  const queueBannerEl = { textContent: '', style: {} };
  const scanStatusEl = { textContent: '', style: {} };
  const scanResultEl = { innerHTML: '', style: {} };
  const codeInputEl = { value: 'OC-T-1', style: {} };
  const savedGlobals = {};
  function setGlobal(name, value) {
    savedGlobals[name] = Object.getOwnPropertyDescriptor(global, name);
    Object.defineProperty(global, name, { value, configurable: true, writable: true });
  }
  setGlobal('localStorage', {
    getItem: k => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: k => lsStore.delete(k),
  });
  setGlobal('document', { getElementById: id => (id === 'tmScanQueueStatus' ? queueStatusEl : id === 'tmScanQueueBanner' ? queueBannerEl : null) });
  setGlobal('window', { AudioContext: FakeAudioContext, addEventListener: (ev, cb) => { if (ev === 'online') onlineHandlers.push(cb); } });
  setGlobal('navigator', { onLine: true, vibrate: pattern => { vibrations.push(pattern); return true; } });
  setGlobal('confirm', msg => { confirmMsgs.push(msg); return confirmAnswer; });
  setGlobal('setInterval', (cb, ms) => { intervalCb = cb; intervalMs = ms; return 12345; });
  setGlobal('clearInterval', () => { intervalCb = null; });
  global.$ = sel => (sel === '#tmScanStatus' ? scanStatusEl : sel === '#tmScanResult' ? scanResultEl : sel === '#tmCode' ? codeInputEl : null);
  global.esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  global.api = async (path, opts) => { apiCalls.push({ path, body: JSON.parse(opts.body) }); return apiBehavior(path, opts); };
  global.refreshTimingScanList = () => { refreshListCalls++; };
  global.timingCurrentId = 77;
  global.timingTab = 'scan';
  global.timingCurrent = {
    event: { startedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(), finishedAt: null },
    runners: [1, 12, 13, 14, 15, 16].map(bib => ({ bib, name: 'Corredor ' + bib, category: '30-39' })),
    results: [],
  };
  global.timingAudioCtx = null;
  global.timingScanQueueSyncing = false;
  global.timingScanQueueTimer = null;
  global.timingScanQueueOnlineHook = false;
  global.timingScanQueueNotice = '';
  for (const [fnName, fn] of Object.entries(feQueueFns)) global[fnName] = fn;

  // Sonido/vibración: ok agudo corto, error grave largo y distinto.
  feQueueFns.timingScanFeedback(true);
  feQueueFns.timingScanFeedback(false);
  check('frontend: llegada registrada pita agudo (1568 Hz, corto) y vibra corto', oscillators.length >= 1 && oscillators[0].frequency.value === 1568 && (oscillators[0].stoppedAt - oscillators[0].startedAt) < 0.2 && vibrations[0] === 70, [oscillators.map(o => o.frequency.value), vibrations]);
  check('frontend: rechazo suena grave (196 Hz, largo) y vibra doble, distinto del ok', oscillators.length >= 2 && oscillators[1].frequency.value === 196 && (oscillators[1].stoppedAt - oscillators[1].startedAt) > 0.3 && Array.isArray(vibrations[1]) && vibrations[1].length === 3, [oscillators.map(o => o.frequency.value), vibrations]);
  check('frontend: el audio se crea con el gesto (timingEnsureScanAudio)', global.timingAudioCtx instanceof FakeAudioContext);
  check('frontend: error de red se distingue del error HTTP', feQueueFns.timingIsNetworkError(new TypeError('Failed to fetch')) === true && feQueueFns.timingIsNetworkError(Object.assign(new Error('ya tiene su llegada registrada'), { status: 400 })) === false);

  // En línea: registra directo con la hora del teléfono y pita ok.
  apiBehavior = async () => ({ bib: 1, name: 'Corredor 1', category: '30-39', finishTime: '00:25:00', position: 1, categoryPosition: 1, totalScanned: 1 });
  const vibBeforeOnline = vibrations.length;
  const onlineScan = await feQueueFns.timingScanByCode('OC-T-1');
  check('frontend: escaneo en línea registra y manda scannedAt del teléfono', onlineScan.ok && !onlineScan.queued && apiCalls.length === 1 && apiCalls[0].body.code === 'OC-T-1' && Math.abs(Date.parse(apiCalls[0].body.scannedAt) - Date.now()) < 10000, apiCalls);
  check('frontend: escaneo en línea confirma con pitido/vibración y no encola', vibrations.length === vibBeforeOnline + 1 && vibrations[vibrations.length - 1] === 70 && feQueueFns.timingScanQueueCount(77) === 0 && codeInputEl.value === '');

  // Sin señal: la entrada manual se encola y se confirma igual.
  apiBehavior = async () => { throw new TypeError('Failed to fetch'); };
  const queuedScan = await feQueueFns.timingScanByBib(12);
  const persistedQueue = JSON.parse(lsStore.get('onlyclick_timing_scan_queue_v1') || '[]');
  check('frontend: sin señal el escaneo se guarda en localStorage con evento, dorsal y hora exacta', queuedScan.ok && queuedScan.queued && persistedQueue.length === 1 && persistedQueue[0].eventId === 77 && persistedQueue[0].bib === 12 && Math.abs(Date.parse(persistedQueue[0].scannedAt) - Date.now()) < 10000, persistedQueue);
  check('frontend: sin señal confirma con pitido ok y muestra cuántos esperan', vibrations[vibrations.length - 1] === 70 && scanResultEl.innerHTML.includes('Guardado en el teléfono') && queueStatusEl.textContent.includes('1 escaneo esperando señal'), [scanResultEl.innerHTML, queueStatusEl.textContent]);
  const queuedDup = await feQueueFns.timingScanByBib(12);
  check('frontend: el mismo dorsal ya en cola no se duplica y suena a rechazo', !queuedDup.ok && queuedDup.duplicateQueued && feQueueFns.timingScanQueueCount(77) === 1 && Array.isArray(vibrations[vibrations.length - 1]));
  await feQueueFns.timingScanByCode('OC-T-13');
  check('frontend: segundo escaneo sin señal encola y el contador dice 2', feQueueFns.timingScanQueueCount(77) === 2 && queueBannerEl.textContent.includes('2 escaneos esperando señal, se suben solos'), queueBannerEl.textContent);
  check('frontend: la cola es por evento (otro evento cuenta 0)', feQueueFns.timingScanQueueCount(999) === 0 && feQueueFns.timingScanQueueCount() === 2);

  // Sigue sin señal: la sincronización no pierde nada.
  const syncOffline = await feQueueFns.timingSyncScanQueue();
  check('frontend: sincronizar sin señal no sube ni pierde escaneos', syncOffline.uploaded === 0 && syncOffline.pending === 2 && feQueueFns.timingScanQueueCount(77) === 2, syncOffline);

  // Vuelve la señal: sube en orden conservando la hora del cruce.
  const queuedTimes = feQueueFns.timingScanQueueLoad().map(e => e.scannedAt);
  apiCalls.length = 0;
  apiBehavior = async (path, opts) => {
    const body = JSON.parse(opts.body);
    return { bib: body.bib || 13, name: 'Corredor', category: '30-39', finishTime: '00:26:00', position: 2, totalScanned: 3 };
  };
  const syncOnline = await feQueueFns.timingSyncScanQueue();
  check('frontend: al volver la señal la cola se vacía subiendo los 2', syncOnline.uploaded === 2 && syncOnline.pending === 0 && feQueueFns.timingScanQueueCount() === 0, syncOnline);
  check('frontend: la subida conserva la hora exacta del escaneo', apiCalls.length === 2 && apiCalls[0].body.scannedAt === queuedTimes[0] && apiCalls[1].body.scannedAt === queuedTimes[1] && apiCalls[1].body.code === 'OC-T-13', apiCalls);
  check('frontend: al vaciar la cola avisa que se subieron y refresca últimas llegadas', queueStatusEl.textContent.includes('Se subieron 2 escaneos que esperaban señal') && refreshListCalls > 0, queueStatusEl.textContent);

  // Duplicado al sincronizar: se descarta sin atorarse y sigue el resto.
  feQueueFns.timingScanQueueSave([
    { id: 'qa', eventId: 77, bib: 15, code: '', scannedAt: new Date().toISOString() },
    { id: 'qb', eventId: 77, bib: 16, code: '', scannedAt: new Date().toISOString() },
  ]);
  apiBehavior = async (path, opts) => {
    const body = JSON.parse(opts.body);
    if (body.bib === 15) throw Object.assign(new Error('El dorsal 15 ya tiene su llegada registrada (00:25:00).'), { status: 400 });
    return { bib: 16, name: 'Corredor 16', category: '30-39', finishTime: '00:27:00', position: 4, totalScanned: 4 };
  };
  const syncDup = await feQueueFns.timingSyncScanQueue();
  check('frontend: duplicado al sincronizar se descarta, el siguiente sí sube y la cola queda vacía', syncDup.uploaded === 1 && syncDup.discarded === 1 && syncDup.pending === 0, syncDup);
  check('frontend: el descarte del duplicado se avisa en pantalla', queueStatusEl.textContent.includes('descartó') || queueBannerEl.textContent.includes('descartó'), queueStatusEl.textContent);

  // Rechazo en línea (duplicado) e inválido: tono de error, sin encolar.
  apiBehavior = async () => { throw Object.assign(new Error('El dorsal 12 ya tiene su llegada registrada (00:25:00).'), { status: 400 }); };
  const rejectedScan = await feQueueFns.timingScanByBib(12);
  check('frontend: duplicado en línea suena a rechazo, muestra el mensaje y no encola', !rejectedScan.ok && feQueueFns.timingScanQueueCount() === 0 && Array.isArray(vibrations[vibrations.length - 1]) && scanStatusEl.textContent.includes('ya tiene su llegada registrada'), scanStatusEl.textContent);
  apiCalls.length = 0;
  const invalidScan = await feQueueFns.timingScanByCode('HOLA');
  check('frontend: QR inválido suena a rechazo sin llamar al servidor ni encolar', !invalidScan.ok && apiCalls.length === 0 && feQueueFns.timingScanQueueCount() === 0 && Array.isArray(vibrations[vibrations.length - 1]));

  // Aviso al finalizar/compartir con cola pendiente.
  feQueueFns.timingScanQueueSave([
    { id: 'qc', eventId: 77, bib: 12, code: '', scannedAt: new Date().toISOString() },
    { id: 'qd', eventId: 77, bib: 13, code: '', scannedAt: new Date().toISOString() },
    { id: 'qe', eventId: 999, bib: 1, code: '', scannedAt: new Date().toISOString() },
  ]);
  confirmAnswer = false;
  const confirmBefore = confirmMsgs.length;
  const proceedNo = feQueueFns.timingConfirmPendingScans('finalizas la carrera');
  check('frontend: finalizar con cola pendiente avisa cuántos faltan y respeta el No', proceedNo === false && confirmMsgs.length === confirmBefore + 1 && confirmMsgs[confirmMsgs.length - 1].includes('2 escaneos esperando señal'), confirmMsgs[confirmMsgs.length - 1]);
  confirmAnswer = true;
  check('frontend: compartir con cola pendiente avisa y respeta el Sí', feQueueFns.timingConfirmPendingScans('compartes por WhatsApp') === true && confirmMsgs[confirmMsgs.length - 1].includes('compartes por WhatsApp'));
  feQueueFns.timingScanQueueSave([]);
  const confirmBeforeEmpty = confirmMsgs.length;
  check('frontend: sin cola pendiente no pregunta nada', feQueueFns.timingConfirmPendingScans('finalizas la carrera') === true && confirmMsgs.length === confirmBeforeEmpty);
  check('frontend: finalizar y compartir preguntan por la cola antes de seguir', appJs.includes("timingConfirmPendingScans('finalizas la carrera')") && appJs.includes("timingConfirmPendingScans('compartes por WhatsApp')"));

  // Reintentos: evento online + periódico en la pestaña de escaneo.
  feQueueFns.timingScanQueueSave([{ id: 'qf', eventId: 77, bib: 14, code: '', scannedAt: new Date().toISOString() }]);
  apiBehavior = async () => ({ bib: 14, name: 'Corredor 14', category: '30-39', finishTime: '00:28:00', position: 5, totalScanned: 5 });
  feQueueFns.timingStartScanQueueSync();
  check('frontend: se arma el reintento al volver la conexión (online) y el periódico de 15 s', onlineHandlers.length === 1 && intervalMs === 15000 && typeof intervalCb === 'function');
  await new Promise(resolve => setTimeout(resolve, 20));
  check('frontend: al abrir/arrancar se intenta subir la cola guardada', feQueueFns.timingScanQueueCount() === 0);
  feQueueFns.timingScanQueueSave([{ id: 'qg', eventId: 77, bib: 14, code: '', scannedAt: new Date().toISOString() }]);
  onlineHandlers[0]();
  await new Promise(resolve => setTimeout(resolve, 20));
  check('frontend: el evento online dispara la subida de la cola', feQueueFns.timingScanQueueCount() === 0);
  feQueueFns.timingStopScanQueueSync();
  check('frontend: la cámara crea el audio con el gesto y la cola vive en localStorage', appJs.includes('timingEnsureScanAudio();\n  timingStartScanQueueSync();') && appJs.includes("localStorage.getItem('onlyclick_timing_scan_queue_v1')") && appJs.includes("window.addEventListener('online'"));
  check('frontend: abrir el evento intenta subir la cola', appJs.includes('renderTimingDetail();\n    // Al abrir el evento se intenta subir'));

  for (const name of Object.keys(savedGlobals)) {
    if (savedGlobals[name]) Object.defineProperty(global, name, savedGlobals[name]);
    else delete global[name];
  }
  delete global.$; delete global.esc; delete global.api; delete global.refreshTimingScanList;
  delete global.timingCurrentId; delete global.timingTab; delete global.timingCurrent;
  delete global.timingAudioCtx; delete global.timingScanQueueSyncing; delete global.timingScanQueueTimer;
  delete global.timingScanQueueOnlineHook; delete global.timingScanQueueNotice;
  for (const fnName of Object.keys(feQueueFns)) delete global[fnName];


  // ---- 17) DNF al terminar: registrados que no cruzaron ----
  section = 'DNF al terminar';
  const dnfEvent = { categories: ['15-19', '20-29', '30-39', 'CICE'], startedAt: '2026-12-20T16:30:00.000Z', finishedAt: '2026-12-20T17:30:00.000Z' };
  const dnfRunners = [
    { id: 1, bib: 1, name: 'Ana', gender: 'F', age: 17, category: '15-19', phone: '6460000001' },
    { id: 2, bib: 2, name: 'Beto', gender: 'V', age: 18, category: '15-19', phone: '6460000002' },
    { id: 3, bib: 3, name: 'Carmen', gender: 'F', age: 25, category: '20-29', phone: '6460000003' },
    { id: 4, bib: 4, name: 'David', gender: 'V', age: 19, category: '15-19', phone: '6460000004' },
    { id: 5, bib: 5, name: 'Elena', gender: 'F', age: 16, category: '15-19', phone: '6460000005' },
    { id: 6, bib: 6, name: '', gender: 'V', age: 18, category: '15-19', phone: '' },
    { id: 7, bib: 7, name: '   ', gender: 'F', age: 24, category: '20-29', phone: '' },
    { id: 8, bib: 8, name: 'Fabio', gender: 'V', age: 34, category: '30-39', phone: '' },
    { id: 9, bib: 9, name: 'Gabriela', gender: 'F', age: 41, category: 'CICE', phone: '' },
    { id: 10, bib: 10, name: 'Hugo', gender: 'V', age: 12, category: '', phone: '' },
    { id: 11, bib: 11, name: 'Irene', gender: 'F', age: 22, category: '20-29', phone: '' },
  ];
  const dnfScans = [
    { id: 1, bib: 1, finishTimeMs: 120000, scannedAt: '2026-12-20T16:32:00.000Z' },
    { id: 2, bib: 2, finishTimeMs: 60000, scannedAt: '2026-12-20T16:31:00.000Z' },
  ];
  const dnfRows = H.computeTimingResults(dnfEvent, dnfRunners, dnfScans);
  check('terminada: primero los que cruzaron y luego DNF agrupados por categoría/rama/nombre', dnfRows.map(r => r.bib).join(',') === '2,1,5,4,3,11,8,9,10', dnfRows.map(r => [r.bib, r.category, r.gender, r.dnf]));
  check('dorsales vacíos o con solo espacios no salen como DNF', !dnfRows.some(r => r.bib === 6 || r.bib === 7), dnfRows.map(r => r.bib));
  const dnfOnly = dnfRows.filter(r => r.dnf);
  check('DNF sin tiempo, hora ni lugares y marcados DNF', dnfOnly.length === 7 && dnfOnly.every(r => r.finishTime === 'DNF' && r.finishTimeMs === null && r.scannedAt === null && r.position === null && r.categoryPosition === null && r.categoryGenderPosition === null && r.shirt === false && r.scanId === null), dnfOnly);
  check('DNF no mueve lugares de los que cruzaron (ambos generales de su rama)', dnfRows[0].position === 1 && dnfRows[0].generalWinner === true && dnfRows[0].categoryPosition === null && dnfRows[1].position === 2 && dnfRows[1].generalWinner === true && dnfRows[1].categoryPosition === null && dnfRows[1].categoryGenderPosition === null, dnfRows.slice(0, 2));
  const liveRows = H.computeTimingResults({ ...dnfEvent, finishedAt: null }, dnfRunners, dnfScans);
  check('en curso no salen DNF (todavía pueden llegar)', liveRows.map(r => r.bib).join(',') === '2,1' && !liveRows.some(r => r.dnf), liveRows);
  const manyFinishers = Array.from({ length: 102 }, (_, i) => ({ id: i + 1, bib: i + 1, name: 'Corredor ' + (i + 1), gender: i % 2 ? 'F' : 'V', age: 30, category: '30-39', phone: '' }));
  const manyScans = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, bib: i + 1, finishTimeMs: (i + 1) * 1000, scannedAt: new Date(Date.parse('2026-12-20T16:30:00.000Z') + (i + 1) * 1000).toISOString() }));
  const shirtRows = H.computeTimingResults(dnfEvent, manyFinishers, manyScans);
  check('camisetas intactas con DNF: 100 sí, 101 no, DNF no', shirtRows[99].bib === 100 && shirtRows[99].shirt === true && shirtRows[100].bib === 101 && shirtRows[100].shirt === false && shirtRows[101].bib === 102 && shirtRows[101].dnf === true && shirtRows[101].shirt === false && shirtRows[101].position === null, shirtRows.slice(99));
  const shareWithDnf = H.buildTimingWhatsAppText(shareEv, shareRows.concat([
    { bib: 99, name: 'No Llegó Uno', category: '15-19', finishTimeMs: null, finishTime: 'DNF', dnf: true },
    { bib: 100, name: 'No Llegó Dos', category: '20-29', finishTimeMs: null, finishTime: 'DNF', dnf: true },
  ]), 450);
  check('WhatsApp terminado lleva conteo DNF sin listar nombres y conserva Cruzaron', shareWithDnf.includes('Cruzaron la meta: 5 de 450 corredores.') && shareWithDnf.includes('No cruzaron (DNF): 2.') && !shareWithDnf.includes('No Llegó Uno') && !shareWithDnf.includes('No Llegó Dos'), shareWithDnf);
  const shareLiveWithDnfRows = H.buildTimingWhatsAppText({ ...shareEv, finishedAt: null }, shareRows.concat([{ bib: 99, name: 'No Llegó Uno', category: '15-19', finishTimeMs: null, finishTime: 'DNF', dnf: true }]), 450);
  check('WhatsApp de avance no lleva conteo DNF', shareLiveWithDnfRows.includes('Carrera en curso (avance)') && !shareLiveWithDnfRows.includes('No cruzaron (DNF)'), shareLiveWithDnfRows);

  // Flujo completo: avance sin DNF → terminar con DNF → reabrir
  // sin DNF → escanear a una DNF → terminar otra vez.
  const dnfStartAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const evDnf = await callErr('timing-event-create', { name: 'Prueba DNF', eventDate: '2026-12-20', startAt: dnfStartAt }, 1);
  const evDnfId = evDnf.ok ? evDnf.result.data.event.id : 0;
  await callErr('timing-runners-generate', { eventId: evDnfId, count: 6 }, 1);
  await callErr('timing-runner-add', { eventId: evDnfId, bib: 1, name: 'Ana', gender: 'F', age: 17, category: '15-19' }, 1);
  await callErr('timing-runner-add', { eventId: evDnfId, bib: 2, name: 'Beto', gender: 'V', age: 18, category: '15-19' }, 1);
  await callErr('timing-runner-add', { eventId: evDnfId, bib: 3, name: 'Carmen', gender: 'F', age: 25, category: '20-29' }, 1);
  await callErr('timing-runner-add', { eventId: evDnfId, bib: 4, name: 'David', gender: 'V', age: 19, category: '15-19' }, 1);
  await callErr('timing-runner-add', { eventId: evDnfId, bib: 6, name: 'Elena', gender: 'F', age: 16, category: '15-19' }, 1);
  await callErr('timing-event-start', { eventId: evDnfId, useProgrammed: true }, 1);
  await callErr('timing-scan', { eventId: evDnfId, code: 'OC-T-2' }, 1);
  await callErr('timing-scan', { eventId: evDnfId, code: 'OC-T-1' }, 1);
  const dnfLiveResults = await callErr('timing-results', {}, 1, { eventId: evDnfId });
  check('flujo en curso: resultados solo con los que cruzaron, sin DNF', dnfLiveResults.ok && dnfLiveResults.result.data.results.map(r => r.bib).join(',') === '2,1' && dnfLiveResults.result.data.dnf === 0, dnfLiveResults.ok && dnfLiveResults.result.data.results);
  const dnfLiveShare = await callErr('timing-share', {}, 1, { eventId: evDnfId });
  check('flujo avance WhatsApp: 2 de 6 y sin conteo DNF', dnfLiveShare.ok && dnfLiveShare.result.data.text.includes('Cruzaron la meta: 2 de 6 corredores.') && !dnfLiveShare.result.data.text.includes('No cruzaron (DNF)'), dnfLiveShare.ok && dnfLiveShare.result.data.text);
  await callErr('timing-event-finish', { eventId: evDnfId, finished: true }, 1);
  const dnfFinishedResults = await callErr('timing-results', {}, 1, { eventId: evDnfId });
  check('flujo terminada: DNF al final por categoría y dorsal vacío 5 fuera', dnfFinishedResults.ok && dnfFinishedResults.result.data.results.map(r => r.bib).join(',') === '2,1,6,4,3' && dnfFinishedResults.result.data.dnf === 3 && dnfFinishedResults.result.data.scanned === 2, dnfFinishedResults.ok && dnfFinishedResults.result.data.results);
  const dnfFinishedShare = await callErr('timing-share', {}, 1, { eventId: evDnfId });
  check('flujo terminada WhatsApp: Cruzaron 2 de 6, DNF 3 y sin nombres DNF', dnfFinishedShare.ok && dnfFinishedShare.result.data.text.includes('Cruzaron la meta: 2 de 6 corredores.') && dnfFinishedShare.result.data.text.includes('No cruzaron (DNF): 3.') && !dnfFinishedShare.result.data.text.includes('Carmen') && !dnfFinishedShare.result.data.text.includes('David') && !dnfFinishedShare.result.data.text.includes('Elena'), dnfFinishedShare.ok && dnfFinishedShare.result.data.text);
  await callErr('timing-event-finish', { eventId: evDnfId, finished: false }, 1);
  const dnfReopenedResults = await callErr('timing-results', {}, 1, { eventId: evDnfId });
  check('al reabrir desaparecen los DNF', dnfReopenedResults.ok && dnfReopenedResults.result.data.results.map(r => r.bib).join(',') === '2,1' && dnfReopenedResults.result.data.dnf === 0, dnfReopenedResults.ok && dnfReopenedResults.result.data.results);
  const scanFormerDnf = await callErr('timing-scan', { eventId: evDnfId, code: 'OC-T-3' }, 1);
  check('una ex DNF escaneada tras reabrir entra normal como 2ª general femenil', scanFormerDnf.ok && scanFormerDnf.result.data.bib === 3 && scanFormerDnf.result.data.position === 3 && scanFormerDnf.result.data.genderPosition === 2 && scanFormerDnf.result.data.generalWinner === true && scanFormerDnf.result.data.categoryPosition === null, scanFormerDnf.ok && scanFormerDnf.result.data);
  await callErr('timing-event-finish', { eventId: evDnfId, finished: true }, 1);
  const dnfFinalResults = await callErr('timing-results', {}, 1, { eventId: evDnfId });
  check('al terminar otra vez quedan solo los DNF restantes', dnfFinalResults.ok && dnfFinalResults.result.data.results.map(r => r.bib).join(',') === '2,1,3,6,4' && dnfFinalResults.result.data.dnf === 2 && dnfFinalResults.result.data.results[2].dnf === false, dnfFinalResults.ok && dnfFinalResults.result.data.results);

  // Frontend: tabla agrupada, últimas llegadas sin DNF y CSV real.
  const feResultsHtml = extractFn(appJs, 'timingResultsHtml');
  const feRecentHtml = extractFn(appJs, 'timingRecentHtml');
  const feDownloadCsv = extractFnAsync(appJs, 'downloadTimingCsv');
  check('las funciones de resultados/CSV existen en app.js', typeof feResultsHtml === 'function' && typeof feRecentHtml === 'function' && typeof feDownloadCsv === 'function');
  global.esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const feRows = [
    { scanId: 1, bib: 2, name: 'Beto', gender: 'V', category: '15-19', finishTime: '00:24:00', scannedAt: '2026-12-20T16:54:00.000Z', position: 1, genderPosition: 1, generalWinner: true, categoryPosition: null, categoryGenderPosition: null, shirt: true, dnf: false },
    { scanId: null, bib: 6, name: 'Elena', gender: 'F', category: '15-19', finishTime: 'DNF', scannedAt: null, position: null, categoryPosition: null, categoryGenderPosition: null, shirt: false, dnf: true },
    { scanId: null, bib: 3, name: 'Carmen', gender: 'F', category: '20-29', finishTime: 'DNF', scannedAt: null, position: null, categoryPosition: null, categoryGenderPosition: null, shirt: false, dnf: true },
  ];
  const feHtml = feResultsHtml({ finishedAt: '2026-12-20T17:30:00.000Z' }, feRows);
  check('frontend: DNF agrupados por categoría después de los que cruzaron', feHtml.indexOf('Beto') < feHtml.indexOf('No cruzaron la meta (DNF) · 15-19') && feHtml.indexOf('No cruzaron la meta (DNF) · 15-19') < feHtml.indexOf('Elena') && feHtml.indexOf('Elena') < feHtml.indexOf('No cruzaron la meta (DNF) · 20-29') && feHtml.indexOf('No cruzaron la meta (DNF) · 20-29') < feHtml.indexOf('Carmen'), feHtml);
  check('frontend: fila DNF marcada, sin hora y sin botón Borrar', feHtml.includes('<strong>DNF</strong>') && (feHtml.match(/>Borrar<\/button>/g) || []).length === 1 && !feHtml.includes('timingDeleteScan(null)'), feHtml);
  global.timingCurrent = { results: feRows, runners: [
    { bib: 2, name: 'Beto', age: 18, phone: '6460000002' },
    { bib: 6, name: 'Elena', age: 16, phone: '6460000006' },
    { bib: 3, name: 'Carmen', age: 25, phone: '6460000003' },
  ] };
  const recentHtml = feRecentHtml();
  check('frontend: últimas llegadas no incluye DNF', recentHtml.includes('#2') && recentHtml.includes('Beto') && !recentHtml.includes('Elena') && !recentHtml.includes('DNF'), recentHtml);
  let csvParts = null;
  const RealBlob = global.Blob;
  const RealUrl = global.URL;
  const savedDocument = Object.getOwnPropertyDescriptor(global, 'document');
  global.Blob = class extends RealBlob { constructor(parts, opts) { super(parts, opts); csvParts = parts; } };
  global.URL = { createObjectURL: () => 'blob:dnf-test', revokeObjectURL: () => {} };
  Object.defineProperty(global, 'document', { configurable: true, writable: true, value: {
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
  } });
  global.api = async () => ({ results: feRows });
  global.timingCurrentId = evDnfId;
  global.alert = () => {};
  await feDownloadCsv();
  const csvText = csvParts ? String(csvParts[0]) : '';
  const csvLines = csvText.replace(/^\ufeff/, '').split('\r\n');
  check('CSV: encabezado y filas en orden, DNF al final con DNF en tiempo', csvLines.length === 4 && csvLines[1].includes('"Beto"') && csvLines[2].includes('"Elena"') && csvLines[3].includes('"Carmen"') && csvLines[2].endsWith('"DNF",""') && csvLines[3].endsWith('"DNF",""'), csvLines);
  check('CSV: DNF sin lugares ni camiseta, con edad y teléfono', csvLines[2].startsWith('"","","","No","6","Elena","F","16","15-19","6460000006","DNF",""'), csvLines[2]);
  global.Blob = RealBlob;
  global.URL = RealUrl;
  if (savedDocument) Object.defineProperty(global, 'document', savedDocument); else delete global.document;
  delete global.esc; delete global.timingCurrent; delete global.api; delete global.timingCurrentId; delete global.alert;
  check('frontend: el encabezado no cuenta DNF como llegadas', appJs.includes('results.filter(r => !r.dnf).length') && appJs.includes("dnfCount ? ' · ' + dnfCount + ' DNF'"));


  // ---- 18) Ganadores generales separados de categoría ----
  section = 'ganadores generales separados';
  const genEvent = { name: 'Prueba generales', eventDate: '2026-12-20', categories: ['Discapacidad', '20-29', '30-39', '40-49', 'CICE'], startedAt: '2026-12-20T16:30:00.000Z', finishedAt: '2026-12-20T17:30:00.000Z' };
  const genData = [
    // bib, nombre, sexo, categoría (orden de llegada)
    [1, 'Varonil Uno', 'V', '30-39'],
    [2, 'Femenil Una', 'F', '30-39'],
    [3, 'Varonil Dos CICE', 'V', 'CICE'],
    [4, 'Femenil Dos Discapacidad', 'F', 'Discapacidad'],
    [5, 'Varonil Tres', 'V', '20-29'],
    [6, 'Femenil Tres', 'F', '20-29'],
    [7, 'Varonil Cuatro', 'V', '30-39'],
    [8, 'Femenil Cuatro', 'F', '40-49'],
    [9, 'Varonil Cinco', 'V', '30-39'],
    [10, 'Femenil Cinco', 'F', '40-49'],
    [11, 'Varonil Seis CICE', 'V', 'CICE'],
    [12, 'Femenil Seis CICE', 'F', 'CICE'],
    [13, 'Varonil Siete Discapacidad', 'V', 'Discapacidad'],
    [14, 'Femenil Siete Discapacidad', 'F', 'Discapacidad'],
    [15, 'Sin Sexo Registrado', '', '30-39'],
    [16, 'Femenil Ocho', 'F', '20-29'],
    [17, 'Varonil Ocho', 'V', '20-29'],
    [18, 'No Cruzó', 'F', '30-39'],
    [19, '', 'V', '30-39'],
  ];
  const genRunners = genData.map(([bib, name, gender, category]) => ({ id: bib, bib, name, gender, age: 35, category, phone: '' }));
  const genScans = genData.slice(0, 17).map(([bib], i) => ({ id: bib, bib, finishTimeMs: (i + 1) * 60000, scannedAt: new Date(Date.parse('2026-12-20T16:30:00.000Z') + (i + 1) * 60000).toISOString() }));
  const genRows = H.computeTimingResults(genEvent, genRunners, genScans);
  const genByBib = new Map(genRows.map(r => [r.bib, r]));
  check('top 3 varonil y top 3 femenil son ganadores generales sin lugar de categoría',
    [1, 3, 5].every((bib, i) => genByBib.get(bib).genderPosition === i + 1 && genByBib.get(bib).generalWinner === true && genByBib.get(bib).categoryPosition === null && genByBib.get(bib).categoryGenderPosition === null)
    && [2, 4, 6].every((bib, i) => genByBib.get(bib).genderPosition === i + 1 && genByBib.get(bib).generalWinner === true && genByBib.get(bib).categoryPosition === null && genByBib.get(bib).categoryGenderPosition === null),
    genRows.slice(0, 6));
  check('el 4º varonil queda 1º de su categoría y categoría/rama', genByBib.get(7).genderPosition === 4 && genByBib.get(7).generalWinner === false && genByBib.get(7).categoryPosition === 1 && genByBib.get(7).categoryGenderPosition === 1, genByBib.get(7));
  check('la 4ª femenil queda 1ª de su categoría y categoría/rama', genByBib.get(8).genderPosition === 4 && genByBib.get(8).generalWinner === false && genByBib.get(8).categoryPosition === 1 && genByBib.get(8).categoryGenderPosition === 1, genByBib.get(8));
  check('los siguientes de categoría cuentan ya sin generales (30-39 y 40-49)', genByBib.get(9).categoryPosition === 2 && genByBib.get(9).categoryGenderPosition === 2 && genByBib.get(10).categoryPosition === 2 && genByBib.get(10).categoryGenderPosition === 2, [genByBib.get(9), genByBib.get(10)]);
  check('CICE igual: el general CICE sale y el siguiente CICE es 1º de categoría', genByBib.get(3).generalWinner === true && genByBib.get(11).categoryPosition === 1 && genByBib.get(11).categoryGenderPosition === 1 && genByBib.get(12).categoryPosition === 2 && genByBib.get(12).categoryGenderPosition === 1, [genByBib.get(3), genByBib.get(11), genByBib.get(12)]);
  check('Discapacidad igual: la general sale y los siguientes cuentan desde 1', genByBib.get(4).generalWinner === true && genByBib.get(13).categoryPosition === 1 && genByBib.get(13).categoryGenderPosition === 1 && genByBib.get(14).categoryPosition === 2 && genByBib.get(14).categoryGenderPosition === 1, [genByBib.get(4), genByBib.get(13), genByBib.get(14)]);
  check('sin sexo: no entra al top 3 de rama y su categoría cuenta normal', genByBib.get(15).genderPosition === null && genByBib.get(15).generalWinner === false && genByBib.get(15).categoryPosition === 3 && genByBib.get(15).categoryGenderPosition === null, genByBib.get(15));
  check('20-29 sin generales: 4ª femenil y 4º varonil de la rama pelean la categoría desde 1', genByBib.get(16).categoryPosition === 1 && genByBib.get(16).categoryGenderPosition === 1 && genByBib.get(17).categoryPosition === 2 && genByBib.get(17).categoryGenderPosition === 1, [genByBib.get(16), genByBib.get(17)]);
  check('camisetas y DNF intactos con generales separados', genRows.slice(0, 17).every(r => r.shirt === true) && genByBib.get(18).dnf === true && genByBib.get(18).shirt === false && genByBib.get(18).generalWinner === false && !genByBib.has(19), genRows.slice(16));
  const genShare = H.buildTimingWhatsAppText(genEvent, genRows, genRunners.length);
  const occurrences = (txt, needle) => txt.split(needle).length - 1;
  check('WhatsApp: podio general varonil separado', genShare.includes('🥇 Podio general varonil:\n1. Varonil Uno (#1)') && genShare.includes('2. Varonil Dos CICE (#3)') && genShare.includes('3. Varonil Tres (#5)'), genShare);
  check('WhatsApp: podio general femenil separado', genShare.includes('🥇 Podio general femenil:\n1. Femenil Una (#2)') && genShare.includes('2. Femenil Dos Discapacidad (#4)') && genShare.includes('3. Femenil Tres (#6)'), genShare);
  check('WhatsApp: ningún ganador general aparece en podio de categoría', [1, 2, 3, 4, 5, 6].every(bib => occurrences(genShare, genByBib.get(bib).name) === 1), genShare);
  check('WhatsApp: podios de categoría/rama empiezan con el 4º de cada rama', genShare.includes('📋 30-39 varonil:\n1. Varonil Cuatro (#7)') && genShare.includes('📋 40-49 femenil:\n1. Femenil Cuatro (#8)') && genShare.includes('📋 CICE varonil:\n1. Varonil Seis CICE (#11)') && genShare.includes('📋 Discapacidad femenil:\n1. Femenil Siete Discapacidad (#14)'), genShare);
  check('WhatsApp terminado conserva cruzaron y DNF', genShare.includes('Cruzaron la meta: 17 de 19 corredores.') && genShare.includes('No cruzaron (DNF): 1.'), genShare);
  const genShareLive = H.buildTimingWhatsAppText({ ...genEvent, finishedAt: null }, H.computeTimingResults({ ...genEvent, finishedAt: null }, genRunners, genScans), genRunners.length);
  check('WhatsApp avance: mismos podios separados y sin conteo DNF', genShareLive.includes('Carrera en curso (avance)') && genShareLive.includes('🥇 Podio general varonil:') && genShareLive.includes('🥇 Podio general femenil:') && genShareLive.includes('📋 30-39 varonil:\n1. Varonil Cuatro (#7)') && !genShareLive.includes('No cruzaron (DNF)'), genShareLive);

  // Frontend real: tarjeta al escanear, tabla y CSV marcan General.
  const feShowScanResult = extractFn(appJs, 'timingShowScanResult');
  check('la función de tarjeta de escaneo existe en app.js', typeof feShowScanResult === 'function');
  global.esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const scanBox = { innerHTML: '' };
  const scanStatus = { textContent: 'x' };
  global.$ = sel => sel === '#tmScanResult' ? scanBox : scanStatus;
  feShowScanResult({ bib: 1, name: 'Varonil Uno', gender: 'V', category: '30-39', finishTime: '00:20:00', position: 1, genderPosition: 1, generalWinner: true, categoryPosition: null, categoryGenderPosition: null, shirt: true, totalScanned: 1 });
  check('tarjeta al escanear: ganador general muestra General y no lugar de categoría', scanBox.innerHTML.includes('🏆 General varonil 1') && scanBox.innerHTML.includes('Categoría: General') && !scanBox.innerHTML.includes('Lugar 30-39'), scanBox.innerHTML);
  feShowScanResult({ bib: 7, name: 'Varonil Cuatro', gender: 'V', category: '30-39', finishTime: '00:26:00', position: 7, genderPosition: 4, generalWinner: false, categoryPosition: 1, categoryGenderPosition: 1, shirt: true, totalScanned: 7 });
  check('tarjeta al escanear: el 4º de rama muestra lugar 1 de categoría', scanBox.innerHTML.includes('Lugar 30-39: 1') && scanBox.innerHTML.includes('Lugar 30-39 V: 1') && !scanBox.innerHTML.includes('Categoría: General'), scanBox.innerHTML);
  const genHtml = feResultsHtml(genEvent, genRows);
  check('tabla de resultados: generales marcados General y 4º con lugar 1', genHtml.includes('<td>General</td><td>General</td>') && genHtml.includes('Varonil Cuatro') && genHtml.includes('Los 3 primeros de cada rama son generales'), genHtml.slice(0, 1200));
  let genCsvParts = null;
  const RealBlob2 = global.Blob;
  const RealUrl2 = global.URL;
  const savedDocument2 = Object.getOwnPropertyDescriptor(global, 'document');
  global.Blob = class extends RealBlob2 { constructor(parts, opts) { super(parts, opts); genCsvParts = parts; } };
  global.URL = { createObjectURL: () => 'blob:generales-test', revokeObjectURL: () => {} };
  Object.defineProperty(global, 'document', { configurable: true, writable: true, value: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } } });
  global.api = async () => ({ results: genRows });
  global.timingCurrent = { results: genRows, runners: genRunners };
  global.timingCurrentId = 999;
  global.alert = () => {};
  await feDownloadCsv();
  const genCsvLines = (genCsvParts ? String(genCsvParts[0]) : '').replace(/^\ufeff/, '').split('\r\n');
  const csvLineFor = bib => genCsvLines.find(line => line.includes(',"' + bib + '",')) || '';
  check('CSV: ganador general lleva General en lugares de categoría', csvLineFor(1).startsWith('"1","General","General","Sí","1","Varonil Uno"'), csvLineFor(1));
  check('CSV: 4º de rama lleva lugar 1 de categoría y categoría/rama', csvLineFor(7).startsWith('"7","1","1","Sí","7","Varonil Cuatro"'), csvLineFor(7));
  check('CSV: DNF sigue al final sin lugares', genCsvLines[genCsvLines.length - 1].includes('"No Cruzó"') && genCsvLines[genCsvLines.length - 1].endsWith('"DNF",""'), genCsvLines[genCsvLines.length - 1]);
  global.Blob = RealBlob2;
  global.URL = RealUrl2;
  if (savedDocument2) Object.defineProperty(global, 'document', savedDocument2); else delete global.document;
  delete global.$; delete global.esc; delete global.api; delete global.timingCurrent; delete global.timingCurrentId; delete global.alert;

  // ---- 19) Consulta pública de tiempos por dorsal ----
  section = 'consulta pública de tiempos';
  seedDb(baseDb());
  const pubEv = (await call('timing-event-create', { name: 'Carrera Consulta Pública', eventDate: '2026-12-20', distance: '6 km' }, 1)).data.event;
  check('evento nuevo nace con consulta pública apagada', pubEv.publicLookup === false, pubEv);
  let pubList = (await call('timing-public-events', {}, null)).data.events;
  check('apagado: no aparece en la lista pública (sin sesión)', !pubList.some(e => e.id === pubEv.id), pubList);
  let pubErr = await callErr('timing-public-result', {}, null, { eventId: pubEv.id, bib: 1 });
  check('apagado: la consulta responde 404 sin filtrar el evento', pubErr.ok === false && pubErr.status === 404, pubErr);
  pubErr = await callErr('timing-event-update', { eventId: pubEv.id, publicLookup: true }, 2);
  check('atleta no puede encender la consulta pública (403)', pubErr.ok === false && pubErr.status === 403, pubErr);
  pubErr = await callErr('timing-event-update', { eventId: pubEv.id, publicLookup: true }, null);
  check('sin sesión no se puede encender la consulta pública (401)', pubErr.ok === false && pubErr.status === 401, pubErr);
  // Corredores: 4 varonil 30-39 (el 4º gana la categoría), 1
  // femenil, uno sin cruzar y un dorsal vacío. Con teléfono para
  // probar que nunca sale.
  const pubRunners = [
    [1, 'Primero Varonil', 'V', 35, '30-39', '6461111111'],
    [2, 'Segundo Varonil', 'V', 36, '30-39', '6462222222'],
    [3, 'Tercero Varonil', 'V', 37, '30-39', '6463333333'],
    [4, 'Cuarto Varonil', 'V', 38, '30-39', '6464444444'],
    [5, 'Primera Femenil', 'F', 33, '30-39', '6465555555'],
    [6, 'Todavía No Cruza', 'F', 34, '30-39', '6466666666'],
    [7, '', 'V', null, '', ''],
  ];
  for (const [bib, name, gender, age, category, phone] of pubRunners) {
    await call('timing-runner-add', { eventId: pubEv.id, bib, name, gender, age, category, phone }, 1);
  }
  await call('timing-event-start', { eventId: pubEv.id }, 1);
  const pubStart = Date.now();
  const pubScanAt = min => new Date(pubStart + min * 60000).toISOString();
  // scannedAt futuro >2 min se ajusta a ahora en el servidor; para
  // tiempos distintos se siembran los escaneos directo en la base
  // local (mismo patrón que computeTimingResults arriba).
  const pubDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  pubDb.timingScans = [1, 2, 3, 4, 5].map((bib, i) => ({ id: bib, eventId: pubEv.id, runnerId: bib, bib, finishTimeMs: (20 + i) * 60000, scannedAt: pubScanAt(20 + i), scannedBy: 1, createdAt: pubScanAt(20 + i) }));
  pubDb.seq.timingScan = 6;
  seedDb(pubDb);
  const pubOn = (await call('timing-event-update', { eventId: pubEv.id, publicLookup: true }, 1)).data.event;
  check('el dueño enciende la consulta pública', pubOn.publicLookup === true, pubOn);
  pubList = (await call('timing-public-events', {}, null)).data.events;
  const pubCard = pubList.find(e => e.id === pubEv.id);
  check('encendido: aparece en la lista pública con nombre, fecha y estado en curso', !!pubCard && pubCard.name === 'Carrera Consulta Pública' && pubCard.eventDate === '2026-12-20' && pubCard.state === 'En curso', pubList);
  const pubWin = (await call('timing-public-result', {}, null, { eventId: pubEv.id, bib: 1 })).data;
  check('ganador general: tarjeta con tiempo, lugar general 1 y generalWinner, sin lugar de categoría', pubWin.found === true && pubWin.hasTime === true && pubWin.name === 'Primero Varonil' && pubWin.finishTime === '00:20:00' && pubWin.position === 1 && pubWin.genderPosition === 1 && pubWin.generalWinner === true && pubWin.categoryPosition === null && pubWin.shirt === true && pubWin.branch === 'Varonil', pubWin);
  const pubFourth = (await call('timing-public-result', {}, null, { eventId: pubEv.id, bib: 4 })).data;
  check('4º varonil: lugar 1 de categoría y categoría/rama en curso', pubFourth.hasTime === true && pubFourth.position === 4 && pubFourth.generalWinner === false && pubFourth.categoryPosition === 1 && pubFourth.categoryGenderPosition === 1, pubFourth);
  const pubFem = (await call('timing-public-result', {}, null, { eventId: pubEv.id, bib: 5 })).data;
  check('primera femenil: general femenil 1 con camiseta', pubFem.branch === 'Femenil' && pubFem.genderPosition === 1 && pubFem.generalWinner === true && pubFem.shirt === true, pubFem);
  check('nunca sale el teléfono ni la edad en la respuesta pública', ![pubWin, pubFourth, pubFem].some(d => 'phone' in d || 'age' in d || JSON.stringify(d).includes('646')), [pubWin, pubFourth, pubFem]);
  const pubNoTime = (await call('timing-public-result', {}, null, { eventId: pubEv.id, bib: 6 })).data;
  check('sin cruzar: mensaje claro de sin tiempo, sin DNF', pubNoTime.found === true && pubNoTime.hasTime === false && /Todavía no hay tiempo registrado/.test(pubNoTime.message) && !JSON.stringify(pubNoTime).includes('DNF'), pubNoTime);
  const pubMissing = (await call('timing-public-result', {}, null, { eventId: pubEv.id, bib: 999 })).data;
  const pubEmpty = (await call('timing-public-result', {}, null, { eventId: pubEv.id, bib: 7 })).data;
  check('inexistente y sin nombre: mismo mensaje sin filtrar datos', pubMissing.found === false && pubEmpty.found === false && pubMissing.message === pubEmpty.message && !('name' in pubMissing) && !('name' in pubEmpty), [pubMissing, pubEmpty]);
  pubErr = await callErr('timing-public-result', {}, null, { eventId: pubEv.id, bib: 'abc' });
  check('dorsal no numérico → 400', pubErr.ok === false && pubErr.status === 400, pubErr);
  pubErr = await callErr('timing-public-result', {}, null, { eventId: 999999, bib: 1 });
  check('evento inexistente → 404 igual que apagado', pubErr.ok === false && pubErr.status === 404, pubErr);
  const pubOff = (await call('timing-event-update', { eventId: pubEv.id, publicLookup: false }, 1)).data.event;
  pubList = (await call('timing-public-events', {}, null)).data.events;
  pubErr = await callErr('timing-public-result', {}, null, { eventId: pubEv.id, bib: 1 });
  check('al apagarla deja de aparecer y de responder', pubOff.publicLookup === false && !pubList.some(e => e.id === pubEv.id) && pubErr.ok === false && pubErr.status === 404, [pubOff, pubList, pubErr]);
  // Frontend real: interruptor en el detalle y tarjeta pública.
  check('frontend: interruptor Consulta pública de tiempos en el detalle', appJs.includes('Consulta pública de tiempos') && appJs.includes('toggleTimingPublicLookup') && appJs.includes('onlyclick.com.mx/?tiempos=1'));
  check('frontend: ?tiempos=1 abre la página pública sin cuenta', appJs.includes("get('tiempos')") && appJs.includes("showView('tiempos')") && appJs.includes('/api/timing-public-events') && appJs.includes('/api/timing-public-result'));
  const fePubCard = extractFn(appJs, 'publicTimingCardHtml');
  global.esc = s => String(s == null ? '' : s).replace(/[&<>\"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;' }[c]));
  const feWinHtml = fePubCard(pubWin);
  check('tarjeta pública: ganador general se ve como General con camiseta', feWinHtml.includes('Primero Varonil') && feWinHtml.includes('00:20:00') && feWinHtml.includes('General varonil 1') && feWinHtml.includes('Te tocó camiseta'), feWinHtml);
  const feFourthHtml = fePubCard(pubFourth);
  check('tarjeta pública: 4º de rama ve su lugar de categoría', feFourthHtml.includes('Lugar en tu categoría y rama: <strong>1</strong>') && !feFourthHtml.includes('General varonil'), feFourthHtml);
  check('tarjeta pública: sin tiempo e inexistente muestran su mensaje', fePubCard(pubNoTime).includes('Todavía no hay tiempo registrado') && fePubCard(pubMissing).includes('No encontramos ese dorsal'));
  delete global.esc;
  const pubIndexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('frontend: vista pública de tiempos en index.html', pubIndexHtml.includes('id="view-tiempos"') && pubIndexHtml.includes('Consulta tu tiempo') && pubIndexHtml.includes('id="ptBib"'));
  const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('server.js: rutas públicas en el mapa explícito (si no, 404 en vivo)', serverJs.includes("'timing-public-events': 'timing-public-events'") && serverJs.includes("'timing-public-result': 'timing-public-result'"));


  // ---- 20) Solicitud de cronometraje desde carreras (2026-12-11) ----
  section = 'solicitud cronometraje carreras';
  const reqDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  reqDb.users.push(
    { id: 3, name: 'Organizadora Uno', email: 'org1@test.mx', role: 'organizer', isOwner: false, approved: true, displayName: '', whatsapp: '6461234567' },
    { id: 4, name: 'Organizador Dos', email: 'org2@test.mx', role: 'organizer', isOwner: false, approved: true, displayName: '', whatsapp: '6467654321' },
  );
  seedDb(reqDb);
  const raceBody = { name: 'Carrera Con Crono', eventDate: '2027-01-17', location: 'Mexicali, B.C.', distances: [{ label: '15K', priceMxn: 350 }, { label: '30K', priceMxn: 450 }], timingQr: true };
  const raceReq = await callErr('race-create', raceBody, 3);
  check('organizador crea carrera con casilla de cronometraje → pendiente de presupuesto', raceReq.ok && raceReq.result.data.race.timingStatus === 'pendiente' && raceReq.result.data.race.timingEventId === null, raceReq);
  const reqRaceId = raceReq.ok ? raceReq.result.data.race.id : 0;
  let annDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  check('al dueño le llega notificación de la solicitud (campanita)', annDb.announcements.some(a => Number(a.userId) === 1 && /Solicitud de cronometraje QR: Carrera Con Crono/.test(a.title) && /pendiente de presupuesto/.test(a.body)), annDb.announcements.slice(-3));
  const reqList = await callErr('timing-requests', {}, 1);
  const pendRow = reqList.ok ? (reqList.result.data.pending || []).find(r => r.raceId === reqRaceId) : null;
  check('dueño ve la solicitud pendiente con organizador y su WhatsApp', !!pendRow && pendRow.organizerName === 'Organizadora' && pendRow.organizerWhatsapp === '6461234567' && pendRow.distances.join(',') === '15K,30K', reqList);
  const reqListOrg = await callErr('timing-requests', {}, 3);
  check('organizador no ve la lista de solicitudes → 403', !reqListOrg.ok && reqListOrg.status === 403, reqListOrg);
  const orgActivate = await callErr('timing-request-activate', { raceId: reqRaceId }, 3);
  check('organizador NO puede activar su cronometraje → 403', !orgActivate.ok && orgActivate.status === 403, orgActivate);
  const orgReject = await callErr('timing-request-reject', { raceId: reqRaceId }, 3);
  check('organizador NO puede rechazar → 403', !orgReject.ok && orgReject.status === 403, orgReject);
  const activated = await callErr('timing-request-activate', { raceId: reqRaceId }, 1);
  check('dueño activa: carrera queda activo con evento vinculado', activated.ok && activated.result.data.race.timingStatus === 'activo' && activated.result.data.race.timingEventId === activated.result.data.event.id, activated);
  check('evento creado con nombre/fecha/lugar/distancias de la carrera', activated.ok && activated.result.data.event.name === 'Carrera Con Crono' && activated.result.data.event.eventDate === '2027-01-17' && activated.result.data.event.location === 'Mexicali, B.C.' && activated.result.data.event.distance === '15K / 30K' && activated.result.data.event.organizer === 'Organizadora', activated.ok && activated.result.data.event);
  annDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  check('al organizador le llega aviso de activado', annDb.announcements.some(a => Number(a.userId) === 3 && /Cronometraje con QR activado/.test(a.title)), annDb.announcements.slice(-3));
  const eventsBefore = annDb.timingEvents.length;
  const activated2 = await callErr('timing-request-activate', { raceId: reqRaceId }, 1);
  const afterDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  check('activar de nuevo es idempotente (mismo evento, sin duplicar)', activated2.ok && activated2.result.data.event.id === activated.result.data.event.id && afterDb.timingEvents.length === eventsBefore, activated2);
  const orgRaces1 = await callErr('organizer-races', {}, 3);
  const orgRaceRow = orgRaces1.ok ? orgRaces1.result.data.races.find(r => r.id === reqRaceId) : null;
  check('organizador ve su carrera con cronometraje activado', !!orgRaceRow && orgRaceRow.timingStatus === 'activo' && orgRaceRow.timingEventId === activated.result.data.event.id, orgRaceRow);
  const uncheckActive = await callErr('race-update', { raceId: reqRaceId, timingQr: false }, 3);
  check('desmarcar la casilla NO apaga un cronometraje ya activo', uncheckActive.ok && uncheckActive.result.data.race.timingStatus === 'activo', uncheckActive);
  // Segunda carrera: pedir desde Editar, cancelar, volver a pedir, rechazo del dueño.
  const race2 = await callErr('race-create', { name: 'Carrera Sin Crono', eventDate: '2027-02-01', location: 'Ensenada, B.C.', distances: [{ label: '5K', priceMxn: 200 }] }, 3);
  const race2Id = race2.ok ? race2.result.data.race.id : 0;
  check('sin casilla nace sin solicitud (none)', race2.ok && race2.result.data.race.timingStatus === 'none', race2);
  const askEdit = await callErr('race-update', { raceId: race2Id, timingQr: true }, 3);
  check('marcar la casilla en Editar deja la solicitud pendiente', askEdit.ok && askEdit.result.data.race.timingStatus === 'pendiente', askEdit);
  const cancelEdit = await callErr('race-update', { raceId: race2Id, timingQr: false }, 3);
  check('desmarcar cancela la solicitud pendiente', cancelEdit.ok && cancelEdit.result.data.race.timingStatus === 'none', cancelEdit);
  await callErr('race-update', { raceId: race2Id, timingQr: true }, 3);
  const otherOrgEdit = await callErr('race-update', { raceId: race2Id, timingQr: false }, 4);
  check('otro organizador no puede tocar la carrera ajena → 403', !otherOrgEdit.ok && otherOrgEdit.status === 403, otherOrgEdit);
  const rejected = await callErr('timing-request-reject', { raceId: race2Id }, 1);
  check('dueño rechaza la solicitud → none', rejected.ok && rejected.result.data.race.timingStatus === 'none', rejected);
  const rejectAgain = await callErr('timing-request-reject', { raceId: race2Id }, 1);
  check('rechazar sin solicitud pendiente → 400', !rejectAgain.ok && rejectAgain.status === 400, rejectAgain);
  const activateNone = await callErr('timing-request-activate', { raceId: race2Id }, 1);
  check('activar sin solicitud pendiente → 400', !activateNone.ok && activateNone.status === 400, activateNone);
  // Frontend + rutas.
  check('frontend: casilla Cronometraje con QR al crear y al editar', appJs.includes('id="rcTiming"') && appJs.includes('reTiming-') && appJs.includes('timingQr'));
  check('frontend: texto pendiente de presupuesto con WhatsApp', appJs.includes('Cronometraje con QR: pendiente de presupuesto') && appJs.includes('Nos pondremos en contacto contigo por WhatsApp para cotizarlo'));
  check('frontend: texto activado en la carrera del organizador', appJs.includes('Cronometraje con QR: activado'));
  check('frontend: sección del dueño en carreras con Activar/Rechazar y wa.me', appJs.includes('timingRequestsHtml') && appJs.includes('data-timing-activate') && appJs.includes('data-timing-reject') && appJs.includes('https://wa.me/52') && appJs.includes('/api/timing-requests'));
  check('server.js: rutas de solicitud en el mapa explícito', serverJs.includes("'timing-requests': 'timing-requests'") && serverJs.includes("'timing-request-activate': 'timing-request-activate'") && serverJs.includes("'timing-request-reject': 'timing-request-reject'"));

  cleanup();
  console.log('\nCronometraje QR: ' + pass + ' pasaron, ' + fail + ' fallaron.');
  for (const [s, c] of Object.entries(sectionCounts)) console.log('  ' + s + ': ' + c.pass + '/' + (c.pass + c.fail));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); try { cleanup(); } catch (_) {} process.exit(1); });
