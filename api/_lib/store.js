'use strict';
// Capa de datos con dos adaptadores y la misma interfaz:
//
// 1) Archivo local (por defecto, sin variables de entorno):
//    guarda en data/db.json y data/uploads/. Sirve para probar en local.
//    EN VERCEL NO SIRVE COMO DATO COMPARTIDO: el sistema de archivos de
//    las funciones serverless es efímero y no se comparte entre usuarios.
//    Es solo para desarrollo local.
//
// 2) Supabase (producción en Vercel): pon SUPABASE_URL y
//    SUPABASE_SERVICE_ROLE_KEY en las variables de entorno de Vercel y
//    crea las tablas con supabase/schema.sql. Ahí sí los datos se comparten
//    entre todos los usuarios y persisten. Las fotos van al bucket "photos".
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

// ---------------- Adaptador de archivo local ----------------
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (_) {
    return { users: [], events: [], photos: [], downloads: [], payments: [], views: [], payouts: [], announcements: [], faceIndex: [], races: [], registrations: [], organizerPayouts: [], timingEvents: [], timingRunners: [], timingScans: [], seq: { user: 1, event: 1, photo: 1, download: 1, payment: 1, view: 1, payout: 1, announcement: 1, face: 1, race: 1, registration: 1, organizerPayout: 1, timingEvent: 1, timingRunner: 1, timingScan: 1, eventSuggestion: 1, qualityRequest: 1 } };
  }
}
function saveDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function nextId(db, kind) { if (!db.seq) db.seq = {}; if (!db.seq[kind]) db.seq[kind] = 1; const id = db.seq[kind]; db.seq[kind] += 1; return id; }

const fileStore = {
  kind: 'file',
  async photographerExists() { return loadDb().users.some(u => u.role === 'photographer'); },
  async createUser(u) { const db = loadDb(); const row = { id: nextId(db, 'user'), createdAt: new Date().toISOString(), ...u }; db.users.push(row); saveDb(db); return row; },
  async findUserByEmail(email) { return loadDb().users.find(u => u.email.toLowerCase() === String(email).toLowerCase()) || null; },
  async findUserById(id) { return loadDb().users.find(u => u.id === Number(id)) || null; },
  // Lote (panel rápido 2026-11-19): varios usuarios en una sola pasada,
  // en vez de un findUserById por comprador.
  async findUsersByIds(ids) { const set = new Set((ids || []).map(Number).filter(Boolean)); return loadDb().users.filter(u => set.has(u.id)); },
  async updateUserPassword(id, passwordHash) { const db = loadDb(); const u = db.users.find(x => x.id === Number(id)); if (!u) return null; u.passwordHash = passwordHash; saveDb(db); return u; },
  async setTipClabe(userId, clabe) { const db = loadDb(); const u = db.users.find(x => x.id === Number(userId)); if (!u) return null; u.tipClabe = clabe; saveDb(db); return u; },
  async setPayoutClabe(userId, clabe) { const db = loadDb(); const u = db.users.find(x => x.id === Number(userId)); if (!u) return null; u.payoutClabe = clabe; saveDb(db); return u; },
  // Todos los fotógrafos (dueño incluido) con sus datos de aprobación.
  async listPhotographers() { return loadDb().users.filter(u => u.role === 'photographer').sort((a, b) => a.id - b.id); },
  // Usuarios por rol (fan-out push de avisos, 2026-12-07): solo ids.
  async listUsersByRole(role) { return loadDb().users.filter(u => u.role === role).sort((a, b) => a.id - b.id).map(u => ({ id: u.id })); },
  // Conteo de cuentas por rol (panel del dueño, 2026-12-05): total +
  // desglose. "otros" agrupa cualquier rol distinto de los tres
  // conocidos, así el total siempre es la suma del desglose.
  async countUsersByRole() {
    const c = { total: 0, fotografos: 0, atletas: 0, organizadores: 0, otros: 0 };
    for (const u of loadDb().users) {
      c.total++;
      if (u.role === 'photographer') c.fotografos++;
      else if (u.role === 'athlete') c.atletas++;
      else if (u.role === 'organizer') c.organizadores++;
      else c.otros++;
    }
    return c;
  },
  async updateUser(id, patch) { const db = loadDb(); const u = db.users.find(x => x.id === Number(id)); if (!u) return null; Object.assign(u, patch); saveDb(db); return u; },
  // ---- Recompensas (2026-11-20) ----
  async getUserByReferralCode(code) {
    const want = String(code || '').trim().toUpperCase();
    if (!want) return null;
    return loadDb().users.find(u => String(u.referralCode || '').toUpperCase() === want) || null;
  },
  async countReferralsByUser(userId) { return loadDb().users.filter(u => Number(u.referredBy) === Number(userId)).length; },
  async listReferredUsers(userId) { return loadDb().users.filter(u => Number(u.referredBy) === Number(userId)).sort((a, b) => a.id - b.id).map(u => ({ id: u.id, name: u.name, createdAt: u.createdAt })); },
  async getRewardCoupon(userId, kind) {
    const db = loadDb();
    return (db.discountCodes || []).find(x => Number(x.createdBy) === Number(userId) && x.isReward && String(x.rewardKind || '') === String(kind || '')) || null;
  },
  // ¿Está entre los primeros 100 atletas por orden de registro (id)?
  async isEarlyAthlete(userId) {
    const athletes = loadDb().users.filter(u => u.role === 'athlete').sort((a, b) => a.id - b.id).slice(0, 100);
    return athletes.some(u => Number(u.id) === Number(userId));
  },
  // ---- Recompensas para FOTÓGRAFOS (2026-11-20) ----
  // Ventas pagadas de UN fotógrafo: descargas con amount > 0 de fotos
  // suyas (quien la subió; en fotos viejas sin photographer_id, el
  // creador del evento). Las quitadas de "Mis fotos" también cuentan:
  // la venta se hizo igual (como en photographerEarnings).
  async countPaidSalesByPhotographer(photographerId) {
    const db = loadDb();
    const evById = new Map((db.events || []).map(e => [e.id, e]));
    const photoById = new Map((db.photos || []).map(p => [p.id, p]));
    let n = 0;
    for (const d of (db.downloads || [])) {
      if (Number(d.amount || 0) <= 0) continue;
      const p = photoById.get(Number(d.photoId));
      if (!p) continue;
      const owner = p.photographerId != null ? Number(p.photographerId) : (evById.get(p.eventId) ? Number(evById.get(p.eventId).photographerId) : null);
      if (owner === Number(photographerId)) n++;
    }
    return n;
  },
  // Fotógrafos invitados por este usuario, con si cada uno ya hizo su
  // primera venta pagada (eso es lo que da la estrella).
  async listReferredPhotographersWithSale(userId) {
    const db = loadDb();
    const referred = db.users.filter(u => Number(u.referredBy) === Number(userId) && u.role === 'photographer').sort((a, b) => a.id - b.id);
    const out = [];
    for (const r of referred) out.push({ id: r.id, name: r.name, createdAt: r.createdAt, hasSold: (await this.countPaidSalesByPhotographer(r.id)) > 0 });
    return out;
  },
  // Descuenta UNA venta sin comisión del banco, solo si hay. Devuelve
  // true si se descontó. La lectura y el guardado son síncronos
  // seguidos en este adaptador, así que no hay carrera dentro del
  // proceso.
  async consumeFreeSale(userId) {
    const db = loadDb();
    const u = db.users.find(x => x.id === Number(userId));
    if (!u || Number(u.freeSalesBank || 0) <= 0) return false;
    u.freeSalesBank = Number(u.freeSalesBank || 0) - 1;
    saveDb(db);
    return true;
  },
  async getDownloadByUserPhoto(userId, photoId) {
    return loadDb().downloads.find(d => d.userId === Number(userId) && d.photoId === Number(photoId)) || null;
  },
  // ---- Eventos compartidos ----
  // Un fotógrafo entra a un evento creado por otro (o por el dueño) y
  // vende SUS fotos ahí a SU precio. Re-unirse solo actualiza el precio.
  async joinEvent(eventId, photographerId, priceMxn) {
    const db = loadDb();
    if (!db.eventPhotographers) db.eventPhotographers = [];
    const row = db.eventPhotographers.find(x => x.eventId === Number(eventId) && x.photographerId === Number(photographerId));
    if (row) { row.priceMxn = priceMxn; saveDb(db); return row; }
    const r = { eventId: Number(eventId), photographerId: Number(photographerId), priceMxn, joinedAt: new Date().toISOString() };
    db.eventPhotographers.push(r); saveDb(db); return r;
  },
  async leaveEvent(eventId, photographerId) {
    const db = loadDb();
    const before = (db.eventPhotographers || []).length;
    db.eventPhotographers = (db.eventPhotographers || []).filter(x => !(x.eventId === Number(eventId) && x.photographerId === Number(photographerId)));
    saveDb(db); return before - db.eventPhotographers.length;
  },
  async listParticipants(eventId) { return (loadDb().eventPhotographers || []).filter(x => x.eventId === Number(eventId)); },
  // Lote (panel rápido 2026-11-19): TODAS las filas de participantes en
  // una sola pasada, en vez de una consulta por evento (N+1).
  async listAllParticipants() { return (loadDb().eventPhotographers || []).slice(); },
  async getParticipant(eventId, photographerId) { return (loadDb().eventPhotographers || []).find(x => x.eventId === Number(eventId) && x.photographerId === Number(photographerId)) || null; },
  // Precio de paquete del fotógrafo en el evento (2026-12-29): null =
  // no ofrece paquete. Crea la fila si no existe (creador sin fila) con
  // el precio de foto que se pase, sin pisar el precio de foto guardado.
  async setParticipantPackagePrice(eventId, photographerId, packagePriceMxn, fallbackPriceMxn) {
    const db = loadDb();
    if (!db.eventPhotographers) db.eventPhotographers = [];
    let row = db.eventPhotographers.find(x => x.eventId === Number(eventId) && x.photographerId === Number(photographerId));
    if (!row) { row = { eventId: Number(eventId), photographerId: Number(photographerId), priceMxn: fallbackPriceMxn, joinedAt: new Date().toISOString() }; db.eventPhotographers.push(row); }
    row.packagePriceMxn = packagePriceMxn;
    saveDb(db); return row;
  },
  async listJoinedEventIds(photographerId) { return (loadDb().eventPhotographers || []).filter(x => x.photographerId === Number(photographerId)).map(x => x.eventId); },
  // ---- Sugerir evento + álbum oficial (2026-12-13) ----
  async createEventSuggestion(s) { const db = loadDb(); if (!db.eventSuggestions) db.eventSuggestions = []; const row = { id: nextId(db, 'eventSuggestion'), status: 'pending', eventId: null, createdAt: new Date().toISOString(), reviewedAt: null, ...s }; db.eventSuggestions.push(row); saveDb(db); return row; },
  async listEventSuggestions() { return (loadDb().eventSuggestions || []).slice().sort((a, b) => b.id - a.id); },
  async getEventSuggestion(id) { return (loadDb().eventSuggestions || []).find(x => x.id === Number(id)) || null; },
  async updateEventSuggestion(id, patch) { const db = loadDb(); const r = (db.eventSuggestions || []).find(x => x.id === Number(id)); if (!r) return null; Object.assign(r, patch); saveDb(db); return r; },
  async createQualityRequest(r) { const db = loadDb(); if (!db.qualityRequests) db.qualityRequests = []; const row = { id: nextId(db, 'qualityRequest'), status: 'pending', createdAt: new Date().toISOString(), sentAt: null, ...r }; db.qualityRequests.push(row); saveDb(db); return row; },
  async listQualityRequests() { return (loadDb().qualityRequests || []).slice().sort((a, b) => b.id - a.id); },
  async getQualityRequest(id) { return (loadDb().qualityRequests || []).find(x => x.id === Number(id)) || null; },
  async updateQualityRequest(id, patch) { const db = loadDb(); const r = (db.qualityRequests || []).find(x => x.id === Number(id)); if (!r) return null; Object.assign(r, patch); saveDb(db); return r; },
  async setDisplayName(userId, name) { const db = loadDb(); const u = db.users.find(x => x.id === Number(userId)); if (!u) return null; u.displayName = name; saveDb(db); return u; },
  async setStorePhoto(userId, f) { const db = loadDb(); const u = db.users.find(x => x.id === Number(userId)); if (!u) return null; fs.mkdirSync(UPLOAD_DIR, { recursive: true }); if (u.storePhotoPath) { try { fs.unlinkSync(u.storePhotoPath); } catch (_) {} } const ext = f.mimeType === 'image/png' ? 'png' : 'jpg'; const photoPath = path.join(UPLOAD_DIR, `store-photo-${userId}-${Date.now()}.${ext}`); fs.writeFileSync(photoPath, f.fileBuffer); u.storePhotoPath = photoPath; saveDb(db); return photoPath; },
  async getStorePhoto(userId) { const u = await this.findUserById(userId); if (!u || !u.storePhotoPath) return null; try { return { bytes: fs.readFileSync(u.storePhotoPath), mimeType: String(u.storePhotoPath).endsWith('.png') ? 'image/png' : 'image/jpeg' }; } catch (_) { return null; } },
  async listEvents() { return loadDb().events.slice().sort((a, b) => b.id - a.id).map(e => ({ ...e, photoCount: loadDb().photos.filter(p => p.eventId === e.id).length })); },
  async getEvent(id) { return loadDb().events.find(e => e.id === Number(id)) || null; },
  // Lote (panel rápido 2026-11-19): varios eventos en una sola pasada.
  async listEventsByIds(ids) { const set = new Set((ids || []).map(Number).filter(Boolean)); const db = loadDb(); return db.events.filter(e => set.has(e.id)).map(e => ({ ...e, photoCount: db.photos.filter(p => p.eventId === e.id).length })); },
  // Lote (panel rápido 2026-11-19): ids de los álbumes ya caducados
  // (fecha del evento + 60 días <= hoy), sin listar todos los eventos
  // ni contar sus fotos. cutoff es 'YYYY-MM-DD' (hoy - 60 días, UTC).
  async listExpiredEventIds(cutoff) { return loadDb().events.filter(e => e.eventDate && String(e.eventDate).slice(0, 10) <= String(cutoff)).map(e => e.id); },
  async createEvent(e) { const db = loadDb(); const row = { id: nextId(db, 'event'), freeMode: true, priceMxn: 20, createdAt: new Date().toISOString(), ...e }; db.events.push(row); saveDb(db); return row; },
  async updateEvent(id, patch) { const db = loadDb(); const e = db.events.find(x => x.id === Number(id)); if (!e) return null; Object.assign(e, patch); saveDb(db); return e; },
  async deleteEvent(id) { const db = loadDb(); const ev = db.events.find(x => x.id === Number(id)); db.eventPhotographers = (db.eventPhotographers || []).filter(x => x.eventId !== Number(id)); db.photoAlerts = (db.photoAlerts || []).filter(x => x.eventId !== Number(id)); const gone = db.photos.filter(p => p.eventId === Number(id)); for (const p of gone) { if (p.filePath) { try { fs.unlinkSync(p.filePath); } catch (_) {} } if (p.thumbPath) { try { fs.unlinkSync(p.thumbPath); } catch (_) {} } } if (ev && ev.coverPath) { try { fs.unlinkSync(ev.coverPath); } catch (_) {} } db.faceIndex = (db.faceIndex || []).filter(x => x.eventId !== Number(id)); db.events = db.events.filter(e => e.id !== Number(id)); db.photos = db.photos.filter(p => p.eventId !== Number(id)); saveDb(db); return { photos: gone.length }; },
  async setEventCover(id, f) { const db = loadDb(); const ev = db.events.find(x => x.id === Number(id)); if (!ev) return null; fs.mkdirSync(UPLOAD_DIR, { recursive: true }); if (ev.coverPath) { try { fs.unlinkSync(ev.coverPath); } catch (_) {} } const ext = f.mimeType === 'image/png' ? 'png' : 'jpg'; const coverPath = path.join(UPLOAD_DIR, `cover-${id}-${Date.now()}.${ext}`); fs.writeFileSync(coverPath, f.fileBuffer); ev.coverPath = coverPath; saveDb(db); return coverPath; },
  async getEventCover(id) { const ev = await this.getEvent(id); if (!ev || !ev.coverPath) return null; try { return { bytes: fs.readFileSync(ev.coverPath), mimeType: String(ev.coverPath).endsWith('.png') ? 'image/png' : 'image/jpeg' }; } catch (_) { return null; } },
  async setRaceCover(id, f) { const db = loadDb(); const r = (db.races || []).find(x => x.id === Number(id)); if (!r) return null; fs.mkdirSync(UPLOAD_DIR, { recursive: true }); if (r.coverPath) { try { fs.unlinkSync(r.coverPath); } catch (_) {} } const ext = f.mimeType === 'image/png' ? 'png' : 'jpg'; const coverPath = path.join(UPLOAD_DIR, `race-cover-${id}-${Date.now()}.${ext}`); fs.writeFileSync(coverPath, f.fileBuffer); r.coverPath = coverPath; saveDb(db); return coverPath; },
  async getRaceCover(id) { const r = await this.getRace(id); if (!r || !r.coverPath) return null; try { return { bytes: fs.readFileSync(r.coverPath), mimeType: String(r.coverPath).endsWith('.png') ? 'image/png' : 'image/jpeg' }; } catch (_) { return null; } },
  // Comprobante de pago del organizador (2026-11-29): mismo patrón que
  // la portada de carrera, pero el archivo es privado (lo sirve el
  // servidor solo al dueño o al organizador dueño de ese pago).
  async setOrganizerPayoutReceipt(id, f) { const db = loadDb(); const p = (db.organizerPayouts || []).find(x => x.id === Number(id)); if (!p) return null; fs.mkdirSync(UPLOAD_DIR, { recursive: true }); if (p.receiptPath) { try { fs.unlinkSync(p.receiptPath); } catch (_) {} } const ext = f.mimeType === 'image/png' ? 'png' : 'jpg'; const receiptPath = path.join(UPLOAD_DIR, `payout-receipt-${id}-${Date.now()}.${ext}`); fs.writeFileSync(receiptPath, f.fileBuffer); p.receiptPath = receiptPath; saveDb(db); return receiptPath; },
  async getOrganizerPayoutReceipt(id) { const p = await this.getOrganizerPayout(id); if (!p || !p.receiptPath) return null; try { return { bytes: fs.readFileSync(p.receiptPath), mimeType: String(p.receiptPath).endsWith('.png') ? 'image/png' : 'image/jpeg' }; } catch (_) { return null; } },
  async listPhotos(eventId) { return loadDb().photos.filter(p => p.eventId === Number(eventId)); },
  // Lista TODOS los ids de fotos de un evento (sin tope): el adaptador de
  // Supabase pagina con .range() porque PostgREST limita a 1,000 filas y
  // listPhotos() se queda en las primeras 1,000 (maratón >2,000 fotos).
  async listAllPhotoIds(eventId) { return loadDb().photos.filter(p => p.eventId === Number(eventId)).map(p => p.id); },
  // Lote (panel rápido 2026-11-19): las fotos de varios eventos (o de
  // varias fotos por id) en una sola pasada, en vez de una consulta por
  // evento/foto.
  async listPhotosByEventIds(ids) { const set = new Set((ids || []).map(Number).filter(Boolean)); return loadDb().photos.filter(p => set.has(p.eventId)); },
  async listPhotosByIds(ids) { const set = new Set((ids || []).map(Number).filter(Boolean)); return loadDb().photos.filter(p => set.has(p.id)); },
  // Lote (panel rápido 2026-11-19): cuántas fotos tiene cada evento, en
  // una sola pasada (el adaptador de Supabase lo hace con una consulta).
  async listPhotoCountsByEvent() { const counts = new Map(); for (const p of loadDb().photos) counts.set(p.eventId, (counts.get(p.eventId) || 0) + 1); return counts; },
  async getPhoto(id) { return loadDb().photos.find(p => p.id === Number(id)) || null; },
  async createPhoto(p) {
    const db = loadDb();
    const id = nextId(db, 'photo');
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const safe = String(p.filename || 'foto.jpg').replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(UPLOAD_DIR, `${id}-${safe}`);
    fs.writeFileSync(filePath, p.fileBuffer);
    // Miniatura opcional para la galería (misma idea que en Supabase).
    let thumbPath = '';
    if (p.thumbBuffer && p.thumbBuffer.length) {
      thumbPath = path.join(UPLOAD_DIR, `${id}-thumb.jpg`);
      try { fs.writeFileSync(thumbPath, p.thumbBuffer); } catch (_) { thumbPath = ''; }
    }
    const row = { id, eventId: p.eventId, filename: p.filename, mimeType: p.mimeType, bibs: p.bibs || [], price: p.price || 0, photographerId: p.photographerId != null ? Number(p.photographerId) : null, filePath, thumbPath, widthPx: p.widthPx != null ? Number(p.widthPx) : null, heightPx: p.heightPx != null ? Number(p.heightPx) : null, sizeKb: p.sizeKb != null ? Number(p.sizeKb) : null, createdAt: new Date().toISOString() };
    db.photos.push(row); saveDb(db); return row;
  },
  // Backfill de miniaturas (fotos viejas sin thumbPath): guarda el archivo
  // de la miniatura y apunta la fila a él. Misma ruta que createPhoto.
  async saveThumbBuffer(photoId, buffer) { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); const thumbPath = path.join(UPLOAD_DIR, `${Number(photoId)}-thumb.jpg`); fs.writeFileSync(thumbPath, buffer); return thumbPath; },
  async setPhotoThumb(id, thumbPath) { const db = loadDb(); const p = db.photos.find(x => x.id === Number(id)); if (!p) return null; p.thumbPath = thumbPath || ''; saveDb(db); return { ...p }; },
  async updatePhoto(id, patch) { const db = loadDb(); const p = db.photos.find(x => x.id === Number(id)); if (!p) return null; Object.assign(p, patch); saveDb(db); return p; },
  async deletePhoto(id) {
    const db = loadDb(); const p = db.photos.find(x => x.id === Number(id));
    if (p && p.filePath) { try { fs.unlinkSync(p.filePath); } catch (_) {} }
    if (p && p.thumbPath) { try { fs.unlinkSync(p.thumbPath); } catch (_) {} }
    // Al borrar la foto se borran también sus caras indexadas (Fase 2) y
    // se devuelven sus FaceIds para borrarlas de Rekognition.
    const faceIds = (db.faceIndex || []).filter(x => x.photoId === Number(id)).map(x => x.faceId);
    db.faceIndex = (db.faceIndex || []).filter(x => x.photoId !== Number(id));
    db.photos = db.photos.filter(x => x.id !== Number(id)); saveDb(db); return faceIds;
  },
  // ---- Búsqueda por selfie instantánea (Fase 2, Rekognition) ----
  async listFaceIndex(eventId) { return (loadDb().faceIndex || []).filter(x => x.eventId === Number(eventId)).map(mapFaceIndex); },
  // Índice de caras COMPLETO (sin tope): igual que listAllPhotoIds, el
  // adaptador de Supabase pagina con .range().
  async listAllFaceIndex(eventId) { return (loadDb().faceIndex || []).filter(x => x.eventId === Number(eventId)).map(mapFaceIndex); },
  async addFaceIndex(rows) {
    const db = loadDb(); db.faceIndex = db.faceIndex || []; if (!db.seq.face) db.seq.face = 1;
    const out = [];
    for (const r of (rows || [])) {
      const existing = db.faceIndex.find(x => x.faceId === String(r.faceId));
      if (existing) { out.push(mapFaceIndex(existing)); continue; }
      const row = { id: nextId(db, 'face'), eventId: Number(r.eventId), photoId: Number(r.photoId), faceId: String(r.faceId), collectionId: String(r.collectionId || ''), createdAt: new Date().toISOString() };
      db.faceIndex.push(row); out.push(mapFaceIndex(row));
    }
    saveDb(db); return out;
  },
  async deleteFaceIndexByPhoto(photoId) {
    const db = loadDb(); const gone = (db.faceIndex || []).filter(x => x.photoId === Number(photoId));
    db.faceIndex = (db.faceIndex || []).filter(x => x.photoId !== Number(photoId)); saveDb(db);
    return gone.map(x => x.faceId);
  },
  async deleteFaceIndexByEvent(eventId) {
    const db = loadDb(); const gone = (db.faceIndex || []).filter(x => x.eventId === Number(eventId));
    db.faceIndex = (db.faceIndex || []).filter(x => x.eventId !== Number(eventId)); saveDb(db);
    return gone.map(x => x.faceId);
  },
  // Si el usuario ya tenía esta foto y la había quitado de "Mis fotos",
  // se reactiva el mismo registro (no se duplica): las estadísticas
  // cuentan un solo registro por foto guardada.
  async addDownload(d) {
    const db = loadDb();
    const old = db.downloads.find(x => x.userId === Number(d.userId) && x.photoId === Number(d.photoId) && x.removedAt);
    if (old) { old.removedAt = null; if (d.amount !== undefined) old.amount = d.amount; if (d.eventId !== undefined) old.eventId = d.eventId; if (d.baseAmount !== undefined) old.baseAmount = d.baseAmount; if (d.commissionFree !== undefined) old.commissionFree = !!d.commissionFree; if (d.commissionRate !== undefined) old.commissionRate = d.commissionRate != null ? Number(d.commissionRate) : null; saveDb(db); return old; }
    const row = { id: nextId(db, 'download'), createdAt: new Date().toISOString(), removedAt: null, ...d }; db.downloads.push(row); saveDb(db); return row;
  },
  // "Mis fotos" solo muestra las que NO se quitaron: las quitadas se
  // esconden de la lista pero el registro se queda (estadísticas).
  async listDownloadsByUser(userId) { return loadDb().downloads.filter(d => d.userId === Number(userId) && !d.removedAt); },
  // Quitar de "Mis fotos" NO borra el registro: solo lo marca como
  // quitado (removedAt). Así la foto ya no sale en la lista del atleta,
  // pero las estadísticas y las ganancias la siguen contando (Orlan,
  // 2026-11-20: quitar de la lista no debe borrar la venta).
  // Devuelve cuántos se marcaron.
  async removeDownloadsByUserPhoto(userId, photoId) { const db = loadDb(); let n = 0; for (const d of db.downloads) if (d.userId === Number(userId) && d.photoId === Number(photoId) && !d.removedAt) { d.removedAt = new Date().toISOString(); n++; } if (n) saveDb(db); return n; },
  // Estadísticas y ganancias: TODAS las descargas, incluidas las que el
  // atleta quitó de su lista (el registro de la venta no se borra).
  async listAllDownloads() { return loadDb().downloads.slice().sort((a, b) => b.id - a.id); },
  // ---- Pagos a fotógrafos ----
  // Un payout = un pago que Orlan YA envió. Sus descargas quedan ligadas
  // con payout_id y salen del saldo pendiente.
  async createPayout(p) {
    const db = loadDb();
    if (!db.payouts) db.payouts = [];
    if (!db.seq.payout) db.seq.payout = 1;
    const row = { id: nextId(db, 'payout'), status: 'pending', paidAt: null, createdAt: new Date().toISOString(), ...p };
    db.payouts.push(row); saveDb(db); return row;
  },
  async listPayouts() { return (loadDb().payouts || []).slice().sort((a, b) => b.id - a.id); },
  async listPayoutsByPhotographer(photographerId) { return (loadDb().payouts || []).filter(p => p.photographerId === Number(photographerId)).sort((a, b) => b.id - a.id); },
  async updateDownloadsPayout(ids, payoutId) {
    const db = loadDb();
    const set = new Set((ids || []).map(Number));
    let n = 0;
    // Solo las que aún no están liquidadas: si dos clics llegan juntos,
    // el segundo no le roba las descargas al primer pago.
    for (const d of db.downloads) if (set.has(Number(d.id)) && d.payoutId == null) { d.payoutId = payoutId; n++; }
    if (n) saveDb(db);
    return n;
  },
  // ---- Solicitudes de fotógrafos ----
  // La solicitud nace 'pending'. inviteToken/inviteExpiresAt se llenan
  // al aprobarla; photographerId cuando el fotógrafo crea su cuenta
  // con el link de invitación.
  async createApplication(a) {
    const db = loadDb();
    if (!db.applications) db.applications = [];
    if (!db.seq.application) db.seq.application = 1;
    const row = { id: nextId(db, 'application'), status: 'pending', inviteToken: null, inviteExpiresAt: null, photographerId: null, createdAt: new Date().toISOString(), ...a };
    db.applications.push(row); saveDb(db); return row;
  },
  async getApplicationById(id) { return (loadDb().applications || []).find(x => x.id === Number(id)) || null; },
  async getApplicationByToken(token) { return (loadDb().applications || []).find(x => x.inviteToken === String(token)) || null; },
  async listApplications() { return (loadDb().applications || []).slice().sort((a, b) => b.id - a.id); },
  // ---- Notificaciones: avisos del dueño a los fotógrafos + noticias
  // para atletas (audience: 'athletes' | 'photographers' | 'all').
  // Sin audience (fila vieja) se trata como solo fotógrafos, como antes.
  // Un aviso con userId es para UNA cuenta (pago confirmado): solo esa
  // cuenta lo ve, sin importar el grupo.
  async createAnnouncement(a) {
    const db = loadDb();
    if (!db.announcements) db.announcements = [];
    if (!db.seq.announcement) db.seq.announcement = 1;
    const row = { id: nextId(db, 'announcement'), title: a.title, body: a.body, audience: a.audience || 'photographers', userId: a.userId != null ? Number(a.userId) : null, createdBy: a.createdBy || null, createdAt: new Date().toISOString() };
    db.announcements.push(row); saveDb(db); return row;
  },
  async listAnnouncements() { return (loadDb().announcements || []).slice().sort((a, b) => b.id - a.id); },
  // ---- Suscripciones push web (2026-11-30) ----
  // Una fila por endpoint de navegador: el mismo teléfono puede tener
  // varias (Chrome + app instalada). Idempotente por endpoint: si el
  // endpoint ya existe, se actualiza (llaves nuevas / otro usuario) y
  // no se duplica. La fila solo guarda el endpoint y las llaves del
  // navegador, nada personal.
  async savePushSubscription(userId, sub) {
    const db = loadDb();
    if (!db.pushSubscriptions) db.pushSubscriptions = [];
    if (!db.seq.pushSubscription) db.seq.pushSubscription = 1;
    const endpoint = String(sub.endpoint || '');
    let row = db.pushSubscriptions.find(x => x.endpoint === endpoint);
    if (row) { row.userId = Number(userId); row.p256dh = String(sub.p256dh || ''); row.auth = String(sub.auth || ''); saveDb(db); return row; }
    row = { id: nextId(db, 'pushSubscription'), userId: Number(userId), endpoint, p256dh: String(sub.p256dh || ''), auth: String(sub.auth || ''), createdAt: new Date().toISOString() };
    db.pushSubscriptions.push(row); saveDb(db); return row;
  },
  async listPushSubscriptions(userId) { return (loadDb().pushSubscriptions || []).filter(x => Number(x.userId) === Number(userId)); },
  async deletePushSubscription(userId, endpoint) {
    const db = loadDb();
    const before = (db.pushSubscriptions || []).length;
    db.pushSubscriptions = (db.pushSubscriptions || []).filter(x => !(Number(x.userId) === Number(userId) && x.endpoint === String(endpoint)));
    const n = before - db.pushSubscriptions.length;
    if (n) saveDb(db);
    return n;
  },
  // Limpieza de suscripciones muertas: el push server responde 410/404
  // cuando el navegador ya no existe (app desinstalada, permiso quitado).
  async deletePushSubscriptionByEndpoint(endpoint) {
    const db = loadDb();
    const before = (db.pushSubscriptions || []).length;
    db.pushSubscriptions = (db.pushSubscriptions || []).filter(x => x.endpoint !== String(endpoint));
    const n = before - db.pushSubscriptions.length;
    if (n) saveDb(db);
    return n;
  },
  // ---- Códigos de descuento (2026-11-18) ----
  // Un código = un evento + un % + maxUses usos. maxUses=1 es el código
  // de un solo uso de antes; maxUses=N (hasta 1000) es el código
  // compartido: cada cuenta solo una vez (lo fuerza UNIQUE en
  // discount_code_redemptions) y se apaga solo al llegar a N usos
  // confirmados. La unicidad del código la garantiza el índice único
  // en Supabase (y la revisión previa en handlers.js); aquí el insert
  // solo guarda.
  async createDiscountCode(c) {
    const db = loadDb();
    if (!db.discountCodes) db.discountCodes = [];
    if (!db.seq.discountCode) db.seq.discountCode = 1;
    const maxUses = Math.min(1000, Math.max(1, Math.floor(Number(c.maxUses || 1)) || 1));
    // eventId NULL = cupón de recompensa, vale para CUALQUIER evento.
    const row = { id: nextId(db, 'discountCode'), code: String(c.code || '').trim().toUpperCase(), eventId: c.eventId != null ? Number(c.eventId) : null, discountPercent: Number(c.discountPercent || 20), note: String(c.note || ''), createdBy: c.createdBy != null ? Number(c.createdBy) : null, used: false, usedBy: null, usedAt: null, paymentRequestId: null, active: true, maxUses, uses: 0, isReward: !!c.isReward, rewardKind: c.rewardKind || null, createdAt: new Date().toISOString() };
    db.discountCodes.push(row); saveDb(db); return row;
  },
  // Alta en lote (generar 500-800 códigos de golpe): un solo guardado
  // en vez de uno por código.
  async createDiscountCodes(list) {
    const db = loadDb();
    if (!db.discountCodes) db.discountCodes = [];
    if (!db.seq.discountCode) db.seq.discountCode = 1;
    const rows = (list || []).map(c => { const maxUses = Math.min(1000, Math.max(1, Math.floor(Number(c.maxUses || 1)) || 1)); return { id: nextId(db, 'discountCode'), code: String(c.code || '').trim().toUpperCase(), eventId: c.eventId != null ? Number(c.eventId) : null, discountPercent: Number(c.discountPercent || 20), note: String(c.note || ''), createdBy: c.createdBy != null ? Number(c.createdBy) : null, used: false, usedBy: null, usedAt: null, paymentRequestId: null, active: true, maxUses, uses: 0, isReward: !!c.isReward, rewardKind: c.rewardKind || null, createdAt: new Date().toISOString() }; });
    db.discountCodes.push(...rows); saveDb(db); return rows;
  },
  async getDiscountCodeById(id) { return (loadDb().discountCodes || []).find(x => x.id === Number(id)) || null; },
  async getDiscountCodeByCode(code) {
    const want = String(code || '').trim().toUpperCase();
    return (loadDb().discountCodes || []).find(x => String(x.code || '').toUpperCase() === want) || null;
  },
  // Sin eventId devuelve todos (para la revisión de unicidad al generar).
  async listDiscountCodes(eventId) {
    const all = (loadDb().discountCodes || []).slice().sort((a, b) => b.id - a.id);
    return eventId != null ? all.filter(x => Number(x.eventId) === Number(eventId)) : all;
  },
  async updateDiscountCode(id, patch) {
    const db = loadDb();
    const row = (db.discountCodes || []).find(x => x.id === Number(id));
    if (!row) return null;
    if (patch.used !== undefined) row.used = !!patch.used;
    if (patch.usedBy !== undefined) row.usedBy = patch.usedBy != null ? Number(patch.usedBy) : null;
    if (patch.usedAt !== undefined) row.usedAt = patch.usedAt;
    if (patch.paymentRequestId !== undefined) row.paymentRequestId = patch.paymentRequestId || null;
    if (patch.active !== undefined) row.active = !!patch.active;
    if (patch.maxUses !== undefined) row.maxUses = Math.min(1000, Math.max(1, Math.floor(Number(patch.maxUses)) || 1));
    if (patch.uses !== undefined) row.uses = Math.max(0, Math.floor(Number(patch.uses)) || 0);
    saveDb(db); return row;
  },
  async setDiscountCodePaymentRequest(id, clipId) { return this.updateDiscountCode(id, { paymentRequestId: clipId }); },
  // ¿Esta cuenta ya usó este código? (canje multiuso: una cuenta, un uso).
  async hasDiscountCodeRedemption(codeId, userId) {
    const db = loadDb();
    return (db.discountCodeRedemptions || []).some(r => Number(r.codeId) === Number(codeId) && Number(r.userId) === Number(userId));
  },
  // Canje multiuso: registra el uso de ESTA cuenta y suma 1 a uses, solo
  // si el código sigue activo, no está agotado y la cuenta no lo ha
  // usado antes. Cuando uses llega a maxUses, el código queda agotado
  // (used=true, como el quemado de un solo uso: para maxUses=1 esto ES
  // el comportamiento de antes). Devuelve { redeemed, reason, code }.
  // Nunca suma dos veces el mismo pago: si la cuenta ya tiene canje,
  // devuelve already sin tocar nada. Un pago fallido nunca llega aquí.
  async redeemDiscountCode(codeId, userId, clipId) {
    const db = loadDb();
    const code = (db.discountCodes || []).find(x => x.id === Number(codeId));
    if (!code) return { redeemed: false, reason: 'not-found', code: null };
    if (code.active === false) return { redeemed: false, reason: 'inactive', code };
    const maxUses = Math.max(1, Number(code.maxUses || 1));
    if (code.used || Number(code.uses || 0) >= maxUses) return { redeemed: false, reason: 'exhausted', code };
    if (!db.discountCodeRedemptions) db.discountCodeRedemptions = [];
    if (!db.seq.discountCodeRedemption) db.seq.discountCodeRedemption = 1;
    if (db.discountCodeRedemptions.some(r => Number(r.codeId) === code.id && Number(r.userId) === Number(userId))) return { redeemed: false, reason: 'already', code };
    db.discountCodeRedemptions.push({ id: nextId(db, 'discountCodeRedemption'), codeId: code.id, userId: Number(userId), paymentRequestId: String(clipId || ''), createdAt: new Date().toISOString() });
    code.uses = Number(code.uses || 0) + 1;
    if (code.uses >= maxUses) { code.used = true; code.usedBy = Number(userId); code.usedAt = new Date().toISOString(); }
    saveDb(db); return { redeemed: true, reason: null, code };
  },
  // Marca usado el código atado a un checkout de Clip, solo si sigue
  // sin usar (el primero que confirma gana; un segundo intento no lo
  // vuelve a marcar). Devuelve el código o null.
  async markDiscountCodeUsedByClipId(clipId, userId) {
    const db = loadDb();
    const row = (db.discountCodes || []).find(x => x.paymentRequestId === String(clipId) && !x.used);
    if (!row) return null;
    row.used = true; row.usedBy = Number(userId); row.usedAt = new Date().toISOString(); saveDb(db); return row;
  },
  // ---- Cupones de INSCRIPCIÓN (2026-12-09, Orlan) ----
  // Igual idea que los códigos de descuento de fotos, pero para
  // carreras: el ORGANIZADOR define el código, el % y opcionalmente el
  // tope de usos y la fecha de expiración. Un cupón vale para UNA
  // carrera (raceId). maxUses null = sin tope. El canje se registra
  // solo cuando el pago se confirma (confirmRegistration); un
  // pendiente no quema el cupón.
  async createRaceCoupon(c) {
    const db = loadDb();
    if (!db.raceCoupons) db.raceCoupons = [];
    if (!db.seq.raceCoupon) db.seq.raceCoupon = 1;
    const maxUses = c.maxUses != null && c.maxUses !== '' ? Math.min(1000, Math.max(1, Math.floor(Number(c.maxUses)) || 1)) : null;
    const row = { id: nextId(db, 'raceCoupon'), raceId: Number(c.raceId), code: String(c.code || '').trim().toUpperCase(), discountPercent: Number(c.discountPercent || 0), maxUses, expiresAt: c.expiresAt || null, createdBy: c.createdBy != null ? Number(c.createdBy) : null, active: true, uses: 0, createdAt: new Date().toISOString() };
    db.raceCoupons.push(row); saveDb(db); return row;
  },
  async getRaceCouponById(id) { return (loadDb().raceCoupons || []).find(x => x.id === Number(id)) || null; },
  async getRaceCouponByCode(code) {
    const want = String(code || '').trim().toUpperCase();
    return (loadDb().raceCoupons || []).find(x => String(x.code || '').toUpperCase() === want) || null;
  },
  async listRaceCouponsByRace(raceId) {
    return (loadDb().raceCoupons || []).filter(x => Number(x.raceId) === Number(raceId)).sort((a, b) => b.id - a.id);
  },
  async updateRaceCoupon(id, patch) {
    const db = loadDb();
    const row = (db.raceCoupons || []).find(x => x.id === Number(id));
    if (!row) return null;
    if (patch.active !== undefined) row.active = !!patch.active;
    if (patch.uses !== undefined) row.uses = Math.max(0, Math.floor(Number(patch.uses)) || 0);
    saveDb(db); return row;
  },
  // ¿Esta cuenta ya usó este cupón? (un solo uso por compra: una
  // cuenta, un uso del mismo cupón).
  async hasRaceCouponRedemption(couponId, userId) {
    const db = loadDb();
    return (db.raceCouponRedemptions || []).some(r => Number(r.couponId) === Number(couponId) && Number(r.userId) === Number(userId));
  },
  // Canje al confirmarse el pago: suma 1 uso y registra la redención.
  // Idempotente por inscripción: si esta inscripción ya canjeó, no
  // suma de nuevo. Un pago fallido nunca llega aquí.
  async redeemRaceCoupon(couponId, userId, registrationId) {
    const db = loadDb();
    const coupon = (db.raceCoupons || []).find(x => x.id === Number(couponId));
    if (!coupon) return { redeemed: false, reason: 'not-found', coupon: null };
    if (coupon.active === false) return { redeemed: false, reason: 'inactive', coupon };
    if (coupon.maxUses != null && Number(coupon.uses || 0) >= Number(coupon.maxUses)) return { redeemed: false, reason: 'exhausted', coupon };
    if (!db.raceCouponRedemptions) db.raceCouponRedemptions = [];
    if (!db.seq.raceCouponRedemption) db.seq.raceCouponRedemption = 1;
    if (db.raceCouponRedemptions.some(r => Number(r.registrationId) === Number(registrationId))) return { redeemed: false, reason: 'already', coupon };
    db.raceCouponRedemptions.push({ id: nextId(db, 'raceCouponRedemption'), couponId: coupon.id, userId: userId != null ? Number(userId) : null, registrationId: Number(registrationId), createdAt: new Date().toISOString() });
    coupon.uses = Number(coupon.uses || 0) + 1;
    saveDb(db); return { redeemed: true, reason: null, coupon };
  },
  // ---- Avisos "Avísame cuando haya fotos" ----
  // Un correo por evento: si ya existe (avisado o no), se devuelve la
  // misma fila con already=true y no se duplica.
  async createPhotoAlert(a) {
    const db = loadDb();
    if (!db.photoAlerts) db.photoAlerts = [];
    if (!db.seq.photoAlert) db.seq.photoAlert = 1;
    const email = String(a.email || '').trim().toLowerCase();
    const found = db.photoAlerts.find(x => x.eventId === Number(a.eventId) && String(x.email).toLowerCase() === email);
    if (found) return { ...found, already: true };
    const row = { id: nextId(db, 'photoAlert'), eventId: Number(a.eventId), email, notifiedAt: null, createdAt: new Date().toISOString() };
    db.photoAlerts.push(row); saveDb(db); return row;
  },
  async listPendingAlerts(eventId) { return (loadDb().photoAlerts || []).filter(x => x.eventId === Number(eventId) && !x.notifiedAt); },
  async markAlertsNotified(ids) {
    const db = loadDb();
    const set = new Set((ids || []).map(Number));
    let n = 0;
    for (const a of (db.photoAlerts || [])) if (set.has(Number(a.id)) && !a.notifiedAt) { a.notifiedAt = new Date().toISOString(); n++; }
    if (n) saveDb(db);
    return n;
  },
  async updateApplication(id, patch) { const db = loadDb(); const a = (db.applications || []).find(x => x.id === Number(id)); if (!a) return null; Object.assign(a, patch); saveDb(db); return a; },
  // Liga la solicitud al fotógrafo recién creado, solo si nadie la usó
  // antes (photographerId sigue null). Devuelve la fila o null si ya
  // estaba ligada (carrera entre dos registros con el mismo link).
  async linkApplication(token, photographerId) {
    const db = loadDb();
    const a = (db.applications || []).find(x => x.inviteToken === String(token));
    if (!a || a.photographerId != null) return null;
    a.photographerId = Number(photographerId); saveDb(db); return a;
  },
  // ---- Estadísticas: vistas (foto / evento / búsqueda) ----
  // Una vista por visitante por foto / evento / dorsal por día (UTC).
  async recordView(v) {
    const db = loadDb();
    if (!db.views) db.views = [];
    if (!db.seq.view) db.seq.view = 1;
    const row = { id: nextId(db, 'view'), kind: v.kind, photoId: v.photoId != null ? Number(v.photoId) : null, eventId: v.eventId != null ? Number(v.eventId) : null, bib: v.bib || '', viewerKey: v.viewerKey, createdAt: new Date().toISOString() };
    db.views.push(row); saveDb(db); return row;
  },
  async hasViewToday(v) {
    const db = loadDb();
    const today = new Date().toISOString().slice(0, 10);
    return (db.views || []).some(x => x.kind === v.kind
      && (x.photoId == null ? null : Number(x.photoId)) === (v.photoId != null ? Number(v.photoId) : null)
      && (x.eventId == null ? null : Number(x.eventId)) === (v.eventId != null ? Number(v.eventId) : null)
      && (x.bib || '') === (v.bib || '')
      && x.viewerKey === v.viewerKey
      && String(x.createdAt || '').slice(0, 10) === today);
  },
  async listViews() { return (loadDb().views || []).slice().sort((a, b) => b.id - a.id); },
  async createPayment(p) { const db = loadDb(); const row = { id: nextId(db, 'payment'), currency: 'MXN', status: 'pending', receiptNo: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...p }; db.payments.push(row); saveDb(db); return row; },
  async getPaymentByClipId(id) { return loadDb().payments.find(x => x.clipPaymentRequestId === String(id)) || null; },
  // Todas las filas de un checkout (un carrito = varias filas con el
  // mismo payment_request_id), en orden de creación.
  async getPaymentsByClipId(id) { return loadDb().payments.filter(x => x.clipPaymentRequestId === String(id)).sort((a, b) => a.id - b.id); },
  async getPaymentByExternalRef(ref) { return loadDb().payments.find(x => x.externalReference === String(ref)) || null; },
  async getPaymentById(id) { return loadDb().payments.find(x => x.id === Number(id)) || null; },
  async getLatestPaymentByUserPhoto(userId, photoId) { const rows = loadDb().payments.filter(x => x.userId === Number(userId) && x.photoId === Number(photoId)).sort((a, b) => b.id - a.id); return rows[0] || null; },
  // Último pago del usuario por cada foto de una lista, en UNA pasada
  // (Orlan 2026-11-22): checkout-status lo pedía foto por foto y abrir
  // un álbum de pago tardaba segundos. Devuelve un Map photoId → pago.
  async getLatestPaymentsByUserPhotos(userId, photoIds) {
    const wanted = new Set((photoIds || []).map(Number).filter(Boolean));
    const out = new Map();
    for (const x of loadDb().payments.filter(p => p.userId === Number(userId) && wanted.has(Number(p.photoId))).sort((a, b) => b.id - a.id)) {
      if (!out.has(Number(x.photoId))) out.set(Number(x.photoId), x);
    }
    return out;
  },
  // Pagos del usuario que siguen en proceso (Orlan, 2026-11-22):
  // "Mis fotos" avisa de ellos con "Verificar pago".
  async listPendingPaymentsByUser(userId) { return loadDb().payments.filter(p => p.userId === Number(userId) && p.status === 'pending').sort((a, b) => b.id - a.id); },
  async updatePaymentStatus(id, patch) { const db = loadDb(); const p = db.payments.find(x => x.id === Number(id)); if (!p) return null; if (patch.status !== undefined) p.status = patch.status; if (patch.receiptNo !== undefined) p.receiptNo = patch.receiptNo; if (patch.commissionFree !== undefined) p.commissionFree = !!patch.commissionFree; if (patch.commissionRate !== undefined) p.commissionRate = patch.commissionRate != null ? Number(patch.commissionRate) : null; p.updatedAt = new Date().toISOString(); saveDb(db); return p; },
  // ---- Planes de fotógrafo (2026-11-24) ----
  // Fotos SUBIDAS por un fotógrafo en un mes calendario (UTC): el tope
  // cuenta createdAt, así que borrar fotos no libera tope.
  async countPhotosByPhotographerInMonth(photographerId, year, month) {
    const prefix = String(year) + '-' + String(month).padStart(2, '0');
    return loadDb().photos.filter(p => Number(p.photographerId) === Number(photographerId) && String(p.createdAt || '').slice(0, 7) === prefix).length;
  },
  // Renovación anticipada: fotos desde el inicio del ciclo.
  async countPhotosByPhotographerSince(photographerId, sinceIso) {
    const since = String(sinceIso || '');
    return loadDb().photos.filter(p => Number(p.photographerId) === Number(photographerId) && String(p.createdAt || '') >= since).length;
  },
  // Pagos de mensualidad de plan (tabla plan_payments). Las filas ya
  // guardan camelCase, igual que el resto de este adaptador.
  async createPlanPayment(p) {
    const db = loadDb();
    if (!db.planPayments) db.planPayments = [];
    if (!db.seq.planPayment) db.seq.planPayment = 1;
    const row = { id: nextId(db, 'planPayment'), photographerId: Number(p.photographerId), plan: String(p.plan || ''), amountMxn: Number(p.amountMxn || 0), clipPaymentRequestId: p.clipPaymentRequestId || null, paymentUrl: p.paymentUrl || null, status: p.status || 'pending', createdAt: new Date().toISOString(), paidAt: p.paidAt || null };
    db.planPayments.push(row); saveDb(db); return row;
  },
  async getPlanPaymentById(id) { return (loadDb().planPayments || []).find(x => x.id === Number(id)) || null; },
  async getPlanPaymentByClipId(clipId) { return (loadDb().planPayments || []).find(x => String(x.clipPaymentRequestId || '') === String(clipId)) || null; },
  async listPlanPaymentsByPhotographer(photographerId) { return (loadDb().planPayments || []).filter(x => Number(x.photographerId) === Number(photographerId)).sort((a, b) => b.id - a.id); },
  async listPlanPayments() { return (loadDb().planPayments || []).slice().sort((a, b) => b.id - a.id); },
  async updatePlanPayment(id, patch) {
    const db = loadDb();
    const row = (db.planPayments || []).find(x => x.id === Number(id));
    if (!row) return null;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.clipPaymentRequestId !== undefined) row.clipPaymentRequestId = patch.clipPaymentRequestId || null;
    if (patch.paymentUrl !== undefined) row.paymentUrl = patch.paymentUrl || null;
    if (patch.paidAt !== undefined) row.paidAt = patch.paidAt || null;
    saveDb(db); return row;
  },
  // ---- Cuota de venta en sitio (2026-12-09) ----
  // Cobros de la cuota que paga el organizador a OnlyClick por vender
  // en sitio ($800 dentro de la ciudad, $1,500 fuera dentro del
  // estado). Una fila por intento de cobro; solo el último pendiente
  // queda vivo (los demás se cancelan al prender de nuevo).
  async createOnsiteFeePayment(p) {
    const db = loadDb();
    if (!db.onsiteFeePayments) db.onsiteFeePayments = [];
    if (!db.seq.onsiteFeePayment) db.seq.onsiteFeePayment = 1;
    const row = { id: nextId(db, 'onsiteFeePayment'), raceId: Number(p.raceId), organizerId: Number(p.organizerId), zone: String(p.zone || ''), amountMxn: Number(p.amountMxn || 0), clipFeeMxn: Number(p.clipFeeMxn || 0), totalMxn: Number(p.totalMxn || 0), clipPaymentRequestId: p.clipPaymentRequestId || null, paymentUrl: p.paymentUrl || null, status: p.status || 'pending', createdAt: new Date().toISOString(), paidAt: p.paidAt || null };
    db.onsiteFeePayments.push(row); saveDb(db); return row;
  },
  async getOnsiteFeePaymentById(id) { return (loadDb().onsiteFeePayments || []).find(x => x.id === Number(id)) || null; },
  async getOnsiteFeePaymentByClipId(clipId) { return (loadDb().onsiteFeePayments || []).find(x => String(x.clipPaymentRequestId || '') === String(clipId)) || null; },
  async listOnsiteFeePaymentsByRace(raceId) { return (loadDb().onsiteFeePayments || []).filter(x => Number(x.raceId) === Number(raceId)).sort((a, b) => b.id - a.id); },
  async listOnsiteFeePayments() { return (loadDb().onsiteFeePayments || []).slice().sort((a, b) => b.id - a.id); },
  async updateOnsiteFeePayment(id, patch) {
    const db = loadDb();
    const row = (db.onsiteFeePayments || []).find(x => x.id === Number(id));
    if (!row) return null;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.clipPaymentRequestId !== undefined) row.clipPaymentRequestId = patch.clipPaymentRequestId || null;
    if (patch.paymentUrl !== undefined) row.paymentUrl = patch.paymentUrl || null;
    if (patch.paidAt !== undefined) row.paidAt = patch.paidAt || null;
    saveDb(db); return row;
  },
  // ---- Inscripciones a carreras (2026-11-29) ----
  // Carreras de inscripción: las crea un organizador aprobado; los
  // atletas se inscriben y pagan por Clip. Sin comisión de OnlyClick
  // por ahora: el atleta paga el precio + la comisión de Clip (gross-up)
  // y el organizador recibe el precio íntegro. El pago al organizador
  // es A PEDIDO (botón "Solicitar pago"), no a 72 h.
  async createRace(r) {
    const db = loadDb();
    if (!db.races) db.races = [];
    if (!db.seq.race) db.seq.race = 1;
    const row = { id: nextId(db, 'race'), organizerId: Number(r.organizerId), name: String(r.name || ''), eventDate: String(r.eventDate || ''), location: String(r.location || ''), description: String(r.description || ''), distances: Array.isArray(r.distances) ? r.distances : [], shirtSizes: Array.isArray(r.shirtSizes) ? r.shirtSizes : ['CH', 'M', 'G', 'XG'], maxRunners: r.maxRunners != null ? Number(r.maxRunners) : null, startBib: r.startBib != null ? Number(r.startBib) : 1, registrationDeadline: String(r.registrationDeadline || ''), status: r.status || 'open', coverPath: String(r.coverPath || ''), resultsPublished: !!r.resultsPublished, onsiteSale: !!r.onsiteSale, onsiteFeeZone: r.onsiteFeeZone || null, onsiteFeeAmountMxn: r.onsiteFeeAmountMxn != null ? Number(r.onsiteFeeAmountMxn) : null, onsiteFeeStatus: r.onsiteFeeStatus || 'none', timingStatus: r.timingStatus || 'none', photoStatus: r.photoStatus || 'none', timingEventId: r.timingEventId != null ? Number(r.timingEventId) : null, infoOnly: !!r.infoOnly, infoText: String(r.infoText || ''), isHidden: !!r.isHidden, createdAt: new Date().toISOString() };
    db.races.push(row); saveDb(db); return row;
  },
  async getRace(id) { return (loadDb().races || []).find(x => x.id === Number(id)) || null; },
  async listRaces() { return (loadDb().races || []).slice().sort((a, b) => b.id - a.id); },
  async listRacesByOrganizer(organizerId) { return (loadDb().races || []).filter(x => Number(x.organizerId) === Number(organizerId)).sort((a, b) => b.id - a.id); },
  async updateRace(id, patch) { const db = loadDb(); const r = (db.races || []).find(x => x.id === Number(id)); if (!r) return null; Object.assign(r, patch); saveDb(db); return r; },
  // Borrar carrera (2026-12-08, Orlan): se borran también sus
  // inscripciones (el handler ya bloqueó las confirmadas, así que
  // aquí solo quedan pendientes) y su portada. Devuelve cuántas
  // inscripciones se borraron; null si la carrera no existe.
  async deleteRace(id) { const db = loadDb(); const race = (db.races || []).find(x => x.id === Number(id)); if (!race) return null; const regs = (db.registrations || []).filter(x => Number(x.raceId) === Number(id)); if (race.coverPath) { try { fs.unlinkSync(race.coverPath); } catch (_) {} } db.registrations = (db.registrations || []).filter(x => Number(x.raceId) !== Number(id)); db.onsiteFeePayments = (db.onsiteFeePayments || []).filter(x => Number(x.raceId) !== Number(id)); db.races = (db.races || []).filter(x => x.id !== Number(id)); saveDb(db); return { registrations: regs.length }; },
  async listOrganizers() { return loadDb().users.filter(u => u.role === 'organizer').sort((a, b) => a.id - b.id); },
  async createRegistration(r) {
    const db = loadDb();
    if (!db.registrations) db.registrations = [];
    if (!db.seq.registration) db.seq.registration = 1;
    const row = { id: nextId(db, 'registration'), raceId: Number(r.raceId), userId: r.userId != null ? Number(r.userId) : null, fullName: String(r.fullName || ''), birthDate: r.birthDate || null, gender: String(r.gender || ''), distanceLabel: String(r.distanceLabel || ''), priceMxn: Number(r.priceMxn || 0), clipFeeMxn: Number(r.clipFeeMxn || 0), totalMxn: Number(r.totalMxn || 0), shirtSize: String(r.shirtSize || ''), whatsapp: String(r.whatsapp || ''), emergencyName: String(r.emergencyName || ''), emergencyPhone: String(r.emergencyPhone || ''), category: String(r.category || ''), bib: r.bib != null ? Number(r.bib) : null, status: r.status || 'pending', clipPaymentRequestId: r.clipPaymentRequestId || null, paymentUrl: r.paymentUrl || null, externalReference: r.externalReference || null, payoutId: r.payoutId != null ? Number(r.payoutId) : null, paidAt: r.paidAt || null, waiverAccepted: !!r.waiverAccepted, waiverName: String(r.waiverName || ''), waiverAcceptedAt: r.waiverAcceptedAt || null, createdAt: new Date().toISOString(),
      // Boleto QR y entrega de kits (2026-12-09) + cupones (2026-12-09)
      // + registro manual (2026-12-09): kitDeliveredAt/By, cupón usado,
      // correo del corredor manual (athleteEmail) y origen (online/manual).
      kitDeliveredAt: r.kitDeliveredAt || null, kitDeliveredBy: r.kitDeliveredBy != null ? Number(r.kitDeliveredBy) : null, raceCouponId: r.raceCouponId != null ? Number(r.raceCouponId) : null, couponCode: String(r.couponCode || ''), athleteEmail: String(r.athleteEmail || '').trim().toLowerCase(), origin: r.origin === 'manual' ? 'manual' : (r.origin === 'onsite' ? 'onsite' : 'online'), finishTimeMs: r.finishTimeMs != null ? Number(r.finishTimeMs) : null };
    db.registrations.push(row); saveDb(db); return row;
  },
  async getRegistration(id) { return (loadDb().registrations || []).find(x => x.id === Number(id)) || null; },
  async getRegistrationByClipId(clipId) { return (loadDb().registrations || []).find(x => String(x.clipPaymentRequestId || '') === String(clipId)) || null; },
  async getRegistrationByExternalRef(ref) { return (loadDb().registrations || []).find(x => String(x.externalReference || '') === String(ref)) || null; },
  async listRegistrationsByRace(raceId) { return (loadDb().registrations || []).filter(x => Number(x.raceId) === Number(raceId)).sort((a, b) => a.id - b.id); },
  async listRegistrationsByUser(userId) { return (loadDb().registrations || []).filter(x => Number(x.userId) === Number(userId)).sort((a, b) => b.id - a.id); },
  // Inscripciones manuales ligadas por correo (2026-12-09): el corredor
  // sin cuenta se liga a su cuenta cuando se registra con ese correo.
  async listRegistrationsByEmail(email) {
    const want = String(email || '').trim().toLowerCase();
    if (!want) return [];
    return (loadDb().registrations || []).filter(x => String(x.athleteEmail || '').trim().toLowerCase() === want).sort((a, b) => b.id - a.id);
  },
  async updateRegistration(id, patch) { const db = loadDb(); const r = (db.registrations || []).find(x => x.id === Number(id)); if (!r) return null; Object.assign(r, patch); saveDb(db); return r; },
  // ---- Cronometraje QR privado (2026-12-10) ----
  // Eventos privados de prueba: solo el dueño los crea y los ve. Los
  // corredores llevan dorsal + nombre opcional; los escaneos, UN solo
  // registro por dorsal (el unique index de Supabase es el candado
  // real; aquí el handler revisa antes de insertar).
  async createTimingEvent(e) {
    const db = loadDb();
    if (!db.timingEvents) db.timingEvents = [];
    if (!db.seq.timingEvent) db.seq.timingEvent = 1;
    const row = { id: nextId(db, 'timingEvent'), ownerId: Number(e.ownerId), name: String(e.name || ''), eventDate: String(e.eventDate || ''), startAt: e.startAt || null, startedAt: e.startedAt || null, disabilityStartedAt: e.disabilityStartedAt || null, location: String(e.location || ''), distance: String(e.distance || ''), organizer: String(e.organizer || ''), categories: Array.isArray(e.categories) ? e.categories.map(c => String(c)) : [], finishedAt: e.finishedAt || null, publicLookup: !!e.publicLookup, createdAt: new Date().toISOString() };
    db.timingEvents.push(row); saveDb(db); return row;
  },
  async getTimingEvent(id) { return (loadDb().timingEvents || []).find(x => x.id === Number(id)) || null; },
  async listTimingEvents() { return (loadDb().timingEvents || []).slice().sort((a, b) => b.id - a.id); },
  async listTimingEventsByOwner(ownerId) { return (loadDb().timingEvents || []).filter(x => Number(x.ownerId) === Number(ownerId)).sort((a, b) => b.id - a.id); },
  async updateTimingEvent(id, patch) { const db = loadDb(); const r = (db.timingEvents || []).find(x => x.id === Number(id)); if (!r) return null; Object.assign(r, patch); saveDb(db); return r; },
  async deleteTimingEvent(id) {
    const db = loadDb();
    const ev = (db.timingEvents || []).find(x => x.id === Number(id));
    if (!ev) return null;
    const runners = (db.timingRunners || []).filter(x => Number(x.eventId) === Number(id));
    const scans = (db.timingScans || []).filter(x => Number(x.eventId) === Number(id));
    db.timingRunners = (db.timingRunners || []).filter(x => Number(x.eventId) !== Number(id));
    db.timingScans = (db.timingScans || []).filter(x => Number(x.eventId) !== Number(id));
    db.timingEvents = (db.timingEvents || []).filter(x => x.id !== Number(id));
    saveDb(db); return { runners: runners.length, scans: scans.length };
  },
  async createTimingRunner(r) {
    const db = loadDb();
    if (!db.timingRunners) db.timingRunners = [];
    if (!db.seq.timingRunner) db.seq.timingRunner = 1;
    const row = { id: nextId(db, 'timingRunner'), eventId: Number(r.eventId), bib: Number(r.bib), name: String(r.name || ''), gender: String(r.gender || '').toUpperCase(), age: r.age != null ? Number(r.age) : null, category: String(r.category || ''), phone: String(r.phone || ''), createdAt: new Date().toISOString() };
    db.timingRunners.push(row); saveDb(db); return row;
  },
  // Lote: una sola lectura/guardado para los 450 dorsales.
  async createTimingRunners(rows) {
    const db = loadDb();
    if (!db.timingRunners) db.timingRunners = [];
    if (!db.seq.timingRunner) db.seq.timingRunner = 1;
    const out = [];
    for (const r of (rows || [])) {
      const row = { id: nextId(db, 'timingRunner'), eventId: Number(r.eventId), bib: Number(r.bib), name: String(r.name || ''), gender: String(r.gender || '').toUpperCase(), age: r.age != null ? Number(r.age) : null, category: String(r.category || ''), phone: String(r.phone || ''), createdAt: new Date().toISOString() };
      db.timingRunners.push(row); out.push(row);
    }
    saveDb(db); return out;
  },
  async getTimingRunner(id) { return (loadDb().timingRunners || []).find(x => x.id === Number(id)) || null; },
  async getTimingRunnerByBib(eventId, bib) { return (loadDb().timingRunners || []).find(x => Number(x.eventId) === Number(eventId) && Number(x.bib) === Number(bib)) || null; },
  async listTimingRunnersByEvent(eventId) { return (loadDb().timingRunners || []).filter(x => Number(x.eventId) === Number(eventId)).sort((a, b) => a.bib - b.bib); },
  async updateTimingRunner(id, patch) { const db = loadDb(); const r = (db.timingRunners || []).find(x => x.id === Number(id)); if (!r) return null; Object.assign(r, patch); saveDb(db); return r; },
  async deleteTimingRunner(id) { const db = loadDb(); const r = (db.timingRunners || []).find(x => x.id === Number(id)); if (!r) return null; db.timingRunners = (db.timingRunners || []).filter(x => x.id !== Number(id)); saveDb(db); return r; },
  async createTimingScan(s) {
    const db = loadDb();
    if (!db.timingScans) db.timingScans = [];
    if (!db.seq.timingScan) db.seq.timingScan = 1;
    const row = { id: nextId(db, 'timingScan'), eventId: Number(s.eventId), runnerId: s.runnerId != null ? Number(s.runnerId) : null, bib: Number(s.bib), finishTimeMs: s.finishTimeMs != null ? Number(s.finishTimeMs) : null, scannedAt: s.scannedAt || new Date().toISOString(), scannedBy: s.scannedBy != null ? Number(s.scannedBy) : null, createdAt: new Date().toISOString() };
    db.timingScans.push(row); saveDb(db); return row;
  },
  async getTimingScan(id) { return (loadDb().timingScans || []).find(x => x.id === Number(id)) || null; },
  async getTimingScanByBib(eventId, bib) { return (loadDb().timingScans || []).find(x => Number(x.eventId) === Number(eventId) && Number(x.bib) === Number(bib)) || null; },
  async listTimingScansByEvent(eventId) { return (loadDb().timingScans || []).filter(x => Number(x.eventId) === Number(eventId)).sort((a, b) => a.id - b.id); },
  async deleteTimingScan(id) { const db = loadDb(); const s = (db.timingScans || []).find(x => x.id === Number(id)); if (!s) return null; db.timingScans = (db.timingScans || []).filter(x => x.id !== Number(id)); saveDb(db); return s; },
  async markRegistrationsPayout(ids, payoutId) {
    const db = loadDb();
    const set = new Set((ids || []).map(Number));
    let n = 0;
    for (const r of (db.registrations || [])) if (set.has(Number(r.id)) && r.payoutId == null) { r.payoutId = payoutId; n++; }
    if (n) saveDb(db);
    return n;
  },
  async createOrganizerPayout(p) {
    const db = loadDb();
    if (!db.organizerPayouts) db.organizerPayouts = [];
    if (!db.seq.organizerPayout) db.seq.organizerPayout = 1;
    const row = { id: nextId(db, 'organizerPayout'), organizerId: Number(p.organizerId), raceId: p.raceId != null ? Number(p.raceId) : null, amountMxn: Number(p.amountMxn || 0), clipFeeMxn: Number(p.clipFeeMxn || 0), registrationsCount: Number(p.registrationsCount || 0), status: p.status || 'pending', receiptPath: p.receiptPath || '', createdAt: new Date().toISOString(), paidAt: p.paidAt || null };
    db.organizerPayouts.push(row); saveDb(db); return row;
  },
  async getOrganizerPayout(id) { return (loadDb().organizerPayouts || []).find(x => x.id === Number(id)) || null; },
  async listOrganizerPayouts() { return (loadDb().organizerPayouts || []).slice().sort((a, b) => b.id - a.id); },
  async listOrganizerPayoutsByOrganizer(organizerId) { return (loadDb().organizerPayouts || []).filter(x => Number(x.organizerId) === Number(organizerId)).sort((a, b) => b.id - a.id); },
  async updateOrganizerPayout(id, patch) { const db = loadDb(); const r = (db.organizerPayouts || []).find(x => x.id === Number(id)); if (!r) return null; Object.assign(r, patch); saveDb(db); return r; },
  // Una foto quitada de "Mis fotos" ya NO cuenta como descargada: si es
  // de pago, no se puede volver a descargar sin volver a pagarla (Orlan,
  // 2026-11-19). El registro sigue existiendo para las estadísticas.
  async hasDownload(userId, photoId) { return loadDb().downloads.some(d => d.userId === Number(userId) && d.photoId === Number(photoId) && !d.removedAt); },
  // ¿Alguien ya PAGÓ por esta foto? Una descarga con amount > 0 es una
  // venta: esa foto no se puede borrar (el comprador perdería lo que
  // pagó). Las descargas gratis (amount 0) no bloquean el borrado.
  // Cuenta también las que el comprador quitó de su lista: la venta
  // sigue siendo venta.
  async hasPaidDownload(photoId) { return loadDb().downloads.some(d => d.photoId === Number(photoId) && Number(d.amount || 0) > 0); },
  async readPhotoBytes(photo) { return fs.readFileSync(photo.filePath); },
  // Miniatura de la galería: devuelve null si la foto no tiene (fotos
  // viejas subidas antes de las miniaturas) para caer a la foto completa.
  async readThumbBytes(photo) {
    if (!photo || !photo.thumbPath) return null;
    try { return fs.readFileSync(photo.thumbPath); } catch (_) { return null; }
  },
  // ---- Carrera virtual (2026-12-27): sala compartida. En producción
  // vive en Supabase (tabla virtual_race_runners); este adaptador de
  // archivo es solo para probar en local con varios clientes a la vez.
  async virtualListRunners(raceKey) {
    return (loadDb().virtualRunners || []).filter(r => r.raceKey === raceKey);
  },
  async virtualJoinRunner(raceKey, code, name) {
    const db = loadDb(); if (!db.virtualRunners) db.virtualRunners = [];
    let r = db.virtualRunners.find(x => x.raceKey === raceKey && x.code === code);
    if (r) { r.name = name; r.updatedAt = Date.now(); }
    else { r = { raceKey, code, name, dist: 0, adj: 0, finished: false, finishMs: null, updatedAt: Date.now() }; db.virtualRunners.push(r); }
    saveDb(db); return r;
  },
  async virtualUpdateRunner(raceKey, code, patch) {
    const db = loadDb(); if (!db.virtualRunners) db.virtualRunners = [];
    const r = db.virtualRunners.find(x => x.raceKey === raceKey && x.code === code);
    if (!r) return null;
    r.dist = patch.dist; r.adj = patch.adj;
    if (patch.finished && !r.finished) { r.finished = true; r.finishMs = patch.finishMs; }
    r.updatedAt = Date.now(); saveDb(db); return r;
  },
  // ---- Reto virtual acumulado 25K (2026-12-27): tramos guardados por
  // usuario. En producción vive en Supabase (tabla
  // virtual_challenge_segments); este adaptador de archivo es solo local.
  // Los tramos son de solo agregar: no hay editar ni borrar, así cada
  // kilómetro cuenta una sola vez y el acumulado solo crece.
  async challengeListSegments(challengeKey) {
    return (loadDb().virtualChallengeSegments || []).filter(r => r.challengeKey === challengeKey);
  },
  async challengeAddSegment(challengeKey, userId, seg) {
    const db = loadDb(); if (!db.virtualChallengeSegments) db.virtualChallengeSegments = [];
    // Idempotencia (2026-12-28): mismo clientSegmentId del mismo
    // usuario = mismo tramo; no se duplica al reintentar.
    if (seg.clientSegmentId) {
      const prev = db.virtualChallengeSegments.find(r => r.challengeKey === challengeKey
        && Number(r.userId) === Number(userId) && r.clientSegmentId === seg.clientSegmentId);
      if (prev) return { ...prev, duplicate: true };
    }
    const row = { id: nextId(db, 'challengeSegment'), challengeKey, userId: Number(userId),
      distM: seg.distM, rawDistM: seg.rawDistM, timeMs: seg.timeMs, adjSeconds: seg.adjSeconds,
      // 'manual' = tramo que el dueño sumó a mano con evidencia;
      // 'treadmill' = caminadora contando pasos (2026-12-28);
      // 'gps' = tramo normal en calle.
      source: seg.source === 'manual' ? 'manual' : (seg.source === 'treadmill' ? 'treadmill' : 'gps'),
      clientSegmentId: seg.clientSegmentId || null,
      startedAt: seg.startedAt || null, endedAt: seg.endedAt || null, createdAt: new Date().toISOString() };
    db.virtualChallengeSegments.push(row); saveDb(db); return row;
  },
  // Inscripciones al reto (2026-12-27, Orlan): lista pública de
  // inscritos. En producción vive en Supabase (tabla
  // virtual_challenge_entries); este adaptador de archivo es solo local.
  // Inscribirse dos veces no duplica: si ya existe, se devuelve la
  // inscripción que ya estaba con created:false.
  async challengeListEntries(challengeKey) {
    return (loadDb().virtualChallengeEntries || [])
      .filter(r => r.challengeKey === challengeKey)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  },
  async challengeAddEntry(challengeKey, userId, name) {
    const db = loadDb(); if (!db.virtualChallengeEntries) db.virtualChallengeEntries = [];
    const prev = db.virtualChallengeEntries.find(r => r.challengeKey === challengeKey && Number(r.userId) === Number(userId));
    if (prev) return { entry: prev, created: false };
    const row = { challengeKey, userId: Number(userId), name, createdAt: new Date().toISOString() };
    db.virtualChallengeEntries.push(row); saveDb(db);
    return { entry: row, created: true };
  },
  // Quitar inscrito (2026-12-27, solo dueño): borra inscripción y
  // tramos de ese usuario en ese reto.
  async challengeRemoveEntry(challengeKey, userId) {
    const db = loadDb();
    const beforeSeg = (db.virtualChallengeSegments || []).length;
    db.virtualChallengeSegments = (db.virtualChallengeSegments || [])
      .filter(r => !(r.challengeKey === challengeKey && Number(r.userId) === Number(userId)));
    const beforeEnt = (db.virtualChallengeEntries || []).length;
    db.virtualChallengeEntries = (db.virtualChallengeEntries || [])
      .filter(r => !(r.challengeKey === challengeKey && Number(r.userId) === Number(userId)));
    saveDb(db);
    return { removedEntry: beforeEnt - db.virtualChallengeEntries.length,
      removedSegments: beforeSeg - db.virtualChallengeSegments.length };
  },
};

// ---------------- Adaptador Supabase ----------------
let supabaseClient = null;
function supabase() {
  if (supabaseClient) return supabaseClient;
  // Limpieza fuerte: la llave/URL pegadas pueden traer un salto de línea
  // o un carácter invisible EN MEDIO del valor (no solo al final), y eso
  // hace que fetch falle con "invalid header value". Solo quedan los
  // caracteres ASCII imprimibles, que es todo lo que una llave o URL válida
  // puede contener.
  // Además la URL debe ser SOLO el proyecto (https://<ref>.supabase.co):
  // si trae /rest/v1 o /auth/v1 al final, el cliente lo duplica y PostgREST
  // responde "Invalid path specified in request URL" (PGRST125).
  const clean = (v) => String(v || '').replace(/[^\x21-\x7E]/g, '');
  const cleanUrl = (v) => clean(v).replace(/\/(rest|auth)\/v1\/?$/i, '').replace(/\/+$/, '');
  const url = cleanUrl(process.env.SUPABASE_URL);
  const key = clean(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!url || !key) throw new Error('Falta SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY. Sin ellas, en Vercel los datos no se comparten ni persisten.');
  let createClient;
  try { ({ createClient } = require('@supabase/supabase-js')); } catch (_) {
    throw new Error('Falta el paquete @supabase/supabase-js. Corre: npm install');
  }
  supabaseClient = createClient(url, key, { auth: { persistSession: false } });
  return supabaseClient;
}

function mapUser(r) { return r ? { id: r.id, name: r.name, email: r.email, passwordHash: r.password_hash, role: r.role, tipClabe: r.tip_clabe || '', isOwner: !!r.is_owner, approved: r.approved !== false, payoutClabe: r.payout_clabe || '', payoutBank: r.payout_bank || '', payoutHolder: r.payout_holder || '', whatsapp: r.whatsapp || '', displayName: r.display_name || '', referralCode: r.referral_code || null, referredBy: r.referred_by != null ? Number(r.referred_by) : null, lastAnnouncementsSeenAt: r.last_announcements_seen_at || null, freeSalesBank: Number(r.free_sales_bank || 0), freeSalesReferralBlocks: Number(r.free_sales_referral_blocks || 0), freeSalesMilestoneBlocks: Number(r.free_sales_milestone_blocks || 0), plan: r.plan || 'gratis', planExpiresAt: r.plan_expires_at || null, planCycleStartedAt: r.plan_cycle_started_at || null, storeSlug: r.store_slug || '', storeTemplate: r.store_template || 'dorada', storeSubtitle: r.store_subtitle || '', storePhotoPath: r.store_photo_path || '', createdAt: r.created_at } : null; }
function mapRace(r) { return r ? { id: r.id, organizerId: r.organizer_id, name: r.name, eventDate: r.event_date, location: r.location, description: r.description || '', distances: r.distances || [], shirtSizes: Array.isArray(r.shirt_sizes) ? r.shirt_sizes : ['CH', 'M', 'G', 'XG'], maxRunners: r.max_runners != null ? Number(r.max_runners) : null, startBib: r.start_bib != null ? Number(r.start_bib) : 1, registrationDeadline: r.registration_deadline || '', status: r.status || 'open', coverPath: r.cover_path || '', resultsPublished: !!r.results_published, onsiteSale: !!r.onsite_sale, onsiteFeeZone: r.onsite_fee_zone || null, onsiteFeeAmountMxn: r.onsite_fee_amount_mxn != null ? Number(r.onsite_fee_amount_mxn) : null, onsiteFeeStatus: r.onsite_fee_status || 'none', timingStatus: r.timing_status || 'none', photoStatus: r.photo_status || 'none', timingEventId: r.timing_event_id != null ? Number(r.timing_event_id) : null, infoOnly: !!r.info_only, infoText: r.info_text || '', isHidden: !!r.is_hidden, createdAt: r.created_at } : null; }
function mapRegistration(r) { return r ? { id: r.id, raceId: r.race_id, userId: r.user_id != null ? Number(r.user_id) : null, fullName: r.full_name, birthDate: r.birth_date, gender: r.gender, distanceLabel: r.distance_label, priceMxn: Number(r.price_mxn || 0), clipFeeMxn: Number(r.clip_fee_mxn || 0), totalMxn: Number(r.total_mxn || 0), shirtSize: r.shirt_size || '', whatsapp: r.whatsapp || '', emergencyName: r.emergency_name || '', emergencyPhone: r.emergency_phone || '', category: r.category || '', bib: r.bib != null ? Number(r.bib) : null, status: r.status, clipPaymentRequestId: r.clip_payment_request_id || null, paymentUrl: r.payment_url || null, externalReference: r.external_reference || null, payoutId: r.payout_id != null ? Number(r.payout_id) : null, paidAt: r.paid_at || null, waiverAccepted: !!r.waiver_accepted, waiverName: r.waiver_name || '', waiverAcceptedAt: r.waiver_accepted_at || null, createdAt: r.created_at,
    // Boleto QR / kits / cupones / registro manual (2026-12-09).
    kitDeliveredAt: r.kit_delivered_at || null, kitDeliveredBy: r.kit_delivered_by != null ? Number(r.kit_delivered_by) : null, raceCouponId: r.race_coupon_id != null ? Number(r.race_coupon_id) : null, couponCode: r.coupon_code || '', athleteEmail: r.athlete_email || '', origin: r.origin === 'manual' ? 'manual' : (r.origin === 'onsite' ? 'onsite' : 'online'), finishTimeMs: r.finish_time_ms != null ? Number(r.finish_time_ms) : null } : null; }
function mapTimingEvent(r) { return r ? { id: r.id, ownerId: r.owner_id, name: r.name, eventDate: r.event_date || '', startAt: r.start_at || null, startedAt: r.started_at || null, disabilityStartedAt: r.disability_started_at || null, location: r.location || '', distance: r.distance || '', organizer: r.organizer || '', categories: Array.isArray(r.categories) ? r.categories.map(c => String(c)) : [], finishedAt: r.finished_at || null, publicLookup: !!r.public_lookup, createdAt: r.created_at } : null; }
function mapTimingRunner(r) { return r ? { id: r.id, eventId: r.event_id, bib: Number(r.bib), name: r.name || '', gender: String(r.gender || '').toUpperCase(), age: r.age != null ? Number(r.age) : null, category: r.category || '', phone: r.phone || '', createdAt: r.created_at } : null; }
function mapTimingScan(r) { return r ? { id: r.id, eventId: r.event_id, runnerId: r.runner_id != null ? Number(r.runner_id) : null, bib: Number(r.bib), finishTimeMs: r.finish_time_ms != null ? Number(r.finish_time_ms) : null, scannedAt: r.scanned_at || null, scannedBy: r.scanned_by != null ? Number(r.scanned_by) : null, createdAt: r.created_at } : null; }
function mapOrganizerPayout(r) { return r ? { id: r.id, organizerId: r.organizer_id, raceId: r.race_id != null ? Number(r.race_id) : null, amountMxn: Number(r.amount_mxn || 0), clipFeeMxn: Number(r.clip_fee_mxn || 0), registrationsCount: Number(r.registrations_count || 0), status: r.status, receiptPath: r.receipt_path || '', createdAt: r.created_at, paidAt: r.paid_at || null } : null; }
// Fila de participante: packagePriceMxn null = ese fotógrafo no ofrece
// paquete en el evento (si la columna aún no existe, llega undefined y
// también queda null: sin paquete hasta correr el SQL).
function mapParticipant(r) { return { eventId: r.event_id, photographerId: r.photographer_id, priceMxn: Number(r.price_mxn || 20), packagePriceMxn: r.package_price_mxn != null ? Number(r.package_price_mxn) : null, joinedAt: r.joined_at }; }
function mapEvent(r, photoCount) { return r ? { id: r.id, photographerId: r.photographer_id, name: r.name, sport: r.sport, eventDate: r.event_date, location: r.location, freeMode: r.free_mode, priceMxn: Number(r.price_mxn || 20), packagePriceMxn: r.package_price_mxn != null ? Number(r.package_price_mxn) : null, coverPath: r.cover_path || '', isHidden: !!r.is_hidden, isExclusive: !!r.is_exclusive, isUpcoming: !!r.is_upcoming, isOfficial: !!r.is_official, createdAt: r.created_at, photoCount } : null; }
function mapQualityRequest(r) { return r ? { id: r.id, userId: Number(r.user_id), photoId: Number(r.photo_id), eventId: Number(r.event_id), photographerId: r.photographer_id != null ? Number(r.photographer_id) : null, email: r.email, status: r.status || 'pending', createdAt: r.created_at, sentAt: r.sent_at || null } : null; }
function mapEventSuggestion(r) { return r ? { id: r.id, photographerId: Number(r.photographer_id), name: r.name, sport: r.sport || 'Carrera', eventDate: r.event_date || '', location: r.location || '', status: r.status || 'pending', eventId: r.event_id != null ? Number(r.event_id) : null, createdAt: r.created_at, reviewedAt: r.reviewed_at || null } : null; }
function mapPhoto(r) { return r ? { id: r.id, eventId: r.event_id, filename: r.filename, mimeType: r.mime_type, bibs: r.bibs || [], price: Number(r.price || 0), photographerId: r.photographer_id != null ? Number(r.photographer_id) : null, storagePath: r.storage_path, thumbPath: r.thumb_path || '', widthPx: r.width_px != null ? Number(r.width_px) : null, heightPx: r.height_px != null ? Number(r.height_px) : null, sizeKb: r.size_kb != null ? Number(r.size_kb) : null, createdAt: r.created_at } : null; }
// Cara indexada en Rekognition (Fase 2): una fila por cara de una foto.
// fileStore guarda camelCase y Supabase snake_case; el mapper acepta las dos.
function mapFaceIndex(r) { return r ? { id: r.id, eventId: r.event_id != null ? Number(r.event_id) : Number(r.eventId), photoId: r.photo_id != null ? Number(r.photo_id) : Number(r.photoId), faceId: r.face_id || r.faceId, collectionId: r.collection_id || r.collectionId || '', createdAt: r.created_at || r.createdAt } : null; }
// Aviso "Avísame cuando haya fotos": un correo por evento; notified_at se
// llena cuando se mandó el aviso (una sola vez por correo y evento).
function mapPhotoAlert(r) { return r ? { id: r.id, eventId: r.event_id, email: r.email, notifiedAt: r.notified_at || null, createdAt: r.created_at } : null; }
function mapDownload(r) { return r ? { id: r.id, userId: r.user_id, photoId: r.photo_id, eventId: r.event_id, amount: Number(r.amount || 0), baseAmount: r.base_amount != null ? Number(r.base_amount) : null, payoutId: r.payout_id != null ? Number(r.payout_id) : null, removedAt: r.removed_at || null, commissionFree: !!r.commission_free, commissionRate: r.commission_rate != null ? Number(r.commission_rate) : null, createdAt: r.created_at } : null; }
function mapPayout(r) { return r ? { id: r.id, photographerId: r.photographer_id, amountMxn: Number(r.amount_mxn || 0), orlanFeeMxn: Number(r.orlan_fee_mxn || 0), clipFeeMxn: Number(r.clip_fee_mxn || 0), status: r.status, createdAt: r.created_at, paidAt: r.paid_at || null } : null; }
function mapView(r) { return r ? { id: r.id, kind: r.kind, photoId: r.photo_id, eventId: r.event_id, bib: r.bib || '', viewerKey: r.viewer_key, createdAt: r.created_at } : null; }
function mapApplication(r) { return r ? { id: r.id, name: r.name, city: r.city, phone: r.phone, events: r.events, camera: r.camera || '', sampleLink: r.sample_link, specialty: r.specialty || '', dorsalExp: r.dorsal_exp || '', availability: r.availability || '', clabe: r.clabe || '', message: r.message || '', status: r.status, inviteToken: r.invite_token || null, inviteExpiresAt: r.invite_expires_at || null, photographerId: r.photographer_id != null ? Number(r.photographer_id) : null, createdAt: r.created_at } : null; }
function mapAnnouncement(r) { return r ? { id: r.id, title: r.title, body: r.body, audience: r.audience || 'photographers', userId: r.user_id != null ? Number(r.user_id) : null, createdBy: r.created_by != null ? Number(r.created_by) : null, createdAt: r.created_at } : null; }
// Suscripción push web (tabla push_subscriptions): snake_case → camelCase.
function mapPushSubscription(r) { return r ? { id: r.id, userId: r.user_id != null ? Number(r.user_id) : null, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth, createdAt: r.created_at } : null; }
// Código de descuento: un evento, un % y maxUses usos (1 = un solo uso,
// como antes). uses cuenta los pagos confirmados. Si la tabla aún no
// existe en vivo (falta correr el SQL), las lecturas devuelven vacío/null.
// Si faltan las columnas nuevas (SQL viejo), uses=0 y maxUses=1: el
// código se comporta como uno de un solo uso.
// RECOMPENSAS (2026-11-20): eventId NULL = vale para CUALQUIER evento;
// isReward = cupón de recompensa (referidos / primeros 100), generado por
// el sistema, no por el dueño; rewardKind = 'referral' | 'early100'.
function mapDiscountCode(r) { return r ? { id: r.id, code: r.code, eventId: r.event_id != null ? r.event_id : null, discountPercent: Number(r.discount_percent || 20), note: r.note || '', createdBy: r.created_by != null ? Number(r.created_by) : null, used: !!r.used, usedBy: r.used_by != null ? Number(r.used_by) : null, usedAt: r.used_at || null, paymentRequestId: r.payment_request_id || null, active: r.active !== false, maxUses: Number(r.max_uses || 1), uses: Number(r.uses || 0), isReward: !!r.is_reward, rewardKind: r.reward_kind || null, createdAt: r.created_at } : null; }
// Cupón de inscripción (2026-12-09): vale para UNA carrera; maxUses
// null = sin tope; expiresAt null = sin vencimiento.
function mapRaceCoupon(r) { return r ? { id: r.id, raceId: r.race_id != null ? Number(r.race_id) : null, code: r.code, discountPercent: Number(r.discount_percent || 0), maxUses: r.max_uses != null ? Number(r.max_uses) : null, expiresAt: r.expires_at || null, createdBy: r.created_by != null ? Number(r.created_by) : null, active: r.active !== false, uses: Number(r.uses || 0), createdAt: r.created_at } : null; }
function mapPayment(r) { return r ? { id: r.id, clipPaymentRequestId: r.clip_payment_request_id, externalReference: r.external_reference, userId: r.user_id, photoId: r.photo_id, eventId: r.event_id, amount: Number(r.amount || 0), baseAmount: r.base_amount != null ? Number(r.base_amount) : null, currency: r.currency || 'MXN', status: r.status, receiptNo: r.receipt_no || '', discountCodeId: r.discount_code_id != null ? Number(r.discount_code_id) : null, commissionFree: !!r.commission_free, commissionRate: r.commission_rate != null ? Number(r.commission_rate) : null, createdAt: r.created_at, updatedAt: r.updated_at } : null; }
// Pago de mensualidad de plan (tabla plan_payments): snake_case → camelCase.
function mapPlanPayment(r) { return r ? { id: r.id, photographerId: r.photographer_id, plan: r.plan, amountMxn: Number(r.amount_mxn || 0), clipPaymentRequestId: r.clip_payment_request_id || null, paymentUrl: r.payment_url || null, status: r.status, createdAt: r.created_at, paidAt: r.paid_at || null } : null; }
function mapOnsiteFeePayment(r) { return r ? { id: r.id, raceId: r.race_id, organizerId: r.organizer_id, zone: r.zone, amountMxn: Number(r.amount_mxn || 0), clipFeeMxn: Number(r.clip_fee_mxn || 0), totalMxn: Number(r.total_mxn || 0), clipPaymentRequestId: r.clip_payment_request_id || null, paymentUrl: r.payment_url || null, status: r.status, createdAt: r.created_at, paidAt: r.paid_at || null } : null; }

// Paginación + errores reales (2026-12-28, auditoría): PostgREST
// corta en 1,000 filas sin avisar y varias lecturas convertían un
// error de base en []/null (dinero/resultados en cero, borrar o
// asignar dorsal creyendo que no hay nadie). selectAll pagina con
// .range() hasta traer todo y un error de base truena con 503 para
// que la operación NO se ejecute con datos dudosos.
function dbError(error) {
  const e = new Error('La base de datos no respondió. Inténtalo de nuevo en un momento.');
  e.status = 503; e.cause = error && error.message;
  return e;
}
async function selectAll(build) {
  const PAGE = 1000; const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw dbError(error);
    const page = data || [];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}
async function selectOne(build) {
  const { data, error } = await build();
  if (error) throw dbError(error);
  return data || null;
}

const supabaseStore = {
  kind: 'supabase',
  async photographerExists() { const { count } = await supabase().from('users').select('id', { count: 'exact', head: true }).eq('role', 'photographer'); return (count || 0) > 0; },
  async createUser(u) {
    // referred_by (recompensas): si falta correr el SQL nuevo, la
    // columna no existe y el insert fallaría; se reintenta sin ella
    // para no romper NINGÚN registro (el referido simplemente no se
    // registra, igual que cuando falta la tabla de códigos).
    const row = { name: u.name, email: u.email, password_hash: u.passwordHash, role: u.role, is_owner: !!u.isOwner, approved: u.approved !== false, payout_clabe: u.payoutClabe || '', whatsapp: u.whatsapp || '' };
    if (u.referredBy != null) row.referred_by = Number(u.referredBy);
    let res = await supabase().from('users').insert(row).select().single();
    if (res.error && (row.referred_by != null || row.whatsapp) && /referred_by|whatsapp|does not exist|42703/i.test(res.error.message || '')) {
      delete row.referred_by; delete row.whatsapp;
      res = await supabase().from('users').insert(row).select().single();
    }
    if (res.error) throw new Error(res.error.message);
    return mapUser(res.data);
  },
  async findUserByEmail(email) { const { data } = await supabase().from('users').select().ilike('email', email).maybeSingle(); return mapUser(data); },
  async findUserById(id) { const { data } = await supabase().from('users').select().eq('id', id).maybeSingle(); return mapUser(data); },
  // Lote (panel rápido 2026-11-19): varios usuarios en una sola
  // consulta, en vez de un findUserById por comprador.
  async findUsersByIds(ids) {
    const list = (ids || []).map(Number).filter(Boolean);
    if (!list.length) return [];
    const { data } = await supabase().from('users').select().in('id', list);
    return (data || []).map(mapUser);
  },
  async updateUserPassword(id, passwordHash) { const { data, error } = await supabase().from('users').update({ password_hash: passwordHash }).eq('id', id).select().single(); if (error) throw new Error(error.message); return mapUser(data); },
  async setTipClabe(userId, clabe) { const { data, error } = await supabase().from('users').update({ tip_clabe: clabe }).eq('id', userId).select().single(); if (error) throw new Error(error.message); return mapUser(data); },
  async setPayoutClabe(userId, clabe) { const { data, error } = await supabase().from('users').update({ payout_clabe: clabe }).eq('id', userId).select().single(); if (error) throw new Error(error.message); return mapUser(data); },
  // ---- Eventos compartidos ----
  // Si la tabla aún no existe en vivo (falta correr el SQL), las lecturas
  // devuelven vacío/null y el evento se comporta como antes (un solo
  // fotógrafo: su creador). Las escrituras sí fallan y avisan.
  async joinEvent(eventId, photographerId, priceMxn) {
    const { data, error } = await supabase().from('event_photographers').upsert({ event_id: eventId, photographer_id: photographerId, price_mxn: priceMxn }, { onConflict: 'event_id,photographer_id' }).select().single();
    if (error) throw new Error(error.message);
    return mapParticipant(data);
  },
  async leaveEvent(eventId, photographerId) {
    const { error, count } = await supabase().from('event_photographers').delete({ count: 'exact' }).eq('event_id', eventId).eq('photographer_id', photographerId);
    if (error) throw new Error(error.message);
    return count || 0;
  },
  async listParticipants(eventId) {
    try {
      const { data, error } = await supabase().from('event_photographers').select().eq('event_id', eventId).order('joined_at');
      if (error) return [];
      return (data || []).map(mapParticipant);
    } catch (_) { return []; }
  },
  // Lote (panel rápido 2026-11-19): TODAS las filas de participantes en
  // una sola consulta, en vez de una por evento (N+1). Mismo orden
  // (joined_at) y misma forma que listParticipants.
  async listAllParticipants() {
    try {
      const { data, error } = await supabase().from('event_photographers').select().order('joined_at');
      if (error) return [];
      return (data || []).map(mapParticipant);
    } catch (_) { return []; }
  },
  async getParticipant(eventId, photographerId) {
    try {
      const { data, error } = await supabase().from('event_photographers').select().eq('event_id', eventId).eq('photographer_id', photographerId).maybeSingle();
      if (error || !data) return null;
      return mapParticipant(data);
    } catch (_) { return null; }
  },
  // Precio de paquete (2026-12-29): upsert que SOLO toca
  // package_price_mxn; en la fila nueva price_mxn lleva el precio de
  // foto vigente (fallback) y en conflicto PostgREST no pisa price_mxn
  // porque no va en el payload de actualización... ojo: upsert manda
  // todas las columnas del objeto, así que price_mxn se incluye solo
  // cuando la fila no existe (se revisa antes) para no pisar el precio.
  // Si la columna package_price_mxn aún no existe (falta el SQL), el
  // error se propaga y el panel avisa en vez de fallar en silencio.
  async setParticipantPackagePrice(eventId, photographerId, packagePriceMxn, fallbackPriceMxn) {
    const existing = await this.getParticipant(eventId, photographerId);
    const payload = { event_id: eventId, photographer_id: photographerId, package_price_mxn: packagePriceMxn };
    if (!existing) payload.price_mxn = fallbackPriceMxn;
    const { data, error } = await supabase().from('event_photographers').upsert(payload, { onConflict: 'event_id,photographer_id' }).select().single();
    if (error) throw new Error(error.message);
    return mapParticipant(data);
  },
  async listJoinedEventIds(photographerId) {
    try {
      const { data, error } = await supabase().from('event_photographers').select('event_id').eq('photographer_id', photographerId);
      if (error) return [];
      return (data || []).map(r => r.event_id);
    } catch (_) { return []; }
  },
  // ---- Sugerir evento + álbum oficial (2026-12-13) ----
  // Si la tabla aún no existe (falta correr el SQL), las lecturas
  // devuelven vacío/null; las escrituras fallan y avisan.
  async createEventSuggestion(s) {
    const { data, error } = await supabase().from('event_suggestions').insert({ photographer_id: s.photographerId, name: s.name, sport: s.sport, event_date: s.eventDate || null, location: s.location || '' }).select().single();
    if (error) throw new Error(error.message);
    return mapEventSuggestion(data);
  },
  async listEventSuggestions() {
    try {
      const { data, error } = await supabase().from('event_suggestions').select().order('id', { ascending: false });
      if (error) return [];
      return (data || []).map(mapEventSuggestion);
    } catch (_) { return []; }
  },
  async getEventSuggestion(id) {
    try {
      const { data, error } = await supabase().from('event_suggestions').select().eq('id', id).maybeSingle();
      if (error || !data) return null;
      return mapEventSuggestion(data);
    } catch (_) { return null; }
  },
  async updateEventSuggestion(id, patch) {
    const p = {};
    if (patch.status !== undefined) p.status = patch.status;
    if (patch.eventId !== undefined) p.event_id = patch.eventId;
    if (patch.reviewedAt !== undefined) p.reviewed_at = patch.reviewedAt;
    const { data, error } = await supabase().from('event_suggestions').update(p).eq('id', id).select().single();
    if (error) throw new Error(error.message);
    return mapEventSuggestion(data);
  },
  async createQualityRequest(r) {
    const { data, error } = await supabase().from('quality_requests').insert({ user_id: r.userId, photo_id: r.photoId, event_id: r.eventId, photographer_id: r.photographerId, email: r.email }).select().single();
    if (error) throw new Error(error.message);
    return mapQualityRequest(data);
  },
  async listQualityRequests() {
    try { const { data, error } = await supabase().from('quality_requests').select().order('id', { ascending: false }); if (error) return []; return (data || []).map(mapQualityRequest); } catch (_) { return []; }
  },
  async getQualityRequest(id) {
    try { const { data, error } = await supabase().from('quality_requests').select().eq('id', id).maybeSingle(); if (error || !data) return null; return mapQualityRequest(data); } catch (_) { return null; }
  },
  async updateQualityRequest(id, patch) {
    const p = {}; if (patch.status !== undefined) p.status = patch.status; if (patch.sentAt !== undefined) p.sent_at = patch.sentAt;
    const { data, error } = await supabase().from('quality_requests').update(p).eq('id', id).select().single();
    if (error) throw new Error(error.message); return mapQualityRequest(data);
  },
  async setDisplayName(userId, name) {
    const { data, error } = await supabase().from('users').update({ display_name: name }).eq('id', userId).select().single();
    if (error) throw new Error(error.message);
    return mapUser(data);
  },
  async listPhotographers() { const { data } = await supabase().from('users').select().eq('role', 'photographer').order('id'); return (data || []).map(mapUser); },
  // Usuarios por rol (fan-out push de avisos, 2026-12-07): solo ids,
  // paginado para no toparse con el tope de 1000 filas de PostgREST.
  async listUsersByRole(role) {
    try {
      const ids = [];
      const PAGE = 1000, MAX = 20000;
      for (let from = 0; from < MAX; from += PAGE) {
        const { data, error } = await supabase().from('users').select('id').eq('role', role).order('id').range(from, from + PAGE - 1);
        if (error) throw new Error(error.message);
        const r = data || [];
        ids.push(...r.map(x => ({ id: x.id })));
        if (r.length < PAGE) break;
      }
      return ids;
    } catch (_) { return []; }
  },
  // Conteo exacto de cuentas por rol (panel del dueño, 2026-12-05):
  // 4 conteos head en paralelo, sin traer filas. "otros" = total menos
  // los tres roles conocidos, así el total siempre es la suma del
  // desglose. Si un conteo falla, se avisa (el panel oculta la tarjeta
  // en vez de mostrar un cero falso).
  async countUsersByRole() {
    const q = (role) => role ? supabase().from('users').select('id', { count: 'exact', head: true }).eq('role', role) : supabase().from('users').select('id', { count: 'exact', head: true });
    const [totalRes, phRes, atRes, orgRes] = await Promise.all([q(null), q('photographer'), q('athlete'), q('organizer')]);
    for (const r of [totalRes, phRes, atRes, orgRes]) if (r.error) throw new Error(r.error.message);
    const total = totalRes.count || 0, fotografos = phRes.count || 0, atletas = atRes.count || 0, organizadores = orgRes.count || 0;
    return { total, fotografos, atletas, organizadores, otros: Math.max(0, total - fotografos - atletas - organizadores) };
  },
  async updateUser(id, patch) {
    const p = {};
    if (patch.approved !== undefined) p.approved = !!patch.approved;
    if (patch.isOwner !== undefined) p.is_owner = !!patch.isOwner;
    if (patch.payoutClabe !== undefined) p.payout_clabe = patch.payoutClabe;
    if (patch.payoutBank !== undefined) p.payout_bank = patch.payoutBank;
    if (patch.payoutHolder !== undefined) p.payout_holder = patch.payoutHolder;
    if (patch.whatsapp !== undefined) p.whatsapp = patch.whatsapp;
    if (patch.displayName !== undefined) p.display_name = patch.displayName;
    if (patch.storeSlug !== undefined) p.store_slug = patch.storeSlug;
    if (patch.storeTemplate !== undefined) p.store_template = patch.storeTemplate;
    if (patch.storeSubtitle !== undefined) p.store_subtitle = patch.storeSubtitle;
    if (patch.storePhotoPath !== undefined) p.store_photo_path = patch.storePhotoPath;
    if (patch.lastAnnouncementsSeenAt !== undefined) p.last_announcements_seen_at = patch.lastAnnouncementsSeenAt;
    if (patch.tipClabe !== undefined) p.tip_clabe = patch.tipClabe;
    if (patch.referralCode !== undefined) p.referral_code = patch.referralCode || null;
    if (patch.freeSalesBank !== undefined) p.free_sales_bank = Math.max(0, Math.floor(Number(patch.freeSalesBank)) || 0);
    if (patch.freeSalesReferralBlocks !== undefined) p.free_sales_referral_blocks = Math.max(0, Math.floor(Number(patch.freeSalesReferralBlocks)) || 0);
    if (patch.freeSalesMilestoneBlocks !== undefined) p.free_sales_milestone_blocks = Math.max(0, Math.floor(Number(patch.freeSalesMilestoneBlocks)) || 0);
    // Planes (2026-11-24): si faltan las columnas (SQL sin correr), se
    // reintenta sin ellas para no romper el resto del update.
    if (patch.plan !== undefined) p.plan = String(patch.plan || 'gratis');
    if (patch.planExpiresAt !== undefined) p.plan_expires_at = patch.planExpiresAt || null;
    if (patch.planCycleStartedAt !== undefined) p.plan_cycle_started_at = patch.planCycleStartedAt || null;
    let { data, error } = await supabase().from('users').update(p).eq('id', id).select().single();
    if (error && (p.plan !== undefined || p.plan_expires_at !== undefined || p.whatsapp !== undefined) && /plan|whatsapp|42703/i.test(error.message || '')) {
      delete p.plan; delete p.plan_expires_at; delete p.plan_cycle_started_at; delete p.whatsapp;
      ({ data, error } = await supabase().from('users').update(p).eq('id', id).select().single());
    }
    if (error) throw new Error(error.message);
    return mapUser(data);
  },
  // ---- Recompensas (2026-11-20) ----
  async getUserByReferralCode(code) {
    const want = String(code || '').trim().toUpperCase();
    if (!want) return null;
    try {
      const { data, error } = await supabase().from('users').select().eq('referral_code', want).maybeSingle();
      if (error) return null;
      return mapUser(data);
    } catch (_) { return null; }
  },
  async countReferralsByUser(userId) {
    try {
      const { count } = await supabase().from('users').select('id', { count: 'exact', head: true }).eq('referred_by', Number(userId));
      return count || 0;
    } catch (_) { return 0; }
  },
  async listReferredUsers(userId) {
    try {
      const { data, error } = await supabase().from('users').select('id,name,created_at').eq('referred_by', Number(userId)).order('id');
      if (error) return [];
      return (data || []).map(r => ({ id: r.id, name: r.name, createdAt: r.created_at }));
    } catch (_) { return []; }
  },
  async getRewardCoupon(userId, kind) {
    try {
      const { data, error } = await supabase().from('discount_codes').select().eq('created_by', Number(userId)).eq('is_reward', true).eq('reward_kind', String(kind || '')).maybeSingle();
      if (error) return null;
      return mapDiscountCode(data);
    } catch (_) { return null; }
  },
  // ¿Está entre los primeros 100 atletas por orden de registro (id)?
  async isEarlyAthlete(userId) {
    try {
      const { data, error } = await supabase().from('users').select('id').eq('role', 'athlete').order('id').limit(100);
      if (error) return false;
      return (data || []).some(r => Number(r.id) === Number(userId));
    } catch (_) { return false; }
  },
  // ---- Recompensas para FOTÓGRAFOS (2026-11-20) ----
  // Ventas pagadas de UN fotógrafo: descargas con amount > 0 de fotos
  // suyas (quien la subió; en fotos viejas sin photographer_id, el
  // creador del evento). Se leen descargas, fotos y eventos en lote
  // (patrón D22) y se cuentan en memoria; con el volumen actual
  // (decenas) es barato. Sin el SQL nuevo devuelve 0 sin romper nada.
  async countPaidSalesByPhotographer(photographerId) {
    try {
      const pageAll = async (table, cols) => {
        const rows = [];
        const PAGE = 1000, MAX = 20000;
        for (let from = 0; from < MAX; from += PAGE) {
          const { data, error } = await supabase().from(table).select(cols).order('id').range(from, from + PAGE - 1);
          if (error) throw new Error(error.message);
          const r = data || [];
          rows.push(...r);
          if (r.length < PAGE) break;
        }
        return rows;
      };
      const [dls, photos, events] = await Promise.all([
        this.listAllDownloads(),
        pageAll('photos', 'id,photographer_id,event_id'),
        pageAll('events', 'id,photographer_id'),
      ]);
      const evById = new Map((events || []).map(e => [e.id, e]));
      const photoById = new Map((photos || []).map(p => [p.id, p]));
      let n = 0;
      for (const d of (dls || [])) {
        if (Number(d.amount || 0) <= 0) continue;
        const p = photoById.get(Number(d.photoId));
        if (!p) continue;
        const owner = p.photographerId != null ? Number(p.photographerId) : (evById.get(p.eventId) ? Number(evById.get(p.eventId).photographerId) : null);
        if (owner === Number(photographerId)) n++;
      }
      return n;
    } catch (_) { return 0; }
  },
  // Fotógrafos invitados por este usuario, con si cada uno ya hizo su
  // primera venta pagada (eso es lo que da la estrella).
  async listReferredPhotographersWithSale(userId) {
    try {
      const { data, error } = await supabase().from('users').select('id,name,created_at').eq('referred_by', Number(userId)).eq('role', 'photographer').order('id');
      if (error) return [];
      const out = [];
      for (const r of (data || [])) out.push({ id: r.id, name: r.name, createdAt: r.created_at, hasSold: (await this.countPaidSalesByPhotographer(r.id)) > 0 });
      return out;
    } catch (_) { return []; }
  },
  // Descuenta UNA venta sin comisión del banco con compare-and-swap:
  // solo se descuenta si el banco sigue siendo el mismo que se leyó
  // (si dos confirmaciones llegan a la vez, la segunda re-lee y
  // reintenta, hasta 3 veces). Devuelve true si se descontó. Sin el
  // SQL nuevo, el banco es 0 y devuelve false sin romper nada.
  async consumeFreeSale(userId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const user = await this.findUserById(userId);
        if (!user || Number(user.freeSalesBank || 0) <= 0) return false;
        const bank = Number(user.freeSalesBank || 0);
        const { data, error } = await supabase().from('users').update({ free_sales_bank: bank - 1 }).eq('id', Number(userId)).eq('free_sales_bank', bank).select().single();
        if (!error && data) return true;
        if (error && /free_sales_bank|42703/i.test(error.message || '')) return false;
      } catch (_) { return false; }
    }
    return false;
  },
  async getDownloadByUserPhoto(userId, photoId) {
    try {
      const { data, error } = await supabase().from('downloads').select().eq('user_id', Number(userId)).eq('photo_id', Number(photoId)).maybeSingle();
      if (error) return null;
      return mapDownload(data);
    } catch (_) { return null; }
  },
  // Panel rápido 2026-11-19 (D22): ANTES cada evento pedía su conteo de
  // fotos con una consulta count SEGUIDA (N consultas en serie: con 3
  // eventos ya eran 3 idas y vueltas por cada listEvents, y listEvents
  // se llama varias veces al abrir el panel). AHORA los conteos salen
  // de UNA sola consulta (id + event_id de todas las fotos, paginada)
  // y se cuentan en memoria: 2 consultas en total, no N+1.
  async listPhotoCountsByEvent() {
    const counts = new Map();
    const PAGE = 1000, MAX = 20000;
    for (let from = 0; from < MAX; from += PAGE) {
      const { data, error } = await supabase().from('photos').select('id,event_id').order('id').range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      const rows = data || [];
      for (const r of rows) counts.set(r.event_id, (counts.get(r.event_id) || 0) + 1);
      if (rows.length < PAGE) break;
    }
    return counts;
  },
  async listEvents() {
    const { data } = await supabase().from('events').select().order('id', { ascending: false });
    const counts = await this.listPhotoCountsByEvent().catch(() => null);
    if (counts) return (data || []).map(e => mapEvent(e, counts.get(e.id) || 0));
    // Respaldo si el conteo en lote falla: conteo por evento, como antes.
    const out = [];
    for (const e of data || []) { const { count } = await supabase().from('photos').select('id', { count: 'exact', head: true }).eq('event_id', e.id); out.push(mapEvent(e, count || 0)); }
    return out;
  },
  async getEvent(id) { const { data } = await supabase().from('events').select().eq('id', id).maybeSingle(); return mapEvent(data); },
  // Lote (panel rápido 2026-11-19): varios eventos en una sola consulta.
  async listEventsByIds(ids) {
    const list = (ids || []).map(Number).filter(Boolean);
    if (!list.length) return [];
    const { data } = await supabase().from('events').select().in('id', list);
    return (data || []).map(e => mapEvent(e));
  },
  // Panel rápido 2026-11-19 (D22): ids de los álbumes ya caducados, con
  // UNA consulta por fecha (event_date + 60 días <= hoy), sin listar
  // todos los eventos ni contar sus fotos. cutoff es 'YYYY-MM-DD'
  // (hoy - 60 días, UTC). El límite inferior '1000-01-01' deja fuera
  // fechas vacías o nulas (un evento sin fecha nunca caduca).
  async listExpiredEventIds(cutoff) {
    const { data, error } = await supabase().from('events').select('id').gt('event_date', '1000-01-01').lte('event_date', String(cutoff));
    if (error) throw new Error(error.message);
    return (data || []).map(r => r.id);
  },
  async createEvent(e) {
    const ins = { photographer_id: e.photographerId, name: e.name, sport: e.sport, event_date: e.eventDate, location: e.location, free_mode: e.freeMode !== false, price_mxn: e.priceMxn !== undefined ? e.priceMxn : 20 };
    // Álbum exclusivo: la columna solo se manda cuando es exclusivo, para
    // que crear eventos normales no se rompa si aún no se corrió el SQL
    // (falta el ALTER): si la columna no existe, se reintenta sin ella y
    // el evento queda como álbum normal, igual que con las columnas de
    // metadatos de las fotos.
    if (e.isExclusive === true) ins.is_exclusive = true;
    if (e.isUpcoming === true) ins.is_upcoming = true;
    if (e.isOfficial === true) ins.is_official = true;
    if (e.packagePriceMxn != null) ins.package_price_mxn = e.packagePriceMxn;
    let { data, error } = await supabase().from('events').insert(ins).select().single();
    if (error && /is_exclusive/i.test(error.message || '')) {
      delete ins.is_exclusive;
      ({ data, error } = await supabase().from('events').insert(ins).select().single());
    }
    // Misma tolerancia para is_upcoming: si falta la columna, el evento
    // se crea como álbum normal (el dueño lo puede marcar después, una
    // vez corrido el SQL).
    if (error && /is_upcoming/i.test(error.message || '')) {
      delete ins.is_upcoming;
      ({ data, error } = await supabase().from('events').insert(ins).select().single());
    }
    // Misma tolerancia para is_official (álbum oficial 2026-12-13): sin
    // la columna el evento se crea igual y la insignia sale por ser del
    // dueño; al correr el SQL ya queda marcado oficial.
    if (error && /is_official/i.test(error.message || '')) {
      delete ins.is_official;
      ({ data, error } = await supabase().from('events').insert(ins).select().single());
    }
    if (error) throw new Error(error.message); return mapEvent(data, 0);
  },
  async updateEvent(id, patch) {
    const p = {}; if (patch.freeMode !== undefined) p.free_mode = patch.freeMode;
    if (patch.priceMxn !== undefined) p.price_mxn = patch.priceMxn;
    if (patch.isHidden !== undefined) p.is_hidden = patch.isHidden;
    if (patch.isExclusive !== undefined) p.is_exclusive = patch.isExclusive;
    if (patch.isUpcoming !== undefined) p.is_upcoming = patch.isUpcoming;
    if (patch.isOfficial !== undefined) p.is_official = patch.isOfficial;
    if (patch.name !== undefined) p.name = patch.name;
    if (patch.coverPath !== undefined) p.cover_path = patch.coverPath;
    if (patch.packagePriceMxn !== undefined) p.package_price_mxn = patch.packagePriceMxn;
    const { data, error } = await supabase().from('events').update(p).eq('id', id).select().single();
    // El precio de paquete no debe fallar en silencio (p. ej. falta la
    // columna): si el parche lo trae, el error se propaga al panel.
    if (error && patch.packagePriceMxn !== undefined) throw new Error(error.message);
    return mapEvent(data);
  },
  async setEventCover(id, f) {
    const ev = await this.getEvent(id);
    const ext = f.mimeType === 'image/png' ? 'png' : 'jpg';
    const coverPath = `covers/${id}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const { error: upErr } = await supabase().storage.from('photos').upload(coverPath, f.fileBuffer, { contentType: f.mimeType, upsert: true });
    if (upErr) throw new Error('No se pudo subir la portada: ' + upErr.message);
    if (ev && ev.coverPath) { try { await supabase().storage.from('photos').remove([ev.coverPath]); } catch (_) {} }
    await supabase().from('events').update({ cover_path: coverPath }).eq('id', id);
    return coverPath;
  },
  async getEventCover(id) {
    const ev = await this.getEvent(id);
    if (!ev || !ev.coverPath) return null;
    const { data, error } = await supabase().storage.from('photos').download(ev.coverPath);
    if (error || !data) return null;
    return { bytes: Buffer.from(await data.arrayBuffer()), mimeType: String(ev.coverPath).endsWith('.png') ? 'image/png' : 'image/jpeg' };
  },
  async setStorePhoto(userId, f) {
    const u = await this.findUserById(userId);
    const ext = f.mimeType === 'image/png' ? 'png' : 'jpg';
    const photoPath = `store-photos/${userId}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const { error: upErr } = await supabase().storage.from('photos').upload(photoPath, f.fileBuffer, { contentType: f.mimeType, upsert: true });
    if (upErr) throw new Error('No se pudo subir la foto de perfil: ' + upErr.message);
    if (u && u.storePhotoPath) { try { await supabase().storage.from('photos').remove([u.storePhotoPath]); } catch (_) {} }
    const { error } = await supabase().from('users').update({ store_photo_path: photoPath }).eq('id', userId);
    if (error) throw new Error(error.message);
    return photoPath;
  },
  async getStorePhoto(userId) {
    const u = await this.findUserById(userId);
    if (!u || !u.storePhotoPath) return null;
    const { data, error } = await supabase().storage.from('photos').download(u.storePhotoPath);
    if (error || !data) return null;
    return { bytes: Buffer.from(await data.arrayBuffer()), mimeType: String(u.storePhotoPath).endsWith('.png') ? 'image/png' : 'image/jpeg' };
  },
  async setRaceCover(id, f) {
    const race = await this.getRace(id);
    const ext = f.mimeType === 'image/png' ? 'png' : 'jpg';
    const coverPath = `race-covers/${id}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const { error: upErr } = await supabase().storage.from('photos').upload(coverPath, f.fileBuffer, { contentType: f.mimeType, upsert: true });
    if (upErr) throw new Error('No se pudo subir la portada: ' + upErr.message);
    const { error: updErr } = await supabase().from('races').update({ cover_path: coverPath }).eq('id', id);
    if (updErr) throw new Error('No se pudo guardar la portada: ' + updErr.message);
    if (race && race.coverPath) { try { await supabase().storage.from('photos').remove([race.coverPath]); } catch (_) {} }
    return coverPath;
  },
  async getRaceCover(id) {
    const race = await this.getRace(id);
    if (!race || !race.coverPath) return null;
    const { data, error } = await supabase().storage.from('photos').download(race.coverPath);
    if (error || !data) return null;
    return { bytes: Buffer.from(await data.arrayBuffer()), mimeType: String(race.coverPath).endsWith('.png') ? 'image/png' : 'image/jpeg' };
  },
  // Comprobante de pago del organizador (2026-11-29): mismo patrón que
  // la portada de carrera, pero el archivo es privado (lo sirve el
  // servidor solo al dueño o al organizador dueño de ese pago).
  async setOrganizerPayoutReceipt(id, f) {
    const payout = await this.getOrganizerPayout(id);
    if (!payout) return null;
    const ext = f.mimeType === 'image/png' ? 'png' : 'jpg';
    const receiptPath = `payout-receipts/${id}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const { error: upErr } = await supabase().storage.from('photos').upload(receiptPath, f.fileBuffer, { contentType: f.mimeType, upsert: true });
    if (upErr) throw new Error('No se pudo subir el comprobante: ' + upErr.message);
    if (payout.receiptPath) { try { await supabase().storage.from('photos').remove([payout.receiptPath]); } catch (_) {} }
    await supabase().from('organizer_payouts').update({ receipt_path: receiptPath }).eq('id', id);
    return receiptPath;
  },
  async getOrganizerPayoutReceipt(id) {
    const payout = await this.getOrganizerPayout(id);
    if (!payout || !payout.receiptPath) return null;
    const { data, error } = await supabase().storage.from('photos').download(payout.receiptPath);
    if (error || !data) return null;
    return { bytes: Buffer.from(await data.arrayBuffer()), mimeType: String(payout.receiptPath).endsWith('.png') ? 'image/png' : 'image/jpeg' };
  },
  async deleteEvent(id) {
    const ev = await this.getEvent(id);
    const photos = await this.listPhotos(id);
    const paths = photos.map(p => p.storagePath).filter(Boolean);
    for (const p of photos) if (p.thumbPath) paths.push(p.thumbPath);
    if (ev && ev.coverPath) paths.push(ev.coverPath);
    for (let i = 0; i < paths.length; i += 100) { await supabase().storage.from('photos').remove(paths.slice(i, i + 100)); }
    await supabase().from('photos').delete().eq('event_id', id);
    try { await supabase().from('photo_faces').delete().eq('event_id', id); } catch (_) {}
    try { await supabase().from('photo_alerts').delete().eq('event_id', id); } catch (_) {}
    try { await supabase().from('event_photographers').delete().eq('event_id', id); } catch (_) {}
    await supabase().from('events').delete().eq('id', id);
    return { photos: photos.length };
  },
  async listPhotos(eventId) { const rows = await selectAll((a, b) => supabase().from('photos').select().eq('event_id', eventId).order('id').range(a, b)); return rows.map(mapPhoto); },
  // Lista TODOS los ids de fotos de un evento, paginando con .range():
  // PostgREST limita a 1,000 filas por defecto (listPhotos() ya pagina igual)
  // en tandas de 1,000; el maratón pasó de 2,000 fotos el 2026-12-07.
  // El backfill de caras lo usa para recorrer el evento completo.
  async listAllPhotoIds(eventId) {
    const ids = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase().from('photos').select('id').eq('event_id', eventId).order('id').range(from, from + PAGE - 1);
      if (error || !data || !data.length) break;
      for (const row of data) ids.push(Number(row.id));
      if (data.length < PAGE) break;
    }
    return ids;
  },
  // Lote (panel rápido 2026-11-19): las fotos de varios eventos (o de
  // varias fotos por id) en una sola consulta .in(), en vez de una
  // consulta por evento/foto.
  async listPhotosByEventIds(ids) {
    const list = (ids || []).map(Number).filter(Boolean);
    if (!list.length) return [];
    /* Paginado con .range() por tandas de 1,000: varios eventos juntos pueden pasar el tope de 1,000 filas de PostgREST. */ const rows = []; const PAGE = 1000; for (let from = 0; ; from += PAGE) { const { data: page } = await supabase().from('photos').select().in('event_id', list).order('id').range(from, from + PAGE - 1); if (!page || !page.length) break; rows.push(...page); if (page.length < PAGE) break; } const data = rows;
    return (data || []).map(mapPhoto);
  },
  async listPhotosByIds(ids) {
    const list = (ids || []).map(Number).filter(Boolean);
    if (!list.length) return [];
    const { data } = await supabase().from('photos').select().in('id', list).order('id');
    return (data || []).map(mapPhoto);
  },
  async getPhoto(id) { const { data } = await supabase().from('photos').select().eq('id', id).maybeSingle(); return mapPhoto(data); },
  async createPhoto(p) {
    const ext = (String(p.filename || 'foto.jpg').split('.').pop() || 'jpg').toLowerCase();
    const storagePath = `photos/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const { error: upErr } = await supabase().storage.from('photos').upload(storagePath, p.fileBuffer, { contentType: p.mimeType, upsert: true });
    if (upErr) throw new Error('No se pudo subir la foto al bucket: ' + upErr.message);
    let ins = { event_id: p.eventId, filename: p.filename, mime_type: p.mimeType, bibs: p.bibs || [], price: p.price || 0, storage_path: storagePath };
    if (p.photographerId != null) ins.photographer_id = p.photographerId;
    // Metadatos de la foto (resolución y tamaño, para la vista ampliada):
    // los manda el cliente al subir. Si las columnas aún no existen en
    // vivo (falta el ALTER), se reintenta sin ellas, igual que con
    // photographer_id: la foto queda guardada sin metadatos.
    if (p.widthPx != null) ins.width_px = Number(p.widthPx);
    if (p.heightPx != null) ins.height_px = Number(p.heightPx);
    if (p.sizeKb != null) ins.size_kb = Number(p.sizeKb);
    let { data, error } = await supabase().from('photos').insert(ins).select().single();
    // Si la columna photographer_id aún no existe en vivo (falta el
    // ALTER), reintentar sin ella: la foto queda guardada y su dueño se
    // resuelve por el evento, como antes. Lo mismo con las columnas de
    // metadatos (width_px / height_px / size_kb).
    if (error && /photographer_id|width_px|height_px|size_kb/i.test(error.message || '')) {
      delete ins.photographer_id; delete ins.width_px; delete ins.height_px; delete ins.size_kb;
      ({ data, error } = await supabase().from('photos').insert(ins).select().single());
    }
    if (error) throw new Error(error.message);
    // Miniatura opcional para que la galería cargue rápido: se sube a
    // thumbs/ DESPUÉS de crear la fila. Así, si la columna thumb_path aún
    // no existe en la base en vivo (falta correr el ALTER), la subida no se
    // rompe: la foto queda guardada y la galería usa la foto completa.
    if (p.thumbBuffer && p.thumbBuffer.length) {
      const thumbPath = `thumbs/${data.id}-${crypto.randomBytes(6).toString('hex')}.jpg`;
      const { error: thErr } = await supabase().storage.from('photos').upload(thumbPath, p.thumbBuffer, { contentType: 'image/jpeg', upsert: true });
      if (!thErr) {
        const { error: updErr } = await supabase().from('photos').update({ thumb_path: thumbPath }).eq('id', data.id);
        if (!updErr) return mapPhoto({ ...data, thumb_path: thumbPath });
        try { await supabase().storage.from('photos').remove([thumbPath]); } catch (_) {}
      }
    }
    return mapPhoto(data);
  },
  // Backfill de miniaturas (fotos viejas sin thumb_path): sube el archivo
  // a thumbs/ y apunta la fila a él. Misma ruta que createPhoto.
  async saveThumbBuffer(photoId, buffer) {
    const thumbPath = `thumbs/${Number(photoId)}-${crypto.randomBytes(6).toString('hex')}.jpg`;
    const { error } = await supabase().storage.from('photos').upload(thumbPath, buffer, { contentType: 'image/jpeg', upsert: true });
    if (error) throw new Error('No se pudo subir la miniatura: ' + error.message);
    return thumbPath;
  },
  async setPhotoThumb(id, thumbPath) {
    const { data, error } = await supabase().from('photos').update({ thumb_path: thumbPath || '' }).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapPhoto(data);
  },
  async updatePhoto(id, patch) {
    const p = {}; if (patch.bibs !== undefined) p.bibs = patch.bibs; if (patch.price !== undefined) p.price = patch.price;
    // Metadatos de la vista ampliada (los guarda /api/photo-meta la
    // primera vez que se calculan, para no volver a leer la foto).
    if (patch.widthPx !== undefined && patch.widthPx != null) p.width_px = Number(patch.widthPx);
    if (patch.heightPx !== undefined && patch.heightPx != null) p.height_px = Number(patch.heightPx);
    if (patch.sizeKb !== undefined && patch.sizeKb != null) p.size_kb = Number(patch.sizeKb);
    const { data } = await supabase().from('photos').update(p).eq('id', id).select().single(); return mapPhoto(data);
  },
  async deletePhoto(id) {
    const ph = await this.getPhoto(id);
    if (ph && ph.storagePath) await supabase().storage.from('photos').remove([ph.storagePath]);
    if (ph && ph.thumbPath) { try { await supabase().storage.from('photos').remove([ph.thumbPath]); } catch (_) {} }
    // Las caras indexadas de la foto (Fase 2) se borran con ella; se
    // devuelven sus FaceIds para borrarlas de Rekognition.
    const faceIds = await this.deleteFaceIndexByPhoto(id).catch(() => []);
    await supabase().from('photos').delete().eq('id', id);
    return faceIds;
  },
  // ---- Búsqueda por selfie instantánea (Fase 2, Rekognition) ----
  // Si la tabla photo_faces aún no existe en vivo (falta correr el SQL),
  // las lecturas devuelven vacío (la búsqueda cae a la Fase 1) y las
  // escrituras fallan y avisan.
  async listFaceIndex(eventId) {
    try {
      const { data, error } = await supabase().from('photo_faces').select().eq('event_id', eventId).order('id');
      if (error) return [];
      return (data || []).map(mapFaceIndex);
    } catch (_) { return []; }
  },
  // Índice de caras COMPLETO, paginado igual que listAllPhotoIds: con
  // más de 1,000 caras el .select() sin .range() también se corta y el
  // backfill re-indexaría fotos ya indexadas (duplicados en Rekognition).
  async listAllFaceIndex(eventId) {
    const out = [];
    const PAGE = 1000;
    try {
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase().from('photo_faces').select().eq('event_id', eventId).order('id').range(from, from + PAGE - 1);
        if (error || !data || !data.length) break;
        out.push(...data.map(mapFaceIndex));
        if (data.length < PAGE) break;
      }
    } catch (_) { /* devuelve lo acumulado */ }
    return out;
  },
  async addFaceIndex(rows) {
    const list = (rows || []).map(r => ({ event_id: Number(r.eventId), photo_id: Number(r.photoId), face_id: String(r.faceId), collection_id: String(r.collectionId || '') }));
    if (!list.length) return [];
    const { data, error } = await supabase().from('photo_faces').upsert(list, { onConflict: 'face_id' }).select();
    if (error) throw new Error(error.message);
    return (data || []).map(mapFaceIndex);
  },
  async deleteFaceIndexByPhoto(photoId) {
    const { data } = await supabase().from('photo_faces').delete().eq('photo_id', photoId).select('face_id');
    return (data || []).map(r => r.face_id);
  },
  async deleteFaceIndexByEvent(eventId) {
    const { data } = await supabase().from('photo_faces').delete().eq('event_id', eventId).select('face_id');
    return (data || []).map(r => r.face_id);
  },
  // Si el usuario ya tenía esta foto y la había quitado de "Mis fotos",
  // se reactiva el mismo registro (no se duplica): las estadísticas
  // cuentan un solo registro por foto guardada.
  async addDownload(d) {
    const { data: old } = await supabase().from('downloads').select().eq('user_id', d.userId).eq('photo_id', d.photoId).not('removed_at', 'is', null).limit(1).maybeSingle();
    if (old) {
      const patch = { removed_at: null };
      if (d.amount !== undefined) patch.amount = d.amount;
      if (d.eventId !== undefined) patch.event_id = d.eventId;
      if (d.baseAmount !== undefined) patch.base_amount = d.baseAmount != null ? Number(d.baseAmount) : null;
      if (d.commissionFree !== undefined) patch.commission_free = !!d.commissionFree;
      if (d.commissionRate !== undefined) patch.commission_rate = d.commissionRate != null ? Number(d.commissionRate) : null;
      const { data } = await supabase().from('downloads').update(patch).eq('id', old.id).select().single();
      return data;
    }
    // base_amount (recompensas), commission_free (recompensas de
    // fotógrafos) y commission_rate (planes 2026-11-24): si falta correr
    // el SQL nuevo, la columna no existe y el insert fallaría; se
    // reintenta sin ellas para no romper NINGUNA descarga (el reparto
    // de esa venta cae al normal, sin el ajuste).
    const insertRow = { user_id: d.userId, photo_id: d.photoId, event_id: d.eventId, amount: d.amount || 0 };
    if (d.baseAmount != null) insertRow.base_amount = Number(d.baseAmount);
    if (d.commissionFree) insertRow.commission_free = true;
    if (d.commissionRate != null) insertRow.commission_rate = Number(d.commissionRate);
    let res = await supabase().from('downloads').insert(insertRow).select().single();
    if (res.error && (insertRow.base_amount != null || insertRow.commission_free != null || insertRow.commission_rate != null) && /base_amount|commission_free|commission_rate|does not exist|42703/i.test(res.error.message || '')) {
      delete insertRow.base_amount;
      delete insertRow.commission_free;
      delete insertRow.commission_rate;
      res = await supabase().from('downloads').insert(insertRow).select().single();
    }
    if (res.error) throw new Error(res.error.message);
    return res.data;
  },
  // "Mis fotos" solo muestra las que NO se quitaron: las quitadas se
  // esconden de la lista pero el registro se queda (estadísticas).
  async listDownloadsByUser(userId) { const rows = await selectAll((a, b) => supabase().from('downloads').select().eq('user_id', userId).is('removed_at', null).order('id', { ascending: false }).range(a, b)); return rows.map(mapDownload); },
  // Quitar de "Mis fotos" NO borra el registro: solo lo marca como
  // quitado (removed_at). Así la foto ya no sale en la lista del atleta,
  // pero las estadísticas y las ganancias la siguen contando (Orlan,
  // 2026-11-20: quitar de la lista no debe borrar la venta).
  // Devuelve cuántos se marcaron.
  async removeDownloadsByUserPhoto(userId, photoId) { const { data } = await supabase().from('downloads').update({ removed_at: new Date().toISOString() }).eq('user_id', userId).eq('photo_id', photoId).is('removed_at', null).select('id'); return (data || []).length; },
  // Estadísticas y ganancias: TODAS las descargas, incluidas las que el
  // atleta quitó de su lista (el registro de la venta no se borra).
  async listAllDownloads() { const rows = await selectAll((a, b) => supabase().from('downloads').select().order('id', { ascending: false }).range(a, b)); return rows.map(mapDownload); },
  // ---- Pagos a fotógrafos ----
  async createPayout(p) { const { data, error } = await supabase().from('payouts').insert({ photographer_id: p.photographerId, amount_mxn: p.amountMxn, orlan_fee_mxn: p.orlanFeeMxn, clip_fee_mxn: p.clipFeeMxn, status: p.status || 'pending', paid_at: p.paidAt || null }).select().single(); if (error) throw new Error(error.message); return mapPayout(data); },
  async listPayouts() { const rows = await selectAll((a, b) => supabase().from('payouts').select().order('id', { ascending: false }).range(a, b)); return rows.map(mapPayout); },
  async listPayoutsByPhotographer(photographerId) { const rows = await selectAll((a, b) => supabase().from('payouts').select().eq('photographer_id', photographerId).order('id', { ascending: false }).range(a, b)); return rows.map(mapPayout); },
  async updateDownloadsPayout(ids, payoutId) {
    const list = (ids || []).map(Number).filter(Boolean);
    if (!list.length) return 0;
    // Solo las que aún no están liquidadas (ver fileStore).
    const { data, error } = await supabase().from('downloads').update({ payout_id: payoutId }).in('id', list).is('payout_id', null).select('id');
    if (error) throw new Error(error.message);
    return (data || []).length;
  },
  // ---- Solicitudes de fotógrafos ----
  async createApplication(a) { const { data, error } = await supabase().from('photographer_applications').insert({ name: a.name, city: a.city, phone: a.phone, events: a.events, camera: a.camera || '', sample_link: a.sampleLink, specialty: a.specialty || '', dorsal_exp: a.dorsalExp || '', availability: a.availability || '', clabe: a.clabe || '', message: a.message || '' }).select().single(); if (error) throw new Error(error.message); return mapApplication(data); },
  async getApplicationById(id) { const { data } = await supabase().from('photographer_applications').select().eq('id', id).maybeSingle(); return mapApplication(data); },
  async getApplicationByToken(token) { const { data } = await supabase().from('photographer_applications').select().eq('invite_token', token).maybeSingle(); return mapApplication(data); },
  async listApplications() { const { data } = await supabase().from('photographer_applications').select().order('id', { ascending: false }); return (data || []).map(mapApplication); },
  // ---- Notificaciones: avisos del dueño a los fotógrafos + noticias
  // para atletas (audience: 'athletes' | 'photographers' | 'all').
  // Si la tabla aún no existe en vivo (falta correr el SQL), la lectura
  // devuelve vacío y la vista muestra "No hay avisos todavía".
  // Si la columna audience aún no existe (falta correr el SQL de
  // noticias), se reintenta sin ella y la noticia queda como aviso
  // solo para fotógrafos, como antes. Si la columna user_id aún no
  // existe (falta correr el SQL del aviso de pago), NO se crea el
  // aviso: mandarlo como aviso de grupo lo vería gente que no pagó.
  async createAnnouncement(a) {
    const row = { title: a.title, body: a.body, created_by: a.createdBy || null };
    if (a.audience) row.audience = a.audience;
    if (a.userId != null) row.user_id = Number(a.userId);
    const { data, error } = await supabase().from('announcements').insert(row).select().single();
    if (!error) return mapAnnouncement(data);
    if (a.userId != null && /user_id/i.test(error.message || '')) {
      throw new Error('Falta la columna announcements.user_id: corre sql/aviso-pago-confirmado.sql');
    }
    if (a.audience && /audience/i.test(error.message || '')) {
      // Reintento sin audience (columna ausente o valor no aceptado),
      // pero CONSERVANDO user_id: un aviso personal nunca debe
      // convertirse en aviso de grupo que vean los fotógrafos.
      const retryRow = { title: a.title, body: a.body, created_by: a.createdBy || null };
      if (a.userId != null) retryRow.user_id = Number(a.userId);
      const retry = await supabase().from('announcements').insert(retryRow).select().single();
      if (retry.error) throw new Error(retry.error.message);
      return mapAnnouncement(retry.data);
    }
    throw new Error(error.message);
  },
  // ---- Avisos "Avísame cuando haya fotos" ----
  async createPhotoAlert(a) {
    const email = String(a.email || '').trim().toLowerCase();
    const { data: found } = await supabase().from('photo_alerts').select().eq('event_id', Number(a.eventId)).ilike('email', email).maybeSingle();
    if (found) return { ...mapPhotoAlert(found), already: true };
    const { data, error } = await supabase().from('photo_alerts').insert({ event_id: Number(a.eventId), email }).select().single();
    if (error) throw new Error(error.message);
    return mapPhotoAlert(data);
  },
  async listPendingAlerts(eventId) { const { data } = await supabase().from('photo_alerts').select().eq('event_id', Number(eventId)).is('notified_at', null).order('id'); return (data || []).map(mapPhotoAlert); },
  async markAlertsNotified(ids) {
    const list = (ids || []).map(Number).filter(Boolean);
    if (!list.length) return 0;
    const { data, error } = await supabase().from('photo_alerts').update({ notified_at: new Date().toISOString() }).in('id', list).is('notified_at', null).select('id');
    if (error) throw new Error(error.message);
    return (data || []).length;
  },
  async listAnnouncements() {
    try {
      const { data, error } = await supabase().from('announcements').select().order('id', { ascending: false });
      if (error) return [];
      return (data || []).map(mapAnnouncement);
    } catch (_) { return []; }
  },
  // ---- Suscripciones push web (2026-11-30) ----
  // Idempotente por endpoint (unique en la tabla): si ya existe se
  // actualiza. Lectura tolerante (tabla sin crear → vacío, como
  // listAnnouncements); escrituras sí fallan y avisan.
  async savePushSubscription(userId, sub) {
    const endpoint = String(sub.endpoint || '');
    const row = { user_id: Number(userId), p256dh: String(sub.p256dh || ''), auth: String(sub.auth || '') };
    const found = await supabase().from('push_subscriptions').select('id').eq('endpoint', endpoint).maybeSingle();
    if (found.data) {
      const { data, error } = await supabase().from('push_subscriptions').update(row).eq('endpoint', endpoint).select().single();
      if (error) throw new Error(error.message);
      return mapPushSubscription(data);
    }
    const { data, error } = await supabase().from('push_subscriptions').insert({ ...row, endpoint }).select().single();
    if (error) throw new Error(error.message);
    return mapPushSubscription(data);
  },
  async listPushSubscriptions(userId) {
    try {
      const { data, error } = await supabase().from('push_subscriptions').select().eq('user_id', Number(userId)).order('id');
      if (error) return [];
      return (data || []).map(mapPushSubscription);
    } catch (_) { return []; }
  },
  async deletePushSubscription(userId, endpoint) {
    const { error } = await supabase().from('push_subscriptions').delete().eq('user_id', Number(userId)).eq('endpoint', String(endpoint));
    if (error) throw new Error(error.message);
    return 1;
  },
  async deletePushSubscriptionByEndpoint(endpoint) {
    const { error } = await supabase().from('push_subscriptions').delete().eq('endpoint', String(endpoint));
    if (error) throw new Error(error.message);
    return 1;
  },
  // ---- Códigos de descuento (2026-11-18) ----
  // Lecturas tolerantes (tabla sin crear → vacío/null, como
  // listAnnouncements); escrituras sí fallan y avisan.
  async createDiscountCode(c) {
    // max_uses solo se manda cuando es >1: si falta correr el SQL nuevo,
    // la columna no existe y el insert fallaría; con maxUses=1 el default
    // de la base (1) ya es lo correcto y crear códigos viejos no se rompe.
    // event_id NULL = cupón de recompensa, vale para CUALQUIER evento.
    const row = { code: String(c.code || '').trim().toUpperCase(), event_id: c.eventId != null ? Number(c.eventId) : null, discount_percent: Number(c.discountPercent || 20), note: String(c.note || ''), created_by: c.createdBy != null ? Number(c.createdBy) : null };
    if (Math.floor(Number(c.maxUses || 1)) > 1) row.max_uses = Math.min(1000, Math.floor(Number(c.maxUses)));
    if (c.isReward) row.is_reward = true;
    if (c.rewardKind) row.reward_kind = String(c.rewardKind);
    const { data, error } = await supabase().from('discount_codes').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapDiscountCode(data);
  },
  // Alta en lote (generar 500-800 códigos de golpe): una sola petición.
  async createDiscountCodes(list) {
    const rows = (list || []).map(c => { const row = { code: String(c.code || '').trim().toUpperCase(), event_id: c.eventId != null ? Number(c.eventId) : null, discount_percent: Number(c.discountPercent || 20), note: String(c.note || ''), created_by: c.createdBy != null ? Number(c.createdBy) : null }; if (Math.floor(Number(c.maxUses || 1)) > 1) row.max_uses = Math.min(1000, Math.floor(Number(c.maxUses))); if (c.isReward) row.is_reward = true; if (c.rewardKind) row.reward_kind = String(c.rewardKind); return row; });
    const { data, error } = await supabase().from('discount_codes').insert(rows).select();
    if (error) throw new Error(error.message);
    return (data || []).map(mapDiscountCode);
  },
  async getDiscountCodeById(id) {
    try {
      const { data, error } = await supabase().from('discount_codes').select().eq('id', Number(id)).maybeSingle();
      if (error) return null;
      return mapDiscountCode(data);
    } catch (_) { return null; }
  },
  async getDiscountCodeByCode(code) {
    try {
      const { data, error } = await supabase().from('discount_codes').select().eq('code', String(code || '').trim().toUpperCase()).maybeSingle();
      if (error) return null;
      return mapDiscountCode(data);
    } catch (_) { return null; }
  },
  async listDiscountCodes(eventId) {
    try {
      let q = supabase().from('discount_codes').select().order('id', { ascending: false });
      if (eventId != null) q = q.eq('event_id', Number(eventId));
      const { data, error } = await q;
      if (error) return [];
      return (data || []).map(mapDiscountCode);
    } catch (_) { return []; }
  },
  async updateDiscountCode(id, patch) {
    const p = {};
    if (patch.used !== undefined) p.used = !!patch.used;
    if (patch.usedBy !== undefined) p.used_by = patch.usedBy != null ? Number(patch.usedBy) : null;
    if (patch.usedAt !== undefined) p.used_at = patch.usedAt;
    if (patch.paymentRequestId !== undefined) p.payment_request_id = patch.paymentRequestId || null;
    if (patch.active !== undefined) p.active = !!patch.active;
    if (patch.maxUses !== undefined) p.max_uses = Math.min(1000, Math.max(1, Math.floor(Number(patch.maxUses)) || 1));
    if (patch.uses !== undefined) p.uses = Math.max(0, Math.floor(Number(patch.uses)) || 0);
    const { data, error } = await supabase().from('discount_codes').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapDiscountCode(data);
  },
  async setDiscountCodePaymentRequest(id, clipId) { return this.updateDiscountCode(id, { paymentRequestId: clipId }); },
  // ¿Esta cuenta ya usó este código? Sin tabla de canjes (falta el SQL)
  // devuelve false: el quemado viejo (used=true) sigue siendo el freno.
  async hasDiscountCodeRedemption(codeId, userId) {
    try {
      const { data, error } = await supabase().from('discount_code_redemptions').select('id').eq('code_id', Number(codeId)).eq('user_id', Number(userId)).maybeSingle();
      if (error) return false;
      return !!data;
    } catch (_) { return false; }
  },
  // Canje multiuso en Supabase (lo más atómico que permite supabase-js,
  // que no tiene transacciones): 1) se revisa el tope; 2) se inserta el
  // canje — UNIQUE(code_id, user_id) rechaza el segundo uso de la misma
  // cuenta; 3) se suma el uso con control optimista (solo si uses sigue
  // siendo el que se leyó; si otro canje corrió a la vez, se reintenta).
  // Si el tope se alcanzó mientras tanto, se borra el canje recién
  // insertado para no dejar uses inconsistente. Si faltan las columnas
  // nuevas (SQL sin correr) y el código es de un solo uso, se quema
  // como antes (used=true) para no romper los códigos viejos.
  async redeemDiscountCode(codeId, userId, clipId) {
    try {
      const code = await this.getDiscountCodeById(codeId);
      if (!code) return { redeemed: false, reason: 'not-found', code: null };
      if (code.active === false) return { redeemed: false, reason: 'inactive', code };
      const maxUses = Math.max(1, Number(code.maxUses || 1));
      if (code.used || Number(code.uses || 0) >= maxUses) return { redeemed: false, reason: 'exhausted', code };
      const { error: insErr } = await supabase().from('discount_code_redemptions').insert({ code_id: Number(codeId), user_id: Number(userId), payment_request_id: String(clipId || '') });
      if (insErr) {
        if (/duplicate|unique/i.test(insErr.message || '')) return { redeemed: false, reason: 'already', code };
        if (maxUses === 1) return this._legacyMarkDiscountCodeUsed(codeId, userId);
        throw new Error(insErr.message);
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        const cur = await this.getDiscountCodeById(codeId);
        if (!cur) break;
        if (Number(cur.uses || 0) >= maxUses || cur.used) {
          await supabase().from('discount_code_redemptions').delete().eq('code_id', Number(codeId)).eq('user_id', Number(userId));
          return { redeemed: false, reason: 'exhausted', code: cur };
        }
        const nextUses = Number(cur.uses || 0) + 1;
        const upd = { uses: nextUses };
        if (nextUses >= maxUses) { upd.used = true; upd.used_by = Number(userId); upd.used_at = new Date().toISOString(); }
        const { data, error } = await supabase().from('discount_codes').update(upd).eq('id', Number(codeId)).eq('uses', Number(cur.uses || 0)).select().single();
        if (!error && data) return { redeemed: true, reason: null, code: mapDiscountCode(data) };
        if (error && /does not exist|42703/i.test(error.message || '') && maxUses === 1) {
          return this._legacyMarkDiscountCodeUsed(codeId, userId);
        }
        // Sin fila o error de carrera: otro canje incrementó a la vez;
        // se reintenta leyendo de nuevo.
      }
      await supabase().from('discount_code_redemptions').delete().eq('code_id', Number(codeId)).eq('user_id', Number(userId));
      return { redeemed: false, reason: 'retry', code };
    } catch (_) { return { redeemed: false, reason: 'error', code: null }; }
  },
  // Quemado viejo (un solo uso) sin depender de las columnas nuevas:
  // solo marca used=true si sigue sin usar. Respaldo cuando falta el SQL.
  async _legacyMarkDiscountCodeUsed(codeId, userId) {
    try {
      const { data, error } = await supabase().from('discount_codes').update({ used: true, used_by: Number(userId), used_at: new Date().toISOString() }).eq('id', Number(codeId)).eq('used', false).select().single();
      if (error) return { redeemed: false, reason: 'error', code: null };
      return { redeemed: true, reason: null, code: mapDiscountCode(data), legacy: true };
    } catch (_) { return { redeemed: false, reason: 'error', code: null }; }
  },
  // Atómico en Postgres: solo marca si sigue sin usar (used=false); el
  // segundo intento no encuentra fila y devuelve null.
  async markDiscountCodeUsedByClipId(clipId, userId) {
    try {
      const { data, error } = await supabase().from('discount_codes').update({ used: true, used_by: Number(userId), used_at: new Date().toISOString() }).eq('payment_request_id', String(clipId)).eq('used', false).select().single();
      if (error) return null;
      return mapDiscountCode(data);
    } catch (_) { return null; }
  },
  // ---- Cupones de INSCRIPCIÓN (2026-12-09, Orlan) ----
  // Mismo patrón que los códigos de fotos: lecturas tolerantes, el
  // canje se registra solo al confirmarse el pago.
  async createRaceCoupon(c) {
    const row = { race_id: Number(c.raceId), code: String(c.code || '').trim().toUpperCase(), discount_percent: Number(c.discountPercent || 0), created_by: c.createdBy != null ? Number(c.createdBy) : null };
    if (c.maxUses != null && c.maxUses !== '') row.max_uses = Math.min(1000, Math.max(1, Math.floor(Number(c.maxUses))));
    if (c.expiresAt) row.expires_at = c.expiresAt;
    const { data, error } = await supabase().from('race_coupons').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapRaceCoupon(data);
  },
  async getRaceCouponById(id) {
    try {
      const { data, error } = await supabase().from('race_coupons').select().eq('id', Number(id)).maybeSingle();
      if (error) return null;
      return mapRaceCoupon(data);
    } catch (_) { return null; }
  },
  async getRaceCouponByCode(code) {
    try {
      const { data, error } = await supabase().from('race_coupons').select().eq('code', String(code || '').trim().toUpperCase()).maybeSingle();
      if (error) return null;
      return mapRaceCoupon(data);
    } catch (_) { return null; }
  },
  async listRaceCouponsByRace(raceId) {
    try {
      const { data, error } = await supabase().from('race_coupons').select().eq('race_id', Number(raceId)).order('id', { ascending: false });
      if (error) return [];
      return (data || []).map(mapRaceCoupon);
    } catch (_) { return []; }
  },
  async updateRaceCoupon(id, patch) {
    const p = {};
    if (patch.active !== undefined) p.active = !!patch.active;
    if (patch.uses !== undefined) p.uses = Math.max(0, Math.floor(Number(patch.uses)) || 0);
    const { data, error } = await supabase().from('race_coupons').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapRaceCoupon(data);
  },
  async hasRaceCouponRedemption(couponId, userId) {
    try {
      const { data, error } = await supabase().from('race_coupon_redemptions').select('id').eq('coupon_id', Number(couponId)).eq('user_id', Number(userId)).maybeSingle();
      if (error) return false;
      return !!data;
    } catch (_) { return false; }
  },
  // Canje al confirmarse el pago: 1) inserta la redención — UNIQUE
  // (coupon_id, user_id) y UNIQUE (registration_id) rechazan dobles;
  // 2) suma el uso con control optimista (como redeemDiscountCode).
  async redeemRaceCoupon(couponId, userId, registrationId) {
    try {
      const coupon = await this.getRaceCouponById(couponId);
      if (!coupon) return { redeemed: false, reason: 'not-found', coupon: null };
      if (coupon.active === false) return { redeemed: false, reason: 'inactive', coupon };
      if (coupon.maxUses != null && Number(coupon.uses || 0) >= Number(coupon.maxUses)) return { redeemed: false, reason: 'exhausted', coupon };
      const { error: insErr } = await supabase().from('race_coupon_redemptions').insert({ coupon_id: Number(couponId), user_id: userId != null ? Number(userId) : null, registration_id: Number(registrationId) });
      if (insErr) {
        if (/duplicate|unique/i.test(insErr.message || '')) return { redeemed: false, reason: 'already', coupon };
        throw new Error(insErr.message);
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        const cur = await this.getRaceCouponById(couponId);
        if (!cur) break;
        if (cur.maxUses != null && Number(cur.uses || 0) >= Number(cur.maxUses)) {
          await supabase().from('race_coupon_redemptions').delete().eq('coupon_id', Number(couponId)).eq('registration_id', Number(registrationId));
          return { redeemed: false, reason: 'exhausted', coupon: cur };
        }
        const nextUses = Number(cur.uses || 0) + 1;
        const { data, error } = await supabase().from('race_coupons').update({ uses: nextUses }).eq('id', Number(couponId)).eq('uses', Number(cur.uses || 0)).select().single();
        if (!error && data) return { redeemed: true, reason: null, coupon: mapRaceCoupon(data) };
      }
      await supabase().from('race_coupon_redemptions').delete().eq('coupon_id', Number(couponId)).eq('registration_id', Number(registrationId));
      return { redeemed: false, reason: 'retry', coupon };
    } catch (_) { return { redeemed: false, reason: 'error', coupon: null }; }
  },
  async updateApplication(id, patch) {
    const p = {};
    if (patch.status !== undefined) p.status = patch.status;
    if (patch.inviteToken !== undefined) p.invite_token = patch.inviteToken;
    if (patch.inviteExpiresAt !== undefined) p.invite_expires_at = patch.inviteExpiresAt;
    if (patch.photographerId !== undefined) p.photographer_id = patch.photographerId;
    const { data, error } = await supabase().from('photographer_applications').update(p).eq('id', id).select().single();
    if (error) throw new Error(error.message);
    return mapApplication(data);
  },
  // Atómico en Postgres: solo liga si sigue libre (photographer_id null).
  // Devuelve la fila o null si el link ya fue usado.
  async linkApplication(token, photographerId) {
    const { data, error } = await supabase().from('photographer_applications').update({ photographer_id: photographerId }).eq('invite_token', token).is('photographer_id', null).select().single();
    if (error) return null;
    return mapApplication(data);
  },
  // ---- Estadísticas: vistas (foto / evento / búsqueda) ----
  // Una vista por visitante por foto / evento / dorsal por día (UTC).
  async recordView(v) {
    const { data, error } = await supabase().from('views').insert({ kind: v.kind, photo_id: v.photoId != null ? v.photoId : null, event_id: v.eventId != null ? v.eventId : null, bib: v.bib || null, viewer_key: v.viewerKey }).select().single();
    if (error) throw new Error(error.message);
    return mapView(data);
  },
  async hasViewToday(v) {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
    let q = supabase().from('views').select('id', { count: 'exact', head: true }).eq('kind', v.kind).eq('viewer_key', v.viewerKey).gte('created_at', start).lt('created_at', end);
    if (v.photoId != null) q = q.eq('photo_id', v.photoId); else q = q.is('photo_id', null);
    if (v.eventId != null) q = q.eq('event_id', v.eventId); else q = q.is('event_id', null);
    if (v.bib) q = q.eq('bib', v.bib); else q = q.is('bib', null);
    const { count } = await q;
    return (count || 0) > 0;
  },
  // Paginado de 1000 en 1000 (límite de PostgREST por petición) hasta
  // 20000 filas: las estadísticas solo cubren las vistas más recientes
  // si la tabla pasa de ahí (ver README).
  async listViews() {
    const out = [];
    const PAGE = 1000, MAX = 20000;
    for (let from = 0; from < MAX; from += PAGE) {
      const { data } = await supabase().from('views').select().order('id', { ascending: false }).range(from, from + PAGE - 1);
      const rows = data || [];
      out.push(...rows.map(mapView));
      if (rows.length < PAGE) break;
    }
    return out;
  },
  // Una foto quitada de "Mis fotos" ya NO cuenta como descargada: si es
  // de pago, no se puede volver a descargar sin volver a pagarla (Orlan,
  // 2026-11-19). El registro sigue existiendo para las estadísticas.
  async hasDownload(userId, photoId) { const { count } = await supabase().from('downloads').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('photo_id', photoId).is('removed_at', null); return (count || 0) > 0; },
  // ¿Alguien ya PAGÓ por esta foto? Una descarga con amount > 0 es una
  // venta: esa foto no se puede borrar (el comprador perdería lo que
  // pagó). Las descargas gratis (amount 0) no bloquean el borrado.
  // Cuenta también las que el comprador quitó de su lista: la venta
  // sigue siendo venta.
  async hasPaidDownload(photoId) { const { count } = await supabase().from('downloads').select('id', { count: 'exact', head: true }).eq('photo_id', photoId).gt('amount', 0); return (count || 0) > 0; },
  async createPayment(p) {
    // discount_code_id ata el pago al código que usó (multiuso: un
    // código compartido tiene muchos checkouts a la vez y el campo
    // payment_request_id del código solo guarda uno). Si falta correr
    // el SQL nuevo, la columna no existe: se reintenta sin ella para
    // no romper NINGÚN pago (el canje de ese pago simplemente no se
    // registra, igual que cuando falta la tabla de códigos).
    const row = { clip_payment_request_id: p.clipPaymentRequestId, external_reference: p.externalReference, user_id: p.userId, photo_id: p.photoId, event_id: p.eventId, amount: p.amount, currency: p.currency || 'MXN', status: p.status || 'pending', receipt_no: p.receiptNo || '' };
    if (p.discountCodeId != null) row.discount_code_id = Number(p.discountCodeId);
    if (p.baseAmount != null) row.base_amount = Number(p.baseAmount);
    let res = await supabase().from('payments').insert(row).select().single();
    if (res.error && row.discount_code_id != null && /discount_code_id|does not exist|42703/i.test(res.error.message || '')) {
      delete row.discount_code_id;
      res = await supabase().from('payments').insert(row).select().single();
    }
    if (res.error && row.base_amount != null && /base_amount|does not exist|42703/i.test(res.error.message || '')) {
      delete row.base_amount;
      res = await supabase().from('payments').insert(row).select().single();
    }
    if (res.error) throw new Error(res.error.message);
    return mapPayment(res.data);
  },
  async getPaymentByClipId(id) { const { data } = await supabase().from('payments').select().eq('clip_payment_request_id', id).maybeSingle(); return mapPayment(data); },
  // Todas las filas de un checkout (un carrito = varias filas con el
  // mismo payment_request_id), en orden de creación.
  async getPaymentsByClipId(id) { const { data } = await supabase().from('payments').select().eq('clip_payment_request_id', id).order('id'); return (data || []).map(mapPayment); },
  async getPaymentByExternalRef(ref) { const { data } = await supabase().from('payments').select().eq('external_reference', ref).maybeSingle(); return mapPayment(data); },
  async getPaymentById(id) { const { data } = await supabase().from('payments').select().eq('id', id).maybeSingle(); return mapPayment(data); },
  async getLatestPaymentByUserPhoto(userId, photoId) { const { data } = await supabase().from('payments').select().eq('user_id', userId).eq('photo_id', photoId).order('id', { ascending: false }).limit(1).maybeSingle(); return mapPayment(data); },
  // Último pago del usuario por cada foto de una lista, en UNA consulta
  // (Orlan 2026-11-22): checkout-status lo pedía foto por foto y abrir
  // un álbum de pago tardaba segundos. Devuelve un Map photoId → pago.
  async getLatestPaymentsByUserPhotos(userId, photoIds) {
    const ids = (photoIds || []).map(Number).filter(Boolean);
    if (!ids.length) return new Map();
    const { data } = await supabase().from('payments').select().eq('user_id', userId).in('photo_id', ids).order('id', { ascending: false });
    const out = new Map();
    for (const row of (data || [])) {
      const p = mapPayment(row);
      if (!out.has(Number(p.photoId))) out.set(Number(p.photoId), p);
    }
    return out;
  },
  // Pagos del usuario que siguen en proceso (Orlan, 2026-11-22):
  // "Mis fotos" avisa de ellos con "Verificar pago".
  async listPendingPaymentsByUser(userId) { const { data } = await supabase().from('payments').select().eq('user_id', userId).eq('status', 'pending').order('id', { ascending: false }); return (data || []).map(mapPayment); },
  async updatePaymentStatus(id, patch) { const p = { updated_at: new Date().toISOString() }; if (patch.status !== undefined) p.status = patch.status; if (patch.receiptNo !== undefined) p.receipt_no = patch.receiptNo; if (patch.commissionFree !== undefined) p.commission_free = !!patch.commissionFree; if (patch.commissionRate !== undefined) p.commission_rate = patch.commissionRate != null ? Number(patch.commissionRate) : null; let res = await supabase().from('payments').update(p).eq('id', id).select().single(); if (res.error && (p.commission_free !== undefined || p.commission_rate !== undefined) && /commission_free|commission_rate|does not exist|42703/i.test(res.error.message || '')) { delete p.commission_free; delete p.commission_rate; res = await supabase().from('payments').update(p).eq('id', id).select().single(); } return mapPayment(res.data); },
  // ---- Planes de fotógrafo (2026-11-24) ----
  // Fotos SUBIDAS por un fotógrafo en un mes calendario (UTC). Si la
  // consulta falla, 0 (el handler no bloquea la subida por esto).
  async countPhotosByPhotographerInMonth(photographerId, year, month) {
    try {
      const y = Number(year), m = Number(month);
      const start = new Date(Date.UTC(y, m - 1, 1)).toISOString();
      const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1)).toISOString();
      const { count, error } = await supabase().from('photos').select('id', { count: 'exact', head: true }).eq('photographer_id', Number(photographerId)).gte('created_at', start).lt('created_at', end);
      if (error) return 0;
      return count || 0;
    } catch (_) { return 0; }
  },
  async countPhotosByPhotographerSince(photographerId, sinceIso) {
    try {
      const { count, error } = await supabase().from('photos').select('id', { count: 'exact', head: true }).eq('photographer_id', Number(photographerId)).gte('created_at', String(sinceIso || ''));
      if (error) return 0;
      return count || 0;
    } catch (_) { return 0; }
  },
  // Pagos de mensualidad de plan. Lecturas tolerantes: si la tabla aún
  // no existe (falta correr la migración), devuelven []/null como las
  // lecturas de códigos de descuento. Las escrituras sí fallan y avisan.
  async createPlanPayment(p) {
    const row = { photographer_id: Number(p.photographerId), plan: String(p.plan || ''), amount_mxn: Number(p.amountMxn || 0), status: p.status || 'pending' };
    if (p.clipPaymentRequestId) row.clip_payment_request_id = p.clipPaymentRequestId;
    if (p.paymentUrl) row.payment_url = p.paymentUrl;
    const { data, error } = await supabase().from('plan_payments').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapPlanPayment(data);
  },
  async getPlanPaymentById(id) {
    try {
      const { data, error } = await supabase().from('plan_payments').select().eq('id', Number(id)).maybeSingle();
      if (error) return null;
      return mapPlanPayment(data);
    } catch (_) { return null; }
  },
  async getPlanPaymentByClipId(clipId) {
    try {
      const { data, error } = await supabase().from('plan_payments').select().eq('clip_payment_request_id', String(clipId)).maybeSingle();
      if (error) return null;
      return mapPlanPayment(data);
    } catch (_) { return null; }
  },
  async listPlanPaymentsByPhotographer(photographerId) {
    try {
      const { data, error } = await supabase().from('plan_payments').select().eq('photographer_id', Number(photographerId)).order('id', { ascending: false });
      if (error) return [];
      return (data || []).map(mapPlanPayment);
    } catch (_) { return []; }
  },
  async listPlanPayments() {
    try {
      const { data, error } = await supabase().from('plan_payments').select().order('id', { ascending: false });
      if (error) return [];
      return (data || []).map(mapPlanPayment);
    } catch (_) { return []; }
  },
  async updatePlanPayment(id, patch) {
    const p = {};
    if (patch.status !== undefined) p.status = patch.status;
    if (patch.clipPaymentRequestId !== undefined) p.clip_payment_request_id = patch.clipPaymentRequestId || null;
    if (patch.paymentUrl !== undefined) p.payment_url = patch.paymentUrl || null;
    if (patch.paidAt !== undefined) p.paid_at = patch.paidAt || null;
    const { data, error } = await supabase().from('plan_payments').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapPlanPayment(data);
  },
  // Cuota de venta en sitio (2026-12-09). Lecturas tolerantes (tabla
  // sin crear → []/null, como plan_payments); escrituras sí fallan.
  async createOnsiteFeePayment(p) {
    const row = { race_id: Number(p.raceId), organizer_id: Number(p.organizerId), zone: String(p.zone || ''), amount_mxn: Number(p.amountMxn || 0), clip_fee_mxn: Number(p.clipFeeMxn || 0), total_mxn: Number(p.totalMxn || 0), status: p.status || 'pending' };
    if (p.clipPaymentRequestId) row.clip_payment_request_id = p.clipPaymentRequestId;
    if (p.paymentUrl) row.payment_url = p.paymentUrl;
    const { data, error } = await supabase().from('onsite_fee_payments').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapOnsiteFeePayment(data);
  },
  async getOnsiteFeePaymentById(id) {
    try {
      const { data, error } = await supabase().from('onsite_fee_payments').select().eq('id', Number(id)).maybeSingle();
      if (error) return null;
      return mapOnsiteFeePayment(data);
    } catch (_) { return null; }
  },
  async getOnsiteFeePaymentByClipId(clipId) {
    try {
      const { data, error } = await supabase().from('onsite_fee_payments').select().eq('clip_payment_request_id', String(clipId)).maybeSingle();
      if (error) return null;
      return mapOnsiteFeePayment(data);
    } catch (_) { return null; }
  },
  async listOnsiteFeePaymentsByRace(raceId) {
    try {
      const { data, error } = await supabase().from('onsite_fee_payments').select().eq('race_id', Number(raceId)).order('id', { ascending: false });
      if (error) return [];
      return (data || []).map(mapOnsiteFeePayment);
    } catch (_) { return []; }
  },
  async listOnsiteFeePayments() {
    try {
      const { data, error } = await supabase().from('onsite_fee_payments').select().order('id', { ascending: false });
      if (error) return [];
      return (data || []).map(mapOnsiteFeePayment);
    } catch (_) { return []; }
  },
  async updateOnsiteFeePayment(id, patch) {
    const p = {};
    if (patch.status !== undefined) p.status = patch.status;
    if (patch.clipPaymentRequestId !== undefined) p.clip_payment_request_id = patch.clipPaymentRequestId || null;
    if (patch.paymentUrl !== undefined) p.payment_url = patch.paymentUrl || null;
    if (patch.paidAt !== undefined) p.paid_at = patch.paidAt || null;
    const { data, error } = await supabase().from('onsite_fee_payments').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapOnsiteFeePayment(data);
  },
  // ---- Inscripciones a carreras (2026-11-29) ----
  // Lecturas tolerantes (tabla sin crear → []/null, como plan_payments);
  // escrituras sí fallan y avisan.
  async createRace(r) {
    const row = { organizer_id: Number(r.organizerId), name: String(r.name || ''), event_date: String(r.eventDate || ''), location: String(r.location || ''), description: String(r.description || ''), distances: Array.isArray(r.distances) ? r.distances : [], shirt_sizes: Array.isArray(r.shirtSizes) ? r.shirtSizes : ['CH', 'M', 'G', 'XG'], max_runners: r.maxRunners != null ? Number(r.maxRunners) : null, start_bib: r.startBib != null ? Number(r.startBib) : 1, registration_deadline: String(r.registrationDeadline || ''), status: r.status || 'open', onsite_sale: !!r.onsiteSale, onsite_fee_zone: r.onsiteFeeZone || null, onsite_fee_amount_mxn: r.onsiteFeeAmountMxn != null ? Number(r.onsiteFeeAmountMxn) : null, onsite_fee_status: r.onsiteFeeStatus || 'none', timing_status: r.timingStatus || 'none', photo_status: r.photoStatus || 'none', timing_event_id: r.timingEventId != null ? Number(r.timingEventId) : null, info_only: !!r.infoOnly, info_text: String(r.infoText || ''), is_hidden: !!r.isHidden };
    let data, error;
    ({ data, error } = await supabase().from('races').insert(row).select().single());
    if (error && /onsite_sale|onsite_fee/i.test(error.message || '')) {
      // Las columnas de venta en sitio / cuota aún no existen en vivo
      // (falta correr migration-venta-en-sitio-cuota-2026-12-09.sql):
      // la carrera se crea con la venta en sitio apagada. Corre el SQL
      // cuanto antes.
      console.error('createRace: columnas de venta en sitio / cuota no existen en vivo, se crea sin venta en sitio. Corre migration-venta-en-sitio-cuota-2026-12-09.sql');
      delete row.onsite_sale; delete row.onsite_fee_zone; delete row.onsite_fee_amount_mxn; delete row.onsite_fee_status;
      ({ data, error } = await supabase().from('races').insert(row).select().single());
    }
    if (error && /timing_status|timing_event_id|photo_status/i.test(error.message || '')) {
      // Columnas de solicitud de cronometraje aún no existen en vivo:
      // falta correr migration-cronometraje-solicitud-2026-12-11.sql
      // ANTES de desplegar. La carrera se crea sin la solicitud y el
      // handler avisa si el organizador la había pedido.
      console.error('createRace: columnas timing_status/timing_event_id no existen en vivo. Corre migration-cronometraje-solicitud-2026-12-11.sql');
      delete row.timing_status; delete row.timing_event_id; delete row.photo_status;
      ({ data, error } = await supabase().from('races').insert(row).select().single());
    }
    if (error && /info_only|info_text/i.test(error.message || '')) {
      // Columnas de carrera informativa aún no existen en vivo: falta
      // correr migration-carreras-informativas-2026-12-12.sql ANTES de
      // desplegar. La carrera se crea normal y el handler avisa si el
      // organizador la había marcado como informativa.
      console.error('createRace: columnas info_only/info_text no existen en vivo. Corre migration-carreras-informativas-2026-12-12.sql');
      delete row.info_only; delete row.info_text;
      ({ data, error } = await supabase().from('races').insert(row).select().single());
    }
    if (error && /is_hidden/i.test(error.message || '')) {
      // Columna de carrera oculta aún no existe en vivo: falta correr
      // supabase/carreras-ocultas.sql ANTES de desplegar. La carrera se
      // crea visible y el handler avisa si se pidió oculta.
      console.error('createRace: columna is_hidden no existe en vivo. Corre supabase/carreras-ocultas.sql');
      delete row.is_hidden;
      ({ data, error } = await supabase().from('races').insert(row).select().single());
    }
    if (error) throw new Error(error.message);
    return mapRace(data);
  },
  async getRace(id) { try { const { data, error } = await supabase().from('races').select().eq('id', Number(id)).maybeSingle(); if (error) return null; return mapRace(data); } catch (_) { return null; } },
  async listRaces() { try { const { data, error } = await supabase().from('races').select().order('id', { ascending: false }); if (error) return []; return (data || []).map(mapRace); } catch (_) { return []; } },
  async listRacesByOrganizer(organizerId) { try { const { data, error } = await supabase().from('races').select().eq('organizer_id', Number(organizerId)).order('id', { ascending: false }); if (error) return []; return (data || []).map(mapRace); } catch (_) { return []; } },
  async updateRace(id, patch) {
    const p = {};
    if (patch.name !== undefined) p.name = patch.name;
    if (patch.eventDate !== undefined) p.event_date = patch.eventDate;
    if (patch.location !== undefined) p.location = patch.location;
    if (patch.description !== undefined) p.description = patch.description;
    if (patch.distances !== undefined) p.distances = patch.distances;
    if (patch.shirtSizes !== undefined) p.shirt_sizes = patch.shirtSizes;
    if (patch.maxRunners !== undefined) p.max_runners = patch.maxRunners;
    if (patch.startBib !== undefined) p.start_bib = patch.startBib;
    if (patch.registrationDeadline !== undefined) p.registration_deadline = patch.registrationDeadline;
    if (patch.status !== undefined) p.status = patch.status;
    if (patch.coverPath !== undefined) p.cover_path = patch.coverPath;
    // Resultados (2026-12-09).
    if (patch.resultsPublished !== undefined) p.results_published = !!patch.resultsPublished;
    // Venta en sitio (2026-12-09) + cuota (2026-12-09).
    if (patch.onsiteSale !== undefined) p.onsite_sale = !!patch.onsiteSale;
    if (patch.onsiteFeeZone !== undefined) p.onsite_fee_zone = patch.onsiteFeeZone || null;
    if (patch.onsiteFeeAmountMxn !== undefined) p.onsite_fee_amount_mxn = patch.onsiteFeeAmountMxn != null ? Number(patch.onsiteFeeAmountMxn) : null;
    if (patch.onsiteFeeStatus !== undefined) p.onsite_fee_status = patch.onsiteFeeStatus || 'none';
    // Solicitud de cronometraje QR (2026-12-11).
    if (patch.timingStatus !== undefined) p.timing_status = patch.timingStatus || 'none';
    if (patch.photoStatus !== undefined) p.photo_status = patch.photoStatus || 'none';
    if (patch.timingEventId !== undefined) p.timing_event_id = patch.timingEventId != null ? Number(patch.timingEventId) : null;
    // Carrera informativa sin inscripción en línea (2026-12-12).
    if (patch.infoOnly !== undefined) p.info_only = !!patch.infoOnly;
    if (patch.infoText !== undefined) p.info_text = String(patch.infoText || '');
    // Carrera oculta/borrador (2026-12-27) y reasignar organizador (dueño).
    if (patch.isHidden !== undefined) p.is_hidden = !!patch.isHidden;
    if (patch.organizerId !== undefined) p.organizer_id = Number(patch.organizerId);
    let { data, error } = await supabase().from('races').update(p).eq('id', Number(id)).select().single();
    if (error && /timing_status|timing_event_id|photo_status/i.test(error.message || '')) {
      console.error('updateRace: columnas timing_status/timing_event_id no existen en vivo. Corre migration-cronometraje-solicitud-2026-12-11.sql');
      delete p.timing_status; delete p.timing_event_id; delete p.photo_status;
      ({ data, error } = await supabase().from('races').update(p).eq('id', Number(id)).select().single());
    }
    if (error && /info_only|info_text/i.test(error.message || '')) {
      console.error('updateRace: columnas info_only/info_text no existen en vivo. Corre migration-carreras-informativas-2026-12-12.sql');
      delete p.info_only; delete p.info_text;
      ({ data, error } = await supabase().from('races').update(p).eq('id', Number(id)).select().single());
    }
    if (error && /is_hidden/i.test(error.message || '')) {
      console.error('updateRace: columna is_hidden no existe en vivo. Corre supabase/carreras-ocultas.sql');
      delete p.is_hidden;
      ({ data, error } = await supabase().from('races').update(p).eq('id', Number(id)).select().single());
    }
    if (error) throw new Error(error.message);
    return mapRace(data);
  },
  // Borrar carrera (2026-12-08, Orlan): primero sus inscripciones
  // (el handler ya bloqueó las confirmadas), luego su portada del
  // bucket y por último la carrera. null si no existe o si algo falla.
  async deleteRace(id) {
    const race = await this.getRace(id);
    if (!race) return null;
    const regs = await this.listRegistrationsByRace(id);
    const { error: regErr } = await supabase().from('registrations').delete().eq('race_id', Number(id));
    if (regErr) return null;
    try { await supabase().from('onsite_fee_payments').delete().eq('race_id', Number(id)); } catch (_) {}
    if (race.coverPath) { try { await supabase().storage.from('photos').remove([race.coverPath]); } catch (_) {} }
    const { error } = await supabase().from('races').delete().eq('id', Number(id));
    if (error) return null;
    return { registrations: regs.length };
  },
  async listOrganizers() { try { const { data, error } = await supabase().from('users').select().eq('role', 'organizer').order('id'); if (error) return []; return (data || []).map(mapUser); } catch (_) { return []; } },
  async createRegistration(r) {
    const row = { race_id: Number(r.raceId), user_id: r.userId != null ? Number(r.userId) : null, full_name: String(r.fullName || ''), birth_date: r.birthDate || null, gender: String(r.gender || ''), distance_label: String(r.distanceLabel || ''), price_mxn: Number(r.priceMxn || 0), clip_fee_mxn: Number(r.clipFeeMxn || 0), total_mxn: Number(r.totalMxn || 0), shirt_size: String(r.shirtSize || ''), whatsapp: String(r.whatsapp || ''), emergency_name: String(r.emergencyName || ''), emergency_phone: String(r.emergencyPhone || ''), category: String(r.category || ''), status: r.status || 'pending' };
    if (r.bib != null) row.bib = Number(r.bib);
    if (r.clipPaymentRequestId) row.clip_payment_request_id = r.clipPaymentRequestId;
    if (r.paymentUrl) row.payment_url = r.paymentUrl;
    if (r.externalReference) row.external_reference = r.externalReference;
    // Deslinde (2026-12-08): solo se mandan si vienen, para no romper
    // nada si el SQL aún no se ha corrido en vivo.
    if (r.waiverAccepted) row.waiver_accepted = true;
    if (r.waiverName) row.waiver_name = String(r.waiverName);
    if (r.waiverAcceptedAt) row.waiver_accepted_at = r.waiverAcceptedAt;
    // Cupones / registro manual / boleto QR (2026-12-09): igual idea que
    // el deslinde — si el SQL nuevo no se ha corrido, se guarda la
    // inscripción sin esos datos para no perder la venta.
    if (r.athleteEmail) row.athlete_email = String(r.athleteEmail);
    if (r.raceCouponId != null) row.race_coupon_id = Number(r.raceCouponId);
    if (r.couponCode) row.coupon_code = String(r.couponCode);
    row.origin = r.origin === 'manual' ? 'manual' : (r.origin === 'onsite' ? 'onsite' : 'online');
    let data, error;
    ({ data, error } = await supabase().from('registrations').insert(row).select().single());
    if (error && /waiver/i.test(error.message || '')) {
      // Las columnas del deslinde aún no existen en vivo (falta correr
      // migration-deslinde-2026-12-08.sql): se guarda la inscripción SIN
      // el deslinde para no perder la venta; el deslinde queda pendiente
      // y el organizador lo ve como "Falta". Corre el SQL cuanto antes.
      console.error('createRegistration: columnas del deslinde no existen en vivo, se guarda sin deslinde. Corre migration-deslinde-2026-12-08.sql');
      delete row.waiver_accepted; delete row.waiver_name; delete row.waiver_accepted_at;
      ({ data, error } = await supabase().from('registrations').insert(row).select().single());
    }
    if (error && /athlete_email|race_coupon_id|coupon_code|\borigin\b/i.test(error.message || '')) {
      console.error('createRegistration: columnas nuevas (cupón/correo/origen) no existen en vivo, se guarda sin ellas. Corre migration-cupones-kits-qr-2026-12-09.sql');
      delete row.athlete_email; delete row.race_coupon_id; delete row.coupon_code; delete row.origin;
      ({ data, error } = await supabase().from('registrations').insert(row).select().single());
    }
    if (error) throw new Error(error.message);
    return mapRegistration(data);
  },
  async getRegistration(id) { try { const { data, error } = await supabase().from('registrations').select().eq('id', Number(id)).maybeSingle(); if (error) return null; return mapRegistration(data); } catch (_) { return null; } },
  async getRegistrationByClipId(clipId) { try { const { data, error } = await supabase().from('registrations').select().eq('clip_payment_request_id', String(clipId)).maybeSingle(); if (error) return null; return mapRegistration(data); } catch (_) { return null; } },
  async getRegistrationByExternalRef(ref) { try { const { data, error } = await supabase().from('registrations').select().eq('external_reference', String(ref)).maybeSingle(); if (error) return null; return mapRegistration(data); } catch (_) { return null; } },
  async listRegistrationsByRace(raceId) { const rows = await selectAll((a, b) => supabase().from('registrations').select().eq('race_id', Number(raceId)).order('id').range(a, b)); return rows.map(mapRegistration); },
  async listRegistrationsByUser(userId) { const rows = await selectAll((a, b) => supabase().from('registrations').select().eq('user_id', Number(userId)).order('id', { ascending: false }).range(a, b)); return rows.map(mapRegistration); },
  // Inscripciones manuales ligadas por correo (2026-12-09).
  async listRegistrationsByEmail(email) {
    const want = String(email || '').trim().toLowerCase();
    if (!want) return [];
    const rows = await selectAll((a, b) => supabase().from('registrations').select().eq('athlete_email', want).order('id', { ascending: false }).range(a, b)); return rows.map(mapRegistration);
  },
  async updateRegistration(id, patch) {
    const p = {};
    if (patch.status !== undefined) p.status = patch.status;
    if (patch.bib !== undefined) p.bib = patch.bib != null ? Number(patch.bib) : null;
    if (patch.clipPaymentRequestId !== undefined) p.clip_payment_request_id = patch.clipPaymentRequestId || null;
    if (patch.paymentUrl !== undefined) p.payment_url = patch.paymentUrl || null;
    if (patch.paidAt !== undefined) p.paid_at = patch.paidAt || null;
    if (patch.payoutId !== undefined) p.payout_id = patch.payoutId != null ? Number(patch.payoutId) : null;
    // Deslinde (2026-12-08).
    if (patch.waiverAccepted !== undefined) p.waiver_accepted = !!patch.waiverAccepted;
    if (patch.waiverName !== undefined) p.waiver_name = String(patch.waiverName || '');
    if (patch.waiverAcceptedAt !== undefined) p.waiver_accepted_at = patch.waiverAcceptedAt || null;
    // Kit / cupón / registro manual (2026-12-09).
    if (patch.kitDeliveredAt !== undefined) p.kit_delivered_at = patch.kitDeliveredAt || null;
    if (patch.kitDeliveredBy !== undefined) p.kit_delivered_by = patch.kitDeliveredBy != null ? Number(patch.kitDeliveredBy) : null;
    if (patch.raceCouponId !== undefined) p.race_coupon_id = patch.raceCouponId != null ? Number(patch.raceCouponId) : null;
    if (patch.couponCode !== undefined) p.coupon_code = String(patch.couponCode || '');
    if (patch.athleteEmail !== undefined) p.athlete_email = String(patch.athleteEmail || '');
    if (patch.userId !== undefined) p.user_id = patch.userId != null ? Number(patch.userId) : null;
    if (patch.origin !== undefined) p.origin = patch.origin === 'manual' ? 'manual' : (patch.origin === 'onsite' ? 'onsite' : 'online');
    // Resultados (2026-12-09).
    if (patch.finishTimeMs !== undefined) p.finish_time_ms = patch.finishTimeMs != null ? Number(patch.finishTimeMs) : null;
    const { data, error } = await supabase().from('registrations').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapRegistration(data);
  },
  async markRegistrationsPayout(ids, payoutId) {
    const list = (ids || []).map(Number).filter(Boolean);
    if (!list.length) return 0;
    const { data, error } = await supabase().from('registrations').update({ payout_id: payoutId }).in('id', list).is('payout_id', null).select('id');
    if (error) throw new Error(error.message);
    return (data || []).length;
  },
  async createOrganizerPayout(p) {
    const row = { organizer_id: Number(p.organizerId), race_id: p.raceId != null ? Number(p.raceId) : null, amount_mxn: Number(p.amountMxn || 0), clip_fee_mxn: Number(p.clipFeeMxn || 0), registrations_count: Number(p.registrationsCount || 0), status: p.status || 'pending' };
    if (p.paidAt) row.paid_at = p.paidAt;
    const { data, error } = await supabase().from('organizer_payouts').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapOrganizerPayout(data);
  },
  async getOrganizerPayout(id) { try { const { data, error } = await supabase().from('organizer_payouts').select().eq('id', Number(id)).maybeSingle(); if (error) return null; return mapOrganizerPayout(data); } catch (_) { return null; } },
  async listOrganizerPayouts() { const rows = await selectAll((a, b) => supabase().from('organizer_payouts').select().order('id', { ascending: false }).range(a, b)); return rows.map(mapOrganizerPayout); },
  async listOrganizerPayoutsByOrganizer(organizerId) { const rows = await selectAll((a, b) => supabase().from('organizer_payouts').select().eq('organizer_id', Number(organizerId)).order('id', { ascending: false }).range(a, b)); return rows.map(mapOrganizerPayout); },
  // ---- Cronometraje QR privado (2026-12-10) ----
  // Mismo contrato que el adaptador local. Los inserts de lote van en
  // bloques de 100 para no mandar 450 filas en una sola llamada.
  async createTimingEvent(e) {
    const row = { owner_id: Number(e.ownerId), name: String(e.name || ''), event_date: e.eventDate || null, start_at: e.startAt || null, started_at: e.startedAt || null, location: String(e.location || ''), distance: String(e.distance || ''), organizer: String(e.organizer || ''), categories: Array.isArray(e.categories) ? e.categories.map(c => String(c)) : [], finished_at: e.finishedAt || null };
    // Consulta pública (2026-12-11): la columna llega con su
    // migración; solo se manda si viene encendida, para que crear
    // eventos no truene si el código llega antes que el SQL.
    if (e.publicLookup) row.public_lookup = true;
    // Salida escalonada (2026-12-19): igual que public_lookup, solo
    // se manda si viene puesta, para no tronar si el código llega
    // antes que la migración de disability_started_at.
    if (e.disabilityStartedAt) row.disability_started_at = e.disabilityStartedAt;
    const { data, error } = await supabase().from('timing_events').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapTimingEvent(data);
  },
  async getTimingEvent(id) { try { const { data, error } = await supabase().from('timing_events').select().eq('id', Number(id)).maybeSingle(); if (error) return null; return mapTimingEvent(data); } catch (_) { return null; } },
  async listTimingEvents() { try { const { data, error } = await supabase().from('timing_events').select().order('id', { ascending: false }); if (error) return []; return (data || []).map(mapTimingEvent); } catch (_) { return []; } },
  async listTimingEventsByOwner(ownerId) { try { const { data, error } = await supabase().from('timing_events').select().eq('owner_id', Number(ownerId)).order('id', { ascending: false }); if (error) return []; return (data || []).map(mapTimingEvent); } catch (_) { return []; } },
  async updateTimingEvent(id, patch) {
    const p = {};
    if (patch.name !== undefined) p.name = patch.name;
    if (patch.eventDate !== undefined) p.event_date = patch.eventDate || null;
    if (patch.startAt !== undefined) p.start_at = patch.startAt || null;
    if (patch.startedAt !== undefined) p.started_at = patch.startedAt || null;
    if (patch.disabilityStartedAt !== undefined) p.disability_started_at = patch.disabilityStartedAt || null;
    if (patch.location !== undefined) p.location = patch.location;
    if (patch.distance !== undefined) p.distance = patch.distance;
    if (patch.organizer !== undefined) p.organizer = patch.organizer;
    if (patch.categories !== undefined) p.categories = Array.isArray(patch.categories) ? patch.categories.map(c => String(c)) : [];
    if (patch.finishedAt !== undefined) p.finished_at = patch.finishedAt || null;
    if (patch.publicLookup !== undefined) p.public_lookup = !!patch.publicLookup;
    const { data, error } = await supabase().from('timing_events').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapTimingEvent(data);
  },
  async deleteTimingEvent(id) {
    const ev = await this.getTimingEvent(id);
    if (!ev) return null;
    const runners = await this.listTimingRunnersByEvent(id);
    const scans = await this.listTimingScansByEvent(id);
    const { error: sErr } = await supabase().from('timing_scans').delete().eq('event_id', Number(id));
    if (sErr) return null;
    const { error: rErr } = await supabase().from('timing_runners').delete().eq('event_id', Number(id));
    if (rErr) return null;
    const { error } = await supabase().from('timing_events').delete().eq('id', Number(id));
    if (error) return null;
    return { runners: runners.length, scans: scans.length };
  },
  async createTimingRunner(r) {
    const row = { event_id: Number(r.eventId), bib: Number(r.bib), name: String(r.name || ''), gender: String(r.gender || '').toUpperCase(), age: r.age != null ? Number(r.age) : null, category: String(r.category || ''), phone: String(r.phone || '') };
    const { data, error } = await supabase().from('timing_runners').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapTimingRunner(data);
  },
  async createTimingRunners(rows) {
    const out = [];
    for (let i = 0; i < (rows || []).length; i += 100) {
      const chunk = rows.slice(i, i + 100).map(r => ({ event_id: Number(r.eventId), bib: Number(r.bib), name: String(r.name || ''), gender: String(r.gender || '').toUpperCase(), age: r.age != null ? Number(r.age) : null, category: String(r.category || ''), phone: String(r.phone || '') }));
      const { data, error } = await supabase().from('timing_runners').insert(chunk).select();
      if (error) throw new Error(error.message);
      out.push(...(data || []).map(mapTimingRunner));
    }
    return out;
  },
  async getTimingRunner(id) { try { const { data, error } = await supabase().from('timing_runners').select().eq('id', Number(id)).maybeSingle(); if (error) return null; return mapTimingRunner(data); } catch (_) { return null; } },
  async getTimingRunnerByBib(eventId, bib) { try { const { data, error } = await supabase().from('timing_runners').select().eq('event_id', Number(eventId)).eq('bib', Number(bib)).maybeSingle(); if (error) return null; return mapTimingRunner(data); } catch (_) { return null; } },
  async listTimingRunnersByEvent(eventId) { const rows = await selectAll((a, b) => supabase().from('timing_runners').select().eq('event_id', Number(eventId)).order('bib').order('id').range(a, b)); return rows.map(mapTimingRunner); },
  async updateTimingRunner(id, patch) {
    const p = {};
    if (patch.name !== undefined) p.name = String(patch.name || '');
    if (patch.bib !== undefined) p.bib = Number(patch.bib);
    if (patch.gender !== undefined) p.gender = String(patch.gender || '').toUpperCase();
    if (patch.age !== undefined) p.age = patch.age != null ? Number(patch.age) : null;
    if (patch.category !== undefined) p.category = String(patch.category || '');
    if (patch.phone !== undefined) p.phone = String(patch.phone || '');
    const { data, error } = await supabase().from('timing_runners').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapTimingRunner(data);
  },
  async deleteTimingRunner(id) { const { data, error } = await supabase().from('timing_runners').delete().eq('id', Number(id)).select().single(); if (error) return null; return mapTimingRunner(data); },
  async createTimingScan(s) {
    const row = { event_id: Number(s.eventId), runner_id: s.runnerId != null ? Number(s.runnerId) : null, bib: Number(s.bib), finish_time_ms: s.finishTimeMs != null ? Number(s.finishTimeMs) : null, scanned_at: s.scannedAt || new Date().toISOString(), scanned_by: s.scannedBy != null ? Number(s.scannedBy) : null };
    const { data, error } = await supabase().from('timing_scans').insert(row).select().single();
    if (error) throw new Error(error.message);
    return mapTimingScan(data);
  },
  async getTimingScan(id) { try { const { data, error } = await supabase().from('timing_scans').select().eq('id', Number(id)).maybeSingle(); if (error) return null; return mapTimingScan(data); } catch (_) { return null; } },
  async getTimingScanByBib(eventId, bib) { try { const { data, error } = await supabase().from('timing_scans').select().eq('event_id', Number(eventId)).eq('bib', Number(bib)).maybeSingle(); if (error) return null; return mapTimingScan(data); } catch (_) { return null; } },
  async listTimingScansByEvent(eventId) { const rows = await selectAll((a, b) => supabase().from('timing_scans').select().eq('event_id', Number(eventId)).order('id').range(a, b)); return rows.map(mapTimingScan); },
  async deleteTimingScan(id) { const { data, error } = await supabase().from('timing_scans').delete().eq('id', Number(id)).select().single(); if (error) return null; return mapTimingScan(data); },
  async updateOrganizerPayout(id, patch) {
    const p = {};
    if (patch.status !== undefined) p.status = patch.status;
    if (patch.paidAt !== undefined) p.paid_at = patch.paidAt || null;
    if (patch.receiptPath !== undefined) p.receipt_path = patch.receiptPath || null;
    const { data, error } = await supabase().from('organizer_payouts').update(p).eq('id', Number(id)).select().single();
    if (error) throw new Error(error.message);
    return mapOrganizerPayout(data);
  },
  async readPhotoBytes(photo) {
    const { data, error } = await supabase().storage.from('photos').download(photo.storagePath);
    if (error) throw new Error('No se pudo leer la foto: ' + error.message);
    return Buffer.from(await data.arrayBuffer());
  },
  // Miniatura de la galería: null si la foto no tiene (fotos viejas) para
  // que el servidor caiga a la foto completa sin romper nada.
  async readThumbBytes(photo) {
    if (!photo || !photo.thumbPath) return null;
    const { data, error } = await supabase().storage.from('photos').download(photo.thumbPath);
    if (error) return null;
    return Buffer.from(await data.arrayBuffer());
  },
  // ---- Carrera virtual (2026-12-27): sala en Supabase, tabla
  // virtual_race_runners. Todos los celulares y todas las instancias
  // de Vercel leen/escriben la MISMA tabla (antes la sala vivía en la
  // memoria de cada instancia y el ranking se partía entre servidores).
  async virtualListRunners(raceKey) {
    const data = await selectAll((a, b) => supabase().from('virtual_race_runners').select().eq('race_key', raceKey).order('code').range(a, b));
    return data.map(r => ({ raceKey: r.race_key, code: r.code, name: r.name, dist: Number(r.dist_m || 0), adj: Number(r.adj_seconds || 0), finished: !!r.finished, finishMs: r.finish_ms != null ? Number(r.finish_ms) : null, updatedAt: r.updated_at ? Date.parse(r.updated_at) : null }));
  },
  async virtualJoinRunner(raceKey, code, name) {
    const { data: prev, error: selErr } = await supabase().from('virtual_race_runners').select().eq('race_key', raceKey).eq('code', code).maybeSingle();
    if (selErr) throw new Error(selErr.message);
    const now = new Date().toISOString();
    if (prev) {
      const { error } = await supabase().from('virtual_race_runners').update({ name, updated_at: now }).eq('race_key', raceKey).eq('code', code);
      if (error) throw new Error(error.message);
    } else {
      const { error } = await supabase().from('virtual_race_runners').insert({ race_key: raceKey, code, name, dist_m: 0, adj_seconds: 0, finished: false, finish_ms: null, updated_at: now });
      if (error && !/duplicate|unique/i.test(error.message)) throw new Error(error.message);
    }
    return { raceKey, code, name };
  },
  async virtualUpdateRunner(raceKey, code, patch) {
    const { data: prev, error: selErr } = await supabase().from('virtual_race_runners').select().eq('race_key', raceKey).eq('code', code).maybeSingle();
    if (selErr) throw new Error(selErr.message);
    if (!prev) return null;
    const row = { dist_m: patch.dist, adj_seconds: patch.adj, updated_at: new Date().toISOString() };
    if (patch.finished && !prev.finished) { row.finished = true; row.finish_ms = patch.finishMs; }
    const { error } = await supabase().from('virtual_race_runners').update(row).eq('race_key', raceKey).eq('code', code);
    if (error) throw new Error(error.message);
    return { raceKey, code };
  },
  // ---- Reto virtual acumulado 25K (2026-12-27): tramos en Supabase,
  // tabla virtual_challenge_segments (ver supabase/virtual_challenge.sql).
  // Solo agregar: sin update ni delete, cada kilómetro cuenta una vez.
  async challengeListSegments(challengeKey) {
    const data = await selectAll((a, b) => supabase().from('virtual_challenge_segments').select().eq('challenge_key', challengeKey).order('id').range(a, b));
    return data.map(r => ({ id: r.id, challengeKey: r.challenge_key, userId: Number(r.user_id),
      distM: Number(r.dist_m || 0), rawDistM: Number(r.raw_dist_m || 0), timeMs: Number(r.time_ms || 0),
      adjSeconds: Number(r.adj_seconds || 0),
      source: r.source === 'manual' ? 'manual' : (r.source === 'treadmill' ? 'treadmill' : 'gps'),
      clientSegmentId: r.client_segment_id || null,
      startedAt: r.started_at || null, endedAt: r.ended_at || null,
      createdAt: r.created_at || null }));
  },
  async challengeAddSegment(challengeKey, userId, seg) {
    const row = { challenge_key: challengeKey, user_id: Number(userId), dist_m: seg.distM,
      raw_dist_m: seg.rawDistM, time_ms: Math.round(seg.timeMs), adj_seconds: seg.adjSeconds,
      started_at: seg.startedAt || null, ended_at: seg.endedAt || null };
    // La columna source (ver supabase/virtual_challenge_manual.sql y
    // virtual_challenge_treadmill.sql) solo se manda en tramos
    // manuales/caminadora: los GPS de siempre no la necesitan
    // (default 'gps') y no se rompen si el SQL aún no corre. Igual
    // client_segment_id: solo viaja si el tramo lo trae.
    if (seg.source === 'manual' || seg.source === 'treadmill') row.source = seg.source;
    if (seg.clientSegmentId) row.client_segment_id = seg.clientSegmentId;
    const { error } = await supabase().from('virtual_challenge_segments').insert(row);
    if (error) {
      // Índice único (challenge_key, user_id, client_segment_id):
      // dos guardados a la vez del mismo tramo dejan uno solo.
      if (seg.clientSegmentId && /duplicate|unique/i.test(error.message)) {
        return { challengeKey, userId: Number(userId), ...seg, duplicate: true };
      }
      throw new Error(error.message);
    }
    return { challengeKey, userId: Number(userId), ...seg };
  },
  // Inscripciones al reto (2026-12-27, Orlan): tabla
  // virtual_challenge_entries (ver supabase/virtual_challenge_entries.sql).
  // PK (challenge_key, user_id): inscribirse dos veces no duplica.
  async challengeListEntries(challengeKey) {
    const data = await selectAll((a, b) => supabase().from('virtual_challenge_entries').select()
      .eq('challenge_key', challengeKey).order('created_at', { ascending: true }).order('user_id').range(a, b));
    return data.map(r => ({ challengeKey: r.challenge_key, userId: Number(r.user_id),
      name: r.name, createdAt: r.created_at || null }));
  },
  async challengeAddEntry(challengeKey, userId, name) {
    const { data: prev, error: selErr } = await supabase().from('virtual_challenge_entries').select()
      .eq('challenge_key', challengeKey).eq('user_id', Number(userId)).maybeSingle();
    if (selErr) throw new Error(selErr.message);
    if (prev) return { entry: { challengeKey, userId: Number(userId), name: prev.name, createdAt: prev.created_at || null }, created: false };
    const { data, error } = await supabase().from('virtual_challenge_entries')
      .insert({ challenge_key: challengeKey, user_id: Number(userId), name }).select().single();
    if (error) {
      // Carrera entre dos inscripciones a la vez: la PK ya la guardó.
      if (/duplicate|unique/i.test(error.message)) {
        const entries = await this.challengeListEntries(challengeKey);
        const entry = entries.find(r => Number(r.userId) === Number(userId));
        if (entry) return { entry, created: false };
      }
      throw new Error(error.message);
    }
    return { entry: { challengeKey, userId: Number(userId), name: data.name, createdAt: data.created_at || null }, created: true };
  },
  // Quitar inscrito (2026-12-27, solo dueño): borra tramos primero y
  // luego la inscripción. OJO: las tablas se crearon solo con grant
  // select/insert; hace falta correr supabase/virtual_challenge_remove.sql
  // (grant delete a service_role) ANTES de desplegar este código.
  async challengeRemoveEntry(challengeKey, userId) {
    const { data: segData, error: segErr } = await supabase().from('virtual_challenge_segments')
      .delete().eq('challenge_key', challengeKey).eq('user_id', Number(userId)).select('id');
    if (segErr) throw new Error(segErr.message);
    const { data: entData, error: entErr } = await supabase().from('virtual_challenge_entries')
      .delete().eq('challenge_key', challengeKey).eq('user_id', Number(userId)).select('user_id');
    if (entErr) throw new Error(entErr.message);
    return { removedEntry: (entData || []).length, removedSegments: (segData || []).length };
  },
};

function getStore() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return supabaseStore;
  return fileStore;
}

module.exports = { getStore, fileStore, supabaseStore };
