'use strict';
// Lógica de la app, independiente del transporte (Vercel o servidor local).
// Cada función recibe { store, body, query, tokenUser } y devuelve { status, data }.
// La búsqueda por dorsal usa los dorsales guardados en cada foto. Esos dorsales
// se leen automáticamente al subir (visión por IA con Gemini cuando hay llave,
// si no OCR local en el teléfono) y se pueden corregir o releer después.
const crypto = require('crypto');
const { getStore } = require('./store');
const { hashPassword, verifyPassword, signToken, verifyToken, signResetToken, verifyResetToken, publicUser } = require('./auth');
const { sendResetEmail, sendSaleEmail, sendEmail } = require('./mailer');
// Clip se usa por objeto de módulo (clip.getCheckout) y no desestructurado,
// para que los tests puedan cambiar el simulado a mitad de la corrida.
const clip = require('./clip');
// Push web igual: por objeto de módulo (push.sendPushToUser), para que
// los tests puedan simular el envío sin tocar handlers.js.
const push = require('./push');
// Rekognition igual: por objeto de módulo (rekognition.searchFacesByImage),
// para que los tests puedan cambiar el simulado sin tocar handlers.js.
const rekognition = require('./rekognition');
// QR del boleto (2026-12-09): generador puro JS vendido en el código
// (api/_lib/qr.js), sin librerías externas: el deploy no tiene package.json.
const { qrSvg } = require('./qr');

function err(status, message) { const e = new Error(message); e.status = status; return e; }
function normBib(b) { return String(b == null ? '' : b).trim(); }

// ---- Rate-limit básico (2026-12-28, auditoría: dinero/abuso) ----
// Ventana fija en memoria por instancia: en Vercel hay varias
// instancias, así que es un freno básico (no un candado perfecto),
// suficiente para cortar fuerza bruta y gasto de IA sin tabla nueva.
// La IP llega de server.js (x-forwarded-for); sin IP se usa 'local'.
const RL_BUCKETS = new Map();
function rateLimit(bucket, key, max, windowMs) {
  const now = Date.now();
  const k = bucket + '|' + String(key || 'local');
  let b = RL_BUCKETS.get(k);
  if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + windowMs }; RL_BUCKETS.set(k, b); }
  b.count++;
  if (RL_BUCKETS.size > 5000) { for (const [kk, vv] of RL_BUCKETS) if (now >= vv.resetAt) RL_BUCKETS.delete(kk); }
  if (b.count > max) throw err(429, 'Demasiados intentos seguidos. Espera unos minutos e inténtalo de nuevo.');
}
// Tope diario de llamadas IA de selfie (Gemini/Rekognition): por IP y
// global por instancia. Una búsqueda Fase 1 de 1,000 fotos son ~125
// llamadas; el tope por IP deja ~2 búsquedas grandes al día.
const FACE_AI_DAILY_PER_IP = 300;
const FACE_AI_DAILY_GLOBAL = 3000;
function faceAiDailyLimit(ip) {
  const day = new Date().toISOString().slice(0, 10);
  rateLimit('face-ai-ip', day + '|' + (ip || 'local'), FACE_AI_DAILY_PER_IP, 24 * 3600 * 1000);
  rateLimit('face-ai-global', day, FACE_AI_DAILY_GLOBAL, 24 * 3600 * 1000);
}

async function currentUser(store, token) {
  const id = verifyToken(token);
  if (!id) return null;
  return store.findUserById(id);
}
function requireUser(u) { if (!u) throw err(401, 'Inicia sesión para continuar.'); return u; }
function requirePhotographer(u) {
  requireUser(u);
  if (u.role !== 'photographer') throw err(403, 'Solo la cuenta de fotógrafo puede hacer eso.');
  // Fotógrafo nuevo pendiente: puede entrar, pero no crear eventos ni
  // vender hasta que Orlan lo apruebe. El dueño nunca está pendiente.
  if (!u.isOwner && u.approved === false) throw err(403, 'Tu cuenta de fotógrafo está pendiente de aprobación por Orlan.');
  return u;
}
function requireOwner(u) { requireUser(u); if (!u.isOwner) throw err(403, 'Solo el dueño de la página puede hacer eso.'); return u; }
// El fotógrafo dueño del evento, o Orlan (dueño de la página, ve todo).
function isEventOwner(user, ev) { return !!user && !!ev && (user.isOwner || ev.photographerId === user.id); }
// Álbum oculto: solo el dueño de la página lo ve. Para los demás el
// álbum no existe (404), sin revelar que está oculto. La columna
// is_hidden puede faltar (SQL sin correr o fila vieja): se trata como
// no oculto, nunca se rompe.
function isEventHiddenFor(user, ev) { return !!ev && !!ev.isHidden && !(user && user.isOwner); }
function assertEventVisible(user, ev) { if (isEventHiddenFor(user, ev)) throw err(404, 'Evento no encontrado.'); }

// ---- Eventos compartidos: nombre y precio POR FOTO ----
// El nombre que se muestra ("Foto de ...") es el display_name que el
// fotógrafo eligió (apodo o marca, ej. "Only Dust"); si no puso nada,
// sale su primer nombre. Nunca se inventa un nombre.
function displayNameFor(u) {
  if (!u) return '';
  const d = String(u.displayName || '').trim();
  if (d) return d;
  return String(u.name || '').trim().split(/\s+/)[0] || '';
}
// Dueño de UNA foto: quien la subió; en fotos viejas (sin
// photographer_id) es el creador del evento.
function photoOwnerId(p, ev) {
  if (p && p.photographerId != null) return Number(p.photographerId);
  return ev ? ev.photographerId : null;
}
// Precio de UNA foto en un evento de pago: el precio que SU fotógrafo
// puso al unirse al evento; si no hay fila (foto vieja o evento de un
// solo fotógrafo), el precio del evento.
async function photoPrice(store, p, ev) {
  const pid = photoOwnerId(p, ev);
  if (pid != null && ev) {
    const part = await store.getParticipant(ev.id, pid).catch(() => null);
    if (part && Number(part.priceMxn) >= 1 && Number(part.priceMxn) <= 5000) return Number(part.priceMxn);
  }
  return eventPrice(ev);
}
// ---- Paquete de fotos de una persona (Orlan, 2026-12-29) ----
// Cada fotógrafo pone SU precio de paquete por evento (misma fila de
// participante que el precio por foto). Sin precio (null) NO se ofrece
// paquete. Si el fotógrafo es el creador y no tiene fila, manda el
// precio de paquete del evento. Si hay fila, su null manda: quitó su
// paquete aunque el evento traiga uno viejo.
const PACKAGE_MIN_PHOTOS = 3; // mínimo de fotos de la persona para ofrecerlo
function validPackagePrice(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1 || n > 5000) return undefined; // inválido
  return Math.round(n * 100) / 100;
}
function packagePriceFrom(part, ev, photographerId) {
  if (part) return validPackagePrice(part.packagePriceMxn) || null;
  if (ev && photographerId != null && Number(ev.photographerId) === Number(photographerId)) return validPackagePrice(ev.packagePriceMxn) || null;
  return null;
}
async function packagePriceFor(store, ev, photographerId) {
  if (!ev || photographerId == null) return null;
  const part = await store.getParticipant(ev.id, photographerId).catch(() => null);
  return packagePriceFrom(part, ev, photographerId);
}
// ¿Puede este usuario ver/descargar esta foto gratis como fotógrafo?
// El dueño de la página sí; el fotógrafo DE LA FOTO sí; los demás
// fotógrafos son corredores como cualquier otro y deben comprar.
async function isPhotoOwner(user, p, ev) {
  if (!user) return false;
  if (user.isOwner) return true;
  return photoOwnerId(p, ev) === user.id;
}

// ---- Comisiones (decisión del dueño 2026-11-16) ----
// Todo el dinero cae en la cuenta de Clip de Orlan; él les paga a los
// fotógrafos. Por cada venta de $A: Clip se queda 4.06% (3.50% + 16% de
// IVA sobre la comisión), Orlan se queda el 10% DE LO QUE QUEDA, y el
// fotógrafo el resto.
// Todo en centavos enteros para que las tres partes sumen EXACTAMENTE $A.
// $20 -> Clip $0.81, Orlan $1.92, fotógrafo $17.27.
// $50 -> Clip $2.03, Orlan $4.80, fotógrafo $43.17.
// NOTA: en un carrito Clip cobra sobre el TOTAL del carrito, no por foto;
// el reparto por foto es una aproximación (diferencia de centavos) que el
// dueño aceptó. Las descargas gratis ($0) no generan comisión ni pago.
const CLIP_FEE_RATE = 0.0406;
// Cargo por pago en Oxxo/efectivo (Orlan, 2026-12-18): Clip cobra en
// efectivo una comisión FIJA extra ($4 + IVA) además del %, y la
// confirmación tarda hasta 48 h. El cliente que elige Oxxo paga $5
// más, con desglose visible antes de pagar; con tarjeta no cambia
// nada. El cargo NO entra al reparto del fotógrafo/organizador: se
// guarda baseAmount = monto sin cargo y el reparto se calcula sobre
// esa base (el extra queda para cubrir la comisión fija de Clip).
const OXXO_SURCHARGE_MXN = 5;
// Método elegido por el cliente en NUESTRA página: 'oxxo' (efectivo en
// tienda) o 'card' (default: clientes viejos sin el campo pagan con
// tarjeta, nunca efectivo sin cargo).
function normalizePaymentMethod(v) { return ['oxxo','cash','efectivo'].includes(String(v||'').trim().toLowerCase()) ? 'oxxo' : 'card'; }
function oxxoSurchargeFor(method) { return method === 'oxxo' ? OXXO_SURCHARGE_MXN : 0; }
const ORLAN_FEE_RATE = 0.10;
const PAYOUT_DUE_HOURS = 72;

// ---- Inscripciones a carreras (2026-11-29) ----
// Sin comisión de OnlyClick por ahora (Orlan 2026-11-29): la comisión
// de Clip (4.06%) la paga el ATLETA. Total = precio / (1 - 0.0406),
// redondeado a centavos; el organizador recibe el precio íntegro.
// $200 -> total $208.46, Clip $8.46, organizador $200.00.
function grossUpRegTotal(priceMxn) {
  const price = Math.round(Number(priceMxn || 0) * 100) / 100;
  const total = Math.round((price / (1 - CLIP_FEE_RATE)) * 100) / 100;
  return { price, total, clipFee: Math.round((total - price) * 100) / 100 };
}
// ---- Cuota de venta en sitio (2026-12-09, Orlan) ----
// El equipo de OnlyClick se traslada al evento a vender en la mesa.
// La cuota la paga el ORGANIZADOR a OnlyClick (Orlan la recibe íntegra):
// $800 MXN dentro de la ciudad, $1,500 MXN fuera de la ciudad pero
// dentro del estado (Baja California). La comisión de Clip la paga el
// organizador: el link lleva gross-up (total = cuota / 0.9594), como
// en las inscripciones. Sin la cuota pagada, la venta en sitio NO
// funciona aunque el interruptor esté prendido. La zona la elige el
// organizador; nunca se adivina desde el lugar de la carrera.
const ONSITE_FEE_ZONES = { city: 800, out_of_city: 1500 };
const ONSITE_FEE_ZONE_LABELS = { city: 'Dentro de la ciudad', out_of_city: 'Fuera de la ciudad, dentro del estado' };
function onsiteFeeAmountFor(zone) { return ONSITE_FEE_ZONES[String(zone || '').trim().toLowerCase()] || null; }
// ---- Precios por fecha / pronto pago (2026-12-08, Orlan) ----
// Cada distancia puede llevar opcionalmente earlyPriceMxn (precio de
// pronto pago) + earlyUntil ('YYYY-MM-DD', último día con ese precio).
// El precio EFECTIVO se decide en el SERVIDOR según la fecha actual en
// México (America/Tijuana): antes de la fecha límite se cobra el pronto
// pago; después, el precio normal. El cliente nunca decide el precio.
// Sin esos campos, todo sigue igual que hoy. Los campos viven dentro
// del JSON de distances (jsonb en Supabase): no hace falta migración.
function todayMexico() {
  try { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Tijuana' }); }
  catch (_) { return new Date().toISOString().slice(0, 10); }
}
function validEarlyDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim());
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
}
// Valida y normaliza el pronto pago de UNA distancia. Devuelve
// { earlyPriceMxn, earlyUntil } (nulls si no hay pronto pago). Si viene
// solo uno de los dos, el precio no es menor que el normal, o la fecha
// no es válida → 400.
function normalizeEarly(d, basePrice) {
  const rawPrice = d && d.earlyPriceMxn;
  const rawUntil = d && d.earlyUntil;
  const hasPrice = rawPrice !== undefined && rawPrice !== null && rawPrice !== '';
  const hasUntil = rawUntil !== undefined && rawUntil !== null && String(rawUntil).trim() !== '';
  if (!hasPrice && !hasUntil) return { earlyPriceMxn: null, earlyUntil: null };
  if (!hasPrice || !hasUntil) throw err(400, 'El pronto pago necesita precio Y fecha límite (o ninguno de los dos).');
  const early = Math.round(Number(rawPrice) * 100) / 100;
  if (!Number.isFinite(early) || early < 1 || early > 5000) throw err(400, 'El precio de pronto pago debe ser entre $1 y $5,000 MXN.');
  if (early >= basePrice) throw err(400, 'El precio de pronto pago debe ser menor que el precio normal ($' + basePrice + ').');
  const until = String(rawUntil).trim();
  if (!validEarlyDate(until)) throw err(400, 'La fecha límite del pronto pago no es válida (AAAA-MM-DD).');
  return { earlyPriceMxn: early, earlyUntil: until };
}
// Precio efectivo de una distancia hoy: { price, earlyActive }.
function effectiveDistancePrice(d, nowStr) {
  const base = Math.round(Number((d && d.priceMxn) || 0) * 100) / 100;
  const today = nowStr || todayMexico();
  if (d && d.earlyPriceMxn != null && d.earlyUntil && String(today) <= String(d.earlyUntil)) {
    return { price: Math.round(Number(d.earlyPriceMxn) * 100) / 100, earlyActive: true };
  }
  return { price: base, earlyActive: false };
}
// Distancia para el público: precio vigente + si hay pronto pago activo.
function publicDistance(d) {
  const eff = effectiveDistancePrice(d);
  return { label: d.label, priceMxn: Math.round(Number(d.priceMxn || 0) * 100) / 100, earlyPriceMxn: d.earlyPriceMxn != null ? Math.round(Number(d.earlyPriceMxn) * 100) / 100 : null, earlyUntil: d.earlyUntil || null, effectivePriceMxn: eff.price, earlyActive: eff.earlyActive, generalCategory: distanceIsGeneralCategory(d), categories: !distanceIsGeneralCategory(d) && Array.isArray(d.categories) && d.categories.length ? d.categories.map(c => ({ minAge: Number(c.minAge), maxAge: Number(c.maxAge) })) : null };
}
// Edad cumplida a la fecha de la carrera (ISO 'YYYY-MM-DD').
function ageAtDate(birthIso, atIso) {
  const b = new Date(String(birthIso || ''));
  const at = new Date(String(atIso || ''));
  if (!Number.isFinite(b.getTime()) || !Number.isFinite(at.getTime())) return null;
  let age = at.getFullYear() - b.getFullYear();
  const m = at.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && at.getDate() < b.getDate())) age--;
  return age;
}
// Categoría por edad y rama; deriva de fecha de nacimiento + género.
function raceCategory(birthIso, gender, raceDateIso) {
  const age = ageAtDate(birthIso, raceDateIso);
  const g = String(gender || '').toUpperCase();
  const rama = g === 'F' ? 'Femenil' : g === 'M' ? 'Varonil' : '';
  if (age == null || age < 0) return 'General';
  const band = age < 15 ? 'Infantil' : age <= 19 ? 'Juvenil' : age <= 29 ? 'Libre' : age <= 39 ? 'Máster' : age <= 49 ? 'Veteranos' : age <= 59 ? 'Veteranos Plus' : '60 y más';
  return rama ? rama + ' ' + band : band;
}
// ---- Categorías personalizadas por distancia (2026-12-09, Orlan) ----
// Las bandas fijas de arriba QUEDAN como base por defecto. El
// organizador puede, por distancia, cambiar los rangos de edad a su
// gusto (más o menos categorías) con el control "Modificar categorías".
// Cada distancia puede llevar opcionalmente `categories`: lista de
// rangos {minAge, maxAge}. La etiqueta se genera sola como "min-max"
// y la rama se antepone igual que en las bandas fijas ("Femenil 18-25").
// Si una distancia no trae categorías, se usan las bandas fijas. Las
// categorías viven dentro del JSON de distances (jsonb en Supabase):
// no hace falta migración. Si la edad no cae en ningún rango definido,
// se usan las bandas fijas como respaldo. Las inscripciones ya hechas
// conservan la categoría que se les calculó al inscribirse: editar las
// categorías NO recalcula inscripciones viejas.
const MAX_RACE_CATEGORIES = 10;
const DEFAULT_RACE_CATEGORY_RANGES = [[0, 14], [15, 19], [20, 29], [30, 39], [40, 49], [50, 59], [60, 99]];
// Valida y normaliza las categorías de UNA distancia. Devuelve null
// si no viene nada (no se toca), [] si viene lista vacía (quitar las
// personalizadas y volver a las fijas), o los rangos ordenados.
// minAge/maxAge enteros 0-99, minAge <= maxAge, sin traslaparse,
// máximo 10 por distancia; si algo falla → 400.
function normalizeCategories(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw err(400, 'Las categorías de la distancia no son válidas.');
  if (raw.length > MAX_RACE_CATEGORIES) throw err(400, 'Máximo ' + MAX_RACE_CATEGORIES + ' categorías por distancia.');
  const ranges = raw.map(c => {
    const min = Number(c && c.minAge);
    const max = Number(c && c.maxAge);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 99) throw err(400, 'Las edades de las categorías deben ser enteros entre 0 y 99.');
    if (min > max) throw err(400, 'La edad mínima no puede ser mayor que la máxima en una categoría.');
    return { minAge: min, maxAge: max };
  });
  ranges.sort((a, b) => a.minAge - b.minAge);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].minAge <= ranges[i - 1].maxAge) throw err(400, 'Las categorías no se pueden traslapar (' + ranges[i - 1].minAge + '-' + ranges[i - 1].maxAge + ' y ' + ranges[i].minAge + '-' + ranges[i].maxAge + ').');
  }
  return ranges;
}
// Categoría general (2026-12-27, Orlan, ej. 2.ª Carrera Quetzal):
// sin rangos de edad, una sola categoría "General" dividida por rama
// (Varonil General / Femenil General). Se guarda como
// generalCategory:true dentro del JSON de la distancia (sin migración)
// y manda sobre cualquier rango que trajera. Un único rango 0-99 (el
// arreglo que se usó en la Quetzal antes de existir esta opción) se
// trata como general al editar, para poder convertirla con el
// interruptor; las demás carreras con rangos quedan igual.
function distanceIsGeneralCategory(d) {
  return !!(d && d.generalCategory === true);
}
function distanceIsLegacyGeneralRange(d) {
  return !!(d && Array.isArray(d.categories) && d.categories.length === 1 && Number(d.categories[0].minAge) === 0 && Number(d.categories[0].maxAge) === 99);
}
// Categoría de UN corredor para UNA distancia: general si el
// organizador la prendió; si trae categorías personalizadas y la edad
// cae en un rango, usa ese rango; si no, las bandas fijas de siempre.
// Acepta la distancia completa o, como antes, solo su lista de rangos.
function categoryForDistance(birthIso, gender, raceDateIso, distOrCategories) {
  const g = String(gender || '').toUpperCase();
  const rama = g === 'F' ? 'Femenil' : g === 'M' ? 'Varonil' : '';
  if (distanceIsGeneralCategory(distOrCategories)) return rama ? rama + ' General' : 'General';
  const categories = Array.isArray(distOrCategories) ? distOrCategories : (distOrCategories && distOrCategories.categories);
  const age = ageAtDate(birthIso, raceDateIso);
  if (age == null || age < 0) return 'General';
  if (Array.isArray(categories) && categories.length) {
    const hit = categories.find(c => age >= Number(c.minAge) && age <= Number(c.maxAge));
    if (hit) {
      const label = Number(hit.minAge) + '-' + Number(hit.maxAge);
      return rama ? rama + ' ' + label : label;
    }
  }
  return raceCategory(birthIso, gender, raceDateIso);
}
// ¿Esta distancia agrupa resultados por categoría? Sí con rangos
// personalizados y también con categoría general (ahí el grupo es
// Varonil General / Femenil General, o sea por rama).
function distanceHasCustomCategories(d) {
  return distanceIsGeneralCategory(d) || !!(d && Array.isArray(d.categories) && d.categories.length);
}
// Siguiente dorsal: el mayor de los confirmados + 1, o el inicial.
function nextBib(race, confirmedRegs) {
  let n = (race && race.startBib != null ? Number(race.startBib) : 1) - 1;
  for (const r of (confirmedRegs || [])) if (r.bib != null && Number(r.bib) > n) n = Number(r.bib);
  return n + 1;
}
// Carrera oculta/borrador (2026-12-27, Orlan, ej. 2.ª Carrera Quetzal):
// no sale en el calendario público, no acepta inscripciones públicas y
// solo la ven el dueño y el organizador dueño de la carrera (panel y
// enlace directo, para mostrársela al organizador antes de publicar).
function raceIsHidden(race) { return !!(race && race.isHidden); }
function canSeeRace(user, race) {
  if (!raceIsHidden(race)) return true;
  return !!(user && (user.isOwner || Number(race.organizerId) === user.id));
}
function raceIsOpen(race, confirmedCount) {
  if (!race || raceIsHidden(race) || race.infoOnly || race.status !== 'open') return false; // informativa: sin inscripción en línea (2026-12-12)
  if (race.registrationDeadline) {
    const dl = new Date(String(race.registrationDeadline) + 'T23:59:59');
    if (Number.isFinite(dl.getTime()) && Date.now() > dl.getTime()) return false;
  }
  if (race.maxRunners != null && confirmedCount >= Number(race.maxRunners)) return false;
  return true;
}
function requireOrganizer(u) {
  requireUser(u);
  // El dueño también crea/gestiona carreras como organizador de las
  // suyas (2026-12-12, Orlan: ej. la CICE informativa), sin cambiar de
  // cuenta. organizerId queda = dueño; los organizadores siguen sin
  // poder tocar carreras ajenas (403 por organizerId en cada función).
  if (u.isOwner) return u;
  if (u.role !== 'organizer') throw err(403, 'Solo la cuenta de organizador puede hacer eso.');
  if (!u.isOwner && u.approved === false) throw err(403, 'Tu cuenta de organizador está pendiente de aprobación por OnlyClick.');
  return u;
}

// ---- Planes de fotógrafo (decidido por Orlan 2026-11-24) ----
// Gratis 15% sin mensualidad, tope 2,500 fotos/mes; Lite $299/mes 10%,
// tope 5,000; Pro $499/mes 7%, tope 12,000. `legado` es solo para Sandy
// (id 3) y Ricardo (id 95): 10% sin mensualidad, tope 2,500, mínimo $50;
// no se puede elegir (selectable: false), solo lo asigna la migración.
// El dueño (isOwner) está FUERA del sistema de planes: sin tope, exento
// del mínimo de $50, y sus propias fotos se reparten al 10% histórico.
const PLANS = {
  gratis: { id: 'gratis', label: 'Gratis', commissionRate: 0.15, monthlyFee: 0, uploadCap: 2500 },
  lite: { id: 'lite', label: 'Lite', commissionRate: 0.10, monthlyFee: 299, uploadCap: 5000 },
  pro: { id: 'pro', label: 'Pro', commissionRate: 0.07, monthlyFee: 499, uploadCap: 12000 },
  legado: { id: 'legado', label: 'Legado (10%)', commissionRate: 0.10, monthlyFee: 0, uploadCap: 2500, selectable: false },
};
const MIN_PHOTO_PRICE_MXN = 50;
const PLAN_GRACE_DAYS = 3;          // días de gracia tras vencer un plan pagado
const PLAN_MONTH_DAYS = 30;         // un "mes" de plan = 30 días naturales
const PLAN_PENDING_EXPIRY_DAYS = 3; // un pendiente de plan sin pagar vence a los 3 días
// Bloque extra de fotos (Orlan, 2026-12-13): $99 MXN por +1,000 fotos
// SOLO ese mes calendario, comprable por cualquier fotógrafo (también
// Gratis), varios bloques. Se guarda como fila plan_payments con
// plan='extra'; cuenta si paid_at cae en el mes actual (UTC, igual que
// el conteo de subidas). Al mes siguiente no se acumula.
const EXTRA_BLOCK_PHOTOS = 1000;
const EXTRA_BLOCK_PRICE_MXN = 99;

// Plan efectivo de un usuario en un instante (función pura, no escribe
// en BD). Plan desconocido o ausente → gratis. Dueño → fuera del
// sistema: tasa 0.10 para sus propias ventas, sin tope ni vencimiento.
// lite/pro: activo antes del vencimiento; en gracia (vencido hace menos
// de 3 días) conserva comisión y tope; pasado la gracia → gratis
// (status 'expired'). La baja a Gratis solo se PERSISTE en plan-status.
function effectivePlan(user, nowMs) {
  const now = Number(nowMs) || Date.now();
  const base = (planId) => {
    const p = PLANS[planId] || PLANS.gratis;
    return { plan: p.id, label: p.label, commissionRate: p.commissionRate, rate: p.commissionRate, monthlyFee: p.monthlyFee, uploadCap: p.uploadCap };
  };
  if (user && user.isOwner) {
    return { ...base('gratis'), commissionRate: ORLAN_FEE_RATE, rate: ORLAN_FEE_RATE, uploadCap: Infinity, status: 'owner', expiresAt: null, graceUntil: null };
  }
  const planId = (user && typeof user.plan === 'string' && PLANS[user.plan]) ? user.plan : 'gratis';
  if (planId === 'gratis' || planId === 'legado') {
    return { ...base(planId), status: 'active', expiresAt: null, graceUntil: null };
  }
  const expiresAt = user && user.planExpiresAt ? new Date(user.planExpiresAt).getTime() : NaN;
  if (!Number.isFinite(expiresAt)) return { ...base(planId), status: 'active', expiresAt: null, graceUntil: null };
  const graceUntilMs = expiresAt + PLAN_GRACE_DAYS * 24 * 3600 * 1000;
  const graceUntil = new Date(graceUntilMs).toISOString();
  const expiresIso = new Date(expiresAt).toISOString();
  if (now < expiresAt) return { ...base(planId), status: 'active', expiresAt: expiresIso, graceUntil };
  if (now < graceUntilMs) return { ...base(planId), status: 'grace', expiresAt: expiresIso, graceUntil };
  return { ...base('gratis'), status: 'expired', expiresAt: expiresIso, graceUntil };
}

// Renovación anticipada (Orlan, 2026-12-13): si un fotógrafo con
// Lite/Pro activo paga otro mes del mismo o mayor plan, el conteo de
// fotos se REINICIA ese día (mes nuevo) y el plan corre 30 días desde
// el pago. El inicio del ciclo vive en users.plan_cycle_started_at.
// Sin ciclo (Gratis, legado, primer pago, mes regalado) el conteo
// sigue por mes calendario como siempre.
const PLAN_RANK = { gratis: 0, legado: 0, lite: 1, pro: 2 };
function planCycleStartMs(user, ep, nowMs) {
  if (!user || !ep || (ep.plan !== 'lite' && ep.plan !== 'pro')) return null;
  if (ep.status !== 'active' && ep.status !== 'grace') return null;
  const t = user.planCycleStartedAt ? new Date(user.planCycleStartedAt).getTime() : NaN;
  const now = Number(nowMs) || Date.now();
  if (!Number.isFinite(t) || t > now) return null;
  // Ciclo viejo (más de 30 días + gracia): ya no manda, mes calendario.
  if (now - t > (PLAN_MONTH_DAYS + PLAN_GRACE_DAYS) * 24 * 3600 * 1000) return null;
  return t;
}
// Fotos subidas en el periodo que manda: desde el inicio del ciclo si
// renovó anticipado; si no, el mes calendario (UTC).
async function uploadsUsedInPeriod(store, user, ep, nowMs) {
  const cycleStart = planCycleStartMs(user, ep, nowMs);
  if (cycleStart !== null && typeof store.countPhotosByPhotographerSince === 'function') {
    return (await tryStore(store, 'countPhotosByPhotographerSince', user.id, new Date(cycleStart).toISOString())) || 0;
  }
  const d = new Date(Number(nowMs) || Date.now());
  return (await tryStore(store, 'countPhotosByPhotographerInMonth', user.id, d.getUTCFullYear(), d.getUTCMonth() + 1)) || 0;
}
// Fotos extra de bloques: con ciclo de renovación cuentan los bloques
// pagados DESDE el inicio del ciclo (los del ciclo anterior no se
// arrastran); sin ciclo, los del mes calendario como siempre.
async function extraPhotosThisMonth(store, photographerId, nowMs, user, ep) {
  const rows = (await tryStore(store, 'listPlanPaymentsByPhotographer', photographerId)) || [];
  const cycleStart = user && ep ? planCycleStartMs(user, ep, nowMs) : null;
  const d = new Date(Number(nowMs) || Date.now());
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  let blocks = 0;
  for (const r of rows) {
    if (r.plan !== 'extra' || r.status !== 'completed' || !r.paidAt) continue;
    const pd = new Date(r.paidAt);
    if (cycleStart !== null) { if (pd.getTime() >= cycleStart) blocks++; }
    else if (pd.getUTCFullYear() === y && pd.getUTCMonth() === m) blocks++;
  }
  return blocks * EXTRA_BLOCK_PHOTOS;
}

// Precio mínimo por foto ($50): el dueño pasa siempre; los demás
// fotógrafos no pueden poner menos.
function enforceMinPrice(user, price) {
  if (user && user.isOwner) return;
  if (Number(price) < MIN_PHOTO_PRICE_MXN) throw err(400, 'El precio mínimo por foto es $50 MXN.');
  return;
}

function splitSale(amount, rate) {
  const r = Number.isFinite(Number(rate)) ? Number(rate) : ORLAN_FEE_RATE;
  const totalCents = Math.round(Number(amount || 0) * 100);
  const clipCents = Math.round(totalCents * CLIP_FEE_RATE);
  const netCents = totalCents - clipCents;
  const orlanCents = Math.round(netCents * r);
  const photographerCents = netCents - orlanCents;
  return { amount: totalCents / 100, clipFee: clipCents / 100, orlanFee: orlanCents / 100, photographerShare: photographerCents / 100 };
}

// ---- Reparto con cupón de recompensa (2026-11-20) ----
// REGLA DURA de Orlan: el 10% sale de la comisión de OnlyClick, NUNCA
// del fotógrafo. El fotógrafo cobra EXACTAMENTE lo que cobraría sin
// descuento (splitSale sobre el precio base); la comisión de Clip se
// calcula sobre lo que el comprador REALMENTE pagó; lo que falta lo
// absorbe Orlan (su parte baja, nunca bajo cero).
// Ejemplo exacto con foto de $25 y cupón 10% (pagó $22.50):
//   splitSale(25)            -> Clip $1.02, Orlan $2.40, fotógrafo $21.58
//   splitRewardSale(22.50, 25) -> Clip $0.91, Orlan $0.01, fotógrafo $21.58
// Es EXACTAMENTE el ejemplo que Orlan calculó a mano: el fotógrafo
// cobra lo mismo con y sin cupón; Orlan se queda en $0.01 (resto por
// redondeo: lo que falta lo absorbe él, nunca bajo cero).
// (Nota: 2500 × 0.0406 da 101.5 en punto flotante, así que
// Math.round lo sube a 102 centavos: Clip cobra $1.02.
// Eso es lo que el código ya hacía antes de Recompensas y no se toca;
// el total siempre cuadra al centavo: Clip + Orlan + fotógrafo = pagado.)
function splitRewardSale(paidAmount, baseAmount, rate) {
  const paidCents = Math.round(Number(paidAmount || 0) * 100);
  const baseCents = Math.round(Number(baseAmount != null ? baseAmount : paidAmount) * 100);
  const clipCents = Math.round(paidCents * CLIP_FEE_RATE);
  const photographerCents = splitSale(baseCents / 100, rate).photographerShare * 100;
  const orlanCents = Math.max(0, paidCents - clipCents - Math.round(photographerCents));
  return { amount: paidCents / 100, clipFee: clipCents / 100, orlanFee: orlanCents / 100, photographerShare: Math.round(photographerCents) / 100 };
}

// Reparto de UNA descarga: si la venta tuvo cupón de recompensa, la
// descarga guarda baseAmount (precio sin descuento) y el reparto usa
// splitRewardSale; si no, el reparto normal. Si la venta fue SIN
// COMISIÓN (recompensa de fotógrafo, commissionFree): Orlan $0 y el
// fotógrafo se queda con lo pagado menos Clip — pero NUNCA menos que
// el reparto normal (por si un registro trajera cupón y sin-comisión
// a la vez: con cupón el fotógrafo ya recibe lo máximo que queda
// después de Clip, así que ahí el beneficio no suma nada).
function splitDownload(d) {
  const amt = Number(d.amount || 0);
  // Tasa guardada en la venta (NULL en ventas viejas → 0.10 histórico).
  // OJO: Number(null) es 0 y pasa isFinite, así que NULL no puede
  // evaluarse solo con isFinite — se exige valor no nulo.
  const rate = (d.commissionRate != null && Number.isFinite(Number(d.commissionRate))) ? Number(d.commissionRate) : ORLAN_FEE_RATE;
  const normal = (d.baseAmount != null && Number(d.baseAmount) !== amt)
    ? splitRewardSale(amt, Number(d.baseAmount), rate)
    : splitSale(amt, rate);
  if (!d.commissionFree) return normal;
  const paidCents = Math.round(amt * 100);
  const freeShareCents = paidCents - Math.round(normal.clipFee * 100);
  if (freeShareCents <= Math.round(normal.photographerShare * 100)) return normal;
  return { amount: amt, clipFee: normal.clipFee, orlanFee: 0, photographerShare: freeShareCents / 100 };
}

// ---- Recompensas: códigos y estrellas (2026-11-20) ----
// Base del link de referido: el dominio propio (onlyclick.com.mx).
const REFERRAL_BASE_URL = 'https://onlyclick.com.mx';
const REWARD_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const REWARD_CODE_PREFIX = 'RECOMP-';

function makeReferralCode() {
  let code = '';
  for (let i = 0; i < 6; i++) code += REWARD_ALPHABET[Math.floor(Math.random() * REWARD_ALPHABET.length)];
  return code;
}

function referralLink(code) { return REFERRAL_BASE_URL + '/?ref=' + String(code || '').toUpperCase(); }

// Link de referido para COMPARTIR desde una tarjeta (Orlan, 2026-11-20
// ~14:39): cada tarjeta lleva su propio parámetro `compartir` para que
// la vista previa de Facebook sea distinta — `primeros100` para la
// tarjeta de los primeros 100, `referidos` para la de invitar amigos.
// Sin kind (o kind desconocido) devuelve el link pelón de siempre
// (links viejos siguen funcionando igual). Mantener en sync con
// referralShareLink de public/app.js.
function referralShareLink(code, kind) {
  const base = referralLink(code);
  if (kind === 'primeros100' || kind === 'referidos') return base + '&compartir=' + kind;
  return base;
}

// Texto para compartir la recompensa de los primeros 100 (palabras de
// Orlan, 2026-11-20): "Obtuve una recompensa por ser de los primeros
// cien" + "tú también crea tu cuenta y obtén recompensas en tus
// primeras compras". Es el MISMO texto en el botón Compartir, en el
// botón Copiar mensaje y en la descripción Open Graph del link de
// referido. Mantener en sync con early100ShareText de public/app.js.
function early100ShareText(link) {
  return '¡Obtuve una recompensa por ser de las primeras 100 cuentas registradas en OnlyClick! 📸 Tú también crea tu cuenta y obtén recompensas en tus primeras compras. Regístrate con mi link: ' + String(link || '');
}

// Texto para compartir de la tarjeta de REFERIDOS (invitar amigos;
// palabras de Orlan, 2026-11-20 ~14:39): SOLO una invitación a la
// página para conseguir recompensas, SIN mencionar los primeros 100
// (ese texto es solo de la tarjeta de arriba). Es el MISMO texto en
// el botón Compartir, en el botón Copiar mensaje y en la descripción
// Open Graph del link con compartir=referidos. Mantener en sync con
// referralInviteShareText de public/app.js.
function referralInviteShareText(link) {
  return '¡Te invito a OnlyClick! 📸 Crea tu cuenta y obtén recompensas en tus primeras compras. Regístrate con mi link: ' + String(link || '');
}

// Texto para compartir de fotógrafos (borrador; Orlan lo revisa en su
// teléfono): invita a otros FOTÓGRAFOS a vender en OnlyClick. Es el
// MISMO texto en Compartir, en Copiar mensaje y en la vista previa
// Open Graph del link de un invitador fotógrafo. Mantener en sync con
// photographerShareText de public/app.js.
function photographerShareText(link) {
  return '¡Vendo mis fotos de carrera en OnlyClick! 📸 ¿Eres fotógrafo deportivo? Únete con mi link y vende tus fotos en tus eventos. ' + String(link || '');
}

// ---- Vista previa Open Graph del link con ?ref= (2026-11-20) ----
// Facebook no acepta texto prellenado de otras apps: cuando alguien
// comparte el link, lo que se ve es la vista previa que Facebook arma
// con las etiquetas Open Graph de la página. La vista previa depende
// del ROL del invitador y del PARÁMETRO `compartir` del link (Orlan,
// 2026-11-20 ~14:39: las dos tarjetas de atleta NO deben decir lo
// mismo):
//   - invitador fotógrafo → invitación a FOTÓGRAFOS (su texto), con
//     cualquier compartir o sin él.
//   - compartir=referidos → invitación genérica ("¡Te invito a
//     OnlyClick!"), AUNQUE el invitador sea de los primeros 100.
//   - compartir=primeros100 → primeros 100 (solo si el invitador es
//     early100; si no, la genérica de siempre).
//   - sin parámetro (links viejos) → el comportamiento de siempre:
//     early100 si el invitador es early100, si no la genérica.
// Con ref inválido o sin ref: OG por defecto. Nunca tira error: si el
// lookup falla, OG por defecto.
const OG_IMAGE_URL = REFERRAL_BASE_URL + '/icon-512.png';
const DEFAULT_OG = {
  title: 'OnlyClick — Encuentra tus fotos por dorsal',
  description: 'Busca tus fotos de carrera con tu número de dorsal o una selfie, sin revisar foto por foto. Regístrate en OnlyClick.',
  image: OG_IMAGE_URL,
  url: REFERRAL_BASE_URL + '/',
};
async function ogMetaForRef(code, storeOverride, shareKind) {
  const def = { title: DEFAULT_OG.title, description: DEFAULT_OG.description, image: DEFAULT_OG.image, url: DEFAULT_OG.url };
  try {
    const c = String(code || '').trim().toUpperCase();
    if (!c) return def;
    const store = storeOverride || getStore();
    const inviter = await resolveReferrer(store, c);
    if (!inviter) return def;
    const kind = shareKind === 'referidos' || shareKind === 'primeros100' ? shareKind : null;
    const url = kind ? referralShareLink(c, kind) : referralLink(c);
    if (inviter.role === 'photographer') {
      return { title: '¡Vende tus fotos en OnlyClick! 📸', description: photographerShareText(url), image: OG_IMAGE_URL, url };
    }
    if (kind === 'referidos') {
      return { title: '¡Te invito a OnlyClick! 📸', description: referralInviteShareText(url), image: OG_IMAGE_URL, url };
    }
    if (await store.isEarlyAthlete(inviter.id)) {
      return { title: '¡Soy de los primeros 100 atletas en OnlyClick! 🎉', description: early100ShareText(url), image: OG_IMAGE_URL, url };
    }
    return { title: 'Te invito a OnlyClick 📸', description: 'Tus fotos de carrera con tu número de dorsal, sin revisar foto por foto. Crea tu cuenta en OnlyClick y busca tus fotos.', image: OG_IMAGE_URL, url };
  } catch (_) { return def; }
}

// ---- Vista previa Open Graph del link de un álbum (?event=) ----
// Cuando alguien comparte un álbum, Facebook/WhatsApp arman la vista
// previa con las etiquetas Open Graph de la página. Sin esto, TODOS los
// links muestran la vista genérica de OnlyClick (logo + "Encuentra tus
// fotos por dorsal") y el álbum no se distingue: eso es lo que le pasó
// a Orlan con el maratón (2026-11-28 ~22:27). Con esto, la vista previa
// lleva el NOMBRE del evento y su PORTADA.
// Nunca tira error: evento inexistente, oculto o sin nombre → OG por
// defecto. Un álbum oculto no se anuncia (OG por defecto). La portada
// se sirve por /api/cover, que ya es pública para álbumes visibles.
// Las dimensiones de la portada se leen de los bytes (PNG/JPEG) para
// que og:image:width/height sean las reales; si no se pueden leer, se
// omiten y Facebook las saca de la imagen.
// Las dimensiones de la portada se leen de los bytes con el
// imageDimensions que ya existe en este archivo (PNG/JPEG/GIF); si no
// se pueden leer, se omiten y Facebook las saca de la imagen.
async function ogMetaForEvent(eventId, storeOverride) {
  const def = { title: DEFAULT_OG.title, description: DEFAULT_OG.description, image: DEFAULT_OG.image, url: DEFAULT_OG.url };
  try {
    const id = Number(eventId);
    if (!Number.isFinite(id) || id <= 0) return def;
    const store = storeOverride || getStore();
    const ev = await store.getEvent(id);
    if (!ev) return def;
    const hidden = ev.isHidden != null ? ev.isHidden : ev.is_hidden;
    if (hidden) return def;
    const name = String(ev.name || '').trim();
    if (!name) return def;
    const url = REFERRAL_BASE_URL + '/?event=' + id;
    const cover = ev.coverPath || ev.cover_path;
    const upcoming = ev.isUpcoming != null ? ev.isUpcoming : ev.is_upcoming;
    const description = upcoming
      ? '¡Vamos a cubrirlo! Las fotos estarán en OnlyClick: búscalas con tu dorsal o una selfie.'
      : 'Busca tus fotos de ' + name + ' en OnlyClick con tu dorsal o una selfie.';
    if (!cover) return { title: name + ' | OnlyClick', description, image: OG_IMAGE_URL, url };
    let dims = null;
    try {
      const cov = await store.getEventCover(id);
      if (cov && cov.bytes) dims = imageDimensions(cov.bytes, cov.mimeType);
    } catch (_) {}
    const out = { title: name + ' | OnlyClick', description, image: REFERRAL_BASE_URL + '/api/cover?eventId=' + id, url };
    if (dims) { out.imageWidth = dims.width; out.imageHeight = dims.height; }
    return out;
  } catch (_) { return def; }
}

// Genera el código de referido del usuario si aún no tiene (perezoso:
// así cubre a los 97 que ya existen sin backfill). Nunca secuencial.
async function ensureReferralCode(store, user) {
  if (user && user.referralCode) return String(user.referralCode).toUpperCase();
  for (let attempt = 0; attempt < 12; attempt++) {
    const code = makeReferralCode();
    if (await store.getUserByReferralCode(code)) continue;
    const updated = await store.updateUser(user.id, { referralCode: code });
    if (updated) return code;
    break;
  }
  throw err(500, 'No se pudo generar tu código de referido. Inténtalo de nuevo.');
}

// Resuelve un código de referido al invitador, o null si no vale.
// El auto-referido (el código es del mismo usuario) se ignora: el que se
// registra no puede invitarse a sí mismo.
async function resolveReferrer(store, code, excludeUserId) {
  const c = String(code || '').trim().toUpperCase();
  if (!c || c.length !== 6) return null;
  const inviter = await store.getUserByReferralCode(c);
  if (!inviter) return null;
  if (excludeUserId != null && Number(inviter.id) === Number(excludeUserId)) return null;
  return inviter;
}

// Cupón de recompensa: 10%, un solo uso, vale para CUALQUIER evento
// (eventId NULL), se genera una sola vez por usuario y por tipo.
// code: 'RECOMP-XXXXXX' con 6 caracteres aleatorios (nunca en serie).
async function generateRewardCoupon(store, userId, kind, note) {
  const existing = await store.getRewardCoupon(userId, kind);
  if (existing) return existing;
  for (let attempt = 0; attempt < 12; attempt++) {
    const code = REWARD_CODE_PREFIX + makeReferralCode();
    if (await store.getDiscountCodeByCode(code)) continue;
    return store.createDiscountCode({ code, eventId: null, discountPercent: 10, note, createdBy: Number(userId), maxUses: 1, isReward: true, rewardKind: kind });
  }
  return null;
}

// Al llegar a 3 referidos: cupón automático + aviso de campanita.
// Se llama después de un registro con referido; si el cupón ya existe
// (o el usuario ya tenía 3+), no se duplica ni se vuelve a avisar.
async function maybeGrantReferralCoupon(store, inviterId) {
  if (!inviterId) return null;
  // Los fotógrafos tienen SUS propias recompensas (2026-11-20): el
  // cupón de 10% es para atletas que compran; un fotógrafo que invita
  // no recibe cupón de atleta (sus recompensas son ventas sin comisión).
  const inviter = await store.findUserById(inviterId).catch(() => null);
  if (inviter && inviter.role === 'photographer') return null;
  const stars = await store.countReferralsByUser(inviterId);
  if (stars < 3) return null;
  const existing = await store.getRewardCoupon(inviterId, 'referral');
  if (existing) return existing;
  const coupon = await generateRewardCoupon(store, inviterId, 'referral', 'Cupón por invitar a 3 amigos');
  if (!coupon) return null;
  try { await store.createAnnouncement({ authorId: Number(inviterId), userId: Number(inviterId), title: '¡Ganaste 10% de descuento!', body: 'Invitaste a 3 amigos a OnlyClick. Ya tienes tu cupón de 10% en tu próxima compra. Míralo en Recompensas.', kind: 'reward' }); } catch (_) {}
  return coupon;
}

// Cupón de agradecimiento a los primeros 100 atletas: se genera la
// primera vez que el atleta abre Recompensas (y solo si está entre los
// primeros 100 por orden de registro). Al crearse, también le llega
// su aviso de campanita (ver ensureEarly100Notice).
async function maybeGrantEarlyCoupon(store, user) {
  if (!user || user.role !== 'athlete') return null;
  if (await store.getRewardCoupon(user.id, 'early100')) return null;
  if (!await store.isEarlyAthlete(user.id)) return null;
  const coupon = await generateRewardCoupon(store, user.id, 'early100', 'Gracias por ser de los primeros 100 atletas');
  if (!coupon) return null;
  await ensureEarly100Notice(store, user);
  return coupon;
}

// Aviso de campanita para los primeros 100 atletas (Orlan, 2026-11-20):
// les dice que tienen su cupón de 10% y que lo reclamen en
// Mi cuenta → Recompensas. El código del cupón NO va en el aviso.
// Se crea UNA sola vez por atleta y se identifica por su título y el
// usuario. Cubre los dos casos: (a) cupón recién generado, y (b) cupón
// que ya existía sin aviso (se generó abriendo Recompensas antes de
// que existiera el aviso) — Orlan lo pidió para los que YA tienen el
// cupón, no solo para los que lo generen de aquí en adelante.
const EARLY100_NOTIF_TITLE = '¡Eres de los primeros 100!';
const EARLY100_NOTIF_BODY = '🎉 Gracias por ser parte de OnlyClick desde el inicio. Tienes 10% de descuento en tu próxima compra. Entra a Mi cuenta → Recompensas y reclama tu cupón.';
async function ensureEarly100Notice(store, user) {
  if (!user || user.role !== 'athlete') return false;
  if (!await store.getRewardCoupon(user.id, 'early100')) return false;
  const all = await store.listAnnouncements();
  if ((all || []).some(a => Number(a.userId) === Number(user.id) && String(a.title || '') === EARLY100_NOTIF_TITLE)) return false;
  try { await store.createAnnouncement({ authorId: Number(user.id), userId: Number(user.id), title: EARLY100_NOTIF_TITLE, body: EARLY100_NOTIF_BODY, kind: 'reward' }); } catch (_) { return false; }
  return true;
}

// Revisión ligera al cargar la app (una vez por sesión, solo atletas
// con sesión): asegura el cupón de agradecimiento de los primeros 100
// y su aviso de campanita aunque el atleta nunca abra Recompensas.
// Idempotente y barata; nunca rompe la carga. Los fotógrafos también
// pasan por aquí: les otorga las ventas sin comisión que ya se ganaron.
async function rewardsCheck(store, user) {
  if (!user) return { status: 200, data: { ok: true, early: false } };
  if (user.role === 'photographer') {
    const state = await maybeGrantPhotographerRewards(store, user.id).catch(() => null);
    return { status: 200, data: { ok: true, early: false, photographer: true, freeSalesBank: state ? state.bank : Number(user.freeSalesBank || 0) } };
  }
  if (user.role !== 'athlete') return { status: 200, data: { ok: true, early: false } };
  const coupon = await maybeGrantEarlyCoupon(store, user);
  if (coupon) return { status: 200, data: { ok: true, early: true } };
  await ensureEarly100Notice(store, user);
  return { status: 200, data: { ok: true, early: await store.isEarlyAthlete(user.id) } };
}

// ---- Recompensas para FOTÓGRAFOS (Orlan, 2026-11-20 ~14:24) ----
// Los fotógrafos VENDEN, no compran: el cupón de 10% y lo de los 3
// amigos no les sirve. Sus recompensas son VENTAS SIN COMISIÓN, dos
// formas de ganarlas, cada una da +2 (ni 5 ni 10):
//   A) REFERIR FOTÓGRAFOS: cada 3 fotógrafos invitados que hacen su
//      primera venta pagada = +2. Repetible.
//   B) HITOS DE VENTAS: cada 50 fotos vendidas = +2. Repetible
//      (50, 100, 150...).
// "Venta sin comisión" = la comisión de OnlyClick (10% después de
// Clip) es $0 en esa venta: el fotógrafo se queda con lo pagado menos
// Clip; Orlan $0. El banco se descuenta al CONFIRMARSE el pago (no
// al pagarle al fotógrafo) y la venta queda marcada commissionFree en
// la descarga y en el pago, para que el reparto la lea.
// Los bloques ya otorgados se guardan en el usuario (así el otorgar
// es idempotente: abrir Recompensas 10 veces no regala 10 veces).
const PHOTOG_REWARD_MILESTONE = 50;
const PHOTOG_REWARD_PER_BLOCK = 2;
const PHOTOG_REWARD_REFERRAL_STARS = 3;

// Otorga las ventas sin comisión que el fotógrafo ya se ganó (si hay
// bloques nuevos) y devuelve su estado actual. Se llama al abrir
// Recompensas y al confirmarse una venta. Idempotente: si no hay
// bloques nuevos, no regala nada ni vuelve a avisar. Nunca rompe
// nada: si el SQL nuevo no se ha corrido, el banco no se guarda y se
// devuelve el estado guardado.
async function maybeGrantPhotographerRewards(store, photographerId) {
  const user = await store.findUserById(photographerId).catch(() => null);
  if (!user || user.role !== 'photographer') return null;
  const referred = (await tryStore(store, 'listReferredPhotographersWithSale', photographerId)) || [];
  const stars = referred.filter(r => r.hasSold).length;
  const soldCount = (await tryStore(store, 'countPaidSalesByPhotographer', photographerId)) || 0;
  const wantRefBlocks = Math.floor(stars / PHOTOG_REWARD_REFERRAL_STARS);
  const wantMsBlocks = Math.floor(soldCount / PHOTOG_REWARD_MILESTONE);
  const haveRefBlocks = Number(user.freeSalesReferralBlocks || 0);
  const haveMsBlocks = Number(user.freeSalesMilestoneBlocks || 0);
  const newRefBlocks = Math.max(0, wantRefBlocks - haveRefBlocks);
  const newMsBlocks = Math.max(0, wantMsBlocks - haveMsBlocks);
  const grantedNow = (newRefBlocks + newMsBlocks) * PHOTOG_REWARD_PER_BLOCK;
  let bank = Number(user.freeSalesBank || 0);
  if (grantedNow > 0) {
    bank += grantedNow;
    try {
      await store.updateUser(photographerId, { freeSalesBank: bank, freeSalesReferralBlocks: wantRefBlocks, freeSalesMilestoneBlocks: wantMsBlocks });
    } catch (_) {
      // SQL sin correr: no se guarda nada y no se avisa; en la próxima
      // lectura se vuelve a intentar. Se devuelve el estado guardado.
      return { bank: Number(user.freeSalesBank || 0), referralStars: stars, referralBlocks: haveRefBlocks, referred, soldCount, milestoneBlocks: haveMsBlocks, grantedNow: 0 };
    }
    if (newRefBlocks > 0) {
      try { await store.createAnnouncement({ authorId: Number(photographerId), userId: Number(photographerId), title: '¡Ganaste ventas sin comisión! 🎉', body: 'Invitaste a ' + stars + ' fotógrafos que ya vendieron su primera foto. Tienes ' + (newRefBlocks * PHOTOG_REWARD_PER_BLOCK) + ' ventas sin comisión: en esas ventas la comisión de OnlyClick es $0.', kind: 'reward' }); } catch (_) {}
    }
    if (newMsBlocks > 0) {
      try { await store.createAnnouncement({ authorId: Number(photographerId), userId: Number(photographerId), title: '¡Llegaste a ' + (wantMsBlocks * PHOTOG_REWARD_MILESTONE) + ' fotos vendidas! 🎉', body: 'Ya vendiste ' + soldCount + ' fotos en OnlyClick. Tienes ' + (newMsBlocks * PHOTOG_REWARD_PER_BLOCK) + ' ventas sin comisión: en esas ventas la comisión de OnlyClick es $0.', kind: 'reward' }); } catch (_) {}
    }
  }
  return { bank, referralStars: stars, referralBlocks: wantRefBlocks, referred, soldCount, milestoneBlocks: wantMsBlocks, grantedNow };
}

// ¿Esta venta es sin comisión? Solo si: el fotógrafo tiene banco, la
// venta es de precio completo (SIN cupón de recompensa) y la venta le
// dejaría comisión a Orlan. Con cupón de recompensa el fotógrafo ya
// recibe lo máximo que queda después de Clip (el reparto de recompensa
// le paga sobre el precio base), así que ahí no hay extra que dar y el
// banco NO se gasta. Con un código normal (20%) el fotógrafo NO está
// protegido (cobra sobre lo pagado), así que ahí el banco SÍ da extra
// y sí se gasta. El banco se descuenta aquí, al confirmarse el pago;
// si ya se gastó, no se vuelve a gastar (la descarga guarda la marca).
async function maybeApplyFreeSale(store, payment) {
  const amt = Number(payment.amount || 0);
  if (!amt) return false;
  // Cupón de recompensa (baseAmount guardado): el fotógrafo ya cobra
  // sobre el precio sin descuento; no hay extra que dar.
  if (payment.baseAmount != null && Number(payment.baseAmount) > amt) return false;
  if (!(splitSale(amt).orlanFee > 0)) return false;
  let photographerId = null;
  try {
    const photo = await store.getPhoto(payment.photoId);
    const ev = photo ? await store.getEvent(photo.eventId || payment.eventId) : null;
    photographerId = photoOwnerId(photo, ev);
  } catch (_) { return false; }
  if (photographerId == null) return false;
  return !!(await tryStore(store, 'consumeFreeSale', photographerId));
}

// Vista de Recompensas del usuario: link, estrellas, referidos y cupones.
// POR ROL: el atleta ve lo de siempre (referidos + primeros 100); el
// fotógrafo ve SU pantalla (referir fotógrafos + hitos + banco de
// ventas sin comisión) y NUNCA el cupón de 10% ni la tarjeta de los
// primeros 100.
async function getRewards(store, user) {
  const referralCode = await ensureReferralCode(store, user);
  if (user.role === 'photographer') {
    const state = await maybeGrantPhotographerRewards(store, user.id).catch(() => null);
    const referred = (state && state.referred) || [];
    return {
      role: 'photographer',
      referralCode,
      referralLink: referralLink(referralCode),
      photographerStars: state ? state.referralStars : 0,
      photographerStarsNeeded: PHOTOG_REWARD_REFERRAL_STARS,
      referredPhotographers: referred.map(r => ({ name: r.name, hasSold: !!r.hasSold })),
      freeSalesBank: state ? state.bank : Number(user.freeSalesBank || 0),
      soldCount: state ? state.soldCount : 0,
      milestoneSize: PHOTOG_REWARD_MILESTONE,
      milestoneBlocks: state ? state.milestoneBlocks : 0,
      stars: 0, starsNeeded: 3, referred: [], referralCoupon: null,
      earlyAthlete: false, earlyCoupon: null,
    };
  }
  const [stars, referred, referralCoupon, earlyAthlete] = await Promise.all([
    store.countReferralsByUser(user.id),
    store.listReferredUsers(user.id),
    store.getRewardCoupon(user.id, 'referral'),
    store.isEarlyAthlete(user.id),
  ]);
  let earlyCoupon = null;
  if (earlyAthlete) {
    earlyCoupon = await maybeGrantEarlyCoupon(store, user);
    if (!earlyCoupon) earlyCoupon = await store.getRewardCoupon(user.id, 'early100');
  }
  return {
    role: 'athlete',
    referralCode,
    referralLink: referralLink(referralCode),
    stars,
    starsNeeded: 3,
    referred: (referred || []).map(r => ({ name: r.name })),
    referralCoupon: referralCoupon ? publicDiscountCode(referralCoupon) : null,
    earlyAthlete: !!earlyAthlete,
    earlyCoupon: earlyCoupon ? publicDiscountCode(earlyCoupon) : null,
  };
}

// Endpoint público: ¿quién invitó con este código? Solo el nombre
// visible, sin datos sensibles. Sin sesión: el registro muestra
// "Te invitó [nombre]". También devuelve el rol del invitador para
// que el banner no prometa una estrella cuando el invitador es
// fotógrafo (ahí la estrella solo llega con la primera venta del
// referido, no con el registro).
async function referralInfo(store, code) {
  const inviter = await store.getUserByReferralCode(String(code || '').trim().toUpperCase());
  if (!inviter) return { valid: false, inviterName: null, inviterRole: null };
  return { valid: true, inviterName: displayNameFor(inviter) || String(inviter.name || '').trim().split(/\s+/)[0] || 'Un amigo', inviterRole: inviter.role || null };
}

async function register(store, body, ip) {
  rateLimit('register', ip, 10, 3600 * 1000);
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const role = body.role === 'photographer' ? 'photographer' : body.role === 'organizer' ? 'organizer' : 'athlete';
  if (!name || !email.includes('@') || password.length < 6) throw err(400, 'Faltan datos: nombre, correo válido y contraseña de al menos 6 caracteres.');
  // WhatsApp del organizador (2026-11-29): obligatorio, 10 dígitos.
  // Se acepta con espacios o guiones y se guarda normalizado; el botón
  // "Compartir por WhatsApp" del comprobante abre directo su chat.
  let whatsapp = '';
  if (role === 'organizer') {
    whatsapp = String(body.whatsapp || '').replace(/\D/g, '');
    if (whatsapp.length !== 10) throw err(400, 'El WhatsApp del organizador debe tener 10 dígitos.');
  }
  if (await store.findUserByEmail(email)) throw err(400, 'Ese correo ya tiene cuenta. Inicia sesión.');
  // Registro con link de invitación: solo para fotógrafos. El link se
  // valida ANTES de crear la cuenta; si no vale, no se crea nada.
  let inviteApp = null;
  const inviteToken = String(body.inviteToken || '').trim();
  if (role === 'photographer' && inviteToken) {
    inviteApp = await store.getApplicationByToken(inviteToken);
    if (!inviteIsValid(inviteApp)) throw err(400, 'El link de invitación no es válido, ya venció o ya fue usado. Pide uno nuevo o llena el formulario de fotógrafo en el inicio.');
  }
  // Varios fotógrafos: cualquiera puede registrarse como fotógrafo, pero
  // entra PENDIENTE (approved=false) hasta que Orlan lo apruebe, SALVO
  // que venga con un link de invitación válido: ahí entra aprobado y
  // su cuenta queda ligada a su solicitud. Los deportistas no necesitan
  // aprobación. Los organizadores TAMBIÉN entran pendientes (2026-11-29):
  // Orlan los aprueba en su panel antes de que puedan crear carreras.
  const approved = role === 'photographer' ? !!inviteApp : role === 'organizer' ? false : true;
  // Recompensas: ¿viene con link de referido (?ref=CODIGO)? Código
  // inválido o auto-referido se ignora y se registra normal. El referido
  // se fija UNA sola vez, al crear la cuenta.
  let referredBy = null;
  try {
    const inviter = await resolveReferrer(store, body.referralCode);
    if (inviter) referredBy = Number(inviter.id);
  } catch (_) { referredBy = null; }
  const user = await store.createUser({ name, email, passwordHash: hashPassword(password), role, approved, isOwner: false, payoutClabe: '', whatsapp, referredBy });
  if (inviteApp) {
    // Si otro registro ganó la carrera y ya ligó el link, la cuenta
    // recién creada vuelve a pendiente (Orlan la puede aprobar a mano).
    const linked = await store.linkApplication(inviteToken, user.id);
    if (!linked) await store.updateUser(user.id, { approved: false });
  }
  // Si vino referido, el invitador suma una estrella; a las 3 se le
  // genera el cupón automáticamente. Si esto falla, el registro ya
  // quedó hecho: el referido se guardó en la cuenta.
  if (referredBy) { try { await maybeGrantReferralCoupon(store, referredBy); } catch (_) {} }
  return { status: 201, data: { user: publicUser(user), token: signToken(user.id) } };
}

async function login(store, body, ip) {
  rateLimit('login-ip', ip, 30, 15 * 60 * 1000);
  rateLimit('login-email', String(body.email || '').trim().toLowerCase(), 10, 15 * 60 * 1000);
  const email = String(body.email || '').trim().toLowerCase();
  const user = await store.findUserByEmail(email);
  if (!user || !verifyPassword(String(body.password || ''), user.passwordHash)) throw err(401, 'Correo o contraseña incorrectos.');
  return { status: 200, data: { user: publicUser(user), token: signToken(user.id) } };
}

async function authStatus(store, token) {
  return { status: 200, data: { photographerTaken: await store.photographerExists(), user: publicUser(await currentUser(store, token)) } };
}

// Pide restablecer la contraseña: manda un enlace al correo (vale 1 hora).
// Siempre responde igual, exista o no el correo, para no revelar cuentas.
async function requestPasswordReset(store, body, ip) {
  rateLimit('reset-ip', ip, 10, 3600 * 1000);
  rateLimit('reset-email', String(body.email || '').trim().toLowerCase(), 5, 3600 * 1000);
  const email = String(body.email || '').trim().toLowerCase();
  const user = email.includes('@') ? await store.findUserByEmail(email) : null;
  if (user) {
    const token = signResetToken(user.id);
    const base = (process.env.PUBLIC_URL || 'https://onlyclick-zeta.vercel.app').replace(/\/$/, '');
    await sendResetEmail(user.email, user.name, `${base}/?reset=${token}`);
  }
  return { status: 200, data: { ok: true } };
}

// Herramienta del dueño (2026-12-17): genera el enlace de recuperación
// de un cliente para pegarlo por WhatsApp, cuando el correo no le llega
// (spam). Reutiliza el mismo token firmado de 1 hora del correo; solo
// el dueño puede generarlo. Ojo: el token no es de un solo uso (igual
// que el del correo), por eso caduca en 1 hora.
async function ownerResetLink(store, user, body) {
  requireOwner(user);
  const email = String(body.email || '').trim().toLowerCase();
  if (!email.includes('@')) throw err(400, 'Escribe el correo del cliente.');
  const target = await store.findUserByEmail(email);
  if (!target) throw err(404, 'No hay ninguna cuenta con ese correo. Revisa que esté bien escrito.');
  const token = signResetToken(target.id);
  const base = (process.env.PUBLIC_URL || 'https://onlyclick.com.mx').replace(/\/$/, '');
  return { status: 200, data: { ok: true, name: target.name, email: target.email, link: `${base}/?reset=${token}`, expiresMinutes: 60 } };
}

async function resetPassword(store, body, ip) {
  rateLimit('reset-use', ip, 20, 3600 * 1000);
  const userId = verifyResetToken(String(body.token || ''));
  if (!userId) throw err(400, 'El enlace no es válido o ya venció. Pide uno nuevo.');
  const password = String(body.password || '');
  if (password.length < 6) throw err(400, 'La contraseña debe tener al menos 6 caracteres.');
  const user = await store.findUserById(userId);
  if (!user) throw err(404, 'Cuenta no encontrada.');
  await store.updateUserPassword(user.id, hashPassword(password));
  return { status: 200, data: { ok: true } };
}

// Fecha en que caduca un álbum: fecha del evento + 60 días. Sin fecha
// válida no caduca.
function eventExpiresAt(ev) {
  const t = ev && ev.eventDate ? new Date(String(ev.eventDate)).getTime() : NaN;
  if (!Number.isFinite(t)) return null;
  return new Date(t + EVENT_EXPIRY_DAYS * 24 * 3600 * 1000).toISOString();
}
function daysUntil(dateIso) {
  if (!dateIso) return null;
  return Math.ceil((new Date(dateIso).getTime() - Date.now()) / (24 * 3600 * 1000));
}
// Panel rápido 2026-11-19 (D22): llama un método NUEVO del store si
// existe; si no existe (stores viejos o simulados de los tests) o falla,
// devuelve null para que el llamador use la ruta vieja (una por una).
// El resultado es el mismo, solo más lento: nunca se rompe nada.
async function tryStore(store, name, ...args) {
  try {
    if (store && typeof store[name] === 'function') return await store[name](...args);
  } catch (_) {}
  return null;
}
// Borra los álbumes ya caducados (fotos, archivos y portada). Se corre al
// listar eventos, al abrir uno y al listar Mis fotos / notificaciones:
// la primera visita después de la fecha dispara la limpieza. Un fallo al
// borrar un álbum no rompe la lista.
// Panel rápido 2026-11-19 (D22): ANTES cada llamada listaba TODOS los
// eventos con su conteo de fotos (1 + N consultas) solo para ver si
// alguno caducó. AHORA pide solo los ids ya caducados con UNA consulta
// por fecha; si el store no tiene ese método, cae al escaneo de antes.
async function expireOldEvents(store) {
  const cutoff = new Date(Date.now() - EVENT_EXPIRY_DAYS * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const ids = await tryStore(store, 'listExpiredEventIds', cutoff);
  if (ids) {
    for (const id of ids) {
      try {
        await store.deleteEvent(id);
        // Fase 2: al caducar el álbum se borra también su colección de
        // caras en Rekognition (mejor esfuerzo: si falla, no rompe nada).
        try { await rekognition.deleteCollection(rekognition.collectionIdFor(id)); } catch (_) {}
      } catch (_) {}
    }
    return;
  }
  const now = Date.now();
  for (const e of await store.listEvents()) {
    const exp = eventExpiresAt(e);
    if (exp && new Date(exp).getTime() <= now) {
      try {
        await store.deleteEvent(e.id);
        // Fase 2: al caducar el álbum se borra también su colección de
        // caras en Rekognition (mejor esfuerzo: si falla, no rompe nada).
        try { await rekognition.deleteCollection(rekognition.collectionIdFor(e.id)); } catch (_) {}
      } catch (_) {}
    }
  }
}
// Álbumes del usuario que caducan en 15 días o menos: los que creó, en
// los que participa o de los que descargó fotos. Ordenados por días.
async function expiringEventsFor(store, user) {
  const events = await store.listEvents();
  const downloads = await store.listDownloadsByUser(user.id);
  const myEventIds = new Set(downloads.map(d => d.eventId));
  const joined = new Set(await store.listJoinedEventIds(user.id).catch(() => []));
  const out = [];
  for (const e of events) {
    const mine = e.photographerId === user.id || joined.has(e.id) || myEventIds.has(e.id);
    if (!mine) continue;
    const exp = eventExpiresAt(e);
    if (!exp) continue;
    const days = daysUntil(exp);
    if (days == null || days <= 0 || days > EXPIRY_WARN_DAYS) continue;
    out.push({ eventId: e.id, eventName: e.name, daysLeft: days, expiresAt: exp, warnFrom: new Date(new Date(exp).getTime() - EXPIRY_WARN_DAYS * 24 * 3600 * 1000).getTime() });
  }
  out.sort((a, b) => a.daysLeft - b.daysLeft);
  return out;
}

async function listEvents(store, user) {
  await expireOldEvents(store);
  const events = await store.listEvents();
  // Nombre del fotógrafo de cada evento (se muestra en la tarjeta y en
  // el detalle: "Fotos de <nombre>"). La búsqueda y el inicio son
  // globales: se ven los eventos de todos los fotógrafos.
  const names = new Map();
  const ownerIds = new Set();
  const storeById = new Map();
  for (const ph of await store.listPhotographers()) { names.set(ph.id, displayNameFor(ph)); if (ph.isOwner) ownerIds.add(ph.id); const slug = effectiveStoreSlug(ph); if (slug && ph.approved !== false) storeById.set(ph.id, { photographerId: ph.id, name: displayNameFor(ph), slug, url: 'https://' + slug + '.onlyclick.com.mx' }); }
  // Las filas de participantes de cada evento son independientes: se
  // piden TODAS en una sola consulta (antes iban una por una y la lista
  // tardaba); si el store no tiene el método nuevo, una por una como antes.
  let partsByEvent = null;
  const allParts = await tryStore(store, 'listAllParticipants');
  if (allParts) {
    partsByEvent = new Map();
    for (const pt of allParts) {
      const list = partsByEvent.get(pt.eventId) || [];
      list.push(pt);
      partsByEvent.set(pt.eventId, list);
    }
  }
  const partsList = partsByEvent
    ? events.map(e => partsByEvent.get(e.id) || [])
    : await Promise.all(events.map(e => store.listParticipants(e.id).catch(() => [])));
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const parts = partsList[i] || [];
    const myPart = user ? parts.find(pt => Number(pt.photographerId) === user.id) : null;
    const isCreator = user ? e.photographerId === user.id : false;
    out.push({
      ...e,
      expiresAt: eventExpiresAt(e),
      photographerName: names.get(e.photographerId) || '',
      // Sin filas (tabla aún sin correr el SQL): el creador es el único
      // participante y el evento no es compartido.
      participantsCount: Math.max(parts.length, 1), participantIds: parts.map(pt=>Number(pt.photographerId)),
      // Tiendas de quienes cubrieron el evento (buscador entre tiendas):
      // creador + participantes, sin repetir, para enlazar a su subdominio.
      stores: [...new Map([e.photographerId, ...parts.map(pt => Number(pt.photographerId))].filter(id => storeById.has(id)).map(id => [id, storeById.get(id)])).values()],
      photographerStore: storeById.get(e.photographerId) || null,
      isShared: parts.length > 1,
      // Evento oficial: lo creó el dueño (OnlyClick). Los eventos de otros
      // fotógrafos no llevan la insignia.
      isOfficial: !!e.isOfficial || ownerIds.has(e.photographerId),
      joined: isCreator || !!myPart,
      myPrice: myPart ? Number(myPart.priceMxn) : (isCreator ? eventPrice(e) : undefined),
      myPackagePrice: packagePriceFrom(myPart, e, user ? user.id : null),
    });
  }
  // Por si el borrado de un caducado falló, que no salga en la lista.
  // Álbum oculto: solo lo ve el dueño (en sus listas sale con la
  // etiqueta "Oculto"); para los demás no existe. Si el dueño oculta
  // un evento compartido que él creó, los participantes tampoco lo ven.
  return { status: 200, data: { events: out.filter(e => (!e.isHidden || (user && user.isOwner)) && (!e.expiresAt || new Date(e.expiresAt).getTime() > Date.now())) } };
}

async function createEvent(store, user, body) {
  requirePhotographer(user);
  const name = String(body.name || '').trim();
  if (!name) throw err(400, 'El evento necesita un nombre.');
  // Álbum exclusivo OnlyClick: SOLO el dueño puede marcarlo (otros
  // fotógrafos ni siquiera ven la casilla; si la mandan a mano se ignora).
  // Un álbum exclusivo siempre es GRATIS y sin precio: el organizador le
  // paga directo al dueño, fuera de OnlyClick.
  const isExclusive = user.isOwner && body.isExclusive === true;
  // Álbum "Próximo evento": SOLO el dueño puede marcarlo (mismo patrón
  // que el exclusivo: si otro fotógrafo lo manda a mano, se ignora).
  // Se publica la portada, el título y la fecha con la etiqueta
  // "Próximo evento", sin precio y sin abrirse; cuando suba las fotos el
  // dueño lo quita en Gestión (set-event-upcoming) y el álbum se vuelve
  // normal. La caducidad de 60 días sigue contando desde la fecha del
  // evento, igual que siempre.
  const isUpcoming = user.isOwner && body.isUpcoming === true;
  // Álbum OFICIAL OnlyClick (2026-12-13): SOLO el dueño lo crea directo
  // (o nace al aprobar una sugerencia de fotógrafo). Cualquier
  // fotógrafo aprobado puede subir fotos ahí a SU precio; cada foto es
  // de quien la subió. No se combina con exclusivo (ese es gratis y
  // solo sube el dueño): si vienen los dos, manda el exclusivo.
  const isOfficial = user.isOwner && body.isOfficial === true && !isExclusive;
  const pm = Number(body.priceMxn);
  // Precio mínimo $50 (planes 2026-11-24): solo en eventos de pago
  // (no exclusivo ni freeMode). Sin precio y no siendo dueño, el
  // default pasa de $20 a $50; el dueño sigue pudiendo poner $20 (o lo
  // que quiera) y los precios ya guardados no se reescriben.
  const paidEvent = !isExclusive && (isOfficial || body.freeMode === false);
  if (paidEvent && Number.isFinite(pm) && pm >= 1 && pm <= 5000) enforceMinPrice(user, pm);
  const defaultPrice = isOfficial ? MIN_PHOTO_PRICE_MXN : (paidEvent && !user.isOwner ? MIN_PHOTO_PRICE_MXN : 20);
  const ev = await store.createEvent({
    photographerId: user.id, name, sport: String(body.sport || 'Carrera'),
    eventDate: String(body.eventDate || ''), location: String(body.location || ''),
    freeMode: isExclusive ? true : (isOfficial ? false : body.freeMode !== false),
    priceMxn: isExclusive ? 0 : ((Number.isFinite(pm) && pm >= 1 && pm <= 5000) ? pm : defaultPrice),
    isExclusive, isUpcoming, isOfficial,
  });
  // El creador ya es participante de su evento, con el precio del evento.
  try { await store.joinEvent(ev.id, user.id, ev.priceMxn); } catch (_) {}
  return { status: 201, data: { event: ev } };
}

async function getEvent(store, user, eventId, query) {
  await expireOldEvents(store);
  const ev = await store.getEvent(eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  // Álbum caducado: se borra y ya no se puede abrir.
  const exp = eventExpiresAt(ev);
  if (exp && new Date(exp).getTime() <= Date.now()) {
    try { await store.deleteEvent(ev.id); } catch (_) {}
    throw err(404, 'Este álbum ya caducó.');
  }
  // Álbum oculto: solo el dueño lo puede abrir (también por link directo).
  assertEventVisible(user, ev);
  // Álbum "Próximo evento": solo el dueño lo puede abrir (para subir
  // fotos y gestionarlo); para los demás no se abre todavía.
  if (ev.isUpcoming && !(user && user.isOwner)) throw err(404, 'Este álbum aún no tiene fotos. Las fotos estarán disponibles después de la carrera.');
  // Cinco lecturas independientes: a la vez (antes iban una tras otra y
  // abrir la galería tardaba).
  const [photos, userDownloads, photographer, parts, allPhotographers] = await Promise.all([
    store.listPhotos(eventId),
    user ? store.listDownloadsByUser(user.id) : Promise.resolve([]),
    store.findUserById(ev.photographerId),
    store.listParticipants(eventId).catch(() => []),
    store.listPhotographers(),
  ]);
  const owned = new Set();
  for (const d of userDownloads || []) owned.add(d.photoId);
  const users = new Map((allPhotographers || []).map(u => [u.id, u]));
  // Cada foto lleva su autor, su precio y la propina DE SU fotógrafo.
  const enriched = photos.map(p => {
    const pid = photoOwnerId(p, ev);
    const u = pid != null ? users.get(pid) : null;
    const part = pid != null ? parts.find(pt => Number(pt.photographerId) === pid) : null;
    return {
      ...p, photographerId: pid, photographerName: displayNameFor(u),
      priceMxn: part ? Number(part.priceMxn) : eventPrice(ev),
      packagePriceMxn: ev.freeMode ? null : packagePriceFrom(part, ev, pid),
      tipClabe: u ? (u.tipClabe || '') : '', tipName: displayNameFor(u),
      owned: owned.has(p.id), filePath: undefined, storagePath: undefined, thumbPath: undefined,
    };
  });
  const partRows = parts.length ? parts : [{ photographerId: ev.photographerId, priceMxn: ev.priceMxn, joinedAt: ev.createdAt }];
  // Paginación opcional (el álbum pide de 60 en 60, Orlan 2026-11-22):
  // con limit/offset se devuelve solo esa página y totalPhotos con el
  // total del álbum. Sin ellos se devuelven todas, como antes (la
  // lectura de dorsales y Revisar dorsales las necesitan completas).
  const qLimit = query ? Number(query.limit) : NaN;
  const qOffset = query ? Number(query.offset) : NaN;
  const limit = Number.isFinite(qLimit) && qLimit > 0 ? Math.min(Math.floor(qLimit), 200) : null;
  const offset = Number.isFinite(qOffset) && qOffset >= 0 ? Math.floor(qOffset) : 0;
  const page = limit == null ? enriched : enriched.slice(offset, offset + limit);
  const myPart = user ? parts.find(pt => Number(pt.photographerId) === user.id) : null;
  const isCreator = user ? ev.photographerId === user.id : false;
  return { status: 200, data: {
    event: ev,
    photographerName: photographer ? displayNameFor(photographer) : '',
    photos: page,
    totalPhotos: enriched.length,
    tipClabe: photographer ? (photographer.tipClabe || '') : '',
    tipName: photographer ? displayNameFor(photographer) : '',
    participants: partRows.map(pt => {
      const u = users.get(Number(pt.photographerId));
      return { photographerId: Number(pt.photographerId), displayName: displayNameFor(u), photoCount: photos.filter(p => photoOwnerId(p, ev) === Number(pt.photographerId)).length, priceMxn: Number(pt.priceMxn), packagePriceMxn: ev.freeMode ? null : packagePriceFrom(pt.packagePriceMxn !== undefined || parts.length ? pt : null, ev, Number(pt.photographerId)) };
    }),
    isShared: parts.length > 1,
    isOfficial: !!ev.isOfficial || (photographer ? !!photographer.isOwner : false),
    isParticipant: isCreator || !!myPart,
    myPrice: myPart ? Number(myPart.priceMxn) : (isCreator ? eventPrice(ev) : null),
    myPackagePrice: packagePriceFrom(myPart, ev, user ? user.id : null),
  } };
}

async function uploadPhoto(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(body.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  // Subir a un evento compartido: el creador o cualquier participante.
  // Álbum OFICIAL (2026-12-13): cualquier fotógrafo aprobado sube
  // directo desde su panel, sin unirse antes a mano: al subir la
  // primera foto queda participante con el precio que traiga la
  // subida (mínimo $50; sin precio, $50). Cada foto sigue siendo de
  // quien la subió: venta, comisión y pago van a ese fotógrafo.
  let part = ev.photographerId !== user.id ? await store.getParticipant(ev.id, user.id).catch(() => null) : null;
  if (ev.photographerId !== user.id && !part && ev.isOfficial && !ev.isExclusive) {
    const joinPrice = validPrice(body.priceMxn != null ? body.priceMxn : body.price) || MIN_PHOTO_PRICE_MXN;
    enforceMinPrice(user, joinPrice);
    part = await store.joinEvent(ev.id, user.id, joinPrice);
  }
  if (ev.photographerId !== user.id && !part) throw err(403, 'No participas en ese evento. Únete primero desde el evento.');
  // Álbum exclusivo OnlyClick: SOLO el creador (dueño) sube fotos; ni
  // siquiera un participante (que no puede haber: nadie se puede unir).
  if (ev.isExclusive && ev.photographerId !== user.id) throw err(403, 'Este álbum es exclusivo OnlyClick: solo el dueño sube fotos.');
  const dataBase64 = String(body.dataBase64 || '');
  if (!dataBase64) throw err(400, 'No llegó ninguna foto.');
  const fileBuffer = Buffer.from(dataBase64, 'base64');
  if (fileBuffer.length === 0 || fileBuffer.length > 10 * 1024 * 1024) throw err(400, 'La foto está vacía o pesa más de 10 MB.');
  const mimeType = String(body.mimeType || 'image/jpeg');
  if (!mimeType.startsWith('image/')) throw err(400, 'El archivo no es una imagen.');
  const bibs = Array.isArray(body.bibs) ? body.bibs.map(normBib).filter(Boolean) : (body.bibs ? [normBib(body.bibs)] : []);
  // Miniatura opcional (la genera el cliente en 400px): si viene inválida
  // o muy grande se ignora sin romper la subida.
  let thumbBuffer = null;
  const thumbBase64 = String(body.thumbBase64 || '');
  if (thumbBase64) {
    const buf = Buffer.from(thumbBase64, 'base64');
    if (buf.length > 0 && buf.length <= 1024 * 1024) thumbBuffer = buf;
  }
  // La foto queda a nombre de QUIEN LA SUBE (de la sesión, nunca de lo
  // que mande el cliente): así cada quien cobra sus fotos en el evento.
  // Metadatos de la foto (resolución y tamaño): los manda el cliente al
  // subir, para la vista ampliada. Si no vienen, la vista ampliada los
  // calcula sola la primera vez (/api/photo-meta).
  const widthPx = Number(body.widthPx) || null;
  const heightPx = Number(body.heightPx) || null;
  const sizeKb = Number(body.sizeKb) || null;
  // Tope de subidas por plan (2026-11-24): el dueño no tiene tope. El
  // conteo es por fotos CREADAS en el mes calendario (UTC): borrar no
  // libera tope. Si el store no tiene el método, se cae a 0 y la subida
  // no se bloquea (patrón tryStore).
  if (!user.isOwner) {
    const ep = effectivePlan(user);
    const used = await uploadsUsedInPeriod(store, user, ep);
    const capTotal = ep.uploadCap + await extraPhotosThisMonth(store, user.id, null, user, ep);
    if (used >= capTotal) throw err(403, 'Llegaste a tu tope de ' + capTotal + ' fotos este mes (plan ' + ep.label + '). Sube de plan, renueva tu plan para reiniciar tu conteo, compra un bloque extra de 1,000 fotos por $99 en Mi plan, o espera al próximo mes.');
  }
  // ¿Es la PRIMERA foto del evento? Si sí, hay atletas esperando el
  // aviso "Avísame cuando haya fotos": se les avisa una sola vez.
  const hadPhotos = (await store.listPhotos(ev.id).catch(() => [])).length > 0;
  const photo = await store.createPhoto({ eventId: ev.id, filename: String(body.filename || 'foto.jpg'), mimeType, bibs, price: ev.isExclusive ? 0 : Number(body.price || 0), photographerId: user.id, fileBuffer, thumbBuffer, widthPx, heightPx, sizeKb });
  if (!hadPhotos) { try { await notifyPhotoAlerts(store, ev.id); } catch (_) { /* el aviso nunca rompe la subida */ } }
  return { status: 201, data: { photo: { ...photo, filePath: undefined, storagePath: undefined, thumbPath: undefined } } };
}

// ---- Miniaturas de galería para fotos viejas (backfill) ----
// Las fotos subidas antes del 2026-11-15 no tienen miniatura: la galería
// pide /api/photo?thumb=1 y el servidor cae a la foto completa (~300 KB),
// y eso es lo que se comió la cuota de egress de Supabase (5.93/5 GB en
// el ciclo 12 nov-12 dic 2026; gracia hasta el 17 dic, luego 402).
// Este endpoint (SOLO el dueño) genera la miniatura de 400px (~30-50 KB)
// de las fotos que aún no tienen, en lotes pequeños para no pasar el
// límite de 10 s de Vercel. Idempotente y reanudable: salta las fotos que
// ya tienen miniatura y devuelve nextCursor para seguir; si se cierra la
// página, lo ya guardado queda y al darle otra vez continúa.
// El original NUNCA se toca: la vista ampliada, la descarga y la compra
// siguen usando la foto completa; la marca de agua no cambia.
const BACKFILL_BATCH_DEFAULT = 6;
const BACKFILL_BATCH_MAX = 10;

async function backfillThumbs(store, user, body) {
  requireOwner(user);
  const { makeThumb, thumbsAvailable } = require('./thumbs');
  if (!thumbsAvailable()) throw err(500, 'Falta jpeg-js en el servidor para generar miniaturas.');
  const hasEventId = body.eventId != null && body.eventId !== '';
  const eventId = hasEventId ? Number(body.eventId) : null;
  if (hasEventId && !Number.isFinite(eventId)) throw err(400, 'eventId no válido.');
  const limit = Math.min(BACKFILL_BATCH_MAX, Math.max(1, Number(body.limit) || BACKFILL_BATCH_DEFAULT));
  const cursor = Number(body.cursor) || 0; // último id procesado (exclusivo)
  let photos;
  if (eventId != null) {
    const ev = await store.getEvent(eventId);
    if (!ev) throw err(404, 'Evento no encontrado.');
    photos = await store.listPhotos(eventId);
  } else {
    const events = await store.listEvents();
    photos = [];
    for (const ev of events) photos.push(...(await store.listPhotos(ev.id)));
  }
  // Solo las que aún no tienen miniatura, en orden de id, después del cursor.
  const missing = photos.filter(p => !p.thumbPath).sort((a, b) => a.id - b.id).filter(p => p.id > cursor);
  const totalMissing = missing.length;
  const batch = missing.slice(0, limit);
  const created = [];
  const skipped = [];
  const failed = [];
  await Promise.all(batch.map(async (p) => {
    try {
      const mime = String(p.mimeType || '');
      if (mime.toLowerCase() !== 'image/jpeg' && mime.toLowerCase() !== 'image/jpg') { skipped.push({ id: p.id, reason: 'no-jpeg' }); return; }
      const bytes = await store.readPhotoBytes(p);
      const thumb = makeThumb(bytes, mime);
      if (!thumb) { skipped.push({ id: p.id, reason: 'sin-miniatura' }); return; }
      const thumbPath = await store.saveThumbBuffer(p.id, thumb.buffer);
      await store.setPhotoThumb(p.id, thumbPath);
      created.push(p.id);
    } catch (e) {
      failed.push({ id: p.id, reason: e && e.message ? String(e.message).slice(0, 120) : 'error' });
    }
  }));
  const lastId = batch.length ? batch[batch.length - 1].id : cursor;
  const remaining = Math.max(0, totalMissing - batch.length);
  return { status: 200, data: { ok: true, eventId, processed: batch.length, created: created.length, skipped: skipped.length, failed, nextCursor: remaining > 0 ? lastId : null, done: remaining === 0, remaining } };
}

// ---- "Avísame cuando haya fotos" + metadatos + carrito compartido ----
// Ideas de ZebraSnap (aprobadas por Orlan 2026-11-17): en eventos SIN
// fotos todavía, el atleta deja su correo y recibe UN aviso cuando el
// fotógrafo sube las primeras fotos. La vista ampliada muestra
// resolución y tamaño. El carrito y una foto se pueden compartir por
// link (WhatsApp) para que otra persona los vea y compre.

// POST /api/subscribe-photo-alert { eventId, email } — público, sin
// sesión. Si el evento YA tiene fotos, no se guarda nada: se devuelve
// hasPhotos para que el frontend le diga al atleta que ya puede buscar.
// Un correo por evento (la base lo deduplica); si la tabla aún no
// existe en vivo (falta correr sql/zebrasnap-ideas.sql), se avisa con
// 503 en vez de romper.
async function subscribePhotoAlert(store, user, body) {
  const email = String(body.email || '').trim().toLowerCase();
  const eventId = Number(body.eventId);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err(400, 'Escribe un correo válido.');
  if (!eventId) throw err(400, 'Falta el evento.');
  const ev = await store.getEvent(eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  // No se deja suscribir (ni se revela si tiene fotos) a un álbum oculto.
  assertEventVisible(user, ev);
  const count = (await store.listPhotos(eventId).catch(() => [])).length;
  if (count > 0) return { status: 200, data: { ok: true, hasPhotos: true, eventId } };
  let sub;
  try { sub = await store.createPhotoAlert({ eventId, email }); }
  catch (e) {
    if (/photo_alerts/i.test(e.message || '')) throw err(503, 'El aviso por correo aún no está activado.');
    throw e;
  }
  return { status: 200, data: { ok: true, hasPhotos: false, eventId, already: !!sub.already } };
}

// Aviso a los atletas que dejaron su correo en un evento sin fotos.
// Se llama desde uploadPhoto cuando llega la PRIMERA foto del evento.
// Primero se marcan como avisados (reclamar) y luego se manda el correo:
// si dos subidas llegan juntas, solo una avisa. Los correos van en
// paralelo con un tope total de 4 s (igual que los avisos de venta); si
// el correo falla, no se reintenta y la subida no se rompe. Nunca se
// avisa a Orlan: solo a los correos que lo pidieron.
async function notifyPhotoAlerts(store, eventId) {
  let pending;
  try { pending = await store.listPendingAlerts(eventId); } catch (_) { return; }
  if (!pending.length) return;
  const ids = pending.map(a => a.id);
  try { await store.markAlertsNotified(ids); } catch (_) { return; }
  const ev = await store.getEvent(eventId).catch(() => null);
  const base = publicBase();
  const eventName = ev ? ev.name : 'tu evento';
  await Promise.race([
    Promise.allSettled(pending.map(a => sendEmail({
      to: a.email,
      subject: `¡Ya hay fotos de ${eventName} en OnlyClick!`,
      text: `Hola,\n\n¡Ya publicaron fotos de ${eventName} en OnlyClick! Búscalas por tu dorsal o tu selfie aquí:\n${base}/?event=${eventId}\n\nSi no sales en las fotos, es que el fotógrafo todavía está subiendo más. Vuelve a revisar en un rato.`,
    }))),
    new Promise(r => setTimeout(r, 4000)),
  ]).catch(() => {});
}

// Resolución y tamaño de una foto, sin decodificarla entera: lee solo la
// cabecera (JPEG: marcador SOF; PNG: IHDR; GIF: cabecera). Devuelve null
// si no se puede leer (p. ej. WebP).
function imageDimensions(buf, mimeType) {
  try {
    if (!buf || buf.length < 10) return null;
    const m = String(mimeType || '').toLowerCase();
    if (m === 'image/png' && buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (m === 'image/gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    // JPEG: SOI (FFD8) y luego marcadores; SOF0/1/2 traen alto y ancho.
    if (buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xFF) return null;
      const code = buf[off + 1];
      if (code === 0xD8 || code === 0x01 || (code >= 0xD0 && code <= 0xD7)) { off += 2; continue; }
      const len = buf.readUInt16BE(off + 2);
      if (code === 0xC0 || code === 0xC1 || code === 0xC2) {
        return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      off += 2 + len;
    }
    return null;
  } catch (_) { return null; }
}

// GET /api/photo-meta?id=... — público (solo metadatos, nada sensible).
// Devuelve nombre de archivo, resolución y tamaño en KB. Si la foto no
// trae los datos guardados (fotos viejas), se calculan leyendo la foto
// UNA vez y se guardan para no volver a leerla. Si no se pueden
// calcular, se devuelven en null y la vista ampliada muestra "—".
async function photoMeta(store, query) {
  const id = Number((query && query.id) || 0);
  if (!id) throw err(400, 'Falta la foto.');
  const photo = await store.getPhoto(id);
  if (!photo) throw err(404, 'Foto no encontrada.');
  let widthPx = photo.widthPx || null;
  let heightPx = photo.heightPx || null;
  let sizeKb = photo.sizeKb || null;
  if (!widthPx || !heightPx || !sizeKb) {
    try {
      const bytes = await store.readPhotoBytes(photo);
      sizeKb = Math.max(1, Math.round(bytes.length / 1024));
      const dims = imageDimensions(bytes, photo.mimeType);
      if (dims) { widthPx = dims.width; heightPx = dims.height; }
      try { await store.updatePhoto(id, { widthPx, heightPx, sizeKb }); } catch (_) { /* sin guardar: se devuelve igual */ }
    } catch (_) { /* sin metadatos: se devuelven los que haya */ }
  }
  return { status: 200, data: { id: photo.id, filename: photo.filename, mimeType: photo.mimeType, widthPx, heightPx, sizeKb } };
}

// GET /api/shared-cart?ids=1,2,3 — público, sin sesión (el link se manda
// por WhatsApp a quien sea, tenga cuenta o no). Devuelve las fotos con
// su precio ACTUAL (se recalcula en vivo, como en el checkout) y los ids
// que ya no existen o ya no están en un evento (missing). Las fotos de un
// álbum ya caducado (fecha del evento + 60 días, decisión de Orlan
// 2026-11-17: el link caduca junto con el álbum) van aparte en `expired`
// para que el frontend diga que caducó en vez de "ya no existe". El link
// en sí no lleva fecha: la caducidad se decide al abrirlo, desde la fecha
// del evento. Máximo 100 ids (límite del carrito).
async function sharedCart(store, query) {
  const ids = String((query && query.ids) || '').split(',').map(s => Number(s)).filter(n => Number.isFinite(n) && n > 0);
  if (!ids.length) throw err(400, 'Faltan las fotos.');
  const uniq = [...new Set(ids)].slice(0, 100);
  const users = new Map((await store.listPhotographers()).map(u => [u.id, u]));
  const photos = [];
  const missing = [];
  const expired = [];
  for (const id of uniq) {
    const p = await store.getPhoto(id);
    if (!p) { missing.push(id); continue; }
    const ev = await store.getEvent(p.eventId);
    if (!ev) { missing.push(id); continue; }
    // Foto de un álbum oculto en un carrito compartido: el link es
    // público y no lleva sesión, así que no se puede saber si quien lo
    // abre es el dueño; se trata como si ya no existiera.
    // Lo mismo para un álbum "Próximo evento": aún no hay fotos que ver.
    if (ev.isHidden || ev.isUpcoming) { missing.push(id); continue; }
    const exp = eventExpiresAt(ev);
    if (exp && new Date(exp).getTime() <= Date.now()) { expired.push(id); continue; }
    const parts = await store.listParticipants(ev.id).catch(() => []);
    const pid = photoOwnerId(p, ev);
    const u = pid != null ? users.get(pid) : null;
    const part = pid != null ? parts.find(pt => Number(pt.photographerId) === pid) : null;
    const qUntil = qualityAvailableUntil(p, ev, null); photos.push({ ...p, qualityAvailableUntil: qUntil, qualityAvailable: !!qUntil && Date.now() <= new Date(qUntil).getTime(), photographerId: pid, photographerName: displayNameFor(u), eventName: ev.name, freeMode: ev.freeMode, priceMxn: part ? Number(part.priceMxn) : eventPrice(ev), filePath: undefined, storagePath: undefined, thumbPath: undefined });
  }
  return { status: 200, data: { photos, missing, expired } };
}

async function searchBib(store, user, query) {
  const bib = normBib(query.bib);
  if (!bib) throw err(400, 'Escribe un dorsal.');
  const eventId = query.eventId ? Number(query.eventId) : null;
  const events = eventId ? [await store.getEvent(eventId)].filter(Boolean) : await store.listEvents();
  const users = new Map((await store.listPhotographers()).map(u => [u.id, u]));
  const owned = new Set();
  if (user) for (const d of await store.listDownloadsByUser(user.id)) owned.add(d.photoId);
  const out = [];
  for (const ev of events) {
    // Búsqueda por dorsal no devuelve fotos de álbumes ocultos (salvo al dueño).
    if (isEventHiddenFor(user, ev)) continue;
    // Ni de álbumes "Próximo evento" (salvo al dueño): aún no hay fotos.
    if (ev.isUpcoming && !(user && user.isOwner)) continue;
    const parts = await store.listParticipants(ev.id).catch(() => []);
    const priceByPh = new Map(parts.map(pt => [Number(pt.photographerId), Number(pt.priceMxn)]));
    const partByPh = new Map(parts.map(pt => [Number(pt.photographerId), pt]));
    for (const p of await store.listPhotos(ev.id)) {
      if ((p.bibs || []).map(normBib).includes(bib)) {
        const pid = photoOwnerId(p, ev);
        const u = pid != null ? users.get(pid) : null;
        out.push({ ...p, photographerId: pid, photographerName: displayNameFor(u), eventName: ev.name, freeMode: ev.freeMode, priceMxn: (pid != null && priceByPh.has(pid)) ? priceByPh.get(pid) : eventPrice(ev), packagePriceMxn: ev.freeMode ? null : packagePriceFrom(pid != null ? (partByPh.get(pid) || null) : null, ev, pid), owned: owned.has(p.id), tipClabe: u ? (u.tipClabe || '') : '', tipName: displayNameFor(u), filePath: undefined, storagePath: undefined, thumbPath: undefined });
      }
    }
  }
  return { status: 200, data: { bib, photos: out } };
}

// Registrar descarga gratis (eventos en modo gratis). El cobro real de
// eventos de pago es con Clip (POST /api/checkout-create); la ruta
// simulada /api/purchase se desactivó para que nadie descargue sin pagar.
async function claimPhotos(store, user, body, paid) {
  requireUser(user);
  const ids = (Array.isArray(body.photoIds) ? body.photoIds : [body.photoId]).map(Number).filter(Boolean);
  if (!ids.length) throw err(400, 'No hay fotos seleccionadas.');
  const claimed = [];
  for (const id of ids) {
    const photo = await store.getPhoto(id);
    if (!photo) continue;
    const ev = await store.getEvent(photo.eventId);
    if (!ev) continue;
    // Descarga gratis de un álbum oculto: solo el dueño.
    if (isEventHiddenFor(user, ev)) continue;
    // Álbum "Próximo evento": tampoco se registra descarga (salvo al dueño);
    // si no, se podría pagar una foto que luego no se puede descargar.
    if (ev.isUpcoming && !(user && user.isOwner)) continue;
    if (paid && ev.freeMode) throw err(400, 'Ese evento es gratis, no se cobra.');
    if (!paid && !ev.freeMode) throw err(400, 'Ese evento es de pago.');
    if (await store.hasDownload(user.id, id)) { claimed.push(id); continue; }
    await store.addDownload({ userId: user.id, photoId: id, eventId: ev.id, amount: paid ? Number(photo.price || 0) : 0 });
    claimed.push(id);
  }
  return { status: 200, data: { claimed, count: claimed.length } };
}

async function listPurchases(store, user) {
  requireUser(user);
  await expireOldEvents(store);
  const downloads = await store.listDownloadsByUser(user.id);
  // Panel rápido 2026-11-19 (D22): ANTES cada descarga pedía su foto,
  // su evento y su fotógrafo una por una (3 consultas por fila, en
  // serie). AHORA las tres cosas salen en lote (3 consultas en total);
  // si el store no tiene los métodos nuevos, una por una como antes.
  const photoIds = [...new Set(downloads.map(d => d.photoId))].filter(id => Number.isInteger(id));
  const eventIds = [...new Set(downloads.map(d => d.eventId))].filter(id => Number.isInteger(id));
  const photoRows = await tryStore(store, 'listPhotosByIds', photoIds);
  const eventRows = photoRows ? await tryStore(store, 'listEventsByIds', eventIds) : null;
  const photoById = photoRows ? new Map(photoRows.map(p => [p.id, p])) : null;
  const eventById = eventRows ? new Map(eventRows.map(e => [e.id, e])) : null;
  const pids = (photoById && eventById)
    ? [...new Set(downloads.map(d => { const p = photoById.get(d.photoId); if (!p) return null; return photoOwnerId(p, eventById.get(p.eventId)); }).filter(id => id != null))]
    : [];
  const userRows = (photoById && eventById) ? await tryStore(store, 'findUsersByIds', pids) : null;
  const userById = userRows ? new Map(userRows.filter(Boolean).map(u => [u.id, u])) : null;
  const photos = [];
  for (const d of downloads) {
    let p, ev, u;
    if (photoById && eventById && userById) {
      p = photoById.get(d.photoId); if (!p) continue;
      ev = eventById.get(d.eventId);
      const pid0 = photoOwnerId(p, ev);
      u = pid0 != null ? (userById.get(pid0) || null) : null;
    } else {
      p = await store.getPhoto(d.photoId); if (!p) continue;
      ev = await store.getEvent(d.eventId);
      const pid0 = photoOwnerId(p, ev);
      u = pid0 != null ? await store.findUserById(pid0) : null;
    }
    const pid = photoOwnerId(p, ev);
    const qUntil = qualityAvailableUntil(p, ev, d); photos.push({ ...p, qualityAvailableUntil: qUntil, qualityAvailable: !!qUntil && Date.now() <= new Date(qUntil).getTime(), photographerId: pid, photographerName: displayNameFor(u), eventName: ev ? ev.name : '', expiresAt: ev ? eventExpiresAt(ev) : null, freeMode: ev ? ev.freeMode : true, owned: true, amount: d.amount, downloadedAt: d.createdAt, filePath: undefined, storagePath: undefined, thumbPath: undefined });
  }
  return { status: 200, data: { photos } };
}

async function listSales(store, user) {
  requirePhotographer(user);
  const downloads = await store.listAllDownloads();
  // ANTES: por cada descarga se pedía la foto, el evento y el comprador
  // uno por uno (3 consultas por fila; con 178 descargas eran ~534
  // consultas seguidas y la pestaña de ventas tardaba muchísimo).
  // AHORA: todo se trae en bloque — una lista de eventos, las fotos de
  // cada evento distinto una sola vez, y los compradores distintos en
  // paralelo — y el resto se resuelve en memoria.
  const eventIds = [...new Set(downloads.map(d => d.eventId).filter(id => Number.isInteger(id)))];
  // Panel rápido 2026-11-19 (D22): las fotos de todos los eventos en
  // UNA consulta .in() (antes una por evento); si el store no tiene el
  // método nuevo, una por evento como antes.
  const [events, photoRows] = await Promise.all([
    store.listEvents(),
    (async () => {
      const batched = await tryStore(store, 'listPhotosByEventIds', eventIds);
      if (batched) return batched;
      return (await Promise.all(eventIds.map(id => store.listPhotos(id)))).flat();
    })(),
  ]);
  const photos = new Map();
  for (const ph of photoRows || []) photos.set(ph.id, ph);
  const eventById = new Map((events || []).map(e => [e.id, e]));
  // Cada fotógrafo ve SOLO las descargas de SUS FOTOS (en eventos
  // compartidos, las fotos de los demás no son suyas); el dueño ve todas.
  let mine = downloads;
  if (!user.isOwner) {
    mine = downloads.filter(d => {
      const ph = photos.get(d.photoId);
      if (!ph) return false;
      return photoOwnerId(ph, eventById.get(ph.eventId)) === user.id;
    });
  }
  const buyerIds = [...new Set(mine.map(d => d.userId).filter(id => Number.isInteger(id)))];
  // Panel rápido 2026-11-19 (D22): los compradores distintos en UNA
  // consulta .in() (antes uno por uno); si el store no tiene el método
  // nuevo, uno por uno como antes.
  const buyerRows = await tryStore(store, 'findUsersByIds', buyerIds);
  const buyers = buyerRows || await Promise.all(buyerIds.map(id => store.findUserById(id).catch(() => null)));
  const buyerById = new Map((buyers || []).filter(Boolean).map(u => [u.id, u]));
  const rows = [];
  let revenue = 0, freeCount = 0;
  for (const d of mine) {
    const ph = photos.get(d.photoId); const ev = eventById.get(d.eventId);
    const buyer = buyerById.get(d.userId);
    revenue += Number(d.amount || 0); if (!d.amount) freeCount += 1;
    rows.push({ id: d.id, photoId: d.photoId, eventId: d.eventId, eventName: ev ? ev.name : '', bibs: ph ? ph.bibs : [], buyerName: buyer ? buyer.name : '', amount: d.amount, createdAt: d.createdAt });
  }
  return { status: 200, data: { sales: rows, totalDownloads: rows.length, freeDownloads: freeCount, revenue } };
}

// ---- Estadísticas del fotógrafo (vistas) ----
// Las vistas se cuentan SOLO desde que se activa el registro: lo de
// antes no se puede recuperar. viewerKey es anónimo ('v:…' del navegador
// o 'u:<id>' con sesión): nunca se guarda el nombre de quien solo mira.
function cleanViewerKey(k) {
  const s = String(k || '').trim();
  if (!s || s.length > 64 || !/^[A-Za-z0-9:_-]+$/.test(s)) return null;
  return s;
}

async function trackView(store, user, body) {
  const kind = String(body.kind || '');
  if (kind !== 'photo' && kind !== 'event' && kind !== 'search') throw err(400, 'Tipo de vista no válido.');
  let photoId = null, eventId = null, bib = '';
  if (kind === 'photo') {
    photoId = Number(body.photoId);
    if (!Number.isInteger(photoId)) throw err(400, 'Falta la foto.');
    const p = await store.getPhoto(photoId);
    if (!p) throw err(404, 'Foto no encontrada.');
    eventId = p.eventId;
  } else if (kind === 'event') {
    eventId = Number(body.eventId);
    if (!Number.isInteger(eventId)) throw err(400, 'Falta el evento.');
    const ev = await store.getEvent(eventId);
    if (!ev) throw err(404, 'Evento no encontrado.');
  } else {
    bib = normBib(body.bib);
    if (!bib || bib.includes('@')) throw err(400, 'Escribe solo tu número de dorsal, sin correo.');
    if (body.eventId != null && body.eventId !== '') {
      const ev = await store.getEvent(Number(body.eventId));
      if (ev) eventId = ev.id;
    }
  }
  const viewerKey = (user && user.id) ? ('u:' + user.id) : (cleanViewerKey(body.viewerKey) || 'anon');
  const v = { kind, photoId, eventId, bib, viewerKey };
  if (await store.hasViewToday(v)) return { status: 200, data: { ok: true, counted: false } };
  await store.recordView(v);
  return { status: 200, data: { ok: true, counted: true } };
}

async function listStats(store, user) {
  requirePhotographer(user);
  // Tres listas independientes: se piden a la vez, no una tras otra.
  let [views, downloads, events] = await Promise.all([store.listViews(), store.listAllDownloads(), store.listEvents()]);
  if (!user.isOwner) {
    // Cada fotógrafo ve SOLO las estadísticas de sus eventos: los que
    // creó y los compartidos en los que participa. El dueño ve todas.
    // Las vistas sin evento (búsqueda global) no se pueden atribuir y no
    // se cuentan para nadie más.
    const joined = new Set(await store.listJoinedEventIds(user.id).catch(() => []));
    const own = new Set(events.filter(e => e.photographerId === user.id || joined.has(e.id)).map(e => e.id));
    events = events.filter(e => own.has(e.id));
    views = views.filter(v => v.eventId != null && own.has(v.eventId));
    downloads = downloads.filter(d => own.has(d.eventId));
  }
  const photos = new Map();
  // Panel rápido 2026-11-19 (D22): las fotos de todos los eventos en
  // UNA consulta .in() (antes una por evento); si el store no tiene el
  // método nuevo, una por evento como antes.
  const photoRows = await tryStore(store, 'listPhotosByEventIds', events.map(ev => ev.id));
  if (photoRows) { for (const p of photoRows) photos.set(p.id, p); }
  else { for (const list of await Promise.all(events.map(ev => store.listPhotos(ev.id)))) for (const p of list || []) photos.set(p.id, p); }
  const eventById = new Map(events.map(e => [e.id, e]));
  if (!user.isOwner) {
    // En un evento compartido: las descargas y las vistas de FOTO son
    // de quien subió esa foto (las visitas al evento sí se ven para
    // todos los participantes, porque el evento también es suyo).
    downloads = downloads.filter(d => {
      const p = photos.get(d.photoId);
      if (!p) return false;
      const ev = eventById.get(p.eventId);
      return photoOwnerId(p, ev) === user.id;
    });
    views = views.filter(v => {
      if (v.kind !== 'photo' || v.photoId == null) return true;
      const p = photos.get(v.photoId);
      if (!p) return false;
      const ev = eventById.get(p.eventId);
      return photoOwnerId(p, ev) === user.id;
    });
  }
  let photoViews = 0, eventViews = 0;
  const viewers = new Set();
  const perEvent = new Map();
  for (const ev of events) perEvent.set(ev.id, { eventId: ev.id, name: ev.name, photoCount: ev.photoCount || 0, photoViews: 0, uniqueViewers: new Set(), eventViews: 0, downloads: 0, revenue: 0 });
  const photoViewCount = new Map(), photoDlCount = new Map(), bibSearches = new Map();
  for (const v of views) {
    // Toda vista con visitante cuenta como visitante único (foto, evento
    // o búsqueda); por evento solo cuentan sus fotos, sus visitas y sus
    // búsquedas dentro de ese evento.
    if (v.viewerKey) viewers.add(v.viewerKey);
    if (v.kind === 'photo') {
      photoViews += 1;
      if (v.photoId != null) photoViewCount.set(v.photoId, (photoViewCount.get(v.photoId) || 0) + 1);
      if (v.eventId != null && perEvent.has(v.eventId)) {
        const pe = perEvent.get(v.eventId);
        pe.photoViews += 1;
        if (v.viewerKey) pe.uniqueViewers.add(v.viewerKey);
      }
    } else if (v.kind === 'event') {
      eventViews += 1;
      if (v.eventId != null && perEvent.has(v.eventId)) {
        const pe = perEvent.get(v.eventId);
        pe.eventViews += 1;
        if (v.viewerKey) pe.uniqueViewers.add(v.viewerKey);
      }
    } else if (v.kind === 'search') {
      if (v.bib) bibSearches.set(v.bib, (bibSearches.get(v.bib) || 0) + 1);
      if (v.eventId != null && perEvent.has(v.eventId) && v.viewerKey) perEvent.get(v.eventId).uniqueViewers.add(v.viewerKey);
    }
  }
  let totalDownloads = 0, freeDownloads = 0, revenue = 0;
  for (const d of downloads) {
    totalDownloads += 1;
    revenue += Number(d.amount || 0);
    if (!d.amount) freeDownloads += 1;
    if (d.photoId != null) photoDlCount.set(d.photoId, (photoDlCount.get(d.photoId) || 0) + 1);
    if (d.eventId != null && perEvent.has(d.eventId)) {
      const pe = perEvent.get(d.eventId);
      pe.downloads += 1;
      pe.revenue += Number(d.amount || 0);
    }
  }
  // Desempate determinista: a igualdad de vistas, primero la foto con
  // más descargas y luego el id menor (listViews viene en orden
  // descendente, así que sin desempate el orden del empate dependería
  // de qué foto se vio más recientemente).
  const topPhotos = [...photoViewCount.entries()]
    .sort((a, b) => b[1] - a[1] || (photoDlCount.get(b[0]) || 0) - (photoDlCount.get(a[0]) || 0) || a[0] - b[0]).slice(0, 10)
    .map(([photoId, views]) => {
      const p = photos.get(photoId);
      const ev = p ? eventById.get(p.eventId) : null;
      return { photoId, eventId: p ? p.eventId : null, eventName: ev ? ev.name : '', bibs: p ? (p.bibs || []) : [], views, downloads: photoDlCount.get(photoId) || 0 };
    });
  const topBibs = [...bibSearches.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, 10)
    .map(([bib, searches]) => ({ bib, searches }));
  const evRows = [...perEvent.values()].map(pe => ({ eventId: pe.eventId, name: pe.name, photoCount: pe.photoCount, photoViews: pe.photoViews, uniqueViewers: pe.uniqueViewers.size, eventViews: pe.eventViews, downloads: pe.downloads, revenue: pe.revenue }));
  return { status: 200, data: {
    totals: { photoViews, uniqueViewers: viewers.size, eventViews, totalDownloads, freeDownloads, revenue },
    events: evRows,
    topPhotos,
    topBibs,
  } };
}

async function setFreeMode(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(body.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.photographerId !== user.id) throw err(403, 'Ese evento no es tuyo.');
  // Un álbum exclusivo OnlyClick siempre es gratis (el organizador paga
  // directo al dueño): no se puede cambiar a pago.
  if (ev.isExclusive && body.freeMode === false) throw err(400, 'Un álbum exclusivo OnlyClick siempre es gratis.');
  const updated = await store.updateEvent(ev.id, { freeMode: body.freeMode !== false });
  return { status: 200, data: { event: updated } };
}

// POST /api/set-event-hidden { eventId, isHidden } — oculta o muestra un
// álbum. SOLO el dueño (isOwner) y SOLO un álbum que él creó. Un álbum
// oculto es invisible para todos menos el dueño (listas, búsquedas,
// link directo, fotos y portada). Los fotógrafos que participaban en
// ese evento también dejan de verlo.
async function setEventHidden(store, user, body) {
  requireOwner(user);
  const ev = await store.getEvent(body.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.photographerId !== user.id) throw err(403, 'Ese evento no es tuyo.');
  const updated = await store.updateEvent(ev.id, { isHidden: body.isHidden === true });
  return { status: 200, data: { event: updated } };
}

// POST /api/set-event-upcoming { eventId, isUpcoming } — marca o quita
// un álbum como "Próximo evento". SOLO el dueño (isOwner) y SOLO un
// álbum que él creó (mismo patrón que set-event-hidden). Un álbum
// próximo se ve en las listas con la etiqueta "Próximo evento", sin
// precio y sin abrirse para nadie que no sea el dueño; el dueño sí lo
// abre para subir fotos y gestionarlo.
async function setEventUpcoming(store, user, body) {
  requireOwner(user);
  const ev = await store.getEvent(body.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.photographerId !== user.id) throw err(403, 'Ese evento no es tuyo.');
  const updated = await store.updateEvent(ev.id, { isUpcoming: body.isUpcoming === true });
  return { status: 200, data: { event: updated } };
}

async function setTip(store, user, body) {
  requirePhotographer(user);
  const clabe = String(body.clabe || '').replace(/[\s-]/g, '');
  if (clabe && !/^\d{18}$/.test(clabe)) throw err(400, 'La CLABE debe tener 18 dígitos.');
  if (clabe) {
    // Bloqueo: si TODOS sus álbumes son de pago, la cooperación voluntaria
    // está desactivada (el mensaje de propina solo sale en fotos gratis).
    // Sin álbumes todavía, se permite guardarla para cuando cree uno gratis.
    // Quitar la CLABE (vacía) siempre se permite.
    const events = await store.listEvents();
    const joined = new Set(await store.listJoinedEventIds(user.id).catch(() => []));
    const mine = events.filter(e => e.photographerId === user.id || joined.has(e.id));
    if (mine.length && !mine.some(e => e.freeMode)) throw err(400, 'La cooperación voluntaria está desactivada porque tus álbumes son de pago.');
  }
  const updated = await store.setTipClabe(user.id, clabe);
  return { status: 200, data: { tipClabe: updated ? (updated.tipClabe || '') : clabe } };
}

// Quitar una foto de "Mis fotos": solo la ESCONDE de la lista del
// atleta (removed_at); el registro de la descarga NO se borra, así las
// estadísticas y las ganancias la siguen contando (Orlan, 2026-11-20:
// quitar de la lista no debe borrar la venta). La foto del álbum NO se
// borra (sigue en el evento y otros la pueden comprar).
// También se pueden quitar las fotos DE PAGO (Orlan, 2026-11-19): la
// pantalla avisa antes que si la quita, ya no la podrá descargar sin
// volver a pagarla. El que quita es el comprador, con el aviso enfrente.
async function removeDownload(store, user, body) {
  requireUser(user);
  const photoId = Number(body.photoId);
  if (!photoId) throw err(400, 'Falta la foto.');
  const mine = (await store.listDownloadsByUser(user.id)).filter(d => d.photoId === photoId);
  if (!mine.length) throw err(404, 'Esa foto no está en tus fotos.');
  await store.removeDownloadsByUserPhoto(user.id, photoId);
  return { status: 200, data: { ok: true } };
}

async function updatePhoto(store, user, body) {
  requirePhotographer(user);
  const p = await store.getPhoto(body.photoId);
  if (!p) throw err(404, 'Foto no encontrada.');
  const ev = await store.getEvent(p.eventId);
  if (!ev || !(await isPhotoOwner(user, p, ev))) throw err(403, 'Esa foto no es tuya.');
  const patch = {};
  if (body.bibs !== undefined) patch.bibs = (Array.isArray(body.bibs) ? body.bibs : [body.bibs]).map(normBib).filter(Boolean);
  if (body.price !== undefined) patch.price = Number(body.price || 0);
  const updated = await store.updatePhoto(p.id, patch);
  return { status: 200, data: { photo: { ...updated, filePath: undefined, storagePath: undefined, thumbPath: undefined } } };
}

async function deletePhoto(store, user, photoId) {
  requirePhotographer(user);
  const p = await store.getPhoto(photoId);
  if (!p) throw err(404, 'Foto no encontrada.');
  const ev = await store.getEvent(p.eventId);
  if (!ev || !(await isPhotoOwner(user, p, ev))) throw err(403, 'Esa foto no es tuya.');
  // Una foto ya vendida no se borra: quien pagó por ella perdería su
  // acceso. Las descargas gratis no bloquean (la foto solo desaparece
  // de la lista de Mis fotos de quien la guardó gratis).
  if (await store.hasPaidDownload(p.id)) throw err(400, 'Esta foto ya se vendió y no se puede eliminar: alguien ya pagó por ella.');
  // store.deletePhoto borra también sus caras indexadas (Fase 2) y
  // devuelve sus FaceIds: se borran de Rekognition (mejor esfuerzo).
  // Si el borrado de la foto falla, el error se propaga como antes.
  const faceIds = await store.deletePhoto(p.id);
  if (faceIds && faceIds.length) {
    try { await rekognition.deleteFaces(rekognition.collectionIdFor(ev.id), faceIds); } catch (_) {}
  }
  return { status: 200, data: { ok: true } };
}

// Sube una foto aparte como portada del evento (no es una foto del evento:
// no aparece en la galería ni en la búsqueda por dorsal). Si ya había
// portada, la reemplaza y borra el archivo anterior.
async function uploadCover(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(body.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.photographerId !== user.id) throw err(403, 'Ese evento no es tuyo.');
  const dataBase64 = String(body.dataBase64 || '');
  if (!dataBase64) throw err(400, 'No llegó ninguna foto.');
  const fileBuffer = Buffer.from(dataBase64, 'base64');
  if (fileBuffer.length === 0 || fileBuffer.length > 10 * 1024 * 1024) throw err(400, 'La foto está vacía o pesa más de 10 MB.');
  const mimeType = String(body.mimeType || 'image/jpeg');
  if (!mimeType.startsWith('image/')) throw err(400, 'El archivo no es una imagen.');
  await store.setEventCover(ev.id, { fileBuffer, mimeType });
  return { status: 200, data: { ok: true } };
}

// Devuelve los bytes de la portada de un evento (visible para todos).
async function coverFile(store, user, eventId) {
  const ev = await store.getEvent(eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  // Portada de un álbum oculto: no se sirve a nadie que no sea el dueño.
  assertEventVisible(user, ev);
  const cover = await store.getEventCover(eventId);
  if (!cover) throw err(404, 'Este evento no tiene portada.');
  // La portada es igual para todos los que ven el evento (el álbum
  // oculto exige token en la URL, así que su clave de caché es solo del
  // dueño; un anónimo recibe 404 sin headers de caché). Cacheable: true.
  return { status: 200, file: { bytes: cover.bytes, mimeType: cover.mimeType, filename: `onlyclick-portada-${eventId}.jpg`, inline: true, cacheable: true } };
}

// Sube la portada de una carrera de inscripción (v1.1, 2026-11-29): mismo
// patrón que uploadCover — base64 JPEG, máximo 10 MB, solo el
// organizador dueño de la carrera. Si ya había portada, la reemplaza
// y borra el archivo anterior.
async function uploadRaceCover(store, user, body) {
  requireOrganizer(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (Number(race.organizerId) !== user.id && !user.isOwner) throw err(403, 'Esa carrera no es tuya.');
  const dataBase64 = String(body.dataBase64 || '');
  if (!dataBase64) throw err(400, 'No llegó ninguna foto.');
  const fileBuffer = Buffer.from(dataBase64, 'base64');
  if (fileBuffer.length === 0 || fileBuffer.length > 10 * 1024 * 1024) throw err(400, 'La foto está vacía o pesa más de 10 MB.');
  const mimeType = String(body.mimeType || 'image/jpeg');
  if (!mimeType.startsWith('image/')) throw err(400, 'El archivo no es una imagen.');
  const coverPath = await store.setRaceCover(race.id, { fileBuffer, mimeType });
  if (!coverPath) throw err(500, 'No se pudo guardar la portada. Intenta de nuevo.');
  return { status: 200, data: { ok: true } };
}

// Devuelve los bytes de la portada de una carrera (visible para todos:
// la página pública y la tarjeta la muestran sin sesión).
async function raceCoverFile(store, user, raceId) {
  const race = await store.getRace(Number(raceId));
  if (!race || !canSeeRace(user, race)) throw err(404, 'Carrera no encontrada.');
  const cover = await store.getRaceCover(race.id);
  if (!cover) throw err(404, 'Esta carrera no tiene portada.');
  return { status: 200, file: { bytes: cover.bytes, mimeType: cover.mimeType, filename: `onlyclick-portada-carrera-${race.id}.jpg`, inline: true, cacheable: !raceIsHidden(race) } };
}

// Borra un evento completo: sus fotos del bucket (libera espacio),
// sus filas de fotos y descargas (cascada en la base) y el evento.
// Solo el fotógrafo dueño del evento. No se puede deshacer.
async function deleteEvent(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(body.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.photographerId !== user.id) throw err(403, 'Ese evento no es tuyo.');
  const result = await store.deleteEvent(ev.id);
  // Fase 2: al borrar el evento se borra también su colección de caras
  // en Rekognition (mejor esfuerzo: si falla, no rompe el borrado).
  try { await rekognition.deleteCollection(rekognition.collectionIdFor(ev.id)); } catch (_) {}
  return { status: 200, data: { ok: true, photos: result ? (result.photos || 0) : 0 } };
}

// Lee el dorsal de una foto con visión por IA (Gemini, capa gratuita).
// Recibe { photoId } (foto ya subida) o { dataBase64, mimeType } (al subir).
// Sin GEMINI_API_KEY devuelve { ok:false, reason:'no-key' } para que el
// cliente use el OCR local. Siempre responde 200 salvo errores de permiso.
async function readBib(store, user, body) {
  requirePhotographer(user);
  // La llave se pega desde el teléfono y puede traer caracteres invisibles
  // (lo mismo que pasó con la llave de Supabase): se limpia igual.
  const key = (process.env.GEMINI_API_KEY || '').replace(/[^\x20-\x7E]/g, '').trim();
  if (!key) return { status: 200, data: { ok: false, reason: 'no-key' } };
  let buf, mime = 'image/jpeg';
  if (body.photoId) {
    const p = await store.getPhoto(body.photoId);
    if (!p) throw err(404, 'Foto no encontrada.');
    const ev = await store.getEvent(p.eventId);
    if (!ev || !(await isPhotoOwner(user, p, ev))) throw err(403, 'Esa foto no es tuya.');
    buf = await store.readPhotoBytes(p); mime = p.mimeType || mime;
  } else if (body.dataBase64) {
    buf = Buffer.from(String(body.dataBase64), 'base64');
    mime = String(body.mimeType || 'image/jpeg');
  } else throw err(400, 'Falta la foto.');
  if (!buf || !buf.length || buf.length > 10 * 1024 * 1024) throw err(400, 'La foto está vacía o pesa más de 10 MB.');
  const prompt = 'En esta foto de una carrera, lee TODOS los números de dorsal que llevan los corredores en el pecho (puede haber varios corredores). Ignora por completo los números de los anuncios, pancartas, logos y fondo: solo cuentan los dorsales que lleva la gente puesta. Responde solo con este JSON: {"bibs": ["90", "301"]} con los números tal como se ven, sin espacios. Si no se ve ningún dorsal claro, responde {"bibs": []}.';
  // El Lite va primero: cuesta $0.30/millón de tokens de entrada contra
  // $0.75 del 3.8 (2.5x más barato) y el 3.8 sube al doble el 1 ene 2027,
  // así que una carrera de ~580 fotos sale ~$35 MXN en vez de ~$81. Si el
  // Lite falla por saturación (503) o límite (429), se pasa al 3.8 y luego
  // al 3.6. Se prueban en orden y se usa el primero que responda.
  const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash'];
  let lastErr = null;
  for (const model of MODELS) {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: mime, data: buf.toString('base64') } }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0 } }),
    });
    if (res.ok) {
      const json = await res.json();
      const text = (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts && json.candidates[0].content.parts[0] && json.candidates[0].content.parts[0].text) || '';
      let bibs = [];
      try {
        const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());
        const raw = parsed && (Array.isArray(parsed.bibs) ? parsed.bibs : (parsed.bib != null ? [parsed.bib] : []));
        bibs = [...new Set((raw || []).map(v => String(v).replace(/\D/g, '')).filter(v => v.length >= 1 && v.length <= 4))];
      } catch (_) { const m = text.match(/\d{1,4}/); if (m) bibs = [m[0]]; }
      return { status: 200, data: { ok: true, bibs, bib: bibs[0] || null, source: 'ia' } };
    }
    let detail = '';
    try { const ej = await res.json(); detail = String((ej.error && ej.error.message) || '').slice(0, 120); } catch (_) {}
    lastErr = { status: res.status, detail };
    // Solo se reintenta con otro modelo si es saturación (503) o límite (429).
    if (res.status !== 503 && res.status !== 429) break;
  }
  return { status: 200, data: { ok: false, reason: 'ia-error', status: lastErr.status, detail: lastErr.detail } };
}

// Llama a Gemini con varias imágenes y pide JSON. Prueba los modelos en
// orden (3.8 -> 3.6 -> 3.5-lite) y solo reintenta con otro modelo si es
// saturación (503) o límite (429). Igual que readBib, pero genérico para
// que lo use la búsqueda por selfie (readBib se deja como está).
async function geminiVisionJson(key, parts) {
  const MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
  let lastErr = null;
  for (const model of MODELS) {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: 'application/json', temperature: 0 } }),
    });
    if (res.ok) {
      const json = await res.json();
      const text = (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts && json.candidates[0].content.parts[0] && json.candidates[0].content.parts[0].text) || '';
      return { ok: true, text };
    }
    let detail = '';
    try { const ej = await res.json(); detail = String((ej.error && ej.error.message) || '').slice(0, 120); } catch (_) {}
    lastErr = { status: res.status, detail };
    if (res.status !== 503 && res.status !== 429) break;
  }
  return { ok: false, status: lastErr.status, detail: lastErr.detail };
}

// ---- Ayudas compartidas por la búsqueda por selfie (Fase 1 y 2) ----
// faceSearchEvent: el evento existe y no caducó (dispara la limpieza de
// álbumes viejos igual que getEvent) y respeta las reglas de la Fase 1
// actual: álbumes ocultos y "Próximo evento" solo los ve el dueño.
// parseFaceSelfie: valida la selfie (vacía, más de 2 MB o no imagen ->
// 400). enrichFaceMatches: las fotos con la misma forma que la búsqueda
// por dorsal (autor, precio por foto, nombre del evento, modo gratis/pago
// y si ya es tuya con sesión).
async function faceSearchEvent(store, user, eventId) {
  await expireOldEvents(store);
  const ev = await store.getEvent(eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  const exp = eventExpiresAt(ev);
  if (exp && new Date(exp).getTime() <= Date.now()) throw err(404, 'Este álbum ya caducó.');
  // Búsqueda por selfie no toca álbumes ocultos (salvo al dueño).
  assertEventVisible(user, ev);
  // Ni álbumes "Próximo evento" (salvo al dueño): aún no hay fotos.
  if (ev.isUpcoming && !(user && user.isOwner)) throw err(404, 'Este álbum aún no tiene fotos. Las fotos estarán disponibles después de la carrera.');
  return ev;
}
function parseFaceSelfie(body) {
  const selfieBase64 = String(body.selfieBase64 || '');
  if (!selfieBase64) throw err(400, 'Falta tu selfie.');
  const buf = Buffer.from(selfieBase64, 'base64');
  if (!buf.length || buf.length > FACE_SELFIE_MAX_BYTES) throw err(400, 'La selfie está vacía o pesa más de 2 MB.');
  const mime = String(body.mimeType || 'image/jpeg');
  if (!mime.startsWith('image/')) throw err(400, 'La selfie no es una imagen.');
  return { buf, mime };
}
async function enrichFaceMatches(store, user, ev, photos) {
  const users = new Map((await store.listPhotographers()).map(u => [u.id, u]));
  const partsRows = await store.listParticipants(ev.id).catch(() => []);
  const priceByPh = new Map(partsRows.map(pt => [Number(pt.photographerId), Number(pt.priceMxn)]));
  const partByPh = new Map(partsRows.map(pt => [Number(pt.photographerId), pt]));
  const owned = new Set();
  if (user) for (const d of await store.listDownloadsByUser(user.id)) owned.add(d.photoId);
  return photos.map(p => {
    const pid = photoOwnerId(p, ev);
    const u = pid != null ? users.get(pid) : null;
    return { ...p, photographerId: pid, photographerName: displayNameFor(u), eventName: ev.name, freeMode: ev.freeMode, priceMxn: (pid != null && priceByPh.has(pid)) ? priceByPh.get(pid) : eventPrice(ev), packagePriceMxn: ev.freeMode ? null : packagePriceFrom(pid != null ? (partByPh.get(pid) || null) : null, ev, pid), tipClabe: u ? (u.tipClabe || '') : '', tipName: displayNameFor(u), owned: owned.has(p.id), filePath: undefined, storagePath: undefined, thumbPath: undefined };
  });
}

// Búsqueda por selfie (Fase 1, reconocimiento facial con Gemini).
// POST { eventId, selfieBase64, mimeType, offset, limit }.
// Compara LA SELFIE contra UN LOTE de fotos del evento (máx. 8 por
// llamada) y devuelve solo las fotos donde aparece la misma persona.
// El cliente va pidiendo lotes seguidos (offset/limit) hasta terminar el
// evento, con varias llamadas en paralelo, y muestra el avance. Así
// ninguna llamada tarda más de ~10 s (límite de Vercel en el plan gratis).
// La selfie NO se guarda: solo viaja en el cuerpo de cada llamada y el
// servidor la usa y la olvida. Pública como la búsqueda por dorsal: para
// descargar una foto de pago sigue haciendo falta sesión y compra.
// Fotos sin cara visible simplemente no coinciden (no es un error).
// Sin GEMINI_API_KEY devuelve { ok:false, reason:'no-key' }.
async function faceSearch(store, user, body, ip) {
  rateLimit('face-search', ip, 200, 3600 * 1000);
  const key = (process.env.GEMINI_API_KEY || '').replace(/[^\x20-\x7E]/g, '').trim();
  if (!key) return { status: 200, data: { ok: false, reason: 'no-key' } };
  const eventId = Number(body.eventId);
  if (!Number.isInteger(eventId)) throw err(400, 'Falta el evento.');
  const ev = await faceSearchEvent(store, user, eventId);
  const { buf: selfieBuf, mime: selfieMime } = parseFaceSelfie(body);
  const offset = Math.max(0, Number(body.offset) || 0);
  const limit = Math.min(FACE_BATCH_MAX, Math.max(1, Number(body.limit) || FACE_BATCH_MAX));
  const all = await store.listPhotos(eventId);
  const total = Math.min(all.length, FACE_SEARCH_MAX_PHOTOS);
  const batch = all.slice(offset, Math.min(offset + limit, total));
  // Las fotos se comparan por su miniatura (400px, ~30-50 KB) cuando
  // existe: gasta menos tokens y es más rápida. Sin miniatura (fotos
  // viejas) se usa la foto completa. Si no se puede leer una foto, se
  // salta sin romper el lote.
  const candidates = (await Promise.all(batch.map(async p => {
    let bytes = null; let mime = p.mimeType || 'image/jpeg';
    try { bytes = await store.readThumbBytes(p); if (bytes) mime = 'image/jpeg'; } catch (_) {}
    if (!bytes) { try { bytes = await store.readPhotoBytes(p); } catch (_) {} }
    return bytes && bytes.length ? { photo: p, bytes, mime } : null;
  }))).filter(Boolean);
  if (!candidates.length) {
    return { status: 200, data: { ok: true, matches: [], total, checked: batch.length, nextOffset: offset + batch.length, done: offset + batch.length >= total } };
  }
  const prompt = 'La primera imagen es una selfie de una persona. Las siguientes ' + candidates.length + ' imágenes son fotos de una carrera, en orden. Dime en cuáles de esas fotos aparece LA MISMA persona de la selfie (mismo rostro). Compara la cara: rasgos, pelo, forma. Si en una foto no se ve ninguna cara clara, o la cara no es la misma persona, NO la incluyas. Responde solo con este JSON: {"matches": [0, 2]} con los índices (0 = la primera foto después de la selfie) de las fotos donde aparece la misma persona. Si ninguna coincide, responde {"matches": []}.';
  const parts = [{ text: prompt }, { inlineData: { mimeType: selfieMime, data: selfieBuf.toString('base64') } }];
  for (const c of candidates) parts.push({ inlineData: { mimeType: c.mime, data: c.bytes.toString('base64') } });
  faceAiDailyLimit(ip);
  const r = await geminiVisionJson(key, parts);
  if (!r.ok) return { status: 200, data: { ok: false, reason: 'ia-error', status: r.status, detail: r.detail } };
  let idxs = [];
  try {
    const parsed = JSON.parse(String(r.text || '').replace(/```json|```/g, '').trim());
    const raw = parsed && Array.isArray(parsed.matches) ? parsed.matches : [];
    idxs = [...new Set(raw.map(v => Number(v)).filter(v => Number.isInteger(v) && v >= 0 && v < candidates.length))];
  } catch (_) {
    // Si la IA no devolvió JSON limpio, se rescatan los índices que sí
    // vengan como números en el texto (mismo rescate que readBib).
    idxs = [...new Set((String(r.text || '').match(/\d+/g) || []).map(v => Number(v)).filter(v => Number.isInteger(v) && v >= 0 && v < candidates.length))];
  }
  // Las coincidencias se devuelven con la misma forma que la búsqueda por
  // dorsal (searchBib): autor, precio por foto, nombre del evento, modo
  // gratis/pago y si ya es tuya (cuando hay sesión).
  const matches = await enrichFaceMatches(store, user, ev, idxs.map(i => candidates[i].photo));
  return { status: 200, data: { ok: true, matches, total, checked: batch.length, nextOffset: offset + batch.length, done: offset + batch.length >= total } };
}

// Búsqueda por selfie INSTANTÁNEA (Fase 2, Rekognition).
// POST { eventId, selfieBase64, mimeType } — UNA sola llamada: compara la
// selfie contra las huellas ya indexadas del evento y devuelve las fotos
// donde aparece la persona, en segundos. Misma forma de respuesta que la
// Fase 1 (autor, precio, evento, gratis/pago, owned) + instant:true.
// La selfie NO se guarda. Pública como la búsqueda por dorsal.
// Si el evento aún no tiene índice -> { ok:false, reason:'no-index' } y
// el cliente cae a la Fase 1 (lotes con Gemini): la búsqueda nunca se
// rompe. Sin llaves de AWS -> 'no-key'. Si en la selfie no se ve ninguna
// cara -> 'no-face'. Otros errores de Rekognition -> 'ia-error'.
async function faceSearchInstant(store, user, body, ip) {
  rateLimit('face-search', ip, 200, 3600 * 1000);
  const eventId = Number(body.eventId);
  if (!Number.isInteger(eventId)) throw err(400, 'Falta el evento.');
  const ev = await faceSearchEvent(store, user, eventId);
  const { buf: selfieBuf } = parseFaceSelfie(body);
  if (!rekognition.isConfigured()) return { status: 200, data: { ok: false, reason: 'no-key' } };
  // listAllFaceIndex lee TODO el índice paginando de 1000 en 1000 (una lectura
  // simple se corta en 1000); sin tabla photo_faces devuelve [] -> Fase 1.
  const index = await store.listAllFaceIndex(eventId).catch(() => []);
  if (!index.length) return { status: 200, data: { ok: false, reason: 'no-index' } };
  const collectionId = rekognition.collectionIdFor(eventId);
  faceAiDailyLimit(ip);
  let res;
  try {
    res = await rekognition.searchFacesByImage(collectionId, selfieBuf, { threshold: FACE2_SIMILARITY_MIN, maxFaces: 100 });
  } catch (e) {
    if (e.code === 'InvalidParameterException') return { status: 200, data: { ok: false, reason: 'no-face', detail: String(e.message || '').slice(0, 120) } };
    return { status: 200, data: { ok: false, reason: 'ia-error', status: e.status || 500, detail: String(e.message || '').slice(0, 120) } };
  }
  const byFace = new Map(index.map(r => [r.faceId, r.photoId]));
  const best = new Map(); // photoId -> mayor parecido (una foto puede tener varias caras)
  for (const m of (res.FaceMatches || [])) {
    const faceId = m.Face && m.Face.FaceId;
    const sim = Number(m.Similarity);
    if (!faceId || !byFace.has(faceId) || !Number.isFinite(sim) || sim < FACE2_SIMILARITY_MIN) continue;
    const pid = byFace.get(faceId);
    if (!best.has(pid) || sim > best.get(pid)) best.set(pid, sim);
  }
  const all = await store.listPhotos(eventId);
  const byId = new Map(all.map(p => [p.id, p]));
  const photos = [...best.entries()].sort((a, b) => b[1] - a[1]).map(([pid]) => byId.get(pid)).filter(Boolean);
  const matches = await enrichFaceMatches(store, user, ev, photos);
  for (const m of matches) m.similarity = Math.round(best.get(m.id) * 10) / 10;
  return { status: 200, data: { ok: true, instant: true, matches, total: all.length, indexed: index.length, similarityMin: FACE2_SIMILARITY_MIN } };
}

// Indexa las caras de fotos de un evento en Rekognition (Fase 2).
// POST { eventId, photoIds:[...] } (fotos concretas, p. ej. recién
// subidas) o { eventId, photoId } (una foto) o { eventId, offset, limit }
// (backfill: las siguientes fotos del evento que aún no tienen ninguna
// cara indexada). Máx. 8 fotos por llamada (límite de Vercel ~10 s; el
// cliente repite con offset hasta terminar). Solo fotógrafos que
// participen en el evento. Crea la colección si no existe (una por
// evento). Las fotos sin cara no son error (se cuentan en noFace).
// Sin llaves de AWS -> { ok:false, reason:'no-key' }.
async function indexPhotoFaces(store, user, body) {
  requirePhotographer(user);
  const eventId = Number(body.eventId);
  if (!Number.isInteger(eventId)) throw err(400, 'Falta el evento.');
  const ev = await store.getEvent(eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (!isEventOwner(user, ev)) {
    const part = await store.getParticipant(ev.id, user.id).catch(() => null);
    if (!part) throw err(403, 'No participas en ese evento.');
  }
  if (!rekognition.isConfigured()) return { status: 200, data: { ok: false, reason: 'no-key' } };
  const limit = Math.min(FACE2_INDEX_CHUNK_MAX, Math.max(1, Number(body.limit) || FACE2_INDEX_CHUNK_MAX));
  let photos = [];
  let total = 0, nextOffset = 0, done = true;
  if (Array.isArray(body.photoIds) && body.photoIds.length) {
    const ids = [...new Set(body.photoIds.map(Number).filter(Number.isInteger))].slice(0, limit);
    for (const id of ids) { const p = await store.getPhoto(id); if (p && Number(p.eventId) === eventId) photos.push(p); }
    total = photos.length; done = true;
  } else if (body.photoId) {
    const p = await store.getPhoto(Number(body.photoId));
    if (p && Number(p.eventId) === eventId) photos = [p];
    total = photos.length; done = true;
  } else {
    // Backfill: el offset/limit recorren TODAS las fotos del evento en
    // orden (no solo las pendientes): así el offset es estable entre
    // llamadas aunque las fotos se vayan indexando. Dentro de cada tanda
    // se saltan las que ya tienen cara indexada.
    // OJO (2026-12-07, maratón >2,000 fotos): listPhotos() se queda en
    // las primeras 1,000 (tope PostgREST sin .range()), así que el
    // backfill usa listAllPhotoIds()/listAllFaceIndex() paginados; con
    // el método viejo el botón nunca llegaba a las fotos 1001+.
    const allIds = typeof store.listAllPhotoIds === 'function'
      ? await store.listAllPhotoIds(eventId)
      : (await store.listPhotos(eventId)).map(p => p.id);
    const indexedRows = typeof store.listAllFaceIndex === 'function'
      ? await store.listAllFaceIndex(eventId).catch(() => [])
      : await store.listFaceIndex(eventId).catch(() => []);
    const indexed = new Set(indexedRows.map(r => r.photoId));
    const offset = Math.max(0, Number(body.offset) || 0);
    const sliceIds = allIds.slice(offset, offset + limit);
    photos = [];
    for (const id of sliceIds) { const p = await store.getPhoto(id); if (p && !indexed.has(p.id)) photos.push(p); }
    total = allIds.length; nextOffset = offset + sliceIds.length; done = nextOffset >= allIds.length;
  }
  const collectionId = rekognition.collectionIdFor(eventId);
  try { await rekognition.createCollection(collectionId); }
  catch (e) {
    if (e.code !== 'ResourceAlreadyExistsException') return { status: 200, data: { ok: false, reason: 'ia-error', status: e.status || 500, detail: String(e.message || '').slice(0, 120) } };
  }
  let indexed = 0, faces = 0, noFace = 0; const errors = [];
  for (const p of photos) {
    let bytes = null;
    try { bytes = await store.readPhotoBytes(p); } catch (_) {}
    if (!bytes || !bytes.length) { errors.push({ photoId: p.id, error: 'no se pudo leer la foto' }); continue; }
    let recs;
    try { recs = await rekognition.indexFaces(collectionId, bytes, String(p.id)); }
    catch (e) { errors.push({ photoId: p.id, error: String(e.message || '').slice(0, 80) }); continue; }
    const good = (recs || []).filter(r => r.Face && r.Face.FaceId && Number(r.Face.Confidence || 0) >= FACE2_FACE_CONFIDENCE_MIN);
    if (!good.length) { noFace++; continue; }
    const rows = good.map(r => ({ eventId, photoId: p.id, faceId: r.Face.FaceId, collectionId }));
    try { await store.addFaceIndex(rows); indexed++; faces += rows.length; }
    catch (e) { errors.push({ photoId: p.id, error: 'no se pudo guardar el índice' }); }
  }
  return { status: 200, data: { ok: true, indexed, faces, noFace, errors, total, nextOffset, done } };
}

// Devuelve los bytes de la foto para la descarga real.
// Ruta de mismo origen: /api/photo?id=123 — en Chrome Android esto dispara
// el gestor de descargas con Content-Disposition: attachment.
// NO es un blob URL ni navigator.share: es una URL de archivo de mismo origen.
async function photoFile(store, user, photoId, req) {
  const photo = await store.getPhoto(photoId);
  if (!photo) throw err(404, 'Foto no encontrada.');
  const ev = await store.getEvent(photo.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  // Foto de un álbum oculto: ni la miniatura ni el original se sirven a
  // nadie que no sea el dueño (sin esto el álbum se podría ver por id).
  assertEventVisible(user, ev);
  // Foto de un álbum "Próximo evento": tampoco se sirve a nadie que no
  // sea el dueño (la portada sí se ve en la tarjeta, esa va por
  // cover-file y no se bloquea).
  if (ev.isUpcoming && !(user && user.isOwner)) throw err(404, 'Foto no encontrada.');
  const inline = req && req.query && req.query.inline === '1';
  const thumbRequested = req && req.query && req.query.thumb === '1';
  // Tira del hero (Orlan 2026-12-28): &wm=cross pide SOLO la marca
  // diagonal cruzada, sin la línea negra central del álbum, y la pide
  // en TODAS las fotos de la tira (también eventos gratis y fotos del
  // dueño) para que no se vea dispareja. Solo aplica a miniatura
  // inline: fuera de eso el parámetro se ignora y mandan las reglas de
  // siempre. Ojo: wm=cross solo puede AÑADIR marca, nunca quitarla;
  // no existe parámetro para pedir la foto limpia.
  const crossOnly = thumbRequested && inline && !!(req && req.query && req.query.wm === 'cross');
  if (!ev.freeMode && !inline) {
    // Evento de pago: la vista previa (inline) se permite para ver la foto,
    // pero la descarga del archivo original exige haberla comprado.
    if (!user) throw err(401, 'Inicia sesión para descargar esta foto.');
    // Solo el fotógrafo DE ESTA FOTO (o el dueño) descarga gratis: los
    // demás fotógrafos son corredores como cualquier otro y deben comprar.
    if (!(await isPhotoOwner(user, photo, ev)) && !(await store.hasDownload(user.id, photo.id))) throw err(403, 'Esta foto es de pago. Cómprala primero.');
  }
  // ¿Quién ve el original limpio? El dueño, el fotógrafo de esta foto o
  // quien ya la compró. Los demás solo ven vista previa con marca quemada
  // (en evento gratis no hay marca: privileged es true para todos).
  // Sin sesión, nadie es privileged en evento de pago.
  let privileged = true;
  if (!ev.freeMode) {
    privileged = !!user && ((await isPhotoOwner(user, photo, ev)) || (await store.hasDownload(user.id, photo.id)));
  }
  // Miniatura para la galería (?thumb=1): si la foto tiene miniatura se
  // sirve esa (~30-50 KB en vez de ~300 KB); si no tiene (fotos subidas
  // antes de las miniaturas) se cae a la foto completa sin error.
  let bytes = null;
  let mimeType = photo.mimeType;
  if (thumbRequested) {
    bytes = await store.readThumbBytes(photo);
    if (bytes) mimeType = 'image/jpeg';
  }
  // Vista previa con marca de agua quemada (evento de pago, sin compra):
  // la vista previa (inline) de quien no ha comprado sirve la miniatura
  // de 400px en vez del original. Si no hay miniatura (fotos viejas),
  // se baja el original a 400px dentro de watermarkPreview y se marca
  // igual: la vista previa nunca sale sin marca ni en grande. El
  // original solo se descarga con compra (o siendo el fotógrafo).
  // El frontend sigue poniendo encima el texto "ONLYCLICK • VISTA
  // PREVIA" (public/app.js), que no estorba.
  if (!bytes && inline && !ev.freeMode && !privileged) {
    bytes = await store.readThumbBytes(photo);
    if (bytes) mimeType = 'image/jpeg';
  }
  if (!bytes) bytes = await store.readPhotoBytes(photo);
  // Marca quemada en los bytes (api/_lib/watermark.js, jpeg-js puro):
  // vista previa (miniatura o inline) de evento de pago para quien no
  // compró, con banda central; o tira del hero (crossOnly), solo la
  // diagonal y siempre, sea gratis o de pago y pida quien pida.
  let watermarked = false;
  if (crossOnly || (!ev.freeMode && !privileged && (inline || thumbRequested))) {
    try {
      const { watermarkPreview } = require('./watermark');
      const wm = watermarkPreview(bytes, mimeType, { crossOnly });
      if (wm) { bytes = wm.buffer; mimeType = 'image/jpeg'; watermarked = true; }
    } catch (_) { /* cae al placeholder de abajo */ }
    // Si la marca falla NUNCA sale la foto limpia (2026-12-28): se
    // sirve un placeholder sin la foto. Antes se servía el original
    // completo sin marca cuando no había miniatura.
    if (!watermarked) {
      bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="100%" height="100%" fill="#111"/><text x="50%" y="48%" fill="#d4af37" font-family="sans-serif" font-size="22" font-weight="bold" text-anchor="middle">ONLYCLICK</text><text x="50%" y="58%" fill="#fff" font-family="sans-serif" font-size="15" text-anchor="middle">VISTA PREVIA</text></svg>');
      mimeType = 'image/svg+xml';
    }
  }
  // ¿Se puede guardar en el caché del edge de Vercel? Solo cuando los
  // bytes NO dependen de quién pide: la miniatura es siempre la misma, y
  // la foto completa de un evento gratis también. En un evento de pago la
  // misma URL devuelve la miniatura (sin comprar) o el original
  // (comprado): si el edge la guardara, quien compró podría recibir la
  // miniatura o quien no compró el original. La descarga (sin inline)
  // nunca se cachea: exige sesión y compra. La vista previa MARCADA
  // tampoco se cachea: depende de quién pide. (El wrapper api/photo.js
  // traduce este flag a s-maxage o a no-store.)
  // En evento de pago NADA se cachea en público (2026-12-28): los
  // bytes dependen de quién pide (miniatura marcada vs limpia del
  // comprador/fotógrafo) y la misma URL sin token podría servir la
  // limpia a quien no pagó. Solo evento gratis se cachea.
  // Excepción tira del hero (wm=cross): los bytes son SIEMPRE la misma
  // miniatura con marca cruzada, pida quien pida (gratis o de pago,
  // dueño o visitante), así que sí se puede cachear en público y de
  // paso no se quema la marca ni se baja de Supabase en cada visita.
  // Álbum oculto o próximo nunca: esa foto no es pública.
  const cacheable = crossOnly
    ? (!ev.isHidden && !ev.isUpcoming)
    : (!!ev.freeMode && (thumbRequested || inline));
  return { status: 200, file: { bytes, mimeType, filename: `onlyclick-foto-${photo.id}.${(photo.filename || 'foto.jpg').split('.').pop() || 'jpg'}`, inline: req && req.query && req.query.inline === '1', cacheable } };
}

// Fondo grande del hero, LIMPIO sin marca (Orlan 2026-12-28: la única
// foto limpia de la portada es la que va detrás de las letras).
// Seguridad: NO acepta parámetros. La foto la elige el servidor, no el
// cliente: del álbum visible más reciente con fotos (no oculto, no
// próximo, no caducado) se toma UNA foto por día, rotando por fecha,
// y se sirve solo su miniatura de 400px. Nadie puede pedir otra foto,
// ni el original, ni enumerar ids: repetir la llamada devuelve la
// misma miniatura que ya se ve pública en la portada ese día. Si la
// foto no tiene miniatura se genera al vuelo a 400px (makeThumb); si
// no se puede generar, 404 y el hero queda con su fondo oscuro: el
// original limpio NUNCA sale por esta ruta.
async function heroPhotoFile(store) {
  const events = await store.listEvents();
  const now = Date.now();
  const visible = (events || [])
    .filter(e => e && (e.photoCount || 0) > 0 && !e.isHidden && !e.isUpcoming)
    .filter(e => { const exp = eventExpiresAt(e); return !exp || new Date(exp).getTime() > now; })
    .sort((a, b) => String(b.eventDate || '').localeCompare(String(a.eventDate || '')));
  if (!visible.length) throw err(404, 'Sin foto de portada.');
  const photos = await store.listPhotos(visible[0].id);
  if (!photos || !photos.length) throw err(404, 'Sin foto de portada.');
  // Rotación diaria determinista: misma foto todo el día para todos
  // (amiga del caché), otra mañana.
  const day = Math.floor(now / (24 * 3600 * 1000));
  const photo = photos[day % photos.length];
  let bytes = await store.readThumbBytes(photo);
  if (!bytes) {
    const original = await store.readPhotoBytes(photo);
    const { makeThumb } = require('./thumbs');
    const thumb = makeThumb(original, photo.mimeType);
    if (!thumb) throw err(404, 'Sin foto de portada.');
    bytes = thumb.buffer;
  }
  return { status: 200, file: { bytes, mimeType: 'image/jpeg', filename: 'onlyclick-hero.jpg', inline: true, cacheable: true, cacheControl: 'public, max-age=3600, s-maxage=3600' } };
}


// ================= Cobro con Clip (Checkout Redireccionado v2) =================
// Docs oficiales: https://developer.clip.mx — referencia ?page=cnp-mxn (crear),
// ?page=cnp-st (consultar), ?page=cnp-lwh (webhooks), ?page=i-auth (Basic Auth).
// Base: https://api.payclip.com. Auth: Authorization: Basic base64(API_KEY:SECRET).
// Las llaves test_ NO sirven para links de Checkout Redireccionado: la
// prueba de punta a punta es en producción con un cobro real.
function publicBase() {
  return (process.env.PUBLIC_URL || 'https://onlyclick-zeta.vercel.app').replace(/\/$/, '');
}

// Precio por foto de un evento: lo fija el fotógrafo (default $20 MXN).
// Nunca se cobra menos de $1 (mínimo de Clip) ni más de $5,000 (límite
// predeterminado por transacción de Clip).
function eventPrice(ev) {
  const p = Number(ev.priceMxn || 0);
  if (Number.isFinite(p) && p >= 1 && p <= 5000) return Math.round(p * 100) / 100;
  return 20;
}

// ---- Precios del carrito (decisión FINAL del dueño 2026-11-16) ----
// Los paquetes son APARTE, no un descuento por foto desde la 6a.
// Fotos INDIVIDUALES: 1-3 a precio normal, 4a y 5a con 20% de descuento
// cada una, 6a en adelante a precio NORMAL (sin descuento).
// PAQUETES (producto aparte): el carrito forma AUTOMÁTICAMENTE
// floor(N/10) paquetes de 10 fotos; cada paquete cuesta 25% menos que el
// total de sus 10 fotos. Las fotos restantes se cobran individuales con
// la regla de arriba. NINGÚN precio está fijo en el código: todos salen
// de events.price_mxn (editable por evento), así los porcentajes sirven
// con cualquier precio ($20/foto -> paquete $150; $50/foto -> $375).
// Para precios mezclados, las fotos se ordenan por precio descendente y
// luego id ascendente antes de formar los paquetes (los paquetes se
// llevan las más caras: máximo ahorro). Misma regla en cliente y servidor.
// El precio de un paquete se reparte por foto en partes enteras que suman
// EXACTAMENTE el total del paquete, así lo que se muestra, lo que se cobra
// y lo que queda registrado por foto coinciden al peso.
// Para cambiar los porcentajes o el tamaño del paquete se toca SOLO este
// bloque aquí y su gemelo en public/app.js; el servidor siempre manda.
const PACKAGE_SIZE = 10;
const PACKAGE_DISCOUNT = 0.25;
const CART_MAX_TOTAL = 5000; // límite de Clip por transacción (MXN)
// Caducidad de álbumes (Orlan, 2026-11-16): un evento se borra solo 60
// días después de su fecha, para no guardar álbumes viejos que ya nadie
// mueve. El aviso sale cuando faltan 15 días o menos.
const EVENT_EXPIRY_DAYS = 60;
const EXPIRY_WARN_DAYS = 15;
const CART_MAX_ITEMS = 100; // máximo de fotos por carrito
// ---- Búsqueda por selfie, Fase 1 (Orlan, 2026-11-17) ----
// La selfie se compara contra las fotos del evento en LOTES pequeños
// (FACE_BATCH_MAX por llamada a Gemini). El cliente pide los lotes
// seguidos, varios en paralelo, y muestra el avance. Así ninguna llamada
// tarda más de ~10 s (límite de Vercel en el plan gratis) y la búsqueda
// completa de un evento grande tarda ~1-3 min. La selfie NO se guarda:
// solo viaja en el cuerpo de cada llamada y el servidor la usa y la
// olvida. Sin cobro en Fase 1 (los rostros pre-calculados son Fase 2).
const FACE_BATCH_MAX = 8; // fotos del evento por llamada a Gemini
const FACE_SEARCH_MAX_PHOTOS = 1000; // tope de fotos por búsqueda
const FACE_SELFIE_MAX_BYTES = 2 * 1024 * 1024; // selfie máx. 2 MB decodificada
// ---- Búsqueda por selfie instantánea, Fase 2 (Rekognition) ----
// Al subir una foto se indexan sus caras (huellas) en una colección de
// Rekognition por evento; buscar es comparar la selfie contra esas
// huellas, en segundos. Si el evento aún no tiene índice, la búsqueda
// cae a la Fase 1 (lotes con Gemini) y nunca se rompe.
const FACE2_SIMILARITY_MIN = 90; // % mínimo de parecido para devolver una foto
const FACE2_INDEX_CHUNK_MAX = 8; // fotos por llamada a index-photo-faces (límite Vercel ~10 s)
const FACE2_FACE_CONFIDENCE_MIN = 80; // confianza mínima de Rekognition para guardar una cara
const SINGLE_TIERS = [
  { from: 1, to: 3, discount: 0 },
  { from: 4, to: 5, discount: 0.20 },
  { from: 6, to: Infinity, discount: 0 },
];

function singleDiscountForPosition(pos) {
  for (const t of SINGLE_TIERS) if (pos >= t.from && pos <= t.to) return t.discount;
  return 0;
}

// Reparte `total` en n partes (con centavos) que suman exactamente total.
// Antes era solo en pesos enteros: un paquete de 10 a $25 ($187.50) se
// repartía como 8×$19 + 2×$18 = $188, un peso más que el cobro.
function splitAmount(total, n) {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / n);
  const rem = cents - base * n;
  const out = [];
  for (let i = 0; i < n; i++) out.push((base + (i < rem ? 1 : 0)) / 100);
  return out;
}

// items: [{ id, price }] — devuelve { packages: [{ photoIds, subtotal,
// discount, total, amounts }], lines: [{ id, price, discount, lineTotal
// }] (fotos individuales), subtotal, discount, total, codePercent,
// codeDiscount, volumeDiscount }.
// Misma fórmula que el cliente (public/app.js).
// codePercent (opcional): descuento EXTRA de un código, DESPUÉS de los
// descuentos por volumen y sobre el total final: cada paquete y cada
// línea individual se rebajan en ese % (en centavos), así las filas de
// pago siguen sumando exactamente el total. Sin código el resultado es
// idéntico al de antes (codeDiscount 0, volumeDiscount = discount).
function cartTotals(items, codePercent) {
  const pct = Math.min(100, Math.max(0, Number(codePercent) || 0)) / 100;
  const sorted = items.slice().sort((a, b) => (Number(b.price) - Number(a.price)) || (Number(a.id) - Number(b.id)));
  const numPackages = Math.floor(sorted.length / PACKAGE_SIZE);
  const packages = [];
  let preCodeTotal = 0;
  for (let p = 0; p < numPackages; p++) {
    const group = sorted.slice(p * PACKAGE_SIZE, p * PACKAGE_SIZE + PACKAGE_SIZE);
    const subtotal = group.reduce((s, it) => s + Math.round(Number(it.price) * 100) / 100, 0);
    const preCode = Math.round(subtotal * (1 - PACKAGE_DISCOUNT) * 100) / 100;
    const total = Math.round(preCode * (1 - pct) * 100) / 100;
    preCodeTotal += preCode;
    // baseAmounts: la parte de cada foto ANTES del código (después del
    // descuento por volumen). Es la base del reparto con cupón de
    // recompensa: el fotógrafo cobra como si no hubiera cupón.
    packages.push({ photoIds: group.map(g => g.id), subtotal, discount: Math.round((subtotal - total) * 100) / 100, total, amounts: splitAmount(total, group.length), baseAmounts: splitAmount(preCode, group.length) });
  }
  const singles = sorted.slice(numPackages * PACKAGE_SIZE);
  const lines = singles.map((it, i) => {
    const price = Math.round(Number(it.price) * 100) / 100;
    const discount = singleDiscountForPosition(i + 1);
    const preCode = Math.round(price * (1 - discount) * 100) / 100;
    preCodeTotal += preCode;
    return { id: it.id, price, discount, lineTotal: Math.round(preCode * (1 - pct) * 100) / 100, baseTotal: preCode };
  });
  const subtotal = packages.reduce((s, p) => s + p.subtotal, 0) + lines.reduce((s, l) => s + l.price, 0);
  const total = packages.reduce((s, p) => s + p.total, 0) + lines.reduce((s, l) => s + l.lineTotal, 0);
  const codeDiscount = Math.round((preCodeTotal - total) * 100) / 100;
  return { packages, lines, subtotal, discount: Math.round((subtotal - total) * 100) / 100, total, codePercent: pct * 100, codeDiscount, volumeDiscount: Math.round((subtotal - preCodeTotal) * 100) / 100 };
}

// ---- Códigos de descuento (2026-11-18) ----
// Un código único por corredor, aleatorio (NUNCA en serie: en serie
// cualquiera adivina el código de otro). Formato PREFIX-XXXXXX: PREFIX
// son las 6 primeras letras del nombre del evento en mayúsculas (sin
// acentos ni números; si el nombre tiene menos de 6 letras se completa
// con X) y XXXXXX son 6 caracteres aleatorios sin caracteres que se
// confunden (sin 0/O, 1/I/L). La unicidad se revisa contra la base
// antes de guardar (y el índice único la garantiza si dos generaciones
// corren a la vez).
const DISCOUNT_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const DISCOUNT_CODE_SUFFIX_LEN = 6;
const DISCOUNT_CODE_PREFIX_LEN = 6;
function discountCodePrefix(eventName) {
  const letters = String(eventName || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, DISCOUNT_CODE_PREFIX_LEN);
  return (letters + 'XXXXXX').slice(0, DISCOUNT_CODE_PREFIX_LEN);
}
function randomDiscountSuffix() {
  const bytes = crypto.randomBytes(DISCOUNT_CODE_SUFFIX_LEN);
  let out = '';
  for (let i = 0; i < DISCOUNT_CODE_SUFFIX_LEN; i++) out += DISCOUNT_CODE_CHARS[bytes[i] % DISCOUNT_CODE_CHARS.length];
  return out;
}
function makeDiscountCode(eventName) { return discountCodePrefix(eventName) + '-' + randomDiscountSuffix(); }
function validDiscountPercent(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < 1 || r > 100) return null;
  return r;
}
// Usos por código (multiuso): cuántas veces se puede usar en total.
// 1 = un solo uso (como antes). 2-1000 = código compartido.
function validMaxUses(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return null;
  const r = Math.floor(n);
  if (r < 1 || r > 1000) return null;
  return r;
}
// Genera un código único para el evento: reintenta si choca con uno que
// ya existe (con 32^6 combinaciones por prefijo, el choque es casi
// imposible; el reintento es por si dos generaciones corren a la vez).
async function generateUniqueDiscountCode(store, eventName) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = makeDiscountCode(eventName);
    const exists = typeof store.getDiscountCodeByCode === 'function' ? await store.getDiscountCodeByCode(code).catch(() => null) : null;
    if (!exists) return code;
  }
  throw err(500, 'No se pudo generar un código único. Inténtalo de nuevo.');
}
function publicDiscountCode(c) {
  return c ? { id: c.id, code: c.code, eventId: c.eventId != null ? c.eventId : null, discountPercent: c.discountPercent, note: c.note || '', used: !!c.used, usedBy: c.usedBy != null ? c.usedBy : null, usedAt: c.usedAt || null, active: c.active !== false, maxUses: Number(c.maxUses || 1), uses: Number(c.uses || 0), isReward: !!c.isReward, rewardKind: c.rewardKind || null, createdAt: c.createdAt || null } : null;
}
// Valida un código para un evento y devuelve la fila. Errores claros
// para que el corredor sepa qué pasó (no existe / otro evento /
// agotado / desactivado / ya lo usó esta cuenta). Sin tabla en la base
// (falta correr el SQL), el código no se encuentra y se dice que no
// existe. userId es opcional: sin él no se revisa el uso por cuenta
// (solo el tope total).
async function validateDiscountCodeRow(store, rawCode, eventId, userId) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) throw err(400, 'Escribe tu código de descuento.');
  const row = typeof store.getDiscountCodeByCode === 'function' ? await store.getDiscountCodeByCode(code).catch(() => null) : null;
  if (!row) throw err(404, 'Ese código no existe. Revísalo y escríbelo de nuevo.');
  if (row.active === false) throw err(400, 'Ese código ya no está activo.');
  const maxUses = Number(row.maxUses || 1);
  const uses = Number(row.uses || 0);
  if (row.used || uses >= maxUses) throw err(400, maxUses > 1 ? 'Ese código ya se acabó.' : 'Ese código ya se usó.');
  // Cupón de recompensa (eventId NULL): vale para CUALQUIER evento.
  if (row.eventId != null && Number(row.eventId) !== Number(eventId)) {
    const ev = await store.getEvent(row.eventId).catch(() => null);
    throw err(400, 'Ese código es solo para fotos de ' + (ev ? ev.name : 'otro evento') + '.');
  }
  if (userId != null && typeof store.hasDiscountCodeRedemption === 'function') {
    const already = await store.hasDiscountCodeRedemption(row.id, Number(userId)).catch(() => false);
    if (already) throw err(400, 'Ya usaste este código.');
  }
  return row;
}
// Marca el canje del checkout cuando el pago se confirma. No rompe
// nunca el pago: si falla, solo se registra en el log.
// Camino nuevo (multiuso): el checkout lleva el código en sus pagos
// (discountCodeId), así muchos checkouts del mismo código compartido
// no se pisan entre sí; el canje registra el uso de ESTA cuenta y suma
// 1, y apaga el código al llegar al tope. Camino viejo: checkouts
// creados antes de este cambio, atados por payment_request_id en la
// fila del código (un solo uso).
async function markDiscountCodeUsedForCheckout(store, clipId, userId) {
  try {
    if (typeof store.redeemDiscountCode === 'function' && typeof store.getPaymentsByClipId === 'function') {
      const pays = await store.getPaymentsByClipId(String(clipId)).catch(() => []);
      const withCode = (pays || []).find(p => p.discountCodeId != null);
      if (withCode) return await store.redeemDiscountCode(Number(withCode.discountCodeId), Number(userId), String(clipId));
    }
    if (typeof store.markDiscountCodeUsedByClipId !== 'function') return null;
    return await store.markDiscountCodeUsedByClipId(String(clipId), Number(userId));
  } catch (e) {
    console.error('[codigos] no se pudo marcar el código del checkout ' + clipId + ': ' + (e.message || e));
    return null;
  }
}

// POST /api/validate-discount-code { code, eventId } — el corredor
// comprueba su código antes de pagar. No marca nada como usado.
async function validateDiscountCode(store, user, body, ip) {
  requireUser(user);
  rateLimit('code-validate', (ip || 'local') + '|' + user.id, 30, 3600 * 1000);
  const eventId = Number(body.eventId);
  if (!eventId) throw err(400, 'Falta el evento del código.');
  const row = await validateDiscountCodeRow(store, body.code, eventId, user.id);
  const maxUses = Number(row.maxUses || 1);
  return { status: 200, data: { valid: true, code: row.code, eventId: row.eventId, discountPercent: row.discountPercent, maxUses, usesLeft: Math.max(0, maxUses - Number(row.uses || 0)) } };
}

// POST /api/create-discount-code { eventId, discountPercent?, note?, maxUses? } —
// un solo código (para regalar a una persona, o un código compartido
// con tope de usos). Solo el dueño.
async function createDiscountCode(store, user, body) {
  requireOwner(user);
  const ev = await store.getEvent(Number(body.eventId));
  if (!ev) throw err(404, 'Evento no encontrado.');
  const pct = validDiscountPercent(body.discountPercent == null ? 20 : body.discountPercent);
  if (pct == null) throw err(400, 'El descuento debe ser entre 1% y 100%.');
  const maxUses = validMaxUses(body.maxUses == null ? 1 : body.maxUses);
  if (maxUses == null) throw err(400, 'Los usos por código deben ser entre 1 y 1000.');
  const note = String(body.note || '').trim().slice(0, 120);
  const code = await generateUniqueDiscountCode(store, ev.name);
  let row;
  try {
    row = await store.createDiscountCode({ code, eventId: ev.id, discountPercent: pct, note, maxUses, createdBy: user.id });
  } catch (e) {
    // Carrera con otra generación a la vez (índice único): reintentar
    // una vez con otro código.
    if (/unique|duplicate/i.test(e.message || '')) {
      const code2 = await generateUniqueDiscountCode(store, ev.name);
      row = await store.createDiscountCode({ code: code2, eventId: ev.id, discountPercent: pct, note, maxUses, createdBy: user.id });
    } else throw e;
  }
  return { status: 201, data: { code: publicDiscountCode(row) } };
}

// POST /api/generate-discount-codes { eventId, quantity, discountPercent?, maxUses? }
// — genera N códigos de golpe (para dárselos a un organizador: 500-800
// corredores). Solo el dueño. quantity 1-1000. maxUses es por código
// (1 = un solo uso, como antes; N = cada código se puede usar N veces,
// una por cuenta).
async function generateDiscountCodes(store, user, body) {
  requireOwner(user);
  const ev = await store.getEvent(Number(body.eventId));
  if (!ev) throw err(404, 'Evento no encontrado.');
  const qty = Math.floor(Number(body.quantity));
  if (!Number.isFinite(qty) || qty < 1 || qty > 1000) throw err(400, 'La cantidad debe ser entre 1 y 1000 códigos.');
  const pct = validDiscountPercent(body.discountPercent == null ? 20 : body.discountPercent);
  if (pct == null) throw err(400, 'El descuento debe ser entre 1% y 100%.');
  const maxUses = validMaxUses(body.maxUses == null ? 1 : body.maxUses);
  if (maxUses == null) throw err(400, 'Los usos por código deben ser entre 1 y 1000.');
  // Unicidad sin N consultas: se cargan los códigos que ya existen una
  // sola vez y se generan los nuevos fuera de ese conjunto. El índice
  // único de la base sigue siendo el respaldo si dos generaciones
  // corren a la vez (ese choque se reintenta código por código).
  const existing = new Set((await store.listDiscountCodes().catch(() => [])).map(c => String(c.code || '').toUpperCase()));
  const codes = [];
  let guard = 0;
  while (codes.length < qty && guard++ < qty * 50) {
    const code = makeDiscountCode(ev.name);
    if (!existing.has(code) && !codes.includes(code)) { codes.push(code); existing.add(code); }
  }
  if (codes.length < qty) throw err(500, 'No se pudieron generar ' + qty + ' códigos únicos. Inténtalo con menos.');
  const payload = codes.map(code => ({ code, eventId: ev.id, discountPercent: pct, note: '', maxUses, createdBy: user.id }));
  let rows;
  try {
    rows = typeof store.createDiscountCodes === 'function'
      ? await store.createDiscountCodes(payload)
      : await (async () => { const out = []; for (const p of payload) out.push(await store.createDiscountCode(p)); return out; })();
  } catch (e) {
    if (!/unique|duplicate/i.test(e.message || '')) throw e;
    // Choque con una generación paralela: reintentar código por código.
    rows = [];
    for (const code of codes) {
      try {
        rows.push(await store.createDiscountCode({ code, eventId: ev.id, discountPercent: pct, note: '', maxUses, createdBy: user.id }));
      } catch (e2) {
        if (!/unique|duplicate/i.test(e2.message || '')) throw e2;
        const alt = await generateUniqueDiscountCode(store, ev.name);
        rows.push(await store.createDiscountCode({ code: alt, eventId: ev.id, discountPercent: pct, note: '', maxUses, createdBy: user.id }));
      }
    }
  }
  return { status: 201, data: { eventId: ev.id, discountPercent: pct, maxUses, count: rows.length, codes: rows.map(publicDiscountCode) } };
}

// POST /api/list-discount-codes { eventId? } — solo el dueño. Con
// eventId filtra; sin él devuelve todos (para revisar).
async function listDiscountCodes(store, user, body) {
  requireOwner(user);
  const eventId = body.eventId != null ? Number(body.eventId) : null;
  const rows = await store.listDiscountCodes(eventId).catch(() => []);
  const out = [];
  for (const c of rows) {
    const pub = publicDiscountCode(c);
    if (c.used && c.usedBy != null) {
      const u = await store.findUserById(c.usedBy).catch(() => null);
      pub.usedByName = u ? (u.name || '') : '';
    } else pub.usedByName = '';
    out.push(pub);
  }
  return { status: 200, data: { codes: out } };
}

// POST /api/deactivate-discount-code { codeId } — solo el dueño. Un
// código agotado (usado) ya no se puede desactivar; uno con usos
// parciales (ej. 3/50) sí: se apaga y los usos que quedaban se pierden.
async function deactivateDiscountCode(store, user, body) {
  requireOwner(user);
  const row = typeof store.getDiscountCodeById === 'function'
    ? await store.getDiscountCodeById(Number(body.codeId)).catch(() => null)
    : (await store.listDiscountCodes().catch(() => [])).find(c => c.id === Number(body.codeId)) || null;
  if (!row) throw err(404, 'Código no encontrado.');
  if (row.used) throw err(400, 'Ese código ya se usó, no se puede desactivar.');
  if (row.active === false) return { status: 200, data: { code: publicDiscountCode(row) } };
  const updated = await store.updateDiscountCode(row.id, { active: false });
  return { status: 200, data: { code: publicDiscountCode(updated) } };
}

// Referencia externa de Clip (metadata.external_reference): máx 36
// caracteres. Sirve para atar el regreso desde Clip con nuestro pago.
function makeExternalRef(photoId, userId) {
  return ('OC-' + photoId + '-' + userId + '-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex')).slice(0, 36);
}

// Referencia de una fila del carrito: lleva el índice dentro del carrito
// para que dos filas del mismo checkout nunca choquen aunque se creen en
// el mismo milisegundo. La primera fila lleva la referencia del regreso
// desde Clip (metadata.external_reference y ?ref=...).
function makeCartRef(userId, index) {
  return ('OC-C' + userId + '-' + index + '-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex')).slice(0, 36);
}

// URL del webhook: el secreto es nuestro (CLIP_WEBHOOK_SECRET, inventado
// por el fotógrafo como AUTH_SECRET). Clip NO firma sus notificaciones,
// así que el secreto viaja en la URL y solo sirve para descartar avisos
// falsos baratos: la seguridad real es que el webhook NUNCA desbloquea
// nada por sí solo — siempre se vuelve a consultar el estado en Clip.
function webhookUrl() {
  const secret = (process.env.CLIP_WEBHOOK_SECRET || '').replace(/[^\x20-\x7E]/g, '').trim();
  return publicBase() + '/api/clip-webhook' + (secret ? '?s=' + encodeURIComponent(secret) : '');
}

function clipStatusToPayment(status) {
  switch (status) {
    case 'CHECKOUT_COMPLETED': return 'completed';
    case 'CHECKOUT_CANCELLED': return 'cancelled';
    case 'CHECKOUT_EXPIRED': return 'expired';
    default: return 'pending';
  }
}

// Marca el pago como completado y registra la descarga (idempotente: si
// ya estaba pagado o ya tenía la descarga, no duplica nada). Si la venta
// es sin comisión (el fotógrafo tenía banco), se descuenta UNA del
// banco aquí y la descarga y el pago quedan marcados commissionFree;
// si la descarga ya existía (re-verificación o reactivación de una
// quitada), se conserva su marca y NO se vuelve a gastar el banco.
async function markPaymentPaid(store, payment, clipData) {
  const already = await store.hasDownload(payment.userId, payment.photoId);
  // Tasa guardada de la venta (planes 2026-11-24): la efectiva del
  // dueño de la foto en el momento de confirmarse el pago (dueño de la
  // foto → 0.10). Las descargas gratis ($0) no llevan tasa (NULL).
  let commissionRate = null;
  if (Number(payment.amount || 0) > 0) {
    try {
      const photo = await store.getPhoto(payment.photoId).catch(() => null);
      const ev = photo ? await store.getEvent(photo.eventId || payment.eventId).catch(() => null) : await store.getEvent(payment.eventId).catch(() => null);
      const ownerId = photoOwnerId(photo, ev);
      const ownerUser = ownerId != null ? await store.findUserById(ownerId).catch(() => null) : null;
      commissionRate = effectivePlan(ownerUser).commissionRate;
    } catch (_) { commissionRate = ORLAN_FEE_RATE; }
  }
  let commissionFree = false;
  if (!already) {
    const existing = await store.getDownloadByUserPhoto(payment.userId, payment.photoId).catch(() => null);
    commissionFree = existing ? !!existing.commissionFree : await maybeApplyFreeSale(store, payment);
    await store.addDownload({ userId: payment.userId, photoId: payment.photoId, eventId: payment.eventId, amount: payment.amount, baseAmount: payment.baseAmount != null ? payment.baseAmount : null, commissionFree, commissionRate });
  } else {
    const existing = await store.getDownloadByUserPhoto(payment.userId, payment.photoId).catch(() => null);
    commissionFree = !!(existing && existing.commissionFree);
  }
  if (payment.status !== 'completed') {
    await store.updatePaymentStatus(payment.id, { status: 'completed', receiptNo: (clipData && clipData.receipt_no) || payment.receiptNo || '', commissionFree, commissionRate });
  }
  return { already, commissionFree, commissionRate };
}

// Vuelve a consultar el estado real en Clip y actualiza TODAS las filas
// que comparten un payment_request_id (una foto suelta = una fila; un
// carrito = una fila por foto). Es el único lugar donde se decide si algo
// está pagado: ni el webhook ni la redirección del navegador son prueba
// de pago por sí solos. Se consulta a Clip UNA sola vez por checkout.
// Aviso por correo cuando se VENDE una foto (solo ventas con pago, nunca
// descargas gratis: esas no crean filas de pago y nunca llegan aquí).
// Se manda UNA vez por pedido: solo por las fotos que en ESTA llamada
// pasaron a pagadas (markPaymentPaid dice already=true si la descarga ya
// existía, y entonces no se vuelve a avisar aunque Clip reintente el
// webhook o el comprador re-consulte el estado). Si el correo falla o
// tarda, el webhook no se rompe: se espera máximo 4 s y se sigue.
async function notifySale(store, newlyPaid) {
  const byPhotographer = new Map();
  for (const p of newlyPaid) {
    const photo = await store.getPhoto(p.photoId);
    const ev = photo ? await store.getEvent(photo.eventId || p.eventId) : await store.getEvent(p.eventId);
    const ownerId = photoOwnerId(photo, ev);
    if (ownerId == null) continue;
    if (!byPhotographer.has(ownerId)) byPhotographer.set(ownerId, []);
    byPhotographer.get(ownerId).push({ payment: p, photo, event: ev });
  }
  if (!byPhotographer.size) return;
  // El aviso va SOLO al fotógrafo que vendió. Si vende Orlan, él es el
  // fotógrafo y recibe este mismo correo; si vende otro, a Orlan no le
  // llega nada (lo ve en su panel).
  const buyer = newlyPaid[0] ? await store.findUserById(newlyPaid[0].userId) : null;
  const buyerFirst = buyer && buyer.name ? String(buyer.name).split(' ')[0] : '';
  for (const [photographerId, items] of byPhotographer) {
    const ph = await store.findUserById(photographerId);
    if (!ph || !ph.email) continue;
    const total = items.reduce((s, it) => s + Number(it.payment.amount || 0), 0);
    // Con cupón de recompensa el fotógrafo cobra sobre el precio SIN
    // descuento (splitDownload): el correo le muestra lo que REALMENTE
    // le toca, no el total pagado. La tasa es la guardada en la venta
    // (sin tasa guardada, 10%).
    const share = items.reduce((s, it) => s + splitDownload({ amount: it.payment.amount, baseAmount: it.payment.baseAmount, commissionFree: !!it.payment.commissionFree, commissionRate: it.payment.commissionRate }).photographerShare, 0);
    const rate0 = items[0] && items[0].payment ? items[0].payment.commissionRate : null;
    const ratePct = Math.round((Number.isFinite(Number(rate0)) ? Number(rate0) : ORLAN_FEE_RATE) * 100);
    const rateTxt = ratePct + '% de OnlyClick';
    const freeCount = items.filter(it => it.payment.commissionFree).length;
    const lines = items.map(it => {
      const bib = (it.photo && it.photo.bibs && it.photo.bibs[0]) || '';
      return `• ${it.event ? it.event.name : 'Evento'} — foto${bib ? ' dorsal ' + bib : ''} — $${Number(it.payment.amount).toFixed(2)} MXN`;
    }).join('\n');
    const n = items.length;
    await sendSaleEmail({
      to: ph.email,
      subject: `¡Vendiste ${n === 1 ? 'una foto' : n + ' fotos'} en OnlyClick! $${total.toFixed(2)} MXN`,
      text: `Hola ${displayNameFor(ph)},\n\n¡Vendiste ${n === 1 ? 'una foto' : n + ' fotos'} en OnlyClick!${buyerFirst ? ` La compró ${buyerFirst}.` : ''}\n\n${lines}\n\nTotal: $${total.toFixed(2)} MXN — tu parte: $${share.toFixed(2)} MXN (${freeCount === n ? 'sin comisión de OnlyClick en esta venta: es una de tus ventas sin comisión 🎉' : freeCount > 0 ? 'incluye ' + freeCount + ' venta(s) sin comisión de OnlyClick 🎉; el resto, después de la comisión de Clip y el ' + rateTxt : 'después de la comisión de Clip y el ' + rateTxt}). OnlyClick te lo manda a tu CLABE en máximo 72 horas.\n\nPuedes verlo en tu panel de fotógrafo.`,
    });
  }
}

// Aviso al COMPRADOR cuando su pago se confirma (Orlan, 2026-11-19):
// le llega a su campanita que ya puede descargar sus fotos. Es lo que
// necesita el que pagó en efectivo y esperó hasta 48 h: sin esto, solo
// se enteraba entrando a "Mis fotos".
// Se crea UN aviso por comprador y evento: solo con las filas que en
// ESTA llamada pasaron a pagadas (newlyPaid), así un reintento del
// webhook o un segundo "Verificar pago" no duplica el aviso. Si crear
// el aviso falla, el pago no se rompe: se registra y se sigue.
async function notifyBuyer(store, newlyPaid) {
  const byBuyerEvent = new Map();
  for (const p of newlyPaid) {
    const ev = await store.getEvent(p.eventId).catch(() => null);
    const key = p.userId + ':' + (ev ? ev.id : p.eventId);
    if (!byBuyerEvent.has(key)) byBuyerEvent.set(key, { userId: p.userId, event: ev, eventId: p.eventId, count: 0 });
    byBuyerEvent.get(key).count++;
  }
  for (const g of byBuyerEvent.values()) {
    const n = g.count;
    const eventName = g.event ? g.event.name : 'el evento';
    const title = '¡Tu pago se confirmó!';
    const body = n === 1
      ? 'Ya puedes descargar tu foto de ' + eventName + '. Está en Mis fotos.'
      : 'Ya puedes descargar tus ' + n + ' fotos de ' + eventName + '. Están en Mis fotos.';
    try { await store.createAnnouncement({ title, body, userId: g.userId, createdBy: null }); }
    catch (e) { console.error('[aviso-pago] no se pudo avisar al comprador ' + g.userId + ': ' + (e.message || e)); }
  }
}

// Aviso al DUEÑO en su campanita cuando pasa algo con los fotógrafos
// (solicitud nueva, cambio de plan, plan vencido). Es un aviso para UNA
// cuenta (userId del dueño), igual que el de pago confirmado: solo lo
// ve el dueño en su campanita. El aviso nunca rompe la acción que lo
// dispara: si crear el aviso falla o tarda, se registra y se sigue. El
// dueño se resuelve por isOwner (no por id fijo); si no se encuentra,
// se usa el id 1.
// Push (2026-11-30): DESPUÉS de crear el aviso, se manda el mismo
// título/cuerpo como push al teléfono del dueño (fire-and-forget: no
// se espera y no puede romper el aviso). El ownerId se resuelve una
// sola vez y se reusa para ambos.
async function notifyOwner(store, title, body) {
  try {
    const owner = (await store.listPhotographers()).find(u => u.isOwner) || null;
    const ownerId = owner ? owner.id : 1;
    await Promise.race([
      store.createAnnouncement({ title, body, userId: ownerId, createdBy: null }),
      new Promise(r => setTimeout(r, 4000)),
    ]);
    push.sendPushToUser(store, ownerId, { title, body, url: '/' }).catch(() => {});
  } catch (e) { console.error('[aviso-dueño] ' + (e.message || e)); }
}

// Aviso al DUEÑO cuando se confirma una venta (2026-11-30): un solo
// resumen por pago (total + quién vendió + cuántas fotos). El dueño
// antes no recibía NADA de las ventas (el correo solo iba al fotógrafo
// que vendió). Va por notifyOwner: campanita + push. Nunca rompe el
// pago: el llamado va dentro de try/catch en refreshPaymentsByClipId.
async function notifyOwnerSale(store, newlyPaid) {
  const total = newlyPaid.reduce((s, p) => s + Number(p.amount || 0), 0);
  const sellers = new Map();
  for (const p of newlyPaid) {
    const photo = await store.getPhoto(p.photoId);
    const ev = photo ? await store.getEvent(photo.eventId || p.eventId) : await store.getEvent(p.eventId);
    const ownerId = photoOwnerId(photo, ev);
    if (ownerId == null || sellers.has(ownerId)) continue;
    const ph = await store.findUserById(ownerId);
    sellers.set(ownerId, displayNameFor(ph) || 'Fotógrafo');
  }
  const names = [...sellers.values()].join(', ') || 'un fotógrafo';
  const n = newlyPaid.length;
  await notifyOwner(store, 'Venta nueva: $' + total.toFixed(2) + ' MXN', names + ' vendió ' + (n === 1 ? '1 foto' : n + ' fotos') + ' por $' + total.toFixed(2) + ' MXN.');
}

async function refreshPaymentsByClipId(store, clipId) {
  const payments = await store.getPaymentsByClipId(clipId);
  if (!payments.length) return { clip: null, payments, paid: false };
  const cur = await clip.getCheckout(clipId);
  const status = clipStatusToPayment(cur.status);
  if (status === 'completed') {
    const newlyPaid = [];
    for (const p of payments) {
      const r = await markPaymentPaid(store, p, cur);
      if (!r.already) { p.commissionFree = r.commissionFree; p.commissionRate = r.commissionRate; newlyPaid.push(p); }
    }
    if (newlyPaid.length) {
      // Avisos (nunca rompen el pago): al fotógrafo por correo y al
      // comprador a su campanita. Máximo 4 s entre los dos.
      try { await Promise.race([Promise.allSettled([notifySale(store, newlyPaid), notifyBuyer(store, newlyPaid)]), new Promise(r => setTimeout(r, 4000))]); } catch (_) { /* el aviso nunca rompe el pago */ }
      // Aviso al DUEÑO de la venta (2026-11-30): UN solo resumen por
      // pago confirmado. Nunca rompe el pago.
      try { await notifyOwnerSale(store, newlyPaid); } catch (_) {}
      // Recompensas de fotógrafos (2026-11-20): cada venta confirmada
      // puede completar un hito (50 fotos) del que vendió, o la
      // primera venta de un fotógrafo referido (que da la estrella a
      // quien lo invitó). Se otorgan aquí (y al abrir Recompensas);
      // nunca rompen el pago.
      try {
        const owners = new Set();
        for (const p of newlyPaid) {
          const photo = await store.getPhoto(p.photoId).catch(() => null);
          const ev = photo ? await store.getEvent(photo.eventId || p.eventId).catch(() => null) : null;
          const ownerId = photoOwnerId(photo, ev);
          if (ownerId != null) {
            owners.add(ownerId);
            const ownerUser = await store.findUserById(ownerId).catch(() => null);
            if (ownerUser && ownerUser.referredBy != null) owners.add(Number(ownerUser.referredBy));
          }
        }
        await Promise.allSettled([...owners].map(id => maybeGrantPhotographerRewards(store, id)));
      } catch (_) {}
    }
    // El código de descuento se quema SOLO ahora que el pago se confirmó
    // (idempotente: si ya estaba usado, no hace nada). Un pago fallido o
    // vencido nunca llega aquí, así que no quema el código. Cubre el
    // webhook, "Verificar pago" y el regreso desde Clip: todos pasan por
    // aquí.
    await markDiscountCodeUsedForCheckout(store, clipId, payments[0].userId);
    return { clip: cur, payments: await store.getPaymentsByClipId(clipId), paid: true };
  }
  for (const p of payments) {
    if (p.status !== status) await store.updatePaymentStatus(p.id, { status });
  }
  return { clip: cur, payments: await store.getPaymentsByClipId(clipId), paid: false };
}

// Versión de una sola fila (flujo de una foto): delega en la de grupo.
async function refreshPaymentFromClip(store, payment) {
  const r = await refreshPaymentsByClipId(store, payment.clipPaymentRequestId);
  const mine = r.payments.find(p => p.id === payment.id) || payment;
  return { clip: r.clip, payment: mine, paid: r.paid };
}

// ---- Pago en efectivo en tiendas (OXXO, 7-Eleven y más) — DESBLOQUEADO
// 2026-11-19 ----
// Orlan lo había bloqueado el 2026-11-18 porque el cobro de $50 del
// 2026-11-17 (checkout 10TIJ5OJGK) seguía sin reflejarse y no le gusta
// esperar. El 2026-11-19 se supo que Clip SÍ lo había confirmado el
// mismo martes en la noche (recibo #PAufAwcr; en OnlyClick quedó
// marcado como pagado y con las descargas liberadas). Orlan decidió
// desbloquearlo con un aviso claro: el pago en efectivo tarda hasta
// 48 horas en confirmarse. La pantalla de pago lo dice así.
// El cobro de $50 YA CREADO no se cancela: sigue pendiente y se confirma
// por webhook o con "Verificar pago" (checkout-status) igual que antes;
// nada de eso se toca aquí.
// El efectivo funciona así: basta pedir payment_method_types
// ["credit", "debit", "cash"] en custom_payment_options. El comprador
// elige "Efectivo" en la página de Clip, recibe su referencia y paga
// en OXXO, 7-Eleven o cualquiera de las tiendas que le muestre Clip;
// Clip avisa por webhook y el cobro se confirma igual que con tarjeta
// (el GET /v2/checkout no dice cómo se pagó, y no hace falta: la
// entrega es la misma). Comisión igual: 3.6% + IVA. SPEI está
// desactivado por Clip por ahora ("temporalmente desactivado" en su
// centro de ayuda), así que no se ofrece.
// La referencia vivía lo que vive el link: se ponía expires_at a 7 días
// (el default de Clip son 72 h) para que el corredor alcanzara a ir a
// la tienda.
// BUG 2026-11-17 (en vivo, no solo en la doc): Clip rechazaba TODOS los
// cobros con 400 "Invalid input" (lo vio Orlan en su teléfono, foto y
// carrito). La primera hipótesis fue expires_at con milisegundos (la doc
// oficial exige YYYY-MM-DDTHH:MM:SSZ sin milisegundos, y eso se
// arregló), pero NO era todo: los logs de Vercel del 2026-11-17 a las
// 19:06 y 19:09 muestran el error real de Clip al crear el checkout
// del carrito:
// {"message":"Invalid input","code_message":"002","detail":"Invalid option
// in payment_method_types, allowed values are
// credit|debit|cash|bank_transfer|wallet"}.
// "card" NO es un valor válido en la API en vivo, aunque la doc
// (developer.clip.mx ?page=cnp-mxn) lo sugiera: la API en vivo manda.
// Por eso ahora se manda ["credit", "debit", "cash"] (tarjeta +
// efectivo). El cobro del OXXO del 2026-11-17 ($50, checkout
// 10TIJ5OJGK) salió gracias al intento 3 (payload mínimo, sin
// custom_payment_options): era el fallback que salvaba el cobro si
// Clip volvía a rechazar un campo opcional. El intento 3 sigue
// llevando custom_payment_options con los mismos tipos, solo sin
// expires_at (así el listado de métodos queda explícito).
// expires_at en el formato EXACTO de la doc (sin milisegundos).
function clipExpiresAt() { return new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
// ¿Es un 400 de Clip? clipRequest pone e.clipStatus = status; el mensaje
// siempre es "Clip (400): ...". Solo un 400 dispara reintentos (un 401,
// 500 o fallo de red se lanza tal cual).
function isClip400(e) { return !!e && (e.clipStatus === 400 || /Clip \(400\)/.test(String(e.message || ''))); }
// Crea el link de Clip con cadena de reintentos: (1) completo (tarjeta +
// efectivo + tarjetas internacionales + expires_at en formato de la doc);
// (2) sin expires_at; (3) sin international_enabled (payload anterior a
// 2026-12-13). Así el cobro nunca se rompe por un campo opcional. Cada
// reintento se registra en el log del servidor.
// international_enabled: true (2026-12-13, pedido de Orlan): acepta
// tarjetas extranjeras Visa/Mastercard/Amex (ej. corredor de San Diego
// pagando fotos de un evento allá); el cobro sigue en MXN y el banco del
// comprador convierte a su moneda. Clip exige identidad verificada en la
// cuenta para internacionales; si Clip lo rechazara con 400, el intento 3
// crea el link sin ese campo y el cobro sale igual que antes.
async function createClipLink(opts) {
  // Método restringido por link (2026-12-18, cargo Oxxo): el cliente
  // elige en nuestra página y el link de Clip SOLO acepta ese método,
  // para que nadie pague en efectivo un link cobrado como tarjeta (ni
  // al revés). Sin método (planes, cuota de venta en sitio) queda como
  // antes: tarjeta + efectivo.
  const method = opts && opts.paymentMethod ? normalizePaymentMethod(opts.paymentMethod) : null;
  const types = method === 'oxxo' ? ['cash'] : method === 'card' ? ['credit', 'debit'] : ['credit', 'debit', 'cash'];
  const payMethods = method === 'oxxo'
    ? { payment_method_types: types }
    : { payment_method_types: types, international_enabled: true };
  const payMethodsLegacy = { payment_method_types: types };
  const attempts = [
    { ...opts, custom_payment_options: payMethods, expires_at: clipExpiresAt() },
    { ...opts, custom_payment_options: payMethods },
    { ...opts, custom_payment_options: payMethodsLegacy },
  ];
  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    try { return await clip.createCheckoutLink(attempts[i]); }
    catch (e) {
      lastErr = e;
      if (!isClip400(e) || i === attempts.length - 1) throw e;
      console.error('[clip] createCheckout intento ' + (i + 1) + ' rechazado (400): ' + (e.message || e) + ' — reintentando con menos campos opcionales');
    }
  }
  throw lastErr;
}

// POST /api/checkout-create { photoId } — crea el link de pago de Clip
// para una foto de un evento DE PAGO y devuelve la URL del checkout.
async function createCheckout(store, user, body) {
  requireUser(user);
  const photoId = Number(body.photoId);
  if (!photoId) throw err(400, 'Falta la foto.');
  const photo = await store.getPhoto(photoId);
  if (!photo) throw err(404, 'Foto no encontrada.');
  const ev = await store.getEvent(photo.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  // No se cobra una foto de un álbum oculto (salvo al dueño).
  assertEventVisible(user, ev);
  // Ni de un álbum "Próximo evento" (salvo al dueño): la foto no se
  // podría descargar después de pagar.
  if (ev.isUpcoming && !(user && user.isOwner)) throw err(404, 'Este álbum aún no tiene fotos. Las fotos estarán disponibles después de la carrera.');
  if (ev.freeMode) throw err(400, 'Ese evento es gratis, no se cobra.');
  if (user.role === 'photographer' && photoOwnerId(photo, ev) === user.id) throw err(400, 'No puedes comprar tus propias fotos.');
  if (await store.hasDownload(user.id, photo.id)) return { status: 200, data: { paid: true, photoId: photo.id } };
  const price = await photoPrice(store, photo, ev);
  // Código de descuento (opcional): se valida contra ESTE evento y se
  // aplica sobre el precio por foto, en centavos. Un código de 100% no
  // se puede cobrar (Clip no cobra $0): se avisa claro.
  let discountRow = null;
  let amount = price;
  let codeDiscount = 0;
  const rawCode = String(body.code || '').trim();
  if (rawCode) {
    discountRow = await validateDiscountCodeRow(store, rawCode, ev.id, user.id);
    codeDiscount = Math.round(price * (Number(discountRow.discountPercent) / 100) * 100) / 100;
    amount = Math.round((price - codeDiscount) * 100) / 100;
    if (amount <= 0) throw err(400, 'Ese código deja la foto en $0 y no se puede cobrar. Pídele a Orlan un código con menos descuento.');
  }
  const paymentMethod = normalizePaymentMethod(body.paymentMethod);
  const oxxoSurcharge = oxxoSurchargeFor(paymentMethod);
  const totalAmount = Math.round((amount + oxxoSurcharge) * 100) / 100;
  // Reutilizar un link pendiente vigente para no crear links de más.
  // Con código: solo si el pendiente ya lleva EL MISMO monto con
  // descuento (si se creó sin código, su monto es otro y se crea un link
  // nuevo; el pendiente viejo vence solo).
  const pending = await store.getLatestPaymentByUserPhoto(user.id, photo.id);
  if (pending && pending.status === 'pending' && pending.clipPaymentRequestId) {
    try {
      const cur = await clip.getCheckout(pending.clipPaymentRequestId);
      if (cur && (cur.status === 'CHECKOUT_CREATED' || cur.status === 'CHECKOUT_PENDING') && Number(pending.amount) === totalAmount) {
        return { status: 200, data: { checkoutUrl: cur.payment_request_url, paymentRequestId: cur.payment_request_id, amount: pending.amount, paymentMethod, oxxoSurcharge, discountCode: discountRow ? discountRow.code : null, codeDiscount } };
      }
      await store.updatePaymentStatus(pending.id, { status: clipStatusToPayment(cur.status) });
    } catch (_) { /* si Clip falla al consultar, se crea un link nuevo */ }
  }
  const ref = makeExternalRef(photo.id, user.id);
  const base = publicBase();
  const created = await createClipLink({
    amount: totalAmount,
    paymentMethod,
    currency: 'MXN',
    purchase_description: ('Foto OnlyClick — ' + ev.name + ' — ' + displayNameFor(await store.findUserById(photoOwnerId(photo, ev))) + ' — dorsal ' + ((photo.bibs || []).join(', ') || 'sin dorsal')).slice(0, 255),
    redirection_url: {
      success: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&photoId=' + photo.id,
      error: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&photoId=' + photo.id + '&result=error',
      default: base + '/',
    },
    metadata: { external_reference: ref, customer_info: { name: user.name, email: user.email } },
    webhook_url: webhookUrl(),
    override_settings: { locale: 'es-MX', tip_enabled: false },
  });
  const payment = await store.createPayment({
    clipPaymentRequestId: created.payment_request_id,
    externalReference: ref,
    userId: user.id, photoId: photo.id, eventId: ev.id,
    amount: totalAmount, currency: 'MXN', status: 'pending',
    // Cupón de recompensa: se guarda el precio SIN descuento para que
    // el reparto le pague al fotógrafo como si no hubiera cupón. Con
    // Oxxo se guarda el monto SIN el cargo de $5: el fotógrafo cobra
    // igual que con tarjeta y el extra cubre la comisión fija de Clip.
    baseAmount: discountRow && discountRow.eventId == null ? price : (oxxoSurcharge ? amount : null),
    discountCodeId: discountRow ? discountRow.id : null,
  });
  // Atar el checkout al código (sin quemarlo todavía: solo se marca
  // usado cuando Clip confirme el pago, en refreshPaymentsByClipId).
  if (discountRow) {
    try { await store.setDiscountCodePaymentRequest(discountRow.id, created.payment_request_id); } catch (_) {}
  }
  return { status: 200, data: { checkoutUrl: created.payment_request_url, paymentRequestId: created.payment_request_id, paymentId: payment.id, amount: totalAmount, price, paymentMethod, oxxoSurcharge, discountCode: discountRow ? discountRow.code : null, codeDiscount } };
}

// POST /api/checkout-create-cart { photoIds: [...] } — crea UN solo link
// de pago de Clip para todo el carrito, con los descuentos por volumen.
// El total se calcula EN EL SERVIDOR desde events.price_mxn: lo que el
// cliente manda (solo los ids) nunca decide el monto. Se guarda UNA fila
// en payments por cada foto, todas con el mismo payment_request_id.
async function createCartCheckout(store, user, body) {
  requireUser(user);
  const ids = [...new Set((Array.isArray(body.photoIds) ? body.photoIds : []).map(Number).filter(Boolean))];
  if (!ids.length) throw err(400, 'El carrito está vacío.');
  if (ids.length > CART_MAX_ITEMS) throw err(400, 'El carrito no puede tener más de ' + CART_MAX_ITEMS + ' fotos.');
  // Precios desde la base, foto por foto.
  const items = [];
  for (const id of ids) {
    const photo = await store.getPhoto(id);
    if (!photo) throw err(404, 'Foto no encontrada: ' + id + '.');
    const ev = await store.getEvent(photo.eventId);
    if (!ev) throw err(404, 'Evento no encontrado.');
    // No se cobra una foto de un álbum oculto (salvo al dueño).
    assertEventVisible(user, ev);
    // Ni de un álbum "Próximo evento" (salvo al dueño): la foto no se
    // podría descargar después de pagar.
    if (ev.isUpcoming && !(user && user.isOwner)) throw err(404, 'Este álbum aún no tiene fotos. Las fotos estarán disponibles después de la carrera.');
    if (ev.freeMode) throw err(400, 'La foto ' + id + ' es de un evento gratis: quítala del carrito y descárgala gratis.');
    // Un fotógrafo no puede comprar sus PROPIAS fotos; las de otros
    // fotógrafos sí las puede comprar como cualquier corredor.
    if (user.role === 'photographer' && photoOwnerId(photo, ev) === user.id) throw err(400, 'La foto ' + id + ' es tuya: no puedes comprar tus propias fotos. Quítala del carrito.');
    items.push({ id: photo.id, eventId: ev.id, eventName: ev.name, bibs: photo.bibs || [], price: await photoPrice(store, photo, ev) });
  }
  // Fotos ya compradas: se excluyen del cobro, no se cobran dos veces.
  const toPay = [];
  const alreadyPaid = [];
  for (const it of items) {
    if (await store.hasDownload(user.id, it.id)) alreadyPaid.push(it.id);
    else toPay.push(it);
  }
  if (!toPay.length) return { status: 200, data: { paid: true, photoIds: alreadyPaid, amount: 0 } };
  // Código de descuento (opcional): debe ser del evento de TODAS las
  // fotos del carrito (un código es por evento) — EXCEPTO los cupones de
  // recompensa (eventId NULL), que valen para CUALQUIER evento y hasta
  // mezclan eventos. Se aplica DESPUÉS de los descuentos por volumen,
  // sobre el total final (cartTotals lo reparte por paquete y por línea,
  // así las filas de pago suman el total con descuento). Un código de
  // 100% deja el total en $0 y el chequeo de abajo lo rechaza con el
  // mensaje de siempre.
  // UN SOLO CÓDIGO POR CARRITO (regla de Orlan 2026-11-20): el carrito
  // acepta un único código; si el usuario tiene dos cupones de 10%
  // (agradecimiento + referido), usa uno por compra y el otro queda
  // vigente para la siguiente.
  let discountRow = null;
  const rawCode = String(body.code || '').trim();
  if (rawCode) {
    const probe = typeof store.getDiscountCodeByCode === 'function' ? await store.getDiscountCodeByCode(rawCode.toUpperCase()).catch(() => null) : null;
    if (!(probe && probe.eventId == null)) {
      const eventIds = [...new Set(toPay.map(t => Number(t.eventId)))];
      if (eventIds.length !== 1) throw err(400, 'El código es solo para las fotos de un evento. Quita las fotos de otros eventos o paga por separado.');
    }
    discountRow = await validateDiscountCodeRow(store, rawCode, toPay[0].eventId, user.id);
  }
  const totals = cartTotals(toPay.map(t => ({ id: t.id, price: t.price })), discountRow ? Number(discountRow.discountPercent) : 0);
  if (totals.total <= 0) throw err(400, 'El total no es válido.');
  const paymentMethod = normalizePaymentMethod(body.paymentMethod);
  const oxxoSurcharge = oxxoSurchargeFor(paymentMethod);
  const totalAmount = Math.round((totals.total + oxxoSurcharge) * 100) / 100;
  if (totalAmount > CART_MAX_TOTAL) throw err(400, 'El total ($' + totalAmount + ' MXN) supera el límite de $' + CART_MAX_TOTAL + ' MXN por pago de Clip. Divide tu compra en dos carritos.');
  const base = publicBase();
  const firstRef = makeCartRef(user.id, 0);
  const created = await createClipLink({
    amount: totalAmount,
    paymentMethod,
    currency: 'MXN',
    purchase_description: ('OnlyClick: ' + toPay.length + (toPay.length === 1 ? ' foto' : ' fotos')).slice(0, 255),
    redirection_url: {
      success: base + '/api/checkout-return?ref=' + encodeURIComponent(firstRef) + '&cart=1',
      error: base + '/api/checkout-return?ref=' + encodeURIComponent(firstRef) + '&cart=1&result=error',
      default: base + '/',
    },
    metadata: { external_reference: firstRef, customer_info: { name: user.name, email: user.email } },
    webhook_url: webhookUrl(),
    override_settings: { locale: 'es-MX', tip_enabled: false },
  });
  // Una fila por foto, todas con el mismo payment_request_id. Las fotos
  // de un paquete llevan su parte del total del paquete (reparto exacto);
  // las individuales llevan su precio con su descuento.
  const rows = [];
  let refIndex = 0;
  const addRow = async (photoId, amount, baseAmount) => {
    const it = toPay.find(t => t.id === photoId);
    // Cargo Oxxo: va completo en la primera fila, con baseAmount sin
    // cargo para que el fotógrafo de esa foto cobre igual que con
    // tarjeta (el extra no entra a su reparto).
    const rowSurcharge = refIndex === 0 ? oxxoSurcharge : 0;
    rows.push(await store.createPayment({
      clipPaymentRequestId: created.payment_request_id,
      // La primera fila lleva la referencia del regreso desde Clip; las
      // demás llevan su propio índice para no chocar entre sí.
      externalReference: refIndex === 0 ? firstRef : makeCartRef(user.id, refIndex),
      userId: user.id, photoId, eventId: it.eventId,
      amount: Math.round((amount + rowSurcharge) * 100) / 100, currency: 'MXN', status: 'pending',
      // Cupón de recompensa: se guarda el precio SIN descuento para
      // que el reparto le pague al fotógrafo como si no hubiera cupón.
      baseAmount: discountRow && discountRow.eventId == null ? baseAmount : (rowSurcharge ? amount : null),
      discountCodeId: discountRow ? discountRow.id : null,
    }));
    refIndex++;
  };
  for (const pkg of totals.packages) {
    for (let i = 0; i < pkg.photoIds.length; i++) await addRow(pkg.photoIds[i], pkg.amounts[i], pkg.baseAmounts[i]);
  }
  for (const line of totals.lines) await addRow(line.id, line.lineTotal, line.baseTotal);
  // Atar el checkout al código (sin quemarlo todavía: solo se marca
  // usado cuando Clip confirme el pago, en refreshPaymentsByClipId).
  if (discountRow) {
    try { await store.setDiscountCodePaymentRequest(discountRow.id, created.payment_request_id); } catch (_) {}
  }
  return { status: 200, data: { checkoutUrl: created.payment_request_url, paymentRequestId: created.payment_request_id, paymentIds: rows.map(r => r.id), amount: totalAmount, paymentMethod, oxxoSurcharge, subtotal: totals.subtotal, discount: totals.discount, codeDiscount: totals.codeDiscount, codePercent: totals.codePercent, discountCode: discountRow ? discountRow.code : null, photoIds: toPay.map(t => t.id), alreadyPaid, packages: totals.packages, lines: totals.lines } };
}


// ---- Paquete de fotos de una persona (Orlan, 2026-12-29) ----
// Oferta pura (probable sin BD): agrupa las fotos ENCONTRADAS de una
// persona por evento+fotógrafo y dice qué paquete se ofrece. Reglas:
// evento de pago, 3+ fotos del MISMO fotógrafo, y ese fotógrafo con
// precio de paquete puesto. Sin precio no hay paquete. El precio es
// completo aunque ya tenga alguna suelta comprada (sin descuento por
// la ya comprada); si ya tiene TODAS, no se cobra otra vez.
function packageOfferFor(photos) {
  const groups = new Map();
  for (const p of (photos || [])) {
    if (!p || p.freeMode !== false) continue;
    const pkg = validPackagePrice(p.packagePriceMxn);
    if (!pkg) continue;
    const key = Number(p.eventId) + ':' + Number(p.photographerId);
    if (!groups.has(key)) groups.set(key, { eventId: Number(p.eventId), photographerId: Number(p.photographerId), photographerName: p.photographerName || '', eventName: p.eventName || '', packagePriceMxn: pkg, photoIds: [], singlesTotal: 0, ownedCount: 0 });
    const g = groups.get(key);
    if (g.photoIds.includes(Number(p.id))) continue;
    g.photoIds.push(Number(p.id));
    g.singlesTotal = Math.round((g.singlesTotal + Number(p.priceMxn || 0)) * 100) / 100;
    if (p.owned) g.ownedCount++;
  }
  return [...groups.values()]
    .filter(g => g.photoIds.length >= PACKAGE_MIN_PHOTOS)
    .map(g => ({ ...g, count: g.photoIds.length, savings: Math.round((g.singlesTotal - g.packagePriceMxn) * 100) / 100, allOwned: g.ownedCount >= g.photoIds.length }));
}

// POST /api/checkout-create-package { eventId, photographerId, photoIds,
// bib?, paymentMethod } — UN link de Clip por el paquete completo.
// El precio sale de la BD (fila del fotógrafo), NUNCA del teléfono.
// Solo entran las fotos de la lista validada: las que se suban después
// NO se incluyen (quedan fuera de las filas de pago/descarga creadas
// aquí). Si ya compró sueltas, el paquete se cobra COMPLETO igual; el
// monto se reparte entre las fotos que aún no tiene para que ventas,
// reparto y payout sumen el precio entero del paquete. Si ya tiene
// todas, no se cobra de nuevo.
async function createPackageCheckout(store, user, body) {
  requireUser(user);
  const eventId = Number(body.eventId);
  const photographerId = Number(body.photographerId);
  const ids = [...new Set((Array.isArray(body.photoIds) ? body.photoIds : []).map(Number).filter(Boolean))];
  if (!Number.isInteger(eventId) || !Number.isInteger(photographerId)) throw err(400, 'Falta el evento o el fotógrafo del paquete.');
  if (ids.length < PACKAGE_MIN_PHOTOS) throw err(400, 'El paquete es desde ' + PACKAGE_MIN_PHOTOS + ' fotos de la misma persona.');
  if (ids.length > CART_MAX_ITEMS) throw err(400, 'El paquete no puede tener más de ' + CART_MAX_ITEMS + ' fotos.');
  const ev = await store.getEvent(eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  assertEventVisible(user, ev);
  if (ev.isUpcoming && !(user && user.isOwner)) throw err(404, 'Este álbum aún no tiene fotos. Las fotos estarán disponibles después de la carrera.');
  if (ev.freeMode) throw err(400, 'Ese evento es gratis: no se cobra paquete.');
  if (user.role === 'photographer' && photographerId === user.id) throw err(400, 'No puedes comprar el paquete de tus propias fotos.');
  const packagePrice = await packagePriceFor(store, ev, photographerId);
  if (!packagePrice) throw err(400, 'Ese fotógrafo no ofrece paquete en este evento.');
  // Validar foto por foto contra la BD: existe, es de este evento y es
  // de ESTE fotógrafo (nunca se mezclan fotógrafos en un paquete).
  const photos = [];
  for (const id of ids) {
    const photo = await store.getPhoto(id);
    if (!photo) throw err(404, 'Foto no encontrada: ' + id + '.');
    if (Number(photo.eventId) !== eventId) throw err(400, 'La foto ' + id + ' no es de este evento.');
    if (photoOwnerId(photo, ev) !== photographerId) throw err(400, 'La foto ' + id + ' es de otro fotógrafo: el paquete es por fotógrafo.');
    photos.push(photo);
  }
  // Con dorsal, el servidor comprueba que cada foto sí es de ese dorsal
  // (la lista no puede traer fotos de otra persona). Sin dorsal (selfie)
  // no hay forma de re-comprobar el rostro aquí: se valida evento y
  // fotógrafo, igual que el carrito valida las fotos que el corredor
  // eligió de sus resultados.
  const bib = normBib(body.bib);
  if (bib) {
    for (const photo of photos) {
      if (!(photo.bibs || []).map(normBib).includes(bib)) throw err(400, 'La foto ' + photo.id + ' no es del dorsal ' + bib + '.');
    }
  }
  const owned = new Set();
  for (const d of await store.listDownloadsByUser(user.id)) owned.add(d.photoId);
  const toPay = photos.filter(ph => !owned.has(ph.id));
  if (!toPay.length) return { status: 200, data: { paid: true, alreadyOwned: true, photoIds: ids, amount: 0, packagePriceMxn: packagePrice } };
  const paymentMethod = normalizePaymentMethod(body.paymentMethod);
  const oxxoSurcharge = oxxoSurchargeFor(paymentMethod);
  const totalAmount = Math.round((packagePrice + oxxoSurcharge) * 100) / 100;
  if (totalAmount > CART_MAX_TOTAL) throw err(400, 'El total ($' + totalAmount + ' MXN) supera el límite de $' + CART_MAX_TOTAL + ' MXN por pago de Clip.');
  // Reutilizar un link pendiente idéntico (mismas fotos por desbloquear
  // y mismo total) para no crear dos links cobrables del mismo paquete.
  const wantKey = toPay.map(ph => ph.id).sort((a, b) => a - b).join(',');
  const latest = await store.getLatestPaymentByUserPhoto(user.id, toPay[0].id).catch(() => null);
  if (latest && latest.status === 'pending' && latest.clipPaymentRequestId) {
    const rows = await store.getPaymentsByClipId(latest.clipPaymentRequestId).catch(() => []);
    const rowKey = rows.map(r => r.photoId).sort((a, b) => a - b).join(',');
    const rowTotal = Math.round(rows.reduce((sum, r) => sum + Number(r.amount || 0), 0) * 100) / 100;
    if (rows.length && rows.every(r => r.status === 'pending' && r.userId === user.id) && rowKey === wantKey && rowTotal === totalAmount) {
      try {
        const cur = await clip.getCheckout(latest.clipPaymentRequestId);
        if (cur && (cur.status === 'CHECKOUT_CREATED' || cur.status === 'CHECKOUT_PENDING')) {
          return { status: 200, data: { checkoutUrl: cur.payment_request_url, paymentRequestId: cur.payment_request_id, amount: totalAmount, packagePriceMxn: packagePrice, paymentMethod, oxxoSurcharge, photoIds: ids, count: ids.length, reused: true } };
        }
        for (const r of rows) await store.updatePaymentStatus(r.id, { status: clipStatusToPayment(cur.status) });
      } catch (_) { /* si Clip falla al consultar, se crea un link nuevo */ }
    }
  }
  const base = publicBase();
  const firstRef = makeCartRef(user.id, 0);
  const phUser = await store.findUserById(photographerId).catch(() => null);
  const created = await createClipLink({
    amount: totalAmount,
    paymentMethod,
    currency: 'MXN',
    purchase_description: ('OnlyClick: paquete de ' + ids.length + ' fotos — ' + ev.name + (phUser ? ' — ' + displayNameFor(phUser) : '')).slice(0, 255),
    redirection_url: {
      success: base + '/api/checkout-return?ref=' + encodeURIComponent(firstRef) + '&cart=1&package=1',
      error: base + '/api/checkout-return?ref=' + encodeURIComponent(firstRef) + '&cart=1&package=1&result=error',
      default: base + '/',
    },
    metadata: { external_reference: firstRef, customer_info: { name: user.name, email: user.email } },
    webhook_url: webhookUrl(),
    override_settings: { locale: 'es-MX', tip_enabled: false },
  });
  // Una fila por foto por desbloquear, mismo payment_request_id (igual
  // que el carrito): al confirmarse, markPaymentPaid crea/reactiva la
  // descarga de CADA foto de la lista y solo de esas. El precio completo
  // se reparte en centavos exactos entre esas filas; el cargo Oxxo va
  // en la primera con baseAmount sin cargo (no entra al reparto).
  const amounts = splitAmount(packagePrice, toPay.length);
  const rows = [];
  for (let i = 0; i < toPay.length; i++) {
    const rowSurcharge = i === 0 ? oxxoSurcharge : 0;
    rows.push(await store.createPayment({
      clipPaymentRequestId: created.payment_request_id,
      externalReference: i === 0 ? firstRef : makeCartRef(user.id, i),
      userId: user.id, photoId: toPay[i].id, eventId: ev.id,
      amount: Math.round((amounts[i] + rowSurcharge) * 100) / 100, currency: 'MXN', status: 'pending',
      baseAmount: rowSurcharge ? amounts[i] : null,
      discountCodeId: null,
    }));
  }
  return { status: 200, data: { checkoutUrl: created.payment_request_url, paymentRequestId: created.payment_request_id, paymentIds: rows.map(r => r.id), amount: totalAmount, packagePriceMxn: packagePrice, paymentMethod, oxxoSurcharge, photoIds: ids, count: ids.length, alreadyOwnedCount: ids.length - toPay.length } };
}

// GET /api/checkout-return?ref=...&photoId=... — Clip redirige aquí
// después del pago. Verifica con Clip y redirige (302) al corredor.
// NO requiere sesión: la verificación es contra Clip, no contra el token.
async function checkoutReturn(store, query) {
  const ref = String(query.ref || '');
  const pid = String(query.pid || '');
  const photoId = Number(query.photoId || 0);
  const isCart = String(query.cart || '') === '1';
  const isPackage = String(query.package || '') === '1';
  const base = publicBase();
  let payment = null;
  if (ref) payment = await store.getPaymentByExternalRef(ref);
  if (!payment && pid) {
    const rows = await store.getPaymentsByClipId(pid);
    payment = rows[0] || null;
  }
  if (!payment) {
    // Regreso de una inscripción a carrera (2026-11-29): se verifica
    // con Clip y se vuelve a la página de la carrera con el dorsal.
    let reg = null;
    if (ref) reg = await tryStore(store, 'getRegistrationByExternalRef', ref);
    if (!reg && pid) reg = await tryStore(store, 'getRegistrationByClipId', pid);
    if (reg) {
      const back = base + '/?race=' + reg.raceId;
      try {
        const r = await refreshRegistrationFromClip(store, reg);
        if (r.paid) return { status: 302, redirect: back + '&paid=1', data: {} };
        if (r.reg && (r.reg.status === 'cancelled' || r.reg.status === 'expired')) return { status: 302, redirect: back + '&pay=failed', data: {} };
        return { status: 302, redirect: back + '&pay=pending', data: {} };
      } catch (_) {
        return { status: 302, redirect: back + '&pay=pending', data: {} };
      }
    }
  }
  if (!payment) return { status: 302, redirect: base + '/?pay=error', data: {} };
  // Regreso de un carrito: se verifica TODO el checkout (todas sus
  // fotos) y se vuelve a la vista del carrito con el pid para que el
  // frontend lo re-consulte y limpie el carrito al confirmarse.
  if (isCart) {
    const clipId = payment.clipPaymentRequestId;
    const cartBack = base + '/?view=cart&pid=' + encodeURIComponent(clipId) + (isPackage ? '&package=1' : '');
    try {
      const r = await refreshPaymentsByClipId(store, clipId);
      if (r.paid) return { status: 302, redirect: cartBack + '&paid=1', data: {} };
      const st = r.payments[0] ? r.payments[0].status : 'pending';
      if (st === 'cancelled' || st === 'expired') return { status: 302, redirect: cartBack + '&pay=failed', data: {} };
      return { status: 302, redirect: cartBack + '&pay=pending', data: {} };
    } catch (_) {
      return { status: 302, redirect: cartBack + '&pay=pending', data: {} };
    }
  }
  const back = base + '/?event=' + payment.eventId + (photoId ? '&photo=' + photoId : '');
  try {
    const r = await refreshPaymentFromClip(store, payment);
    if (r.paid) return { status: 302, redirect: back + '&paid=1', data: {} };
    if (r.payment.status === 'cancelled' || r.payment.status === 'expired') return { status: 302, redirect: back + '&pay=failed', data: {} };
    // Pago en proceso (ej. efectivo en OXXO: el cliente paga después).
    return { status: 302, redirect: back + '&pay=pending', data: {} };
  } catch (_) {
    // Clip no respondió: no bloquear al corredor; la app re-consulta sola.
    return { status: 302, redirect: back + '&pay=pending', data: {} };
  }
}

// POST /api/checkout-status { paymentRequestId } o { photoId } o
// { photoIds: [...] } — para que el frontend pregunte si un pago
// pendiente ya se confirmó.
//  - paymentRequestId: estado de TODO un checkout (una foto o un carrito
//    completo); devuelve photoIds y count.
//  - photoIds: estado por foto (útil tras pagar un carrito).
//  - photoId: como antes, una sola foto.
async function checkoutStatus(store, user, body) {
  requireUser(user);
  // Carrito (o foto suelta) por payment_request_id.
  if (body.paymentRequestId) {
    const payments = await store.getPaymentsByClipId(String(body.paymentRequestId));
    if (!payments.length) return { status: 200, data: { paid: false, status: 'none' } };
    // Ver el estado: el que pagó, el dueño, o el fotógrafo DE LA FOTO.
    const ev0 = await store.getEvent(payments[0].eventId);
    const ph0 = await store.getPhoto(payments[0].photoId);
    if (payments[0].userId !== user.id && !(await isPhotoOwner(user, ph0, ev0))) throw err(403, 'Ese pago no es tuyo.');
    const photoIds = payments.map(p => p.photoId);
    if (payments.every(p => p.status === 'completed')) return { status: 200, data: { paid: true, status: 'completed', photoIds, count: payments.length, receiptNo: payments[0].receiptNo || '' } };
    if (payments.every(p => p.status === 'cancelled' || p.status === 'expired')) return { status: 200, data: { paid: false, status: payments[0].status, photoIds, count: payments.length } };
    try {
      const r = await refreshPaymentsByClipId(store, String(body.paymentRequestId));
      return { status: 200, data: { paid: r.paid, status: r.payments[0] ? r.payments[0].status : 'pending', photoIds: r.payments.map(p => p.photoId), count: r.payments.length, receiptNo: r.payments[0] ? (r.payments[0].receiptNo || '') : '' } };
    } catch (_) {
      return { status: 200, data: { paid: false, status: payments[0].status, clipError: true, photoIds, count: payments.length } };
    }
  }
  // Estado por foto, para una lista de ids. Antes se preguntaba foto
  // por foto (2 consultas por foto, una por una) y abrir un álbum de
  // pago tardaba segundos; ahora son 2 consultas en total, en paralelo
  // (Orlan 2026-11-22). La respuesta es la misma de antes.
  if (Array.isArray(body.photoIds) && body.photoIds.length) {
    const ids = body.photoIds.map(Number).filter(Boolean);
    const [downloads, latest] = await Promise.all([
      store.listDownloadsByUser(user.id),
      store.getLatestPaymentsByUserPhotos(user.id, ids),
    ]);
    const owned = new Set(downloads.map(d => Number(d.photoId)));
    const photos = ids.map(id => {
      const p = latest.get(id);
      return { photoId: id, paid: owned.has(id) || !!(p && p.status === 'completed'), status: owned.has(id) ? 'completed' : (p ? p.status : 'none') };
    });
    return { status: 200, data: { paid: photos.length > 0 && photos.every(x => x.paid), photos } };
  }
  // Una foto: como antes.
  let payment = null;
  if (body.photoId) payment = await store.getLatestPaymentByUserPhoto(user.id, Number(body.photoId));
  if (!payment) return { status: 200, data: { paid: false, status: 'none' } };
  const evPay = await store.getEvent(payment.eventId);
  const phPay = await store.getPhoto(payment.photoId);
  if (payment.userId !== user.id && !(await isPhotoOwner(user, phPay, evPay))) throw err(403, 'Ese pago no es tuyo.');
  if (payment.status === 'completed') return { status: 200, data: { paid: true, status: 'completed', receiptNo: payment.receiptNo || '' } };
  if (payment.status === 'cancelled' || payment.status === 'expired') return { status: 200, data: { paid: false, status: payment.status } };
  try {
    const r = await refreshPaymentFromClip(store, payment);
    return { status: 200, data: { paid: r.paid, status: r.payment.status, receiptNo: r.payment.receiptNo || '' } };
  } catch (_) {
    return { status: 200, data: { paid: false, status: payment.status, clipError: true } };
  }
}

// GET /api/my-pending-payments — pagos del usuario que siguen en
// proceso (Clip aún no los confirma). Solo para "Mis fotos": avisa
// que hay un pago en camino y ofrece "Verificar pago" por cada uno,
// en vez de dejarlo pagar de nuevo a ciegas (Orlan, 2026-11-22).
// No incluye pagos de fotos que ya son suyas (otro intento posterior
// ya se confirmó y la foto está en Mis fotos): esos pendientes viejos
// no se muestran. Solo aparecen en este camino anormal; el flujo
// normal de pago exitoso no cambia nada.
async function myPendingPayments(store, user) {
  requireUser(user);
  const [pending, downloads] = await Promise.all([
    store.listPendingPaymentsByUser(user.id),
    store.listDownloadsByUser(user.id),
  ]);
  const owned = new Set(downloads.map(d => Number(d.photoId)));
  const payments = (pending || [])
    .filter(p => !owned.has(Number(p.photoId)))
    .map(p => ({ photoId: Number(p.photoId), eventId: Number(p.eventId), amount: Number(p.amount || 0), createdAt: p.createdAt || '' }));
  return { status: 200, data: { payments } };
}

// POST /api/clip-webhook?s=<secreto> — aviso de Clip cuando cambia un
// pago. El payload v2 es mínimo: { id, resource, resource_status }.
// NO trae monto ni estado confiable: solo sirve de pista para volver a
// consultar GET /v2/checkout/{id}. Responde 200 rápido (Clip reintenta
// si no recibe 2xx). La doc de Clip menciona validar que origin sea
// "checkout-api", pero su tabla de payload no incluye ese campo: si viene
// y no es ese valor se ignora; si no viene, igual se procesa porque la
// verificación real es el GET a Clip.
async function clipWebhook(store, body, query) {
  const secret = (process.env.CLIP_WEBHOOK_SECRET || '').replace(/[^\x20-\x7E]/g, '').trim();
  if (secret) {
    const got = String((query && query.s) || '');
    if (!got || got !== secret) return { status: 200, data: { ok: false, reason: 'bad-secret' } };
  }
  const id = String((body && body.id) || '');
  const resource = String((body && body.resource) || '');
  if (!id) return { status: 200, data: { ok: false, reason: 'no-id' } };
  if (body.origin && body.origin !== 'checkout-api') return { status: 200, data: { ok: true, ignored: 'origin' } };
  if (resource && resource !== 'CHECKOUT') return { status: 200, data: { ok: true, ignored: resource } };
  // Un checkout puede cubrir varias fotos (carrito): todas sus filas
  // comparten el payment_request_id y se marcan juntas.
  const payments = await store.getPaymentsByClipId(id);
  if (!payments.length) {
    // Pago de PLAN mensual (no de foto): si hay una fila de plan_payments
    // con ese clip id y no está completada, se re-consulta Clip y si
    // está COMPLETED se activa el plan. El flujo de fotos no se toca.
    const planRow = (await tryStore(store, 'getPlanPaymentByClipId', id)) || null;
    if (!planRow) {
      // Cuota de venta en sitio (2026-12-09): si hay una fila de
      // onsite_fee_payments con ese clip id y no está completada, se
      // re-consulta Clip y si está COMPLETED se marca pagada y la venta
      // en sitio queda activada. Sin expiración automática del pendiente.
      const feeRow = (await tryStore(store, 'getOnsiteFeePaymentByClipId', id)) || null;
      if (feeRow) {
        if (feeRow.status === 'completed') return { status: 200, data: { ok: true, already: true } };
        if (feeRow.status === 'cancelled') return { status: 200, data: { ok: true, ignored: feeRow.status } };
        try {
          const cur = await clip.getCheckout(id);
          if (clipStatusToPayment(cur.status) !== 'completed') return { status: 200, data: { ok: true, paid: false, status: clipStatusToPayment(cur.status) } };
          const done = await completeOnsiteFeePayment(store, feeRow);
          return { status: 200, data: { ok: true, paid: true, status: 'completed', onsiteFee: done.feePayment } };
        } catch (_) {
          return { status: 200, data: { ok: false, reason: 'clip-error' } };
        }
      }
      // Inscripción a carrera (2026-11-29): si hay una inscripción con
      // ese clip id y no está confirmada, se re-consulta Clip y si está
      // COMPLETED se confirma y se asigna el dorsal. Los flujos de
      // fotos y planes no se tocan.
      const reg = (await tryStore(store, 'getRegistrationByClipId', id)) || null;
      if (!reg) return { status: 200, data: { ok: true, ignored: 'unknown-payment' } };
      if (reg.status === 'completed') return { status: 200, data: { ok: true, already: true } };
      if (reg.status === 'cancelled' || reg.status === 'expired') return { status: 200, data: { ok: true, ignored: reg.status } };
      try {
        const r = await refreshRegistrationFromClip(store, reg);
        return { status: 200, data: { ok: true, paid: r.paid, status: r.reg ? r.reg.status : 'pending', bib: r.reg ? r.reg.bib : null } };
      } catch (_) {
        return { status: 200, data: { ok: false, reason: 'clip-error' } };
      }
    }
    if (planRow.status === 'completed') return { status: 200, data: { ok: true, already: true } };
    // Un pendiente cancelado o vencido NO se activa solo por el webhook:
    // si el dinero llegó tarde a Clip, el dueño lo activa a mano con
    // "Marcar pagado".
    if (planRow.status === 'cancelled' || planRow.status === 'expired') return { status: 200, data: { ok: true, ignored: planRow.status } };
    if (isPlanPaymentExpired(planRow)) {
      await tryStore(store, 'updatePlanPayment', planRow.id, { status: 'expired' });
      return { status: 200, data: { ok: true, paid: false, status: 'expired' } };
    }
    try {
      const cur = await clip.getCheckout(id);
      if (clipStatusToPayment(cur.status) !== 'completed') return { status: 200, data: { ok: true, paid: false, status: clipStatusToPayment(cur.status) } };
      const done = await completePlanPayment(store, planRow);
      return { status: 200, data: { ok: true, paid: true, status: 'completed', plan: planRow.plan, expiresAt: done.expiresAt } };
    } catch (_) {
      return { status: 200, data: { ok: false, reason: 'clip-error' } };
    }
  }
  if (payments.every(p => p.status === 'completed')) return { status: 200, data: { ok: true, already: true } };
  try {
    const r = await refreshPaymentsByClipId(store, id);
    return { status: 200, data: { ok: true, paid: r.paid, status: r.payments[0] ? r.payments[0].status : 'pending', photos: r.payments.length } };
  } catch (_) {
    return { status: 200, data: { ok: false, reason: 'clip-error' } };
  }
}

// POST /api/set-event-price { eventId, priceMxn } — el fotógrafo fija
// el precio por foto de su evento (solo importa en eventos de pago).
async function setEventPrice(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(body.eventId);
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.photographerId !== user.id) throw err(403, 'Ese evento no es tuyo.');
  // Álbum exclusivo: no tiene precio, las fotos son gratis.
  if (ev.isExclusive) throw err(400, 'Un álbum exclusivo OnlyClick no tiene precio: las fotos son gratis.');
  const price = Number(body.priceMxn);
  if (!Number.isFinite(price) || price < 1 || price > 5000) throw err(400, 'El precio por foto debe ser entre $1 y $5,000 MXN.');
  enforceMinPrice(user, price);
  const updated = await store.updateEvent(ev.id, { priceMxn: Math.round(price * 100) / 100 });
  // El precio que se ve en cada foto sale de la fila de participante del
  // fotógrafo (photoPrice), no del evento: si solo se actualiza el
  // evento, las fotos del dueño seguirían mostrando el precio viejo
  // (BUG 2026-11-17: álbum a $25, fotos a $20). Sincronizar la fila del
  // que guarda el precio; las de los demás fotógrafos no se tocan.
  // Si la tabla aún no existe, se ignora: sin fila, las fotos heredan el
  // precio del evento (mismo patrón que createEvent).
  try { await store.joinEvent(ev.id, user.id, updated.priceMxn); } catch (_) {}
  return { status: 200, data: { event: updated } };
}

// ---- Planes de fotógrafo (2026-11-24) ----
function publicPlanPayment(r) {
  return r ? { id: r.id, photographerId: r.photographerId, plan: r.plan, amountMxn: Number(r.amountMxn || 0), clipPaymentRequestId: r.clipPaymentRequestId || null, paymentUrl: r.paymentUrl || null, status: r.status, createdAt: r.createdAt || null, paidAt: r.paidAt || null } : null;
}

// Vencimiento de un pendiente de plan: 3 días sin pagar desde que se
// creó (misma ventana que la gracia del plan, pero esto vence el PAGO,
// no los beneficios). Un pendiente vencido ya no se activa solo: el
// dueño puede activarlo a mano con "Marcar pagado" si el dinero llegó
// a Clip. La migración ya acepta los estados 'cancelled' y 'expired'.
function planPaymentExpiresAtMs(row) {
  const t = row && row.createdAt ? new Date(row.createdAt).getTime() : NaN;
  return Number.isFinite(t) ? t + PLAN_PENDING_EXPIRY_DAYS * 24 * 3600 * 1000 : null;
}
function isPlanPaymentExpired(row, nowMs) {
  const exp = planPaymentExpiresAtMs(row);
  return exp !== null && (Number(nowMs) || Date.now()) >= exp;
}

// Vencimiento perezoso: marca 'expired' los pendientes de un fotógrafo
// con más de 3 días y devuelve SOLO los que siguen vivos (pending).
// Los 'completed' no se tocan. Si el store no tiene los métodos,
// devuelve la lista tal cual (sin vencer nada).
async function livePlanPayments(store, photographerId) {
  const list = (await tryStore(store, 'listPlanPaymentsByPhotographer', photographerId)) || [];
  const live = [];
  for (const r of list) {
    if (r.status === 'pending' && isPlanPaymentExpired(r)) {
      await tryStore(store, 'updatePlanPayment', r.id, { status: 'expired' });
    } else if (r.status === 'pending') {
      live.push(r);
    }
  }
  return live;
}

// Cancela los demás pendientes de un fotógrafo, dejando solo el pago
// indicado: al elegir un plan nuevo, el pendiente viejo deja de
// contar (Orlan, 2026-11-25: "que se quede pendiente el último que
// generó"). Solo se cancelan filas 'pending'; las 'completed' no se
// tocan. Sin avisos al dueño (evita ruido en la campanita).
async function cancelOtherPlanPayments(store, photographerId, keepId) {
  const list = (await tryStore(store, 'listPlanPaymentsByPhotographer', photographerId)) || [];
  for (const r of list) {
    if (r.status === 'pending' && r.plan !== 'extra' && Number(r.id) !== Number(keepId)) {
      await tryStore(store, 'updatePlanPayment', r.id, { status: 'cancelled' });
    }
  }
}

// Activa (o renueva) un plan pagado: el mes nuevo corre desde la fecha
// de pago, no desde el vencimiento viejo. Se usa desde el webhook, desde
// plan-payment-status y desde plan-payment-mark-paid. La fila de
// plan_payments se marca completed DESPUÉS de que esto no falle: si el
// updateUser falla, no se marca nada como pagado.
async function activatePlan(store, photographerId, plan) {
  if (plan !== 'lite' && plan !== 'pro') throw err(400, 'Plan no válido.');
  const now = Date.now();
  const expiresAt = new Date(now + PLAN_MONTH_DAYS * 24 * 3600 * 1000).toISOString();
  // Renovación anticipada: si ya traía Lite/Pro activo (o en gracia) y
  // paga el mismo o mayor plan, el conteo se reinicia hoy. Primer
  // pago, mes regalado o baja de plan: sin reinicio (mes calendario).
  const before = await store.findUserById(photographerId).catch(() => null);
  const epBefore = before ? effectivePlan(before, now) : null;
  const isEarlyRenewal = !!(epBefore && (epBefore.plan === 'lite' || epBefore.plan === 'pro')
    && (epBefore.status === 'active' || epBefore.status === 'grace')
    && PLAN_RANK[plan] >= PLAN_RANK[epBefore.plan]);
  const patch = { plan, planExpiresAt: expiresAt };
  if (isEarlyRenewal) patch.planCycleStartedAt = new Date(now).toISOString();
  const updated = await store.updateUser(photographerId, patch);
  if (!updated) throw err(404, 'Fotógrafo no encontrado.');
  return updated;
}

async function planStatus(store, user) {
  requirePhotographer(user);
  let ep = effectivePlan(user);
  // Baja perezosa: solo aquí se persiste la baja a Gratis cuando el
  // plan pagado ya pasó la gracia.
  if (ep.status === 'expired') {
    const updated = await store.updateUser(user.id, { plan: 'gratis', planExpiresAt: null, planCycleStartedAt: null });
    ep = effectivePlan(updated || { ...user, plan: 'gratis', planExpiresAt: null, planCycleStartedAt: null });
    // Aviso al dueño: el plan venció (pasaron los 3 días de gracia sin
    // pago) y el fotógrafo bajó a Gratis. Solo se avisa aquí, cuando la
    // baja se persiste; la siguiente vez ya es Gratis y no se repite.
    await notifyOwner(store, 'El plan de ' + displayNameFor(user) + ' venció y bajó a Gratis', 'Pasaron los 3 días de gracia sin pago.');
  }
  const uploadsUsed = user.isOwner ? 0 : await uploadsUsedInPeriod(store, user, ep);
  const extraPhotos = user.isOwner ? 0 : await extraPhotosThisMonth(store, user.id, null, user, ep);
  const cycleStartMs = planCycleStartMs(user, ep);
  const canRenewEarly = !user.isOwner && (ep.plan === 'lite' || ep.plan === 'pro') && (ep.status === 'active' || ep.status === 'grace');
  const cap = Number.isFinite(ep.uploadCap) ? ep.uploadCap + extraPhotos : ep.uploadCap;
  const pendingList = await livePlanPayments(store, user.id);
  // Solo los pendientes vivos, del más nuevo al más viejo (el store ya
  // los ordena por id desc). Los viejos se cancelan al elegir otro plan
  // y los de más de 3 días se vencen solos (ver livePlanPayments): un
  // fotógrafo ya no puede acumular dos pendientes.
  const pendings = pendingList || [];
  const pending = pendings[0] || null;
  return { status: 200, data: {
    plan: ep.plan, label: ep.label, commissionRate: ep.commissionRate, monthlyFee: ep.monthlyFee,
    uploadCap: Number.isFinite(cap) ? cap : null,
    uploadsUsed, uploadsLeft: Number.isFinite(cap) ? Math.max(0, cap - uploadsUsed) : null,
    expiresAt: ep.expiresAt, graceUntil: ep.graceUntil, status: ep.status,
    baseUploadCap: Number.isFinite(ep.uploadCap) ? ep.uploadCap : null,
    extraPhotos, extraBlock: { photos: EXTRA_BLOCK_PHOTOS, priceMxn: EXTRA_BLOCK_PRICE_MXN },
    cycleStartedAt: cycleStartMs !== null ? new Date(cycleStartMs).toISOString() : null,
    canRenewEarly,
    pendingPayment: publicPlanPayment(pending),
    pendingPayments: pendings.map(publicPlanPayment),
    plans: ['gratis', 'lite', 'pro'].map(id => { const p = PLANS[id]; return { id: p.id, label: p.label, commissionRate: p.commissionRate, monthlyFee: p.monthlyFee, uploadCap: p.uploadCap }; }),
  } };
}

// Genera (o reutiliza) el link de Clip de una fila de plan_payments.
// Lo usan plan-select (la fotógrafa paga sola, sin Orlan) y
// plan-payment-create (respaldo del dueño). Si la fila ya tiene link,
// lo devuelve sin llamar a Clip.
async function ensurePlanPaymentLink(store, row) {
  if (row.paymentUrl) return publicPlanPayment(row);
  const base = publicBase();
  const ref = ('OC-PLAN-' + row.id + '-' + crypto.randomBytes(4).toString('hex')).slice(0, 36);
  const label = row.plan === 'pro' ? 'Pro' : row.plan === 'extra' ? 'Bloque extra' : 'Lite';
  const created = await createClipLink({
    amount: Number(row.amountMxn || 0),
    currency: 'MXN',
    purchase_description: (row.plan === 'extra' ? 'Bloque extra de 1,000 fotos OnlyClick (este mes)' : 'Plan ' + label + ' OnlyClick (1 mes)').slice(0, 255),
    redirection_url: { success: base + '/?plan=pagado', error: base + '/?plan=error', default: base + '/?plan=error' },
    metadata: { external_reference: ref },
    webhook_url: webhookUrl(),
    override_settings: { locale: 'es-MX', tip_enabled: false },
  });
  const updated = await store.updatePlanPayment(row.id, { clipPaymentRequestId: created.payment_request_id, paymentUrl: created.payment_request_url });
  return publicPlanPayment(updated || row);
}

// Genera el link de Clip de una fila de plan_payments o FALLA con
// mensaje claro (502): si Clip está caído o la fila queda sin link, la
// fotógrafa vería el aviso de "pago listo" sin botón para pagar (eso le
// pasó a Sandy con Lite: aviso de éxito y ningún pago Lite en la BD).
// Nunca devuelve éxito sin link. El error original queda en el log.
async function planPaymentLinkOrFail(store, row) {
  let out = null;
  try { out = await ensurePlanPaymentLink(store, row); }
  catch (e) { console.error('[plan] no se pudo generar el link de Clip: ' + (e.message || e)); out = null; }
  if (!out || !out.paymentUrl) throw err(502, 'No se pudo generar el link de pago de Clip. Inténtalo de nuevo.');
  return out;
}

// POST /api/plan-select { plan } — el fotógrafo elige plan. Gratis =
// baja inmediata. lite/pro = crea (o devuelve) la fila pendiente de
// plan_payments CON el link de Clip ya generado, para que la fotógrafa
// pague sola sin Orlan; NO activa el plan (eso lo hace el pago).
// Si ya está en ese plan pagado y activo, no crea nada. Si ya hay un
// pendiente del mismo plan, devuelve la misma fila (con su link).
// Solo queda pendiente el ÚLTIMO que se generó: al crear (o devolver)
// el pendiente con link, los demás pendientes del fotógrafo se cancelan
// (Orlan, 2026-11-25). Si Clip falla, el viejo se conserva y el
// reintento lo reutiliza. Los pendientes de más de 3 días se vencen
// solos al leerlos (ver livePlanPayments).
async function planSelect(store, user, body) {
  requirePhotographer(user);
  const plan = String(body.plan || '').trim().toLowerCase();
  if (plan !== 'gratis' && plan !== 'lite' && plan !== 'pro') throw err(400, 'Plan no válido. Elige Gratis, Lite o Pro.');
  if (plan === 'gratis') {
    await store.updateUser(user.id, { plan: 'gratis', planExpiresAt: null, planCycleStartedAt: null });
    return { status: 200, data: { ok: true, plan: 'gratis', planPayment: null } };
  }
  const ep = effectivePlan(user);
  // Renovación anticipada: elegir el mismo plan activo YA crea el pago;
  // al confirmarse, el conteo se reinicia y el plan corre 30 días
  // desde el pago (ver activatePlan).
  const isRenewal = ep.plan === plan && (ep.status === 'active' || ep.status === 'grace');
  if (typeof store.createPlanPayment !== 'function' || typeof store.listPlanPaymentsByPhotographer !== 'function') throw err(503, 'Los pagos de planes aún no están activados.');
  // Primero vencen los pendientes viejos (más de 3 días): un pendiente
  // vencido no se reutiliza, se crea uno nuevo.
  const existing = await livePlanPayments(store, user.id);
  const pending = existing.find(r => r.plan === plan);
  if (pending) {
    // Pendiente del flujo viejo (sin link) o con link: en ambos casos
    // se devuelve la misma fila con su link, sin duplicar. Si el link
    // no se puede generar, es error, nunca éxito (ver planPaymentLinkOrFail).
    const out = await planPaymentLinkOrFail(store, pending);
    // Solo queda pendiente el último que se generó: los demás
    // pendientes de este fotógrafo se cancelan (sin aviso al dueño).
    await cancelOtherPlanPayments(store, user.id, pending.id);
    return { status: 200, data: { ok: true, plan, planPayment: out } };
  }
  const row = await store.createPlanPayment({ photographerId: user.id, plan, amountMxn: PLANS[plan].monthlyFee, status: 'pending' });
  const out = await planPaymentLinkOrFail(store, row);
  // Solo queda pendiente el último que se generó: si el link se creó
  // con éxito, los pendientes viejos se cancelan. Si Clip falló, la
  // función anterior ya tiró 502 y el viejo se conserva (el reintento
  // lo reutiliza).
  await cancelOtherPlanPayments(store, user.id, row.id);
  // Aviso al dueño: el fotógrafo eligió un plan de pago y la
  // mensualidad quedó pendiente. Solo cuando se CREA el pendiente: si
  // vuelve a picar el mismo plan se devuelve la fila que ya tiene y no
  // se vuelve a avisar.
  await notifyOwner(store, displayNameFor(user) + (isRenewal ? ' quiere renovar anticipado el plan ' : ' eligió el plan ') + PLANS[plan].label + ', pendiente de pago', 'La mensualidad de $' + PLANS[plan].monthlyFee + ' MXN está pendiente de pago. El link de Clip ya se le generó para que pague solo.' + (isRenewal ? ' Al pagarse, su conteo de fotos se reinicia.' : ''));
  return { status: 200, data: { ok: true, plan, renewal: isRenewal, planPayment: out } };
}

// POST /api/extra-block-buy — cualquier fotógrafo (también Gratis)
// compra un bloque extra: crea fila plan_payments plan='extra' $99 con
// link de Clip. Cada compra es una fila nueva (varios bloques); NO
// cancela pendientes de plan ni otros bloques. Al confirmarse el pago
// (webhook / Verificar pago / Marcar pagado) suma +1,000 al tope del
// mes en que se pagó.
async function extraBlockBuy(store, user) {
  requirePhotographer(user);
  if (user.isOwner) throw err(400, 'Eres el dueño: no tienes tope, no necesitas bloques extra.');
  if (typeof store.createPlanPayment !== 'function') throw err(503, 'Los pagos aún no están activados.');
  const row = await store.createPlanPayment({ photographerId: user.id, plan: 'extra', amountMxn: EXTRA_BLOCK_PRICE_MXN, status: 'pending' });
  const out = await planPaymentLinkOrFail(store, row);
  await notifyOwner(store, displayNameFor(user) + ' quiere un bloque extra de 1,000 fotos', 'Pago de $99 MXN pendiente por Clip; al confirmarse, su tope de este mes sube +1,000.');
  return { status: 200, data: { ok: true, planPayment: out, extraBlock: { photos: EXTRA_BLOCK_PHOTOS, priceMxn: EXTRA_BLOCK_PRICE_MXN } } };
}

// POST /api/plan-payment-create { planPaymentId } — SOLO dueño. Genera
// el link de Clip para cobrar la mensualidad. Si la fila ya tiene link,
// lo devuelve sin crear otro. Respaldo para transferencias o si el link
// de plan-select falló; la fotógrafa ya no necesita este paso.
async function planPaymentCreate(store, user, body) {
  requireOwner(user);
  const id = Number(body.planPaymentId);
  if (!id) throw err(400, 'Falta el pago de plan.');
  const row = typeof store.getPlanPaymentById === 'function' ? await store.getPlanPaymentById(id).catch(() => null) : null;
  if (!row) throw err(404, 'Pago de plan no encontrado.');
  const out = await ensurePlanPaymentLink(store, row);
  return { status: 200, data: { planPayment: out, paymentUrl: out.paymentUrl } };
}

// Activa el plan de una fila de plan_payments ya confirmada en Clip
// (o marcada a mano): primero el plan, luego la fila completed+paidAt.
// Si otro camino (webhook / Verificar pago / Marcar pagado) ya la
// completó, NO se vuelve a activar el plan ni a avisar al dueño: la
// activación y el aviso pasan UNA sola vez por pago.
// NOTA: el webhook y plan-payment-status NUNCA llegan aquí con una
// fila cancelada o vencida (la guardan antes); solo "Marcar pagado"
// del dueño puede activar una fila vencida/cancelada, si el dinero
// llegó a Clip.
async function completePlanPayment(store, row) {
  const fresh = (typeof store.getPlanPaymentById === 'function')
    ? await store.getPlanPaymentById(row.id).catch(() => null) : null;
  const cur = fresh || row;
  if (cur.status === 'completed') {
    const u = await store.findUserById(cur.photographerId).catch(() => null);
    return { planPayment: publicPlanPayment(cur), expiresAt: u ? (u.planExpiresAt || null) : null, already: true };
  }
  const paidAt = new Date().toISOString();
  if (cur.plan === 'extra') {
    const updated = await store.updatePlanPayment(cur.id, { status: 'completed', paidAt });
    const ph = await store.findUserById(cur.photographerId).catch(() => null);
    await notifyOwner(store, displayNameFor(ph) + ' compró un bloque extra de 1,000 fotos', 'Su tope de este mes subió +1,000 fotos ($99 MXN).');
    return { planPayment: publicPlanPayment(updated || cur), expiresAt: null, already: false };
  }
  const updatedUser = await activatePlan(store, cur.photographerId, cur.plan);
  const updated = await store.updatePlanPayment(cur.id, { status: 'completed', paidAt });
  const done = { planPayment: publicPlanPayment(updated || cur), expiresAt: updatedUser ? (updatedUser.planExpiresAt || null) : null, already: false };
  const ph = await store.findUserById(cur.photographerId).catch(() => null);
  await notifyOwner(store, displayNameFor(ph) + ' activó el plan ' + PLANS[cur.plan].label, 'Su plan ' + PLANS[cur.plan].label + ' está activo por 30 días.');
  return done;
}

// POST /api/plan-payment-status { planPaymentId } — el fotógrafo dueño
// de la fila (o el dueño) re-consulta Clip; si está COMPLETED activa
// el plan.
async function planPaymentStatus(store, user, body) {
  requireUser(user);
  const id = Number(body.planPaymentId);
  if (!id) throw err(400, 'Falta el pago de plan.');
  const row = typeof store.getPlanPaymentById === 'function' ? await store.getPlanPaymentById(id).catch(() => null) : null;
  if (!row) throw err(404, 'Pago de plan no encontrado.');
  if (Number(row.photographerId) !== Number(user.id) && !user.isOwner) throw err(403, 'Ese pago de plan no es tuyo.');
  if (row.status === 'completed') {
    const u = await store.findUserById(row.photographerId).catch(() => null);
    return { status: 200, data: { status: 'completed', plan: row.plan, expiresAt: u ? (u.planExpiresAt || null) : null } };
  }
  // Un pendiente cancelado o vencido NO se activa solo al re-consultar
  // Clip: si el dinero llegó tarde, el dueño lo activa a mano con
  // "Marcar pagado". El frontend solo trata 'completed' como éxito.
  if (row.status === 'cancelled' || row.status === 'expired') {
    return { status: 200, data: { status: row.status, plan: row.plan, expiresAt: null } };
  }
  if (isPlanPaymentExpired(row)) {
    await tryStore(store, 'updatePlanPayment', row.id, { status: 'expired' });
    return { status: 200, data: { status: 'expired', plan: row.plan, expiresAt: null } };
  }
  if (!row.clipPaymentRequestId) return { status: 200, data: { status: row.status, plan: row.plan, expiresAt: null } };
  const cur = await clip.getCheckout(row.clipPaymentRequestId);
  const status = clipStatusToPayment(cur.status);
  if (status === 'completed') {
    const done = await completePlanPayment(store, row);
    return { status: 200, data: { status: 'completed', plan: row.plan, expiresAt: done.expiresAt } };
  }
  if (status !== row.status) await store.updatePlanPayment(row.id, { status }).catch(() => null);
  return { status: 200, data: { status, plan: row.plan, expiresAt: null } };
}

// POST /api/plan-payment-mark-paid { planPaymentId } — SOLO dueño.
// Equivalente manual de "Marcar como pagado" (transferencia/efectivo):
// marca la fila completed + paidAt y activa el plan.
async function planPaymentMarkPaid(store, user, body) {
  requireOwner(user);
  const id = Number(body.planPaymentId);
  if (!id) throw err(400, 'Falta el pago de plan.');
  const row = typeof store.getPlanPaymentById === 'function' ? await store.getPlanPaymentById(id).catch(() => null) : null;
  if (!row) throw err(404, 'Pago de plan no encontrado.');
  if (row.status === 'completed') {
    const u = await store.findUserById(row.photographerId).catch(() => null);
    return { status: 200, data: { planPayment: publicPlanPayment(row), plan: row.plan, expiresAt: u ? (u.planExpiresAt || null) : null } };
  }
  const done = await completePlanPayment(store, row);
  return { status: 200, data: { planPayment: done.planPayment, plan: row.plan, expiresAt: done.expiresAt } };
}

// GET /api/plan-payments — SOLO dueño. Todas las filas, recientes primero.
// Solo se muestran pendientes vivos y pagados: los cancelados (al elegir
// otro plan) y los vencidos (más de 3 días sin pagar) no salen en el panel.
async function planPayments(store, user) {
  requireOwner(user);
  const rows = (await tryStore(store, 'listPlanPayments')) || [];
  const now = Date.now();
  const visible = [];
  for (const r of rows) {
    if (r.status === 'pending' && isPlanPaymentExpired(r, now)) {
      await tryStore(store, 'updatePlanPayment', r.id, { status: 'expired' });
      continue;
    }
    if (r.status === 'pending' || r.status === 'completed') visible.push(r);
  }
  const ids = [...new Set(visible.map(r => Number(r.photographerId)).filter(Boolean))];
  const users = (await tryStore(store, 'findUsersByIds', ids)) || [];
  const names = new Map((users || []).map(u => [u.id, u.name || '']));
  if (!users.length) {
    for (const r of visible) {
      if (!names.has(Number(r.photographerId))) {
        const u = await store.findUserById(Number(r.photographerId)).catch(() => null);
        if (u) names.set(u.id, u.name || '');
      }
    }
  }
  return { status: 200, data: { planPayments: visible.map(r => ({ ...publicPlanPayment(r), photographerName: names.get(Number(r.photographerId)) || '' })) } };
}

// ---- Multi-fotógrafo: aprobación (solo el dueño) ----
async function approvePhotographer(store, user, body) {
  requireOwner(user);
  const target = await store.findUserById(Number(body.userId));
  if (!target) throw err(404, 'Cuenta no encontrada.');
  if (target.role !== 'photographer') throw err(400, 'Esa cuenta no es de fotógrafo.');
  if (target.isOwner && body.approve === false) throw err(400, 'El dueño no se puede desaprobar.');
  const updated = await store.updateUser(target.id, { approved: body.approve !== false });
  return { status: 200, data: { photographer: { id: updated.id, name: updated.name, email: updated.email, approved: updated.approved !== false, isOwner: !!updated.isOwner, payoutClabe: updated.payoutClabe || '' } } };
}

async function listPhotographers(store, user) {
  requireOwner(user);
  // Tres listas independientes: a la vez, no una tras otra.
  const [photographers, events, downloads] = await Promise.all([store.listPhotographers(), store.listEvents(), store.listAllDownloads()]);
  // Dueño de cada descarga: el fotógrafo DE LA FOTO (en eventos
  // compartidos, las ventas de los demás no son del creador del evento).
  // Panel rápido 2026-11-19 (D22): los dueños salen en lote (2
  // consultas); si el store no tiene los métodos nuevos, foto por foto.
  let ownerByPhoto = null;
  const _photoIds = [...new Set(downloads.map(d => d.photoId))].filter(id => Number.isInteger(id));
  const _photoRows = await tryStore(store, 'listPhotosByIds', _photoIds);
  if (_photoRows) {
    const _eventIds = [...new Set(_photoRows.map(p => p.eventId))].filter(id => Number.isInteger(id));
    const _eventRows = await tryStore(store, 'listEventsByIds', _eventIds);
    if (_eventRows) {
      const _eventById = new Map(_eventRows.map(e => [e.id, e]));
      ownerByPhoto = new Map(_photoRows.map(p => [p.id, photoOwnerId(p, _eventById.get(p.eventId))]));
    }
  }
  const photoOwnerCache = new Map();
  async function ownerOfDownload(d) {
    if (ownerByPhoto) return ownerByPhoto.get(d.photoId) ?? null;
    if (!photoOwnerCache.has(d.photoId)) {
      const p = await store.getPhoto(d.photoId);
      const ev = p ? await store.getEvent(p.eventId) : null;
      photoOwnerCache.set(d.photoId, p ? photoOwnerId(p, ev) : null);
    }
    return photoOwnerCache.get(d.photoId);
  }
  // Fotógrafos que llegaron por solicitud aprobada (tienen su solicitud
  // ligada). Los demás se registraron directo: "Sin solicitud". Si la
  // tabla de solicitudes aún no existe (falta correr el SQL), no se
  // rompe el panel: todos salen sin solicitud.
  let linked = new Set();
  try { linked = new Set((await store.listApplications()).map(a => a.photographerId).filter(id => id != null)); } catch (_) { linked = new Set(); }
  // Los dueños de las descargas se resuelven todos a la vez (antes cada
  // descarga esperaba a la anterior dentro del conteo por fotógrafo).
  await Promise.all([...new Set(downloads.map(d => d.photoId))].map(id => ownerOfDownload({ photoId: id })));
  const rows = [];
  for (const ph of photographers) {
    let eventCount = 0, totalSold = 0;
    for (const e of events) if (e.photographerId === ph.id) eventCount++;
    for (const d of downloads) if ((await ownerOfDownload(d)) === ph.id) totalSold += Number(d.amount || 0);
    const ep = effectivePlan(ph);
    rows.push({ id: ph.id, name: ph.name, email: ph.email, approved: ph.approved !== false, isOwner: !!ph.isOwner, payoutClabe: ph.payoutClabe || '', displayName: displayNameFor(ph), eventCount, totalSold: Math.round(totalSold * 100) / 100, hasApplication: linked.has(ph.id),
      // Plan del fotógrafo (2026-11-24): sin consultas extra, con
      // effectivePlan sobre la fila que ya se tiene.
      plan: ep.plan, planLabel: ep.label, commissionRate: ep.commissionRate, planExpiresAt: ph.planExpiresAt || null, planStatus: ep.status });
  }
  return { status: 200, data: { photographers: rows } };
}

// ---- Solicitudes de fotógrafos: invitaciones ----
// El link de invitación vale 7 días. El token es un HMAC-SHA256 con
// AUTH_SECRET (mismo secreto que los tokens de sesión y de restablecer
// contraseña) sobre 'invite:<id de solicitud>:<azar>'; el azar hace que
// cada token sea único y no adivinable. La validez real vive en la base
// (status 'approved', sin vencer, sin usar), no en el token mismo.
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function makeInviteToken(applicationId) {
  const secret = process.env.AUTH_SECRET || 'dev-secret-change-me';
  const rand = crypto.randomBytes(16).toString('hex');
  return crypto.createHmac('sha256', secret).update(`invite:${applicationId}:${rand}`).digest('hex');
}
function inviteIsValid(app, nowMs) {
  if (!app) return false;
  if (app.status !== 'approved') return false;
  if (!app.inviteToken) return false;
  if (app.photographerId != null) return false;
  if (!app.inviteExpiresAt) return false;
  return new Date(app.inviteExpiresAt).getTime() > (nowMs || Date.now());
}
function inviteUrlFor(token) {
  const base = (process.env.PUBLIC_URL || 'https://onlyclick-zeta.vercel.app').replace(/\/$/, '');
  return `${base}/?invite=${token}`;
}
function looksLikeUrl(s) {
  try { const u = new URL(String(s || '')); return u.protocol === 'http:' || u.protocol === 'https:'; } catch (_) { return false; }
}

// ---- Notificaciones: avisos del dueño a los fotógrafos y noticias
// para los atletas (audience: 'athletes' | 'photographers' | 'all';
// los avisos personales al organizador de una carrera llevan
// audience: 'organizers' para que la etiqueta diga "Para organizadores") ----
// Solo el dueño publica; cada grupo lee solo lo suyo. Un anuncio viejo
// sin audience se trata como solo fotógrafos, como antes. El autor
// nunca se muestra con nombre personal en la vista: solo título,
// mensaje y fecha.
const ANNOUNCEMENT_AUDIENCES = ['athletes', 'photographers', 'all'];
async function createAnnouncement(store, user, body) {
  requireOwner(user);
  const title = String(body.title || '').trim();
  const bodyText = String(body.body || '').trim();
  const audience = String(body.audience || 'athletes').trim().toLowerCase();
  if (!ANNOUNCEMENT_AUDIENCES.includes(audience)) throw err(400, 'Elige a quién va dirigida la noticia: atletas, fotógrafos o todos.');
  if (!title) throw err(400, 'La noticia necesita un título.');
  if (title.length > 80) throw err(400, 'El título no puede tener más de 80 caracteres.');
  if (!bodyText) throw err(400, 'La noticia necesita un mensaje.');
  if (bodyText.length > 500) throw err(400, 'El mensaje no puede tener más de 500 caracteres.');
  const a = await store.createAnnouncement({ title, body: bodyText, audience, createdBy: user.id });
  // Push a la audiencia (2026-12-07): el aviso también suena arriba
  // en el teléfono de cada atleta/fotógrafo que haya activado las
  // notificaciones. Fire-and-forget: nunca rompe la publicación.
  sendAnnouncementPush(store, audience, user.id, title, bodyText).catch(() => {});
  return { status: 201, data: { announcement: { id: a.id, title: a.title, body: a.body, audience: a.audience || 'photographers', createdAt: a.createdAt } } };
}

// Fan-out push de un aviso del dueño (2026-12-07): resuelve los
// userId de la audiencia (atletas / fotógrafos / todos) y manda el
// mismo título/cuerpo como push a cada uno. El autor nunca se avisa
// a sí mismo. En lotes de 10 en paralelo para no tardar con ~120
// usuarios. Nunca lanza: sendPushToUser ya es tolerante a fallos y
// aquí se traga cualquier error. Sin suscripción push, el usuario
// solo ve la campanita (eso ya existe).
async function resolveAnnouncementAudience(store, audience) {
  const ids = new Set();
  const add = (rows) => { for (const u of rows || []) if (u && u.id != null) ids.add(Number(u.id)); };
  if (typeof store.listUsersByRole !== 'function') return [];
  if (audience === 'athletes' || audience === 'all') add(await store.listUsersByRole('athlete'));
  if (audience === 'photographers' || audience === 'all') add(await store.listUsersByRole('photographer'));
  return [...ids];
}
async function sendAnnouncementPush(store, audience, authorId, title, body) {
  try {
    const targets = (await resolveAnnouncementAudience(store, audience)).filter(id => Number(id) !== Number(authorId));
    const BATCH = 10;
    for (let i = 0; i < targets.length; i += BATCH) {
      await Promise.allSettled(targets.slice(i, i + BATCH).map(id => push.sendPushToUser(store, id, { title, body, url: '/' })));
    }
  } catch (e) { console.error('[push-aviso] ' + (e.message || e)); }
}

async function listAnnouncements(store, user) {
  requireUser(user);
  await expireOldEvents(store);
  // Cada grupo ve solo lo suyo: los fotógrafos ven avisos para
  // fotógrafos y para todos; los atletas ven noticias para atletas y
  // para todos. Un anuncio viejo sin audience es solo para fotógrafos.
  const isPhotog = user.role === 'photographer' && user.approved !== false;
  const isAthlete = user.role === 'athlete';
  const isOrganizer = user.role === 'organizer';
  const visible = (a) => {
    // Aviso para UNA cuenta (pago confirmado): solo esa cuenta lo ve,
    // sin importar el grupo.
    if (a.userId != null) return Number(a.userId) === Number(user.id);
    const aud = a.audience || 'photographers';
    if (aud === 'all') return isPhotog || isAthlete;
    if (aud === 'athletes') return isAthlete;
    if (aud === 'organizers') return isOrganizer;
    return isPhotog;
  };
  const all = (await store.listAnnouncements()).filter(visible);
  // No leídos = avisos creados después de la última vez que el usuario
  // abrió las notificaciones. Si nunca las abrió, todos son no leídos.
  const seenAt = user.lastAnnouncementsSeenAt ? new Date(user.lastAnnouncementsSeenAt).getTime() : 0;
  const unread = all.filter(a => new Date(a.createdAt).getTime() > seenAt).length;
  // Avisos de caducidad para TODOS (atletas incluidos): álbumes del
  // usuario que desaparecen en 15 días o menos. Un aviso es nuevo si
  // entró en la ventana de 15 días después de la última visita.
  const expiring = await expiringEventsFor(store, user);
  const unreadExpiring = expiring.filter(w => w.warnFrom > seenAt).length;
  return { status: 200, data: { announcements: all.map(a => ({ id: a.id, title: a.title, body: a.body, audience: a.audience || 'photographers', createdAt: a.createdAt })), expiring: expiring.map(({ warnFrom, ...w }) => w), unreadCount: unread + unreadExpiring } };
}

async function markAnnouncementsRead(store, user) {
  requireUser(user);
  await store.updateUser(user.id, { lastAnnouncementsSeenAt: new Date().toISOString() });
  return { status: 200, data: { ok: true } };
}

// ---- Notificaciones push web (2026-11-30) ----
// El navegador se suscribe solo cuando el usuario lo pide (el botón
// del panel del dueño); el permiso NUNCA se pide automático al cargar.
// La suscripción se guarda por endpoint (idempotente: volver a
// suscribir el mismo teléfono no duplica la fila).
function validPushSubscription(b) {
  const sub = (b && b.subscription) || b || {};
  const keys = sub.keys || {};
  const endpoint = String(sub.endpoint || '').trim();
  const p256dh = String(keys.p256dh || sub.p256dh || '').trim();
  const auth = String(keys.auth || sub.auth || '').trim();
  if (!endpoint || !p256dh || !auth) throw err(400, 'Falta la suscripción push (endpoint, p256dh y auth).');
  if (!/^https:\/\//.test(endpoint)) throw err(400, 'Endpoint push inválido.');
  return { endpoint, p256dh, auth };
}
async function pushSubscribe(store, user, body) {
  requireUser(user);
  const sub = validPushSubscription(body);
  const row = await store.savePushSubscription(user.id, sub);
  return { status: 200, data: { ok: true, subscriptionId: row.id } };
}
async function pushUnsubscribe(store, user, body) {
  requireUser(user);
  const endpoint = String((body || {}).endpoint || '').trim();
  if (!endpoint) throw err(400, 'Falta el endpoint push.');
  await store.deletePushSubscription(user.id, endpoint);
  return { status: 200, data: { ok: true } };
}
// Prueba manual (solo dueño): manda un push a TODAS sus suscripciones.
// Sirve para comprobar en su teléfono que las notificaciones llegan.
async function pushTest(store, user) {
  requireOwner(user);
  const r = await push.sendPushToUser(store, user.id, { title: 'OnlyClick: prueba de notificación', body: 'Si ves esto en tu teléfono, las notificaciones push ya funcionan.', url: '/' });
  return { status: 200, data: { ok: true, sent: r.sent, failed: r.failed, removed: r.removed, disabled: !!r.disabled } };
}
async function pushStatus(store, user) {
  requireUser(user);
  const subs = await store.listPushSubscriptions(user.id);
  return { status: 200, data: { subscribed: (subs || []).length > 0, count: (subs || []).length } };
}

// POST /api/submit-application — cualquiera manda su solicitud desde
// el inicio. Queda 'pending' hasta que Orlan la revise.
async function submitApplication(store, body) {
  const name = String(body.name || '').trim();
  const city = String(body.city || '').trim();
  const phone = String(body.phone || '').trim();
  const events = String(body.events || '').trim();
  const sampleLink = String(body.sampleLink || '').trim();
  const missing = [];
  if (!name) missing.push('Nombre completo');
  if (!city) missing.push('Ciudad y estado');
  if (!phone) missing.push('WhatsApp / teléfono');
  if (!events) missing.push('Eventos cubiertos');
  if (!sampleLink) missing.push('Link a tu trabajo');
  if (missing.length) throw err(400, 'Faltan campos obligatorios: ' + missing.join(', ') + '.');
  if (!looksLikeUrl(sampleLink)) throw err(400, 'El link a tu trabajo debe ser una dirección web válida (que empiece con http:// o https://).');
  const app = await store.createApplication({
    name, city, phone, events,
    camera: String(body.camera || '').trim(),
    sampleLink,
    specialty: String(body.specialty || '').trim(),
    dorsalExp: String(body.dorsalExp || '').trim(),
    availability: String(body.availability || '').trim(),
    clabe: String(body.clabe || '').trim(),
    message: String(body.message || '').trim(),
  });
  // Aviso al dueño por correo: hay una solicitud nueva por revisar en su
  // panel (Fotógrafos > Solicitudes). Si el correo falla o tarda, la
  // solicitud igual queda guardada: el aviso nunca la rompe.
  try {
    const owner = (await store.listPhotographers()).find(u => u.isOwner) || null;
    const ownerEmail = owner ? owner.email : (process.env.GMAIL_USER || '').trim();
    if (ownerEmail) {
      const camera = String(body.camera || '').trim();
      const specialty = String(body.specialty || '').trim();
      const availability = String(body.availability || '').trim();
      const clabe = String(body.clabe || '').trim();
      const message = String(body.message || '').trim();
      const detail = [
        `Nombre: ${name}`,
        `Ciudad: ${city}`,
        `WhatsApp: ${phone}`,
        `Eventos: ${events}`,
        camera ? `Cámara: ${camera}` : '',
        `Trabajo: ${sampleLink}`,
        specialty ? `Especialidad: ${specialty}` : '',
        availability ? `Disponibilidad: ${availability}` : '',
        clabe ? `CLABE: ${clabe}` : '',
        message ? `Mensaje: ${message}` : '',
      ].filter(Boolean).join('\n');
      await Promise.race([
        sendEmail({
          to: ownerEmail,
          subject: `Nueva solicitud de fotógrafo: ${name} (${city})`,
          text: `Hola,\n\n${name} quiere unirse como fotógrafo a OnlyClick:\n\n${detail}\n\nRevísala en tu panel: https://onlyclick-zeta.vercel.app/ (Cuenta → Panel fotógrafo → Fotógrafos → Solicitudes).`,
        }),
        new Promise(r => setTimeout(r, 4000)),
      ]);
    }
  } catch (_) { /* el aviso nunca rompe la solicitud */ }
  // Campanita del dueño (además del correo): solicitud nueva por
  // revisar en su panel. Si falla, la solicitud igual queda guardada.
  await notifyOwner(store, 'Nuevo fotógrafo quiere unirse: ' + name, 'Hay una solicitud nueva por revisar en tu panel (Fotógrafos → Solicitudes).');
  return { status: 201, data: { ok: true, id: app.id } };
}

// GET /api/list-applications — solo el dueño, las más nuevas primero.
async function listApplications(store, user) {
  requireOwner(user);
  return { status: 200, data: { applications: await store.listApplications() } };
}

// POST /api/review-application { id, decision: 'approved'|'rejected' }
// — solo el dueño. Una solicitud revisada ya no se puede volver a
// revisar. Al aprobar se genera el link de invitación (7 días).
async function reviewApplication(store, user, body) {
  requireOwner(user);
  const app = await store.getApplicationById(Number(body.id));
  if (!app) throw err(404, 'Solicitud no encontrada.');
  const decision = String(body.decision || '');
  if (decision !== 'approved' && decision !== 'rejected') throw err(400, 'Decisión no válida.');
  if (app.status !== 'pending') throw err(400, 'Esta solicitud ya fue revisada.');
  if (decision === 'rejected') {
    await store.updateApplication(app.id, { status: 'rejected' });
    return { status: 200, data: { ok: true } };
  }
  const token = makeInviteToken(app.id);
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  await store.updateApplication(app.id, { status: 'approved', inviteToken: token, inviteExpiresAt: expiresAt });
  return { status: 200, data: { ok: true, inviteUrl: inviteUrlFor(token), phone: app.phone } };
}

// GET /api/invite-status?token=... — público. Dice si el link sirve
// para crear la cuenta (aprobado, sin vencer, sin usar). No revela
// nada de solicitudes que no valen.
async function inviteStatus(store, query) {
  const token = String((query && query.token) || '');
  if (!token) return { status: 200, data: { valid: false } };
  const app = await store.getApplicationByToken(token);
  if (!inviteIsValid(app)) return { status: 200, data: { valid: false } };
  return { status: 200, data: { valid: true, name: app.name } };
}

// CLABE a donde Orlan le manda su parte al fotógrafo. La pone el propio
// fotógrafo en su panel (18 dígitos, como la de propinas).
// Datos de pago (2026-12-27, Orlan, ej. Quetzalens): banco + titular
// + CLABE. La CLABE reusa payout_clabe; banco/titular van en columnas
// nuevas payout_bank/payout_holder (SQL en supabase/). Solo los ven el
// dueño y el propio organizador/fotógrafo, nunca en público. Juego
// completo o todo vacío: con CLABE hacen falta banco y titular para
// poder transferir.
function paymentDataFromBody(body) {
  const payoutBank = String(body.bank || '').trim().slice(0, 80);
  const payoutHolder = String(body.holder || '').trim().slice(0, 120);
  const payoutClabe = String(body.clabe || '').replace(/[\s-]/g, '');
  if (payoutClabe && !/^\d{18}$/.test(payoutClabe)) throw err(400, 'La CLABE debe tener 18 dígitos.');
  if ((payoutClabe || payoutBank || payoutHolder) && !(payoutClabe && payoutBank && payoutHolder)) throw err(400, 'Pon banco, titular y CLABE completos, o deja los tres vacíos.');
  return { payoutBank, payoutHolder, payoutClabe };
}
async function setPayoutClabe(store, user, body) {
  requireUser(user);
  if (user.role !== 'photographer' && user.role !== 'organizer') throw err(403, 'Solo los fotógrafos y organizadores reciben pagos.');
  // Con banco/titular (organizador) se guarda el juego completo; sin
  // ellos (panel de fotógrafo de siempre) solo cambia la CLABE.
  if (body.bank !== undefined || body.holder !== undefined) {
    const data = paymentDataFromBody(body);
    const updated = await store.updateUser(user.id, data);
    return { status: 200, data: { payoutClabe: updated ? (updated.payoutClabe || '') : data.payoutClabe, payoutBank: updated ? (updated.payoutBank || '') : data.payoutBank, payoutHolder: updated ? (updated.payoutHolder || '') : data.payoutHolder } };
  }
  const clabe = String(body.clabe || '').replace(/[\s-]/g, '');
  if (clabe && !/^\d{18}$/.test(clabe)) throw err(400, 'La CLABE debe tener 18 dígitos.');
  const updated = await store.setPayoutClabe(user.id, clabe);
  return { status: 200, data: { payoutClabe: updated ? (updated.payoutClabe || '') : clabe } };
}

// POST /api/set-organizer-payment { userId, bank, holder, clabe } —
// solo el dueño: guarda los datos de pago de un organizador (ej.
// Quetzalens mandó su CLABE por WhatsApp y Orlan la integra a su
// cuenta para transferirle cuando pida su pago).
async function setOrganizerPayment(store, user, body) {
  requireOwner(user);
  const target = await store.findUserById(Number(body.userId));
  if (!target) throw err(404, 'Cuenta no encontrada.');
  if (target.role !== 'organizer') throw err(400, 'Esa cuenta no es de organizador.');
  const data = paymentDataFromBody(body);
  const updated = await store.updateUser(target.id, data);
  return { status: 200, data: { payoutClabe: updated ? (updated.payoutClabe || '') : data.payoutClabe, payoutBank: updated ? (updated.payoutBank || '') : data.payoutBank, payoutHolder: updated ? (updated.payoutHolder || '') : data.payoutHolder } };
}

// ---- Pagos y comisiones (solo el dueño, salvo my-earnings) ----
// Reparto de las ventas de un fotógrafo, en centavos enteros para que
// las sumas sean exactas. pending = descargas de pago sin payout_id
// (aún no liquidadas); pendingSince = la venta sin pagar más vieja.
// preloaded (opcional, lo pasa payoutsSummary): { downloads,
// ownerByPhoto } para compartir UNA lectura de descargas entre todos
// los fotógrafos en vez de una por fotógrafo.
// Panel rápido 2026-11-19 (D22): ANTES cada llamada leía TODAS las
// descargas y resolvía el dueño foto por foto (2 consultas por foto
// distinta). AHORA las fotos y sus eventos salen en lote (2 consultas
// en total); si el store no tiene los métodos nuevos, una por una.
async function photographerEarnings(store, photographerId, preloaded) {
  // Dos listas independientes: a la vez, no una tras otra.
  const [downloads, payouts] = (preloaded && preloaded.downloads)
    ? [preloaded.downloads, await store.listPayoutsByPhotographer(photographerId)]
    : await Promise.all([store.listAllDownloads(), store.listPayoutsByPhotographer(photographerId)]);
  // Solo las descargas de SUS fotos (en eventos compartidos, las fotos
  // de los demás fotógrafos no cuentan para él).
  let ownerByPhoto = (preloaded && preloaded.ownerByPhoto) || null;
  if (!ownerByPhoto) {
    const photoIds = [...new Set(downloads.map(d => d.photoId))].filter(id => Number.isInteger(id));
    const photoRows = await tryStore(store, 'listPhotosByIds', photoIds);
    if (photoRows) {
      const eventIds = [...new Set(photoRows.map(p => p.eventId))].filter(id => Number.isInteger(id));
      const eventRows = await tryStore(store, 'listEventsByIds', eventIds);
      if (eventRows) {
        const eventById = new Map(eventRows.map(e => [e.id, e]));
        ownerByPhoto = new Map(photoRows.map(p => [p.id, photoOwnerId(p, eventById.get(p.eventId))]));
      }
    }
  }
  if (!ownerByPhoto) {
    // Ruta vieja: una foto y un evento por foto distinta.
    const photoOwnerCache = new Map();
    async function ownerOf(d) {
      if (!photoOwnerCache.has(d.photoId)) {
        const p = await store.getPhoto(d.photoId);
        const ev = p ? await store.getEvent(p.eventId) : null;
        photoOwnerCache.set(d.photoId, p ? photoOwnerId(p, ev) : null);
      }
      return photoOwnerCache.get(d.photoId);
    }
    // Los dueños de las descargas se resuelven todos a la vez (antes cada
    // descarga esperaba a la anterior dentro del conteo).
    await Promise.all([...new Set(downloads.map(d => d.photoId))].map(id => ownerOf({ photoId: id })));
    ownerByPhoto = photoOwnerCache;
  }
  let totalSoldC = 0, clipC = 0, orlanC = 0, shareC = 0;
  let pendingShareC = 0, pendingClipC = 0, pendingOrlanC = 0, pendingSince = null;
  const pendingIds = [];
  for (const d of downloads) {
    if (ownerByPhoto.get(d.photoId) !== photographerId) continue;
    const amt = Number(d.amount || 0);
    if (!amt) continue; // gratis: no genera comisión ni pago
    // Con cupón de recompensa el fotógrafo cobra sobre el precio SIN
    // descuento (splitDownload); la parte de Orlan absorbe el 10%.
    const s = splitDownload(d);
    totalSoldC += Math.round(s.amount * 100);
    clipC += Math.round(s.clipFee * 100);
    orlanC += Math.round(s.orlanFee * 100);
    shareC += Math.round(s.photographerShare * 100);
    if (d.payoutId == null) {
      pendingShareC += Math.round(s.photographerShare * 100);
      pendingClipC += Math.round(s.clipFee * 100);
      pendingOrlanC += Math.round(s.orlanFee * 100);
      pendingIds.push(d.id);
      if (!pendingSince || String(d.createdAt) < pendingSince) pendingSince = String(d.createdAt);
    }
  }
  const paidShareC = payouts.filter(p => p.status === 'paid').reduce((sum, p) => sum + Math.round(Number(p.amountMxn || 0) * 100), 0);
  const lastPayout = payouts.filter(p => p.status === 'paid').sort((a, b) => b.id - a.id)[0] || null;
  const c2m = c => Math.round(c) / 100;
  return {
    totalSold: c2m(totalSoldC), clipFee: c2m(clipC), orlanFee: c2m(orlanC), photographerShare: c2m(shareC),
    pendingBalance: c2m(pendingShareC), pendingClipFee: c2m(pendingClipC), pendingOrlanFee: c2m(pendingOrlanC),
    pendingSince, pendingIds,
    paidShare: c2m(paidShareC),
    lastPayout: lastPayout ? { id: lastPayout.id, amountMxn: lastPayout.amountMxn, paidAt: lastPayout.paidAt, createdAt: lastPayout.createdAt } : null,
  };
}

async function payoutsSummary(store, user) {
  requireOwner(user);
  const photographers = (await store.listPhotographers()).filter(ph => !ph.isOwner);
  // Panel rápido 2026-11-19 (D22): ANTES las ganancias de cada
  // fotógrafo volvían a leer TODAS las descargas y a resolver foto por
  // foto (con 3 fotógrafos eran 3 escaneos completos + 2 consultas por
  // foto distinta, por fotógrafo). AHORA las descargas se leen UNA vez
  // y se comparten, y los dueños de las fotos se resuelven en lote.
  const downloads = await store.listAllDownloads();
  let ownerByPhoto = null;
  const photoIds = [...new Set(downloads.map(d => d.photoId))].filter(id => Number.isInteger(id));
  const photoRows = await tryStore(store, 'listPhotosByIds', photoIds);
  if (photoRows) {
    const eventIds = [...new Set(photoRows.map(p => p.eventId))].filter(id => Number.isInteger(id));
    const eventRows = await tryStore(store, 'listEventsByIds', eventIds);
    if (eventRows) {
      const eventById = new Map(eventRows.map(e => [e.id, e]));
      ownerByPhoto = new Map(photoRows.map(p => [p.id, photoOwnerId(p, eventById.get(p.eventId))]));
    }
  }
  const rows = [];
  const totals = { totalSold: 0, clipFee: 0, orlanFee: 0, photographerShare: 0, pendingBalance: 0 };
  // Las ganancias de cada fotógrafo son independientes: se calculan todas
  // a la vez (antes iban una por una y la pestaña Fotógrafos esperaba).
  const earningsList = await Promise.all(photographers.map(ph => photographerEarnings(store, ph.id, { downloads, ownerByPhoto })));
  for (let i = 0; i < photographers.length; i++) {
    const ph = photographers[i];
    const e = earningsList[i];
    let dueAt = null, isDue = false, hoursUntilDue = null;
    if (e.pendingSince) {
      // Vence 72 h después de la venta sin pagar más vieja.
      dueAt = new Date(new Date(e.pendingSince).getTime() + PAYOUT_DUE_HOURS * 3600 * 1000).toISOString();
      isDue = Date.now() >= new Date(dueAt).getTime();
      hoursUntilDue = Math.ceil((new Date(dueAt).getTime() - Date.now()) / 3600000);
    }
    rows.push({ photographerId: ph.id, name: ph.name, email: ph.email, approved: ph.approved !== false, payoutClabe: ph.payoutClabe || '', totalSold: e.totalSold, clipFee: e.clipFee, orlanFee: e.orlanFee, photographerShare: e.photographerShare, pendingBalance: e.pendingBalance, pendingSince: e.pendingSince, dueAt, isDue, hoursUntilDue, lastPayout: e.lastPayout });
    totals.totalSold += e.totalSold; totals.clipFee += e.clipFee; totals.orlanFee += e.orlanFee; totals.photographerShare += e.photographerShare; totals.pendingBalance += e.pendingBalance;
  }
  for (const k of Object.keys(totals)) totals[k] = Math.round(totals[k] * 100) / 100;
  return { status: 200, data: { photographers: rows, totals } };
}

// Aviso por correo cuando Orlan marca un pago como pagado: el fotógrafo
// recibe el desglose de lo que se le depositó. Se manda DESPUÉS de crear
// la fila de payout y liquidar las descargas, y SOLO al fotógrafo que se
// pagó (nunca a Orlan: él es el que paga). La CLABE nunca sale completa:
// solo sus últimos 4 dígitos. Las cifras salen de la fila de payout
// (amountMxn / clipFeeMxn / orlanFeeMxn) y el total de los pendientes de
// earnings; por la matemática en centavos de splitSale, W + Y + Z == T.
async function notifyPayout(store, ph, payout, settledCount, pendingTotals) {
  if (!ph || !ph.email) return;
  const w = Number(payout.amountMxn || 0);
  const y = Number(payout.clipFeeMxn || 0);
  const z = Number(payout.orlanFeeMxn || 0);
  // Total vendido de este pago: de earnings (pendientes liquidados); si no
  // viene, es la suma de la fila de payout (misma cifra por construcción).
  const t = pendingTotals
    ? Math.round((Number(pendingTotals.pendingBalance || 0) + Number(pendingTotals.pendingClipFee || 0) + Number(pendingTotals.pendingOrlanFee || 0)) * 100) / 100
    : Math.round((w + y + z) * 100) / 100;
  const digits = String(ph.payoutClabe || '').replace(/\D/g, '');
  const clabeTxt = digits.length >= 4 ? `a tu CLABE terminada en ****${digits.slice(-4)}` : 'a tu CLABE';
  const date = String(payout.paidAt || '').slice(0, 10);
  const n = Number(settledCount || 0);
  // El texto plano también abre con el encabezado (decisión de Orlan).
  const text = `Recibiste pago de OnlyClick\n\nHola ${displayNameFor(ph)},\n\nOnlyClick te depositó $${w.toFixed(2)} MXN ${clabeTxt}.\n\nDesglose de este pago:\n• Fotos vendidas pagadas: ${n}\n• Total vendido: $${t.toFixed(2)} MXN\n• Comisión Clip (4.06%): $${y.toFixed(2)} MXN\n• Comisión OnlyClick: $${z.toFixed(2)} MXN\n• Te depositamos: $${w.toFixed(2)} MXN\n\nFecha del pago: ${date}\n\nPuedes verlo en tu panel de fotógrafo.`;
  // HTML propio (no el <br> automático): encabezado GRANDE con el título,
  // el monto depositado destacado y el desglose como lista.
  const html = `<h1 style="font-size:28px;line-height:1.2;color:#b8860b;margin:0 0 8px;">Recibiste pago de OnlyClick</h1>`
    + `<p style="font-size:22px;font-weight:bold;color:#111111;margin:0 0 12px;">Te depositamos $${w.toFixed(2)} MXN</p>`
    + `<p style="font-size:15px;color:#222222;">Hola ${displayNameFor(ph)},</p>`
    + `<p style="font-size:15px;color:#222222;">OnlyClick te depositó $${w.toFixed(2)} MXN ${clabeTxt}.</p>`
    + `<p style="font-size:15px;color:#222222;margin-bottom:4px;">Desglose de este pago:</p>`
    + `<ul style="font-size:15px;color:#222222;">`
    + `<li>Fotos vendidas pagadas: ${n}</li>`
    + `<li>Total vendido: $${t.toFixed(2)} MXN</li>`
    + `<li>Comisión Clip (4.06%): $${y.toFixed(2)} MXN</li>`
    + `<li>Comisión OnlyClick: $${z.toFixed(2)} MXN</li>`
    + `<li><strong>Te depositamos: $${w.toFixed(2)} MXN</strong></li>`
    + `</ul>`
    + `<p style="font-size:15px;color:#222222;">Fecha del pago: ${date}</p>`
    + `<p style="font-size:15px;color:#222222;">Puedes verlo en tu panel de fotógrafo.</p>`;
  await sendEmail({
    to: ph.email,
    subject: `¡Te pagamos en OnlyClick! $${w.toFixed(2)} MXN`,
    text,
    html,
  });
}

// Orlan ya envió el dinero: se crea la fila de payout (status 'paid') y
// sus descargas quedan ligadas (salen del saldo pendiente). Se puede
// pagar antes de las 72 h; la pestaña solo resalta los vencidos en rojo.
async function markPayoutPaid(store, user, body) {
  requireOwner(user);
  const ph = await store.findUserById(Number(body.photographerId));
  if (!ph) throw err(404, 'Fotógrafo no encontrado.');
  if (ph.role !== 'photographer') throw err(400, 'Esa cuenta no es de fotógrafo.');
  if (ph.isOwner) throw err(400, 'El dueño no necesita que le paguen: ese dinero ya es suyo.');
  const e = await photographerEarnings(store, ph.id);
  if (!e.pendingIds.length || e.pendingBalance <= 0) throw err(400, 'Este fotógrafo no tiene saldo pendiente.');
  const now = new Date().toISOString();
  const payout = await store.createPayout({ photographerId: ph.id, amountMxn: e.pendingBalance, orlanFeeMxn: e.pendingOrlanFee, clipFeeMxn: e.pendingClipFee, status: 'paid', paidAt: now });
  const settled = await store.updateDownloadsPayout(e.pendingIds, payout.id);
  // Aviso al fotógrafo con el desglose. El pago YA quedó registrado: si el
  // correo falla o tarda, se espera máximo 4 s y se sigue (nunca rompe
  // el "Marcar como pagado").
  try { await Promise.race([notifyPayout(store, ph, payout, settled, e), new Promise(r => setTimeout(r, 4000))]); } catch (err2) { console.error('aviso de pago falló:', err2 && err2.message); }
  return { status: 200, data: { payout: { id: payout.id, photographerId: ph.id, name: ph.name, amountMxn: payout.amountMxn, orlanFeeMxn: payout.orlanFeeMxn, clipFeeMxn: payout.clipFeeMxn, status: payout.status, paidAt: payout.paidAt }, downloadsSettled: settled } };
}

async function payoutsHistory(store, user) {
  requireOwner(user);
  // Dos listas independientes: a la vez, no una tras otra.
  const [payouts, photographers] = await Promise.all([store.listPayouts(), store.listPhotographers()]);
  const names = new Map(photographers.map(ph => [ph.id, ph.name || '']));
  return { status: 200, data: { payouts: payouts.map(p => ({ id: p.id, photographerId: p.photographerId, photographerName: names.get(p.photographerId) || '', amountMxn: p.amountMxn, orlanFeeMxn: p.orlanFeeMxn, clipFeeMxn: p.clipFeeMxn, status: p.status, createdAt: p.createdAt, paidAt: p.paidAt })) } };
}

// Lo que lleva ganado el fotógrafo que llama: vendido, su parte
// pendiente y lo que ya le pagaron. Sirve también estando pendiente
// de aprobación (todo en ceros hasta que venda).
async function myEarnings(store, user) {
  requireUser(user);
  if (user.role !== 'photographer') throw err(403, 'Solo los fotógrafos tienen ganancias por ventas.');
  const e = await photographerEarnings(store, user.id);
  return { status: 200, data: { totalSold: e.totalSold, clipFee: e.clipFee, orlanFee: e.orlanFee, photographerShare: e.photographerShare, pendingBalance: e.pendingBalance, pendingSince: e.pendingSince, paidShare: e.paidShare, lastPayout: e.lastPayout } };
}


// ---- Solicitud de foto en mejor calidad (2026-12-14, prueba) ----
// El comprador pide desde Mis fotos que le manden su foto en mejor
// calidad a su correo. No cambia la compresión ni la entrega actual:
// solo guarda la solicitud y avisa al fotógrafo (y al dueño).
// Ventana de 7 días desde la subida de la foto (Orlan 2026-12-14):
// después el fotógrafo puede ya no tener el original en su compu.
function qualityAvailableUntil(photo, ev, dl) {
  const base = (photo && photo.createdAt) || (ev && (ev.eventDate || ev.createdAt)) || (dl && dl.createdAt);
  const t = base ? new Date(base).getTime() : NaN;
  return Number.isFinite(t) ? new Date(t + 7 * 24 * 3600 * 1000).toISOString() : null;
}
async function requestQuality(store, user, body) {
  requireUser(user);
  const photoId = Number(body.photoId);
  const email = String(body.email || user.email || '').trim().toLowerCase();
  if (!Number.isInteger(photoId)) throw err(400, 'Foto no válida.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err(400, 'Escribe un correo válido para enviarte la foto.');
  const downloads = await store.listDownloadsByUser(user.id);
  const dl = downloads.find(d => Number(d.photoId) === photoId && Number(d.amount || 0) > 0);
  if (!dl) throw err(403, 'Solo puedes pedir mejor calidad de una foto que ya compraste.');
  const photo = await store.getPhoto(photoId);
  if (!photo) throw err(404, 'Foto no encontrada.');
  const ev = await store.getEvent(photo.eventId || dl.eventId);
  const qUntil = qualityAvailableUntil(photo, ev, dl);
  if (!qUntil || Date.now() > new Date(qUntil).getTime()) throw err(410, 'El plazo para pedir esta foto en mejor calidad ya venció: solo está disponible durante 7 días después de que se subieron las fotos del evento.');
  const photographerId = photoOwnerId(photo, ev);
  const existing = (await store.listQualityRequests().catch(() => []))
    .find(r => Number(r.userId) === user.id && Number(r.photoId) === photoId && r.status === 'pending');
  if (existing) return { status: 200, data: { ok: true, already: true, request: existing } };
  let req;
  try { req = await store.createQualityRequest({ userId: user.id, photoId, eventId: ev ? ev.id : dl.eventId, photographerId, email }); }
  catch (e) { if (/quality_requests/i.test(e.message || '')) throw err(503, 'La solicitud de mejor calidad aún no está activada.'); throw e; }
  const title = 'Piden una foto en mejor calidad';
  const text = 'Un comprador pidió su foto del evento "' + (ev ? ev.name : '') + '" en mejor calidad. Mándasela a ' + email + ' y marca la solicitud como enviada en tu panel (Gestión → Fotos en mejor calidad).';
  if (photographerId != null) await notifyUser(store, Number(photographerId), title, text);
  const owner = (await store.listPhotographers().catch(() => [])).find(u => u.isOwner);
  if (owner && Number(photographerId) !== owner.id) await notifyOwner(store, title, text);
  return { status: 201, data: { ok: true, request: req } };
}
async function listQualityRequests(store, user) {
  requirePhotographer(user);
  const all = await store.listQualityRequests().catch(() => []);
  const rows = user.isOwner ? all : all.filter(r => Number(r.photographerId) === user.id);
  const out = [];
  for (const r of rows) {
    const ev = await store.getEvent(r.eventId).catch(() => null);
    const photo = await store.getPhoto(r.photoId).catch(() => null);
    out.push({ ...r, eventName: ev ? ev.name : '', bibs: photo ? (photo.bibs || []) : [] });
  }
  return { status: 200, data: { requests: out } };
}
async function markQualitySent(store, user, body) {
  requirePhotographer(user);
  const req = await store.getQualityRequest(Number(body.requestId));
  if (!req) throw err(404, 'Solicitud no encontrada.');
  if (!user.isOwner && Number(req.photographerId) !== user.id) throw err(403, 'Esa solicitud no es de una foto tuya.');
  if (req.status === 'sent') return { status: 200, data: { ok: true, already: true, request: req } };
  const updated = await store.updateQualityRequest(req.id, { status: 'sent', sentAt: new Date().toISOString() });
  return { status: 200, data: { ok: true, request: updated } };
}

// ---- Sugerir evento + álbum oficial (2026-12-13, Orlan) ----
// El fotógrafo aprobado sugiere un evento; al dueño le llega
// campanita + push (notifyOwner); el dueño aprueba o rechaza en su
// panel. Al aprobar se crea el álbum OFICIAL OnlyClick (creador =
// dueño, isOfficial) aunque el dueño no tome fotos ahí, y cualquier
// fotógrafo aprobado sube sus fotos a ese álbum desde su panel
// (uploadPhoto lo une solo al subir). PRECIO: cada fotógrafo pone el
// suyo al unirse/subir (fila event_photographers, mínimo $50); el
// precio del álbum ($50 default) es solo referencia. Cada foto es de
// quien la subió: venta, comisión (según su plan) y pago van a él.
// El que sugirió queda participante desde la aprobación a $50 y puede
// cambiar su precio en "Eventos en los que participo".
async function notifyUser(store, userId, title, body) {
  try {
    await Promise.race([
      store.createAnnouncement({ title, body, userId, createdBy: null }),
      new Promise(r => setTimeout(r, 4000)),
    ]);
    push.sendPushToUser(store, userId, { title, body, url: '/' }).catch(() => {});
  } catch (e) { console.error('[aviso-usuario] ' + (e.message || e)); }
}
function publicSuggestion(sg, names) {
  return { id: sg.id, photographerId: Number(sg.photographerId), photographerName: names ? (names.get(Number(sg.photographerId)) || '') : '', name: sg.name, sport: sg.sport || 'Carrera', eventDate: sg.eventDate || '', location: sg.location || '', status: sg.status || 'pending', eventId: sg.eventId != null ? Number(sg.eventId) : null, createdAt: sg.createdAt, reviewedAt: sg.reviewedAt || null };
}

// POST /api/suggest-event { name, sport?, eventDate?, location? }
async function suggestEvent(store, user, body) {
  requirePhotographer(user);
  const name = String(body.name || '').trim().slice(0, 120);
  if (!name) throw err(400, 'El evento necesita un nombre.');
  const sport = String(body.sport || 'Carrera').trim().slice(0, 60) || 'Carrera';
  const eventDate = String(body.eventDate || '').trim().slice(0, 10);
  const location = String(body.location || '').trim().slice(0, 120);
  // Sin duplicar: si ya tiene una sugerencia pendiente igual, se
  // devuelve esa (doble clic no manda dos avisos).
  const mine = (await store.listEventSuggestions().catch(() => []))
    .find(x => Number(x.photographerId) === user.id && x.status === 'pending'
      && String(x.name).toLowerCase() === name.toLowerCase()
      && String(x.eventDate || '').slice(0, 10) === eventDate);
  if (mine) return { status: 200, data: { ok: true, already: true, suggestion: publicSuggestion(mine) } };
  let sg;
  try { sg = await store.createEventSuggestion({ photographerId: user.id, name, sport, eventDate, location }); }
  catch (e) {
    if (/event_suggestions/i.test(e.message || '')) throw err(503, 'Sugerir eventos aún no está activado.');
    throw e;
  }
  if (!user.isOwner) {
    await notifyOwner(store, 'Evento sugerido: ' + name,
      displayNameFor(user) + ' sugiere crear el álbum oficial de "' + name + '"' +
      (eventDate ? ' (' + eventDate + (location ? ', ' + location : '') + ')' : '') +
      '. Revísalo en tu panel (Gestión → Eventos sugeridos): si lo apruebas se crea el álbum oficial y los fotógrafos ya pueden subir sus fotos ahí.');
  }
  return { status: 201, data: { ok: true, suggestion: publicSuggestion(sg) } };
}

// GET /api/event-suggestions — dueño: todas; fotógrafo: las suyas.
async function listEventSuggestions(store, user) {
  requirePhotographer(user);
  const all = await store.listEventSuggestions().catch(() => []);
  const names = new Map((await store.listPhotographers()).map(u => [u.id, displayNameFor(u)]));
  const rows = user.isOwner ? all : all.filter(x => Number(x.photographerId) === user.id);
  return { status: 200, data: { suggestions: rows.map(sg => publicSuggestion(sg, names)) } };
}

// POST /api/review-event-suggestion { suggestionId, action: 'approve'|'reject', priceMxn? }
// Solo el dueño. Aprobar crea el álbum oficial (idempotente: si ya
// estaba aprobada, devuelve el mismo álbum, no crea otro).
async function reviewEventSuggestion(store, user, body) {
  requireOwner(user);
  const sg = await store.getEventSuggestion(Number(body.suggestionId));
  if (!sg) throw err(404, 'Sugerencia no encontrada.');
  const action = String(body.action || '');
  if (action !== 'approve' && action !== 'reject') throw err(400, 'Acción no válida.');
  if (sg.status === 'approved') {
    const ev = sg.eventId != null ? await store.getEvent(sg.eventId) : null;
    return { status: 200, data: { ok: true, already: true, suggestion: publicSuggestion(sg), event: ev } };
  }
  if (sg.status === 'rejected') return { status: 200, data: { ok: true, already: true, suggestion: publicSuggestion(sg), event: null } };
  const reviewedAt = new Date().toISOString();
  if (action === 'reject') {
    const updated = await store.updateEventSuggestion(sg.id, { status: 'rejected', reviewedAt });
    await notifyUser(store, Number(sg.photographerId), 'Tu evento sugerido no se aprobó',
      'OnlyClick no creó el álbum oficial de "' + sg.name + '". Puedes crear tu propio álbum de ese evento desde tu panel.');
    return { status: 200, data: { ok: true, suggestion: publicSuggestion(updated), event: null } };
  }
  const price = validPrice(body.priceMxn) || MIN_PHOTO_PRICE_MXN;
  const ev = await store.createEvent({
    photographerId: user.id, name: sg.name, sport: sg.sport || 'Carrera',
    eventDate: String(sg.eventDate || '').slice(0, 10), location: sg.location || '',
    freeMode: false, priceMxn: price, isExclusive: false, isUpcoming: false, isOfficial: true,
  });
  try { await store.joinEvent(ev.id, user.id, ev.priceMxn); } catch (_) {}
  // El que sugirió queda participante a $50 (mínimo); cambia su precio
  // cuando quiera en "Eventos en los que participo".
  if (Number(sg.photographerId) !== user.id) {
    try { await store.joinEvent(ev.id, Number(sg.photographerId), MIN_PHOTO_PRICE_MXN); } catch (_) {}
  }
  const updated = await store.updateEventSuggestion(sg.id, { status: 'approved', eventId: ev.id, reviewedAt });
  if (Number(sg.photographerId) !== user.id) {
    await notifyUser(store, Number(sg.photographerId), '¡Tu evento ya es álbum oficial!',
      'OnlyClick creó el álbum oficial de "' + sg.name + '". Ya puedes subir tus fotos ahí desde tu panel (Subir fotos); tu precio quedó en $50 por foto y lo puedes cambiar en "Eventos en los que participo".');
  }
  return { status: 200, data: { ok: true, suggestion: publicSuggestion(updated), event: ev } };
}

// ---- Eventos compartidos ----
function validPrice(v) {
  const p = Number(v);
  if (!Number.isFinite(p) || p < 1 || p > 5000) return null;
  return Math.round(p * 100) / 100;
}

// POST /api/join-event { eventId, priceMxn } — un fotógrafo aprobado
// entra LIBRE a un evento creado por otro (o por el dueño) y vende sus
// fotos ahí a su precio. Volver a unirse solo actualiza el precio.
async function joinEvent(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(Number(body.eventId));
  if (!ev) throw err(404, 'Evento no encontrado.');
  const price = validPrice(body.priceMxn);
  if (price == null) throw err(400, 'El precio por foto debe ser entre $1 y $5,000 MXN.');
  if (ev.photographerId === user.id) return { status: 200, data: { ok: true, alreadyCreator: true, eventId: ev.id, priceMxn: ev.priceMxn } };
  // Álbum exclusivo OnlyClick: ningún otro fotógrafo se puede unir ni
  // vender fotos ahí; solo el dueño sube fotos.
  if (ev.isExclusive) throw err(403, 'Este álbum es exclusivo OnlyClick: solo el dueño sube fotos.');
  enforceMinPrice(user, price);
  const row = await store.joinEvent(ev.id, user.id, price);
  return { status: 200, data: { ok: true, eventId: ev.id, photographerId: user.id, priceMxn: row.priceMxn } };
}

// POST /api/leave-event { eventId } — salir de un evento compartido.
// No se puede salir si ya subiste fotos ahí (esas fotos ya son parte
// del evento y pueden estar vendidas). El creador no "sale" de su
// propio evento: si ya no lo quiere, lo borra.
async function leaveEvent(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(Number(body.eventId));
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.photographerId === user.id) throw err(400, 'Eres el creador de este evento: para quitarlo usa "Eliminar evento".');
  const mine = (await store.listPhotos(ev.id)).filter(p => photoOwnerId(p, ev) === user.id);
  if (mine.length) throw err(400, 'Ya subiste ' + mine.length + ' foto(s) a este evento: no puedes salir. Tus fotos se quedan en el evento.');
  await store.leaveEvent(ev.id, user.id);
  return { status: 200, data: { ok: true } };
}

// GET /api/event-participants?eventId=... — público: quiénes participan
// en el evento, con su nombre a mostrar, cuántas fotos y su precio.
async function eventParticipants(store, user, query) {
  const ev = await store.getEvent(Number(query.eventId));
  if (!ev) throw err(404, 'Evento no encontrado.');
  // Participantes de un álbum oculto: solo los ve el dueño.
  assertEventVisible(user, ev);
  const parts = await store.listParticipants(ev.id).catch(() => []);
  const users = new Map((await store.listPhotographers()).map(u => [u.id, u]));
  const photos = await store.listPhotos(ev.id);
  const list = (parts.length ? parts : [{ photographerId: ev.photographerId, priceMxn: ev.priceMxn }])
    .map(pt => {
      const u = users.get(Number(pt.photographerId));
      return { photographerId: Number(pt.photographerId), displayName: displayNameFor(u), photoCount: photos.filter(p => photoOwnerId(p, ev) === Number(pt.photographerId)).length, priceMxn: Number(pt.priceMxn), packagePriceMxn: ev.freeMode ? null : packagePriceFrom(parts.length ? pt : null, ev, Number(pt.photographerId)) };
    });
  return { status: 200, data: { eventId: ev.id, participants: list, isShared: parts.length > 1 } };
}

// POST /api/set-display-name { displayName } — el nombre que sale en
// "Foto de ...": primer nombre, apodo o marca/página (máx. 40 caracteres).
// Vacío = volver al primer nombre.
async function setDisplayName(store, user, body) {
  requirePhotographer(user);
  const name = String(body.displayName || '').trim().slice(0, 40);
  const updated = await store.setDisplayName(user.id, name);
  return { status: 200, data: { displayName: updated ? (updated.displayName || '') : name } };
}

// POST /api/set-my-event-price { eventId, priceMxn } — cambiar MI precio
// en un evento compartido. Si eres el creador, cambia el precio del
// evento (el que heredan las fotos sin participante).
async function setMyEventPrice(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(Number(body.eventId));
  if (!ev) throw err(404, 'Evento no encontrado.');
  // Álbum exclusivo: no tiene precio, las fotos son gratis.
  if (ev.isExclusive) throw err(400, 'Un álbum exclusivo OnlyClick no tiene precio: las fotos son gratis.');
  const price = validPrice(body.priceMxn);
  if (price == null) throw err(400, 'El precio por foto debe ser entre $1 y $5,000 MXN.');
  enforceMinPrice(user, price);
  if (ev.photographerId === user.id) {
    const updated = await store.updateEvent(ev.id, { priceMxn: price });
    // Igual que set-event-price: el precio de cada foto sale de la fila
    // de participante del fotógrafo (photoPrice), así que también se
    // sincroniza la fila del creador; si no, sus fotos seguirían con el
    // precio viejo aunque el evento ya diga el nuevo (BUG 2026-11-17).
    try { await store.joinEvent(ev.id, user.id, updated.priceMxn); } catch (_) {}
    return { status: 200, data: { event: updated } };
  }
  const part = await store.getParticipant(ev.id, user.id).catch(() => null);
  if (!part) throw err(403, 'No participas en ese evento. Únete primero.');
  const row = await store.joinEvent(ev.id, user.id, price);
  return { status: 200, data: { ok: true, priceMxn: row.priceMxn } };
}

// POST /api/set-package-price { eventId, packagePriceMxn } — cada
// fotógrafo pone (o quita, con null/vacío) SU precio de paquete en un
// evento. Sin precio no se ofrece paquete de sus fotos. Mismo mínimo
// que la foto suelta ($50, dueño exento): el paquete vale más que una
// foto, nunca menos que el mínimo de una.
async function setPackagePrice(store, user, body) {
  requirePhotographer(user);
  const ev = await store.getEvent(Number(body.eventId));
  if (!ev) throw err(404, 'Evento no encontrado.');
  if (ev.isExclusive) throw err(400, 'Un álbum exclusivo OnlyClick no tiene precio: las fotos son gratis.');
  if (ev.freeMode) throw err(400, 'Ese evento es gratis: no se cobra paquete.');
  const raw = body.packagePriceMxn;
  const price = (raw == null || raw === '') ? null : validPackagePrice(raw);
  if (price === undefined) throw err(400, 'El precio del paquete debe ser entre $1 y $5,000 MXN, o vacío para no ofrecer paquete.');
  if (price != null) enforceMinPrice(user, price);
  const isCreator = ev.photographerId === user.id;
  const part = await store.getParticipant(ev.id, user.id).catch(() => null);
  if (!isCreator && !part) throw err(403, 'No participas en ese evento. Únete primero.');
  // La fila de participante manda (packagePriceFor); si es el creador se
  // sincroniza también el evento, igual que el precio por foto.
  const fallback = part ? Number(part.priceMxn) : eventPrice(ev);
  const row = await store.setParticipantPackagePrice(ev.id, user.id, price, fallback);
  if (isCreator) await store.updateEvent(ev.id, { packagePriceMxn: price });
  return { status: 200, data: { ok: true, eventId: ev.id, packagePriceMxn: row && row.packagePriceMxn !== undefined ? row.packagePriceMxn : price } };
}

// =================================================================
// Inscripciones a carreras (v1, 2026-11-29)
// -----------------------------------------------------------------
// Decidido por Orlan 2026-11-29: el pago pasa por OnlyClick (Clip) y
// OnlyClick NO cobra comisión por ahora; la comisión de Clip (4.06%)
// la paga el ATLETA (gross-up: total = precio / 0.9594, el organizador
// recibe el precio íntegro). El organizador cobra CUANDO LO PIDA con
// el botón "Solicitar pago"; Orlan transfiere a su CLABE y marca
// pagado, mismo patrón que los pagos a fotógrafos (la regla de 72 h
// NO aplica aquí: es a pedido). Los dorsales se asignan en orden de
// pago confirmado (webhook / retorno de Clip / verificación manual),
// empezando en el dorsal inicial que eligió el organizador.
// =================================================================
function publicRegistration(r) {
  return r ? { id: r.id, raceId: r.raceId, fullName: r.fullName, birthDate: r.birthDate, gender: r.gender, distanceLabel: r.distanceLabel, priceMxn: r.priceMxn, clipFeeMxn: r.clipFeeMxn, totalMxn: r.totalMxn, shirtSize: r.shirtSize, whatsapp: r.whatsapp, emergencyName: r.emergencyName, emergencyPhone: r.emergencyPhone, category: r.category, bib: r.bib, status: r.status, paymentUrl: r.paymentUrl, paidAt: r.paidAt, createdAt: r.createdAt, waiverAccepted: !!r.waiverAccepted, waiverName: r.waiverName || '', waiverAcceptedAt: r.waiverAcceptedAt || null,
    // Boleto QR / kits / cupones / registro manual (2026-12-09).
    kitDeliveredAt: r.kitDeliveredAt || null, kitDeliveredBy: r.kitDeliveredBy != null ? Number(r.kitDeliveredBy) : null, raceCouponId: r.raceCouponId != null ? Number(r.raceCouponId) : null, couponCode: r.couponCode || '', athleteEmail: r.athleteEmail || '', origin: r.origin === 'manual' ? 'manual' : (r.origin === 'onsite' ? 'onsite' : 'online'), finishTimeMs: r.finishTimeMs != null ? Number(r.finishTimeMs) : null } : null;
}
function publicRaceRow(race, confirmedCount) {
  return race ? { id: race.id, organizerId: race.organizerId, name: race.name, eventDate: race.eventDate, location: race.location, description: race.description || '', distances: (race.distances || []).map(publicDistance), shirtSizes: race.shirtSizes || [], maxRunners: race.maxRunners, startBib: race.startBib, registrationDeadline: race.registrationDeadline || '', status: race.status, coverPath: race.coverPath || '', resultsPublished: !!race.resultsPublished, onsiteSale: !!race.onsiteSale, infoOnly: !!race.infoOnly, infoText: race.infoText || '', isHidden: !!race.isHidden, confirmedCount: confirmedCount || 0, createdAt: race.createdAt } : null;
}
// Campos de cronometraje QR que solo ven el organizador de la
// carrera y el dueño (no van en la fila pública).
function raceTimingFields(race) {
  return { timingStatus: (race && race.timingStatus) || 'none', photoStatus: (race && race.photoStatus) || 'none', timingEventId: race && race.timingEventId != null ? Number(race.timingEventId) : null };
}
// Solo cuentan para payout las inscripciones pagadas por Clip
// (2026-12-28, auditoría: doble pago). Manuales/importadas/efectivo
// en sitio nacen confirmadas sin clipPaymentRequestId y sin comisión
// Clip: ese dinero ya lo tiene el organizador en mano y NO se le
// transfiere otra vez. En sitio con tarjeta sí trae link de Clip.
function isClipPaidRegistration(r) {
  return !!r && r.status === 'completed' && (!!r.clipPaymentRequestId || Number(r.clipFeeMxn || 0) > 0);
}
function regTotals(confirmed) {
  const c2 = n => Math.round(Number(n || 0) * 100) / 100;
  return {
    confirmed: confirmed.length,
    grossCollected: c2(confirmed.reduce((s, r) => s + Number(r.totalMxn || 0), 0)),
    clipFees: c2(confirmed.reduce((s, r) => s + Number(r.clipFeeMxn || 0), 0)),
    net: c2(confirmed.reduce((s, r) => s + Number(r.priceMxn || 0), 0)),
  };
}

// ---- Boleto QR (2026-12-09, Orlan) ----
// El código del boleto es "OC-<id>-<8 hex>". Los 8 hex son un
// HMAC-SHA256 del id con AUTH_SECRET: solo el servidor puede generar o
// validar un código; el cliente nunca decide si un boleto es válido.
// Si AUTH_SECRET cambia, los boletos viejos dejan de validar (se
// vuelven a generar desde la cuenta del corredor, sin re-pagar).
function ticketCodeFor(registrationId) {
  const secret = process.env.AUTH_SECRET || 'dev-secret-change-me';
  const token = crypto.createHmac('sha256', secret).update('race-ticket:' + Number(registrationId)).digest('hex').slice(0, 8);
  return 'OC-' + Number(registrationId) + '-' + token;
}
// Devuelve el id de inscripción si el código es válido, null si no.
// Un código inventado o con el token cambiado no pasa.
function parseTicketCode(code) {
  const m = /^OC-(\d+)-([0-9a-f]{8})$/i.exec(String(code || '').trim());
  if (!m) return null;
  const id = Number(m[1]);
  if (ticketCodeFor(id).toLowerCase() !== String(code).trim().toLowerCase()) return null;
  return id;
}
// ¿Esta inscripción le pertenece a este usuario? Por userId, o por
// correo (inscripción manual ligada cuando el corredor crea su cuenta
// con ese correo). El dueño de la página siempre puede verla.
function registrationBelongsTo(user, reg) {
  if (!user || !reg) return false;
  if (user.isOwner) return true;
  if (reg.userId != null && Number(reg.userId) === user.id) return true;
  if (reg.athleteEmail && user.email && String(reg.athleteEmail).trim().toLowerCase() === String(user.email).trim().toLowerCase()) return true;
  return false;
}

// ---- Resultados y certificados (2026-12-09, Orlan) ----
// El tiempo final se guarda en milisegundos (registrations.finish_time_ms;
// null = sin tiempo). La posición se CALCULA en el servidor ordenando por
// tiempo dentro de cada distancia: no se guarda, así no se desincroniza
// al editar tiempos. El certificado se genera en el navegador (canvas →
// PNG) con los datos que devuelve /api/registration-certificate.
function parseFinishTime(str) {
  const m = /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/.exec(String(str || '').trim());
  if (!m) return null;
  if (m[3] !== undefined) {
    const h = Number(m[1]);
    if (h > 99) return null;
    const ms = ((h * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000;
    return ms > 0 ? ms : null;
  }
  const ms = (Number(m[1]) * 60 + Number(m[2])) * 1000;
  return ms > 0 ? ms : null;
}
function formatFinishTime(ms) {
  const total = Math.floor(Number(ms || 0) / 1000);
  if (!Number.isFinite(total) || total <= 0) return '';
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const p2 = n => String(n).padStart(2, '0');
  return p2(h) + ':' + p2(m) + ':' + p2(s);
}
// Posiciones por distancia: cada distancia es su propia tabla, ordenada
// por tiempo (desempate por id, el primero en inscribirse). Cuando la
// distancia trae categorías personalizadas, el lugar es POR DISTANCIA Y
// CATEGORÍA (ej. 2° en 5K Femenil 18-25); sin ellas, el lugar sigue
// siendo por distancia como siempre. Devuelve filas { registrationId,
// position, fullName, bib, distanceLabel, category, finishTimeMs,
// finishTime, positionScope }.
function computeResults(race, confirmedRegs) {
  const withTime = (confirmedRegs || []).filter(r => r.status === 'completed' && r.finishTimeMs != null);
  const order = new Map((race.distances || []).map((d, i) => [String(d.label || '').toLowerCase(), i]));
  const distByLabel = new Map((race.distances || []).map(d => [String(d.label || '').toLowerCase(), d]));
  const groups = new Map();
  for (const r of withTime) {
    const key = String(r.distanceLabel || '');
    const custom = distanceHasCustomCategories(distByLabel.get(key.toLowerCase()));
    const gkey = custom ? key + '\u0000' + String(r.category || '') : key;
    if (!groups.has(gkey)) groups.set(gkey, []);
    groups.get(gkey).push(r);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const da = a.split('\u0000')[0], db = b.split('\u0000')[0];
    const ia = order.has(da.toLowerCase()) ? order.get(da.toLowerCase()) : 999;
    const ib = order.has(db.toLowerCase()) ? order.get(db.toLowerCase()) : 999;
    return (ia - ib) || String(da).localeCompare(String(db)) || String(a).localeCompare(String(b));
  });
  const rows = [];
  for (const key of keys) {
    const list = groups.get(key).slice().sort((a, b) => (Number(a.finishTimeMs) - Number(b.finishTimeMs)) || (a.id - b.id));
    const scope = key.includes('\u0000') ? 'category' : 'distance';
    list.forEach((r, i) => rows.push({ registrationId: r.id, position: i + 1, fullName: r.fullName, bib: r.bib, distanceLabel: r.distanceLabel, category: r.category || '', finishTimeMs: Number(r.finishTimeMs), finishTime: formatFinishTime(Number(r.finishTimeMs)), positionScope: scope }));
  }
  return rows;
}
// Info de resultado para UNA inscripción: tiempo, posición y si los
// resultados están publicados. Sin tiempo, position es null.
// positionScope: 'category' cuando el lugar es por distancia y
// categoría (distancia con categorías personalizadas), 'distance'
// cuando es por distancia como siempre.
function resultInfoFor(reg, race, confirmedRegs) {
  const published = !!(race && race.resultsPublished);
  const ms = reg && reg.finishTimeMs != null ? Number(reg.finishTimeMs) : null;
  if (ms == null) return { finishTimeMs: null, finishTime: '', position: null, positionScope: 'distance', resultsPublished: published };
  const row = computeResults(race, confirmedRegs || []).find(x => Number(x.registrationId) === Number(reg.id));
  return { finishTimeMs: ms, finishTime: formatFinishTime(ms), position: row ? row.position : null, positionScope: row ? row.positionScope : 'distance', resultsPublished: published };
}
// CSV de tiempos: una línea por corredor, "dorsal,tiempo" (coma o punto
// y coma). La primera línea puede ser el encabezado (dorsal,tiempo).
// Devuelve filas { line, bib, time } y errores de forma { line, bib, reason }.
function parseResultsCsv(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const rows = [];
  const errors = [];
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split(/[,;]/).map(s => s.trim());
    if (i === 0 && !/^\d+$/.test(parts[0] || '')) continue; // encabezado
    if (parts.length < 2 || !parts[0] || !parts[1]) { errors.push({ line: i + 1, bib: parts[0] || '', reason: 'línea incompleta: escribe dorsal,tiempo' }); continue; }
    rows.push({ line: i + 1, bib: parts[0], time: parts[1] });
  }
  return { rows, errors };
}

// ---- Cuota de venta en sitio (2026-12-09, Orlan) ----
// Espejo del flujo de pagos de planes: link de Clip → el webhook lo
// confirma y activa la venta en sitio; "Marcar pagado" del dueño como
// respaldo. Solo el último pendiente queda vivo; sin expiración
// automática del pendiente en esta versión.
function publicOnsiteFeePayment(r) {
  return r ? { id: r.id, raceId: r.raceId, organizerId: r.organizerId, zone: r.zone, zoneLabel: ONSITE_FEE_ZONE_LABELS[r.zone] || r.zone, amountMxn: Number(r.amountMxn || 0), clipFeeMxn: Number(r.clipFeeMxn || 0), totalMxn: Number(r.totalMxn || 0), clipPaymentRequestId: r.clipPaymentRequestId || null, paymentUrl: r.paymentUrl || null, status: r.status, createdAt: r.createdAt || null, paidAt: r.paidAt || null } : null;
}
// Último cobro vivo de la cuota de una carrera: el pendiente (si lo
// hay) o el pagado. Los cancelados no cuentan.
async function latestOnsiteFeePayment(store, raceId) {
  const list = (await tryStore(store, 'listOnsiteFeePaymentsByRace', raceId)) || [];
  return list.find(r => r.status === 'pending') || list.find(r => r.status === 'completed') || null;
}
async function cancelOtherOnsiteFeePayments(store, raceId, keepId) {
  const list = (await tryStore(store, 'listOnsiteFeePaymentsByRace', raceId)) || [];
  for (const r of list) {
    if (r.status === 'pending' && Number(r.id) !== Number(keepId)) await tryStore(store, 'updateOnsiteFeePayment', r.id, { status: 'cancelled' });
  }
}
// Genera (o reutiliza) el link de Clip de una fila de
// onsite_fee_payments. El monto del link lleva el gross-up de Clip
// (total = cuota / 0.9594) para que a OnlyClick le lleguen íntegros
// los $800 o $1,500; la comisión de Clip la paga el organizador.
async function ensureOnsiteFeePaymentLink(store, row) {
  if (row.paymentUrl) return publicOnsiteFeePayment(row);
  const base = publicBase();
  const race = row.raceId ? await store.getRace(Number(row.raceId)).catch(() => null) : null;
  const ref = ('OC-FEE-' + row.id + '-' + crypto.randomBytes(4).toString('hex')).slice(0, 36);
  const created = await createClipLink({
    amount: Number(row.totalMxn || 0),
    currency: 'MXN',
    purchase_description: ('Cuota venta en sitio OnlyClick - ' + (race ? race.name : ('carrera ' + row.raceId)) + ' (' + (ONSITE_FEE_ZONE_LABELS[row.zone] || row.zone) + ')').slice(0, 255),
    redirection_url: { success: base + '/?onsite-fee=pagado', error: base + '/?onsite-fee=error', default: base + '/?onsite-fee=error' },
    metadata: { external_reference: ref },
    webhook_url: webhookUrl(),
    override_settings: { locale: 'es-MX', tip_enabled: false },
  });
  const updated = await store.updateOnsiteFeePayment(row.id, { clipPaymentRequestId: created.payment_request_id, paymentUrl: created.payment_request_url });
  return publicOnsiteFeePayment(updated || row);
}
// Genera el link de Clip de una fila de onsite_fee_payments o FALLA
// con mensaje claro (502): nunca devuelve éxito sin link.
async function onsiteFeePaymentLinkOrFail(store, row) {
  let out = null;
  try { out = await ensureOnsiteFeePaymentLink(store, row); }
  catch (e) { console.error('[cuota venta en sitio] no se pudo generar el link de Clip: ' + (e.message || e)); out = null; }
  if (!out || !out.paymentUrl) throw err(502, 'No se pudo generar el link de pago de Clip para la cuota. Inténtalo de nuevo.');
  return out;
}
// Marca pagada una cuota ya confirmada en Clip (o marcada a mano):
// primero la fila completed+paidAt, luego la carrera queda con la
// cuota pagada (la venta en sitio ya funciona). Si otro camino ya la
// completó, NO se vuelve a avisar al dueño: una sola vez por pago.
async function completeOnsiteFeePayment(store, row) {
  const fresh = (typeof store.getOnsiteFeePaymentById === 'function')
    ? await store.getOnsiteFeePaymentById(row.id).catch(() => null) : null;
  const cur = fresh || row;
  if (cur.status === 'completed') return { feePayment: publicOnsiteFeePayment(cur), already: true };
  const paidAt = new Date().toISOString();
  const updated = await store.updateOnsiteFeePayment(cur.id, { status: 'completed', paidAt });
  const race = await store.getRace(cur.raceId).catch(() => null);
  if (race) await store.updateRace(race.id, { onsiteFeeStatus: 'paid' }).catch(() => null);
  const done = { feePayment: publicOnsiteFeePayment(updated || cur), already: false };
  const org = await store.findUserById(cur.organizerId).catch(() => null);
  await notifyOwner(store, 'Cuota de venta en sitio pagada: $' + Number(cur.amountMxn || 0) + ' MXN', displayNameFor(org) + ' pagó la cuota de venta en sitio (' + (ONSITE_FEE_ZONE_LABELS[cur.zone] || cur.zone) + ') de "' + (race ? race.name : '') + '". La venta en sitio ya funciona en esa carrera.');
  return done;
}

// POST /api/onsite-fee-status { raceId } — el organizador dueño de la
// carrera (o el dueño) re-consulta Clip; si está COMPLETED marca la
// cuota pagada y activa la venta en sitio.
async function onsiteFeeStatus(store, user, body) {
  requireUser(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (!(user.isOwner || Number(race.organizerId) === user.id)) throw err(403, 'Esa carrera no es tuya.');
  const row = await latestOnsiteFeePayment(store, race.id);
  if (!row) return { status: 200, data: { raceId: race.id, onsiteSale: !!race.onsiteSale, feeStatus: race.onsiteFeeStatus || 'none', feePayment: null } };
  if (row.status === 'completed') return { status: 200, data: { raceId: race.id, onsiteSale: !!race.onsiteSale, feeStatus: 'paid', feePayment: publicOnsiteFeePayment(row) } };
  if (row.status === 'cancelled') return { status: 200, data: { raceId: race.id, onsiteSale: !!race.onsiteSale, feeStatus: race.onsiteFeeStatus || 'none', feePayment: publicOnsiteFeePayment(row) } };
  if (!row.clipPaymentRequestId) return { status: 200, data: { raceId: race.id, onsiteSale: !!race.onsiteSale, feeStatus: 'pending', feePayment: publicOnsiteFeePayment(row) } };
  const cur = await clip.getCheckout(row.clipPaymentRequestId);
  const status = clipStatusToPayment(cur.status);
  if (status === 'completed') {
    const done = await completeOnsiteFeePayment(store, row);
    return { status: 200, data: { raceId: race.id, onsiteSale: true, feeStatus: 'paid', feePayment: done.feePayment } };
  }
  return { status: 200, data: { raceId: race.id, onsiteSale: !!race.onsiteSale, feeStatus: 'pending', feePayment: publicOnsiteFeePayment(row) } };
}

// POST /api/onsite-fee-create { raceId } — el organizador dueño de la
// carrera (o el dueño) regenera el link de Clip del pendiente vivo
// de la cuota (respaldo si el link no se generó al prender el
// interruptor). Si la cuota ya está pagada, devuelve la fila pagada
// sin crear nada.
async function onsiteFeeCreate(store, user, body) {
  requireUser(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (!(user.isOwner || Number(race.organizerId) === user.id)) throw err(403, 'Esa carrera no es tuya.');
  const row = await latestOnsiteFeePayment(store, race.id);
  if (!row) throw err(400, 'Esta carrera no tiene cuota de venta en sitio. Prende la venta en sitio con su zona para generar el cobro.');
  if (row.status === 'completed') return { status: 200, data: { feePayment: publicOnsiteFeePayment(row), paymentUrl: row.paymentUrl } };
  if (row.status !== 'pending') throw err(400, 'La cuota de esta carrera ya no está pendiente.');
  const out = await onsiteFeePaymentLinkOrFail(store, row);
  return { status: 200, data: { feePayment: out, paymentUrl: out.paymentUrl } };
}

// POST /api/onsite-fee-mark-paid { feePaymentId } — SOLO dueño.
// Equivalente manual de "Marcar como pagado": marca la fila
// completed + paidAt y activa la venta en sitio sin que entre dinero
// por Clip.
async function onsiteFeeMarkPaid(store, user, body) {
  requireOwner(user);
  const id = Number(body.feePaymentId);
  if (!id) throw err(400, 'Falta la cuota de venta en sitio.');
  const row = typeof store.getOnsiteFeePaymentById === 'function' ? await store.getOnsiteFeePaymentById(id).catch(() => null) : null;
  if (!row) throw err(404, 'Cuota de venta en sitio no encontrada.');
  if (row.status === 'completed') return { status: 200, data: { feePayment: publicOnsiteFeePayment(row) } };
  const done = await completeOnsiteFeePayment(store, row);
  return { status: 200, data: { feePayment: done.feePayment } };
}

// GET /api/onsite-fee-payments — SOLO dueño. Todas las filas, recientes
// primero. Los cancelados no salen en el panel.
async function onsiteFeePayments(store, user) {
  requireOwner(user);
  const rows = (await tryStore(store, 'listOnsiteFeePayments')) || [];
  const visible = rows.filter(r => r.status === 'pending' || r.status === 'completed');
  const raceIds = [...new Set(visible.map(r => Number(r.raceId)).filter(Boolean))];
  const races = new Map();
  for (const rid of raceIds) {
    const race = await store.getRace(rid).catch(() => null);
    if (race) races.set(rid, race);
  }
  const orgIds = [...new Set(visible.map(r => Number(r.organizerId)).filter(Boolean))];
  const orgs = new Map();
  for (const oid of orgIds) {
    const u = await store.findUserById(oid).catch(() => null);
    if (u) orgs.set(oid, u.name || '');
  }
  return { status: 200, data: { feePayments: visible.map(r => ({ ...publicOnsiteFeePayment(r), raceName: (races.get(Number(r.raceId)) || {}).name || '', organizerName: orgs.get(Number(r.organizerId)) || '' })) } };
}

// POST /api/race-create { name, eventDate, location, description,
//   distances: [{label, priceMxn, earlyPriceMxn?, earlyUntil?,
//     categories?: [{minAge, maxAge}]}], shirtSizes, maxRunners, startBib,
//   registrationDeadline } — solo organizador aprobado. El pronto pago es
//   opcional por distancia: precio con descuento + fecha límite; sin esos
//   campos, la distancia cobra su precio normal (como antes). Las
//   categorías personalizadas son opcionales por distancia: si no vienen,
//   esa distancia usa las bandas fijas de siempre.
async function createRace(store, user, body) {
  requireOrganizer(user);
  // Crear en nombre de un organizador (2026-12-27, Orlan): solo el
  // dueño puede elegir otro organizador aprobado; la carrera queda en
  // la cuenta de ese organizador y él la administra desde su cuenta.
  let targetOrganizerId = user.id;
  let targetOrganizer = null;
  if (body.organizerId != null && String(body.organizerId) !== '' && Number(body.organizerId) !== user.id) {
    if (!user.isOwner) throw err(403, 'Solo OnlyClick puede crear una carrera en nombre de otro organizador.');
    targetOrganizer = await store.findUserById(Number(body.organizerId)).catch(() => null);
    if (!targetOrganizer || targetOrganizer.role !== 'organizer' || targetOrganizer.approved === false) throw err(400, 'Ese organizador no existe o todavía no está aprobado.');
    targetOrganizerId = targetOrganizer.id;
  }
  const isHidden = body.isHidden === true;
  const name = String(body.name || '').trim();
  if (!name) throw err(400, 'La carrera necesita un nombre.');
  const eventDate = String(body.eventDate || '').trim();
  if (!eventDate) throw err(400, 'La carrera necesita una fecha.');
  const location = String(body.location || '').trim();
  if (!location) throw err(400, 'La carrera necesita un lugar.');
  // Carrera informativa (2026-12-12, Orlan): sale en el calendario
  // pero la inscripción es presencial (ej. CICE: donativo Kilo, Lata
  // o Litro). Sin pago en línea; el texto de dónde inscribirse es
  // público y obligatorio, y las distancias pueden ir sin precio.
  const infoOnly = body.infoOnly === true;
  const infoText = String(body.infoText || '').trim().slice(0, 1000);
  if (infoOnly && !infoText) throw err(400, 'Escribe dónde inscribirse / información para la carrera informativa (ej. oficinas, donativo, teléfono).');
  const rawDist = Array.isArray(body.distances) ? body.distances : [];
  if (!rawDist.length || rawDist.length > 6) throw err(400, infoOnly ? 'Agrega al menos una distancia (máximo 6).' : 'Agrega al menos una distancia con su precio (máximo 6).');
  const distances = rawDist.map(d => {
    const label = String((d && d.label) || '').trim();
    const price = (d && d.priceMxn != null && d.priceMxn !== '') ? Number(d.priceMxn) : 0;
    if (!label || label.length > 20) throw err(400, 'Cada distancia necesita un nombre corto (ej. 5K).');
    if (!Number.isFinite(price) || price > 5000 || (infoOnly ? price < 0 : price < 1)) throw err(400, infoOnly ? 'El precio de cada distancia debe ser entre $0 y $5,000 MXN.' : 'El precio de cada distancia debe ser entre $1 y $5,000 MXN.');
    const base = Math.round(price * 100) / 100;
    const early = normalizeEarly(d, base);
    const cats = normalizeCategories(d && d.categories);
    const out = early.earlyPriceMxn != null ? { label, priceMxn: base, earlyPriceMxn: early.earlyPriceMxn, earlyUntil: early.earlyUntil } : { label, priceMxn: base };
    if (d && d.generalCategory === true) out.generalCategory = true;
    else if (cats && cats.length) out.categories = cats;
    return out;
  });
  const seen = new Set();
  for (const d of distances) { if (seen.has(d.label.toLowerCase())) throw err(400, 'No repitas la distancia ' + d.label + '.'); seen.add(d.label.toLowerCase()); }
  const rawSizes = Array.isArray(body.shirtSizes) ? body.shirtSizes.map(s => String(s || '').trim()).filter(Boolean) : [];
  // Sin tallas = sin playera: si el organizador manda la lista vacía
  // a propósito, se respeta (2026-12-17, CICE sin playeras).
  const shirtSizes = Array.isArray(body.shirtSizes) ? rawSizes.slice(0, 10) : ['CH', 'M', 'G', 'XG'];
  const maxRunners = body.maxRunners != null && body.maxRunners !== '' ? Number(body.maxRunners) : null;
  if (maxRunners != null && (!Number.isFinite(maxRunners) || maxRunners < 1 || maxRunners > 100000)) throw err(400, 'El cupo debe ser entre 1 y 100,000.');
  const startBib = body.startBib != null && body.startBib !== '' ? Number(body.startBib) : 1;
  if (!Number.isFinite(startBib) || startBib < 1 || startBib > 99999) throw err(400, 'El dorsal inicial debe ser entre 1 y 99,999.');
  // Venta en sitio (2026-12-09) con cuota por Clip: si el interruptor
  // va prendido, la zona es obligatoria (la elige el organizador) y
  // se crea el cobro de la cuota con su link de Clip.
  const onsiteOn = !infoOnly && body.onsiteSale === true; // informativa: sin venta en sitio
  let feeZone = null, feeAmount = null;
  if (onsiteOn) {
    feeZone = String(body.onsiteFeeZone || '').trim().toLowerCase();
    feeAmount = onsiteFeeAmountFor(feeZone);
    if (feeAmount == null) throw err(400, 'Para prender la venta en sitio elige la zona: dentro de la ciudad ($800 MXN) o fuera de la ciudad dentro del estado ($1,500 MXN).');
  }
  const timingOn = body.timingQr === true;
  const photoOn = body.photoCoverage === true;
  const race = await store.createRace({ timingStatus: timingOn ? 'pendiente' : 'none', photoStatus: photoOn ? 'pendiente' : 'none', organizerId: targetOrganizerId, name, eventDate, location, description: String(body.description || '').trim().slice(0, 500), distances, shirtSizes, maxRunners, startBib: Math.floor(startBib), registrationDeadline: String(body.registrationDeadline || '').trim(), status: 'open', onsiteSale: onsiteOn, onsiteFeeZone: feeZone, onsiteFeeAmountMxn: feeAmount, onsiteFeeStatus: onsiteOn ? 'pending' : 'none', infoOnly, infoText: infoOnly ? infoText : '', isHidden });
  let feePayment = null;
  if (onsiteOn) {
    // La carrera ya existe; si Clip falla, la cuota queda pendiente sin
    // link (502) y el organizador lo regenera desde su panel.
    const g = grossUpRegTotal(feeAmount);
    const row = await store.createOnsiteFeePayment({ raceId: race.id, organizerId: targetOrganizerId, zone: feeZone, amountMxn: feeAmount, clipFeeMxn: g.clipFee, totalMxn: g.total, status: 'pending' });
    feePayment = await onsiteFeePaymentLinkOrFail(store, row);
    if (!user.isOwner) await notifyOwner(store, 'Organizador activó venta en sitio: ' + name, displayNameFor(user) + ' prendió la venta en sitio en "' + name + '" (' + (ONSITE_FEE_ZONE_LABELS[feeZone] || feeZone) + '). Cuota de $' + feeAmount + ' MXN pendiente de pago.');
  }
  if (isHidden && !race.isHidden) throw err(500, 'La carrera se creó, pero no se pudo guardar como oculta. Avísale a OnlyClick antes de compartirla.');
  if (infoOnly && !race.infoOnly) throw err(500, 'La carrera se creó, pero no se pudo guardar como informativa. Avísale a OnlyClick.');
  if (timingOn && race.timingStatus !== 'pendiente') throw err(500, 'La carrera se creó, pero la solicitud de cronometraje no se pudo guardar. Avísale a OnlyClick.');
  if (photoOn && race.photoStatus !== 'pendiente') throw err(500, 'La carrera se creó, pero la solicitud de cobertura de fotos no se pudo guardar. Avísale a OnlyClick.');
  if (photoOn && !user.isOwner) {
    await notifyOwner(store, 'Solicitud de cobertura de fotos: ' + name, displayNameFor(user) + ' pidió cobertura de fotos gratis para corredores (paquete hasta 1,000 fotos, $2,000 MXN) para "' + name + '" (' + eventDate + ', ' + location + '). Queda pendiente: contáctalo por WhatsApp' + (user.whatsapp ? ' al ' + user.whatsapp : '') + ' y, si acepta, actívala en tu panel de carreras, sección Cobertura de fotos.');
  }
  if (timingOn && !user.isOwner) {
    await notifyOwner(store, 'Solicitud de cronometraje QR: ' + name, displayNameFor(user) + ' pidió cronometraje con QR para "' + name + '" (' + eventDate + ', ' + location + '). Queda pendiente de presupuesto: mándale la cotización por WhatsApp' + (user.whatsapp ? ' al ' + user.whatsapp : '') + ' y, si acepta, actívalo en tu panel de carreras, sección Cronometraje QR.');
  }
  if (targetOrganizer) { try { await store.createAnnouncement({ title: 'OnlyClick creó tu carrera: ' + name, body: 'Ya quedó creada tu carrera "' + name + '" (' + eventDate + ', ' + location + ') en tu cuenta de organizador' + (isHidden ? ', oculta por ahora: todavía no se ve en el calendario ni acepta inscripciones hasta que se publique' : '') + '. Puedes revisarla y administrarla en Mis carreras.', userId: targetOrganizer.id, audience: 'organizers', createdBy: null }); } catch (_) {} }
  if (!user.isOwner) await notifyOwner(store, 'Organizador creó una carrera: ' + name, displayNameFor(user) + ' creó la carrera "' + name + '" (' + eventDate + ', ' + location + ') con inscripciones en OnlyClick.');
  return { status: 201, data: { race: { ...publicRaceRow(race, 0), onsiteFeeZone: race.onsiteFeeZone || null, onsiteFeeAmountMxn: race.onsiteFeeAmountMxn != null ? Number(race.onsiteFeeAmountMxn) : null, onsiteFeeStatus: race.onsiteFeeStatus || 'none', onsiteFeePayment: feePayment, ...raceTimingFields(race) } } };
}

// POST /api/race-update { raceId, description?, registrationDeadline?,
//   maxRunners?, status?, distances? } — solo el organizador dueño de la carrera.
//   distances: [{label, earlyPriceMxn?, earlyUntil?, categories?}] — solo toca
//   el PRONTO PAGO y las CATEGORÍAS de cada distancia (por nombre); el precio
//   base NO se puede cambiar (esa restricción se mantiene). Mandar los dos
//   campos del pronto pago vacíos quita el pronto pago de esa distancia;
//   mandar `categories` vacía (o null) quita las personalizadas y vuelve a
//   las bandas fijas; si `categories` no viene, las categorías de esa
//   distancia no se tocan. Las inscripciones ya hechas conservan su categoría.
async function updateRace(store, user, body) {
  requireOrganizer(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  // El dueño también edita carreras de organizadores (2026-12-27,
  // crear/editar en nombre de un organizador, ej. Quetzalens).
  if (Number(race.organizerId) !== user.id && !user.isOwner) throw err(403, 'Esa carrera no es tuya.');
  const patch = {};
  // Oculta/borrador y publicar (2026-12-27): isHidden true la esconde
  // del calendario y de inscripciones; false la publica.
  if (body.isHidden !== undefined) patch.isHidden = body.isHidden === true;
  // Reasignar de organizador: solo el dueño, a un organizador aprobado.
  if (body.organizerId != null && String(body.organizerId) !== '' && Number(body.organizerId) !== Number(race.organizerId)) {
    if (!user.isOwner) throw err(403, 'Solo OnlyClick puede cambiar el organizador de una carrera.');
    const target = await store.findUserById(Number(body.organizerId)).catch(() => null);
    if (!target || target.role !== 'organizer' || target.approved === false) throw err(400, 'Ese organizador no existe o todavía no está aprobado.');
    patch.organizerId = target.id;
  }
  if (body.description !== undefined) patch.description = String(body.description || '').trim().slice(0, 500);
  if (body.registrationDeadline !== undefined) patch.registrationDeadline = String(body.registrationDeadline || '').trim();
  if (body.distances !== undefined) {
    if (!Array.isArray(body.distances)) throw err(400, 'Las distancias no son válidas.');
    const next = (race.distances || []).map(d => ({ ...d }));
    for (const u of body.distances) {
      const label = String((u && u.label) || '').trim();
      const target = next.find(d => String(d.label).toLowerCase() === label.toLowerCase());
      if (!label || !target) throw err(400, 'La distancia ' + (label || '?') + ' no existe en esta carrera.');
      const early = normalizeEarly(u, Number(target.priceMxn));
      if (early.earlyPriceMxn != null) { target.earlyPriceMxn = early.earlyPriceMxn; target.earlyUntil = early.earlyUntil; }
      else { delete target.earlyPriceMxn; delete target.earlyUntil; }
      if (u.generalCategory !== undefined) {
        if (u.generalCategory === true) { target.generalCategory = true; delete target.categories; }
        else delete target.generalCategory;
      }
      if (u.categories !== undefined && u.generalCategory !== true) {
        const cats = normalizeCategories(u.categories);
        if (cats && cats.length) { target.categories = cats; delete target.generalCategory; }
        else delete target.categories;
      }
    }
    patch.distances = next;
  }
  if (body.shirtSizes !== undefined) {
    if (!Array.isArray(body.shirtSizes)) throw err(400, 'Las tallas no son válidas.');
    // Lista vacía = sin playera: el formulario deja de pedir talla.
    patch.shirtSizes = body.shirtSizes.map(s => String(s || '').trim()).filter(Boolean).slice(0, 10);
  }
  if (body.maxRunners !== undefined) {
    const m = body.maxRunners === '' || body.maxRunners == null ? null : Number(body.maxRunners);
    if (m != null && (!Number.isFinite(m) || m < 1 || m > 100000)) throw err(400, 'El cupo debe ser entre 1 y 100,000.');
    patch.maxRunners = m;
  }
  if (body.status !== undefined) {
    if (body.status !== 'open' && body.status !== 'closed' && body.status !== 'paused') throw err(400, 'Estado no válido.');
    patch.status = body.status;
  }
  // Venta en sitio (2026-12-09, Orlan) con cuota por Clip: interruptor
  // por carrera, apagado por defecto; el organizador lo prende o lo
  // apaga cuando quiera. Prender sin cuota pagada exige elegir la zona
  // y genera el cobro (solo queda vivo el último pendiente). Con la
  // cuota ya pagada, apagar y volver a prender NO vuelve a cobrar. Al
  // apagar con un pendiente, el pendiente se cancela.
  if (body.onsiteSale !== undefined) {
    const turningOn = body.onsiteSale === true;
    if (turningOn) {
      if (race.onsiteFeeStatus === 'paid') {
        patch.onsiteSale = true;
      } else {
        const zone = String(body.onsiteFeeZone || '').trim().toLowerCase();
        const amount = onsiteFeeAmountFor(zone);
        if (amount == null) throw err(400, 'Para prender la venta en sitio elige la zona: dentro de la ciudad ($800 MXN) o fuera de la ciudad dentro del estado ($1,500 MXN).');
        // Reutiliza el pendiente de la misma zona (si lo hay); si es de
        // otra zona, se cancela y se crea uno nuevo.
        const existing = await latestOnsiteFeePayment(store, race.id);
        let feeRow = null;
        if (existing && existing.status === 'pending' && existing.zone === zone) {
          feeRow = existing;
        } else {
          if (existing && existing.status === 'pending') await tryStore(store, 'updateOnsiteFeePayment', existing.id, { status: 'cancelled' });
          const g = grossUpRegTotal(amount);
          feeRow = await store.createOnsiteFeePayment({ raceId: race.id, organizerId: race.organizerId, zone, amountMxn: amount, clipFeeMxn: g.clipFee, totalMxn: g.total, status: 'pending' });
        }
        // El link se genera ANTES de prender el interruptor: si Clip
        // falla, la carrera sigue apagada y el reintento reutiliza el
        // pendiente.
        await onsiteFeePaymentLinkOrFail(store, feeRow);
        await cancelOtherOnsiteFeePayments(store, race.id, feeRow.id);
        patch.onsiteSale = true;
        patch.onsiteFeeZone = zone;
        patch.onsiteFeeAmountMxn = amount;
        patch.onsiteFeeStatus = 'pending';
      }
    } else {
      patch.onsiteSale = false;
      if (race.onsiteFeeStatus === 'pending') {
        await cancelOtherOnsiteFeePayments(store, race.id, null);
        patch.onsiteFeeStatus = 'none';
      }
    }
  }
  // Cronometraje con QR (2026-12-11): casilla del organizador.
  // Marcarla deja la solicitud PENDIENTE de presupuesto y avisa al
  // dueño; desmarcarla cancela la solicitud pendiente. Si ya está
  // ACTIVO (Orlan lo activó tras el presupuesto) la casilla no lo
  // apaga: eso lo decide Orlan.
  // Carrera informativa (2026-12-12): prender/apagar y su texto.
  if (body.infoOnly !== undefined) {
    patch.infoOnly = body.infoOnly === true;
    if (patch.infoOnly) {
      const txt = body.infoText !== undefined ? String(body.infoText || '').trim().slice(0, 1000) : String(race.infoText || '');
      if (!txt) throw err(400, 'Escribe dónde inscribirse / información para la carrera informativa (ej. oficinas, donativo, teléfono).');
      patch.infoText = txt;
      patch.onsiteSale = false; // informativa: sin venta en sitio
    } else if (body.infoText !== undefined) {
      patch.infoText = String(body.infoText || '').trim().slice(0, 1000);
    }
  } else if (body.infoText !== undefined) {
    patch.infoText = String(body.infoText || '').trim().slice(0, 1000);
    if (race.infoOnly && !patch.infoText) throw err(400, 'Escribe dónde inscribirse / información para la carrera informativa (ej. oficinas, donativo, teléfono).');
  }
  let timingRequested = false;
  let photoRequested = false;
  if (body.photoCoverage !== undefined) {
    const curP = race.photoStatus || 'none';
    if (body.photoCoverage === true && curP === 'none') { patch.photoStatus = 'pendiente'; photoRequested = true; }
    else if (body.photoCoverage !== true && curP === 'pendiente') { patch.photoStatus = 'none'; }
  }
  if (body.timingQr !== undefined) {
    const cur = race.timingStatus || 'none';
    if (body.timingQr === true && cur === 'none') { patch.timingStatus = 'pendiente'; timingRequested = true; }
    else if (body.timingQr !== true && cur === 'pendiente') { patch.timingStatus = 'none'; }
  }
  const updated = await store.updateRace(race.id, patch);
  if (patch.isHidden !== undefined && !!updated.isHidden !== patch.isHidden) throw err(500, 'No se pudo guardar la carrera como ' + (patch.isHidden ? 'oculta' : 'publicada') + '. Avísale a OnlyClick.');
  if (patch.infoOnly === true && !updated.infoOnly) throw err(500, 'No se pudo guardar la carrera como informativa. Avísale a OnlyClick.');
  if (timingRequested) {
    if (updated.timingStatus !== 'pendiente') throw err(500, 'La solicitud de cronometraje no se pudo guardar. Avísale a OnlyClick.');
    if (!user.isOwner) await notifyOwner(store, 'Solicitud de cronometraje QR: ' + race.name, displayNameFor(user) + ' pidió cronometraje con QR para "' + race.name + '" (' + race.eventDate + ', ' + race.location + '). Queda pendiente de presupuesto: mándale la cotización por WhatsApp' + (user.whatsapp ? ' al ' + user.whatsapp : '') + ' y, si acepta, actívalo en tu panel de carreras, sección Cronometraje QR.');
  }
  if (photoRequested) {
    if (updated.photoStatus !== 'pendiente') throw err(500, 'La solicitud de cobertura de fotos no se pudo guardar. Avísale a OnlyClick.');
    if (!user.isOwner) await notifyOwner(store, 'Solicitud de cobertura de fotos: ' + race.name, displayNameFor(user) + ' pidió cobertura de fotos gratis para corredores (paquete hasta 1,000 fotos, $2,000 MXN) para "' + race.name + '" (' + race.eventDate + ', ' + race.location + '). Queda pendiente: contáctalo por WhatsApp' + (user.whatsapp ? ' al ' + user.whatsapp : '') + ' y, si acepta, actívala en tu panel de carreras, sección Cobertura de fotos.');
  }
  const updatedFee = await latestOnsiteFeePayment(store, race.id);
  return { status: 200, data: { race: { ...publicRaceRow(updated, 0), onsiteFeeZone: updated.onsiteFeeZone || null, onsiteFeeAmountMxn: updated.onsiteFeeAmountMxn != null ? Number(updated.onsiteFeeAmountMxn) : null, onsiteFeeStatus: updated.onsiteFeeStatus || 'none', onsiteFeePayment: publicOnsiteFeePayment(updatedFee), ...raceTimingFields(updated) } } };
}

// POST /api/race-delete { raceId } — solo el organizador dueño de la
// carrera o el dueño de la plataforma (Orlan). Si la carrera tiene
// inscripciones CONFIRMADAS (pagadas) NO se puede borrar: el
// organizador puede pausarla o cerrarla en su lugar. Las pendientes
// (sin pagar) se borran junto con la carrera.
async function deleteRace(store, user, body) {
  requireUser(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  const canDelete = user.isOwner || (user.role === 'organizer' && Number(race.organizerId) === user.id);
  if (!canDelete) throw err(403, 'Esa carrera no es tuya.');
  if (!user.isOwner && user.approved === false) throw err(403, 'Tu cuenta de organizador está pendiente de aprobación por OnlyClick.');
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  if (confirmed.length) throw err(400, 'Esta carrera ya tiene ' + confirmed.length + ' inscripción(es) pagada(s) y no se puede eliminar. Puedes pausarla o cerrarla en su lugar.');
  const result = await store.deleteRace(race.id);
  if (!result) throw err(500, 'No se pudo eliminar la carrera. Intenta de nuevo.');
  return { status: 200, data: { ok: true, deletedPending: result.registrations || 0 } };
}

// GET /api/races — lista pública de carreras de inscripción.
async function listRaces(store, user) {
  const races = await store.listRaces();
  const organizers = new Map((await store.listOrganizers().catch(() => [])).map(o => [o.id, displayNameFor(o)]));
  const out = [];
  for (const race of races) {
    if (!canSeeRace(user, race)) continue; // oculta: fuera del calendario público
    const regs = await store.listRegistrationsByRace(race.id);
    const confirmed = regs.filter(r => r.status === 'completed');
    const row = publicRaceRow(race, confirmed.length);
    row.organizerName = organizers.get(race.organizerId) || '';
    if (!row.organizerName) { const ou = await store.findUserById(race.organizerId).catch(() => null); if (ou) row.organizerName = displayNameFor(ou); }
    row.open = raceIsOpen(race, confirmed.length);
    out.push(row);
  }
  return { status: 200, data: { races: out } };
}

// GET /api/race-get?raceId= — página pública de la carrera + mi inscripción.
async function getRace(store, user, query) {
  const race = await store.getRace(Number(query.raceId));
  // Oculta: enlace directo solo para dueño y organizador de la carrera.
  if (!race || !canSeeRace(user, race)) throw err(404, 'Carrera no encontrada.');
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  const row = publicRaceRow(race, confirmed.length);
  const organizers = new Map((await store.listOrganizers().catch(() => [])).map(o => [o.id, displayNameFor(o)]));
  row.organizerName = organizers.get(race.organizerId) || '';
  if (!row.organizerName) { const ou = await store.findUserById(race.organizerId).catch(() => null); if (ou) row.organizerName = displayNameFor(ou); }
  row.open = raceIsOpen(race, confirmed.length);
  let myRegistration = null;
  if (user) {
    // Por cuenta o por correo ligado (inscripción manual, 2026-12-09).
    const mine = regs.filter(r => (r.userId != null && Number(r.userId) === user.id) || (r.athleteEmail && user.email && String(r.athleteEmail).trim().toLowerCase() === String(user.email).trim().toLowerCase())).sort((a, b) => b.id - a.id)[0];
    // Resultados y certificado (2026-12-09): tiempo, posición y si ya
    // se publicaron, para mostrar el botón del certificado en la página.
    if (mine) myRegistration = { ...publicRegistration(mine), ...resultInfoFor(mine, race, confirmed) };
  }
  return { status: 200, data: { race: row, myRegistration } };
}

// POST /api/registration-checkout-create { raceId, fullName, birthDate,
//   gender, distanceLabel, shirtSize, whatsapp, emergencyName,
//   emergencyPhone, waiverAccepted, waiverName } — requiere cuenta.
//   DESLINDE (2026-12-08, Orlan): el corredor acepta la carta
//   responsiva ANTES de pagar: casilla + nombre completo de quien firma;
//   se guarda con fecha/hora en la inscripción. Sin deslinde no se
//   crea la inscripción. Genera el link de Clip con el total gross-up
//   y el desglose; el link se crea ANTES de guardar la inscripción para
//   no dejar pendientes sin link si Clip falla.
async function createRegistrationCheckout(store, user, body) {
  requireUser(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  const fullName = String(body.fullName || '').trim();
  const birthDate = String(body.birthDate || '').trim();
  const gender = String(body.gender || '').toUpperCase();
  const distanceLabel = String(body.distanceLabel || '').trim();
  const shirtSize = String(body.shirtSize || '').trim();
  const whatsapp = String(body.whatsapp || '').trim();
  const emergencyName = String(body.emergencyName || '').trim();
  const emergencyPhone = String(body.emergencyPhone || '').trim();
  const waiverAccepted = body.waiverAccepted === true || body.waiverAccepted === 'true';
  const waiverName = String(body.waiverName || '').trim();
  const missing = [];
  if (!fullName) missing.push('Nombre completo');
  if (!birthDate) missing.push('Fecha de nacimiento');
  if (!['M', 'F'].includes(gender)) missing.push('Género');
  if (!distanceLabel) missing.push('Distancia');
  if (!shirtSize && Array.isArray(race.shirtSizes) && race.shirtSizes.length) missing.push('Talla de playera');
  if (!whatsapp) missing.push('WhatsApp');
  if (!emergencyName) missing.push('Nombre del contacto de emergencia');
  if (!emergencyPhone) missing.push('Teléfono del contacto de emergencia');
  if (!waiverAccepted) missing.push('Aceptar el deslinde de responsabilidad');
  if (!waiverName) missing.push('Nombre de quien firma el deslinde');
  if (missing.length) throw err(400, 'Faltan campos: ' + missing.join(', ') + '.');
  const dist = (race.distances || []).find(d => String(d.label).toLowerCase() === distanceLabel.toLowerCase());
  if (!dist) throw err(400, 'Esa distancia no existe en esta carrera.');
  const mine = regs.filter(r => Number(r.userId) === user.id).sort((a, b) => b.id - a.id)[0];
  if (mine && mine.status === 'completed') throw err(400, 'Ya tienes una inscripción confirmada en esta carrera (dorsal ' + mine.bib + ').');
  // Inscripción manual previa con el mismo correo (el organizador te
  // inscribió en persona): tampoco se puede inscribir dos veces.
  const manualMine = regs.find(r => r.status === 'completed' && r.athleteEmail && user.email && String(r.athleteEmail).trim().toLowerCase() === String(user.email).trim().toLowerCase());
  if (manualMine) throw err(400, 'Ya tienes una inscripción confirmada en esta carrera (dorsal ' + manualMine.bib + ').');
  // Si ya tengo un pendiente con link vigente, se reutiliza el link:
  // no se cobra dos veces ni se duplica la fila (y ya tiene su lugar
  // apartado, así que vale aunque la carrera se haya cerrado después).
  // DESLINDE (2026-12-08): si ese pendiente es de antes del deslinde
  // y todavía no lo tiene firmado, se le pone el deslinde de este
  // envío para que ninguna inscripción quede sin firmar.
  if (mine && mine.status === 'pending' && mine.paymentUrl && mine.createdAt && (Date.now() - new Date(mine.createdAt).getTime()) < 7 * 24 * 3600 * 1000) {
    if (!mine.waiverAccepted) {
      try { await store.updateRegistration(mine.id, { waiverAccepted: true, waiverName, waiverAcceptedAt: new Date().toISOString() }); } catch (_) {}
    }
    // El reuso cobra lo que YA se cobró al crear el pendiente (el link
    // de Clip ya existe con ese total): no se recalcula el precio,
    // aunque el pronto pago haya vencido o cambiado desde entonces.
    const b = mine.priceMxn != null && mine.totalMxn != null
      ? { price: Number(mine.priceMxn), clipFee: Number(mine.clipFeeMxn || 0), total: Number(mine.totalMxn) }
      : grossUpRegTotal(effectiveDistancePrice(dist).price);
    return { status: 200, data: { registrationId: mine.id, checkoutUrl: mine.paymentUrl, reused: true, price: b.price, clipFee: b.clipFee, total: b.total, distanceLabel: dist.label, earlyActive: mine.priceMxn != null && Number(mine.priceMxn) < Number(dist.priceMxn), couponCode: mine.couponCode || null } };
  }
  if (!raceIsOpen(race, confirmed.length)) throw err(400, raceIsHidden(race) ? 'Esta carrera todavía no se publica: las inscripciones aún no están abiertas.' : race.infoOnly ? 'Esta carrera es solo informativa: la inscripción es presencial. ' + (race.infoText || '') : race.status === 'paused' ? 'Las inscripciones de esta carrera están en pausa por el momento.' : 'Las inscripciones de esta carrera ya están cerradas.');
  // Cupo: confirmados + pendientes con link vigente (7 días, lo que vive
  // el link de Clip). Sin ese candado dos atletas podrían apartar el
  // último lugar a la vez.
  const holding = regs.filter(r => r.status === 'pending' && r.createdAt && (Date.now() - new Date(r.createdAt).getTime()) < 7 * 24 * 3600 * 1000).length;
  if (race.maxRunners != null && confirmed.length + holding >= Number(race.maxRunners)) throw err(400, 'Ya se llenó el cupo de esta carrera.');
  // Precio EFECTIVO (pronto pago) decidido en el SERVIDOR según la
  // fecha de hoy: el cliente nunca manda el precio. El gross-up de
  // Clip se calcula sobre ese precio efectivo.
  // Cupón de inscripción (2026-12-09): el descuento se aplica ANTES
  // del gross-up de Clip y se valida en el SERVIDOR. Si el código no
  // vale, se rechaza el checkout (el cliente nunca decide el precio).
  let couponRow = null;
  const rawCoupon = String(body.couponCode || '').trim();
  if (rawCoupon) couponRow = await validateRaceCouponRow(store, rawCoupon, race.id, user.id);
  const eff = effectiveDistancePrice(dist);
  const discountedPrice = couponRow
    ? Math.round(Number(eff.price) * (1 - Number(couponRow.discountPercent) / 100) * 100) / 100
    : eff.price;
  const b = grossUpRegTotal(discountedPrice);
  const paymentMethod = normalizePaymentMethod(body.paymentMethod);
  // Carrera gratis: no pasa por Clip, no hay cargo Oxxo.
  const oxxoSurcharge = b.total > 0 ? oxxoSurchargeFor(paymentMethod) : 0;
  const totalAmount = Math.round((b.total + oxxoSurcharge) * 100) / 100;
  const category = categoryForDistance(birthDate, gender, race.eventDate, dist);
  const ref = ('OC-R' + race.id + '-' + user.id + '-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex')).slice(0, 36);
  // Carrera GRATIS (2026-12-17, CICE $0 con donativo en especie): Clip
  // rechaza monto cero, así que total $0 NO pasa por Clip: la
  // inscripción se crea y se confirma directo (dorsal + QR de
  // inscripción), igual que si ya hubiera pagado.
  if (b.total <= 0) {
    const freeReg = await store.createRegistration({ raceId: race.id, userId: user.id, fullName, birthDate, gender, distanceLabel: dist.label, priceMxn: 0, clipFeeMxn: 0, totalMxn: 0, shirtSize, whatsapp, emergencyName, emergencyPhone, category, status: 'pending', clipPaymentRequestId: null, paymentUrl: null, externalReference: ref, waiverAccepted: true, waiverName, waiverAcceptedAt: new Date().toISOString(), raceCouponId: couponRow ? couponRow.id : null, couponCode: couponRow ? couponRow.code : '' });
    const conf = await confirmRegistration(store, freeReg, null);
    return { status: 201, data: { registrationId: freeReg.id, free: true, confirmed: true, bib: conf.bib, price: 0, clipFee: 0, total: 0, distanceLabel: dist.label, earlyActive: eff.earlyActive, couponCode: couponRow ? couponRow.code : null, couponDiscountPercent: couponRow ? Number(couponRow.discountPercent) : 0 } };
  }
  const base = publicBase();
  let link;
  try {
    link = await createClipLink({
      amount: totalAmount,
      paymentMethod,
      currency: 'MXN',
      purchase_description: ('Inscripción ' + race.name + ' - ' + dist.label + ' (OnlyClick)').slice(0, 255),
      redirection_url: { success: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&race=1', error: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&race=1', default: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&race=1' },
      metadata: { external_reference: ref, customer_info: { name: fullName, email: user.email || '', phone: whatsapp } },
      webhook_url: webhookUrl(),
      override_settings: { locale: 'es-MX', tip_enabled: false },
    });
  } catch (_) {
    throw err(502, 'No se pudo generar el link de pago de Clip. Inténtalo de nuevo.');
  }
  if (!link || !link.payment_request_url) throw err(502, 'No se pudo generar el link de pago de Clip. Inténtalo de nuevo.');
  const reg = await store.createRegistration({ raceId: race.id, userId: user.id, fullName, birthDate, gender, distanceLabel: dist.label, priceMxn: b.price, clipFeeMxn: b.clipFee, totalMxn: totalAmount, shirtSize, whatsapp, emergencyName, emergencyPhone, category, status: 'pending', clipPaymentRequestId: link.payment_request_id, paymentUrl: link.payment_request_url, externalReference: ref, waiverAccepted: true, waiverName, waiverAcceptedAt: new Date().toISOString(), raceCouponId: couponRow ? couponRow.id : null, couponCode: couponRow ? couponRow.code : '' });
  return { status: 201, data: { registrationId: reg.id, checkoutUrl: link.payment_request_url, price: b.price, clipFee: b.clipFee, total: totalAmount, paymentMethod, oxxoSurcharge, distanceLabel: dist.label, earlyActive: eff.earlyActive, couponCode: couponRow ? couponRow.code : null, couponDiscountPercent: couponRow ? Number(couponRow.discountPercent) : 0 } };
}

// POST /api/registration-waiver { registrationId, waiverName } —
// firma el deslinde de una inscripción PENDIENTE creada antes del
// deslinde (2026-12-08). El corredor es el dueño de la inscripción;
// el dueño de la página también puede firmarlo por él si hace falta.
// Una inscripción confirmada ya no se puede firmar: el deslinde va
// ANTES del pago. Devuelve la fecha/hora de la firma.
async function signRegistrationWaiver(store, user, body) {
  requireUser(user);
  const reg = await store.getRegistration(Number(body.registrationId));
  if (!reg) throw err(404, 'Inscripción no encontrada.');
  if (Number(reg.userId) !== user.id && !(user && user.isOwner)) throw err(403, 'Esa inscripción no es tuya.');
  if (reg.status === 'completed') throw err(400, 'La inscripción ya está confirmada: el deslinde se firma antes de pagar.');
  if (reg.waiverAccepted) throw err(400, 'El deslinde de esta inscripción ya está firmado.');
  const waiverName = String(body.waiverName || '').trim();
  if (!waiverName) throw err(400, 'Falta el nombre de quien firma el deslinde.');
  const waiverAcceptedAt = new Date().toISOString();
  const updated = await store.updateRegistration(reg.id, { waiverAccepted: true, waiverName, waiverAcceptedAt });
  return { status: 200, data: { registrationId: reg.id, waiverAccepted: true, waiverName, waiverAcceptedAt: updated ? (updated.waiverAcceptedAt || waiverAcceptedAt) : waiverAcceptedAt } };
}

// ---- Cupones de INSCRIPCIÓN (2026-12-09, Orlan) ----
// Igual idea que los códigos de descuento de fotos, pero para carreras:
// el ORGANIZADOR define el código, el % y opcionalmente el tope de usos
// y la fecha de expiración. Un cupón vale para UNA carrera. El canje se
// registra solo cuando el pago se confirma (confirmRegistration); un
// pendiente no quema el cupón. La validación es del servidor: el
// cliente nunca decide el precio.
// Valida un cupón para una carrera. Errores claros para que el corredor
// sepa qué pasó (no existe / otra carrera / vencido / agotado /
// desactivado / ya lo usó esta cuenta). Sin tabla en la base (falta
// correr el SQL), el cupón no se encuentra y se dice que no existe.
async function validateRaceCouponRow(store, rawCode, raceId, userId) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) throw err(400, 'Escribe tu código de descuento.');
  const row = typeof store.getRaceCouponByCode === 'function' ? await store.getRaceCouponByCode(code).catch(() => null) : null;
  if (!row) throw err(400, 'Ese código no existe. Revísalo y escríbelo de nuevo.');
  if (row.active === false) throw err(400, 'Ese código ya no está activo.');
  if (Number(row.raceId) !== Number(raceId)) throw err(400, 'Ese código es solo para otra carrera.');
  if (row.expiresAt) {
    const exp = new Date(String(row.expiresAt).slice(0, 10) + 'T23:59:59');
    if (Number.isFinite(exp.getTime()) && Date.now() > exp.getTime()) throw err(400, 'Ese código ya venció.');
  }
  if (row.maxUses != null && Number(row.uses || 0) >= Number(row.maxUses)) throw err(400, 'Ese código ya se acabó.');
  if (userId != null && typeof store.hasRaceCouponRedemption === 'function') {
    const already = await store.hasRaceCouponRedemption(row.id, Number(userId)).catch(() => false);
    if (already) throw err(400, 'Ya usaste este código.');
  }
  return row;
}
function publicRaceCoupon(c) {
  return c ? { id: c.id, raceId: c.raceId, code: c.code, discountPercent: c.discountPercent, maxUses: c.maxUses != null ? Number(c.maxUses) : null, expiresAt: c.expiresAt || null, active: c.active !== false, uses: Number(c.uses || 0), createdAt: c.createdAt || null } : null;
}
// POST /api/race-coupon-create { raceId, code, discountPercent,
//   maxUses?, expiresAt? } — solo el organizador dueño de la carrera
//   (o el dueño de la página). El código lo define el organizador.
async function createRaceCoupon(store, user, body) {
  requireOrganizer(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (Number(race.organizerId) !== user.id && !user.isOwner) throw err(403, 'Esa carrera no es tuya.');
  const code = String(body.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{2,19}$/.test(code)) throw err(400, 'El código debe tener de 3 a 20 letras o números (puede llevar guiones).');
  const pct = validDiscountPercent(body.discountPercent);
  if (pct == null) throw err(400, 'El descuento debe ser entre 1% y 100%.');
  let maxUses = null;
  if (body.maxUses != null && body.maxUses !== '') {
    maxUses = validMaxUses(body.maxUses);
    if (maxUses == null) throw err(400, 'El tope de usos debe ser entre 1 y 1000.');
  }
  let expiresAt = null;
  if (body.expiresAt != null && String(body.expiresAt).trim() !== '') {
    const raw = String(body.expiresAt).trim().slice(0, 10);
    if (!validEarlyDate(raw)) throw err(400, 'La fecha de expiración no es válida (AAAA-MM-DD).');
    expiresAt = raw;
  }
  const exists = typeof store.getRaceCouponByCode === 'function' ? await store.getRaceCouponByCode(code).catch(() => null) : null;
  if (exists) throw err(400, 'Ese código ya existe. Usa otro.');
  const row = await store.createRaceCoupon({ raceId: race.id, code, discountPercent: pct, maxUses, expiresAt, createdBy: user.id });
  return { status: 201, data: { coupon: publicRaceCoupon(row) } };
}
// GET /api/list-race-coupons?raceId= — cupones de una carrera (solo el
// organizador dueño o el dueño de la página).
async function listRaceCoupons(store, user, query) {
  requireUser(user);
  const race = await store.getRace(Number(query.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (!(user.isOwner || Number(race.organizerId) === user.id)) throw err(403, 'Esa carrera no es tuya.');
  const rows = typeof store.listRaceCouponsByRace === 'function' ? await store.listRaceCouponsByRace(race.id).catch(() => []) : [];
  return { status: 200, data: { coupons: rows.map(publicRaceCoupon) } };
}
// POST /api/deactivate-race-coupon { couponId } — apaga un cupón (no se
// borra: los usos que ya tiene quedan registrados).
async function deactivateRaceCoupon(store, user, body) {
  requireUser(user);
  const row = typeof store.getRaceCouponById === 'function' ? await store.getRaceCouponById(Number(body.couponId)) : null;
  if (!row) throw err(404, 'Cupón no encontrado.');
  const race = await store.getRace(Number(row.raceId));
  if (!race || !(user.isOwner || Number(race.organizerId) === user.id)) throw err(403, 'Esa carrera no es tuya.');
  const updated = await store.updateRaceCoupon(row.id, { active: false });
  return { status: 200, data: { coupon: publicRaceCoupon(updated) } };
}
// POST /api/validate-race-coupon { raceId, code } — el corredor
// comprueba su código antes de pagar. No marca nada como usado.
async function validateRaceCoupon(store, user, body, ip) {
  requireUser(user);
  rateLimit('code-validate', (ip || 'local') + '|' + user.id, 30, 3600 * 1000);
  const raceId = Number(body.raceId);
  if (!raceId) throw err(400, 'Falta la carrera del código.');
  const row = await validateRaceCouponRow(store, body.code, raceId, user.id);
  return { status: 200, data: { valid: true, code: row.code, raceId: row.raceId, discountPercent: row.discountPercent, maxUses: row.maxUses != null ? Number(row.maxUses) : null, usesLeft: row.maxUses != null ? Math.max(0, Number(row.maxUses) - Number(row.uses || 0)) : null, expiresAt: row.expiresAt || null } };
}

// POST /api/registration-checkout-status { registrationId | raceId } —
// el atleta (o el dueño) re-consulta Clip; si está pagado, confirma
// y asigna el dorsal. Misma idea que checkout-status de fotos.
async function registrationCheckoutStatus(store, user, body) {
  requireUser(user);
  let reg = null;
  if (body.registrationId) reg = await store.getRegistration(Number(body.registrationId));
  else if (body.raceId) {
    const list = await store.listRegistrationsByUser(user.id);
    reg = list.filter(r => Number(r.raceId) === Number(body.raceId)).sort((a, b) => b.id - a.id)[0] || null;
  }
  if (!reg) return { status: 200, data: { paid: false, status: 'none' } };
  if (reg.userId !== user.id && !(user && user.isOwner)) throw err(403, 'Esa inscripción no es tuya.');
  if (reg.status === 'completed') return { status: 200, data: { paid: true, status: 'completed', bib: reg.bib, registrationId: reg.id } };
  if (reg.status === 'cancelled' || reg.status === 'expired') return { status: 200, data: { paid: false, status: reg.status, registrationId: reg.id } };
  try {
    const r = await refreshRegistrationFromClip(store, reg);
    return { status: 200, data: { paid: r.paid, status: r.reg ? r.reg.status : 'pending', bib: r.reg ? r.reg.bib : null, registrationId: reg.id } };
  } catch (_) {
    return { status: 200, data: { paid: false, status: reg.status, clipError: true, registrationId: reg.id } };
  }
}

// GET /api/my-registrations — mis inscripciones con su carrera.
// Incluye las manuales ligadas por correo (2026-12-09): si el
// organizador te inscribió en persona con tu correo, la inscripción
// aparece en tu cuenta cuando te registras con ese correo.
async function myRegistrations(store, user) {
  requireUser(user);
  const byId = new Map();
  for (const r of await store.listRegistrationsByUser(user.id)) byId.set(r.id, r);
  if (user.email && typeof store.listRegistrationsByEmail === 'function') {
    for (const r of await store.listRegistrationsByEmail(user.email)) byId.set(r.id, r);
  }
  const regs = [...byId.values()].sort((a, b) => b.id - a.id);
  const races = new Map((await store.listRaces()).map(r => [r.id, r]));
  // Resultados (2026-12-09): por carrera, las confirmadas con tiempo
  // para calcular la posición de cada inscripción.
  const confirmedByRace = new Map();
  for (const r of regs) {
    if (!confirmedByRace.has(r.raceId)) {
      const all = await store.listRegistrationsByRace(r.raceId);
      confirmedByRace.set(r.raceId, all.filter(x => x.status === 'completed'));
    }
  }
  return { status: 200, data: { registrations: regs.map(r => ({ ...publicRegistration(r), ...resultInfoFor(r, races.get(r.raceId) || {}, confirmedByRace.get(r.raceId) || []), raceName: (races.get(r.raceId) || {}).name || '', raceDate: (races.get(r.raceId) || {}).eventDate || '', raceLocation: (races.get(r.raceId) || {}).location || '' })) } };
}

// GET /api/organizer-races — carreras del organizador con sus totales.
async function organizerRaces(store, user) {
  requireOrganizer(user);
  // El dueño ve TODAS las carreras en su panel (2026-12-27): también
  // las que creó en nombre de un organizador y las ocultas, para
  // revisarlas y publicarlas. El organizador solo ve las suyas.
  const races = user.isOwner ? await store.listRaces() : await store.listRacesByOrganizer(user.id);
  const orgNames = new Map((await store.listOrganizers().catch(() => [])).map(o => [o.id, displayNameFor(o)]));
  const out = [];
  for (const race of races) {
    const regs = await store.listRegistrationsByRace(race.id);
    const confirmed = regs.filter(r => r.status === 'completed');
    const fee = await latestOnsiteFeePayment(store, race.id);
    out.push({ ...publicRaceRow(race, confirmed.length), organizerName: orgNames.get(race.organizerId) || (Number(race.organizerId) === user.id ? displayNameFor(user) : ''), onsiteFeeZone: race.onsiteFeeZone || null, onsiteFeeAmountMxn: race.onsiteFeeAmountMxn != null ? Number(race.onsiteFeeAmountMxn) : null, onsiteFeeStatus: race.onsiteFeeStatus || 'none', onsiteFeePayment: publicOnsiteFeePayment(fee), ...raceTimingFields(race), registrationsCount: regs.length, ...regTotals(confirmed), pendingPayout: Math.round(confirmed.filter(r => r.payoutId == null && isClipPaidRegistration(r)).reduce((s, r) => s + Number(r.priceMxn || 0), 0) * 100) / 100 });
  }
  return { status: 200, data: { races: out } };
}

// GET /api/race-registrations?raceId= — tabla de inscritos + totales
// del organizador (o del dueño). El neto por pagar es la SUMA de los
// precios de las inscripciones confirmadas sin payout_id.
async function raceRegistrations(store, user, query) {
  requireUser(user);
  const race = await store.getRace(Number(query.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (!(user.isOwner || Number(race.organizerId) === user.id)) throw err(403, 'Esa carrera no es tuya.');
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  const pending = regs.filter(r => r.status === 'pending');
  const t = regTotals(confirmed);
  const pendingRegs = confirmed.filter(r => r.payoutId == null && isClipPaidRegistration(r));
  const c2 = n => Math.round(Number(n || 0) * 100) / 100;
  const fee = await latestOnsiteFeePayment(store, race.id);
  return { status: 200, data: { race: { ...publicRaceRow(race, confirmed.length), onsiteFeeZone: race.onsiteFeeZone || null, onsiteFeeAmountMxn: race.onsiteFeeAmountMxn != null ? Number(race.onsiteFeeAmountMxn) : null, onsiteFeeStatus: race.onsiteFeeStatus || 'none', ...raceTimingFields(race) }, onsiteFeePayment: publicOnsiteFeePayment(fee), registrations: regs.map(publicRegistration), totals: { ...t, pending: pending.length, total: regs.length, pendingPayout: c2(pendingRegs.reduce((s, r) => s + Number(r.priceMxn || 0), 0)), pendingIds: pendingRegs.map(r => r.id), paidOut: c2(confirmed.filter(r => r.payoutId != null && isClipPaidRegistration(r)).reduce((s, r) => s + Number(r.priceMxn || 0), 0)) } } };
}

// GET /api/registration-ticket?registrationId= — boleto QR del corredor.
// Solo inscripciones CONFIRMADAS: el QR es el boleto. Lo ve el atleta
// (por cuenta o por correo ligado), el organizador de la carrera o el
// dueño. El QR se genera en el servidor (api/_lib/qr.js, sin librerías
// externas) y codifica el código "OC-<id>-<hmac>".
async function registrationTicket(store, user, query) {
  requireUser(user);
  const reg = await store.getRegistration(Number(query.registrationId));
  if (!reg) throw err(404, 'Inscripción no encontrada.');
  const race = await store.getRace(reg.raceId).catch(() => null);
  const isOrganizer = race && Number(race.organizerId) === user.id;
  if (!registrationBelongsTo(user, reg) && !isOrganizer) throw err(403, 'Ese boleto no es tuyo.');
  if (reg.status !== 'completed') throw err(400, 'Tu inscripción todavía no está confirmada: el boleto aparece cuando se confirme el pago.');
  const code = ticketCodeFor(reg.id);
  return { status: 200, data: { registrationId: reg.id, raceId: reg.raceId, raceName: race ? race.name : '', raceDate: race ? race.eventDate : '', fullName: reg.fullName, bib: reg.bib, distanceLabel: reg.distanceLabel, code, qrSvg: qrSvg(code) } };
}

// POST /api/kit-deliver { raceId, code?, bib? } — el organizador marca
// el kit como entregado escaneando el QR del boleto (code) o, como
// respaldo, escribiendo el dorsal (bib). Solo el organizador dueño de
// la carrera o el dueño de la página. La validación del QR se hace en
// el servidor con el HMAC: un código inventado no entrega nada.
async function kitDeliver(store, user, body) {
  requireUser(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (!(user.isOwner || Number(race.organizerId) === user.id)) throw err(403, 'Esa carrera no es tuya.');
  const regs = await store.listRegistrationsByRace(race.id);
  let reg = null;
  const code = String(body.code || '').trim();
  if (code) {
    const id = parseTicketCode(code);
    if (id == null) throw err(400, 'Ese código de boleto no es válido. Revísalo y escríbelo de nuevo.');
    reg = regs.find(r => Number(r.id) === id) || null;
    if (!reg) throw err(404, 'Ese boleto no es de esta carrera.');
  } else if (body.bib != null && String(body.bib).trim() !== '') {
    const bib = Number(body.bib);
    if (!Number.isFinite(bib)) throw err(400, 'Escribe el dorsal del corredor.');
    reg = regs.find(r => r.bib != null && Number(r.bib) === bib) || null;
    if (!reg) throw err(404, 'No hay ningún inscrito con el dorsal ' + bib + ' en esta carrera.');
  } else {
    throw err(400, 'Escanea el QR del boleto o escribe el dorsal del corredor.');
  }
  if (reg.status !== 'completed') throw err(400, reg.fullName + ' todavía no tiene su inscripción confirmada: el kit se entrega solo con el pago confirmado.');
  if (reg.kitDeliveredAt) throw err(400, 'El kit de ' + reg.fullName + ' (dorsal ' + reg.bib + ') ya fue entregado el ' + String(reg.kitDeliveredAt).slice(0, 10) + '.');
  const updated = await store.updateRegistration(reg.id, { kitDeliveredAt: new Date().toISOString(), kitDeliveredBy: user.id });
  return { status: 200, data: { ok: true, kitDelivered: true, registration: publicRegistration(updated), kitDeliveredAt: updated ? updated.kitDeliveredAt : null } };
}

// POST /api/registration-manual { raceId, fullName, birthDate, gender,
//   distanceLabel, shirtSize, whatsapp?, emergencyName, emergencyPhone,
//   waiverName, email? } — el organizador agrega a mano a un corredor
//   que se inscribió en persona (efectivo, sin link de Clip). La
//   inscripción nace CONFIRMADA con dorsal asignado y deslinde firmado
//   en físico (el organizador registra quién firmó). El correo es
//   opcional: si el corredor ya tiene cuenta con ese correo, la
//   inscripción se liga a su cuenta; si no, se liga sola cuando se
//   registre con ese correo.
async function createManualRegistration(store, user, body) {
  requireOrganizer(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (Number(race.organizerId) !== user.id && !user.isOwner) throw err(403, 'Esa carrera no es tuya.');
  if (race.status === 'closed') throw err(400, 'La carrera está cerrada: no se pueden agregar corredores a mano.');
  const fullName = String(body.fullName || '').trim();
  const birthDate = String(body.birthDate || '').trim();
  const gender = String(body.gender || '').toUpperCase();
  const distanceLabel = String(body.distanceLabel || '').trim();
  const shirtSize = String(body.shirtSize || '').trim();
  const whatsapp = String(body.whatsapp || '').trim();
  const emergencyName = String(body.emergencyName || '').trim();
  const emergencyPhone = String(body.emergencyPhone || '').trim();
  const waiverName = String(body.waiverName || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const missing = [];
  if (!fullName) missing.push('Nombre completo');
  if (!birthDate) missing.push('Fecha de nacimiento');
  if (!['M', 'F'].includes(gender)) missing.push('Género');
  if (!distanceLabel) missing.push('Distancia');
  if (!shirtSize && Array.isArray(race.shirtSizes) && race.shirtSizes.length) missing.push('Talla de playera');
  if (!emergencyName) missing.push('Nombre del contacto de emergencia');
  if (!emergencyPhone) missing.push('Teléfono del contacto de emergencia');
  if (!waiverName) missing.push('Nombre de quien firmó el deslinde en persona');
  if (missing.length) throw err(400, 'Faltan campos: ' + missing.join(', ') + '.');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw err(400, 'El correo no es válido.');
  const dist = (race.distances || []).find(d => String(d.label).toLowerCase() === distanceLabel.toLowerCase());
  if (!dist) throw err(400, 'Esa distancia no existe en esta carrera.');
  if (Array.isArray(race.shirtSizes) && race.shirtSizes.length && !race.shirtSizes.includes(shirtSize)) throw err(400, 'La talla ' + shirtSize + ' no es válida para esta carrera.');
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  if (race.maxRunners != null && confirmed.length >= Number(race.maxRunners)) throw err(400, 'Ya se llenó el cupo de esta carrera.');
  // Ligar por correo si el corredor ya tiene cuenta.
  let userId = null;
  if (email && typeof store.findUserByEmail === 'function') {
    const existing = await store.findUserByEmail(email).catch(() => null);
    if (existing) userId = existing.id;
  }
  const dup = regs.find(r => r.status === 'completed' && ((userId != null && r.userId != null && Number(r.userId) === Number(userId)) || (email && r.athleteEmail && String(r.athleteEmail).trim().toLowerCase() === email)));
  if (dup) throw err(400, 'Ese corredor ya tiene una inscripción confirmada en esta carrera (dorsal ' + dup.bib + ').');
  const eff = effectiveDistancePrice(dist);
  const category = categoryForDistance(birthDate, gender, race.eventDate, dist);
  const bib = nextBib(race, confirmed);
  const now = new Date().toISOString();
  const reg = await store.createRegistration({ raceId: race.id, userId, fullName, birthDate, gender, distanceLabel: dist.label, priceMxn: eff.price, clipFeeMxn: 0, totalMxn: eff.price, shirtSize, whatsapp, emergencyName, emergencyPhone, category, status: 'completed', bib, paidAt: now, waiverAccepted: true, waiverName, waiverAcceptedAt: now, athleteEmail: email, origin: 'manual' });
  return { status: 201, data: { registration: publicRegistration(reg) } };
}


// ---- Importar inscritos con dorsal ya asignado (2026-12-17, Orlan) ----
// Para listas que ya existen en papel (ej. CICE: dorsales físicos ya
// pegados e inscritos en el cronometraje QR). CSV pegado por el
// organizador: dorsal,nombre,sexo,categoria (encabezado opcional).
// Sexo acepta F/M/V/Femenil/Varonil. NO exige fecha de nacimiento,
// talla, contacto ni deslinde (quedan vacíos / deslinde en "Falta");
// precio $0 para no inventar cobro ni pago al organizador. Valida
// TODO antes de insertar: dorsal duplicado dentro del CSV o contra
// un inscrito distinto ya existente aborta sin cargar nada. Si el
// mismo dorsal+nombre ya está cargado, se salta (reintento seguro).
function parseRegistrationsCsv(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const rows = []; const errors = [];
  for (let i = 0; i < lines.length; i++) {
    // CSV simple con comillas opcionales por campo.
    const parts = [];
    let cur = '', inQ = false;
    for (const ch of lines[i]) {
      if (ch === '"') { inQ = !inQ; continue; }
      if ((ch === ',' || ch === ';') && !inQ) { parts.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    parts.push(cur.trim());
    if (i === 0 && !/^\d+$/.test(parts[0] || '')) continue; // encabezado
    if (parts.length < 4) { errors.push('línea ' + (i + 1) + ': escribe dorsal,nombre,sexo,categoria'); continue; }
    const bib = Number(parts[0]);
    const fullName = String(parts[1] || '').trim().slice(0, 120);
    const sexRaw = String(parts[2] || '').trim().toUpperCase();
    const gender = ['F', 'FEMENIL', 'FEMENINO'].includes(sexRaw) ? 'F' : ['M', 'V', 'VARONIL', 'MASCULINO'].includes(sexRaw) ? 'M' : '';
    const category = String(parts.slice(3).join(',') || '').trim().slice(0, 60);
    if (!Number.isInteger(bib) || bib < 1 || bib > 99999) { errors.push('línea ' + (i + 1) + ': dorsal no válido'); continue; }
    if (!fullName) { errors.push('línea ' + (i + 1) + ': falta el nombre'); continue; }
    if (!gender) { errors.push('línea ' + (i + 1) + ': sexo no válido (usa F o V)'); continue; }
    if (!category) { errors.push('línea ' + (i + 1) + ': falta la categoría'); continue; }
    rows.push({ bib, fullName, gender, category });
  }
  return { rows, errors };
}
async function importRegistrations(store, user, body) {
  requireOrganizer(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (Number(race.organizerId) !== user.id && !user.isOwner) throw err(403, 'Esa carrera no es tuya.');
  if (race.status === 'closed') throw err(400, 'La carrera está cerrada: no se pueden importar inscritos.');
  const distLabel = String(body.distanceLabel || '').trim();
  const dist = distLabel
    ? (race.distances || []).find(d => String(d.label).toLowerCase() === distLabel.toLowerCase())
    : (race.distances || [])[0];
  if (!dist) throw err(400, 'Esa distancia no existe en esta carrera.');
  const { rows, errors } = parseRegistrationsCsv(body.csv);
  if (errors.length) throw err(400, 'No se cargó nada. Revisa el CSV: ' + errors.join('; ') + '.');
  if (!rows.length) throw err(400, 'Pega la lista en formato dorsal,nombre,sexo,categoria.');
  if (rows.length > 2000) throw err(400, 'Máximo 2,000 inscritos por importación.');
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.bib)) throw err(400, 'No se cargó nada: el dorsal ' + r.bib + ' viene repetido en la lista.');
    seen.add(r.bib);
  }
  const regs = await store.listRegistrationsByRace(race.id);
  const byBib = new Map(regs.filter(r => r.bib != null).map(r => [Number(r.bib), r]));
  const norm = s => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');
  const toCreate = []; let skipped = 0;
  for (const r of rows) {
    const existing = byBib.get(r.bib);
    if (existing) {
      if (norm(existing.fullName) === norm(r.fullName)) { skipped++; continue; }
      throw err(400, 'No se cargó nada: el dorsal ' + r.bib + ' ya es de ' + existing.fullName + ' en esta carrera.');
    }
    toCreate.push(r);
  }
  const confirmed = regs.filter(r => r.status === 'completed');
  if (race.maxRunners != null && confirmed.length + toCreate.length > Number(race.maxRunners)) throw err(400, 'No se cargó nada: la lista rebasa el cupo de la carrera.');
  const now = new Date().toISOString();
  const created = [];
  for (const r of toCreate) {
    created.push(await store.createRegistration({ raceId: race.id, userId: null, fullName: r.fullName, birthDate: null, gender: r.gender, distanceLabel: dist.label, priceMxn: 0, clipFeeMxn: 0, totalMxn: 0, shirtSize: '', whatsapp: '', emergencyName: '', emergencyPhone: '', category: r.category, status: 'completed', bib: r.bib, paidAt: now, waiverAccepted: false, waiverName: '', waiverAcceptedAt: null, athleteEmail: '', origin: 'manual' }));
  }
  return { status: 201, data: { ok: true, imported: created.length, skipped, total: regs.length + created.length, registrations: created.map(publicRegistration) } };
}

// POST /api/onsite-sale { raceId, fullName, birthDate, gender,
//   distanceLabel, shirtSize, whatsapp?, emergencyName, emergencyPhone,
//   waiverName, email?, couponCode?, paymentMethod: 'cash'|'card',
//   deliverKit? } — VENTA EN SITIO (2026-12-09, Orlan): el organizador
//   vende inscripciones en la mesa de registro el día de la carrera.
//   Solo si la carrera tiene la venta en sitio PRENDIDA (interruptor
//   por carrera, apagado por defecto). El estado de la carrera NO la
//   bloquea: el día del evento la inscripción en línea ya suele estar
//   cerrada y la mesa sigue vendiendo; el candado es el interruptor.
//   Efectivo: nace CONFIRMADA con dorsal (como el registro manual).
//   Tarjeta: se genera el link de Clip en el momento y queda pendiente
//   hasta que se confirme (como en línea: el webhook la confirma, le
//   asigna el dorsal y canjea el cupón). Con deliverKit y pago en
//   efectivo, el kit queda entregado ahí mismo. Solo el organizador
//   dueño de la carrera.
async function createOnsiteSale(store, user, body) {
  requireOrganizer(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (Number(race.organizerId) !== user.id && !user.isOwner) throw err(403, 'Esa carrera no es tuya.');
  if (!race.onsiteSale) throw err(400, 'La venta en sitio no está activada para esta carrera. Actívala en Editar carrera.');
  // Cuota de venta en sitio (2026-12-09): sin la cuota pagada, la
  // venta en sitio no funciona aunque el interruptor esté prendido.
  if (race.onsiteFeeStatus !== 'paid') throw err(400, 'La cuota de venta en sitio aún no está pagada para esta carrera. Paga la cuota con Clip (o pídele a Orlan que la marque pagada) para poder vender en sitio.');
  const fullName = String(body.fullName || '').trim();
  const birthDate = String(body.birthDate || '').trim();
  const gender = String(body.gender || '').toUpperCase();
  const distanceLabel = String(body.distanceLabel || '').trim();
  const shirtSize = String(body.shirtSize || '').trim();
  const whatsapp = String(body.whatsapp || '').trim();
  const emergencyName = String(body.emergencyName || '').trim();
  const emergencyPhone = String(body.emergencyPhone || '').trim();
  const waiverName = String(body.waiverName || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const paymentMethod = String(body.paymentMethod || '').trim().toLowerCase();
  const missing = [];
  if (!fullName) missing.push('Nombre completo');
  if (!birthDate) missing.push('Fecha de nacimiento');
  if (!['M', 'F'].includes(gender)) missing.push('Género');
  if (!distanceLabel) missing.push('Distancia');
  if (!shirtSize && Array.isArray(race.shirtSizes) && race.shirtSizes.length) missing.push('Talla de playera');
  if (!emergencyName) missing.push('Nombre del contacto de emergencia');
  if (!emergencyPhone) missing.push('Teléfono del contacto de emergencia');
  if (!waiverName) missing.push('Nombre de quien firmó el deslinde en persona');
  if (paymentMethod !== 'cash' && paymentMethod !== 'card') missing.push('Forma de pago (efectivo o tarjeta)');
  if (missing.length) throw err(400, 'Faltan campos: ' + missing.join(', ') + '.');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw err(400, 'El correo no es válido.');
  const dist = (race.distances || []).find(d => String(d.label).toLowerCase() === distanceLabel.toLowerCase());
  if (!dist) throw err(400, 'Esa distancia no existe en esta carrera.');
  if (Array.isArray(race.shirtSizes) && race.shirtSizes.length && !race.shirtSizes.includes(shirtSize)) throw err(400, 'La talla ' + shirtSize + ' no es válida para esta carrera.');
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  // Cupo: confirmados + pendientes con link vigente (7 días, lo que vive
  // el link de Clip), igual que en línea.
  const holding = regs.filter(r => r.status === 'pending' && r.createdAt && (Date.now() - new Date(r.createdAt).getTime()) < 7 * 24 * 3600 * 1000).length;
  if (race.maxRunners != null && confirmed.length + holding >= Number(race.maxRunners)) throw err(400, 'Ya se llenó el cupo de esta carrera.');
  // Ligar por correo si el corredor ya tiene cuenta (como el manual).
  let userId = null;
  if (email && typeof store.findUserByEmail === 'function') {
    const existing = await store.findUserByEmail(email).catch(() => null);
    if (existing) userId = existing.id;
  }
  const dup = regs.find(r => r.status === 'completed' && ((userId != null && r.userId != null && Number(r.userId) === Number(userId)) || (email && r.athleteEmail && String(r.athleteEmail).trim().toLowerCase() === email)));
  if (dup) throw err(400, 'Ese corredor ya tiene una inscripción confirmada en esta carrera (dorsal ' + dup.bib + ').');
  // Cupón (si viene): se valida en el servidor y el descuento va ANTES
  // del gross-up de Clip, igual que en línea. Sin cuenta de atleta no
  // se revisa "ya lo usó esta cuenta"; el tope de usos sí aplica.
  let couponRow = null;
  const rawCoupon = String(body.couponCode || '').trim();
  if (rawCoupon) couponRow = await validateRaceCouponRow(store, rawCoupon, race.id, null);
  const eff = effectiveDistancePrice(dist);
  const discountedPrice = couponRow
    ? Math.round(Number(eff.price) * (1 - Number(couponRow.discountPercent) / 100) * 100) / 100
    : eff.price;
  const category = categoryForDistance(birthDate, gender, race.eventDate, dist);
  const now = new Date().toISOString();
  const base = publicBase();
  if (paymentMethod === 'cash') {
    const bib = nextBib(race, confirmed);
    const reg = await store.createRegistration({ raceId: race.id, userId, fullName, birthDate, gender, distanceLabel: dist.label, priceMxn: discountedPrice, clipFeeMxn: 0, totalMxn: discountedPrice, shirtSize, whatsapp, emergencyName, emergencyPhone, category, status: 'completed', bib, paidAt: now, waiverAccepted: true, waiverName, waiverAcceptedAt: now, athleteEmail: email, origin: 'onsite', raceCouponId: couponRow ? couponRow.id : null, couponCode: couponRow ? couponRow.code : '' });
    // Cupón: en efectivo se canjea al momento (el pago ya entró).
    if (couponRow) {
      try { if (typeof store.redeemRaceCoupon === 'function') await store.redeemRaceCoupon(Number(couponRow.id), userId, reg.id); } catch (e) { console.error('[cupones] no se pudo canjear el cupón de la venta en sitio ' + reg.id + ': ' + (e.message || e)); }
    }
    let finalReg = reg;
    if (body.deliverKit === true) {
      // El kit se entrega ahí mismo en la mesa. El alta de la
      // inscripción en Supabase no guarda el kit (solo el update), así
      // que siempre se marca en un segundo paso.
      try { finalReg = await store.updateRegistration(reg.id, { kitDeliveredAt: now, kitDeliveredBy: user.id }) || reg; } catch (e) { console.error('[venta en sitio] no se pudo marcar el kit entregado ' + reg.id + ': ' + (e.message || e)); }
    }
    return { status: 201, data: { registration: publicRegistration(finalReg), paymentMethod: 'cash' } };
  }
  // Tarjeta: link de Clip en el momento; queda pendiente hasta que se
  // confirme (el webhook la confirma y le asigna el dorsal, como en
  // línea; el cupón se canjea solo al confirmarse).
  const b = grossUpRegTotal(discountedPrice);
  const ref = ('OC-R' + race.id + '-POS-' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex')).slice(0, 36);
  let link;
  try {
    link = await createClipLink({
      amount: b.total,
      currency: 'MXN',
      purchase_description: ('Inscripción ' + race.name + ' - ' + dist.label + ' (venta en sitio, OnlyClick)').slice(0, 255),
      redirection_url: { success: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&race=1', error: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&race=1', default: base + '/api/checkout-return?ref=' + encodeURIComponent(ref) + '&race=1' },
      metadata: { external_reference: ref, customer_info: { name: fullName, email: email || '', phone: whatsapp } },
      webhook_url: webhookUrl(),
      override_settings: { locale: 'es-MX', tip_enabled: false },
    });
  } catch (_) {
    throw err(502, 'No se pudo generar el link de pago de Clip. Inténtalo de nuevo.');
  }
  if (!link || !link.payment_request_url) throw err(502, 'No se pudo generar el link de pago de Clip. Inténtalo de nuevo.');
  const reg = await store.createRegistration({ raceId: race.id, userId, fullName, birthDate, gender, distanceLabel: dist.label, priceMxn: b.price, clipFeeMxn: b.clipFee, totalMxn: b.total, shirtSize, whatsapp, emergencyName, emergencyPhone, category, status: 'pending', clipPaymentRequestId: link.payment_request_id, paymentUrl: link.payment_request_url, externalReference: ref, waiverAccepted: true, waiverName, waiverAcceptedAt: now, athleteEmail: email, origin: 'onsite', raceCouponId: couponRow ? couponRow.id : null, couponCode: couponRow ? couponRow.code : '' });
  return { status: 201, data: { registrationId: reg.id, checkoutUrl: link.payment_request_url, price: b.price, clipFee: b.clipFee, total: b.total, distanceLabel: dist.label, earlyActive: eff.earlyActive, couponCode: couponRow ? couponRow.code : null, couponDiscountPercent: couponRow ? Number(couponRow.discountPercent) : 0, paymentMethod: 'card' } };
}

// POST /api/organizer-payout-request { raceId } — el organizador pide
// su pago cuando quiera (a pedido, sin regla de 72 h). Las inscripciones
// se marcan con el payout para que no se paguen dos veces.
async function requestOrganizerPayout(store, user, body) {
  requireOrganizer(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (Number(race.organizerId) !== user.id) throw err(403, 'Esa carrera no es tuya.');
  const regs = (await store.listRegistrationsByRace(race.id)).filter(r => r.payoutId == null && isClipPaidRegistration(r));
  const c2 = n => Math.round(Number(n || 0) * 100) / 100;
  const net = c2(regs.reduce((s, r) => s + Number(r.priceMxn || 0), 0));
  if (!regs.length || net <= 0) throw err(400, 'No hay inscripciones pagadas pendientes de cobrar en esta carrera.');
  const clipFees = c2(regs.reduce((s, r) => s + Number(r.clipFeeMxn || 0), 0));
  const payout = await store.createOrganizerPayout({ organizerId: user.id, raceId: race.id, amountMxn: net, clipFeeMxn: clipFees, registrationsCount: regs.length, status: 'pending' });
  const settled = await store.markRegistrationsPayout(regs.map(r => r.id), payout.id);
  await notifyOwner(store, 'Organizador pidió su pago de inscripciones: ' + displayNameFor(user), displayNameFor(user) + ' pidió $' + net.toFixed(2) + ' MXN de ' + regs.length + ' inscripción(es) de "' + race.name + '". Revísalo en tu panel (Fotógrafos → Organizadores).');
  return { status: 201, data: { payout: { id: payout.id, organizerId: payout.organizerId, raceId: payout.raceId, amountMxn: payout.amountMxn, clipFeeMxn: payout.clipFeeMxn, registrationsCount: payout.registrationsCount, status: payout.status, createdAt: payout.createdAt }, registrationsSettled: settled } };
}

// GET /api/organizer-payouts — historial de pagos del organizador.
async function organizerPayouts(store, user) {
  requireOrganizer(user);
  const payouts = await store.listOrganizerPayoutsByOrganizer(user.id);
  const races = new Map((await store.listRacesByOrganizer(user.id)).map(r => [r.id, r.name || '']));
  return { status: 200, data: { payouts: payouts.map(p => ({ id: p.id, raceId: p.raceId, raceName: races.get(p.raceId) || '', amountMxn: p.amountMxn, clipFeeMxn: p.clipFeeMxn, registrationsCount: p.registrationsCount, status: p.status, receiptPath: p.receiptPath || '', createdAt: p.createdAt, paidAt: p.paidAt })) } };
}

// POST /api/set-organizer-whatsapp { userId, whatsapp } — solo el
// dueño: guarda o corrige el WhatsApp de un organizador (10 dígitos).
// Lo usa el botón "Compartir por WhatsApp" del comprobante para abrir
// directo el chat con ese organizador.
async function setOrganizerWhatsapp(store, user, body) {
  requireOwner(user);
  const target = await store.findUserById(Number(body.userId));
  if (!target) throw err(404, 'Cuenta no encontrada.');
  if (target.role !== 'organizer') throw err(400, 'Esa cuenta no es de organizador.');
  const whatsapp = String(body.whatsapp || '').replace(/\D/g, '');
  if (whatsapp.length !== 10) throw err(400, 'El WhatsApp debe tener 10 dígitos.');
  const updated = await store.updateUser(target.id, { whatsapp });
  return { status: 200, data: { whatsapp: updated ? (updated.whatsapp || '') : whatsapp } };
}

// GET /api/organizer-payout-requests — solo el dueño: solicitudes de
// pago de organizadores pendientes.
async function listOrganizerPayoutRequests(store, user) {
  requireOwner(user);
  const [payouts, organizers, races] = await Promise.all([store.listOrganizerPayouts(), store.listOrganizers(), store.listRaces()]);
  const names = new Map(organizers.map(o => [o.id, displayNameFor(o)]));
  const raceNames = new Map(races.map(r => [r.id, r.name || '']));
  const clabes = new Map(organizers.map(o => [o.id, o.payoutClabe || '']));
  const banks = new Map(organizers.map(o => [o.id, o.payoutBank || '']));
  const holders = new Map(organizers.map(o => [o.id, o.payoutHolder || '']));
  const whatsapps = new Map(organizers.map(o => [o.id, o.whatsapp || '']));
  return { status: 200, data: { requests: payouts.map(p => ({ id: p.id, organizerId: p.organizerId, organizerName: names.get(p.organizerId) || '', raceId: p.raceId, raceName: raceNames.get(p.raceId) || '', amountMxn: p.amountMxn, clipFeeMxn: p.clipFeeMxn, registrationsCount: p.registrationsCount, status: p.status, receiptPath: p.receiptPath || '', createdAt: p.createdAt, paidAt: p.paidAt, payoutClabe: clabes.get(p.organizerId) || '', payoutBank: banks.get(p.organizerId) || '', payoutHolder: holders.get(p.organizerId) || '', organizerWhatsapp: whatsapps.get(p.organizerId) || '' })) } };
}

// POST /api/organizer-payout-mark-paid { payoutId } — solo el dueño:
// marca pagado después de transferir a la CLABE del organizador, y le
// avisa por correo y campanita con el desglose (mismo patrón que los
// pagos a fotógrafos; la CLABE solo se muestra por sus últimos 4).
async function markOrganizerPayoutPaid(store, user, body) {
  requireOwner(user);
  const payout = await store.getOrganizerPayout(Number(body.payoutId));
  if (!payout) throw err(404, 'Solicitud de pago no encontrada.');
  if (payout.status !== 'pending') throw err(400, 'Esa solicitud ya fue pagada o cancelada.');
  const org = await store.findUserById(payout.organizerId);
  if (!org) throw err(404, 'Organizador no encontrado.');
  const now = new Date().toISOString();
  const updated = await store.updateOrganizerPayout(payout.id, { status: 'paid', paidAt: now });
  try {
    const digits = String(org.payoutClabe || '').replace(/\D/g, '');
    const clabeTxt = digits.length >= 4 ? 'a tu CLABE terminada en ****' + digits.slice(-4) : 'a tu CLABE';
    const race = await store.getRace(payout.raceId).catch(() => null);
    const text = 'Recibiste pago de OnlyClick\n\nHola ' + displayNameFor(org) + ',\n\nOnlyClick te depositó $' + Number(payout.amountMxn).toFixed(2) + ' MXN ' + clabeTxt + '.\n\nDesglose de este pago:\n• Carrera: ' + (race ? race.name : '') + '\n• Inscripciones pagadas: ' + payout.registrationsCount + '\n• Comisión Clip (4.06%, la pagaron los atletas): $' + Number(payout.clipFeeMxn).toFixed(2) + ' MXN\n• Comisión OnlyClick: $0.00 MXN\n• Te depositamos: $' + Number(payout.amountMxn).toFixed(2) + ' MXN\n\nFecha del pago: ' + now.slice(0, 10) + '\n\nPuedes verlo en tu panel de organizador.';
    await Promise.race([sendEmail({ to: org.email, subject: '¡Te pagamos en OnlyClick! $' + Number(payout.amountMxn).toFixed(2) + ' MXN', text }), new Promise(r => setTimeout(r, 4000))]);
    await store.createAnnouncement({ title: '¡Tu pago de inscripciones llegó!', body: 'OnlyClick te depositó $' + Number(payout.amountMxn).toFixed(2) + ' MXN por ' + payout.registrationsCount + ' inscripción(es)' + (race ? ' de ' + race.name : '') + '.', userId: org.id, audience: 'organizers', createdBy: null });
  } catch (e) { console.error('aviso de pago a organizador falló:', e && e.message); }
  return { status: 200, data: { payout: { id: updated.id, organizerId: updated.organizerId, raceId: updated.raceId, amountMxn: updated.amountMxn, clipFeeMxn: updated.clipFeeMxn, registrationsCount: updated.registrationsCount, status: updated.status, receiptPath: updated.receiptPath || '', paidAt: updated.paidAt } } };
}

// POST /api/organizer-payout-receipt-upload { payoutId, dataBase64,
// mimeType } — solo el dueño: sube la captura de la transferencia con
// la que pagó al organizador (mismo patrón que la portada de carrera:
// base64 JPEG, máximo 10 MB). Se puede adjuntar al marcar pagado o
// después, si ya estaba pagado sin comprobante. Si ya había comprobante,
// lo reemplaza y borra el archivo anterior.
async function uploadOrganizerPayoutReceipt(store, user, body) {
  requireOwner(user);
  const payout = await store.getOrganizerPayout(Number(body.payoutId));
  if (!payout) throw err(404, 'Solicitud de pago no encontrada.');
  const dataBase64 = String(body.dataBase64 || '');
  if (!dataBase64) throw err(400, 'No llegó ninguna foto.');
  const fileBuffer = Buffer.from(dataBase64, 'base64');
  if (fileBuffer.length === 0 || fileBuffer.length > 10 * 1024 * 1024) throw err(400, 'La foto está vacía o pesa más de 10 MB.');
  const mimeType = String(body.mimeType || 'image/jpeg');
  if (!mimeType.startsWith('image/')) throw err(400, 'El archivo no es una imagen.');
  const receiptPath = await store.setOrganizerPayoutReceipt(payout.id, { fileBuffer, mimeType });
  return { status: 200, data: { ok: true, receiptPath } };
}

// Devuelve los bytes del comprobante de un pago a organizador. NO es
// público como la portada: solo el dueño de la página o el organizador
// dueño de ese pago; cualquier otro recibe 403. La captura puede
// mostrar CLABE y cuentas del banco, por eso nunca se sirve sin sesión
// ni se cachea en el edge (no-store en server.js).
async function organizerPayoutReceiptFile(store, user, payoutId) {
  requireUser(user);
  const payout = await store.getOrganizerPayout(Number(payoutId));
  if (!payout) throw err(404, 'Solicitud de pago no encontrada.');
  if (!user.isOwner && Number(payout.organizerId) !== user.id) throw err(403, 'Ese comprobante no es tuyo.');
  const receipt = await store.getOrganizerPayoutReceipt(payout.id);
  if (!receipt) throw err(404, 'Este pago todavía no tiene comprobante.');
  return { status: 200, file: { bytes: receipt.bytes, mimeType: receipt.mimeType, filename: `onlyclick-comprobante-pago-${payout.id}.jpg`, inline: true, cacheable: false } };
}

// GET /api/list-organizers — solo el dueño: cuentas de organizador
// (aprobadas y pendientes) para aprobarlas o rechazarlas.
async function listOrganizers(store, user) {
  requireOwner(user);
  const [organizers, races] = await Promise.all([store.listOrganizers(), store.listRaces()]);
  const rows = organizers.map(o => ({ id: o.id, name: o.name, email: o.email, approved: o.approved !== false, payoutClabe: o.payoutClabe || '', payoutBank: o.payoutBank || '', payoutHolder: o.payoutHolder || '', whatsapp: o.whatsapp || '', raceCount: races.filter(r => Number(r.organizerId) === o.id).length }));
  return { status: 200, data: { organizers: rows } };
}

// GET /api/count-users — solo el dueño: total de cuentas registradas
// con desglose por rol, para el panel (Gestión). Conteos exactos del
// store, no estimaciones ni IDs máximos.
async function countUsers(store, user) {
  requireOwner(user);
  const counts = await store.countUsersByRole();
  return { status: 200, data: counts };
}

// POST /api/approve-organizer { userId, approve } — solo el dueño.
async function approveOrganizer(store, user, body) {
  requireOwner(user);
  const target = await store.findUserById(Number(body.userId));
  if (!target) throw err(404, 'Cuenta no encontrada.');
  if (target.role !== 'organizer') throw err(400, 'Esa cuenta no es de organizador.');
  const updated = await store.updateUser(target.id, { approved: body.approve !== false });
  return { status: 200, data: { organizer: { id: updated.id, name: updated.name, email: updated.email, approved: updated.approved !== false } } };
}

// Confirma una inscripción pagada y le asigna el dorsal en orden de
// pago (el mayor de los confirmados + 1, o el dorsal inicial). Idem-
// potente: si ya está completada, no reasigna dorsal ni vuelve a avisar.
// ---- Resultados y certificados (2026-12-09, Orlan) ----
// Solo el organizador dueño de la carrera o el dueño de la página
// cargan, editan y publican resultados.
async function raceResultOwner(store, user, raceId) {
  const race = await store.getRace(Number(raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (!(user.isOwner || Number(race.organizerId) === user.id)) throw err(403, 'Esa carrera no es tuya.');
  return race;
}

// POST /api/race-result-set { raceId, registrationId?, bib?, finishTime }
// — el organizador captura el tiempo final de UN corredor (por id o por
// dorsal). finishTime vacío borra el tiempo. Solo inscripciones
// confirmadas. El tiempo se acepta como HH:MM:SS o MM:SS.
async function setRaceResult(store, user, body) {
  requireUser(user);
  const race = await raceResultOwner(store, user, body.raceId);
  const regs = await store.listRegistrationsByRace(race.id);
  let reg = null;
  if (body.registrationId != null && String(body.registrationId).trim() !== '') {
    reg = regs.find(r => Number(r.id) === Number(body.registrationId)) || null;
    if (!reg) throw err(404, 'Esa inscripción no es de esta carrera.');
  } else if (body.bib != null && String(body.bib).trim() !== '') {
    const bib = Number(body.bib);
    if (!Number.isFinite(bib)) throw err(400, 'Escribe el dorsal del corredor.');
    reg = regs.find(r => r.bib != null && Number(r.bib) === bib) || null;
    if (!reg) throw err(404, 'No hay ningún inscrito con el dorsal ' + bib + ' en esta carrera.');
  } else {
    throw err(400, 'Falta el corredor: manda su inscripción o su dorsal.');
  }
  if (reg.status !== 'completed') throw err(400, reg.fullName + ' todavía no tiene su inscripción confirmada: los tiempos son solo para corredores confirmados.');
  const raw = String(body.finishTime == null ? '' : body.finishTime).trim();
  let ms = null;
  if (raw !== '') {
    ms = parseFinishTime(raw);
    if (ms == null) throw err(400, 'El tiempo no es válido. Escríbelo como HH:MM:SS (ej. 01:23:45) o MM:SS (ej. 58:20).');
  }
  const updated = await store.updateRegistration(reg.id, { finishTimeMs: ms });
  const confirmed = (await store.listRegistrationsByRace(race.id)).filter(r => r.status === 'completed');
  return { status: 200, data: { ok: true, registration: { ...publicRegistration(updated), ...resultInfoFor(updated, race, confirmed) } } };
}

// POST /api/race-results-import { raceId, csv } — el organizador pega o
// sube un CSV "dorsal,tiempo" (una línea por corredor). Las líneas con
// dorsal o tiempo inválido se reportan en errors y NO rompen las demás.
async function importRaceResults(store, user, body) {
  requireUser(user);
  const race = await raceResultOwner(store, user, body.raceId);
  const { rows, errors } = parseResultsCsv(body.csv || '');
  const regs = await store.listRegistrationsByRace(race.id);
  const byBib = new Map(regs.filter(r => r.bib != null).map(r => [Number(r.bib), r]));
  let imported = 0;
  for (const row of rows) {
    const bib = Number(row.bib);
    if (!Number.isFinite(bib) || !byBib.has(bib)) { errors.push({ line: row.line, bib: row.bib, reason: 'dorsal no encontrado en esta carrera' }); continue; }
    const reg = byBib.get(bib);
    if (reg.status !== 'completed') { errors.push({ line: row.line, bib: row.bib, reason: 'la inscripción todavía no está confirmada' }); continue; }
    const ms = parseFinishTime(row.time);
    if (ms == null) { errors.push({ line: row.line, bib: row.bib, reason: 'tiempo no válido: usa HH:MM:SS o MM:SS' }); continue; }
    await store.updateRegistration(reg.id, { finishTimeMs: ms });
    imported++;
  }
  return { status: 200, data: { ok: true, imported, errors, total: rows.length } };
}

// POST /api/race-results-publish { raceId, published } — el organizador
// decide cuándo se ven los resultados en la página de la carrera.
async function publishRaceResults(store, user, body) {
  requireUser(user);
  const race = await raceResultOwner(store, user, body.raceId);
  const updated = await store.updateRace(race.id, { resultsPublished: body.published !== false });
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  return { status: 200, data: { ok: true, published: !!updated.resultsPublished, race: publicRaceRow(updated, confirmed.length) } };
}

// GET /api/race-results?raceId= — tabla pública de resultados (posición,
// nombre, dorsal, distancia/categoría, tiempo), ordenada por tiempo
// dentro de cada distancia. Sin publicar, solo el organizador dueño o
// el dueño de la página la ven; los demás reciben published:false sin filas.
async function getRaceResults(store, user, query) {
  const race = await store.getRace(Number(query.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  const published = !!race.resultsPublished && !raceIsHidden(race);
  const canSee = !!(user && (user.isOwner || Number(race.organizerId) === user.id));
  if (!published && !canSee) return { status: 200, data: { raceId: race.id, raceName: race.name, eventDate: race.eventDate, published: false, results: [] } };
  const regs = await store.listRegistrationsByRace(race.id);
  const confirmed = regs.filter(r => r.status === 'completed');
  return { status: 200, data: { raceId: race.id, raceName: race.name, eventDate: race.eventDate, published, results: computeResults(race, confirmed) } };
}

// GET /api/registration-certificate?registrationId= — datos del
// certificado del corredor (el certificado se dibuja en el navegador
// con canvas). Lo ve el dueño de la inscripción, el organizador de la
// carrera o el dueño de la página. Sin tiempo registrado → 400. Sin
// publicar, solo el organizador o el dueño lo ven.
async function registrationCertificate(store, user, query) {
  requireUser(user);
  const reg = await store.getRegistration(Number(query.registrationId));
  if (!reg) throw err(404, 'Inscripción no encontrada.');
  const race = await store.getRace(reg.raceId).catch(() => null);
  const isOrganizer = race && Number(race.organizerId) === user.id;
  if (!registrationBelongsTo(user, reg) && !isOrganizer) throw err(403, 'Ese certificado no es tuyo.');
  if (reg.status !== 'completed') throw err(400, 'Tu inscripción todavía no está confirmada: el certificado aparece cuando se confirme el pago.');
  const regs = await store.listRegistrationsByRace(reg.raceId);
  const confirmed = regs.filter(r => r.status === 'completed');
  const info = resultInfoFor(reg, race || {}, confirmed);
  if (info.finishTimeMs == null) throw err(400, 'Todavía no tienes tiempo registrado en esta carrera.');
  if (!info.resultsPublished && !isOrganizer && !user.isOwner) throw err(403, 'Los resultados de esta carrera aún no se publican.');
  return { status: 200, data: { registrationId: reg.id, fullName: reg.fullName, bib: reg.bib, raceName: race ? race.name : '', raceDate: race ? race.eventDate : '', raceLocation: race ? race.location : '', distanceLabel: reg.distanceLabel, category: reg.category || '', finishTimeMs: info.finishTimeMs, finishTime: info.finishTime, position: info.position, positionScope: info.positionScope, resultsPublished: info.resultsPublished } };
}

// ---- Cronometraje QR privado (2026-12-10, Orlan) ----
// Evento PRIVADO de prueba: no es una carrera de inscripción, no
// sale en el calendario público, no tiene inscripción ni pagos. Solo
// el dueño (Orlan) lo crea y lo administra. Los QR de las calcomanías
// codifican "OC-T-<dorsal>" (ej. OC-T-123); el escaneo en la meta
// registra la hora y calcula el tiempo de llegada restando la hora de
// inicio del evento. UN solo escaneo por dorsal.
function parseTimingCode(code) {
  const m = /^OC-T-(\d+)$/i.exec(String(code || '').trim());
  if (!m) return null;
  const bib = Number(m[1]);
  if (!Number.isFinite(bib) || bib < 1 || bib > 99999) return null;
  return bib;
}
// Salida escalonada (2026-12-19): la categoría Discapacidad sale
// primero y la general 2-3 minutos después. La categoría se detecta
// por texto, sin importar mayúsculas ni acentos ("Discapacidad",
// "discapacidad", "DISCAPACIDAD" valen igual).
function isDisabilityCategory(category) {
  const norm = String(category || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return norm.indexOf('discapacidad') !== -1;
}
function publicTimingEvent(ev) {
  return ev ? { id: ev.id, ownerId: ev.ownerId, name: ev.name, eventDate: ev.eventDate || '', startAt: ev.startAt || null, startedAt: ev.startedAt || null, disabilityStartedAt: ev.disabilityStartedAt || null, location: ev.location || '', distance: ev.distance || '', organizer: ev.organizer || '', categories: Array.isArray(ev.categories) ? ev.categories.slice() : [], finishedAt: ev.finishedAt || null, publicLookup: !!ev.publicLookup, createdAt: ev.createdAt } : null;
}
function publicTimingRunner(r) {
  return r ? { id: r.id, eventId: r.eventId, bib: Number(r.bib), name: r.name || '', gender: r.gender || '', age: r.age != null ? Number(r.age) : null, category: r.category || '', phone: r.phone || '', createdAt: r.createdAt } : null;
}
function publicTimingScan(s) {
  return s ? { id: s.id, eventId: s.eventId, runnerId: s.runnerId != null ? Number(s.runnerId) : null, bib: Number(s.bib), finishTimeMs: s.finishTimeMs != null ? Number(s.finishTimeMs) : null, finishTime: s.finishTimeMs != null ? formatFinishTime(Number(s.finishTimeMs)) : '', scannedAt: s.scannedAt || null } : null;
}
// Posiciones por tiempo: ordena los escaneos por tiempo de llegada
// (desempate por hora de escaneo, luego por id). Sin hora de inicio
// el tiempo es null y esos escaneos quedan al final, sin lugar.
// - position: lugar general mezclado por tiempo.
// - genderPosition: lugar dentro de su rama (V/F). Los 3 primeros
//   de cada rama son ganadores generales (generalWinner) y NO
//   cuentan para categoría: el 4º de cada rama empieza el conteo
//   de su categoría (regla de premiación confirmada por Orlan
//   2026-12-11). Aplica parejo, incluidas Discapacidad y CICE.
// - categoryPosition: lugar dentro de su categoría (ej. 15-19),
//   ya sin los ganadores generales.
// - categoryGenderPosition: lugar dentro de su categoría Y rama
//   (F/V), también sin los ganadores generales: así se dan las
//   medallas (3 primeros de cada categoría y rama, flyer oficial).
//   Sin categoría o sin sexo, esos lugares son null; sin sexo no
//   se entra al top 3 de rama y la categoría se cuenta normal.
// - shirt: los primeros 100 en cruzar la meta llevan camiseta
//   (beneficio del flyer).
// - DNF (decisión de Orlan 2026-12-11): solo con la carrera
//   TERMINADA, un corredor CON nombre que nunca fue escaneado va
//   después de todos los que cruzaron, agrupado por categoría y
//   marcado DNF, sin tiempo ni lugares. Los dorsales generados
//   vacíos (sin nombre) no son DNF. En curso no salen, porque
//   todavía pueden llegar; al reabrir desaparecen solos.
function computeTimingResults(event, runners, scans) {
  const byBib = new Map((runners || []).map(r => [Number(r.bib), r]));
  const rows = (scans || []).map(s => {
    const r = byBib.get(Number(s.bib));
    return { scanId: s.id, runnerId: r && r.id != null ? Number(r.id) : (s.runnerId != null ? Number(s.runnerId) : null), bib: Number(s.bib), name: r ? (r.name || '') : '', gender: r ? (r.gender || '') : '', age: r && r.age != null ? Number(r.age) : null, category: r ? (r.category || '') : '', phone: r ? (r.phone || '') : '', finishTimeMs: s.finishTimeMs != null ? Number(s.finishTimeMs) : null, finishTime: s.finishTimeMs != null ? formatFinishTime(Number(s.finishTimeMs)) : '', scannedAt: s.scannedAt || null, dnf: false };
  });
  rows.sort((a, b) => {
    if (a.finishTimeMs == null && b.finishTimeMs == null) return String(a.scannedAt || '').localeCompare(String(b.scannedAt || ''));
    if (a.finishTimeMs == null) return 1;
    if (b.finishTimeMs == null) return -1;
    return (a.finishTimeMs - b.finishTimeMs) || String(a.scannedAt || '').localeCompare(String(b.scannedAt || '')) || (a.scanId - b.scanId);
  });
  const genderCount = new Map();
  const catCount = new Map();
  const catGenderCount = new Map();
  rows.forEach((r, i) => {
    r.position = r.finishTimeMs != null ? i + 1 : null;
    r.shirt = r.position != null && r.position <= 100;
    const gender = String(r.gender || '').trim().toUpperCase();
    r.genderPosition = null;
    r.generalWinner = false;
    if (r.finishTimeMs != null && (gender === 'V' || gender === 'F')) {
      genderCount.set(gender, (genderCount.get(gender) || 0) + 1);
      r.genderPosition = genderCount.get(gender);
      r.generalWinner = false; // Sin generales: todos cuentan en su categoría (Orlan, 2026-12-20).
    }
    r.categoryPosition = null;
    r.categoryGenderPosition = null;
    if (r.finishTimeMs != null && r.category && !r.generalWinner) {
      catCount.set(r.category, (catCount.get(r.category) || 0) + 1);
      r.categoryPosition = catCount.get(r.category);
      if (gender === 'V' || gender === 'F') {
        const key = r.category + '\u0000' + gender;
        catGenderCount.set(key, (catGenderCount.get(key) || 0) + 1);
        r.categoryGenderPosition = catGenderCount.get(key);
      }
    }
  });
  if (event && event.finishedAt) {
    const scannedBibs = new Set((scans || []).map(s => Number(s.bib)));
    const categoryOrder = new Map();
    for (const category of (event.categories || [])) {
      const key = String(category || '').trim();
      if (key && !categoryOrder.has(key)) categoryOrder.set(key, categoryOrder.size);
    }
    const genderOrder = { F: 0, V: 1 };
    const dnfRows = (runners || [])
      .filter(r => String(r.name || '').trim() && !scannedBibs.has(Number(r.bib)))
      .map(r => ({
        scanId: null,
        runnerId: r.id != null ? Number(r.id) : null,
        bib: Number(r.bib),
        name: String(r.name || '').trim(),
        gender: r.gender || '',
        age: r.age != null ? Number(r.age) : null,
        category: r.category || '',
        phone: r.phone || '',
        finishTimeMs: null,
        finishTime: 'DNF',
        scannedAt: null,
        dnf: true,
        position: null,
        genderPosition: null,
        generalWinner: false,
        categoryPosition: null,
        categoryGenderPosition: null,
        shirt: false,
      }))
      .sort((a, b) => {
        const aCategory = String(a.category || '').trim();
        const bCategory = String(b.category || '').trim();
        const aRank = aCategory && categoryOrder.has(aCategory) ? categoryOrder.get(aCategory) : Number.MAX_SAFE_INTEGER;
        const bRank = bCategory && categoryOrder.has(bCategory) ? categoryOrder.get(bCategory) : Number.MAX_SAFE_INTEGER;
        return (aRank - bRank)
          || aCategory.localeCompare(bCategory, 'es')
          || ((genderOrder[a.gender] != null ? genderOrder[a.gender] : 2) - (genderOrder[b.gender] != null ? genderOrder[b.gender] : 2))
          || a.name.localeCompare(b.name, 'es')
          || (a.bib - b.bib);
      });
    rows.push(...dnfRows);
  }
  return rows;
}
// Categorías precargadas de la Carrera CICE 6K: todas las bandas de
// edad seguidas, sin saltos (30-39 y 50-59 incluidas; Orlan lo pidió
// 2026-12-10 tras ver que la precarga se las saltaba). La lista es
// editable por Orlan en el evento.
const DEFAULT_TIMING_CATEGORIES = ['Discapacidad', '15-19', '20-29', '30-39', '40-49', '50-59', '60-69', '70-79', 'CICE'];
async function timingEventOwner(store, user, eventId) {
  requireOwner(user);
  const ev = await store.getTimingEvent(Number(eventId));
  if (!ev) throw err(404, 'Evento de cronometraje no encontrado.');
  return ev;
}
function validTimingDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '').trim()) && !Number.isNaN(Date.parse(String(s).trim() + 'T12:00:00')); }
function parseTimingStartAt(startAtRaw) {
  // La fecha + hora se componen en el navegador (hora local de
  // Tijuana) y llegan como ISO; aquí solo se valida que sea fecha.
  const raw = String(startAtRaw || '').trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

// ---- Solicitud de cronometraje QR desde carreras (2026-12-11) ----
// El organizador marca la casilla al crear/editar su carrera y la
// solicitud queda PENDIENTE de presupuesto; Orlan cotiza por
// WhatsApp fuera del sistema y, si el organizador acepta, Orlan la
// ACTIVA aquí: se crea el evento de tiempos vinculado a la carrera.
// Rechazar regresa la carrera a 'none' (puede volver a pedirlo).
async function timingRequestRow(store, race) {
  const org = await store.findUserById(race.organizerId).catch(() => null);
  return { raceId: race.id, raceName: race.name, eventDate: race.eventDate, location: race.location, distances: (race.distances || []).map(d => d.label), maxRunners: race.maxRunners != null ? Number(race.maxRunners) : null, timingStatus: race.timingStatus || 'none', timingEventId: race.timingEventId != null ? Number(race.timingEventId) : null, organizerId: race.organizerId, organizerName: org ? displayNameFor(org) : '', organizerWhatsapp: org ? (org.whatsapp || '') : '' };
}
// Categorías del evento de cronometraje que nace de una carrera: si
// todas sus distancias son categoría general, el evento queda solo
// con "General" (los lugares se dividen por rama varonil/femenil);
// si no, las precargadas de siempre.
function timingCategoriesForRace(race) {
  const dists = (race && race.distances) || [];
  if (dists.length && dists.every(d => distanceIsGeneralCategory(d) || distanceIsLegacyGeneralRange(d))) return ['General'];
  return DEFAULT_TIMING_CATEGORIES.slice();
}
// GET /api/timing-requests — solicitudes pendientes + activas (dueño).
async function listTimingRequests(store, user) {
  requireOwner(user);
  const races = await store.listRaces();
  const pending = [], active = [];
  for (const race of races) {
    if (race.timingStatus === 'pendiente') pending.push(await timingRequestRow(store, race));
    else if (race.timingStatus === 'activo') active.push(await timingRequestRow(store, race));
  }
  return { status: 200, data: { pending, active } };
}
// POST /api/timing-request-activate { raceId } — solo el dueño.
// Idempotente: si ya está activo con evento, regresa el mismo.
async function activateTimingRequest(store, user, body) {
  requireOwner(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (race.timingStatus === 'activo' && race.timingEventId != null) {
    const existing = await store.getTimingEvent(Number(race.timingEventId)).catch(() => null);
    if (existing) return { status: 200, data: { race: { id: race.id, ...raceTimingFields(race) }, event: publicTimingEvent(existing) } };
  }
  if (race.timingStatus !== 'pendiente' && race.timingStatus !== 'activo') throw err(400, 'Esa carrera no tiene una solicitud de cronometraje pendiente.');
  const org = await store.findUserById(race.organizerId).catch(() => null);
  const ev = await store.createTimingEvent({ ownerId: user.id, name: race.name, eventDate: race.eventDate || '', startAt: null, location: race.location || '', distance: (race.distances || []).map(d => d.label).join(' / ').slice(0, 40), organizer: org ? displayNameFor(org) : '', categories: timingCategoriesForRace(race), publicLookup: false });
  const updated = await store.updateRace(race.id, { timingStatus: 'activo', timingEventId: ev.id });
  if (updated.timingStatus !== 'activo' || Number(updated.timingEventId) !== Number(ev.id)) throw err(500, 'El evento de cronometraje se creó pero no se pudo vincular a la carrera. Avísale a OnlyClick.');
  try { await store.createAnnouncement({ title: 'Cronometraje con QR activado: ' + race.name, body: 'El cronometraje con QR ya quedó activado en tu carrera "' + race.name + '". OnlyClick se encarga de los tiempos el día del evento.', userId: race.organizerId, audience: 'organizers', createdBy: null }); } catch (_) {}
  return { status: 200, data: { race: { id: race.id, ...raceTimingFields(updated) }, event: publicTimingEvent(ev) } };
}
// POST /api/timing-request-reject { raceId } — solo el dueño.
async function rejectTimingRequest(store, user, body) {
  requireOwner(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (race.timingStatus !== 'pendiente') throw err(400, 'Esa carrera no tiene una solicitud de cronometraje pendiente.');
  const updated = await store.updateRace(race.id, { timingStatus: 'none', timingEventId: null });
  try { await store.createAnnouncement({ title: 'Cronometraje con QR: ' + race.name, body: 'Tu solicitud de cronometraje con QR para "' + race.name + '" quedó cancelada. Si lo necesitas, vuelve a marcar la casilla en tu carrera y nos ponemos en contacto.', userId: race.organizerId, audience: 'organizers', createdBy: null }); } catch (_) {}
  return { status: 200, data: { race: { id: race.id, ...raceTimingFields(updated) } } };
}


// ---- Cobertura de fotos gratis para corredores (2026-12-16) ----
// Paquete hasta 1,000 fotos con descargas gratis por $2,000 MXN/evento.
async function photoRequestRow(store, race) {
  const org = race.organizerId ? await store.findUserById(race.organizerId).catch(() => null) : null;
  return { raceId: race.id, raceName: race.name, eventDate: race.eventDate, location: race.location, photoStatus: race.photoStatus || 'none', organizerId: race.organizerId, organizerName: org ? displayNameFor(org) : '', organizerWhatsapp: org ? (org.whatsapp || '') : '' };
}
async function listPhotoRequests(store, user) {
  requireOwner(user);
  const races = await store.listRaces();
  const pending = [], active = [];
  for (const race of races) {
    if (race.photoStatus === 'pendiente') pending.push(await photoRequestRow(store, race));
    else if (race.photoStatus === 'activo') active.push(await photoRequestRow(store, race));
  }
  return { status: 200, data: { pending, active } };
}
async function activatePhotoRequest(store, user, body) {
  requireOwner(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (race.photoStatus === 'activo') return { status: 200, data: { race: { id: race.id, ...raceTimingFields(race) } } };
  if (race.photoStatus !== 'pendiente') throw err(400, 'Esa carrera no tiene una solicitud de cobertura de fotos pendiente.');
  const updated = await store.updateRace(race.id, { photoStatus: 'activo' });
  if (updated.photoStatus !== 'activo') throw err(500, 'La cobertura de fotos no se pudo activar. Avísale a OnlyClick.');
  try { await store.createAnnouncement({ title: 'Cobertura de fotos activada: ' + race.name, body: 'La cobertura de fotos gratis para corredores ya quedó activada en tu carrera "' + race.name + '" (paquete hasta 1,000 fotos, $2,000 MXN). OnlyClick cubre el evento y los corredores buscan sus fotos por dorsal o con una selfie.', userId: race.organizerId, audience: 'organizers', createdBy: null }); } catch (_) {}
  return { status: 200, data: { race: { id: race.id, ...raceTimingFields(updated) } } };
}
async function rejectPhotoRequest(store, user, body) {
  requireOwner(user);
  const race = await store.getRace(Number(body.raceId));
  if (!race) throw err(404, 'Carrera no encontrada.');
  if (race.photoStatus !== 'pendiente') throw err(400, 'Esa carrera no tiene una solicitud de cobertura de fotos pendiente.');
  const updated = await store.updateRace(race.id, { photoStatus: 'none' });
  try { await store.createAnnouncement({ title: 'Cobertura de fotos: ' + race.name, body: 'Tu solicitud de cobertura de fotos para "' + race.name + '" quedó cancelada. Si la necesitas, vuelve a marcar la casilla en tu carrera y nos ponemos en contacto.', userId: race.organizerId, audience: 'organizers', createdBy: null }); } catch (_) {}
  return { status: 200, data: { race: { id: race.id, ...raceTimingFields(updated) } } };
}

// GET /api/timing-events — lista de eventos privados (solo el dueño).
async function listTimingEvents(store, user) {
  requireOwner(user);
  const events = await store.listTimingEventsByOwner(user.id);
  return { status: 200, data: { events: events.map(publicTimingEvent) } };
}

// POST /api/timing-event-create { name, eventDate?, startAt?, location?, distance?, organizer?, categories? }
// Categorías: si no vienen, se precargan las del formato CICE.
function normalizeTimingCategories(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw.map(c => String(c || '').trim()).filter(Boolean).slice(0, 40);
  const seen = new Set();
  return list.filter(c => { if (seen.has(c.toLowerCase())) return false; seen.add(c.toLowerCase()); return true; });
}
async function createTimingEvent(store, user, body) {
  requireOwner(user);
  const name = String(body.name || '').trim();
  const eventDate = String(body.eventDate || '').trim();
  const location = String(body.location || '').trim();
  const distance = String(body.distance || '').trim().slice(0, 40);
  const organizer = String(body.organizer || '').trim().slice(0, 120);
  if (!name) throw err(400, 'Ponle un nombre al evento (ej. 12va. Carrera Atlética 6K CICE 2026).');
  if (eventDate && !validTimingDate(eventDate)) throw err(400, 'La fecha no es válida. Usa el selector de fecha.');
  const startAt = parseTimingStartAt(body.startAt);
  if (body.startAt && String(body.startAt).trim() && !startAt) throw err(400, 'La hora de inicio no es válida.');
  const categories = normalizeTimingCategories(body.categories);
  const ev = await store.createTimingEvent({ ownerId: user.id, name, eventDate, startAt, location, distance, organizer, categories: categories && categories.length ? categories : DEFAULT_TIMING_CATEGORIES.slice(), publicLookup: body.publicLookup === true });
  return { status: 201, data: { event: publicTimingEvent(ev) } };
}

// POST /api/timing-event-update { eventId, name?, eventDate?, startAt?, location?, distance?, organizer?, categories? }
// La fecha y la hora de inicio son editables (la fecha se confirmó
// después del flyer: 2026-12-20, salida 08:30). Las categorías se
// editan aquí: Orlan las confirma/agrega cuando las sepa completas.
async function updateTimingEvent(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const patch = {};
  if (body.name !== undefined) { const name = String(body.name || '').trim(); if (!name) throw err(400, 'El nombre no puede quedar vacío.'); patch.name = name; }
  if (body.eventDate !== undefined) { const eventDate = String(body.eventDate || '').trim(); if (eventDate && !validTimingDate(eventDate)) throw err(400, 'La fecha no es válida. Usa el selector de fecha.'); patch.eventDate = eventDate; }
  if (body.startAt !== undefined) { const startAt = parseTimingStartAt(body.startAt); if (body.startAt && String(body.startAt).trim() && !startAt) throw err(400, 'La hora de inicio no es válida.'); patch.startAt = startAt; }
  if (body.location !== undefined) patch.location = String(body.location || '').trim();
  if (body.distance !== undefined) patch.distance = String(body.distance || '').trim().slice(0, 40);
  if (body.organizer !== undefined) patch.organizer = String(body.organizer || '').trim().slice(0, 120);
  if (body.categories !== undefined) { const categories = normalizeTimingCategories(body.categories); if (!categories) throw err(400, 'Las categorías van como lista (una por línea).'); patch.categories = categories; }
  // Consulta pública de tiempos (2026-12-11): interruptor del
  // dueño; apagado por defecto. Solo con él encendido el evento
  // aparece en la página pública ?tiempos=1.
  if (body.publicLookup !== undefined) patch.publicLookup = body.publicLookup === true || body.publicLookup === 'true' || body.publicLookup === 1;
  const updated = await store.updateTimingEvent(ev.id, patch);
  return { status: 200, data: { event: publicTimingEvent(updated) } };
}

// GET /api/timing-event-get?id= — evento + corredores + escaneos +
// resultados (solo el dueño).
async function getTimingEvent(store, user, query) {
  const ev = await timingEventOwner(store, user, query.id);
  const runners = await store.listTimingRunnersByEvent(ev.id);
  const scans = await store.listTimingScansByEvent(ev.id);
  return { status: 200, data: { event: publicTimingEvent(ev), runners: runners.map(publicTimingRunner), scans: scans.map(publicTimingScan), results: computeTimingResults(ev, runners, scans) } };
}

// POST /api/timing-event-delete { eventId } — borra el evento con sus
// corredores y escaneos (solo el dueño).
async function deleteTimingEvent(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const res = await store.deleteTimingEvent(ev.id);
  return { status: 200, data: { ok: true, deleted: res || { runners: 0, scans: 0 } } };
}

// POST /api/timing-runners-generate { eventId, count } — crea los
// dorsales 1..N de un clic, saltando los que ya existen. count por
// defecto 450 (la carrera de Peralta).
async function generateTimingRunners(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  let count = Number(body.count);
  if (!Number.isFinite(count) || count < 1) count = 450;
  if (count > 2000) throw err(400, 'Máximo 2,000 dorsales por generación.');
  const existing = await store.listTimingRunnersByEvent(ev.id);
  const have = new Set(existing.map(r => Number(r.bib)));
  const rows = [];
  for (let bib = 1; bib <= count; bib++) if (!have.has(bib)) rows.push({ eventId: ev.id, bib, name: '' });
  const created = rows.length ? await store.createTimingRunners(rows) : [];
  return { status: 200, data: { ok: true, created: created.length, skipped: count - created.length, total: existing.length + created.length } };
}

// Campos del corredor (mismo orden que el formato en papel):
// dorsal, nombre, sexo (F/V), edad, categoría, teléfono (opcional).
// Sin talla de playera: no hay playera.
function parseTimingGender(raw) {
  const g = String(raw || '').trim().toUpperCase();
  if (!g) return '';
  if (g === 'F' || g === 'V') return g;
  return null;
}
function parseTimingAge(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 120) return undefined;
  return n;
}
function parseTimingRunnerFields(body) {
  const name = String(body.name || '').trim().slice(0, 120);
  const gender = parseTimingGender(body.gender);
  const age = parseTimingAge(body.age);
  const category = String(body.category || '').trim().slice(0, 60);
  const phone = String(body.phone || '').trim().slice(0, 30);
  return { name, gender, age, category, phone };
}

// Fusión para el upsert de corredores: solo pisan los campos que
// traen dato nuevo; un campo en blanco conserva el dato que ya
// tenía el corredor. El flujo de Orlan es generar los 450 dorsales
// y luego ir llenando los datos conforme se inscriben, así que
// agregar un dorsal ya existente actualiza en vez de dar error.
function mergeTimingRunnerFields(f) {
  const patch = {};
  if (f.name) patch.name = f.name;
  if (f.gender) patch.gender = f.gender;
  if (f.age != null) patch.age = f.age;
  if (f.category) patch.category = f.category;
  if (f.phone) patch.phone = f.phone;
  return patch;
}

// Categoría automática según la edad (Orlan 2026-12-10): de las
// categorías del evento, las que tienen forma "NN-NN" son bandas de
// edad; la edad cae en una y esa es la categoría. Las que no son
// bandas (Discapacidad, CICE) se ponen a mano. Si la edad no cae en
// ninguna banda, no se inventa categoría: queda vacía.
function timingCategoryForAge(categories, age) {
  // Categoría general: todos caen en "General" (la rama divide).
  if ((categories || []).some(c => String(c || '').trim().toLowerCase() === 'general')) return 'General';
  if (age == null || !Number.isFinite(Number(age))) return '';
  const a = Number(age);
  for (const c of categories || []) {
    const m = /^\s*(\d{1,3})\s*-\s*(\d{1,3})\s*$/.exec(String(c || ''));
    if (m && a >= Number(m[1]) && a <= Number(m[2])) return String(c).trim();
  }
  return '';
}

// POST /api/timing-runner-add { eventId, bib, name?, gender?, age?, category?, phone? }
// Upsert: dorsal nuevo crea; dorsal ya existente (ej. generado)
// actualiza sus datos y responde updated: true, sin duplicar.
async function addTimingRunner(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const bib = Number(body.bib);
  if (!Number.isFinite(bib) || bib < 1 || bib > 99999) throw err(400, 'El dorsal debe ser un número entre 1 y 99999.');
  const f = parseTimingRunnerFields(body);
  if (f.gender === null) throw err(400, 'El sexo debe ser F o V.');
  if (f.age === undefined) throw err(400, 'La edad debe ser un número entre 1 y 120.');
  const existing = await store.getTimingRunnerByBib(ev.id, bib);
  if (existing) {
    const patch = mergeTimingRunnerFields(f);
    // Categoría automática: solo si no hay categoría guardada ni
    // nueva (una guardada, ej. CICE, nunca se pisa con la banda).
    if (!f.category && !existing.category) {
      const derived = timingCategoryForAge(ev.categories, f.age != null ? f.age : existing.age);
      if (derived) patch.category = derived;
    }
    const updated = Object.keys(patch).length ? await store.updateTimingRunner(existing.id, patch) : existing;
    return { status: 200, data: { runner: publicTimingRunner(updated), created: false, updated: true } };
  }
  if (!f.category) f.category = timingCategoryForAge(ev.categories, f.age);
  const r = await store.createTimingRunner({ eventId: ev.id, bib, ...f });
  return { status: 201, data: { runner: publicTimingRunner(r), created: true, updated: false } };
}

// POST /api/timing-runner-update { eventId, runnerId, name?, gender?, age?, category?, phone? }
async function updateTimingRunner(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const r = await store.getTimingRunner(Number(body.runnerId));
  if (!r || Number(r.eventId) !== Number(ev.id)) throw err(404, 'Ese corredor no es de este evento.');
  const patch = {};
  if (body.name !== undefined) patch.name = String(body.name || '').trim().slice(0, 120);
  if (body.gender !== undefined) { const g = parseTimingGender(body.gender); if (g === null) throw err(400, 'El sexo debe ser F o V.'); patch.gender = g; }
  if (body.age !== undefined) { const a = parseTimingAge(body.age); if (a === undefined) throw err(400, 'La edad debe ser un número entre 1 y 120.'); patch.age = a; }
  if (body.category !== undefined) patch.category = String(body.category || '').trim().slice(0, 60);
  if (body.phone !== undefined) patch.phone = String(body.phone || '').trim().slice(0, 30);
  const updated = await store.updateTimingRunner(r.id, patch);
  return { status: 200, data: { runner: publicTimingRunner(updated) } };
}

// POST /api/timing-runner-delete { eventId, runnerId } — con tiempo
// registrado no se puede borrar: primero borra su escaneo.
async function deleteTimingRunner(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const r = await store.getTimingRunner(Number(body.runnerId));
  if (!r || Number(r.eventId) !== Number(ev.id)) throw err(404, 'Ese corredor no es de este evento.');
  const scan = await store.getTimingScanByBib(ev.id, r.bib);
  if (scan) throw err(400, 'El dorsal ' + r.bib + ' ya tiene tiempo registrado: borra primero su escaneo en Resultados.');
  await store.deleteTimingRunner(r.id);
  return { status: 200, data: { ok: true } };
}

// POST /api/timing-runners-bulk { eventId, lines } — una línea por
// corredor, en el orden del formato en papel: "dorsal, nombre, sexo,
// edad, categoría, teléfono" (sexo F/V; teléfono opcional). Upsert:
// las líneas con dorsal ya existente (generado, o repetido en la
// misma carga) actualizan sus datos sin duplicar y sin pisar con
// campos en blanco; las líneas con datos inválidos se reportan en
// errors y NO rompen las demás (mismo patrón que
// race-results-import). Reporta creados y actualizados por separado.
async function bulkTimingRunners(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const lines = String(body.lines || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const existing = await store.listTimingRunnersByEvent(ev.id);
  const byBib = new Map(existing.map(r => [Number(r.bib), r]));
  const toCreate = [];
  const toUpdate = [];
  let created = 0, updated = 0;
  const errors = [];
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split(/[,;]/).map(s => s.trim());
    const bib = Number(parts[0]);
    if (!Number.isFinite(bib) || bib < 1 || bib > 99999) { errors.push({ line: i + 1, bib: parts[0] || '', reason: 'dorsal no válido' }); continue; }
    const f = { name: String(parts[1] || '').slice(0, 120), gender: parseTimingGender(parts[2]), age: parseTimingAge(parts[3]), category: String(parts[4] || '').slice(0, 60), phone: String(parts[5] || '').slice(0, 30) };
    if (f.gender === null) { errors.push({ line: i + 1, bib: parts[0], reason: 'sexo no válido: usa F o V' }); continue; }
    if (f.age === undefined) { errors.push({ line: i + 1, bib: parts[0], reason: 'edad no válida' }); continue; }
    const cur = byBib.get(bib);
    if (cur) {
      const patch = mergeTimingRunnerFields(f);
      // Categoría automática solo si no hay guardada ni nueva.
      if (!f.category && !cur.category) {
        const derived = timingCategoryForAge(ev.categories, f.age != null ? f.age : cur.age);
        if (derived) patch.category = derived;
      }
      Object.assign(cur, patch);
      if (cur.id != null) toUpdate.push({ id: cur.id, patch });
      updated++;
    } else {
      if (!f.category) f.category = timingCategoryForAge(ev.categories, f.age);
      const row = { eventId: ev.id, bib, ...f };
      toCreate.push(row);
      byBib.set(bib, row);
      created++;
    }
  }
  if (toCreate.length) await store.createTimingRunners(toCreate);
  for (const u of toUpdate) if (Object.keys(u.patch).length) await store.updateTimingRunner(u.id, u.patch);
  return { status: 200, data: { ok: true, created, updated, errors, total: lines.length } };
}

// Hora de escaneo que manda el teléfono (modo sin señal, 2026-12-11):
// el escaneo se guarda en el teléfono con su hora exacta y se sube
// cuando vuelve la señal, así que el tiempo final es el del cruce,
// no el de la subida. Si la hora viene inválida se ignora (null) y el
// servidor usa su hora actual. Una hora futura más allá de 2 minutos
// de tolerancia (diferencia de reloj) se ajusta a ahora.
const TIMING_SCAN_FUTURE_TOLERANCE_MS = 2 * 60 * 1000;
function resolveTimingScannedAt(raw, nowMs) {
  if (raw == null || String(raw).trim() === '') return null;
  const ms = Date.parse(String(raw));
  if (!Number.isFinite(ms)) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (ms > now + TIMING_SCAN_FUTURE_TOLERANCE_MS) return now;
  return ms;
}

// POST /api/timing-scan { eventId, code?, bib?, scannedAt? } — registra
// la llegada de UN corredor. code es el texto del QR ("OC-T-<dorsal>");
// bib es el respaldo manual. scannedAt (opcional) es la hora exacta
// del escaneo en el teléfono: en línea evita que la latencia de red
// sume segundos y sin señal conserva la hora del cruce aunque se
// suba minutos después. UN solo escaneo por dorsal: el duplicado se
// rechaza con error claro. El tiempo es hora de escaneo menos hora de
// inicio del evento. Una hora de escaneo anterior al inicio se
// RECHAZA con mensaje claro (no se ajusta: daría tiempo 0 y un lugar
// falso). Si la carrera ya terminó pero el escaneo encolado ocurrió
// antes de finalizar (scannedAt <= finishedAt), se acepta al subir:
// finalizar con cola pendiente no pierde esas llegadas.
async function scanTiming(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const nowMs = Date.now();
  const clientScannedMs = resolveTimingScannedAt(body.scannedAt, nowMs);
  const scannedMs = clientScannedMs == null ? nowMs : clientScannedMs;
  if (ev.finishedAt) {
    const finishedMs = Date.parse(ev.finishedAt);
    const queuedBeforeFinish = clientScannedMs != null && Number.isFinite(finishedMs) && scannedMs <= finishedMs;
    if (!queuedBeforeFinish) throw err(400, 'Esta carrera ya terminó: el escaneo está cerrado. Si fue por error, reábrela con "Reabrir carrera".');
  }
  // Sin ninguna oleada iniciada se rechaza de una vez, sin buscar
  // al corredor (como antes de la salida escalonada).
  if (!ev.startedAt && !ev.disabilityStartedAt) throw err(400, 'Primero inicia la carrera: pica "Iniciar discapacidad" o "Iniciar carrera" en el evento para arrancar el reloj. Todavía no se pueden registrar llegadas.');
  let bib = null;
  const code = String(body.code || '').trim();
  if (code) {
    bib = parseTimingCode(code);
    if (bib == null) throw err(400, 'Ese QR no es de cronometraje: tiene que decir OC-T-<dorsal> (ej. OC-T-123).');
  } else if (body.bib != null && String(body.bib).trim() !== '') {
    bib = Number(body.bib);
    if (!Number.isFinite(bib) || bib < 1) throw err(400, 'Escribe el dorsal del corredor.');
  } else {
    throw err(400, 'Escanea el QR de la calcomanía o escribe el dorsal del corredor.');
  }
  const runner = await store.getTimingRunnerByBib(ev.id, bib);
  if (!runner) throw err(404, 'No hay ningún corredor con el dorsal ' + bib + ' en este evento. Agrégalo primero en Corredores.');
  // Salida escalonada: el reloj de cada corredor corre desde el
  // inicio de SU oleada. Discapacidad usa disabilityStartedAt; el
  // resto, startedAt (inicio general). Si su oleada no ha iniciado,
  // se rechaza con mensaje claro (no se registra con el otro reloj).
  const disabilityWave = isDisabilityCategory(runner.category);
  const waveStart = disabilityWave ? ev.disabilityStartedAt : ev.startedAt;
  if (!waveStart) {
    throw err(400, disabilityWave
      ? 'Primero inicia discapacidad: pica "Iniciar discapacidad" en el evento para arrancar su reloj. Todavía no se pueden registrar llegadas de la categoría Discapacidad.'
      : 'Primero inicia la carrera general: pica "Iniciar general" en el evento para arrancar el reloj. Todavía no se pueden registrar llegadas de la salida general.');
  }
  const waveStartMs = Date.parse(waveStart);
  if (Number.isFinite(waveStartMs) && scannedMs < waveStartMs) throw err(400, 'La hora de ese escaneo es anterior al inicio de su salida, así que no se registró. Revisa la hora del teléfono y vuelve a escanear.');
  const dup = await store.getTimingScanByBib(ev.id, bib);
  if (dup) throw err(400, 'El dorsal ' + bib + ' ya tiene su llegada registrada (' + (dup.finishTimeMs != null ? formatFinishTime(dup.finishTimeMs) : 'sin hora de inicio') + '). Para corregirlo, borra su escaneo en Resultados y vuelve a escanear.');
  const scannedAt = new Date(scannedMs).toISOString();
  let finishTimeMs = null;
  // El reloj oficial es el inicio de la oleada del corredor
  // (disability_started_at o started_at, hora real del disparo);
  // startAt solo es la referencia programada. El finishTimeMs ya
  // queda correcto por oleada, así que resultados y consulta
  // pública no cambian.
  if (Number.isFinite(waveStartMs)) finishTimeMs = scannedMs - waveStartMs;
  let scan;
  try {
    scan = await store.createTimingScan({ eventId: ev.id, runnerId: runner.id, bib, finishTimeMs, scannedAt, scannedBy: user.id });
  } catch (e) {
    // El unique index (event_id, bib) es el candado real contra dos
    // escaneos al mismo tiempo: si otro ya lo registró, es duplicado.
    if (/duplicate|unique/i.test(e.message || '')) throw err(400, 'El dorsal ' + bib + ' ya tiene su llegada registrada. Para corregirlo, borra su escaneo en Resultados y vuelve a escanear.');
    throw e;
  }
  const runners = await store.listTimingRunnersByEvent(ev.id);
  const scans = await store.listTimingScansByEvent(ev.id);
  const results = computeTimingResults(ev, runners, scans);
  const row = results.find(r => Number(r.scanId) === Number(scan.id)) || null;
  return { status: 200, data: { ok: true, scan: publicTimingScan(scan), bib, name: runner.name || '', gender: runner.gender || '', category: runner.category || '', finishTimeMs, finishTime: finishTimeMs != null ? formatFinishTime(finishTimeMs) : '', hasStartTime: !!waveStart, position: row ? row.position : null, genderPosition: row ? row.genderPosition : null, generalWinner: row ? !!row.generalWinner : false, categoryPosition: row ? row.categoryPosition : null, categoryGenderPosition: row ? row.categoryGenderPosition : null, shirt: row ? !!row.shirt : false, totalScanned: scans.length } };
}

// POST /api/timing-scan-delete { eventId, scanId } — borra UN escaneo
// (así se corrige: se borra el equivocado y se vuelve a escanear).
async function deleteTimingScan(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const s = await store.getTimingScan(Number(body.scanId));
  if (!s || Number(s.eventId) !== Number(ev.id)) throw err(404, 'Ese escaneo no es de este evento.');
  await store.deleteTimingScan(s.id);
  return { status: 200, data: { ok: true } };
}

// POST /api/timing-event-start { eventId, useProgrammed?, wave? } —
// arranca el reloj oficial de una oleada (solo el dueño):
// - wave 'discapacidad': fija disability_started_at con la hora
//   actual (useProgrammed no aplica a esa oleada).
// - sin wave o wave 'general': fija started_at como siempre, con
//   la hora programada (startAt) si useProgrammed y hay una, o con
//   la hora actual.
// Iniciar una oleada por PRIMERA vez siempre se permite, aunque ya
// haya llegadas de la otra oleada (la general sale 2-3 min después
// de discapacidad y para entonces ya puede haber escaneos de
// discapacidad). Lo que se bloquea es CAMBIAR un inicio ya puesto
// cuando ya hay llegadas registradas. Si ya terminó, primero hay
// que reabrirla.
async function startTimingEvent(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  if (ev.finishedAt) throw err(400, 'Esta carrera ya terminó. Reábrela primero si quieres volver a iniciarla.');
  const wave = body.wave == null || body.wave === '' ? 'general' : String(body.wave).toLowerCase();
  if (wave !== 'general' && wave !== 'discapacidad') throw err(400, 'Oleada no válida: usa "discapacidad" o "general".');
  const scans = await store.listTimingScansByEvent(ev.id);
  let updated;
  if (wave === 'discapacidad') {
    if (ev.disabilityStartedAt && scans.length) throw err(400, 'Ya hay llegadas registradas: no se puede cambiar el inicio de discapacidad. Borra los escaneos en Resultados para reiniciar.');
    updated = await store.updateTimingEvent(ev.id, { disabilityStartedAt: new Date().toISOString() });
  } else {
    if (ev.startedAt && scans.length) throw err(400, 'Ya hay llegadas registradas: no se puede cambiar el inicio. Borra los escaneos en Resultados para reiniciar.');
    let startedAt = null;
    if (body.useProgrammed) {
      if (!ev.startAt) throw err(400, 'Este evento no tiene hora programada. Pon una hora al editarlo, o inicia con la hora de ahorita.');
      startedAt = ev.startAt;
    } else {
      startedAt = new Date().toISOString();
    }
    updated = await store.updateTimingEvent(ev.id, { startedAt });
  }
  return { status: 200, data: { event: publicTimingEvent(updated), startedAt: updated.startedAt || null, disabilityStartedAt: updated.disabilityStartedAt || null, wave } };
}

// POST /api/timing-event-finish { eventId, finished } — marca el
// evento como terminado (cierra el escaneo) o lo reabre
// (finished: false) si se picó por error. Solo el dueño. Solo se
// puede terminar una carrera ya iniciada.
async function finishTimingEvent(store, user, body) {
  const ev = await timingEventOwner(store, user, body.eventId);
  const finished = body.finished !== false;
  if (finished && !ev.startedAt && !ev.disabilityStartedAt) throw err(400, 'Primero inicia la carrera: pica "Iniciar discapacidad" o "Iniciar general" para arrancar el reloj.');
  const updated = await store.updateTimingEvent(ev.id, { finishedAt: finished ? new Date().toISOString() : null });
  return { status: 200, data: { event: publicTimingEvent(updated), finished } };
}

// Fecha en español sin depender del ICU del servidor:
// "domingo 20 de diciembre de 2026".
const MESES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DIAS_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
function formatTimingDateEs(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return String(iso || '');
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return DIAS_ES[d.getDay()] + ' ' + Number(m[3]) + ' de ' + MESES_ES[Number(m[2]) - 1] + ' de ' + m[1];
}

// Texto para compartir por WhatsApp: nombre y fecha, podio general
// varonil y femenil por separado (3 primeros de cada rama), podio
// de cada categoría y rama ya sin los ganadores generales (3
// primeros) y total de corredores que cruzaron la meta. La lista
// completa va en el CSV, no aquí. El texto dice si la carrera
// sigue en curso o ya terminó.
function buildTimingWhatsAppText(event, results, runnersCount) {
  const finished = !!(event && event.finishedAt);
  const started = !!(event && (event.startedAt || event.disabilityStartedAt));
  const lines = [];
  lines.push('🏁 ' + (event.name || 'Carrera'));
  if (event.eventDate) lines.push('📅 ' + formatTimingDateEs(event.eventDate));
  lines.push(finished ? '✅ Carrera terminada' : started ? '⏳ Carrera en curso (avance)' : '📅 Carrera programada (todavía no inicia)');
  lines.push('');
  const withTime = (results || []).filter(r => r.finishTimeMs != null);
  if (!withTime.length) {
    lines.push('Todavía no hay llegadas registradas.');
  } else {
    // Sin podio general: todos cuentan en su categoría (Orlan, 2026-12-20).
    const generalRows = new Set();
    // Podio por categoría y rama, ya sin ganadores generales, en el
    // orden de la lista del evento y luego las categorías que
    // aparezcan fuera de la lista. Sin sexo registrado va en la
    // sección de su categoría sin rama.
    const cats = [];
    const seen = new Set();
    for (const c of (event.categories || [])) if (c && !seen.has(c)) { seen.add(c); cats.push(c); }
    for (const r of withTime) if (r.category && !seen.has(r.category)) { seen.add(r.category); cats.push(r.category); }
    for (const cat of cats) {
      for (const [gender, label] of [['V', ' varonil'], ['F', ' femenil'], ['', '']]) {
        const inCat = withTime.filter(r => r.category === cat && !generalRows.has(r)
          && (gender ? String(r.gender || '').trim().toUpperCase() === gender : !['V', 'F'].includes(String(r.gender || '').trim().toUpperCase())));
        if (!inCat.length) continue;
        lines.push('');
        lines.push('📋 ' + cat + label + ':');
        inCat.slice(0, 3).forEach((r, i) => lines.push((i + 1) + '. ' + (r.name || '(sin nombre)') + ' (#' + r.bib + ') — ' + r.finishTime));
      }
    }
  }
  lines.push('');
  lines.push('🏃 Cruzaron la meta: ' + withTime.length + ' de ' + Number(runnersCount || 0) + ' corredores.');
  if (finished) lines.push('🚫 No cruzaron (DNF): ' + (results || []).filter(r => r.dnf).length + '.');
  return lines.join('\n');
}

// GET /api/timing-share?eventId= — texto y link de WhatsApp con el
// resumen de resultados (podios). Solo el dueño. Disponible antes
// de finalizar (avance) y después (terminada).
async function getTimingShare(store, user, query) {
  const ev = await timingEventOwner(store, user, query.eventId);
  const runners = await store.listTimingRunnersByEvent(ev.id);
  const scans = await store.listTimingScansByEvent(ev.id);
  const results = computeTimingResults(ev, runners, scans);
  const text = buildTimingWhatsAppText(ev, results, runners.length);
  return { status: 200, data: { event: publicTimingEvent(ev), finished: !!ev.finishedAt, scanned: scans.length, dnf: results.filter(r => r.dnf).length, runners: runners.length, text, waUrl: 'https://wa.me/?text=' + encodeURIComponent(text) } };
}

// GET /api/timing-results?eventId= — tabla de resultados ordenada por
// tiempo, con lugar. Solo el dueño.
async function getTimingResults(store, user, query) {
  const ev = await timingEventOwner(store, user, query.eventId);
  const runners = await store.listTimingRunnersByEvent(ev.id);
  const scans = await store.listTimingScansByEvent(ev.id);
  const results = computeTimingResults(ev, runners, scans);
  return { status: 200, data: { event: publicTimingEvent(ev), categories: publicTimingEvent(ev).categories, hasStartTime: !!(ev.startedAt || ev.disabilityStartedAt || ev.startAt), runners: runners.length, scanned: scans.length, dnf: results.filter(r => r.dnf).length, results } };
}

// ---- Consulta pública de tiempos (2026-12-11, Orlan) ----
// El corredor entra sin cuenta a ?tiempos=1 (QR grande en la meta),
// elige el evento y mete su dorsal para ver su tiempo. Solo salen
// eventos con el interruptor "Consulta pública de tiempos"
// encendido por el dueño. Nunca se exponen teléfonos ni edades.
// Funciona con la carrera en curso: el lugar de quien ya cruzó ya
// no cambia. DNF no se muestra: solo "sin tiempo registrado".
function publicTimingEventCard(ev) {
  return { id: ev.id, name: ev.name, eventDate: ev.eventDate || '', distance: ev.distance || '', location: ev.location || '', state: ev.finishedAt ? 'Terminada' : ((ev.startedAt || ev.disabilityStartedAt) ? 'En curso' : 'Programada') };
}

// GET /api/timing-public-events — eventos con consulta pública.
async function listPublicTimingEvents(store) {
  const events = await store.listTimingEvents();
  return { status: 200, data: { events: (events || []).filter(ev => ev && ev.publicLookup).map(publicTimingEventCard) } };
}

// GET /api/timing-public-result?eventId=&bib= — tarjeta del
// corredor. Evento sin consulta pública (o inexistente) → 404 sin
// filtrar que existe. Dorsal inexistente o sin nombre → mismo
// mensaje, sin datos. Dorsal con nombre sin cruzar → sin tiempo.
async function publicTimingResult(store, query) {
  const bib = Number(query && query.bib);
  if (!Number.isInteger(bib) || bib < 1 || bib > 99999) throw err(400, 'Escribe tu número de dorsal.');
  const ev = await store.getTimingEvent(Number(query && query.eventId));
  if (!ev || !ev.publicLookup) throw err(404, 'Evento no encontrado.');
  const card = publicTimingEventCard(ev);
  const runner = await store.getTimingRunnerByBib(ev.id, bib);
  if (!runner || !String(runner.name || '').trim()) {
    return { status: 200, data: { event: card, found: false, hasTime: false, bib, message: 'No encontramos ese dorsal en esta carrera. Revisa el número e inténtalo otra vez.' } };
  }
  const runners = await store.listTimingRunnersByEvent(ev.id);
  const scans = await store.listTimingScansByEvent(ev.id);
  const row = computeTimingResults(ev, runners, scans).find(r => !r.dnf && Number(r.bib) === bib);
  const branch = runner.gender === 'V' ? 'Varonil' : runner.gender === 'F' ? 'Femenil' : '';
  if (!row || row.finishTimeMs == null) {
    return { status: 200, data: { event: card, found: true, hasTime: false, bib, name: String(runner.name).trim(), category: runner.category || '', branch, message: 'Todavía no hay tiempo registrado para este dorsal. Si ya cruzaste la meta, espera unos minutos y vuelve a consultar.' } };
  }
  return { status: 200, data: { event: card, found: true, hasTime: true, bib, name: row.name, category: row.category || '', branch, finishTime: row.finishTime, finishTimeMs: row.finishTimeMs, position: row.position, genderPosition: row.genderPosition, generalWinner: !!row.generalWinner, categoryPosition: row.categoryPosition, categoryGenderPosition: row.categoryGenderPosition, shirt: !!row.shirt } };
}

async function confirmRegistration(store, reg, clipData) {
  if (!reg || reg.status === 'completed') return { already: reg && reg.status === 'completed', bib: reg ? reg.bib : null };
  const race = await store.getRace(reg.raceId).catch(() => null);
  const confirmed = (await store.listRegistrationsByRace(reg.raceId)).filter(r => r.status === 'completed');
  const bib = nextBib(race, confirmed);
  const now = new Date().toISOString();
  await store.updateRegistration(reg.id, { status: 'completed', bib, paidAt: now });
  // Cupón de inscripción (2026-12-09): se canjea SOLO cuando el pago
  // se confirma. Nunca rompe el pago: si falla, solo se registra.
  if (reg.raceCouponId != null) {
    try {
      if (typeof store.redeemRaceCoupon === 'function') await store.redeemRaceCoupon(Number(reg.raceCouponId), reg.userId != null ? Number(reg.userId) : null, reg.id);
    } catch (e) { console.error('[cupones] no se pudo canjear el cupón de la inscripción ' + reg.id + ': ' + (e.message || e)); }
  }
  // Avisos (nunca rompen el pago): al organizador y al atleta.
  try {
    await store.createAnnouncement({ title: 'Nueva inscripción: ' + reg.fullName, body: 'Se inscribió ' + reg.fullName + ' (' + reg.distanceLabel + ', dorsal ' + bib + ') a ' + (race ? race.name : 'tu carrera') + '. Ya pagó $' + Number(reg.priceMxn).toFixed(2) + ' MXN.', userId: race ? race.organizerId : null, audience: 'organizers', createdBy: null });
  } catch (_) {}
  try {
    await store.createAnnouncement({ title: '¡Tu inscripción está confirmada!', body: 'Ya estás inscrito en ' + (race ? race.name : 'la carrera') + ' (' + reg.distanceLabel + '). Tu dorsal es el ' + bib + '.', userId: reg.userId, createdBy: null });
  } catch (_) {}
  return { already: false, bib };
}

// Re-consulta Clip para una inscripción pendiente y la confirma si ya
// está pagada. Misma idea que refreshPaymentsByClipId de fotos.
async function refreshRegistrationFromClip(store, reg) {
  if (!reg || !reg.clipPaymentRequestId) return { reg, paid: reg && reg.status === 'completed' };
  if (reg.status === 'completed') return { reg, paid: true };
  const cur = await clip.getCheckout(reg.clipPaymentRequestId);
  const status = clipStatusToPayment(cur.status);
  if (status === 'completed') {
    const r = await confirmRegistration(store, reg, cur);
    const updated = await store.getRegistration(reg.id);
    return { reg: updated, paid: true, bib: r.bib };
  }
  if (status !== 'pending') await store.updateRegistration(reg.id, { status });
  const updated = await store.getRegistration(reg.id);
  return { reg: updated, paid: false, status };
}


const STORE_TEMPLATES=['dorada','clara','rosa','azul','verde'];
const STORE_RESERVED=['www','carreras','api','admin','onlyclick','app','mail'];
function storeSlugify(v){return String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'').slice(0,30);}
function effectiveStoreSlug(u){return u.storeSlug||storeSlugify(u.displayName||u.name);}
function storePhotoUrlFor(u){return u&&u.storePhotoPath?'/api/store-photo?photographerId='+u.id+'&v='+encodeURIComponent(String(u.storePhotoPath).split(/[\\/]/).pop()):'';}
async function uploadStorePhoto(store,user,body){requirePhotographer(user); const dataBase64=String(body.dataBase64||''); if(!dataBase64) throw err(400,'No llegó ninguna foto.'); const fileBuffer=Buffer.from(dataBase64,'base64'); if(fileBuffer.length===0||fileBuffer.length>5*1024*1024) throw err(400,'La foto está vacía o pesa más de 5 MB.'); const mimeType=String(body.mimeType||'image/jpeg'); if(!mimeType.startsWith('image/')) throw err(400,'El archivo no es una imagen.'); const isJpeg=fileBuffer.length>3&&fileBuffer[0]===0xff&&fileBuffer[1]===0xd8; const isPng=fileBuffer.length>4&&fileBuffer[0]===0x89&&fileBuffer[1]===0x50; if(!isJpeg&&!isPng) throw err(400,'Esa foto no se pudo leer (puede ser HEIC). Elige una foto JPG o PNG.'); const photoPath=await store.setStorePhoto(user.id,{fileBuffer,mimeType}); return {status:200,data:{ok:true,photoUrl:storePhotoUrlFor({id:user.id,storePhotoPath:photoPath})}};}
async function storePhotoFile(store,query){const id=Number(query.photographerId); const ph=(await store.listPhotographers()).find(u=>u.id===id&&u.approved!==false); if(!ph) throw err(404,'Foto no encontrada.'); const photo=await store.getStorePhoto(id); if(!photo) throw err(404,'Esta tienda no tiene foto de perfil.'); return {status:200,file:{bytes:photo.bytes,mimeType:photo.mimeType,filename:'onlyclick-tienda-'+id+'.jpg',inline:true,cacheable:true}};}
async function getPhotoStore(store,query){const slug=storeSlugify(query.slug); if(!slug||STORE_RESERVED.includes(slug)) throw err(404,'Tienda no encontrada.'); const ph=(await store.listPhotographers()).find(u=>u.approved!==false&&effectiveStoreSlug(u)===slug); if(!ph) throw err(404,'Tienda no encontrada.'); return {status:200,data:{store:{photographerId:ph.id,name:displayNameFor(ph),slug,template:STORE_TEMPLATES.includes(ph.storeTemplate)?ph.storeTemplate:'dorada',subtitle:ph.storeSubtitle||'',photoUrl:storePhotoUrlFor(ph),url:'https://'+slug+'.onlyclick.com.mx'}}}; }
async function updateStore(store,user,body){requirePhotographer(user); const prevSlug=user.storeSlug||''; const requestedSlug=storeSlugify(body.slug); const slug=prevSlug||requestedSlug; const template=String(body.template||'dorada'); const subtitle=String(body.subtitle||'').trim().slice(0,60); if(prevSlug&&requestedSlug&&requestedSlug!==prevSlug) throw err(409,'El nombre de tu tienda ya quedó fijo ('+prevSlug+'.onlyclick.com.mx) y no se puede cambiar. Tu foto, subtítulo y plantilla sí puedes cambiarlos.'); if(slug.length<3||STORE_RESERVED.includes(slug)) throw err(400,'Nombre de tienda no válido.'); if(!STORE_TEMPLATES.includes(template)) throw err(400,'Plantilla no válida.'); if(!prevSlug){const clash=(await store.listPhotographers()).find(u=>u.id!==user.id&&effectiveStoreSlug(u)===slug); if(clash) throw err(409,'Ese nombre de tienda ya está ocupado.');} await store.updateUser(user.id,{storeSlug:slug,storeTemplate:template,storeSubtitle:subtitle}); const url='https://'+slug+'.onlyclick.com.mx'; const firstChoice=!prevSlug; if(firstChoice&&!user.isOwner) await notifyOwner(store,'Activar tienda de fotógrafo: '+slug,displayNameFor(user)+' eligió el nombre fijo de su tienda '+url+' (plantilla '+template+'). Activa su dominio individual en Vercel para que su página abra.'); const activationPending=firstChoice&&!user.isOwner; return {status:200,data:{ok:true,slug,slugLocked:true,template,subtitle,url,activationPending,message:activationPending?'Tu tienda se guardó. En los próximos minutos se va a activar tu página: '+url:'Tu tienda se guardó.'}}; }

// 5 kilómetros virtuales — Only Dust.
// Cada corredor entra con un código individual que Orlan manda por
// WhatsApp; no hay código de sala compartido.
//
// ARREGLO 2026-12-27: la sala ya NO vive en la memoria del proceso.
// El 27 dic 2026 corrieron 14 personas y Vercel repartió la carrera
// entre varias instancias: cada celular vio una tabla distinta. Ahora
// los corredores se guardan en Supabase (tabla virtual_race_runners,
// ver supabase/virtual_race.sql) y todas las instancias leen/escriben
// la misma tabla. En local sin Supabase usa el adaptador de archivo.
//
// >>> FECHA DE LA PRÓXIMA CARRERA: se cambia AQUÍ, en VIRTUAL_START_AT.
// Pon el timestamp en milisegundos de la salida (hora de Ensenada,
// America/Tijuana). Ejemplo: Date.parse('2027-01-03T08:00:00-08:00').
// En null no hay carrera programada: la página avisa "fecha por
// anunciar" y nada arranca solo. Al cambiar la fecha, la sala arranca
// vacía sola (la llave de la sala se deriva de la fecha).
const VIRTUAL_START_AT = null; // sin fecha: la del 27 dic 2026 ya pasó
const VIRTUAL_RACE_KEY = VIRTUAL_START_AT ? 'virtual-' + VIRTUAL_START_AT : 'virtual-sin-fecha';
const VIRTUAL_CODES = new Set([
  'OD-3U2J',
  'OD-424H',
  'OD-4UZR',
  'OD-7FNV',
  'OD-7ZT3',
  'OD-88ER',
  'OD-8DE8',
  'OD-8DKN',
  'OD-AKFG',
  'OD-AYQ2',
  'OD-BU97',
  'OD-BZZ5',
  'OD-C9E5',
  'OD-CYHJ',
  'OD-DQNN',
  'OD-DU5R',
  'OD-E6KW',
  'OD-HGU7',
  'OD-JUBJ',
  'OD-KS9E',
  'OD-MJMJ',
  'OD-NF3J',
  'OD-NMD7',
  'OD-QZWR',
  'OD-R6P9',
  'OD-T8WU',
  'OD-UZVV',
  'OD-V9N6',
  'OD-VMS2',
  'OD-YFWN'
]);
function virtualNormCode(c){
  c=String(c||'').trim().toUpperCase().replace(/\s+/g,'');
  if(/^[A-Z0-9]{4}$/.test(c)) c='OD-'+c; // acepta teclear solo los 4 caracteres
  return c;
}
async function virtualState(store){
  const rows=await store.virtualListRunners(VIRTUAL_RACE_KEY);
  const runners=rows.map(x=>({id:x.code,name:x.name,dist:Math.round(x.dist||0),adj:Math.round((x.adj||0)*10)/10,finished:!!x.finished,finishMs:x.finishMs||null,updatedAt:x.updatedAt||null}))
    .sort((a,b)=> (b.dist-a.dist)||(((a.finishMs==null?Infinity:a.finishMs)-(b.finishMs==null?Infinity:b.finishMs)))||((a.adj||0)-(b.adj||0)));
  runners.forEach((x,i)=>x.place=i+1);
  return {ok:true,name:'5 kilómetros virtuales — Only Dust',startAt:VIRTUAL_START_AT,now:Date.now(),distanceM:5000,runners};
}
async function virtualJoin(store,b){
  const code=virtualNormCode(b.code);
  if(!VIRTUAL_CODES.has(code)) throw err(403,'Ese código no es válido. Revisa el código que te mandaron por WhatsApp e inténtalo de nuevo.');
  const name=String(b.name||'').trim().slice(0,40); if(!name) throw err(400,'Escribe tu nombre.');
  await store.virtualJoinRunner(VIRTUAL_RACE_KEY,code,name);
  return {status:200,data:{...(await virtualState(store)),id:code}};
}
async function virtualUpdate(store,b){
  const code=virtualNormCode(b.code);
  if(!VIRTUAL_CODES.has(code)) throw err(403,'Ese código no es válido. Revisa el código que te mandaron por WhatsApp e inténtalo de nuevo.');
  const patch={dist:Math.max(0,Math.min(6000,Number(b.dist)||0)),adj:Math.max(0,Number(b.adj)||0),finished:!!b.finished,finishMs:b.finished?(Number(b.finishMs)||null):null};
  const r=await store.virtualUpdateRunner(VIRTUAL_RACE_KEY,code,patch);
  if(!r) throw err(404,'No estás en la carrera. Vuelve a entrar con tu código.');
  return {status:200,data:await virtualState(store)};
}
async function virtualGet(store){ return {status:200,data:await virtualState(store)}; }

// ---- Reto Virtual 25K — Only Dust (modalidad acumulada, 2026-12-27) ----
// Distinta a la carrera simultánea de arriba: cada quien corre por
// partes cuando quiera dentro de la ventana y cada tramo se guarda y
// se suma a su acumulado. Entrada SOLO con cuenta OnlyClick (sesión);
// quien no tenga cuenta crea una gratis desde la misma página
// (public/virtuales.html) con el registro existente. Sin códigos.
//
// Reglas (Orlan, 27 dic 2026):
// - 25 km acumulados, lunes 28 dic 2026 00:00 a sábado 2 ene 2027
//   23:59 hora de Ensenada (America/Tijuana, UTC-8 en esas fechas).
// - Cada kilómetro cuenta una sola vez: los tramos son de solo
//   agregar (no hay editar/borrar/repetir para mejorar) y el acumulado
//   solo crece hasta 25 km.
// - El tramo que pasa de 25 km se RECORTA a lo que falta, con tiempo
//   y ajuste proporcionales (ej. faltan 15 y corre 16: cuentan 15 km
//   y 15/16 del tiempo). Ya completado, no se aceptan más tramos.
// - Bajada por tramo: desnivel neto, 15 m gratis, +0.4 s por metro
//   extra. El ajuste lo calcula el SERVIDOR desde el desnivel que
//   manda el celular (dropM), no se acepta un ajuste ya calculado.
// - Nadie ve resultados ajenos hasta que cierra la ventana: antes del
//   cierre el estado solo trae el avance propio; al cerrar se revela
//   la tabla (completados por tiempo total ajustado; no completados
//   al final con sus km).
// - Inscripción gratis con la cuenta (Orlan, 27 dic 2026): botón
//   «Inscribirme» abierto desde antes del arranque y durante toda la
//   ventana hasta el cierre. La LISTA de inscritos (solo nombres, en
//   orden de inscripción) sí es pública antes del cierre; lo que
//   sigue oculto hasta el cierre son los avances/resultados ajenos.
//   Solo los inscritos pueden guardar tramos. Inscribirse dos veces
//   no duplica.
const CHALLENGE_KEY = 'reto-virtual-25k-2026-12-28';
const CHALLENGE_NAME = 'Reto Virtual 25K — Only Dust';
const CHALLENGE_GOAL_M = 25000;
const CHALLENGE_START_AT = Date.parse('2026-12-28T00:00:00-08:00');
const CHALLENGE_END_AT = Date.parse('2027-01-02T23:59:59.999-08:00');

function challengeProgress(segments) {
  const distM = segments.reduce((a, x) => a + Number(x.distM || 0), 0);
  const timeMs = segments.reduce((a, x) => a + Number(x.timeMs || 0) + Number(x.adjSeconds || 0) * 1000, 0);
  return {
    distM: Math.round(distM),
    totalTimeMs: Math.round(timeMs),
    paceMsPerKm: distM > 0 ? Math.round(timeMs / (distM / 1000)) : null,
    remainingM: Math.max(0, CHALLENGE_GOAL_M - Math.round(distM)),
    completed: distM >= CHALLENGE_GOAL_M,
    segments: segments.map(x => ({ distM: Math.round(x.distM), rawDistM: Math.round(x.rawDistM || x.distM),
      timeMs: Math.round(Number(x.timeMs || 0) + Number(x.adjSeconds || 0) * 1000),
      adjSeconds: Math.round(Number(x.adjSeconds || 0) * 10) / 10,
      source: x.source === 'manual' ? 'manual' : (x.source === 'treadmill' ? 'treadmill' : 'gps'),
      startedAt: x.startedAt || null, endedAt: x.endedAt || null, createdAt: x.createdAt || null })),
  };
}

function challengeUsableName(name) {
  const n = String(name || '').trim();
  return n.length >= 3 && /[a-záéíóúñü]/i.test(n) && !n.includes('@') ? n.slice(0, 60) : '';
}

async function challengeResults(store, segments, entries) {
  const byUser = new Map();
  for (const seg of segments) {
    if (!byUser.has(seg.userId)) byUser.set(seg.userId, []);
    byUser.get(seg.userId).push(seg);
  }
  const users = await store.findUsersByIds([...byUser.keys()]);
  const nameById = new Map(users.map(u => [Number(u.id), u.name]));
  // El nombre con el que se inscribió manda en la tabla final.
  for (const e of entries || []) if (e.name) nameById.set(Number(e.userId), e.name);
  const rows = [...byUser.entries()].map(([userId, segs]) => {
    const pr = challengeProgress(segs);
    return { userId, name: nameById.get(Number(userId)) || 'Corredor', distM: pr.distM,
      totalTimeMs: pr.totalTimeMs, paceMsPerKm: pr.paceMsPerKm, completed: pr.completed, place: null };
  });
  const done = rows.filter(r => r.completed).sort((a, b) => a.totalTimeMs - b.totalTimeMs);
  done.forEach((r, i) => { r.place = i + 1; });
  const notDone = rows.filter(r => !r.completed).sort((a, b) => b.distM - a.distM);
  return [...done, ...notDone];
}

async function virtualChallengeState(store, user) {
  const now = Date.now();
  const closed = now > CHALLENGE_END_AT;
  const segments = await store.challengeListSegments(CHALLENGE_KEY);
  const entries = await store.challengeListEntries(CHALLENGE_KEY);
  const data = { ok: true, name: CHALLENGE_NAME, goalM: CHALLENGE_GOAL_M,
    startAt: CHALLENGE_START_AT, endAt: CHALLENGE_END_AT, now,
    open: now >= CHALLENGE_START_AT && now <= CHALLENGE_END_AT, closed,
    // Inscripción abierta desde ya (antes del arranque) hasta el cierre.
    enrollmentOpen: !closed,
    // Lista pública de inscritos: SOLO nombres, en orden de
    // inscripción. Sin correos, sin ids, sin avances. El userId solo
    // viaja si la sesión es del dueño, para su botón «Quitar»
    // (2026-12-27).
    entries: entries.map(e => ({ name: e.name, createdAt: e.createdAt || null,
      isMe: !!user && Number(e.userId) === Number(user.id),
      ...(user && user.isOwner ? { userId: Number(e.userId) } : {}) })),
    entriesCount: entries.length,
    enrolled: !!user && entries.some(e => Number(e.userId) === Number(user.id)),
    // La carrera simultánea se lista como próxima/por anunciar, sin
    // entrada desde esta página (su fecha sigue en VIRTUAL_START_AT).
    liveRace: { name: '5 kilómetros virtuales — Only Dust', startAt: VIRTUAL_START_AT },
    mine: null, results: null };
  if (user) {
    data.mine = challengeProgress(segments.filter(x => Number(x.userId) === Number(user.id)));
    data.me = { id: user.id, name: user.name, isOwner: !!user.isOwner, needsName: !challengeUsableName(user.name) };
  }
  // Antes del cierre NO viaja ningún resultado ajeno en la respuesta.
  if (closed) {
    data.results = await challengeResults(store, segments, entries);
    if (user) {
      const row = data.results.find(r => Number(r.userId) === Number(user.id));
      if (data.mine) data.mine.place = row ? row.place : null;
    }
  }
  return { status: 200, data };
}

async function virtualChallengeEnroll(store, user, b) {
  requireUser(user);
  const now = Date.now();
  if (now > CHALLENGE_END_AT) throw err(403, 'La inscripción ya cerró (sábado 2 de enero, 11:59 p.m. hora de Ensenada).');
  const entries = await store.challengeListEntries(CHALLENGE_KEY);
  if (entries.some(e => Number(e.userId) === Number(user.id))) {
    const st = await virtualChallengeState(store, user);
    st.data.alreadyEnrolled = true;
    st.data.message = 'Ya estás inscrito en el Reto Virtual 25K.';
    return st;
  }
  // El nombre sale de la cuenta; si la cuenta no trae nombre usable
  // (vacío, iniciales o correo), se pide al inscribirse.
  const name = challengeUsableName(user.name) || challengeUsableName(b && b.name);
  if (!name) throw err(400, 'Escribe tu nombre para inscribirte al reto.');
  const { created } = await store.challengeAddEntry(CHALLENGE_KEY, user.id, name);
  const st = await virtualChallengeState(store, user);
  st.data.alreadyEnrolled = !created;
  st.data.message = created
    ? '¡Ya estás inscrito en el Reto Virtual 25K! Corre tus tramos del lunes 28 de diciembre al sábado 2 de enero.'
    : 'Ya estás inscrito en el Reto Virtual 25K.';
  return st;
}

// Quitar un inscrito del reto (Orlan, 27 dic 2026): SOLO el dueño.
// Borra su inscripción Y sus tramos guardados, para que tampoco
// aparezca en resultados al cierre. La cuenta OnlyClick no se toca;
// si quiere, la persona se puede volver a inscribir.
async function virtualChallengeRemove(store, user, b) {
  requireOwner(user);
  const userId = Number(b && b.userId);
  if (!Number.isInteger(userId) || userId <= 0) throw err(400, 'Falta el inscrito a quitar.');
  const entries = await store.challengeListEntries(CHALLENGE_KEY);
  const entry = entries.find(e => Number(e.userId) === userId);
  if (!entry) throw err(404, 'Esa persona ya no está inscrita en el reto.');
  const { removedSegments } = await store.challengeRemoveEntry(CHALLENGE_KEY, userId);
  const st = await virtualChallengeState(store, user);
  st.data.removed = { userId, name: entry.name, removedSegments };
  st.data.message = 'Quitaste a ' + entry.name + ' del Reto Virtual 25K.';
  return st;
}

// Avances del reto SOLO para el dueño (Orlan, 28 dic 2026): él sí
// puede ver en vivo cuánto lleva cada inscrito, sin que los demás
// vean avances ajenos antes del cierre. Endpoint aparte protegido
// con requireOwner (sin sesión 401, usuario normal 403); la
// respuesta pública de virtualChallengeState NO cambia.
async function virtualChallengeProgress(store, user) {
  requireOwner(user);
  const entries = await store.challengeListEntries(CHALLENGE_KEY);
  const segments = await store.challengeListSegments(CHALLENGE_KEY);
  const byUser = new Map();
  for (const seg of segments) {
    const uid = Number(seg.userId);
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(seg);
  }
  const rows = entries.map(e => {
    const segs = byUser.get(Number(e.userId)) || [];
    const pr = challengeProgress(segs);
    const last = segs.reduce((a, x) => {
      const t = x.createdAt || x.endedAt || null;
      return t && (!a || String(t) > String(a)) ? t : a;
    }, null);
    return { userId: Number(e.userId), name: e.name, enrolledAt: e.createdAt || null,
      distM: pr.distM, remainingM: pr.remainingM, completed: pr.completed,
      segmentsCount: segs.length, totalTimeMs: pr.totalTimeMs,
      paceMsPerKm: pr.paceMsPerKm, lastSegmentAt: last, segments: pr.segments };
  }).sort((a, b) => b.distM - a.distM || a.totalTimeMs - b.totalTimeMs
    || String(a.name).localeCompare(String(b.name)));
  return { status: 200, data: { ok: true, name: CHALLENGE_NAME, goalM: CHALLENGE_GOAL_M,
    startAt: CHALLENGE_START_AT, endAt: CHALLENGE_END_AT, now: Date.now(),
    entriesCount: rows.length,
    withProgressCount: rows.filter(r => r.distM > 0).length,
    completedCount: rows.filter(r => r.completed).length,
    progress: rows } };
}

// Modo caminadora (Orlan, 28 dic 2026, tras la muestra): sin GPS,
// el celular cuenta pasos con el acelerómetro y la distancia se
// estima pasos × zancada. La zancada la calcula el SERVIDOR desde la
// estatura (factor 0.55, el de la muestra: 171 cm → 0.94 m), no se
// confía en la distancia que mande el celular. El tramo se guarda en
// la misma tabla marcado source:'treadmill' (ver
// supabase/virtual_challenge_treadmill.sql), sin ajuste de bajada,
// recortado a lo que falta de 25 km con tiempo proporcional, igual
// que GPS y manual. Idempotencia: el celular manda un
// clientSegmentId único por tramo; si reintenta (se cortó la red y
// no supo si guardó), el servidor devuelve el tramo ya guardado y
// NO lo duplica. Aplica también a tramos GPS que lo manden.
const CHALLENGE_STRIDE_FACTOR = 0.55;
const CHALLENGE_CARRY = ['hand', 'pocket', 'armband'];
function challengeClientSegmentId(b) {
  const id = String((b && b.clientSegmentId) || '').trim();
  return /^[A-Za-z0-9_-]{8,80}$/.test(id) ? id : null;
}
async function virtualChallengeSegment(store, user, b) {
  requireUser(user);
  // Solo los inscritos guardan tramos (Orlan, 27 dic 2026).
  const entries = await store.challengeListEntries(CHALLENGE_KEY);
  if (!entries.some(e => Number(e.userId) === Number(user.id))) {
    throw err(403, 'Primero inscríbete al reto. Pica «Inscribirme» en esta página y luego guarda tus tramos.');
  }
  const isTreadmill = !!(b && b.source === 'treadmill');
  const clientSegmentId = challengeClientSegmentId(b);
  if (isTreadmill && !clientSegmentId) throw err(400, 'Falta el identificador del tramo. Vuelve a intentarlo desde la página del reto.');
  // Reintento de un tramo ya guardado: se confirma sin duplicar,
  // aunque ya haya completado o el reto haya cerrado entre tanto.
  if (clientSegmentId) {
    const prev = (await store.challengeListSegments(CHALLENGE_KEY))
      .find(x => Number(x.userId) === Number(user.id) && x.clientSegmentId === clientSegmentId);
    if (prev) {
      const st = await virtualChallengeState(store, user);
      st.data.saved = { distM: Math.round(prev.distM), rawDistM: Math.round(prev.rawDistM || prev.distM),
        timeMs: Math.round(prev.timeMs), adjSeconds: Number(prev.adjSeconds || 0),
        source: prev.source === 'manual' ? 'manual' : (prev.source === 'treadmill' ? 'treadmill' : 'gps'),
        clientSegmentId, trimmed: Number(prev.distM) < Number(prev.rawDistM || prev.distM), duplicate: true };
      return st;
    }
  }
  const now = Date.now();
  if (now < CHALLENGE_START_AT) throw err(403, 'El reto todavía no arranca. Empieza el lunes 28 de diciembre a las 12:00 a.m. hora de Ensenada.');
  if (now > CHALLENGE_END_AT) throw err(403, 'El reto ya cerró (sábado 2 de enero, 11:59 p.m. hora de Ensenada). Ya no se pueden guardar tramos.');
  const timeMs = Number(b.timeMs);
  if (!Number.isFinite(timeMs) || timeMs <= 0) throw err(400, 'No llegó el tiempo del tramo.');
  let distM = Number(b.distM);
  let dropM = Math.max(0, Math.min(2000, Number(b.dropM) || 0));
  if (isTreadmill) {
    // Caminadora: pasos y estatura mandan; la distancia se recalcula
    // aquí. Sin ajuste de bajada (no hay desnivel).
    dropM = 0;
    const steps = Number(b.steps);
    const heightCm = Number(b.heightCm);
    if (!CHALLENGE_CARRY.includes(String(b.carry || ''))) throw err(400, 'Elige dónde llevas el celular: en la mano, en la bolsa del short o en brazalete.');
    if (!Number.isInteger(steps) || steps < 50) throw err(400, 'Casi no se detectaron pasos en ese tramo. Lleva el celular en la mano, en la bolsa del short o en brazalete, no apoyado en la caminadora.');
    if (!Number.isFinite(heightCm) || heightCm < 120 || heightCm > 220) throw err(400, 'Escribe tu estatura en centímetros (ej. 170) para estimar tu zancada.');
    const strideM = (heightCm / 100) * CHALLENGE_STRIDE_FACTOR;
    distM = steps * strideM;
    // Cadencia imposible (sacudir el celular o datos inventados):
    // corriendo se va de ~120 a ~200 pasos/min; se deja margen.
    const cadence = steps / (timeMs / 60000);
    if (cadence > 240) throw err(400, 'Ese tramo marca pasos demasiado rápidos para ser corriendo. Revisa que el celular vaya contigo y no se esté sacudiendo solo.');
    if (cadence < 50) throw err(400, 'Ese tramo marca muy pocos pasos para el tiempo. Si te detuviste, guarda tramos más cortos.');
  }
  if (!Number.isFinite(distM) || distM < 100) throw err(400, 'El tramo es muy corto: mínimo 100 m para guardarlo.');
  if (distM > 30000) throw err(400, 'Ese tramo pasa de 30 km. Guárdalo en partes más chicas.');
  const speed = distM / (timeMs / 1000); // m/s
  // En caminadora la banda no pasa de ~25 km/h (6.9 m/s); con GPS se
  // deja el tope de siempre.
  if (speed > (isTreadmill ? 7.5 : 12)) throw err(400, isTreadmill
    ? 'Ese tramo marca un ritmo imposible en caminadora. Revisa tu estatura y que el celular vaya contigo.'
    : 'Ese tramo marca una velocidad imposible. Revisa tu GPS e inténtalo de nuevo.');
  if (speed < 0.3) throw err(400, 'Ese tramo tardó demasiado para la distancia. Si te detuviste, guarda tramos más cortos.');
  const mine = (await store.challengeListSegments(CHALLENGE_KEY)).filter(x => Number(x.userId) === Number(user.id));
  const alreadyM = mine.reduce((a, x) => a + Number(x.distM || 0), 0);
  const remainingM = CHALLENGE_GOAL_M - alreadyM;
  if (remainingM <= 0) throw err(409, 'Ya completaste los 25 km. Tu acumulado quedó cerrado.');
  // Recorte a lo que falta, con tiempo y ajuste proporcionales.
  const countedM = Math.min(distM, remainingM);
  const ratio = countedM / distM;
  const adjSeconds = Math.max(0, dropM - 15) * 0.4 * ratio;
  const seg = { distM: Math.round(countedM), rawDistM: Math.round(distM),
    timeMs: Math.round(timeMs * ratio), adjSeconds: Math.round(adjSeconds * 10) / 10,
    source: isTreadmill ? 'treadmill' : 'gps',
    ...(clientSegmentId ? { clientSegmentId } : {}),
    startedAt: b.startedAt ? new Date(Number(b.startedAt)).toISOString() : null,
    endedAt: b.endedAt ? new Date(Number(b.endedAt)).toISOString() : null };
  const added = await store.challengeAddSegment(CHALLENGE_KEY, user.id, seg);
  const st = await virtualChallengeState(store, user);
  // Dos guardados a la vez con el mismo clientSegmentId: el índice
  // único deja uno solo y aquí se reporta como ya guardado.
  st.data.saved = { ...seg, trimmed: countedM < distM, ...(added && added.duplicate ? { duplicate: true } : {}) };
  return st;
}

// Tramo manual del reto SOLO para el dueño (Orlan, 28 dic 2026): un
// inscrito corrió en caminadora, el GPS no marcó nada y mandó su
// evidencia por WhatsApp; Orlan le suma el tramo a mano desde
// «Avances (solo dueño)». Cuenta igual que un tramo GPS en
// acumulado, tiempo total y certificado, pero queda marcado
// source:'manual' (columna virtual_challenge_segments.source, ver
// supabase/virtual_challenge_manual.sql). Mismas reglas del reto:
// solo inscritos, dentro de la ventana, no pasar de 25 km (se
// recorta a lo que falta, tiempo proporcional, como el GPS) y si ya
// completó no se agrega nada. Sin ajuste de bajada: en caminadora
// no hay desnivel.
async function virtualChallengeManualSegment(store, user, b) {
  requireOwner(user);
  const userId = Number(b && b.userId);
  if (!Number.isInteger(userId) || userId <= 0) throw err(400, 'Falta el inscrito al que se le suma el tramo.');
  const entries = await store.challengeListEntries(CHALLENGE_KEY);
  const entry = entries.find(e => Number(e.userId) === userId);
  if (!entry) throw err(404, 'Esa persona ya no está inscrita en el reto.');
  const now = Date.now();
  if (now < CHALLENGE_START_AT) throw err(403, 'El reto todavía no arranca. Empieza el lunes 28 de diciembre a las 12:00 a.m. hora de Ensenada.');
  if (now > CHALLENGE_END_AT) throw err(403, 'El reto ya cerró (sábado 2 de enero, 11:59 p.m. hora de Ensenada). Ya no se pueden agregar tramos.');
  const distM = Number(b.distM);
  const timeMs = Number(b.timeMs);
  if (!Number.isFinite(distM) || distM < 100) throw err(400, 'El tramo es muy corto: mínimo 100 m (0.10 km). Revisa los km de la evidencia.');
  if (distM > 30000) throw err(400, 'Ese tramo pasa de 30 km. Agrégalo en partes más chicas.');
  if (!Number.isFinite(timeMs) || timeMs <= 0) throw err(400, 'Falta el tiempo del tramo. Escríbelo como minutos:segundos o hh:mm:ss.');
  const speed = distM / (timeMs / 1000); // m/s
  if (speed > 12) throw err(400, 'Ese tramo marca una velocidad imposible. Revisa los km y el tiempo de la evidencia.');
  if (speed < 0.3) throw err(400, 'Ese tramo tardó demasiado para la distancia. Revisa los km y el tiempo de la evidencia.');
  const segs = (await store.challengeListSegments(CHALLENGE_KEY)).filter(x => Number(x.userId) === userId);
  const alreadyM = segs.reduce((a, x) => a + Number(x.distM || 0), 0);
  const remainingM = CHALLENGE_GOAL_M - alreadyM;
  if (remainingM <= 0) throw err(409, entry.name + ' ya completó los 25 km. Su acumulado quedó cerrado y no se le puede agregar más.');
  // Recorte a lo que falta, con tiempo proporcional (igual que GPS).
  const countedM = Math.min(distM, remainingM);
  const ratio = countedM / distM;
  const seg = { distM: Math.round(countedM), rawDistM: Math.round(distM),
    timeMs: Math.round(timeMs * ratio), adjSeconds: 0, source: 'manual',
    startedAt: new Date(now - Math.round(timeMs * ratio)).toISOString(),
    endedAt: new Date(now).toISOString() };
  await store.challengeAddSegment(CHALLENGE_KEY, userId, seg);
  const pr = await virtualChallengeProgress(store, user);
  pr.data.saved = { ...seg, userId, name: entry.name, trimmed: countedM < distM };
  pr.data.message = 'Tramo manual agregado a ' + entry.name + ': ' + (seg.distM / 1000).toFixed(2) + ' km'
    + (countedM < distM ? ' (se recortó a lo que le faltaba para los 25 km)' : '') + '.';
  return pr;
}


async function dispatch(route, req) {
  const store = getStore();
  const ip = (req && req.ip) || 'local';
  const user = await currentUser(store, req.token);
  const b = req.body || {};
  switch (route) {
    case 'register': return register(store, b, ip);
    case 'login': return login(store, b, ip);
    case 'password-forgot': return requestPasswordReset(store, b, ip);
    case 'password-reset': return resetPassword(store, b, ip);
    case 'owner-reset-link': return ownerResetLink(store, user, b);
    case 'auth-status': return authStatus(store, req.token);
    // Recompensas (2026-11-20): referidos + primeros 100 atletas.
    case 'rewards': { requireUser(user); return { status: 200, data: await getRewards(store, user) }; }
    case 'rewards-check': { requireUser(user); return rewardsCheck(store, user); }
    case 'referral-info': return { status: 200, data: await referralInfo(store, req.query.code) };
    case 'store-get': return getPhotoStore(store, req.query);
    case 'store-update': return updateStore(store, user, b);
    case 'store-photo-upload': return uploadStorePhoto(store, user, b);
    case 'store-photo': return storePhotoFile(store, req.query);
    case 'list-events': return listEvents(store, user);
    case 'create-event': return createEvent(store, user, b);
    case 'get-event': return getEvent(store, user, req.query.eventId, req.query);
    case 'upload-photo': return uploadPhoto(store, user, b);
    case 'backfill-thumbs': return backfillThumbs(store, user, b);
    case 'subscribe-photo-alert': return subscribePhotoAlert(store, user, b);
    case 'photo-meta': return photoMeta(store, req.query);
    case 'shared-cart': return sharedCart(store, req.query);
    case 'search': return searchBib(store, user, req.query);
    case 'claim': return claimPhotos(store, user, b, false);
    // Compra simulada DESACTIVADA: con Clip real, /api/purchase dejaba
    // descargar sin pagar. El cobro es POST /api/checkout-create.
    case 'purchase': throw err(410, 'El pago ahora es con Clip. Usa el botón "Pagar y descargar".');
    case 'my-photos': return listPurchases(store, user);
    case 'remove-download': return removeDownload(store, user, b);
    case 'sales': return listSales(store, user);
    case 'track-view': return trackView(store, user, b);
    case 'stats': return listStats(store, user);
    case 'set-free-mode': return setFreeMode(store, user, b);
    case 'set-event-hidden': return setEventHidden(store, user, b);
    case 'set-event-upcoming': return setEventUpcoming(store, user, b);
    case 'set-tip': return setTip(store, user, b);
    case 'update-photo': return updatePhoto(store, user, b);
    case 'delete-photo': return deletePhoto(store, user, req.query.photoId || b.photoId);
    case 'delete-event': return deleteEvent(store, user, b);
    case 'upload-cover': return uploadCover(store, user, b);
    case 'cover-file': return coverFile(store, user, req.query.eventId);
    case 'read-bib': return readBib(store, user, b);
    case 'face-search': return faceSearch(store, user, b, ip);
    case 'face-search-instant': return faceSearchInstant(store, user, b, ip);
    case 'index-photo-faces': return indexPhotoFaces(store, user, b);
    case 'checkout-create': return createCheckout(store, user, b);
    case 'checkout-create-cart': return createCartCheckout(store, user, b);
    case 'checkout-create-package': return createPackageCheckout(store, user, b);
    case 'checkout-return': return checkoutReturn(store, req.query);
    case 'checkout-status': return checkoutStatus(store, user, b);
    case 'my-pending-payments': return myPendingPayments(store, user);
    case 'clip-webhook': return clipWebhook(store, b, req.query);
    case 'validate-discount-code': return validateDiscountCode(store, user, b, ip);
    case 'create-discount-code': return createDiscountCode(store, user, b);
    case 'generate-discount-codes': return generateDiscountCodes(store, user, b);
    case 'list-discount-codes': return listDiscountCodes(store, user, b);
    case 'deactivate-discount-code': return deactivateDiscountCode(store, user, b);
    case 'set-event-price': return setEventPrice(store, user, b);
    case 'set-package-price': return setPackagePrice(store, user, b);
    case 'approve-photographer': return approvePhotographer(store, user, b);
    case 'list-photographers': return listPhotographers(store, user);
    case 'create-announcement': return createAnnouncement(store, user, b);
    case 'list-announcements': return listAnnouncements(store, user);
    case 'mark-announcements-read': return markAnnouncementsRead(store, user);
    // Notificaciones push web (2026-11-30).
    case 'push-subscribe': return pushSubscribe(store, user, b);
    case 'push-unsubscribe': return pushUnsubscribe(store, user, b);
    case 'push-test': return pushTest(store, user);
    case 'push-status': return pushStatus(store, user);
    case 'submit-application': return submitApplication(store, b);
    case 'list-applications': return listApplications(store, user);
    case 'review-application': return reviewApplication(store, user, b);
    case 'invite-status': return inviteStatus(store, req.query);
    case 'set-payout-clabe': return setPayoutClabe(store, user, b);
    case 'payouts-summary': return payoutsSummary(store, user);
    case 'payouts-mark-paid': return markPayoutPaid(store, user, b);
    case 'payouts-history': return payoutsHistory(store, user);
    case 'my-earnings': return myEarnings(store, user);
    case 'request-quality': return requestQuality(store, user, b);
    case 'quality-requests': return listQualityRequests(store, user);
    case 'quality-request-sent': return markQualitySent(store, user, b);
    case 'suggest-event': return suggestEvent(store, user, b);
    case 'event-suggestions': return listEventSuggestions(store, user);
    case 'review-event-suggestion': return reviewEventSuggestion(store, user, b);
    case 'join-event': return joinEvent(store, user, b);
    case 'leave-event': return leaveEvent(store, user, b);
    case 'event-participants': return eventParticipants(store, user, req.query);
    case 'set-display-name': return setDisplayName(store, user, b);
    case 'set-my-event-price': return setMyEventPrice(store, user, b);
    case 'plan-status': return planStatus(store, user);
    case 'plan-select': return planSelect(store, user, b);
    case 'extra-block-buy': return extraBlockBuy(store, user);
    case 'plan-payment-create': return planPaymentCreate(store, user, b);
    case 'plan-payment-status': return planPaymentStatus(store, user, b);
    case 'plan-payment-mark-paid': return planPaymentMarkPaid(store, user, b);
    case 'plan-payments': return planPayments(store, user);
    case 'approve-organizer': return approveOrganizer(store, user, b);
    case 'set-organizer-whatsapp': return setOrganizerWhatsapp(store, user, b);
    case 'set-organizer-payment': return setOrganizerPayment(store, user, b);
    case 'list-organizers': return listOrganizers(store, user);
    case 'count-users': return countUsers(store, user);
    case 'race-create': return createRace(store, user, b);
    case 'race-update': return updateRace(store, user, b);
    case 'race-delete': return deleteRace(store, user, b);
    case 'race-cover-upload': return uploadRaceCover(store, user, b);
    case 'race-cover-file': return raceCoverFile(store, user, req.query.raceId);
    case 'races': return listRaces(store, user);
    case 'race-get': return getRace(store, user, req.query);
    case 'registration-checkout-create': return createRegistrationCheckout(store, user, b);
    case 'registration-checkout-status': return registrationCheckoutStatus(store, user, b);
    case 'registration-waiver': return signRegistrationWaiver(store, user, b);
    case 'race-coupon-create': return createRaceCoupon(store, user, b);
    case 'list-race-coupons': return listRaceCoupons(store, user, req.query);
    case 'deactivate-race-coupon': return deactivateRaceCoupon(store, user, b);
    case 'validate-race-coupon': return validateRaceCoupon(store, user, b, ip);
    case 'registration-ticket': return registrationTicket(store, user, req.query);
    case 'kit-deliver': return kitDeliver(store, user, b);
    case 'registration-manual': return createManualRegistration(store, user, b);
    case 'registration-import': return importRegistrations(store, user, b);
    case 'onsite-sale': return createOnsiteSale(store, user, b);
    case 'onsite-fee-status': return onsiteFeeStatus(store, user, b);
    case 'onsite-fee-create': return onsiteFeeCreate(store, user, b);
    case 'onsite-fee-mark-paid': return onsiteFeeMarkPaid(store, user, b);
    case 'onsite-fee-payments': return onsiteFeePayments(store, user);
    case 'race-result-set': return setRaceResult(store, user, b);
    case 'race-results-import': return importRaceResults(store, user, b);
    case 'race-results-publish': return publishRaceResults(store, user, b);
    case 'race-results': return getRaceResults(store, user, req.query);
    case 'registration-certificate': return registrationCertificate(store, user, req.query);
    // Cronometraje QR privado (2026-12-10): evento de prueba, solo el dueño.
    case 'timing-requests': return listTimingRequests(store, user);
    case 'timing-request-activate': return activateTimingRequest(store, user, b);
    case 'timing-request-reject': return rejectTimingRequest(store, user, b);
    case 'photo-requests': return listPhotoRequests(store, user);
    case 'photo-request-activate': return activatePhotoRequest(store, user, b);
    case 'photo-request-reject': return rejectPhotoRequest(store, user, b);
    case 'timing-events': return listTimingEvents(store, user);
    case 'timing-event-create': return createTimingEvent(store, user, b);
    case 'timing-event-update': return updateTimingEvent(store, user, b);
    case 'timing-event-get': return getTimingEvent(store, user, req.query);
    case 'timing-event-delete': return deleteTimingEvent(store, user, b);
    case 'timing-runners-generate': return generateTimingRunners(store, user, b);
    case 'timing-runner-add': return addTimingRunner(store, user, b);
    case 'timing-runner-update': return updateTimingRunner(store, user, b);
    case 'timing-runner-delete': return deleteTimingRunner(store, user, b);
    case 'timing-runners-bulk': return bulkTimingRunners(store, user, b);
    case 'timing-scan': return scanTiming(store, user, b);
    case 'timing-scan-delete': return deleteTimingScan(store, user, b);
    case 'timing-event-finish': return finishTimingEvent(store, user, b);
    case 'timing-event-start': return startTimingEvent(store, user, b);
    case 'timing-share': return getTimingShare(store, user, req.query);
    case 'timing-results': return getTimingResults(store, user, req.query);
    // Consulta pública de tiempos (2026-12-11): sin sesión, solo
    // eventos con el interruptor del dueño encendido.
    case 'timing-public-events': return listPublicTimingEvents(store);
    case 'timing-public-result': return publicTimingResult(store, req.query);
    case 'my-registrations': return myRegistrations(store, user);
    case 'organizer-races': return organizerRaces(store, user);
    case 'race-registrations': return raceRegistrations(store, user, req.query);
    case 'organizer-payout-request': return requestOrganizerPayout(store, user, b);
    case 'organizer-payouts': return organizerPayouts(store, user);
    case 'organizer-payout-requests': return listOrganizerPayoutRequests(store, user);
    case 'organizer-payout-mark-paid': return markOrganizerPayoutPaid(store, user, b);
    case 'organizer-payout-receipt-upload': return uploadOrganizerPayoutReceipt(store, user, b);
    case 'organizer-payout-receipt-file': return organizerPayoutReceiptFile(store, user, req.query.payoutId);
    case 'virtual-join': return virtualJoin(store,b);
    case 'virtual-update': return virtualUpdate(store,b);
    case 'virtual-state': return virtualGet(store);
    case 'virtual-challenge-state': return virtualChallengeState(store, user);
    case 'virtual-challenge-segment': return virtualChallengeSegment(store, user, b);
    case 'virtual-challenge-enroll': return virtualChallengeEnroll(store, user, b);
    case 'virtual-challenge-remove': return virtualChallengeRemove(store, user, b);
    case 'virtual-challenge-progress': return virtualChallengeProgress(store, user);
    case 'virtual-challenge-manual-segment': return virtualChallengeManualSegment(store, user, b);
    case 'photo-file': return photoFile(store, user, req.query.id, req);
    // Fondo limpio del hero: sin parámetros a propósito (ver heroPhotoFile).
    case 'hero-photo': return heroPhotoFile(store);
    default: throw err(404, 'Ruta no encontrada: ' + route);
  }
}

module.exports = { dispatch, err, cartTotals, singleDiscountForPosition, splitAmount, splitSale, splitRewardSale, splitDownload, PLANS, MIN_PHOTO_PRICE_MXN, PLAN_GRACE_DAYS, PLAN_MONTH_DAYS, PLAN_PENDING_EXPIRY_DAYS, effectivePlan, activatePlan, makeReferralCode, referralLink, referralShareLink, early100ShareText, referralInviteShareText, photographerShareText, ogMetaForRef, ogMetaForEvent, DEFAULT_OG, resolveReferrer, generateRewardCoupon, maybeGrantReferralCoupon, maybeGrantEarlyCoupon, ensureEarly100Notice, rewardsCheck, getRewards, referralInfo, maybeGrantPhotographerRewards, maybeApplyFreeSale, PHOTOG_REWARD_MILESTONE, PHOTOG_REWARD_PER_BLOCK, PHOTOG_REWARD_REFERRAL_STARS, EARLY100_NOTIF_TITLE, EARLY100_NOTIF_BODY, PACKAGE_SIZE, PACKAGE_DISCOUNT, PACKAGE_MIN_PHOTOS, validPackagePrice, packagePriceFrom, packageOfferFor, SINGLE_TIERS, CART_MAX_TOTAL, CART_MAX_ITEMS, CLIP_FEE_RATE, ORLAN_FEE_RATE, PAYOUT_DUE_HOURS, ONSITE_FEE_ZONES, ONSITE_FEE_ZONE_LABELS, onsiteFeeAmountFor, makeInviteToken, inviteIsValid, INVITE_TTL_MS, displayNameFor, photoOwnerId, discountCodePrefix, makeDiscountCode, DISCOUNT_CODE_CHARS, DISCOUNT_CODE_SUFFIX_LEN, validMaxUses, validDiscountPercent, grossUpRegTotal, effectiveDistancePrice, raceCategory, categoryForDistance, normalizeCategories, distanceHasCustomCategories, distanceIsGeneralCategory, distanceIsLegacyGeneralRange, timingCategoriesForRace, ageAtDate, nextBib, raceIsOpen, ticketCodeFor, parseTicketCode, parseFinishTime, formatFinishTime, computeResults, resultInfoFor, parseResultsCsv, parseRegistrationsCsv, parseTimingCode, isDisabilityCategory, resolveTimingScannedAt, computeTimingResults, DEFAULT_TIMING_CATEGORIES, timingCategoryForAge, buildTimingWhatsAppText, formatTimingDateEs };
