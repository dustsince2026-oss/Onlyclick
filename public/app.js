'use strict';
// OnlyClick — frontend (español). Sin frameworks.
// La descarga es una URL de mismo origen: /api/photo?id=... con
// Content-Disposition: attachment. En Chrome Android eso dispara el
// gestor de descargas real. NO es un blob URL ni navigator.share.
// Instalador automático: registra el service worker para que el
// navegador ofrezca instalar OnlyClick como app. Si el navegador no
// lo soporta o el registro falla, la página sigue igual.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
// Llave pública VAPID para las notificaciones push (2026-11-30): es
// pública por diseño (el navegador la usa para suscribirse). La
// privada vive SOLO en Vercel como variable de entorno, nunca en el repo.
const VAPID_PUBLIC_KEY = 'BNEil5aJiQ15Xl4PJhOIuMo66K25PWPL236vONJMBjTpo4Ns_F4AhID3h2-zhD4pDagvabM3V3F9TwJRUTgiymc';
let token = localStorage.getItem('onlyclick_token') || '';
// Las etiquetas <img> NO mandan el header Authorization: el token de
// sesión va en la URL para que el dueño sí vea las fotos y portadas de
// sus álbumes ocultos (sin token el servidor responde 404 y la foto se
// ve negra). Sin sesión no se agrega nada: el álbum oculto sigue
// invisible para los demás.
// El token TAMBIÉN rompe el caché del edge: la clave de caché es la URL
// completa, así que con token cada usuario tiene URLs distintas y Vercel
// vuelve a bajar la foto en cada vista (eso se comió los 7.52 GB de
// Fast Origin Transfer). Por eso el token solo se pone cuando hace falta
// (needsToken): álbum oculto. En eventos visibles no aporta nada, porque
// el servidor ya las sirve sin sesión. Por default se deja el token
// (comportamiento viejo, seguro); solo los sitios que SABEN que el
// evento es visible pasan needsToken=false.
function imgToken() { return token ? '&token=' + encodeURIComponent(token) : ''; }
// &wm=1: versión de la marca de agua quemada (2026-12-08). Cambia la URL
// para que los teléfonos que guardaron la miniatura LIMPIA de antes del
// deploy la vuelvan a bajar, esta vez marcada (la marcada es no-store).
function photoImgUrl(id, thumb, needsToken) { return '/api/photo?id=' + id + (thumb ? '&thumb=1' : '') + '&inline=1&wm=1' + (needsToken === false ? '' : imgToken()); }
// Tira del hero (Orlan 2026-12-28): SOLO la marca cruzada diagonal, sin
// la línea negra central del álbum, en todas las fotos (también gratis).
// Sin token: son álbumes visibles y la URL igual para todos se cachea.
function stripPhotoUrl(id) { return '/api/photo?id=' + id + '&thumb=1&inline=1&wm=cross'; }
function coverImgUrl(eventId, needsToken, coverPath) {
  // &v= con la versión de la portada (el coverPath cambia en cada subida):
  // sin esto, la URL es siempre la misma y el teléfono/edge sirven la
  // portada anterior guardada en caché hasta por un día.
  const v = coverPath ? '&v=' + encodeURIComponent(String(coverPath).split('/').pop()) : '';
  return '/api/cover?eventId=' + eventId + v + (needsToken === false ? '' : imgToken());
}
function raceCoverUrl(raceId, needsToken, coverPath) {
  // Igual que coverImgUrl: la portada de una carrera OCULTA solo se
  // sirve al dueño y al organizador de la carrera, y el <img> no manda
  // Authorization, así que el token va en la URL (sin él el servidor
  // responde 404 y la portada no se ve, aunque sí esté guardada).
  // &v= con la versión de la portada rompe el caché al cambiarla.
  const v = coverPath ? '&v=' + encodeURIComponent(String(coverPath).split('/').pop()) : '';
  return '/api/race-cover?raceId=' + raceId + v + (needsToken === false ? '' : imgToken());
}
// URL del comprobante de un pago a organizador (privada: el token va en
// la URL porque un <img> no manda el header Bearer).
function payoutReceiptUrl(payoutId) { return '/api/organizer-payout-receipt?payoutId=' + payoutId + imgToken(); }
let me = null;
let mode = 'login'; // login | register
let resetToken = ''; // ?reset=... del enlace que llega por correo
let inviteToken = ''; // ?invite=... del link de invitación aprobado
let referralCode = ''; // ?ref=... del link de referido (Recompensas)
let currentEvent = null;
let currentEventName = ''; // nombre del evento abierto (para el modal de búsqueda y compartir)
let currentTipClabe = '';
let currentTipName = '';
let currentPhotos = [];
let latestEventId = null; // evento más reciente CON fotos (el del hero): ahí busca la selfie/dorsal del inicio; null = búsqueda global
let latestEventName = '';
let homeEvents = []; // eventos CON fotos para el selector de carrera del modal de búsqueda (más reciente primero)
let lightboxPhoto = null;
let lightboxFreeMode = true;
let lightboxPriceMxn = 0;
let lightboxList = []; // fotos entre las que se navega en la vista ampliada
let lightboxIndex = -1; // posición de la foto abierta dentro de lightboxList
let lightboxReplacing = false; // al pasar de foto no se apila historial: se reemplaza la entrada
let lastBibSearch = null; // última búsqueda por dorsal con resultados { bib, eventId, photos, scope }: al cerrar la vista ampliada (o picar atrás) se vuelve a ella en vez de al álbum completo
let currentEventHidden = false; // ¿el evento abierto es oculto? (para el token de la foto ampliada)
let payReturnHandled = false; // regreso desde Clip ya procesado (no abrir links profundos encima)
let pendingCapError = ''; // error de tope de subida: se muestra al terminar de redibujar el panel
let planReturnNotice = ''; // aviso de ?plan=pagado|error: se muestra en la pestaña Mi plan
// Navegación con la flecha de atrás del teléfono (historial del navegador)
let currentView = 'home';
// En carreras, "Mi cuenta" y "Mis inscripciones/Mis carreras" son
// secciones separadas de la vista cuenta (Orlan 2026-12-11): 'cuenta'
// = nombre, cerrar sesión y legal; 'panel' = solo inscripciones del
// atleta o solo el panel de carreras del organizador/dueño.
let accountSection = 'cuenta';
let suppressPush = false;
let lightboxPushed = false;
let lastBackAtHome = 0;
let forceResetView = false; // ?reset=... : mostrar el form de nueva contraseña aunque haya sesión

// ---- Intención pendiente (2026-12-28, mejora aprobada) ----
// Si alguien SIN cuenta elige una foto, va a pagar su carrito o se
// quiere inscribir a una carrera, ya no se le manda a Cuenta y se le
// pierde lo que traía: se guarda su intención (sessionStorage, por si
// refresca a media registro) y al crear cuenta o iniciar sesión
// regresa directo a esa foto/carrito/carrera. "Crear cuenta" abre el
// registro directo, no el login.
let pendingIntent = null;
try { pendingIntent = JSON.parse(sessionStorage.getItem('oc_pending_intent') || 'null'); } catch (_) { pendingIntent = null; }
function setPendingIntent(intent) {
  pendingIntent = intent || null;
  try {
    if (pendingIntent) sessionStorage.setItem('oc_pending_intent', JSON.stringify(pendingIntent));
    else sessionStorage.removeItem('oc_pending_intent');
  } catch (_) {}
  updateAuthIntentNote();
}
function authIntentText() {
  if (!pendingIntent) return '';
  if (pendingIntent.type === 'photo') return 'Tu foto queda guardada: al crear tu cuenta o iniciar sesión regresas directo a ella para pagarla y descargarla.';
  if (pendingIntent.type === 'cart') return 'Tu carrito queda guardado: al crear tu cuenta o iniciar sesión regresas directo a pagarlo.';
  if (pendingIntent.type === 'race') return 'Tu carrera queda guardada: al crear tu cuenta o iniciar sesión regresas directo a inscribirte.';
  if (pendingIntent.type === 'package') return 'Tu paquete de fotos queda guardado: al crear tu cuenta o iniciar sesión regresas directo a pagarlo.';
  return '';
}
function updateAuthIntentNote() {
  const note = document.getElementById('authIntentNote');
  if (!note) return;
  const text = authIntentText();
  note.textContent = text;
  note.style.display = text ? '' : 'none';
}
// Pone el formulario de cuenta en login o registro (una sola función
// para el botón alternar, invitaciones, referidos y "Crear cuenta").
function setAuthMode(next) {
  mode = next === 'register' ? 'register' : 'login';
  const title = document.getElementById('authTitle');
  const submit = document.getElementById('authSubmit');
  const toggle = document.getElementById('authToggle');
  const name = document.getElementById('authName');
  const role = document.getElementById('authRole');
  if (title) title.textContent = mode === 'login' ? 'Iniciar sesión' : 'Crear cuenta';
  if (submit) submit.textContent = mode === 'login' ? 'Entrar' : 'Crear mi cuenta';
  if (toggle) toggle.textContent = mode === 'login' ? '¿No tienes cuenta? Crear cuenta' : '¿Ya tienes cuenta? Iniciar sesión';
  if (name) name.style.display = mode === 'register' ? '' : 'none';
  if (role) role.style.display = mode === 'register' ? '' : 'none';
  if (typeof updatePhotogNotice === 'function') updatePhotogNotice();
  updateAuthIntentNote();
}
// Ir a Cuenta con intención y modo: goAuth('register', {type:'cart'})
// abre REGISTRO directo (no login) y al terminar vuelve al carrito.
// role opcional preselecciona el tipo de cuenta (ej. organizador).
function goAuth(authMode, intent, role) {
  if (intent) setPendingIntent(intent);
  setAuthMode(authMode);
  if (role) {
    const sel = document.getElementById('authRole');
    if (sel) { sel.value = role; if (typeof updatePhotogNotice === 'function') updatePhotogNotice(); }
  }
  showView('account');
}
// Al terminar login/registro: si había intención, se cumple y se
// limpia; si no, el regreso normal de siempre (inicio o calendario).
async function resumePendingIntent() {
  const intent = pendingIntent;
  if (!intent) return false;
  setPendingIntent(null);
  try {
    if (intent.type === 'cart') { showView('cart'); return true; }
    if (intent.type === 'package' && intent.offer) { showView('home'); await buyPackage(intent.offer, intent.bib || null, null); return true; }
    if (intent.type === 'race' && intent.raceId) { showView('race'); await loadRace(Number(intent.raceId)); return true; }
    if (intent.type === 'photo' && intent.photo && intent.photo.id) {
      showView('events');
      let photo = intent.photo;
      if (intent.photo.eventId) {
        await loadEventDetail(Number(intent.photo.eventId));
        const found = (currentPhotos || []).find(p => Number(p.id) === Number(intent.photo.id));
        if (found) photo = found;
      }
      openLightbox(photo, (currentPhotos && currentPhotos.length) ? currentPhotos : [photo]);
      return true;
    }
  } catch (_) { /* si algo falla, cae al regreso normal */ }
  return false;
}
updateAuthIntentNote(); // por si refrescó a media registro

// ---- Pestañas y paginación del panel del fotógrafo ----
// El panel se divide en pestañas (Ventas, Estadísticas, Fotógrafos /
// Mis ganancias, Gestión) para que no sea un scroll infinito, y cada
// lista larga muestra 10 renglones por página con botones de página.
// Solo cambia cómo se MUESTRA lo ya cargado: no toca qué datos se piden
// ni los totales. Al recargar el panel (loadPhotographer) las listas
// vuelven a la página 1; la pestaña activa sí se recuerda mientras se
// navega por el panel.
const PANEL_PAGE_SIZE = 10;
let panelTab = 'ventas'; // pestaña activa del panel
let panelPages = {}; // clave de lista -> página actual (empieza en 1)

// Panel en lista: el inicio del panel es una lista de filas (se arma en
// loadPhotographer); al picar una fila se abre esa sección y arriba sale
// "‹ Panel fotógrafo" para volver a la lista. showPanelTab abre una
// sección (esconde la lista y muestra el botón de volver); showPanelHome
// vuelve a la lista (esconde todas las secciones).
function showPanelTab(tab) {
  panelTab = tab;
  document.querySelectorAll('#photoPanel [data-tabpanel]').forEach(s => s.classList.toggle('hidden', s.dataset.tabpanel !== tab));
  const home = document.getElementById('panelListHome');
  if (home) home.classList.add('hidden');
  const back = document.getElementById('panelBack');
  if (back) back.classList.remove('hidden');
}
function showPanelHome() {
  document.querySelectorAll('#photoPanel [data-tabpanel]').forEach(s => s.classList.add('hidden'));
  const home = document.getElementById('panelListHome');
  if (home) home.classList.remove('hidden');
  const back = document.getElementById('panelBack');
  if (back) back.classList.add('hidden');
}

// Fila de un evento en "Mis eventos": al picarla se despliegan sus
// controles debajo (precio, dorsales, ocultar, eliminar) y se puede
// volver a cerrar; los demás eventos quedan cerrados.
function toggleEventRow(btn) {
  const row = btn.closest('.sec-ev');
  if (!row) return;
  const body = row.querySelector('.sec-ev-body');
  if (!body) return;
  body.classList.toggle('hidden');
  const open = !body.classList.contains('hidden');
  row.classList.toggle('open', open);
  const chev = row.querySelector('.sec-chev');
  if (chev) chev.textContent = open ? '⌃' : '›';
}

// Botones rápidos del panel: cambia a la pestaña y baja a la sección
// pedida (si la hay). El scroll se protege por si el entorno no lo
// tiene (p. ej. pruebas con jsdom).
// Navegador dentro de Facebook/Instagram: las descargas con blob no
// funcionan ahí (se quedan en "Descargando"). Se avisa con un banner y
// se ofrece abrir la foto en una pestaña nueva.
function isInAppBrowser() { return /FBAN|FBAV|FB_IAB|Instagram/i.test(navigator.userAgent || ''); }

// Botón "Abrir en Chrome" del banner: abrir esta misma página en el
// navegador. Android: intent:// con package=com.android.chrome;
// iPhone: esquema googlechrome:// (abre Chrome si está instalado).
function openInBrowser() {
  const u = location.href.replace(/^https?:\/\//, '');
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) window.open('googlechrome://' + u, '_blank');
  else if (/Android/i.test(ua)) window.open('intent://' + u + '#Intent;scheme=https;package=com.android.chrome;end', '_blank');
  else window.open(location.href, '_blank');
}
// Botón visible "Ver mi página" en el panel (principal): abre la
// tienda del fotógrafo en pestaña nueva; si aún no eligió nombre,
// lleva a Mi tienda para elegirlo.
function myStoreUrl() { return me && me.storeSlug ? 'https://' + me.storeSlug + '.onlyclick.com.mx' : ''; }
function openMyStorePage() {
  if (myStoreUrl()) window.open(myStoreUrl(), '_blank', 'noopener');
  else goPanelSection('tienda');
}
// Copiar / compartir el link de la tienda para pegarlo en WhatsApp,
// Facebook o Instagram. Si aún no eligió nombre, lleva a Mi tienda.
async function copyMyStoreLink(btn) {
  const url = myStoreUrl();
  if (!url) { goPanelSection('tienda'); return; }
  let ok = false;
  try { await navigator.clipboard.writeText(url); ok = true; } catch (_) {}
  if (ok) {
    if (btn) { const t = btn.textContent; btn.textContent = 'Link copiado ✓'; setTimeout(() => { btn.textContent = t; }, 2000); }
    showToast('Link de tu página copiado');
  } else alert('Copia tu link: ' + url);
}
async function shareMyStoreLink() {
  const url = myStoreUrl();
  if (!url) { goPanelSection('tienda'); return; }
  const text = 'Encuentra tus fotos de carrera en mi página: ' + url;
  if (navigator.share) {
    try { await navigator.share({ title: (me.storeName || me.name || 'Mi página'), text, url }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  copyMyStoreLink();
}
function goPanelSection(tab, secId) {
  showPanelTab(tab);
  if (!secId) return;
  var el = document.getElementById(secId);
  if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Dibuja los botones de página (‹ Anterior, números, Siguiente › y
// "Página X de Y") debajo de una lista. Si hay más de 7 páginas se
// muestran la primera, la última y las cercanas a la actual, con "…" en
// medio, para que los botones no se alarguen tampoco.
function renderPagerControls(key, totalPages, page) {
  const box = document.querySelector(`#photoPanel [data-pg-controls="${key}"]`);
  if (!box) return;
  if (totalPages <= 1) { box.innerHTML = ''; return; }
  const nums = [];
  for (let p = 1; p <= totalPages; p++) {
    if (totalPages <= 7 || p === 1 || p === totalPages || Math.abs(p - page) <= 1) nums.push(p);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }
  box.innerHTML = `<p class="muted" style="margin:8px 0 0">Página ${page} de ${totalPages} · <button data-pg-goto="${key}|${page - 1}" ${page <= 1 ? 'disabled' : ''} style="padding:6px 10px;font-size:14px">‹ Anterior</button> ` +
    nums.map(n => n === '…' ? '<span class="muted">…</span> ' : `<button data-pg-goto="${key}|${n}" class="${n === page ? 'primary' : ''}" style="padding:6px 10px;font-size:14px">${n}</button> `).join('') +
    `<button data-pg-goto="${key}|${page + 1}" ${page >= totalPages ? 'disabled' : ''} style="padding:6px 10px;font-size:14px">Siguiente ›</button></p>`;
}

// Aplica la paginación a todas las listas del panel ([data-pg]): muestra
// solo los 10 renglones de la página actual y dibuja sus controles.
function applyPanelPagination() {
  document.querySelectorAll('#photoPanel [data-pg]').forEach(list => {
    const key = list.dataset.pg;
    const items = Array.from(list.children);
    const totalPages = Math.max(1, Math.ceil(items.length / PANEL_PAGE_SIZE));
    let page = panelPages[key] || 1;
    if (page > totalPages) page = totalPages;
    if (page < 1) page = 1;
    panelPages[key] = page;
    items.forEach((it, i) => { it.style.display = (i >= (page - 1) * PANEL_PAGE_SIZE && i < page * PANEL_PAGE_SIZE) ? '' : 'none'; });
    renderPagerControls(key, totalPages, page);
  });
}

// Pestañas y paginación del panel: un solo listener delegado en el panel
// (sobrevive a los re-renders de loadPhotographer, así que se liga una
// sola vez al cargar la página).
(function () {
  const panel = document.getElementById('photoPanel');
  if (!panel) return;
  panel.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-panel-tabbtn]');
    if (tabBtn) { showPanelTab(tabBtn.dataset.panelTabbtn); return; }
    // Venta picada: abre la foto vendida en la vista ampliada.
    const saleRow = e.target.closest('.sec-sale[data-photo-id]');
    if (saleRow) { openSoldPhoto(Number(saleRow.dataset.photoId), Number(saleRow.dataset.eventId)); return; }
    const pgBtn = e.target.closest('[data-pg-goto]');
    if (pgBtn && !pgBtn.disabled) {
      const parts = pgBtn.dataset.pgGoto.split('|');
      panelPages[parts[0]] = Number(parts[1]);
      applyPanelPagination();
    }
  });
})();

// ---- Carrito con descuentos por volumen ----
// Regla FINAL (decisión del dueño 2026-11-16): los paquetes son APARTE.
// Fotos INDIVIDUALES: 1-3 a precio normal, 4a y 5a con 20% de descuento
// cada una, 6a en adelante a precio NORMAL (sin descuento).
// PAQUETES: el carrito forma AUTOMÁTICAMENTE floor(N/10) paquetes de 10
// fotos; cada paquete cuesta 25% menos que el total de sus 10 fotos.
// NINGÚN precio está fijo en el código: todos salen de priceMxn (el
// precio por foto del evento, editable en "Mis eventos"), así los
// porcentajes sirven con cualquier precio.
// Regla de orden (igual en el servidor): precio descendente, luego id asc.
// Para cambiar los porcentajes o el tamaño del paquete se toca SOLO este
// bloque aquí y su gemelo en api/_lib/handlers.js. El servidor SIEMPRE
// cobra lo que calcula su propia cartTotals, así que lo que se muestra
// aquí y lo que se cobra es lo mismo mientras las dos copias digan lo mismo.
const PACKAGE_SIZE = 10;
const PACKAGE_DISCOUNT = 0.25;
const SINGLE_TIERS = [
  { from: 1, to: 3, discount: 0 },
  { from: 4, to: 5, discount: 0.20 },
  { from: 6, to: Infinity, discount: 0 },
];
const CART_MAX_TOTAL = 5000; // límite de Clip por transacción (MXN)
// ---- Carrito por cuenta (no por teléfono) ----
// Antes el carrito vivía en UNA sola clave de localStorage
// ('onlyclick_cart'): al salir de la cuenta de deportista y entrar
// como fotógrafo (o sin sesión) seguían apareciendo las mismas fotos.
// Ahora cada cuenta tiene su propio carrito y el invitado (sin sesión)
// tiene el suyo. El pago pendiente NO vive en el carrito: se consulta
// al servidor (checkout-status), así que cambiar la clave no afecta
// ningún pago en proceso.
const LEGACY_CART_KEY = 'onlyclick_cart';
const GUEST_CART_KEY = 'onlyclick_cart_guest';
function cartKeyFor(user) { return user && user.id ? 'onlyclick_cart_u_' + Number(user.id) : GUEST_CART_KEY; }
function activeCartKey() { return cartKeyFor(me); }
let cartKey = activeCartKey();
let cart = loadCart(cartKey);
function readCartItems(key) {
  try {
    const raw = localStorage.getItem(key);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter(x => x && Number(x.id)) : [];
  } catch (_) { return []; }
}
function loadCart(key) { return readCartItems(key || activeCartKey()); }
function saveCart() {
  try { localStorage.setItem(cartKey, JSON.stringify(cart)); } catch (_) {}
  updateCartBadge();
}
// Une dos listas de fotos sin repetir por id (la base manda).
function mergeCartItems(base, extra) {
  const seen = new Set(base.map(x => Number(x.id)));
  const out = base.slice();
  for (const it of extra) { if (!seen.has(Number(it.id))) { seen.add(Number(it.id)); out.push(it); } }
  return out;
}
// Migración única de la clave vieja ('onlyclick_cart'): sus fotos
// pasan a la clave activa (la del usuario si hay sesión, la de
// invitado si no) y la clave vieja se borra. Idempotente: sin clave
// vieja no hace nada.
function migrateLegacyCart() {
  const legacy = readCartItems(LEGACY_CART_KEY);
  if (legacy.length) {
    const key = activeCartKey();
    try { localStorage.setItem(key, JSON.stringify(mergeCartItems(readCartItems(key), legacy))); } catch (_) {}
  }
  try { localStorage.removeItem(LEGACY_CART_KEY); } catch (_) {}
}
// Al entrar con sesión, lo que el invitado agregó pasa al carrito del
// usuario (sin duplicar) y el carrito de invitado queda vacío. Así se
// conserva el flujo "veo fotos sin entrar y luego entro a pagar" y el
// del carrito compartido (que agrega al carrito activo).
function mergeGuestCartIntoUser() {
  if (!me || !me.id) return;
  const guest = readCartItems(GUEST_CART_KEY);
  if (!guest.length) return;
  const key = cartKeyFor(me);
  try { localStorage.setItem(key, JSON.stringify(mergeCartItems(readCartItems(key), guest))); } catch (_) {}
  try { localStorage.removeItem(GUEST_CART_KEY); } catch (_) {}
}
// Cambia el carrito activo según quién tiene la sesión: migra la clave
// vieja, fusiona el carrito de invitado si se entró con sesión, carga
// el carrito de la cuenta, actualiza el numerito y vuelve a pintar la
// vista del carrito si está abierta.
function setActiveCart() {
  try { migrateLegacyCart(); } catch (_) {}
  try { mergeGuestCartIntoUser(); } catch (_) {}
  cartKey = activeCartKey();
  cart = loadCart(cartKey);
  updateCartBadge();
  if (currentView === 'cart') renderCartView();
}
function singleDiscountForPosition(pos) {
  for (const t of SINGLE_TIERS) if (pos >= t.from && pos <= t.to) return t.discount;
  return 0;
}
// Reparte `total` en n partes enteras que suman exactamente total.
function splitAmount(total, n) {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / n);
  const rem = cents - base * n;
  const out = [];
  for (let i = 0; i < n; i++) out.push((base + (i < rem ? 1 : 0)) / 100);
  return out;
}
// items: [{ id, priceMxn }] — misma fórmula que api/_lib/handlers.js.
// codePercent (opcional): descuento EXTRA de un código, DESPUÉS de los
// descuentos por volumen y sobre el total final (cada paquete y cada
// línea se rebajan en ese %, en centavos). Sin código es idéntico a antes.
function cartTotals(items, codePercent) {
  const pct = Math.min(100, Math.max(0, Number(codePercent) || 0)) / 100;
  const sorted = items.slice().sort((a, b) => (Number(b.priceMxn || b.price || 0) - Number(a.priceMxn || a.price || 0)) || (Number(a.id) - Number(b.id)));
  const numPackages = Math.floor(sorted.length / PACKAGE_SIZE);
  const packages = [];
  let preCodeTotal = 0;
  for (let p = 0; p < numPackages; p++) {
    const group = sorted.slice(p * PACKAGE_SIZE, p * PACKAGE_SIZE + PACKAGE_SIZE);
    const subtotal = group.reduce((s, it) => s + Math.round(Number(it.priceMxn || it.price || 0) * 100) / 100, 0);
    const preCode = Math.round(subtotal * (1 - PACKAGE_DISCOUNT) * 100) / 100;
    const total = Math.round(preCode * (1 - pct) * 100) / 100;
    preCodeTotal += preCode;
    packages.push({ photoIds: group.map(g => g.id), subtotal, discount: Math.round((subtotal - total) * 100) / 100, total, amounts: splitAmount(total, group.length) });
  }
  const singles = sorted.slice(numPackages * PACKAGE_SIZE);
  const lines = singles.map((it, i) => {
    const price = Math.round(Number(it.priceMxn || it.price || 0) * 100) / 100;
    const discount = singleDiscountForPosition(i + 1);
    const preCode = Math.round(price * (1 - discount) * 100) / 100;
    preCodeTotal += preCode;
    return { id: it.id, price, discount, lineTotal: Math.round(preCode * (1 - pct) * 100) / 100 };
  });
  const subtotal = packages.reduce((s, p) => s + p.subtotal, 0) + lines.reduce((s, l) => s + l.price, 0);
  const total = packages.reduce((s, p) => s + p.total, 0) + lines.reduce((s, l) => s + l.lineTotal, 0);
  const codeDiscount = Math.round((preCodeTotal - total) * 100) / 100;
  return { packages, lines, subtotal, discount: Math.round((subtotal - total) * 100) / 100, total, codePercent: pct * 100, codeDiscount, volumeDiscount: Math.round((subtotal - preCodeTotal) * 100) / 100 };
}
// ---- Código de descuento en el carrito ----
// El código lo mete el corredor y se valida en el servidor (el % nunca
// sale del cliente: lo que se cobra es lo que calcula el servidor).
// cartCode: { code, percent, eventId } o null. Solo vale si TODAS las
// fotos del carrito son del evento del código; si el carrito cambia y ya
// no cuadra, se quita solo (ver renderCartView).
let cartCode = null;
function cartCodeStillValid() {
  if (!cartCode) return false;
  if (!cart.length) return false;
  // Cupón de recompensa (eventId NULL): vale para CUALQUIER evento.
  if (cartCode.eventId == null) return true;
  return cart.every(x => Number(x.eventId) === Number(cartCode.eventId));
}
async function applyCartCode() {
  const input = $('#dcCodeInput');
  const msg = $('#dcCodeMsg');
  if (!input) return;
  const code = input.value.trim().toUpperCase();
  if (!code) { if (msg) msg.textContent = 'Escribe tu código de descuento.'; return; }
  if (!cart.length) return;
  // El código es por evento: si el carrito trae fotos de varios
  // eventos, se valida contra el primero y el servidor rechaza si no
  // todas son de ese evento.
  const eventId = Number(cart[0].eventId);
  if (msg) msg.textContent = 'Revisando tu código…';
  try {
    const r = await api('/api/validate-discount-code', { method: 'POST', body: JSON.stringify({ code, eventId }) });
    // eventId NULL = cupón de recompensa, vale para cualquier evento.
    cartCode = { code: r.code, percent: Number(r.discountPercent), eventId: r.eventId != null ? Number(r.eventId) : null };
    renderCartView();
    showToast('Código aplicado: -' + cartCode.percent + '% en tu compra.');
  } catch (e) {
    if (msg) msg.textContent = e.message || 'Ese código no es válido.';
  }
}
function clearCartCode(silent) {
  cartCode = null;
  if (!silent) renderCartView();
}
// Precio del paquete de 10 si el carrito (6-9 fotos) llegara a 10: se
// supone que las fotos que faltan son del mismo precio que la más cara
// del carrito (lo normal: mismo evento). Nunca un número fijo.
function packageUpsell() {
  if (cart.length < 6 || cart.length >= PACKAGE_SIZE) return null;
  const missing = PACKAGE_SIZE - cart.length;
  const maxPrice = Math.max(...cart.map(x => Number(x.priceMxn || x.price || 0)));
  const currentSum = cart.reduce((s, x) => s + Math.round(Number(x.priceMxn || x.price || 0) * 100) / 100, 0);
  const packageTotal = Math.round((currentSum + missing * maxPrice) * (1 - PACKAGE_DISCOUNT) * 100) / 100;
  return { missing, packageTotal };
}
function cartHas(id) { return cart.some(x => x.id === Number(id)); }
function updateCartBadge() {
  const badge = $('#cartCount');
  if (!badge) return;
  badge.textContent = String(cart.length);
  badge.classList.toggle('hidden', cart.length === 0);
}
// Aviso corto abajo en pantalla (como el de "pulsa atrás otra vez").
function showToast(msg) {
  const t = document.createElement('div');
  t.textContent = msg;
  t.style.cssText = 'position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:#26262c;color:#fff;padding:10px 16px;border-radius:8px;z-index:99;font-size:15px';
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}
function addToCart(photo, silent) {
  const freeMode = photo.freeMode !== false;
  if (freeMode || photo.owned) return false;
  if (cartHas(photo.id)) { if (!silent) showView('cart'); return false; } // ya está: ir al carrito
  cart.push({ id: photo.id, eventId: photo.eventId, eventName: photo.eventName || '', priceMxn: Number(photo.priceMxn || photo.price || 0), bibs: (photo.bibs || []).slice() });
  saveCart();
  document.querySelectorAll(`[data-cart="${photo.id}"]`).forEach(b => { b.textContent = 'En el carrito ✓'; b.disabled = true; });
  const lb = $('#lbCart');
  if (lb && Number(lb.dataset.cart) === photo.id) { lb.textContent = 'En el carrito ✓'; lb.disabled = true; }
  if (!silent) showToast('Foto agregada al carrito (' + cart.length + ').');
  return true;
}
function removeFromCart(id) {
  cart = cart.filter(x => x.id !== Number(id));
  saveCart();
  document.querySelectorAll(`[data-cart="${id}"]`).forEach(b => { b.textContent = 'Agregar al carrito'; b.disabled = false; });
  const lb = $('#lbCart');
  // En la vista ampliada el botón lleva el precio ("Agregar al carrito ·
  // $20 MXN"): al quitarla se restaura con su precio, no en blanco.
  if (lb && Number(lb.dataset.cart) === Number(id)) { lb.textContent = (lightboxPhoto && lightboxPhoto.id === Number(id) && lightboxPriceMxn) ? 'Agregar al carrito · $' + lightboxPriceMxn + ' MXN' : 'Agregar al carrito'; lb.disabled = false; }
}
function clearCart() { cart = []; cartCode = null; saveCart(); }

const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// timeoutMs (opcional): si el servidor no contesta en ese tiempo, la
// llamada falla en vez de quedarse colgada para siempre. Solo lo usan
// las llamadas que no pueden esperar (panel, sesión); las subidas y la
// lectura de dorsales no llevan límite.
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers.Authorization = 'Bearer ' + token;
  const { timeoutMs, ...fetchOpts } = opts;
  let ctrl, timer;
  if (timeoutMs) { ctrl = new AbortController(); timer = setTimeout(() => ctrl.abort(), timeoutMs); }
  try {
    const res = await fetch(path, { ...fetchOpts, headers, ...(ctrl ? { signal: ctrl.signal } : {}) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const httpErr = new Error(data.error || 'Error del servidor.'); httpErr.status = res.status; throw httpErr; }
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('El servidor tardó demasiado en responder.');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Pequeño pool de concurrencia: sube/lee de 3 en 3 para que sea rápido
// sin saturar la conexión ni la llave de IA.
async function runPool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  });
  await Promise.all(workers);
}

// Lee con IA los dorsales de las fotos que no tienen, de 3 en 3, y guarda
// cada una en cuanto queda. onProgress(done,total,ok,none,err) se llama
// con el avance; onPhoto(p, res, list, errText) por cada foto ('ok' /
// 'none' / 'err'). Si se cierra la página, lo ya guardado queda y al
// darle otra vez continúa con las que faltan. Devuelve el resumen.
async function batchReadBibs(photos, onProgress, onPhoto) {
  // En álbum compartido/oficial cada quien lee SOLO sus fotos (las
  // ajenas dan 403 y cuentan como error); el dueño lee todas.
  const targets = (photos || []).filter(p => !(p.bibs || []).length
    && (!me || me.isOwner || p.photographerId == null || Number(p.photographerId) === me.id));
  let done = 0, ok = 0, none = 0, err = 0;
  const report = () => { if (onProgress) onProgress(done, targets.length, ok, none, err); };
  report();
  await runPool(targets, 3, async (p) => {
    let res = 'err', list = [], errText = '';
    try {
      const r2 = await api('/api/read-bib', { method: 'POST', body: JSON.stringify({ photoId: p.id }) });
      list = Array.isArray(r2.bibs) ? r2.bibs : (r2.bib ? [r2.bib] : []);
      if (r2.ok && list.length) {
        await api('/api/photo-update', { method: 'POST', body: JSON.stringify({ photoId: p.id, bibs: list }) });
        res = 'ok'; ok++;
      } else if (r2.ok) { res = 'none'; none++; }
      else { errText = 'La IA falló' + (r2.status ? ' (error ' + r2.status + ')' : ''); err++; }
    } catch (e) { errText = e.message || 'No se pudo releer'; err++; }
    if (onPhoto) onPhoto(p, res, list, errText);
    done++; report();
  });
  return { total: targets.length, ok, none, err };
}

// Al terminar una subida, lee los dorsales sola, en segundo plano.
// Busca el renglón de estado cada vez porque el panel se vuelve a
// dibujar al terminar la subida; si el fotógrafo ya se fue de la
// vista, la lectura sigue igual y lo guardado queda.
async function autoReadBibsAfterUpload(eventId) {
  const upStatus = () => document.getElementById('upStatus');
  try {
    const r = await api('/api/event-get?eventId=' + eventId);
    const res = await batchReadBibs(r.photos || [], (done, total, ok, none, err) => {
      const el = upStatus(); if (el) el.textContent = 'Leyendo dorsales… ' + done + '/' + total + ' · ✓ ' + ok + ' · sin dorsal ' + none + ' · errores ' + err;
    });
    const el = upStatus();
    if (el) el.textContent = res.total ? ('Dorsales listos: ' + res.ok + ' con dorsal, ' + res.none + ' sin dorsal claro, ' + res.err + ' con error.') : 'Todas las fotos ya tenían dorsal.';
  } catch (e) {
    const el = upStatus(); if (el) el.textContent = 'No se pudieron leer los dorsales solos; usa "Leer dorsales en lote" en Revisar dorsales.';
  }
}

// Al terminar una subida, indexa las caras en segundo plano (Fase 2):
// llama a /api/index-photo-faces de 8 en 8 hasta que no queden fotos sin
// indexar en el evento. Es opcional y nunca rompe la subida: si no hay
// llaves de AWS o falla, la foto ya quedó guardada y la búsqueda por
// selfie sigue funcionando con la Fase 1. El backfill de un evento viejo
// (p. ej. Trijex) usa el mismo endpoint desde el botón del detalle.
async function autoIndexFacesAfterUpload(eventId) {
  const upStatus = () => document.getElementById('upStatus');
  try {
    let offset = 0, done = false, faces = 0, indexed = 0;
    while (!done) {
      const r = await api('/api/index-photo-faces', { method: 'POST', body: JSON.stringify({ eventId, offset, limit: 8 }) });
      if (!r.ok) return; // sin llaves de AWS: la búsqueda instantánea queda para después
      indexed += Number(r.indexed) || 0; faces += Number(r.faces) || 0;
      offset = Number(r.nextOffset) || 0; done = !!r.done;
      const el = upStatus(); if (el && !done) el.textContent = 'Indexando caras para la búsqueda instantánea… ' + offset + '/' + (r.total || 0);
    }
    const el = upStatus();
    if (el && indexed) el.textContent = 'Caras indexadas: ' + faces + ' en ' + indexed + ' fotos. La búsqueda por selfie ya es instantánea en este evento.';
  } catch (_) { /* la indexación es opcional: la foto ya quedó subida */ }
}

function saveToken(t) { token = t || ''; if (t) localStorage.setItem('onlyclick_token', t); else localStorage.removeItem('onlyclick_token'); }

// Visitante anónimo para estadísticas: un código por navegador, creado
// una sola vez. No es un nombre ni un correo: solo sirve para contar
// cuántas personas diferentes vieron las fotos.
function getVisitorKey() {
  try {
    let id = localStorage.getItem('onlyclick_vid');
    if (!id) {
      id = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : ('v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
      localStorage.setItem('onlyclick_vid', id);
    }
    return 'v:' + id;
  } catch (_) { return 'anon'; }
}
// Registro de vistas (fotos/eventos/búsquedas): nunca bloquea ni rompe
// nada — si falla, se ignora en silencio. En una sesión no se reenvía
// la misma vista dos veces; el servidor además cuenta 1 por visitante
// por foto / evento / dorsal por día.
const _viewedThisSession = new Set();
function trackView(kind, photoId, eventId, bib) {
  try {
    const key = [kind, photoId || '', eventId || '', bib || ''].join('|');
    if (_viewedThisSession.has(key)) return;
    _viewedThisSession.add(key);
    api('/api/track-view', { method: 'POST', body: JSON.stringify({ kind, photoId: photoId || null, eventId: eventId || null, bib: bib || '', viewerKey: getVisitorKey() }) }).catch(() => {});
  } catch (_) {}
}

async function refreshAuth() {
  try {
    const s = await api('/api/auth-status', { timeoutMs: 10000 });
    me = s.user;
    if (!isCarrerasHost() && !isStoreHost()) $('#photoTakenNote').textContent = 'Si te registras como fotógrafo, ONLYCLICK debe aprobar tu cuenta antes de que puedas crear eventos.';
    if (isStoreHost()) { const rs = document.getElementById('authRole'); if (rs) rs.querySelectorAll('option[value="photographer"],option[value="organizer"]').forEach(o => o.remove()); const pn = document.getElementById('photoTakenNote'); if (pn) pn.style.display = 'none'; }
    const sessionEl = $('#session');
    if (me && !forceResetView) {
      $('#auth').classList.add('hidden');
      $('#profileBlock').classList.remove('hidden');
      $('#profileTitle').textContent = 'Hola, ' + me.name;
      $('#profileInfo').textContent = me.email + ' · ' + roleLabel();
      // En carreras NO hay panel de fotógrafo (Orlan 2026-12-11): el
      // fotógrafo trabaja en la principal; aquí solo organizadores,
      // atletas y el dueño con lo de carreras.
      $('#view-photographer').style.display = (!isCarrerasHost() && !isStoreHost() && me.role === 'photographer') ? '' : 'none';
      $('#view-organizer').style.display = (!isStoreHost() && (me.role === 'organizer' || (isCarrerasHost() && me.isOwner))) ? '' : 'none';
      const orgTitle = document.querySelector('#view-organizer h2');
      if (orgTitle) orgTitle.textContent = (isCarrerasHost() && me.isOwner && me.role !== 'organizer') ? 'Mis carreras · Panel del dueño' : 'Mis carreras';
      const rw = $('#rewardsBtn'); if (rw && isCarrerasHost()) rw.style.display = 'none';
      // Etiqueta clara según rol: organizador/dueño = Mis carreras,
      // atleta = Mis inscripciones.
      document.querySelectorAll('.nav-myregs').forEach(b => { b.textContent = (me.role === 'organizer' || me.isOwner) ? 'Mis carreras' : 'Mis inscripciones'; });
      applyAccountSection();
      const initials = me.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || 'OC';
      sessionEl.innerHTML = `<button id="avatarBtn" class="avatar" aria-label="Mi cuenta">${esc(initials)}</button>`;
      renderUserMenu();
      $('#avatarBtn').onclick = (e) => { e.stopPropagation(); $('#userMenu').classList.toggle('hidden'); };
      const pl = $('#profileLogout');
      if (pl) pl.onclick = doLogout;
      const rb = $('#rewardsBtn');
      if (rb) rb.onclick = () => showView('rewards');
      const rback = $('#rewardsBack');
      if (rback) rback.onclick = () => showView('account', 'cuenta');
      updateNotificationsNav();
      refreshNotifBadge();
      checkRewardsOnce();
      syncPushSubscription();
      wireAccountPushButton();
      maybeShowPushFirstRun();
    } else {
      updateNotificationsNav();
      updateNotifBadge(0);
      $('#auth').classList.remove('hidden');
      $('#profileBlock').classList.add('hidden');
      sessionEl.innerHTML = `<button id="loginBtn" class="ghost">Entrar</button>`;
      closeUserMenu();
    }
  } catch (e) {
    // Si el servidor no contesta, el encabezado igual debe tener con
    // qué entrar: antes quedaba sin botón de cuenta (así lo vio Orlan
    // en su teléfono) y sin campanita. El clic lo atiende el manejador
    // de #session (abajo, junto al inicio de la app).
    $('#authMsg').innerHTML = `<p class="error">${esc(e.message)}</p>`;
    updateNotificationsNav();
    updateNotifBadge(0);
    const sessionEl = $('#session');
    if (sessionEl && !sessionEl.innerHTML.trim()) sessionEl.innerHTML = `<button id="loginBtn" class="ghost">Entrar</button>`;
  }
  // La sesión ya se resolvió (o no hay): el carrito activo es el de
  // esta cuenta (o el de invitado). Nunca debe romper el inicio.
  try { setActiveCart(); } catch (_) {}
}

function doLogout() { saveToken(''); me = null; setActiveCart(); location.reload(); }

// Menú del avatar (header): saludo + accesos + cerrar sesión. El logo
// nunca choca con ningún botón: aquí solo hay un círculo.
function renderUserMenu() {
  const m = $('#userMenu');
  if (!me) { m.innerHTML = ''; m.classList.add('hidden'); return; }
  const carreras = isCarrerasHost();
  m.innerHTML = `<div class="um-name">Hola, ${esc(me.name)}</div>
    <div class="um-sub">${esc(me.email)} · ${roleLabel()}</div>
    ${!carreras && !isStoreHost() && me.role === 'photographer' ? '<button id="umPanel">Panel fotógrafo</button>' : ''}
    ${isStoreHost() ? '<button id="umMainAccount">Mi cuenta en OnlyClick</button>' : ''}
    ${carreras ? `<button id="umPanel">${(me.role === 'organizer' || me.isOwner) ? 'Mis carreras' : 'Mis inscripciones'}</button><button id="umAccount">Mi cuenta</button>` : ''}
    <button id="umLogout">Cerrar sesión</button>`;
  const up = m.querySelector('#umPanel');
  if (up) up.onclick = () => { closeUserMenu(); showView('account', isCarrerasHost() ? 'panel' : undefined); };
  const uma = m.querySelector('#umMainAccount');
  if (uma) uma.onclick = () => { closeUserMenu(); goMainAccount(); };
  const ua = m.querySelector('#umAccount');
  if (ua) ua.onclick = () => { closeUserMenu(); showView('account', 'cuenta'); };
  m.querySelector('#umLogout').onclick = doLogout;
}
function closeUserMenu() { $('#userMenu').classList.add('hidden'); }
document.addEventListener('click', (e) => {
  const m = $('#userMenu');
  if (!m.classList.contains('hidden') && !m.contains(e.target) && !(e.target.closest && e.target.closest('#avatarBtn'))) closeUserMenu();
});

// ---- Mensaje de cooperación voluntaria tras una descarga gratis ----
function showTipModal(clabe, name) {
  document.getElementById('tipModal')?.remove();
  const m = document.createElement('div');
  m.id = 'tipModal';
  m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;z-index:9999;padding:20px';
  m.innerHTML = `<div style="background:#17171c;color:#fff;border:1px solid #2a2a30;border-radius:12px;padding:20px;max-width:340px;text-align:center">
    <p>¡Gracias por descargar tu foto! Es gratis. Si te gustó el servicio y quieres cooperar para que sigamos en los eventos, te dejo mi CLABE:</p>
    <p style="font-size:20px;font-weight:bold;letter-spacing:1px">${esc(clabe)}</p>
    ${name ? `<p>A nombre de: <strong>${esc(name)}</strong></p>` : ''}
    <div class="row" style="justify-content:center"><button id="tipCopy" class="primary">Copiar CLABE</button><button id="tipClose">Cerrar</button></div>
    <p id="tipCopyMsg" class="muted"></p></div>`;
  document.body.appendChild(m);
  m.querySelector('#tipClose').onclick = () => m.remove();
  m.onclick = (e) => { if (e.target === m) m.remove(); };
  m.querySelector('#tipCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(clabe); m.querySelector('#tipCopyMsg').textContent = 'CLABE copiada.'; }
    catch (_) { m.querySelector('#tipCopyMsg').textContent = 'No se pudo copiar, cópiala a mano.'; }
  };
}


// ---- Elección de método de pago (2026-12-18, cargo Oxxo) ----
// El cliente elige en NUESTRA página: tarjeta (sin cargo, al instante)
// u Oxxo/efectivo (+$5 MXN por la comisión fija de Clip en efectivo,
// confirmación hasta 48 h). El servidor crea el link de Clip
// restringido a ese método y con el total ya con cargo si es Oxxo.
// Devuelve 'card' | 'oxxo' | null (canceló).
const OXXO_SURCHARGE_MXN = 5;
function fmtMxn(n) { return '$' + Number(n || 0).toFixed(2).replace(/\.00$/, ''); }
function choosePaymentMethod(totalMxn) {
  return new Promise((resolve) => {
    const total = Number(totalMxn || 0);
    const m = document.createElement('div');
    m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;z-index:9999;padding:20px';
    m.innerHTML = `<div style="background:#17171c;color:#fff;border:1px solid #2a2a30;border-radius:12px;padding:20px;max-width:360px;width:100%">
      <p style="margin-top:0"><strong>¿Cómo quieres pagar?</strong></p>
      <button id="payCard" class="primary" style="width:100%;margin-bottom:10px">💳 Tarjeta · ${fmtMxn(total)}<br><span style="font-weight:normal;font-size:13px">Se confirma al instante</span></button>
      <button id="payOxxo" class="secondary" style="width:100%;margin-bottom:10px">💵 Oxxo / efectivo · ${fmtMxn(total + OXXO_SURCHARGE_MXN)}<br><span style="font-weight:normal;font-size:13px">Cargo por pago en Oxxo: $5 · tarda hasta 48 h en confirmarse</span></button>
      <button id="payCancel" style="width:100%">Cancelar</button>
    </div>`;
    document.body.appendChild(m);
    const done = (v) => { m.remove(); resolve(v); };
    m.querySelector('#payCard').onclick = () => done('card');
    m.querySelector('#payOxxo').onclick = () => done('oxxo');
    m.querySelector('#payCancel').onclick = () => done(null);
    m.onclick = (e) => { if (e.target === m) done(null); };
  });
}


// ---- Paquete de fotos de una persona (Orlan, 2026-12-29) ----
// Al buscar por dorsal o selfie, si salen 3+ fotos de la misma persona
// del MISMO fotógrafo y ese fotógrafo puso precio de paquete, arriba de
// la galería sale la tarjeta "Llévate tus N fotos". Cada fotógrafo su
// paquete y su precio: nunca se mezclan fotos de fotógrafos distintos.
// Sin precio de paquete no se ofrece nada. El servidor recalcula el
// precio al cobrar; aquí solo se muestra.
const PACKAGE_MIN_PHOTOS = 3;
function packageOffers(photos) {
  const groups = new Map();
  for (const p of (photos || [])) {
    if (!p || p.freeMode !== false) continue;
    const pkg = Number(p.packagePriceMxn);
    if (!Number.isFinite(pkg) || pkg < 1) continue;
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
function packageOffersHtml(photos) {
  const offers = packageOffers(photos);
  if (!offers.length) return '';
  return offers.map((o, i) => {
    const who = offers.length > 1 && o.photographerName ? ' de ' + esc(o.photographerName) : '';
    if (o.allOwned) {
      return `<div class="pkg-card" style="grid-column: 1 / -1"><h3>📦 Tus ${o.count} fotos${who}</h3><p>Ya tienes todas estas fotos ✓ Están en "Mis fotos".</p></div>`;
    }
    return `<div class="pkg-card" style="grid-column: 1 / -1" data-pkg="${i}">
      <div data-pkg-body>
        <h3>📦 Llévate tus ${o.count} fotos${who}</h3>
        <p>Paquete: <strong>${fmtMxn(o.packagePriceMxn)} MXN</strong> · sueltas serían ${fmtMxn(o.singlesTotal)} MXN${o.savings > 0 ? ` · <strong class="pkg-save">ahorras ${fmtMxn(o.savings)} MXN</strong>` : ''}</p>
        <div class="pay-methods">
          <div class="pay-row"><span>💳 Tarjeta · se confirma al instante</span><strong>${fmtMxn(o.packagePriceMxn)} MXN</strong></div>
          <div class="pay-row"><span>💵 Oxxo / efectivo · incluye cargo de $5 por pago en Oxxo · tarda hasta 48 h</span><strong>${fmtMxn(o.packagePriceMxn + OXXO_SURCHARGE_MXN)} MXN</strong></div>
        </div>
        ${o.ownedCount ? `<p class="muted">Ya tienes ${o.ownedCount} de estas fotos; el paquete se cobra completo igual.</p>` : ''}
        <p class="muted">El paquete incluye solo las ${o.count} fotos que hay ahorita; las que se suban después no entran. Sin marca de agua al confirmarse tu pago.</p>
        <div class="row pay-cta-row"><button class="primary" data-pkg-buy="${i}">Comprar paquete · ${fmtMxn(o.packagePriceMxn)} MXN</button><button class="secondary" data-pkg-singles="${i}">Prefiero fotos sueltas</button></div>
      </div>
      <div data-pkg-collapsed style="display:none"><button class="secondary" data-pkg-show="${i}">📦 Ver paquete de ${o.count} fotos · ${fmtMxn(o.packagePriceMxn)} MXN</button></div>
    </div>`;
  }).join('');
}
function bindPackageOffers(box, photos, bib) {
  if (!box) return;
  const offers = packageOffers(photos);
  box.querySelectorAll('[data-pkg-buy]').forEach(b => b.onclick = () => buyPackage(offers[Number(b.dataset.pkgBuy)], bib || null, b));
  box.querySelectorAll('[data-pkg-singles]').forEach(b => b.onclick = () => {
    const card = b.closest('[data-pkg]');
    if (!card) return;
    card.querySelector('[data-pkg-body]').style.display = 'none';
    card.querySelector('[data-pkg-collapsed]').style.display = '';
  });
  box.querySelectorAll('[data-pkg-show]').forEach(b => b.onclick = () => {
    const card = b.closest('[data-pkg]');
    if (!card) return;
    card.querySelector('[data-pkg-body]').style.display = '';
    card.querySelector('[data-pkg-collapsed]').style.display = 'none';
  });
}
async function buyPackage(offer, bib, btn) {
  if (!offer) return;
  if (!token) { goAuth('register', { type: 'package', offer, bib: bib || null }); return; }
  const paymentMethod = await choosePaymentMethod(offer.packagePriceMxn);
  if (!paymentMethod) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Abriendo pago seguro…'; }
  try {
    const r = await api('/api/checkout-create-package', { method: 'POST', body: JSON.stringify({ eventId: offer.eventId, photographerId: offer.photographerId, photoIds: offer.photoIds, bib: bib || undefined, paymentMethod }) });
    if (r.paid) { alert('¡Listo! Esas fotos ya eran tuyas. Están en "Mis fotos".'); showView('myphotos'); return; }
    if (r.checkoutUrl) { location.href = r.checkoutUrl; return; }
    throw new Error('No se pudo crear el pago con Clip.');
  } catch (e) {
    alert('No se pudo pagar el paquete: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Comprar paquete · ' + fmtMxn(offer.packagePriceMxn) + ' MXN'; }
  }
}

// ---- Descarga real: un solo botón "Guardar" / "Pagar y descargar" ----
// Gratis: registra la descarga en el servidor y dispara el <a> de mismo
// origen con download (Chrome Android guarda en Descargas / galería).
// De pago y sin comprar: crea el link de Clip y redirige al checkout
// seguro de Clip; al pagar, Clip nos devuelve y se descarga la foto.
async function savePhoto(photo, freeMode, priceMxn) {
  const price = Number(priceMxn || photo.price || 0);
  // La búsqueda es pública, pero descargar/comprar sí exige sesión:
  // sin sesión, primero se pide iniciar sesión (vista Cuenta).
  if (!token) {
    // Intención pendiente: la foto queda guardada y al crear cuenta o
    // iniciar sesión se regresa directo a ella (2026-12-28).
    setPendingIntent({ type: 'photo', photo: { id: photo.id, eventId: photo.eventId || currentEvent || null, bibs: photo.bibs || [], priceMxn: price, freeMode: !!freeMode, photographerName: photo.photographerName || '' } });
    hideLightbox();
    goAuth('register');
    return;
  }
  // Si esta foto ya tiene un pago en proceso, no se crea otro checkout:
  // se verifica el que ya existe (Orlan, 2026-11-22).
  if (!freeMode && !photo.owned && photo._pending) { verifyPhotoPayment(photo.id, null); return; }
  const btns = document.querySelectorAll(`[data-save="${photo.id}"]`);
  btns.forEach(b => { b.disabled = true; b.textContent = 'Guardando…'; });
  try {
    // Si ya es tuya (comprada o guardada antes), no se reclama ni se
    // cobra de nuevo: directo a descargar.
    if (!photo.owned) {
      if (freeMode) await api('/api/claim', { method: 'POST', body: JSON.stringify({ photoIds: [photo.id] }) });
      else {
        const paymentMethod = await choosePaymentMethod(price);
        if (!paymentMethod) { btns.forEach(b => { b.disabled = false; b.textContent = 'Pagar y descargar · $' + price + ' MXN'; }); return; }
        const r = await api('/api/checkout-create', { method: 'POST', body: JSON.stringify({ photoId: photo.id, paymentMethod }) });
        if (r.paid) { /* ya era tuya: seguir a descargar */ }
        else if (r.checkoutUrl) {
          btns.forEach(b => { b.textContent = 'Abriendo pago seguro…'; });
          location.href = r.checkoutUrl;
          return;
        } else throw new Error('No se pudo crear el pago con Clip.');
      }
    }
    // Descargar con fetch + blob, mandando el token de sesión como
    // Authorization Bearer (la sesión vive en localStorage, no en
    // cookie): el <a download> directo y un fetch sin el header no
    // mandan el token y el servidor contesta 401 en fotos de pago.
    // En Android además el gestor de descargas re-pide la URL sin
    // sesión. El blob vive en la página, así que no hay segunda
    // petición sin sesión.
    const dlHeaders = {};
    if (token) dlHeaders.Authorization = 'Bearer ' + token;
    const res = await fetch(`/api/photo?id=${photo.id}`, { headers: dlHeaders });
    if (!res.ok) throw new Error('No se pudo descargar la foto (' + res.status + ').');
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `onlyclick-foto-${photo.id}.jpg`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    btns.forEach(b => { b.textContent = isInAppBrowser() ? 'Revisa Descargas — si no está, usa "Abrir la foto"' : '✓ Guardar iniciada — busca la foto en Descargas'; });
    // La propina va al fotógrafo DE ESTA FOTO (en un evento compartido
    // cada quien recibe la suya); si la foto no trae, cae al evento.
    const tipC = photo.tipClabe || currentTipClabe;
    const tipN = photo.tipName || currentTipName;
    if (freeMode && tipC) showTipModal(tipC, tipN);
    removeFromCart(photo.id); // si estaba en el carrito, ya es tuya
    setTimeout(() => loadEventDetail(currentEvent), 1500);
  } catch (e) {
    alert('No se pudo guardar: ' + e.message);
    btns.forEach(b => { b.disabled = false; b.textContent = freeMode ? 'Guardar gratis' : (photo.owned ? 'Guardar' : 'Pagar y descargar · $' + price + ' MXN'); });
  }
}

// ---- Compartir: carrito y foto suelta (idea de ZebraSnap) ----
// El carrito se comparte con un link (?carrito=id,id,...): quien lo abre
// ve las fotos en solo lectura y puede agregarlas a SU carrito para
// comprarlas. Los precios se recalculan en vivo en el servidor (el link
// solo lleva ids, nunca precios). Si una foto ya no existe, se avisa y
// se muestran las demás. El link caduca junto con el álbum: si el evento
// ya pasó sus 60 días, esas fotos se reportan como caducadas (decisión de
// Orlan 2026-11-17) y el link ya no muestra nada de ese álbum. Una foto
// suelta se comparte con
// /?event=..&photo=.. y se abre en la vista ampliada; desde ahí el amigo
// busca las suyas por dorsal o selfie. Las fotos de eventos gratis se
// comparten igual, solo para verlas (para guardarlas hay que entrar).
async function shareLink(url, text) {
  // Compartir nativo del teléfono; si se cancela, no hacer nada más.
  // Si no hay compartir nativo, copiar el link; si tampoco se puede,
  // abrir WhatsApp con el texto ya escrito.
  try {
    if (navigator.share) { await navigator.share({ title: 'OnlyClick', text, url }); return 'shared'; }
    throw new Error('no-share');
  } catch (e) {
    if (e && e.name === 'AbortError') return 'cancelled';
    try { await navigator.clipboard.writeText(url); return 'copied'; }
    catch (_) { window.open('https://wa.me/?text=' + encodeURIComponent(text + ' ' + url), '_blank'); return 'whatsapp'; }
  }
}
function shareCart() {
  if (!cart.length) return;
  const url = location.origin + '/?carrito=' + cart.map(x => x.id).join(',');
  const st = $('#cartShareStatus');
  shareLink(url, 'Te comparto mis fotos de OnlyClick').then(r => {
    if (!st) return;
    if (r === 'copied') st.textContent = 'Link copiado: ' + url;
    else if (r === 'whatsapp') st.textContent = 'Se abrió WhatsApp con el link listo.';
    else if (r === 'shared') st.textContent = 'Carrito compartido.';
  });
}
function sharePhoto(p) {
  const eventId = p.eventId || currentEvent || '';
  const url = location.origin + '/?event=' + eventId + '&photo=' + p.id;
  shareLink(url, 'Mira mi foto en OnlyClick').then(r => {
    if (r === 'copied') showToast('Link de la foto copiado.');
    else if (r === 'whatsapp') showToast('Se abrió WhatsApp con el link listo.');
  });
}
// Fecha \"2026-12-06\" → \"6 de diciembre de 2026\" (sin día de semana:
// calcularlo con Date depende de la zona horaria y se puede correr un día).
function fmtFechaCorta(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return String(iso || '');
  const meses = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  return Number(m[3]) + ' de ' + meses[Number(m[2]) - 1] + ' de ' + m[1];
}
// Compartir un álbum (desde el panel del fotógrafo): el link abre el álbum
// en OnlyClick y el texto anuncia la cobertura. Próximo evento: "vamos a
// cubrirlo, aquí van las fotos"; evento con fotos: invitación a buscarlas.
// OJO: Facebook NO acepta el texto que le manda otra app — al compartir
// ahí solo llega el link y la vista previa; el mensaje se pierde (por eso
// el anuncio del maratón se publicó directo en la página, 2026-11-28).
// En WhatsApp el texto sí llega completo.
function eventShareText(ev) {
  return ev.isUpcoming
    ? '¡Vamos a cubrir el ' + ev.name + '! 📸 El ' + fmtFechaCorta(ev.eventDate) + (ev.location ? ' en ' + ev.location : '') + '. Las fotos estarán en OnlyClick: búscalas con tu dorsal o una selfie.'
    : 'Mira las fotos de ' + ev.name + ' en OnlyClick: búscalas con tu dorsal o una selfie.';
}
function shareEvent(ev) {
  const url = location.origin + '/?event=' + ev.id;
  shareLink(url, eventShareText(ev)).then(r => {
    if (r === 'copied') showToast('Link del álbum copiado.');
    else if (r === 'whatsapp') showToast('Se abrió WhatsApp con el mensaje listo.');
  });
}
// Compartir el link de inscripción de una carrera (desde el panel del
// organizador): el link abre la página pública de la carrera (?race=<id>).
// Igual que los álbumes: en WhatsApp el texto llega completo; en Facebook
// solo llega el link con la vista previa.
let orgRaces = [];
let orgOrganizers = []; // organizadores aprobados (selector del dueño, 2026-12-27)
let orgPayouts = [];
// Solicitudes de pago a organizadores que ve el dueño (para compartir
// el comprobante por WhatsApp con sus datos).
let ownerOrgPayoutReqs = [];
// Pestaña activa del panel del organizador: 'mis-eventos' (por defecto)
// muestra solo las carreras ya creadas (todas, activas y terminadas)
// + CLABE + pagos; 'crear' muestra solo el formulario de crear carrera.
let orgTab = 'mis-eventos';
// Contenedor del panel de organizador: en carreras, el dueño lo ve
// dentro de su panel (ownerRacePanel) para crear sus propias carreras
// (2026-12-12); el organizador lo ve directo en orgPanel.
let orgBoxSel = '#orgPanel';
function ownerRaceMode() { return !!(me && me.isOwner && me.role !== 'organizer' && isCarrerasHost()); }
function reloadOrgPanel() { if (ownerRaceMode()) loadOwnerCarreras(); else loadOrganizer(); }
// ---- Subdominio de carreras + enlace bonito por evento (2026-12-11) ----
// carreras.onlyclick.com.mx es la página exclusiva de inscripciones
// (estilo OLIC): abre directo en el Calendario de carreras y cada
// carrera tiene su enlace bonito /<slug> (ej. /posada-atletica-5k-2026),
// para que el organizador sienta que tiene su página de su evento.
// Mismo servidor, misma base de datos, mismas cuentas.
function isCarrerasHost() { return String(location.hostname || '').startsWith('carreras.'); }
// Tienda de fotógrafo (Orlan 2026-12-16): es SOLO la vitrina que ve el
// atleta. Sin panel ni herramientas de fotógrafo/organizador: ese
// trabajo vive en la página principal, con su vista normal. El botón
// Cuenta de la tienda lleva a la principal (onlyclick.com.mx).
function isStoreHost() { return !!storeSlugFromHost(); }
function mainAccountUrl() { return fotosUrl() + '?cuenta=1'; }
function goMainAccount() { location.href = mainAccountUrl(); }
// Vista inicial en carreras (2026-12-12, bug Facebook): SIEMPRE el
// calendario, sin importar parámetros de rastreo que agregan las
// redes al abrir el link (?fbclid= de Facebook, ?utm_*=, ?gclid=…)
// ni la sesión guardada. Antes cualquier parámetro (salvo ?ref=) se
// tomaba como "link profundo" y la página se quedaba en el inicio de
// fotos con identidad verde: revuelta. Solo rutas reales de carreras
// abren otra cosa: ?tiempos=1 (consulta pública), ?reset= (correo) y
// la página de una carrera (/<slug> o ?race=<id>), que handleDeepLinks
// resuelve encima del calendario; el slug no depende del query, así
// que /<slug>?fbclid=… sigue abriendo su carrera.
function carrerasInitialView(pathname, search) {
  const q = new URLSearchParams(search || '');
  if (q.get('reset')) return 'account';
  if (q.get('tiempos')) return 'tiempos';
  return 'calendar';
}
// Slug desde el nombre: minúsculas, sin acentos, guiones.
function raceSlug(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'carrera';
}
// Slug único de una carrera dentro de la lista: si otra carrera genera
// el mismo slug, desempata con -<id> al final.
function raceSlugFor(race, all) {
  const base = raceSlug(race && race.name);
  const dup = (all || []).some(x => Number(x.id) !== Number(race.id) && raceSlug(x.name) === base);
  return dup ? base + '-' + race.id : base;
}
// Enlace público bonito de la carrera: en producción va al subdominio
// de carreras; en local/pruebas se queda en el mismo origen.
function raceShareUrl(race, all) {
  const slug = raceSlugFor(race, all);
  const host = String(location.hostname || '');
  if (host === 'onlyclick.com.mx' || host.endsWith('.onlyclick.com.mx')) {
    return 'https://carreras.onlyclick.com.mx/' + slug;
  }
  return location.origin + '/' + slug;
}
// Puente de vuelta a las fotos: en producción al dominio principal;
// en local/pruebas (carreras.localhost) se queda en el mismo origen.
function fotosUrl() {
  const host = String(location.hostname || '');
  if (host === 'onlyclick.com.mx' || host.endsWith('.onlyclick.com.mx')) return 'https://onlyclick.com.mx';
  return location.origin + '/';
}
// Puente a carreras desde la página principal (espejo de fotosUrl).
function carrerasUrl() {
  const host = String(location.hostname || '');
  if (host === 'onlyclick.com.mx' || host.endsWith('.onlyclick.com.mx')) return 'https://carreras.onlyclick.com.mx';
  return location.origin + '/';
}
// Etiqueta cruzada (2026-12-12, Orlan): FLOTANTE arriba a la
// derecha, justo debajo de la barra superior, pegada a la orilla, y
// que NO se esconda al bajar la página (sticky bajo el header, que
// también es sticky). En carreras es dorada ("Busca tus fotos en
// OnlyClick"); en la principal es verde ("Inscríbete a carreras").
function applyCrossLinkTab() {
  if (document.getElementById('crossLinkTab')) return;
  const a = document.createElement('a');
  a.id = 'crossLinkTab';
  if (isCarrerasHost()) {
    a.className = 'cross-tab cross-tab-fotos';
    a.href = fotosUrl();
    a.textContent = 'Busca tus fotos en OnlyClick';
  } else {
    a.className = 'cross-tab cross-tab-carreras';
    a.href = carrerasUrl();
    a.textContent = 'Inscríbete a carreras';
  }
  const wrap = document.createElement('div');
  wrap.className = 'cross-tab-wrap';
  // Etiqueta de carreras virtuales (2026-12-27, Orlan): junto a
  // "Inscríbete a carreras" en la principal; abre la página exclusiva.
  if (!isCarrerasHost()) {
    const v = document.createElement('a');
    v.id = 'virtualLinkTab';
    v.className = 'cross-tab cross-tab-virtuales';
    v.href = carrerasUrl() + '/virtuales.html';
    v.textContent = 'Próximas carreras virtuales';
    wrap.appendChild(v);
  }
  wrap.appendChild(a);
  const header = document.querySelector('header');
  if (header && header.parentNode) header.parentNode.insertBefore(wrap, header.nextSibling);
  else document.body.insertBefore(wrap, document.body.firstChild);
  // La etiqueta flotante se pega justo debajo del header sticky: su
  // top es la altura real del header (cambia entre principal/carreras
  // y móvil/escritorio), medida aquí y al cambiar el tamaño.
  const syncHeaderH = () => {
    if (header) document.documentElement.style.setProperty('--header-h', header.offsetHeight + 'px');
  };
  syncHeaderH();
  window.addEventListener('resize', syncHeaderH);
}
// Asistente flotante (2026-12-28, Orlan aprobó la muestra): monito
// camarita dorada con tenis en la esquina inferior derecha, saluda con
// globito de Dust con pulso y manita que invitan a abrirlo; al tocar el monito o el
// globito abre menú de botones a las secciones reales.
// Sin IA: texto y destinos fijos, costo cero. Sale en la principal y
// en carreras; NO en tiendas de fotógrafo (vitrina propia).
function initOcAssistant() {
  if (document.getElementById('ocAssistant') || isStoreHost()) return;
  const wrap = document.createElement('div');
  wrap.id = 'ocAssistant';
  let bubbleHidden = false;
  try { bubbleHidden = sessionStorage.getItem('ocAssistantBubble') === 'hidden'; } catch (_) {}
  wrap.innerHTML = `
    <div class="oc-assistant-menu" id="ocAssistantMenu" role="menu" aria-label="Asistente OnlyClick">
      <h3>¿Qué quieres hacer?</h3>
      <button type="button" data-oc-go="fotos">📸 Buscar mis fotos</button>
      <button type="button" data-oc-go="carrera">🏃 Inscribirme a una carrera</button>
      <button type="button" data-oc-go="resultados">🏅 Ver resultados</button>
      <button type="button" data-oc-go="virtuales">🌐 Carreras virtuales</button>
      <button type="button" data-oc-go="fotografo">📷 Soy fotógrafo</button>
      <button type="button" data-oc-go="whatsapp">💬 Hablar con nosotros por WhatsApp</button>
      <button type="button" data-oc-go="viendo">👀 Solo estoy viendo</button>
    </div>
    ${bubbleHidden ? '' : `<div class="oc-assistant-bubble" id="ocAssistantBubble" role="button" tabindex="0" aria-label="Abrir asistente OnlyClick">¡Hola! Soy tu asistente Dust. ¿En qué puedo ayudarte hoy? 👇<button type="button" class="oc-assistant-bubble-x" id="ocAssistantBubbleX" aria-label="Ocultar saludo">✕</button></div>`}
    <button type="button" class="oc-assistant-monito" id="ocAssistantMonito" aria-label="Abrir asistente OnlyClick" aria-expanded="false" aria-controls="ocAssistantMenu">
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <path d="M22 78 L18 90" stroke="#8a6d1c" stroke-width="6" stroke-linecap="round"/>
        <path d="M78 78 L82 90" stroke="#8a6d1c" stroke-width="6" stroke-linecap="round"/>
        <ellipse cx="15" cy="93" rx="11" ry="5.5" fill="#1f9d57"/>
        <ellipse cx="85" cy="93" rx="11" ry="5.5" fill="#1f9d57"/>
        <path d="M16 92 h20 M64 92 h20" stroke="#fff" stroke-width="3" stroke-linecap="round"/>
        <path d="M18 58 Q6 62 8 72" stroke="#8a6d1c" stroke-width="6" fill="none" stroke-linecap="round"/>
        <g class="oc-assistant-arm-wave">
          <path d="M82 54 Q95 46 94 32" stroke="#8a6d1c" stroke-width="6" fill="none" stroke-linecap="round"/>
          <circle cx="94" cy="29" r="6" fill="#f3d97a"/>
        </g>
        <rect x="36" y="14" width="28" height="12" rx="5" fill="#b8860b"/>
        <rect x="14" y="24" width="72" height="56" rx="14" fill="#d4af37" stroke="#8a6d1c" stroke-width="3"/>
        <rect x="14" y="24" width="72" height="13" rx="6" fill="#e3c15a"/>
        <circle cx="50" cy="59" r="17" fill="#141414" stroke="#fff3c4" stroke-width="4"/>
        <circle cx="50" cy="59" r="9" fill="#2b4c7e"/>
        <circle cx="46" cy="55" r="3.2" fill="#bfe3ff"/>
        <circle class="oc-assistant-eye" cx="33" cy="45" r="4" fill="#141414"/>
        <circle class="oc-assistant-eye" cx="67" cy="45" r="4" fill="#141414"/>
        <circle cx="24" cy="33" r="4.5" fill="#fff3c4"/>
        <circle cx="76" cy="33" r="3" fill="#b91c1c"/>
      </svg>
    </button>`;
  document.body.appendChild(wrap);
  document.body.classList.add('oc-assistant-on');
  const menu = wrap.querySelector('#ocAssistantMenu');
  const monito = wrap.querySelector('#ocAssistantMonito');
  const bubble = wrap.querySelector('#ocAssistantBubble');
  const setOpen = (open) => {
    menu.classList.toggle('open', open);
    wrap.classList.toggle('open', open);
    monito.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && bubble) bubble.style.display = 'none';
  };
  monito.onclick = () => setOpen(!menu.classList.contains('open'));
  // Picar el globito también abre el menú (Orlan, 2026-12-28: no se
  // entendía que había que picarle al monito).
  if (bubble) {
    bubble.onclick = () => setOpen(true);
    bubble.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(true); }
    };
  }
  const bubbleX = wrap.querySelector('#ocAssistantBubbleX');
  if (bubbleX) bubbleX.onclick = (e) => {
    e.stopPropagation();
    if (bubble) bubble.remove();
    try { sessionStorage.setItem('ocAssistantBubble', 'hidden'); } catch (_) {}
  };
  document.addEventListener('click', (e) => {
    if (menu.classList.contains('open') && !wrap.contains(e.target)) setOpen(false);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
  wrap.querySelectorAll('[data-oc-go]').forEach((b) => {
    b.onclick = () => {
      const go = b.dataset.ocGo;
      setOpen(false);
      if (go === 'viendo') return;
      if (go === 'whatsapp') {
        // Contacto directo con Orlan (2026-12-29): WhatsApp de
        // OnlyClick con mensaje ya escrito, mismo número que Ayuda.
        window.open('https://wa.me/526444531015?text=' + encodeURIComponent('Hola, vengo de la página de OnlyClick y quiero hablar con ustedes.'), '_blank');
        return;
      }
      if (go === 'fotos') {
        if (isCarrerasHost()) { location.href = fotosUrl(); return; }
        showView('home'); openSearchModal('bib'); return;
      }
      if (go === 'carrera') {
        if (isCarrerasHost()) { showView('calendar'); window.scrollTo(0, 0); return; }
        location.href = carrerasUrl(); return;
      }
      if (go === 'resultados') { showView('tiempos'); window.scrollTo(0, 0); return; }
      if (go === 'virtuales') { location.href = carrerasUrl() + '/virtuales.html'; return; }
      if (go === 'fotografo') {
        if (isCarrerasHost()) { location.href = fotosUrl() + '/?unirme=1'; return; }
        goToPhotographerForm();
      }
    };
  });
}
// Etiqueta de rol según la página: en carreras el fotógrafo trabaja
// como deportista (su panel vive en la principal) y el dueño se dice
// dueño, no fotógrafo.
function roleLabel() {
  if (!me) return '';
  if (isStoreHost()) return 'Deportista';
  if (isCarrerasHost()) return me.isOwner ? 'Dueño' : me.role === 'organizer' ? 'Organizador' : 'Deportista';
  return me.role === 'photographer' ? 'Fotógrafo' : me.role === 'organizer' ? 'Organizador' : 'Deportista';
}
// Identidad propia del subdominio (2026-12-11, Orlan): que parezca
// OTRA página totalmente aparte, no la misma. Marca "OnlyClick
// CARRERAS", acento verde (body.carreras-mode en index.html),
// navegación solo de carreras (la de fotos se oculta por CSS) y en la
// esquina de arriba el botón dorado "Busca tus fotos en OnlyClick"
// que lleva a la página principal. En el dominio principal no hace
// nada: la experiencia de fotos queda idéntica.
function applyCarrerasIdentity() {
  if (!isCarrerasHost()) return;
  document.body.classList.add('carreras-mode');
  document.title = 'OnlyClick Carreras — Inscripciones a carreras';
  const brand = document.querySelector('.brand-name');
  if (brand) brand.innerHTML = 'ONLY <b>CLICK</b> <span class="brand-carreras">CARRERAS</span>';
  const brandBtn = document.getElementById('brandHome');
  if (brandBtn) brandBtn.setAttribute('aria-label', 'OnlyClick Carreras — Inicio');
  // La pestaña del calendario se llama como la página: Carreras.
  document.querySelectorAll('button[data-view="calendar"]').forEach(b => { b.textContent = 'Carreras'; });
  // Puente a fotos: etiqueta dorada en la orilla (applyCrossLinkTab),
  // ya no botón en el encabezado (se perdía entre los colores).
  applyCrossLinkTab();
  // Hero de carreras con foto de corredores (estilo Carreras México):
  // encabezado visual arriba del calendario, sin taparlo.
  const cal = document.getElementById('view-calendar');
  if (cal && !document.getElementById('carrerasHero')) {
    const hero = document.createElement('div');
    hero.id = 'carrerasHero';
    hero.className = 'carreras-hero';
    hero.innerHTML = '<h1>Inscríbete a tu próxima carrera</h1>'
      + '<ul class="carreras-hero-list">'
      + '<li><span aria-hidden="true">📝</span>Inscripciones en línea</li>'
      + '<li><span aria-hidden="true">🎟️</span>Boleto con QR para recoger tu kit</li>'
      + '<li><span aria-hidden="true">🔔</span>Avisos del organizador al momento</li>'
      + '<li><span aria-hidden="true">🏁</span>Resultados después del evento</li>'
      + '<li><span aria-hidden="true">📸</span>Link para comprar tus fotos</li>'
      + '</ul>';
    cal.insertBefore(hero, cal.firstChild);
  }
  // En carreras no se crean cuentas de fotógrafo: ese trabajo vive en
  // la página principal. Solo deportista y organizador.
  const roleSel = document.getElementById('authRole');
  if (roleSel) { const opt = roleSel.querySelector('option[value="photographer"]'); if (opt) opt.remove(); }
  const note = document.getElementById('photoTakenNote');
  if (note) note.style.display = 'none';
  // "Mis inscripciones/Mis carreras" y "Mi cuenta" son secciones
  // separadas (data-account-section + applyAccountSection), ya no la
  // misma vista con scroll hasta la tarjeta.
}
function shareRace(raceId) {
  const r = orgRaces.find(x => Number(x.id) === Number(raceId));
  if (!r) return;
  const url = raceShareUrl(r, orgRaces);
  const minPrice = (r.distances || []).length ? Math.min(...r.distances.map(d => Number(d.priceMxn || 0))) : 0;
  const text = '¡Inscríbete a ' + r.name + '! 🏃 El ' + fmtFechaCorta(r.eventDate) + (r.location ? ' en ' + r.location : '') + (minPrice ? ' Distancias desde $' + minPrice + ' MXN.' : '') + ' Regístrate en OnlyClick.';
  shareLink(url, text).then(res => {
    if (res === 'copied') showToast('Link de la carrera copiado.');
    else if (res === 'whatsapp') showToast('Se abrió WhatsApp con el mensaje listo.');
  });
}
// Cambia la portada de una carrera desde "Mis carreras" (panel del
// organizador): misma compresión (1600 px) y mismo endpoint que al crear.
async function uploadRaceCoverFile(raceId, input) {
  const file = input && input.files && input.files[0];
  const st = $('#rcCoverStatus-' + raceId);
  if (!file) return;
  if (st) st.textContent = 'Subiendo portada…';
  try {
    const dataUrl = await new Promise(res => { const rd = new FileReader(); rd.onload = () => res(String(rd.result)); rd.readAsDataURL(file); });
    const small = await downscaleImage(dataUrl, 1600);
    await api('/api/race-cover-upload', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId), dataBase64: small.split(',')[1], mimeType: 'image/jpeg' }) });
    if (st) st.textContent = 'Portada guardada.';
    reloadOrgPanel();
  } catch (e) { if (st) st.textContent = e.message; }
}
// Sube la captura de la transferencia del dueño para un pago a
// organizador (misma compresión 1600 px que las portadas). Se puede
// adjuntar al marcar pagado o después, si ya estaba pagado sin
// comprobante.
async function uploadOrgPayoutReceipt(payoutId, input) {
  const file = input && input.files && input.files[0];
  const st = $('#orgReceiptStatus-' + payoutId);
  if (!file) return;
  if (st) st.textContent = 'Subiendo comprobante…';
  try {
    const dataUrl = await new Promise(res => { const rd = new FileReader(); rd.onload = () => res(String(rd.result)); rd.readAsDataURL(file); });
    const small = await downscaleImage(dataUrl, 1600);
    await api('/api/organizer-payout-receipt-upload', { method: 'POST', body: JSON.stringify({ payoutId: Number(payoutId), dataBase64: small.split(',')[1], mimeType: 'image/jpeg' }) });
    if (st) st.textContent = 'Comprobante guardado.';
    if (isCarrerasHost()) loadOwnerCarreras(); else loadPhotographer();
  } catch (e) { if (st) st.textContent = e.message; }
}
// Comparte por WhatsApp los datos de un pago a organizador. Si el pago
// trae el WhatsApp del organizador (dueño), abre DIRECTO su chat
// (wa.me/52 + 10 dígitos); si no hay número guardado, se abre el
// selector genérico de WhatsApp (wa.me/?text=) y quien comparte elige
// el contacto; la captura en sí se ve en el panel, no viaja en el link.
// Del lado del organizador ("Mis pagos") no hay a quién mandárselo
// directo, así que siempre usa el selector genérico.
function shareOrgPayoutReceipt(payoutId, who) {
  const list = who === 'owner' ? ownerOrgPayoutReqs : orgPayouts;
  const p = (list || []).find(x => Number(x.id) === Number(payoutId));
  if (!p) { alert('No se encontró el pago.'); return; }
  const fecha = String(p.paidAt || p.createdAt || '').slice(0, 10);
  const text = who === 'owner'
    ? 'Hola, OnlyClick te pagó ' + fmtMxn(p.amountMxn) + ' por ' + Number(p.registrationsCount || 0) + ' inscripción(es) de "' + (p.raceName || '') + '" el ' + fecha + '. El comprobante está en tu panel de OnlyClick.'
    : 'OnlyClick me pagó ' + fmtMxn(p.amountMxn) + ' por ' + Number(p.registrationsCount || 0) + ' inscripción(es) de "' + (p.raceName || '') + '" el ' + fecha + '. El comprobante está en mi panel de OnlyClick.';
  const digits = who === 'owner' ? String(p.organizerWhatsapp || '').replace(/\D/g, '') : '';
  const url = digits.length === 10 ? 'https://wa.me/52' + digits + '?text=' + encodeURIComponent(text) : 'https://wa.me/?text=' + encodeURIComponent(text);
  window.open(url, '_blank', 'noopener');
}
async function handleSharedCart(ids) {
  showView('home');
  const box = $('#sharedBox');
  if (!box) return;
  box.innerHTML = '<div class="card"><p>Cargando las fotos que te compartieron…</p></div>';
  try {
    const r = await api('/api/shared-cart?ids=' + ids.map(encodeURIComponent).join(','));
    const missing = r.missing || [];
    const expired = r.expired || [];
    currentPhotos = r.photos;
    const paid = r.photos.filter(p => p.freeMode === false && !p.owned);
    const free = r.photos.filter(p => p.freeMode !== false);
  box.innerHTML = `<div class="card"><h3>Fotos que te compartieron</h3>
      <p class="muted">${r.photos.length} foto(s) para ti. ${paid.length ? 'Agrégalas a tu carrito y págalas con tarjeta o en efectivo.' : ''}${free.length ? ' Las gratis se guardan desde cada foto.' : ''}${missing.length ? ` ${missing.length} foto(s) ya no están disponibles.` : ''}${expired.length ? ` ${expired.length} foto(s) ya caducaron con su álbum (los álbumes se borran 60 días después del evento).` : ''}</p>
      ${!r.photos.length && expired.length ? `<p>El álbum de esas fotos ya caducó y se borró, por eso el link ya no muestra nada. Pídele a quien te lo mandó que te comparta fotos de un evento vigente.</p>` : ''}
      ${paid.length ? `<div class="row"><button id="sharedAddAll" class="primary">Agregar todo a mi carrito</button></div><p id="sharedAddStatus" class="muted"></p>` : ''}
      <div class="grid" style="margin-top:12px">${r.photos.map(p => photoCard(p)).join('') || '<p>No hay fotos para mostrar.</p>'}</div></div>`;
    bindPhotos(r.photos);
    const addAll = $('#sharedAddAll');
    if (addAll) addAll.onclick = () => {
      let n = 0;
      paid.forEach(p => { if (addToCart(p, true)) n++; });
      const st = $('#sharedAddStatus');
      if (st) st.textContent = n ? n + ' foto(s) agregadas a tu carrito.' : 'Esas fotos ya estaban en tu carrito.';
      showToast(n ? n + ' foto(s) en tu carrito.' : 'Ya estaban en tu carrito.');
    };
  } catch (e) {
    box.innerHTML = `<div class="card"><h3>Fotos que te compartieron</h3><p class="error">No se pudieron cargar: ${esc(e.message)}</p></div>`;
  }
}
// Links profundos: ?carrito=.. (carrito compartido) y ?event=..&photo=..
// (foto compartida). No se procesan si la URL viene de un regreso de
// pago de Clip (eso lo maneja handlePayReturn).
async function handleDeepLinks() {
  // Rutas directas a los documentos legales (/privacidad y /terminos):
  // el enlace de la política que pide Play Store debe mostrar el texto
  // al abrirse, no el inicio. Se abre el modal del documento.
  const legalPath = location.pathname.replace(/\/+$/, '') || '/';
  if (new URLSearchParams(location.search).get('cuenta')) { if (isStoreHost()) { goMainAccount(); return; } if (!isCarrerasHost()) { showView('account'); return; } }
  if (legalPath === '/privacidad') { openLegalDoc('privacy'); return; }
  if (legalPath === '/terminos') { openLegalDoc('terms'); return; }
  if (legalPath === '/terminos-carreras') { openLegalDoc('carreras'); return; }
  // Enlace bonito de carrera (/<slug>, 2026-12-11): abre la página
  // pública de esa carrera, igual que ?race=<id>. Funciona en el
  // dominio principal y en carreras.onlyclick.com.mx. Solo un segmento
  // sin punto (los archivos traen extensión); si el slug no es de
  // ninguna carrera, se sigue con el flujo normal.
  const slugMatch = legalPath.match(/^\/([a-z0-9][a-z0-9-]*)$/);
  if (slugMatch && !payReturnHandled) {
    try {
      const r = await api('/api/races');
      const races = r.races || [];
      const found = races.find(x => raceSlugFor(x, races) === slugMatch[1]);
      if (found) { showView('race'); await loadRace(found.id); return; }
    } catch (_) {}
  }
  // Link de referido (?ref=...): se revisa primero, antes que el
  // carrito compartido o la foto.
  await checkReferral();
  const q = new URLSearchParams(location.search);
  const carrito = isCarrerasHost() ? null : q.get('carrito');
  if (carrito) {
    const ids = carrito.split(',').map(s => Number(s)).filter(n => Number.isFinite(n) && n > 0);
    if (ids.length) { await handleSharedCart(ids); return; }
  }
  // Link de inscripción a carrera (?race=<id>): abre la página pública
  // de la carrera. El regreso de Clip (?race=&paid=1) lo atiende
  // handlePayReturn, que corre antes y deja payReturnHandled.
  const raceId = Number(q.get('race') || 0);
  if (raceId && !payReturnHandled) {
    showView('race');
    await loadRace(raceId);
    return;
  }
  const eventId = Number(q.get('event') || 0), photoId = Number(q.get('photo') || 0);
  if (eventId && !payReturnHandled && !isCarrerasHost()) {
    // Álbum \"Próximo evento\": el detalle no se abre (no hay fotos y el
    // servidor lo cierra para los demás), así que se muestra el inicio con
    // la tarjeta del álbum arriba, en \"Próximos eventos\".
    let upcoming = false;
    try {
      const list = await api('/api/events');
      upcoming = !!(list.events || []).find(e => e.id === eventId && e.isUpcoming);
    } catch (_) {}
    if (upcoming) {
      showView('home');
      // El inicio ya se está cargando (loadHome corre antes que esto):
      // esperar a que la tarjeta exista y bajar hasta ella.
      for (let i = 0; i < 10; i++) {
        const card = document.querySelector('[data-ev="' + eventId + '"]');
        if (card) { card.scrollIntoView({ block: 'center' }); break; }
        await new Promise(r => setTimeout(r, 300));
      }
      showToast('Las fotos estarán disponibles después de la carrera.');
      return;
    }
    await loadEventDetail(eventId);
    if (photoId) {
      const p = currentPhotos.find(x => x.id === photoId);
      if (p) openLightbox(p);
    }
  }
}

// ---- Regreso desde Clip (pago) ----
// Clip redirige a /api/checkout-return, que verifica con Clip y nos
// devuelve aquí con ?event=&photo=&paid=1 | pay=pending | pay=failed.
async function handlePayReturn() {
  const q = new URLSearchParams(location.search);
  const paid = q.get('paid'), pay = q.get('pay');
  if (paid || pay) payReturnHandled = true;
  const eventId = Number(q.get('event') || 0), photoId = Number(q.get('photo') || 0);
  // Regreso de un carrito: ?view=cart&pid=<payment_request_id>&paid=1 | pay=...
  const view = q.get('view'), pid = q.get('pid');
  if (view === 'cart' && (paid || pay)) {
    history.replaceState({}, '', location.pathname);
    handleCartReturn(pid, paid, pay, q.get('package') === '1');
    return;
  }
  if (!paid && !pay) return;
  history.replaceState({}, '', location.pathname);
  // Regreso de una inscripción a carrera (?race=<id>&paid=1 | pay=...):
  // se re-consulta Clip para confirmar y mostrar el dorsal.
  const raceId = Number(q.get('race') || 0);
  if (raceId && (paid || pay)) {
    showView('race');
    await loadRace(raceId);
    if (paid === '1') {
      // El pago puede tardar minutos en reportarlo Clip: se revisa solo
      // cada minuto (máx. ~10 min) en vez de avisar una sola vez.
      setRegPollStatus('Tu pago está en proceso, revisando…');
      await pollRegistrationStatus(raceId, REG_POLL_MAX_ATTEMPTS);
    } else if (pay === 'pending') {
      alert('Tu pago está en proceso. No pagues de nuevo: en cuanto Clip lo confirme, tu dorsal aparecerá en la página de la carrera.');
    } else if (pay === 'failed') alert('El pago no se completó (cancelado o vencido). No se realizó el cobro. Puedes intentarlo de nuevo.');
    else if (pay === 'error') alert('No pudimos confirmar tu pago todavía. No pagues de nuevo: revisa la página de la carrera en unos minutos.');
    return;
  }
  if (paid === '1' && eventId && photoId) {
    alert('¡Pago confirmado! Descargando tu foto…');
    removeFromCart(photoId);
    try {
      const dlHeaders = {};
      if (token) dlHeaders.Authorization = 'Bearer ' + token;
      const res = await fetch(`/api/photo?id=${photoId}`, { headers: dlHeaders });
      if (!res.ok) throw new Error('descarga ' + res.status);
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl; a.download = `onlyclick-foto-${photoId}.jpg`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    } catch (e) { alert('El pago quedó registrado, pero la descarga falló. Abre la foto en el evento y dale "Guardar".'); }
    showView('events'); loadEventDetail(eventId);
    return;
  }
  if (pay === 'pending') {
    alert('Tu pago está en proceso. No pagues de nuevo: en cuanto Clip lo confirme, la foto aparecerá en "Mis fotos".');
    if (eventId && photoId) pollPayment(photoId);
    return;
  }
  if (pay === 'failed') alert('El pago no se completó (cancelado o vencido). No se realizó el cobro. Puedes intentarlo de nuevo con "Pagar y descargar".');
  if (pay === 'error') alert('No pudimos confirmar tu pago todavía. No pagues de nuevo: revisa "Mis fotos" en unos minutos o pica "Verificar pago".');
}
// Pregunta cada 5 s (máx 2 min) si un pago pendiente ya se confirmó.
async function pollPayment(photoId) {
  for (let i = 0; i < 24; i++) {
    await new Promise(r => setTimeout(r, 5000));
    try {
      const s = await api('/api/checkout-status', { method: 'POST', body: JSON.stringify({ photoId }) });
      if (s.paid) {
        alert('¡Pago confirmado! Descargando tu foto…');
        try {
          const dlHeaders = {};
          if (token) dlHeaders.Authorization = 'Bearer ' + token;
          const res = await fetch(`/api/photo?id=${photoId}`, { headers: dlHeaders });
          if (!res.ok) throw new Error('descarga ' + res.status);
          const blob = await res.blob();
          const blobUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = blobUrl; a.download = `onlyclick-foto-${photoId}.jpg`;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
        } catch (e) { alert('El pago quedó registrado, pero la descarga falló. Abre la foto en el evento y dale "Guardar".'); }
        return;
      }
      if (s.status === 'cancelled' || s.status === 'expired') return;
    } catch (_) { return; }
  }
}

// =================================================================
// Inscripciones a carreras (v1, 2026-11-29)
// -----------------------------------------------------------------
// Sin comisión de OnlyClick por ahora: la comisión de Clip (4.06%)
// la paga el ATLETA (gross-up: total = precio / 0.9594). El
// organizador recibe el precio íntegro y cobra cuando lo pida.
// =================================================================
let currentRace = null;
// Cupón de inscripción aplicado en el formulario (2026-12-09): solo
// espejo para mostrar el total; el precio real lo decide el servidor.
let regCoupon = null;
// Deslinde digital (2026-12-08): carta responsiva genérica para carreras.
// El corredor la acepta ANTES de pagar (casilla + nombre completo de
// quien firma); la fecha/hora se guarda en la inscripción. El organizador
// ve en su tabla quién firmó y quién falta.
const WAIVER_HTML = '<p><strong>Carta responsiva / Deslinde de responsabilidad</strong></p>'
  + '<p>Al inscribirme en esta carrera declaro que:</p>'
  + '<p>1. Participo por mi propia voluntad y me encuentro en buen estado de salud para realizar actividad física de este tipo.</p>'
  + '<p>2. Conozco los riesgos propios de la carrera (caídas, golpes, clima, terreno irregular) y los asumo por mi cuenta.</p>'
  + '<p>3. Libero de responsabilidad al organizador de la carrera y a OnlyClick por cualquier lesión, accidente o daño que pueda sufrir durante el evento, salvo que sea por culpa directa del organizador.</p>'
  + '<p>4. Acepto seguir las reglas e indicaciones del organizador y del personal del evento en todo momento.</p>'
  + '<p>5. Autorizo que se me brinde atención médica de emergencia si la necesito.</p>'
  + '<p>6. Acepto que la inscripción no es reembolsable, salvo que el organizador diga lo contrario.</p>'
  + '<p>7. Autorizo al organizador, a OnlyClick y a los fotógrafos del evento a tomarme fotografías y videos durante la carrera, a publicarlos en baja calidad con marca de agua para que pueda encontrarlos con mi número de dorsal o mi selfie, y a venderme las fotos en alta calidad para mi uso personal. Entiendo que las fotos son propiedad del fotógrafo que las tomó y que al comprarlas adquiero una licencia de uso personal, no los derechos de la foto. Las fotos no se venderán a terceros para publicidad. Puedo pedir que se retire una foto mía escribiendo al organizador o a OnlyClick.</p>'
  + '<p>Al marcar la casilla y firmar con mi nombre completo, acepto todo lo anterior.</p>';
// Espejo en cliente del gross-up del servidor (grossUpRegTotal):
// total = precio / (1 - 0.0406), redondeado a centavos.
function regGrossUp(priceMxn) {
  const price = Math.round(Number(priceMxn || 0) * 100) / 100;
  const total = Math.round((price / (1 - 0.0406)) * 100) / 100;
  return { price, total, clipFee: Math.round((total - price) * 100) / 100 };
}
// Precio vigente de una distancia (pronto pago, 2026-12-08): el servidor
// ya manda effectivePriceMxn/earlyActive en cada distancia; si no vienen
// (respuesta vieja en caché), se calcula aquí con la fecha de hoy.
function raceDistPrice(d) {
  if (!d) return 0;
  if (d.effectivePriceMxn != null) return Number(d.effectivePriceMxn);
  if (d.earlyPriceMxn != null && d.earlyUntil) {
    try { if (new Date().toLocaleDateString('en-CA', { timeZone: 'America/Tijuana' }) <= String(d.earlyUntil)) return Number(d.earlyPriceMxn); } catch (_) {}
  }
  return Number(d.priceMxn || 0);
}
function raceDistEarlyActive(d) {
  if (!d) return false;
  if (d.earlyActive != null) return !!d.earlyActive;
  if (d.earlyPriceMxn == null || !d.earlyUntil) return false;
  try { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Tijuana' }) <= String(d.earlyUntil); } catch (_) { return false; }
}
// Texto de una distancia con su precio vigente: "5K $500 · pronto pago
// hasta el 15 ene, luego $550" o "10K $400".
function raceDistText(d) {
  const eff = raceDistPrice(d);
  const base = Number(d.priceMxn || 0);
  if (raceDistEarlyActive(d)) return esc(d.label) + ' $' + eff + ' · pronto pago hasta el ' + esc(fmtFechaCorta(d.earlyUntil)) + ', luego $' + base;
  return eff > 0 ? esc(d.label) + ' $' + eff : esc(d.label); // informativa sin precio (2026-12-12)
}
// Categorías por distancia (2026-12-09, Orlan): las bandas fijas de
// siempre son la base por defecto; el organizador puede cambiar los
// rangos por distancia con "Modificar categorías" (más o menos rangos).
// Los rangos de abajo son el punto de partida que ve en el formulario.
const DEFAULT_RACE_CATEGORIES = [[0, 14], [15, 19], [20, 29], [30, 39], [40, 49], [50, 59], [60, 99]];
const FIXED_CATEGORY_LABELS = ['Infantil', 'Juvenil', 'Libre', 'Máster', 'Veteranos', 'Veteranos Plus', '60 y más'];
const FIXED_CATEGORY_RANGES_TEXT = 'Infantil (0-14), Juvenil (15-19), Libre (20-29), Máster (30-39), Veteranos (40-49), Veteranos Plus (50-59), 60 y más (60-99)';
// Texto de las categorías de una distancia: "categorías: 18-25, 26-35"
// si el organizador las cambió, o las bandas fijas si no.
// Categoría general (2026-12-27, Orlan, ej. 2.ª Carrera Quetzal):
// una sola categoría "General" dividida por rama varonil/femenil, sin
// rangos de edad. Un único rango 0-99 (arreglo anterior en la Quetzal)
// se muestra ya como General y al guardar la edición se convierte.
function raceDistIsGeneral(d) {
  if (!d) return false;
  if (d.generalCategory === true) return true;
  return Array.isArray(d.categories) && d.categories.length === 1 && Number(d.categories[0].minAge) === 0 && Number(d.categories[0].maxAge) === 99;
}
function raceDistCategoriesText(d) {
  if (!d) return '';
  if (raceDistIsGeneral(d)) return 'categoría: General (varonil y femenil)';
  if (Array.isArray(d.categories) && d.categories.length) return 'categorías: ' + d.categories.map(c => Number(c.minAge) + '-' + Number(c.maxAge)).join(', ');
  return 'categorías: ' + FIXED_CATEGORY_LABELS.join(', ');
}
// Interruptor "Categoría general": al prenderlo se cierra el editor de
// rangos y el texto pasa a General; al apagarlo vuelve el texto previo.
function raceCatGeneralChanged(box, editorId, textId) {
  const editor = document.getElementById(editorId);
  const text = document.getElementById(textId);
  if (box.checked) {
    if (editor) editor.classList.add('hidden');
    if (text) { if (!text.dataset.prev) text.dataset.prev = text.textContent; text.textContent = 'Categoría: General (varonil y femenil)'; }
  } else if (text && text.dataset.prev) text.textContent = text.dataset.prev;
}
// Editor de rangos de categorías: cada fila es un rango (mínima,
// máxima) con botón Quitar. Sirve para crear y para editar.
function addRaceCatRow(containerId, min, max) {
  const rows = document.getElementById(containerId);
  if (!rows) return;
  const div = document.createElement('div');
  div.style.cssText = 'display:grid;grid-template-columns:1fr 1fr auto;gap:6px;margin-bottom:6px';
  div.innerHTML = '<input type="number" min="0" max="99" placeholder="Edad mínima" value="' + (min != null ? min : '') + '"><input type="number" min="0" max="99" placeholder="Edad máxima" value="' + (max != null ? max : '') + '"><button type="button" class="secondary" onclick="this.parentElement.remove()">Quitar</button>';
  rows.appendChild(div);
}
// Filas iniciales del editor de una distancia: sus categorías
// personalizadas si las tiene, o las bandas fijas como punto de partida.
function raceCatRowsHtml(d) {
  const cats = (d && Array.isArray(d.categories) && d.categories.length) ? d.categories : DEFAULT_RACE_CATEGORIES.map(r => ({ minAge: r[0], maxAge: r[1] }));
  return cats.map(c => '<div style="display:grid;grid-template-columns:1fr 1fr auto;gap:6px;margin-bottom:6px"><input type="number" min="0" max="99" placeholder="Edad mínima" value="' + Number(c.minAge) + '"><input type="number" min="0" max="99" placeholder="Edad máxima" value="' + Number(c.maxAge) + '"><button type="button" class="secondary" onclick="this.parentElement.remove()">Quitar</button></div>').join('');
}
// Lee los rangos del editor: { ranges, error }. Una fila con un solo
// campo lleno es error; una fila vacía se ignora.
function raceCatRowsFrom(container) {
  const ranges = [];
  if (!container) return { ranges, error: null };
  for (const div of Array.from(container.children)) {
    const ins = div.querySelectorAll('input');
    if (ins.length < 2) continue;
    const a = (ins[0].value || '').trim();
    const b = (ins[1].value || '').trim();
    if (a === '' && b === '') continue;
    if (a === '' || b === '') return { ranges: [], error: 'Completa la edad mínima y la máxima de cada rango, o quita el rango.' };
    ranges.push({ minAge: Number(a), maxAge: Number(b) });
  }
  return { ranges, error: null };
}
// Validación en el cliente (el servidor vuelve a validar todo).
function raceCatValidateRanges(ranges) {
  if (ranges.length > 10) return 'Máximo 10 categorías por distancia.';
  for (const r of ranges) {
    if (!Number.isInteger(r.minAge) || !Number.isInteger(r.maxAge) || r.minAge < 0 || r.maxAge > 99) return 'Las edades deben ser enteros entre 0 y 99.';
    if (r.minAge > r.maxAge) return 'La edad mínima no puede ser mayor que la máxima.';
  }
  const s = ranges.slice().sort((a, b) => a.minAge - b.minAge);
  for (let i = 1; i < s.length; i++) if (s[i].minAge <= s[i - 1].maxAge) return 'Las categorías no se pueden traslapar.';
  return null;
}
function raceCatRangesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  const key = r => r.slice().sort((x, y) => x.minAge - y.minAge).map(x => x.minAge + '-' + x.maxAge).join(',');
  return key(a) === key(b);
}
// Bloque "Modificar categorías" del formulario de crear carrera (una
// por cada hueco de distancia). Al abrirlo por primera vez se llena
// con las bandas fijas como punto de partida.
function raceCatCreateBlockHtml(i) {
  return '<div style="margin-top:6px"><label><input id="rcCatGeneral-' + i + '" type="checkbox" onchange="raceCatGeneralChanged(this,\'rcCat-' + i + '\',\'rcCatText-' + i + '\')"> Categoría general (varonil y femenil)</label> <button type="button" class="secondary" onclick="toggleRaceCatCreate(' + i + ')">Modificar categorías</button> <span class="muted" id="rcCatText-' + i + '">Categorías actuales: ' + FIXED_CATEGORY_RANGES_TEXT + '</span><div id="rcCat-' + i + '" class="hidden" style="margin-top:6px"><div id="rcCatRows-' + i + '"></div><button type="button" class="secondary" onclick="addRaceCatRow(\'rcCatRows-' + i + '\')">+ Agregar rango</button><p class="muted">Si no tocas nada, quedan las categorías de siempre. Con "Categoría general" no hay rangos de edad: todos compiten en General, divididos varonil y femenil. O puedes poner más o menos rangos (máximo 10, sin traslaparse).</p></div></div>';
}
function toggleRaceCatCreate(i) {
  const general = document.getElementById('rcCatGeneral-' + i);
  if (general && general.checked) return; // general: sin rangos que modificar
  const box = document.getElementById('rcCat-' + i);
  if (!box) return;
  const opening = box.classList.contains('hidden');
  box.classList.toggle('hidden');
  if (opening) {
    const rows = document.getElementById('rcCatRows-' + i);
    if (rows && !rows.children.length) DEFAULT_RACE_CATEGORIES.forEach(r => addRaceCatRow('rcCatRows-' + i, r[0], r[1]));
  }
}
function toggleRaceCatEdit(raceId, idx) {
  const general = document.getElementById('reCatGeneral-' + raceId + '-' + idx);
  if (general && general.checked) return; // general: sin rangos que modificar
  const box = document.getElementById('reCat-' + raceId + '-' + idx);
  if (box) box.classList.toggle('hidden');
}

// Cuenta regresiva de carrera próxima (2026-12-18, Orlan, estilo
// SudorTime): letrero "Evento próximo / Faltan X días" en la tarjeta y
// reloj grande al abrir la carrera. La hora de salida se toma de
// startTime si el servidor la manda, o de la descripción cuando el
// organizador la escribió ("Hora de salida: 08:30", como la CICE);
// sin hora conocida, cuenta al inicio del día del evento.
let raceCountdownTimer = null;
function raceStartInfo(r) {
  const m = String((r && r.eventDate) || '').slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  let hh = 0, mm = 0, hasTime = false;
  const raw = String((r && (r.startTime || r.start_time)) || '');
  const desc = String((r && r.description) || '') + ' ' + String((r && r.infoText) || '');
  const tm = raw.match(/(\d{1,2}):(\d{2})/) || desc.match(/hora de salida[^0-9]{0,12}(\d{1,2}):(\d{2})/i) || desc.match(/salida[^0-9]{0,20}(\d{1,2}):(\d{2})/i);
  if (tm) { hh = Math.min(23, Number(tm[1])); mm = Math.min(59, Number(tm[2])); hasTime = true; }
  const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh, mm, 0, 0);
  const now = new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  const calDays = Math.round((new Date(target.getFullYear(), target.getMonth(), target.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / dayMs);
  return { target, hasTime, calDays };
}
function raceCountdownBadgeHtml(r) {
  const info = raceStartInfo(r);
  if (!info) return '';
  if (info.calDays < 0 || (info.calDays === 0 && info.target.getTime() <= Date.now() - 3 * 60 * 60 * 1000)) return '<span class="badge race-soon">Evento finalizado</span> <span class="badge race-falta">Consulta tus resultados aquí</span>';
  const falta = info.calDays === 0 ? '¡Hoy es el evento!' : info.calDays === 1 ? 'Falta 1 día' : 'Faltan ' + info.calDays + ' días';
  return '<span class="badge race-soon">Evento próximo</span> <span class="badge race-falta">' + falta + '</span>';
}
function raceCountdownHtml(r) {
  const info = raceStartInfo(r);
  if (!info) return '';
  if (info.calDays < 0 || (info.calDays === 0 && info.target.getTime() <= Date.now() - 3 * 60 * 60 * 1000)) {
    return '<div class="race-countdown" id="raceCountdown"><p class="race-countdown-kicker">Evento finalizado</p><p class="race-countdown-today">Consulta tus resultados aquí</p><p><a class="primary" style="display:inline-block;text-decoration:none;padding:12px 20px;border-radius:10px" href="https://onlyclick.com.mx/?tiempos=1">Ver mis resultados y certificado</a></p></div>';
  }
  if (info.calDays === 0 && info.target.getTime() <= Date.now()) {
    return '<div class="race-countdown" id="raceCountdown"><p class="race-countdown-kicker">Evento en curso</p><p class="race-countdown-today">¡Hoy es el evento!</p><p><a class="primary" style="display:inline-block;text-decoration:none;padding:12px 20px;border-radius:10px" href="https://onlyclick.com.mx/?tiempos=1">Consulta tus resultados aquí</a></p></div>';
  }
  const falta = info.calDays === 0 ? '¡Hoy es el evento!' : info.calDays === 1 ? 'Falta 1 día' : 'Faltan ' + info.calDays + ' días';
  return '<div class="race-countdown" id="raceCountdown"><p class="race-countdown-kicker">Evento próximo · ' + falta + '</p>'
    + '<p class="race-countdown-title">' + (info.hasTime ? 'Falta para la salida' : 'Falta para el evento') + '</p>'
    + '<div class="race-countdown-grid">'
    + ['días', 'horas', 'minutos', 'segundos'].map((u, i) => '<div class="race-countdown-cell"><strong data-cd="' + i + '">--</strong><span>' + u + '</span></div>').join('')
    + '</div></div>';
}
function startRaceCountdown(r) {
  if (raceCountdownTimer) { clearInterval(raceCountdownTimer); raceCountdownTimer = null; }
  const info = raceStartInfo(r);
  const box = document.getElementById('raceCountdown');
  if (!info || !box || info.calDays < 0) return;
  const tick = () => {
    const el = document.getElementById('raceCountdown');
    if (!el) { clearInterval(raceCountdownTimer); raceCountdownTimer = null; return; }
    let diff = Math.max(0, info.target.getTime() - Date.now());
    const d = Math.floor(diff / 86400000); diff -= d * 86400000;
    const h = Math.floor(diff / 3600000); diff -= h * 3600000;
    const mi = Math.floor(diff / 60000); diff -= mi * 60000;
    const se = Math.floor(diff / 1000);
    [d, h, mi, se].forEach((v, i) => { const c = el.querySelector('[data-cd="' + i + '"]'); if (c) c.textContent = String(v).padStart(2, '0'); });
    if (info.target.getTime() <= Date.now()) { clearInterval(raceCountdownTimer); raceCountdownTimer = null; }
  };
  tick();
  raceCountdownTimer = setInterval(tick, 1000);
}
// Información del evento en cajitas (2026-12-18, Orlan, acomodo estilo
// SudorTime pero con la identidad verde de OnlyClick Carreras): fecha,
// lugar, salida y distancias en orden, cada una con etiqueta chica
// arriba y dato grande abajo. Solo se crea la cajita si el dato existe.
function raceEventInfoHtml(r) {
  const info = raceStartInfo(r);
  const boxes = [];
  if (r && r.eventDate) boxes.push(['Fecha', fmtFechaCorta(r.eventDate)]);
  if (r && String(r.location || '').trim()) boxes.push(['Lugar', String(r.location).trim()]);
  if (info && info.hasTime) {
    const h24 = info.target.getHours();
    const h12 = h24 % 12 || 12;
    const hora = String(h12).padStart(2, '0') + ':' + String(info.target.getMinutes()).padStart(2, '0') + ' ' + (h24 < 12 ? 'AM' : 'PM');
    boxes.push(['Salida', hora]);
  }
  const distancias = ((r && r.distances) || []).filter(d => d && String(d.label || '').trim());
  if (distancias.length) boxes.push(['Distancias', distancias.map(d => String(d.label).trim()).join(' · ')]);
  if (!boxes.length && !(r && r.description)) return '';
  return '<section class="race-info" aria-label="Información del evento">'
    + '<p class="race-info-kicker">Detalles</p><h4>Información del evento</h4>'
    + (boxes.length ? '<div class="race-info-grid">' + boxes.map(b => '<div class="race-info-box"><span>' + esc(b[0]) + '</span><strong>' + esc(b[1]) + '</strong></div>').join('') + '</div>' : '')
    + (r && r.description ? '<p class="race-info-desc">' + esc(r.description) + '</p>' : '')
    + '</section>';
}
function raceCard(r) {
  if (r && r.isVirtual) return virtualRaceCard(r);
  const minPrice = (r.distances || []).length ? Math.min(...r.distances.map(d => raceDistPrice(d))) : 0;
  return `<div class="event-card" data-race="${r.id}" role="button" tabindex="0">
    ${r.coverPath ? `<img class="event-cover" src="${raceCoverUrl(r.id, !!r.isHidden, r.coverPath)}" alt="" loading="lazy">` : ''}
    <div class="event-body">
      <strong>${esc(r.name)}</strong> <span class="badge official">${r.infoOnly ? 'Solo informativa' : 'Inscripciones'}</span> ${raceCountdownBadgeHtml(r)}
      <span class="muted">${esc(fmtFechaCorta(r.eventDate))} · ${esc(r.location)}</span>
      <span class="event-meta">${(r.distances || []).map(d => raceDistText(d)).join(' · ')}${!r.infoOnly && minPrice ? ' · desde $' + minPrice + ' MXN' : ''}</span>
      ${r.infoOnly ? `<span class="muted">${esc(r.infoText || 'Sin inscripción en línea.')}</span>` : `<span class="muted">${Number(r.confirmedCount || 0)} inscrito(s)${r.maxRunners ? ' · cupo ' + Number(r.maxRunners) : ''}</span>`}
      <span class="event-cta">${(function(){ const i = raceStartInfo(r); return i && (i.calDays < 0 || (i.calDays === 0 && i.target.getTime() <= Date.now() - 3 * 60 * 60 * 1000)) ? 'Consulta tus resultados aquí →' : (r.infoOnly ? 'Ver información →' : 'Inscribirme →'); })()}</span>
    </div></div>`;
}
function bindRaceCards() {
  document.querySelectorAll('[data-race]').forEach(b => {
    b.onclick = () => { showView('race'); loadRace(Number(b.dataset.race)); };
    b.onkeydown = (e) => { if (e.key === 'Enter') b.onclick(); };
  });
}
async function loadRace(raceId) {
  const box = $('#raceBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">Cargando carrera…</p>';
  let data;
  try { data = await api('/api/race-get?raceId=' + Number(raceId)); }
  catch (e) { box.innerHTML = '<p class="error">' + esc(e.message || 'No se pudo cargar la carrera.') + '</p>'; return; }
  const r = data.race;
  currentRace = r;
  const my = data.myRegistration;
  const distOpts = (r.distances || []).map(d => `<option value="${esc(d.label)}">${raceDistText(d)} MXN</option>`).join('');
  const sizeOpts = (r.shirtSizes || []).map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  const deadline = r.registrationDeadline ? '<p class="muted">Fecha límite de inscripción: ' + esc(fmtFechaCorta(r.registrationDeadline)) + '</p>' : '';
  const cupo = r.maxRunners ? '<p class="muted">Cupo: ' + Number(r.confirmedCount || 0) + ' / ' + Number(r.maxRunners) + ' inscritos</p>' : '<p class="muted">' + Number(r.confirmedCount || 0) + ' inscrito(s)</p>';
  let myHtml = '';
  if (my && my.status === 'completed') myHtml = `<div class="card" style="border:1px solid #d4af37"><p><strong>¡Ya estás inscrito!</strong></p><p>Tu dorsal es el <strong>${Number(my.bib)}</strong> · ${esc(my.distanceLabel)} · Categoría ${esc(my.category)}${my.shirtSize ? ' · Talla ' + esc(my.shirtSize) : ''}</p>${my.waiverAcceptedAt ? `<p class="muted">Deslinde firmado el ${esc(String(my.waiverAcceptedAt).slice(0, 10))} por ${esc(my.waiverName || '')}.</p>` : '<p class="muted">Esta inscripción no tiene deslinde firmado (se creó antes del deslinde digital).</p>'}<p><button class="secondary" onclick="showMyTicket(${Number(my.id)}, 'ticketBox')">Ver mi boleto QR</button></p>${my.resultsPublished && my.finishTimeMs != null ? `<p><button class="secondary" onclick="showCertificate(${Number(my.id)}, 'certBox')">Ver mi certificado</button> <span class="muted">Lugar ${Number(my.position)}°${my.positionScope === 'category' && my.category ? ' en ' + esc(my.category) : ''} · ${esc(my.finishTime || '')}</span></p><div id="certBox"></div>` : ''}</div>`;
  else if (my && my.status === 'pending') {
    if (my.waiverAccepted) {
      myHtml = `<div class="card"><p><strong>Tu inscripción está pendiente de pago.</strong></p><p class="muted">Deslinde firmado el ${esc(String(my.waiverAcceptedAt || '').slice(0, 10))} por ${esc(my.waiverName || '')}.</p><p>Pica "Pagar inscripción" para abrir tu link de Clip. Si ya pagaste, pica "Verificar pago".</p><p><button class="primary" onclick="window.open('${esc(my.paymentUrl || '')}', '_blank', 'noopener')">Pagar inscripción</button> <button class="secondary" onclick="verifyMyRegistration(${Number(r.id)})">Verificar pago</button></p><p class="muted reg-poll-status"></p></div>`;
    } else {
      // Inscripción creada antes del deslinde digital: para pagar hay
      // que firmar el deslinde primero (2026-12-08).
      myHtml = `<div class="card"><p><strong>Tu inscripción está pendiente de pago.</strong></p><p>Esta inscripción se creó antes del deslinde digital: para pagar tienes que firmar el deslinde primero.</p><div style="max-height:180px;overflow-y:auto;border:1px solid #4d4d57;border-radius:8px;padding:10px;font-size:14px;line-height:1.55">${WAIVER_HTML}</div><label class="sec-check" style="margin-top:10px"><input id="regWaiverCheckPending" type="checkbox"> <span>Acepto el deslinde de responsabilidad de esta carrera.</span></label><input id="regWaiverNamePending" placeholder="Nombre completo de quien firma el deslinde" value="${esc(me && me.name || '')}"><p><button class="primary" onclick="signMyWaiver(${Number(r.id)}, ${Number(my.id)})">Firmar deslinde</button></p><p class="muted" id="regWaiverStatus"></p></div>`;
    }
  }
  let formHtml = '';
  if (r.isHidden) {
    // Oculta/borrador (2026-12-27): solo dueño/organizador llegan aquí
    // por enlace directo; sin inscripciones hasta publicarla.
    formHtml = '<p><span class="badge warn">Oculta · borrador</span></p><p><strong>Esta carrera todavía no se publica.</strong></p><p class="muted">No sale en el calendario ni acepta inscripciones. Solo la ven OnlyClick y el organizador. Cuando esté lista, publícala desde Mis carreras.</p>';
  } else if (r.infoOnly) {
    // Carrera informativa (2026-12-12): sin inscripción en línea; el
    // texto de dónde inscribirse va bien visible.
    formHtml = `<p><span class="badge official">Solo informativa</span></p><p><strong>Información de la carrera</strong></p><p>${esc(r.infoText || 'Sin inscripción en línea.')}</p>`;
  } else if (!r.open) {
    formHtml = r.status === 'paused'
      ? '<p class="muted">Las inscripciones de esta carrera están en pausa por el momento. Vuelve a intentarlo más tarde.</p>'
      : '<p class="muted">Las inscripciones de esta carrera ya están cerradas.</p>';
  } else if (!me) {
    formHtml = '<p class="muted">Para inscribirte necesitas una cuenta de OnlyClick (es gratis). Tu carrera queda guardada: al crear tu cuenta o iniciar sesión regresas directo aquí a inscribirte.</p><div class="row"><button class="primary" onclick="goAuth(\'register\', { type: \'race\', raceId: ' + Number(r.id) + ' })">Crear cuenta</button><button class="secondary" onclick="goAuth(\'login\', { type: \'race\', raceId: ' + Number(r.id) + ' })">Iniciar sesión</button></div>';
  } else if (!(my && my.status === 'completed')) {
    formHtml = `<form id="regForm" onsubmit="submitRegistration(event)">
      <p class="muted">Inscríbete con tu cuenta (${esc(me.email)}). La comisión de Clip (4.06%) la pagas tú: el organizador recibe el precio íntegro.</p>
      <input id="regName" placeholder="Nombre completo" value="${esc(me.name || '')}" required>
      <label class="muted">Fecha de nacimiento</label>
      <input id="regBirth" type="date" required>
      <label class="muted">Género</label>
      <select id="regGender"><option value="M">Masculino</option><option value="F">Femenino</option></select>
      <label class="muted">Distancia</label>
      <select id="regDistance" onchange="updateRegTotal()">${distOpts}</select>
      ${(r.shirtSizes || []).length ? `<label class="muted">Talla de playera</label>
      <select id="regSize">${sizeOpts}</select>` : ''}
      <input id="regWhatsapp" placeholder="WhatsApp (10 dígitos)" required>
      <input id="regEmName" placeholder="Contacto de emergencia — nombre" required>
      <input id="regEmPhone" placeholder="Contacto de emergencia — teléfono" required>
      <label class="muted">Código de descuento (opcional)</label>
      <div style="display:flex;gap:6px"><input id="regCoupon" placeholder="Código (ej. EQUIPO10)"><button type="button" class="secondary" onclick="applyRegCoupon()">Aplicar</button></div>
      <p class="muted" id="regCouponStatus"></p>
      <div class="card" style="background:#101014">
        <p><strong>Deslinde de responsabilidad</strong></p>
        <div style="max-height:180px;overflow-y:auto;border:1px solid #4d4d57;border-radius:8px;padding:10px;font-size:14px;line-height:1.55">${WAIVER_HTML}</div>
        <label class="sec-check" style="margin-top:10px"><input id="regWaiverCheck" type="checkbox"> <span>Acepto el deslinde de responsabilidad de esta carrera y declaro que la información que di es verdadera.</span></label>
        <input id="regWaiverName" placeholder="Nombre completo de quien firma el deslinde" value="${esc(me.name || '')}" required>
      </div>
      <p id="regBreakdown" class="muted"></p>
      <button class="primary race-submit-fixed" type="submit" id="regSubmitBtn">Pagar inscripción</button>
      <p class="muted" id="regStatus"></p>
    </form>`;
  }
  // Eliminar carrera (2026-12-08, Orlan): solo la ve el organizador
  // dueño de la carrera o el dueño de la plataforma. Con inscripciones
  // pagadas el botón sale desactivado y dice por qué.
  const canDeleteRace = me && (me.isOwner || (me.role === 'organizer' && Number(r.organizerId) === me.id));
  const deleteRaceHtml = !canDeleteRace ? '' : (Number(r.confirmedCount || 0) > 0
    ? '<p><button type="button" disabled title="Tiene inscripciones pagadas: no se puede eliminar. Puedes pausarla o cerrarla.">Eliminar carrera</button> <span class="muted">Tiene inscripciones pagadas: no se puede eliminar.</span></p>'
    : `<p><button type="button" onclick="deleteRace(${Number(r.id)}, ${Number(r.confirmedCount || 0)})">Eliminar carrera</button></p>`);
  box.innerHTML = `<div class="card race-detail-card">
    ${r.coverPath ? `<img src="${raceCoverUrl(r.id, !!r.isHidden, r.coverPath)}" alt="" style="width:100%;max-height:220px;object-fit:cover;border-radius:8px">` : ''}
    <h3>${esc(r.name)}</h3>
    ${r.organizerName ? `<p class="muted">Organiza: ${esc(r.organizerName)}</p>` : ''}
    ${raceCountdownHtml(r)}
    ${raceEventInfoHtml(r)}
    ${r.infoOnly ? '' : deadline + cupo}
    ${(!r.infoOnly && (r.distances || []).length) ? `<p class="muted">Precios: ${(r.distances || []).map(d => raceDistText(d)).join(' · ')}</p>` : ''}
    ${(!r.infoOnly && (r.distances || []).length) ? `<p class="muted">${(r.distances || []).map(d => esc(d.label) + ' · ' + esc(raceDistCategoriesText(d))).join('<br>')}</p>` : ''}
    ${(!r.infoOnly && (r.shirtSizes || []).length) ? `<p class="muted">Tallas: ${(r.shirtSizes || []).join(', ')}</p>` : ''}
    ${deleteRaceHtml}
  </div>${myHtml}<div id="ticketBox"></div>${formHtml ? '<div class="card race-form-card">' + formHtml + '</div>' : ''}<div id="raceResultsBox"></div>`;
  regCoupon = null;
  updateRegTotal();
  startRaceCountdown(r);
  loadRaceResults(raceId);
}
function updateRegTotal() {
  const sel = $('#regDistance'), out = $('#regBreakdown');
  if (!sel || !out || !currentRace) return;
  const d = (currentRace.distances || []).find(x => String(x.label) === sel.value);
  if (!d) { out.textContent = ''; return; }
  let effPrice = raceDistPrice(d);
  if (regCoupon) effPrice = Math.round(effPrice * (1 - Number(regCoupon.discountPercent) / 100) * 100) / 100;
  const b = regGrossUp(effPrice);
  // Carrera gratis (2026-12-17): sin Clip, el botón confirma directo.
  const btn = $('#regSubmitBtn');
  if (b.total <= 0) {
    out.textContent = 'Inscripción gratuita: no pagas nada en línea.';
    if (btn) btn.textContent = 'Inscribirse';
    return;
  }
  if (btn) btn.textContent = 'Pagar $' + b.total.toFixed(2) + ' MXN';
  out.textContent = 'Inscripción $' + b.price.toFixed(2) + (regCoupon ? ' (cupón ' + regCoupon.code + ' −' + Number(regCoupon.discountPercent) + '%)' : '') + ' + comisión Clip $' + b.clipFee.toFixed(2) + ' = total con tarjeta $' + b.total.toFixed(2) + ' MXN · con Oxxo $' + (b.total + OXXO_SURCHARGE_MXN).toFixed(2) + ' MXN (incluye cargo de $5 por pago en Oxxo)' + (raceDistEarlyActive(d) ? ' · Pronto pago hasta el ' + fmtFechaCorta(d.earlyUntil) + ' (luego $' + Number(d.priceMxn || 0) + ')' : '');
}
// Cupón de inscripción (2026-12-09): se valida en el servidor; aquí
// solo se guarda para mostrar el total y mandarlo en el checkout.
async function applyRegCoupon() {
  const st = $('#regCouponStatus');
  const code = ($('#regCoupon') ? $('#regCoupon').value.trim() : '');
  if (!code) { if (st) st.textContent = 'Escribe tu código de descuento.'; return; }
  if (!currentRace) return;
  if (st) st.textContent = 'Revisando código…';
  try {
    const r = await api('/api/validate-race-coupon', { method: 'POST', body: JSON.stringify({ raceId: currentRace.id, code }) });
    regCoupon = { code: r.code, discountPercent: Number(r.discountPercent) };
    if (st) st.textContent = 'Código aplicado: ' + regCoupon.discountPercent + '% de descuento.';
    updateRegTotal();
  } catch (e) {
    regCoupon = null;
    if (st) st.textContent = e.message || 'Ese código no es válido.';
    updateRegTotal();
  }
}
async function submitRegistration(e) {
  e.preventDefault();
  const st = $('#regStatus');
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  // Deslinde (2026-12-08): sin aceptar la carta responsiva y sin el
  // nombre de quien firma, no se genera el link de pago.
  const waiverAccepted = !!($('#regWaiverCheck') && $('#regWaiverCheck').checked);
  const waiverName = ($('#regWaiverName') ? $('#regWaiverName').value.trim() : '');
  if (!waiverAccepted) {
    if (st) st.textContent = 'Para inscribirte tienes que aceptar el deslinde de responsabilidad.';
    if (btn) btn.disabled = false;
    return;
  }
  if (!waiverName) {
    if (st) st.textContent = 'Escribe el nombre completo de quien firma el deslinde.';
    if (btn) btn.disabled = false;
    return;
  }
  // Método de pago: tarjeta sin cargo u Oxxo +$5 (carrera gratis no
  // pregunta: no pasa por Clip).
  let paymentMethod = 'card';
  const distSel = currentRace && (currentRace.distances || []).find(x => String(x.label) === $('#regDistance').value);
  if (distSel) {
    let effPrice = raceDistPrice(distSel);
    if (regCoupon) effPrice = Math.round(effPrice * (1 - Number(regCoupon.discountPercent) / 100) * 100) / 100;
    const gross = regGrossUp(effPrice);
    if (gross.total > 0) {
      paymentMethod = await choosePaymentMethod(gross.total);
      if (!paymentMethod) { if (btn) btn.disabled = false; return; }
    }
  }
  if (st) st.textContent = 'Generando tu link de pago…';
  const body = {
    paymentMethod,
    raceId: currentRace.id,
    fullName: $('#regName').value.trim(),
    birthDate: $('#regBirth').value,
    gender: $('#regGender').value,
    distanceLabel: $('#regDistance').value,
    shirtSize: $('#regSize') ? $('#regSize').value : '',
    whatsapp: $('#regWhatsapp').value.trim(),
    emergencyName: $('#regEmName').value.trim(),
    emergencyPhone: $('#regEmPhone').value.trim(),
    couponCode: regCoupon ? regCoupon.code : '',
    waiverAccepted,
    waiverName,
  };
  try {
    const r = await api('/api/registration-checkout-create', { method: 'POST', body: JSON.stringify(body) });
    // Carrera gratis (2026-12-17): total $0 se confirma directo sin
    // Clip; el servidor devuelve confirmed + dorsal. Se recarga la
    // carrera para mostrar "¡Ya estás inscrito!" con su QR.
    if (r.confirmed) {
      if (st) st.textContent = '¡Inscripción confirmada! Tu dorsal es el ' + Number(r.bib) + '.';
      loadRace(currentRace.id);
      return;
    }
    if (st) st.textContent = 'Abriendo Clip para pagar $' + Number(r.total).toFixed(2) + ' MXN…';
    window.open(r.checkoutUrl, '_blank', 'noopener');
  } catch (err) {
    if (st) st.textContent = err.message || 'No se pudo generar el link de pago.';
    if (btn) btn.disabled = false;
  }
}
// Firma del deslinde en una inscripción PENDIENTE creada antes del
// deslinde digital (2026-12-08): sin firmar, no se puede pagar.
async function signMyWaiver(raceId, registrationId) {
  const st = $('#regWaiverStatus');
  const checked = !!($('#regWaiverCheckPending') && $('#regWaiverCheckPending').checked);
  const name = ($('#regWaiverNamePending') ? $('#regWaiverNamePending').value.trim() : '');
  if (!checked) { if (st) st.textContent = 'Marca la casilla para aceptar el deslinde.'; return; }
  if (!name) { if (st) st.textContent = 'Escribe el nombre completo de quien firma el deslinde.'; return; }
  if (st) st.textContent = 'Firmando el deslinde…';
  try {
    await api('/api/registration-waiver', { method: 'POST', body: JSON.stringify({ registrationId, waiverName: name }) });
    loadRace(raceId);
  } catch (err) { if (st) st.textContent = err.message || 'No se pudo firmar el deslinde.'; }
}
// Reintento automático de confirmación de pago de inscripción (2026-11-29):
// Clip tarda minutos en reportar el pago; si se pregunta demasiado pronto
// dice pendiente aunque el atleta ya pagó. La app revisa sola cada 60 s,
// máximo 10 intentos (~10 min), y avisa cuando se confirma. Un solo
// temporizador a nivel de módulo: se limpia antes de arrancar uno nuevo y
// cuando se confirma, se cancela o se vence.
const REG_POLL_INTERVAL_MS = 60000;
const REG_POLL_MAX_ATTEMPTS = 10;
let regPollTimer = null;
function stopRegPoll() { if (regPollTimer != null) { clearTimeout(regPollTimer); regPollTimer = null; } }
function regPollStatusEl() {
  // Línea de estado visible en la página de la carrera (tarjeta de
  // inscripción pendiente) o en el formulario; null si no está visible.
  return document.querySelector('#raceBox .reg-poll-status') || document.querySelector('#regStatus');
}
function setRegPollStatus(text) { const el = regPollStatusEl(); if (el) el.textContent = text; }
function startRegPoll(raceId) {
  // La revisión inmediata ya se hizo antes de llamar aquí; el primer
  // reintento va dentro de 60 s.
  stopRegPoll();
  regPollTimer = setTimeout(() => { pollRegistrationStatus(raceId, REG_POLL_MAX_ATTEMPTS); }, REG_POLL_INTERVAL_MS);
}
async function pollRegistrationStatus(raceId, attemptsLeft) {
  stopRegPoll();
  let s = null;
  try {
    s = await api('/api/registration-checkout-status', { method: 'POST', body: JSON.stringify({ raceId }) });
  } catch (_) { s = null; }
  if (s && s.paid) {
    stopRegPoll();
    alert('¡Inscripción confirmada! Tu dorsal es el ' + s.bib + '.');
    await loadRace(raceId);
    return;
  }
  if (s && (s.status === 'cancelled' || s.status === 'expired')) {
    stopRegPoll();
    alert('El pago no se completó (cancelado o vencido). Puedes intentarlo de nuevo.');
    await loadRace(raceId);
    return;
  }
  if (attemptsLeft > 1) {
    setRegPollStatus('Tu pago está en proceso, revisando…');
    regPollTimer = setTimeout(() => { pollRegistrationStatus(raceId, attemptsLeft - 1); }, REG_POLL_INTERVAL_MS);
  } else {
    stopRegPoll();
    await loadRace(raceId);
    setRegPollStatus('Sigue sin confirmarse, vuelve a intentarlo más tarde.');
  }
}
async function verifyMyRegistration(raceId) {
  try {
    const s = await api('/api/registration-checkout-status', { method: 'POST', body: JSON.stringify({ raceId }) });
    if (s.paid) {
      stopRegPoll();
      alert('¡Inscripción confirmada! Tu dorsal es el ' + s.bib + '.');
      await loadRace(raceId);
    } else if (s.status === 'cancelled' || s.status === 'expired') {
      stopRegPoll();
      alert('El pago no se completó (cancelado o vencido). Puedes intentarlo de nuevo.');
      await loadRace(raceId);
    } else {
      setRegPollStatus('Tu pago está en proceso, revisando…');
      startRegPoll(raceId);
    }
  } catch (e) { alert(e.message); }
}

// ---- Mis inscripciones + boleto QR (2026-12-09) ----
// La lista vive en Mi cuenta: inscripciones en línea y manuales
// ligadas por correo. El boleto QR solo aparece cuando la inscripción
// está confirmada.
async function loadMyRegistrations() {
  const box = $('#myRegsBox');
  if (!box || !me) return;
  box.innerHTML = '<p class="muted">Cargando tus inscripciones…</p>';
  let data;
  try { data = await api('/api/my-registrations'); }
  catch (e) { box.innerHTML = '<p class="error">' + esc(e.message || 'No se pudieron cargar tus inscripciones.') + '</p>'; return; }
  const regs = data.registrations || [];
  if (!regs.length) { box.innerHTML = '<p class="muted">Todavía no tienes inscripciones. Busca tu carrera en el Calendario.</p>'; return; }
  box.innerHTML = regs.map(r => `<div class="sec-subcard">
    <p><strong>${esc(r.raceName || '')}</strong> · ${esc(fmtFechaCorta(r.raceDate || ''))} · ${esc(r.raceLocation || '')}</p>
    <p class="muted">${esc(r.distanceLabel)} · Categoría ${esc(r.category)}${r.shirtSize ? ' · Talla ' + esc(r.shirtSize) : ''}${r.bib != null ? ' · Dorsal ' + Number(r.bib) : ''} · ${r.status === 'completed' ? '<span class="ok">Confirmada</span>' : 'Pendiente de pago'}</p>
    ${r.status === 'completed' ? `<button type="button" class="secondary" onclick="showMyTicket(${Number(r.id)}, 'myTicketBox')">Ver mi boleto QR</button>${r.resultsPublished && r.finishTimeMs != null ? ` <button type="button" class="secondary" onclick="showCertificate(${Number(r.id)}, 'myCertBox')">Ver mi certificado</button>` : ''}` : `<button type="button" class="primary" onclick="showView('race'); loadRace(${Number(r.raceId)})">Pagar inscripción</button>`}
  </div>`).join('');
  box.innerHTML += '<div id="myCertBox"></div>';
}
// Boleto QR grande: el QR lo genera el servidor; aquí solo se muestra.
// boxId es el contenedor donde se pinta (Mi cuenta o la página de la
// carrera o el panel del organizador).
async function showMyTicket(registrationId, boxId) {
  const box = document.getElementById(boxId || 'ticketBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">Cargando tu boleto…</p>';
  let t;
  try { t = await api('/api/registration-ticket?registrationId=' + Number(registrationId)); }
  catch (e) { box.innerHTML = '<p class="error">' + esc(e.message || 'No se pudo cargar el boleto.') + '</p>'; return; }
  box.innerHTML = `<div class="card" style="text-align:center;border:1px solid #d4af37">
    <p><strong>Tu boleto</strong> · ${esc(t.raceName)} · ${esc(fmtFechaCorta(t.raceDate || ''))}</p>
    <p>${esc(t.fullName)} · ${esc(t.distanceLabel)} · Dorsal <strong>${Number(t.bib)}</strong></p>
    <div style="max-width:260px;margin:0 auto">${t.qrSvg}</div>
    <p class="muted">Código: <strong>${esc(t.code)}</strong> · Muéstralo en la entrega de kits (o di tu código o tu dorsal).</p>
  </div>`;
}

// ---- Resultados y certificados (2026-12-09) ----
function fmtFinishTime(ms) {
  const total = Math.floor(Number(ms || 0) / 1000);
  if (!Number.isFinite(total) || total <= 0) return '';
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const p2 = n => String(n).padStart(2, '0');
  return p2(h) + ':' + p2(m) + ':' + p2(s);
}
// Tabla pública de resultados de la carrera (solo cuando el organizador
// los publica). Agrupada por distancia, ordenada por tiempo.
function resultsTableHtml(results) {
  const groups = {};
  const order = [];
  for (const r of (results || [])) {
    if (!groups[r.distanceLabel]) { groups[r.distanceLabel] = []; order.push(r.distanceLabel); }
    groups[r.distanceLabel].push(r);
  }
  return order.map(label => `<h4>${esc(label)}</h4><div style="overflow-x:auto"><table class="reg-table"><thead><tr><th>Lugar</th><th>Nombre</th><th>Dorsal</th><th>Categoría</th><th>Tiempo</th></tr></thead><tbody>${groups[label].map(r => `<tr><td><strong>${Number(r.position)}</strong></td><td>${esc(r.fullName)}</td><td>${r.bib != null ? Number(r.bib) : '—'}</td><td>${esc(r.category || '')}</td><td><strong>${esc(r.finishTime)}</strong></td></tr>`).join('')}</tbody></table></div>`).join('');
}
async function loadRaceResults(raceId) {
  const box = $('#raceResultsBox');
  if (!box) return;
  let data;
  try { data = await api('/api/race-results?raceId=' + Number(raceId)); }
  catch (_) { return; }
  if (!data.published || !(data.results || []).length) { box.innerHTML = ''; return; }
  box.innerHTML = `<div class="card"><h3>Resultados</h3>${resultsTableHtml(data.results)}</div>`;
}
// Certificado: se dibuja en el navegador (canvas → PNG), sin librerías
// del servidor. El botón de descarga guarda la imagen en el teléfono.
function drawCertificate(canvas, c) {
  const x = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  x.fillStyle = '#fffdf5'; x.fillRect(0, 0, W, H);
  x.save(); x.globalAlpha = 0.07; x.fillStyle = '#14532d'; x.textAlign = 'center'; x.font = 'bold 120px Arial, sans-serif';
  [[300, 250], [900, 250], [600, 500], [300, 750], [900, 750]].forEach(p => { x.save(); x.translate(p[0], p[1]); x.rotate(-0.35); x.fillText('ONLY CLICK', 0, 0); x.restore(); });
  x.restore();
  x.strokeStyle = '#b8860b'; x.lineWidth = 6; x.strokeRect(18, 18, W - 36, H - 36);
  x.strokeStyle = '#14532d'; x.lineWidth = 2; x.strokeRect(34, 34, W - 68, H - 68);
  x.fillStyle = '#14532d'; x.textAlign = 'center';
  x.font = 'bold 44px Arial, sans-serif'; x.fillText('ONLYCLICK', W / 2, 110);
  x.fillStyle = '#b8860b'; x.font = 'bold 30px Georgia, serif'; x.fillText('CERTIFICADO DE FINALIZACIÓN', W / 2, 175);
  x.fillStyle = '#333'; x.font = '22px Georgia, serif'; x.fillText('Se otorga a', W / 2, 235);
  x.fillStyle = '#111'; x.font = 'bold 52px Georgia, serif'; x.fillText(c.fullName, W / 2, 305);
  x.fillStyle = '#333'; x.font = '24px Georgia, serif'; x.fillText('por completar la carrera', W / 2, 360);
  x.fillStyle = '#14532d'; x.font = 'bold 34px Georgia, serif'; x.fillText(c.raceName, W / 2, 415);
  x.fillStyle = '#333'; x.font = '26px Arial, sans-serif';
  x.fillText('Distancia: ' + c.distanceLabel + (c.category ? '  ·  Categoría: ' + c.category : ''), W / 2, 480);
  x.fillText('Tiempo: ' + c.finishTime + '  ·  Lugar: ' + c.position + '° en ' + c.distanceLabel + ((c.positionScope === 'category' && c.category) ? ' · ' + c.category : ''), W / 2, 530);
  x.fillStyle = '#666'; x.font = '22px Arial, sans-serif';
  const loc = String(c.raceLocation || '');
  if (loc.length > 55) { const cut = loc.lastIndexOf(' ', 55); x.fillText(loc.slice(0, cut > 0 ? cut : 55), W / 2, 590); x.fillText(loc.slice((cut > 0 ? cut : 55) + 1) + ' · ' + fmtFechaCorta(c.raceDate || ''), W / 2, 622); }
  else x.fillText((loc ? loc + ' · ' : '') + fmtFechaCorta(c.raceDate || ''), W / 2, 600);
  x.fillStyle = '#999'; x.font = '18px Arial, sans-serif'; x.fillText('onlyclick.com.mx', W / 2, H - 60);
}
async function showCertificate(registrationId, boxId) {
  const box = document.getElementById(boxId || 'certBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">Cargando tu certificado…</p>';
  let c;
  try { c = await api('/api/registration-certificate?registrationId=' + Number(registrationId)); }
  catch (e) { box.innerHTML = '<p class="error">' + esc(e.message || 'No se pudo cargar el certificado.') + '</p>'; return; }
  box.innerHTML = `<div class="card" style="text-align:center;border:1px solid #d4af37">
    <p><strong>Tu certificado</strong> · ${esc(c.raceName)} · ${esc(fmtFechaCorta(c.raceDate || ''))}</p>
    <p>${esc(c.fullName)} · ${esc(c.distanceLabel)} · Lugar <strong>${Number(c.position)}°</strong>${c.positionScope === 'category' && c.category ? ' en ' + esc(c.category) : ''} · Tiempo <strong>${esc(c.finishTime)}</strong></p>
    <canvas id="certCanvas-${Number(registrationId)}" width="1200" height="850" style="width:100%;max-width:600px;border-radius:8px"></canvas>
    <p><button type="button" class="primary" onclick="downloadCertificate(${Number(registrationId)}, ${c.bib != null ? Number(c.bib) : 0})">Descargar certificado (PNG)</button></p>
  </div>`;
  const canvas = document.getElementById('certCanvas-' + Number(registrationId));
  if (canvas) drawCertificate(canvas, c);
}
function downloadCertificate(registrationId, bib) {
  const canvas = document.getElementById('certCanvas-' + Number(registrationId));
  if (!canvas) return;
  canvas.toBlob(blob => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'certificado-dorsal-' + Number(bib) + '.png';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, 'image/png');
}

// Cronometraje con QR en la carrera del organizador (2026-12-11):
// casilla al crear/editar; queda pendiente de presupuesto y Orlan
// cotiza por WhatsApp. Solo Orlan lo activa.
function racePhotoBoxHtml(r) {
  if (r.photoStatus === 'pendiente') return '<div class="sec-subcard" style="margin-top:10px"><p><strong>⏳ Cobertura de fotos gratis para corredores: pendiente.</strong></p><p class="muted">Paquete hasta 1,000 fotos con descargas gratis para los corredores por $2,000 MXN. ' + (ownerRaceMode() ? 'Es tu carrera: actívala abajo, en la sección Cobertura de fotos de tu panel.' : 'Nos pondremos en contacto contigo por WhatsApp para confirmar el paquete.') + '</p></div>';
  if (r.photoStatus === 'activo') return '<div class="sec-subcard" style="margin-top:10px"><p><strong>✅ Cobertura de fotos gratis para corredores: activada.</strong></p><p class="muted">Paquete hasta 1,000 fotos con descargas gratis para los corredores por $2,000 MXN. OnlyClick cubre el evento; los corredores buscan sus fotos por dorsal o con una selfie.</p></div>';
  return '';
}
function raceTimingBoxHtml(r) {
  if (r.timingStatus === 'pendiente') return '<div class="sec-subcard" style="margin-top:10px"><p><strong>⏳ Cronometraje con QR: pendiente de presupuesto.</strong></p><p class="muted">' + (ownerRaceMode() ? 'Es tu carrera: actívalo abajo, en la sección Cronometraje QR de tu panel.' : 'Nos pondremos en contacto contigo por WhatsApp para cotizarlo, según dónde sea la carrera y cuántos corredores esperas.') + '</p></div>';
  if (r.timingStatus === 'activo') return '<div class="sec-subcard" style="margin-top:10px"><p><strong>✅ Cronometraje con QR: activado.</strong></p><p class="muted">OnlyClick se encarga de los tiempos el día del evento.</p></div>';
  return '';
}

// ---- Panel organizador ----
// Crear carrera + lista de carreras con inscritos, totales, CSV y
// "Solicitar pago" (a pedido: Orlan transfiere a tu CLABE y marca pagado).
async function loadOrganizer(onlyRender, boxSel) {
  if (boxSel) orgBoxSel = boxSel;
  const box = $(orgBoxSel);
  if (!box) return;
  // El dueño también crea/gestiona sus carreras (2026-12-12).
  if (!me || (me.role !== 'organizer' && !me.isOwner)) return;
  if (me.role === 'organizer' && !me.isOwner && me.approved === false) {
    box.innerHTML = '<p class="error">Tu cuenta de organizador está pendiente de aprobación por OnlyClick. Cuando Orlan la apruebe podrás crear carreras.</p>';
    return;
  }
  // onlyRender: re-renderiza con los datos ya cargados (cambio de pestaña)
  // sin volver a pedirlos al servidor ni perder lo que ya se veía.
  let races = orgRaces, payouts = orgPayouts;
  if (!onlyRender) {
    box.innerHTML = '<p class="muted">Cargando tu panel…</p>';
    try {
      const [rr, pp, oo] = await Promise.all([
        api('/api/organizer-races', { timeoutMs: 25000 }).catch(() => ({ races: [] })),
        api('/api/organizer-payouts', { timeoutMs: 25000 }).catch(() => ({ payouts: [] })),
        // Selector de organizador (2026-12-27): solo el dueño crea/edita
        // carreras en nombre de un organizador aprobado.
        me.isOwner ? api('/api/list-organizers', { timeoutMs: 25000 }).catch(() => ({ organizers: [] })) : Promise.resolve({ organizers: [] }),
      ]);
      races = rr.races || []; payouts = pp.payouts || [];
      orgOrganizers = (oo.organizers || []).filter(o => o.approved !== false);
      orgRaces = races; orgPayouts = payouts;
    } catch (_) {}
  }
  box.innerHTML = `
  <div class="sec-actions" style="margin-bottom:10px">
    <button type="button" class="${orgTab === 'mis-eventos' ? 'primary' : ''}" onclick="setOrgTab('mis-eventos')">Mis carreras</button>
    <button type="button" class="${orgTab === 'crear' ? 'primary' : ''}" onclick="setOrgTab('crear')">Crear carrera</button>
  </div>
  ${orgTab === 'crear' ? `<div class="sec-card">
    <h3 class="sec-title">Crear carrera</h3>
    <form id="raceCreateForm" onsubmit="submitRaceCreate(event)">
      ${me.isOwner ? `<label class="muted">¿De quién es esta carrera?</label>
      <select id="rcOrganizer">
        <option value="">Mía (OnlyClick)</option>
        ${orgOrganizers.map(o => `<option value="${Number(o.id)}">${esc(o.name || o.email)}${o.email ? ' · ' + esc(o.email) : ''}</option>`).join('')}
      </select>
      <p class="muted">Si eliges un organizador, la carrera queda en su cuenta y él la administra desde ahí.</p>` : ''}
      <input id="rcName" placeholder="Nombre de la carrera" required>
      <label class="muted">Fecha de la carrera</label>
      <input id="rcDate" type="date" required>
      <input id="rcLocation" placeholder="Lugar (ej. Ensenada, B.C.)" required>
      <textarea id="rcDesc" placeholder="Descripción (opcional)" rows="2"></textarea>
      <p class="muted">Distancias con su precio (llena las que necesites):</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        <input id="rcD1L" placeholder="Distancia 1 (ej. 5K)" value="5K"><input id="rcD1P" type="number" min="1" max="5000" placeholder="Precio $ MXN" value="350">
        <input id="rcD2L" placeholder="Distancia 2 (ej. 10K)" value="10K"><input id="rcD2P" type="number" min="1" max="5000" placeholder="Precio $ MXN" value="400">
        <input id="rcD3L" placeholder="Distancia 3 (opcional)"><input id="rcD3P" type="number" min="1" max="5000" placeholder="Precio $ MXN">
        <input id="rcD4L" placeholder="Distancia 4 (opcional)"><input id="rcD4P" type="number" min="1" max="5000" placeholder="Precio $ MXN">
      </div>
      <p class="muted">Pronto pago (opcional): precio con descuento y fecha límite por distancia. Llena los dos campos o ninguno; vacío = precio normal.</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        <input id="rcD1E" type="number" min="1" max="5000" placeholder="Pronto pago dist. 1 ($ MXN)"><input id="rcD1U" type="date" title="Hasta cuándo vale el pronto pago de la distancia 1">
        <input id="rcD2E" type="number" min="1" max="5000" placeholder="Pronto pago dist. 2 ($ MXN)"><input id="rcD2U" type="date" title="Hasta cuándo vale el pronto pago de la distancia 2">
        <input id="rcD3E" type="number" min="1" max="5000" placeholder="Pronto pago dist. 3 ($ MXN)"><input id="rcD3U" type="date" title="Hasta cuándo vale el pronto pago de la distancia 3">
        <input id="rcD4E" type="number" min="1" max="5000" placeholder="Pronto pago dist. 4 ($ MXN)"><input id="rcD4U" type="date" title="Hasta cuándo vale el pronto pago de la distancia 4">
      </div>
      <p class="muted">Categorías por distancia (opcional: toca "Modificar categorías" en la distancia que quieras cambiar; si no tocas nada, quedan las de siempre).</p>
      ${[1, 2, 3, 4].map(i => raceCatCreateBlockHtml(i)).join('')}
      <label><input id="rcShirt" type="checkbox" checked onchange="document.getElementById('rcSizesWrap').classList.toggle('hidden', !this.checked); if(!this.checked) document.getElementById('rcSizes').value=''; else if(!document.getElementById('rcSizes').value) document.getElementById('rcSizes').value='CH, M, G, XG';"> ¿Incluye playera?</label>
      <p class="muted">Si lo apagas, la inscripción no pide talla.</p>
      <div id="rcSizesWrap">
        <label class="muted">Tallas de playera, separadas por coma</label>
        <input id="rcSizes" placeholder="CH, M, G, XG" value="CH, M, G, XG">
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        <input id="rcMax" type="number" min="1" max="100000" placeholder="Cupo máximo (opcional)">
        <input id="rcStartBib" type="number" min="1" max="99999" placeholder="Dorsal inicial" value="1">
      </div>
      <label class="muted">Fecha límite de inscripción (opcional)</label>
      <input id="rcDeadline" type="date">
      <label class="muted">Portada de la carrera (opcional)</label>
      <input id="rcCover" type="file" accept="image/*">
      <label><input id="rcInfoOnly" type="checkbox" onchange="document.getElementById('rcInfoTextWrap').classList.toggle('hidden', !this.checked)"> Solo informativa (sin inscripción en línea)</label>
      <p class="muted">Sale en el calendario con su información, pero nadie se inscribe ni paga en línea: la inscripción es presencial (ej. con donativo). Las distancias pueden ir sin precio.</p>
      <div id="rcInfoTextWrap" class="hidden">
        <label class="muted">Dónde inscribirse / información</label>
        <textarea id="rcInfoText" rows="3" placeholder="Ej. Inscripciones en oficinas CICE y Calicopy. Participa con tu donativo: Kilo, Lata o Litro. Más información al 646 136 5550."></textarea>
      </div>
      <label><input id="rcHidden" type="checkbox"> Oculta por ahora (borrador, no se ve en el calendario)</label>
      <p class="muted">Oculta: no sale en el calendario ni acepta inscripciones. Solo la ven ${me.isOwner ? 'tú y el organizador' : 'tú y OnlyClick'} en el panel, para revisarla antes de publicarla. Se publica después desde Mis carreras.</p>
      <label><input id="rcOnsite" type="checkbox" onchange="document.getElementById('rcFeeZone').classList.toggle('hidden', !this.checked)"> Venta en sitio el día de la carrera</label>
      <p class="muted">Si la prendes, en tu panel aparece el modo "Venta en sitio" para vender inscripciones en la mesa de registro (efectivo o tarjeta). Puedes prenderla o apagarla cuando quieras en Editar.</p>
      <p class="muted">Requisitos: se necesita señal e internet en el lugar del evento para vender en vivo. Costo del servicio (nos trasladamos al evento): $800 MXN dentro de la ciudad, $1,500 MXN fuera de la ciudad dentro del estado.</p>
      <div id="rcFeeZone" class="hidden">
        <p class="muted">Zona para la cuota (la eliges tú):</p>
        <label><input type="radio" name="rcFeeZone" value="city"> Dentro de la ciudad — $800 MXN</label><br>
        <label><input type="radio" name="rcFeeZone" value="out_of_city"> Fuera de la ciudad, dentro del estado — $1,500 MXN</label>
      </div>
      <label><input id="rcTiming" type="checkbox"> Cronometraje con QR</label>
      <p class="muted">Si lo marcas, tu solicitud queda pendiente de presupuesto: nos pondremos en contacto contigo por WhatsApp para cotizarlo, según dónde sea la carrera y cuántos corredores esperas. Si aceptas el presupuesto, lo activamos en tu carrera.</p>
      <label><input id="rcPhoto" type="checkbox"> Cobertura de fotos gratis para corredores</label>
      <p class="muted">Paquete hasta 1,000 fotos con descargas gratis para los corredores por $2,000 MXN. OnlyClick cubre tu evento y los corredores buscan sus fotos por dorsal o con una selfie. Si lo marcas, tu solicitud queda pendiente y nos pondremos en contacto contigo por WhatsApp para confirmar el paquete.</p>
      <button class="primary" type="submit">Crear carrera</button>
      <p class="muted" id="rcStatus"></p>
    </form>
  </div>` : ''}
  ${orgTab === 'mis-eventos' ? `${ownerRaceMode() ? '' : `<div class="sec-card">
    <h3 class="sec-title">Tus datos de pago (para que OnlyClick te pague)</h3>
    <p class="muted">Orlan te transfiere ahí cuando pidas tu pago. Solo tú y Orlan los ven.</p>
    <input id="orgBank" placeholder="Banco" value="${esc(me.payoutBank || '')}">
    <input id="orgHolder" placeholder="Titular de la cuenta" value="${esc(me.payoutHolder || '')}">
    <input id="orgClabe" placeholder="CLABE de 18 dígitos" value="${esc(me.payoutClabe || '')}" maxlength="18" inputmode="numeric">
    <button class="secondary" onclick="saveOrgClabe()">Guardar datos de pago</button>
    <p class="muted" id="orgClabeStatus"></p>
  </div>`}
  <div class="sec-card">
    <h3 class="sec-title">Mis carreras</h3>
    ${races.length ? races.map(r => `<div class="sec-subcard">
      ${r.coverPath ? `<img src="${raceCoverUrl(r.id, !!r.isHidden, r.coverPath)}" alt="" style="width:100%;max-height:120px;object-fit:cover;border-radius:8px">` : ''}
      <p><strong>${esc(r.name)}</strong> · ${esc(fmtFechaCorta(r.eventDate))} · ${esc(r.location)} · ${r.isHidden ? '<span class="badge warn">Oculta · borrador</span>' : r.infoOnly ? '<span class="badge official">Solo informativa</span>' : r.status === 'open' ? '<span class="ok">Inscripciones abiertas</span>' : r.status === 'paused' ? '<span class="badge warn">En pausa</span>' : '<span class="error">Cerrada</span>'}${me.isOwner && r.organizerName ? ' · <span class="muted">Organiza: ' + esc(r.organizerName) + '</span>' : ''}</p>
      ${r.isHidden ? '<p class="muted">Oculta: no se ve en el calendario ni acepta inscripciones todavía.</p>' : ''}
      <p class="muted">${Number(r.confirmed || 0)} inscrito(s) · Cobrado bruto ${fmtMxn(r.grossCollected)} · Clip ${fmtMxn(r.clipFees)} · Neto ${fmtMxn(r.net)} · Pendiente por cobrar ${fmtMxn(r.pendingPayout)}</p>
      ${r.onsiteSale ? onsiteFeeBoxHtml(r.onsiteFeePayment, r.id) : ''}
      ${raceTimingBoxHtml(r)}
      ${racePhotoBoxHtml(r)}
      <div class="sec-actions">
        <button type="button" onclick="loadRaceRegs(${Number(r.id)})">Ver inscritos</button>
        <button type="button" onclick="showView('race'); loadRace(${Number(r.id)})">Ver página pública</button>
        <button type="button" onclick="shareRace(${Number(r.id)})">Compartir link</button>
        <button type="button" onclick="toggleRaceEdit(${Number(r.id)})">Editar</button>
        ${r.isHidden ? `<button type="button" class="primary" onclick="setRaceHidden(${Number(r.id)}, false)">Publicar carrera</button>` : `<button type="button" onclick="setRaceHidden(${Number(r.id)}, true)">Ocultar carrera</button>`}
        <button type="button" onclick="document.getElementById('rcCoverFile-${Number(r.id)}').click()">Cambiar portada</button>
        ${Number(r.confirmed || 0) > 0 ? `<button type="button" disabled title="Tiene inscripciones pagadas: no se puede eliminar. Puedes pausarla o cerrarla.">Eliminar carrera</button>` : `<button type="button" onclick="deleteRace(${Number(r.id)}, ${Number(r.confirmed || 0)})">Eliminar carrera</button>`}
        ${!ownerRaceMode() && r.pendingPayout > 0 ? `<button type="button" class="primary" onclick="requestOrgPayout(${Number(r.id)}, this)">Solicitar pago (${fmtMxn(r.pendingPayout)})</button>` : ''}
      </div>
      ${Number(r.confirmed || 0) > 0 ? '<p class="muted">Tiene inscripciones pagadas: no se puede eliminar. Puedes pausarla o cerrarla.</p>' : ''}
      <input type="file" id="rcCoverFile-${Number(r.id)}" accept="image/*" style="display:none" onchange="uploadRaceCoverFile(${Number(r.id)}, this)">
      <p class="muted" id="rcCoverStatus-${Number(r.id)}"></p>
      <div id="raceEdit-${Number(r.id)}" class="hidden" style="margin-top:8px">
        ${me.isOwner ? `<label class="muted">Organizador de esta carrera</label>
        <select id="reOrganizer-${Number(r.id)}">
          <option value="${Number(me.id)}"${Number(r.organizerId) === Number(me.id) ? ' selected' : ''}>Mía (OnlyClick)</option>
          ${orgOrganizers.map(o => `<option value="${Number(o.id)}"${Number(r.organizerId) === Number(o.id) ? ' selected' : ''}>${esc(o.name || o.email)}${o.email ? ' · ' + esc(o.email) : ''}</option>`).join('')}
        </select>
        <p class="muted">La carrera queda en la cuenta del organizador elegido y él la administra desde ahí.</p>` : ''}
        <label><input id="reHidden-${Number(r.id)}" type="checkbox"${r.isHidden ? ' checked' : ''}> Oculta (borrador, no se ve en el calendario)</label>
        <p class="muted">Oculta: no sale en el calendario ni acepta inscripciones. Desmárcala y guarda para publicarla.</p>
        <label class="muted">Descripción</label>
        <textarea id="reDesc-${Number(r.id)}" rows="2">${esc(r.description || '')}</textarea>
        <label class="muted">Fecha límite de inscripción (opcional)</label>
        <input id="reDeadline-${Number(r.id)}" type="date" value="${esc(r.registrationDeadline || '')}">
        <label><input id="reShirt-${Number(r.id)}" type="checkbox"${(r.shirtSizes || []).length ? ' checked' : ''} onchange="document.getElementById('reSizesWrap-${Number(r.id)}').classList.toggle('hidden', !this.checked); if(!this.checked) document.getElementById('reSizes-${Number(r.id)}').value=''; else if(!document.getElementById('reSizes-${Number(r.id)}').value) document.getElementById('reSizes-${Number(r.id)}').value='CH, M, G, XG';"> ¿Incluye playera?</label>
        <p class="muted">Si lo apagas, la inscripción no pide talla.</p>
        <div id="reSizesWrap-${Number(r.id)}" class="${(r.shirtSizes || []).length ? '' : 'hidden'}">
          <label class="muted">Tallas de playera, separadas por coma</label>
          <input id="reSizes-${Number(r.id)}" value="${esc((r.shirtSizes || []).join(', '))}" placeholder="CH, M, G, XG">
        </div>
        <label class="muted">Cupo máximo (vacío = sin límite)</label>
        <input id="reMax-${Number(r.id)}" type="number" min="1" max="100000" value="${r.maxRunners != null ? Number(r.maxRunners) : ''}">
        <label class="muted">Inscripciones</label>
        <select id="reStatus-${Number(r.id)}">
          <option value="open"${r.status === 'open' ? ' selected' : ''}>Inscripciones abiertas</option>
          <option value="paused"${r.status === 'paused' ? ' selected' : ''}>En pausa</option>
          <option value="closed"${r.status === 'closed' ? ' selected' : ''}>Cerrada</option>
        </select>
        <label><input id="reInfoOnly-${Number(r.id)}" type="checkbox"${r.infoOnly ? ' checked' : ''} onchange="document.getElementById('reInfoTextWrap-${Number(r.id)}').classList.toggle('hidden', !this.checked)"> Solo informativa (sin inscripción en línea)</label>
        <p class="muted">Sale en el calendario con su información, pero nadie se inscribe ni paga en línea: la inscripción es presencial.</p>
        <div id="reInfoTextWrap-${Number(r.id)}" class="${r.infoOnly ? '' : 'hidden'}">
          <label class="muted">Dónde inscribirse / información</label>
          <textarea id="reInfoText-${Number(r.id)}" rows="3" placeholder="Ej. Inscripciones en oficinas CICE y Calicopy. Participa con tu donativo: Kilo, Lata o Litro. Más información al 646 136 5550.">${esc(r.infoText || '')}</textarea>
        </div>
        <label><input id="reOnsite-${Number(r.id)}" type="checkbox"${r.onsiteSale ? ' checked' : ''} onchange="document.getElementById('reFeeZone-${Number(r.id)}').classList.toggle('hidden', !this.checked)"> Venta en sitio el día de la carrera</label>
        <p class="muted">Prendida: en "Ver inscritos" aparece el modo "Venta en sitio" para vender en la mesa (efectivo o tarjeta). Apagada: nadie puede vender en sitio en esta carrera.</p>
        <p class="muted">Requisitos: se necesita señal e internet en el lugar del evento para vender en vivo. Costo del servicio (nos trasladamos al evento): $800 MXN dentro de la ciudad, $1,500 MXN fuera de la ciudad dentro del estado.</p>
        <div id="reFeeZone-${Number(r.id)}" class="${r.onsiteSale ? '' : 'hidden'}">
          <p class="muted">Zona para la cuota (la eliges tú):</p>
          <label><input type="radio" name="reFeeZone-${Number(r.id)}" value="city"${r.onsiteFeeZone === 'city' ? ' checked' : ''}> Dentro de la ciudad — $800 MXN</label><br>
          <label><input type="radio" name="reFeeZone-${Number(r.id)}" value="out_of_city"${r.onsiteFeeZone === 'out_of_city' ? ' checked' : ''}> Fuera de la ciudad, dentro del estado — $1,500 MXN</label>
        </div>
        <label><input id="reTiming-${Number(r.id)}" type="checkbox"${(r.timingStatus === 'pendiente' || r.timingStatus === 'activo') ? ' checked' : ''}${r.timingStatus === 'activo' ? ' disabled' : ''}> Cronometraje con QR</label>
        <p class="muted">${r.timingStatus === 'activo' ? 'Ya está activado en tu carrera.' : r.timingStatus === 'pendiente' ? 'Solicitud pendiente de presupuesto: nos pondremos en contacto contigo por WhatsApp para cotizarlo. Desmarca la casilla si ya no lo quieres.' : 'Si lo marcas, tu solicitud queda pendiente de presupuesto: nos pondremos en contacto contigo por WhatsApp para cotizarlo, según dónde sea la carrera y cuántos corredores esperas.'}</p>
        <label><input id="rePhoto-${Number(r.id)}" type="checkbox"${(r.photoStatus === 'pendiente' || r.photoStatus === 'activo') ? ' checked' : ''}${r.photoStatus === 'activo' ? ' disabled' : ''}> Cobertura de fotos gratis para corredores</label>
        <p class="muted">${r.photoStatus === 'activo' ? 'Ya está activada en tu carrera: paquete hasta 1,000 fotos con descargas gratis para los corredores por $2,000 MXN.' : r.photoStatus === 'pendiente' ? 'Solicitud pendiente: paquete hasta 1,000 fotos con descargas gratis para los corredores por $2,000 MXN. Nos pondremos en contacto contigo por WhatsApp para confirmar el paquete. Desmarca la casilla si ya no lo quieres.' : 'Paquete hasta 1,000 fotos con descargas gratis para los corredores por $2,000 MXN. OnlyClick cubre tu evento y los corredores buscan sus fotos por dorsal o con una selfie. Si lo marcas, tu solicitud queda pendiente y nos pondremos en contacto contigo por WhatsApp.'}</p>
        <label class="muted">Pronto pago por distancia (opcional: precio y fecha límite; vacío = sin pronto pago)</label>
        ${(r.distances || []).map((d, idx) => `<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:6px"><span class="muted">${esc(d.label)} · normal $${Number(d.priceMxn || 0)}</span><input id="reEarlyP-${Number(r.id)}-${idx}" type="number" min="1" max="5000" placeholder="Pronto pago $" value="${d.earlyPriceMxn != null ? Number(d.earlyPriceMxn) : ''}"><input id="reEarlyU-${Number(r.id)}-${idx}" type="date" value="${esc(d.earlyUntil || '')}"></div>`).join('')}
        <p class="muted">El nombre, la fecha, el lugar y los precios base no se pueden cambiar una vez creada la carrera. El pronto pago (precio y fecha límite) sí se puede cambiar.</p>
        <label class="muted">Categorías por distancia (opcional: toca "Modificar categorías" para cambiar los rangos de edad de esa distancia; si no tocas nada, quedan como están)</label>
        ${(r.distances || []).map((d, idx) => `<div style="margin-bottom:8px"><label><input id="reCatGeneral-${Number(r.id)}-${idx}" type="checkbox"${raceDistIsGeneral(d) ? ' checked' : ''} onchange="raceCatGeneralChanged(this,'reCat-${Number(r.id)}-${idx}','reCatText-${Number(r.id)}-${idx}')"> Categoría general (varonil y femenil)</label> <button type="button" class="secondary" onclick="toggleRaceCatEdit(${Number(r.id)}, ${idx})">Modificar categorías</button> <span class="muted" id="reCatText-${Number(r.id)}-${idx}">${esc(d.label)} · actuales: ${esc(raceDistCategoriesText(d))}</span><div id="reCat-${Number(r.id)}-${idx}" class="hidden" style="margin-top:6px"><div id="reCatRows-${Number(r.id)}-${idx}">${raceCatRowsHtml(d)}</div><button type="button" class="secondary" onclick="addRaceCatRow('reCatRows-${Number(r.id)}-${idx}')">+ Agregar rango</button><p class="muted">Con "Categoría general" no hay rangos de edad: todos compiten en General, divididos varonil y femenil. O puedes poner más o menos rangos (máximo 10, sin traslaparse). Si quitas todos los rangos, vuelven las categorías de siempre. Las inscripciones ya hechas conservan su categoría.</p></div></div>`).join('')}
        <div class="sec-actions">
          <button type="button" class="primary" onclick="saveRaceEdit(${Number(r.id)})">Guardar cambios</button>
          <button type="button" onclick="toggleRaceEdit(${Number(r.id)})">Cancelar</button>
        </div>
        <p class="muted" id="reStatusMsg-${Number(r.id)}"></p>
      </div>
      <div id="raceRegs-${Number(r.id)}"></div>
    </div>`).join('') : '<p class="muted">Todavía no tienes carreras. Crea la primera arriba.</p>'}
  </div>
  ${ownerRaceMode() ? '' : `<div class="sec-card">
    <h3 class="sec-title">Mis pagos</h3>
    ${payouts.length ? payouts.map(p => `<div class="sec-kv"><span>${esc(p.raceName || '')} · ${Number(p.registrationsCount || 0)} inscripción(es) · ${esc(p.status)} · ${String(p.createdAt || '').slice(0, 10)}</span><span class="sec-val">${fmtMxn(p.amountMxn)}</span></div>${p.receiptPath ? `<div class="sec-subcard">📎 Comprobante.jpg · <a href="${payoutReceiptUrl(p.id)}" target="_blank" rel="noopener">Abrir</a> · <a href="${payoutReceiptUrl(p.id)}" download="comprobante-pago-${Number(p.id)}.jpg">Descargar</a> <button type="button" onclick="shareOrgPayoutReceipt(${Number(p.id)}, 'organizer')">Compartir por WhatsApp</button></div>` : ''}`).join('') : '<p class="muted">Todavía no has pedido ningún pago.</p>'}
  </div>`}` : ''}`;
}
// Pestañas del panel del organizador: el cambio de pestaña re-renderiza
// con los datos ya cargados, sin volver a pedirlos al servidor.
function setOrgTab(tab) {
  orgTab = tab;
  loadOrganizer(true);
}
async function saveOrgClabe() {
  const bank = ($('#orgBank').value || '').trim();
  const holder = ($('#orgHolder').value || '').trim();
  const v = ($('#orgClabe').value || '').replace(/[\s-]/g, '');
  const st = $('#orgClabeStatus');
  if ((v || bank || holder) && !(v && bank && holder)) { if (st) st.textContent = 'Pon banco, titular y CLABE completos.'; return; }
  if (v && !/^\d{18}$/.test(v)) { if (st) st.textContent = 'La CLABE debe tener 18 dígitos.'; return; }
  try {
    const r = await api('/api/set-payout-clabe', { method: 'POST', body: JSON.stringify({ bank, holder, clabe: v }) });
    if (me) { me.payoutClabe = r.payoutClabe || ''; me.payoutBank = r.payoutBank || ''; me.payoutHolder = r.payoutHolder || ''; }
    if (st) st.textContent = 'Datos de pago guardados.';
  } catch (e) { if (st) st.textContent = e.message; }
}
// Editar una carrera (panel del organizador): solo descripción, fecha
// límite, cupo, estado y pronto pago. El nombre, la fecha, el lugar y los
// precios base no se pueden cambiar una vez creada la carrera (el backend
// /api/race-update tampoco los acepta; solo toca el pronto pago).
function toggleRaceEdit(raceId) {
  const box = $('#raceEdit-' + raceId);
  if (box) box.classList.toggle('hidden');
}
async function saveRaceEdit(raceId) {
  const st = $('#reStatusMsg-' + raceId);
  const race = (orgRaces || []).find(x => Number(x.id) === Number(raceId));
  const distances = [];
  for (let idx = 0; idx < (race && race.distances ? race.distances.length : 0); idx++) {
    const d = race.distances[idx];
    const ep = $('#reEarlyP-' + raceId + '-' + idx);
    const eu = $('#reEarlyU-' + raceId + '-' + idx);
    const v = ep ? Number(ep.value) : NaN;
    const out = { label: d.label, earlyPriceMxn: (ep && ep.value !== '' && Number.isFinite(v)) ? v : null, earlyUntil: (eu && eu.value) ? eu.value : null };
    // Categorías personalizadas (2026-12-09): solo se mandan si el
    // organizador abrió el editor de esa distancia y cambió algo
    // respecto a las categorías actuales; si no, no se tocan. Quitar
    // todos los rangos las borra y vuelve a las bandas fijas.
    const generalBox = document.getElementById('reCatGeneral-' + raceId + '-' + idx);
    if (generalBox && generalBox.checked) {
      // General prendida: se manda siempre (convierte el 0-99 viejo).
      out.generalCategory = true;
    } else if (generalBox && raceDistIsGeneral(d)) {
      // General apagada: vuelve a las bandas fijas de siempre.
      out.generalCategory = false;
      out.categories = [];
    }
    const catWrap = document.getElementById('reCat-' + raceId + '-' + idx);
    if (!(generalBox && generalBox.checked) && catWrap && !catWrap.classList.contains('hidden')) {
      const cr = raceCatRowsFrom(document.getElementById('reCatRows-' + raceId + '-' + idx));
      if (cr.error) { if (st) st.textContent = 'Categorías de ' + d.label + ': ' + cr.error; return; }
      const baseCats = (d.categories && d.categories.length) ? d.categories.map(c => ({ minAge: Number(c.minAge), maxAge: Number(c.maxAge) })) : DEFAULT_RACE_CATEGORIES.map(r => ({ minAge: r[0], maxAge: r[1] }));
      if (!raceCatRangesEqual(cr.ranges, baseCats)) {
        const verr = raceCatValidateRanges(cr.ranges);
        if (verr) { if (st) st.textContent = 'Categorías de ' + d.label + ': ' + verr; return; }
        out.categories = cr.ranges;
      }
    }
    distances.push(out);
  }
  const body = {
    raceId,
    description: ($('#reDesc-' + raceId).value || '').trim(),
    registrationDeadline: $('#reDeadline-' + raceId).value || '',
    maxRunners: $('#reMax-' + raceId).value ? Number($('#reMax-' + raceId).value) : null,
    status: $('#reStatus-' + raceId).value,
    onsiteSale: !!($('#reOnsite-' + raceId) && $('#reOnsite-' + raceId).checked),
    onsiteFeeZone: (() => { const on = !!($('#reOnsite-' + raceId) && $('#reOnsite-' + raceId).checked); if (!on) return ''; const picked = document.querySelector('input[name="reFeeZone-' + raceId + '"]:checked'); return picked ? picked.value : ''; })(),
    timingQr: !!($('#reTiming-' + raceId) && $('#reTiming-' + raceId).checked),
    photoCoverage: !!($('#rePhoto-' + raceId) && $('#rePhoto-' + raceId).checked),
    isHidden: !!($('#reHidden-' + raceId) && $('#reHidden-' + raceId).checked),
    organizerId: ($('#reOrganizer-' + raceId) && $('#reOrganizer-' + raceId).value) ? Number($('#reOrganizer-' + raceId).value) : undefined,
    infoOnly: !!($('#reInfoOnly-' + raceId) && $('#reInfoOnly-' + raceId).checked),
    infoText: ($('#reInfoText-' + raceId) ? $('#reInfoText-' + raceId).value.trim() : ''),
    distances,
    shirtSizes: ($('#reSizes-' + raceId) ? $('#reSizes-' + raceId).value : '').split(',').map(s => s.trim()).filter(Boolean),
  };
  // Con la cuota ya pagada no hace falta elegir zona de nuevo (el
  // servidor no vuelve a cobrar); sin pagar, la zona es obligatoria.
  if (body.onsiteSale && !body.onsiteFeeZone && race.onsiteFeeStatus !== 'paid') { if (st) st.textContent = 'Para prender la venta en sitio elige la zona: dentro de la ciudad ($800 MXN) o fuera de la ciudad dentro del estado ($1,500 MXN).'; return; }
  try {
    await api('/api/race-update', { method: 'POST', body: JSON.stringify(body) });
    reloadOrgPanel();
    showToast('Cambios guardados.');
  } catch (e) { if (st) st.textContent = e.message; }
}
// Eliminar carrera (2026-12-08, Orlan): el organizador dueño (o el
// dueño de la plataforma) borra su carrera de prueba. Con inscripciones
// pagadas el servidor lo bloquea: hay que pausarla o cerrarla.
// Publicar/ocultar una carrera (2026-12-27, Orlan): oculta = borrador
// fuera del calendario y sin inscripciones; publicar la hace visible.
async function setRaceHidden(raceId, hidden) {
  if (!confirm(hidden ? '¿Ocultar esta carrera? Dejará de verse en el calendario y no aceptará inscripciones hasta que la publiques.' : '¿Publicar esta carrera? Ya se verá en el calendario y aceptará inscripciones.')) return;
  try {
    await api('/api/race-update', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId), isHidden: !!hidden }) });
    reloadOrgPanel();
    loadCalendar();
    showToast(hidden ? 'Carrera oculta.' : 'Carrera publicada. Ya se ve en el calendario.');
  } catch (e) { alert(e.message || 'No se pudo cambiar la visibilidad de la carrera.'); }
}
async function deleteRace(raceId, confirmedCount) {
  if (Number(confirmedCount || 0) > 0) { alert('Esta carrera ya tiene inscripciones pagadas y no se puede eliminar. Puedes pausarla o cerrarla en su lugar.'); return; }
  if (!confirm('¿Seguro que quieres eliminar esta carrera? Se borra la carrera y las inscripciones pendientes (sin pagar). No se puede deshacer.')) return;
  try {
    const r = await api('/api/race-delete', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId) }) });
    orgRaces = (orgRaces || []).filter(x => Number(x.id) !== Number(raceId));
    loadOrganizer(true);
    loadCalendar();
    showToast('Carrera eliminada.' + (r.deletedPending ? ' Se borraron ' + Number(r.deletedPending) + ' inscripción(es) pendiente(s).' : ''));
    if (currentView === 'race') showView('calendar');
  } catch (e) { alert(e.message || 'No se pudo eliminar la carrera.'); }
}
async function submitRaceCreate(e) {
  e.preventDefault();
  const st = $('#rcStatus');
  const rcInfoOnly = !!($('#rcInfoOnly') && $('#rcInfoOnly').checked);
  const rcInfoText = ($('#rcInfoText') ? $('#rcInfoText').value.trim() : '');
  if (rcInfoOnly && !rcInfoText) { if (st) st.textContent = 'Escribe dónde inscribirse / información para la carrera informativa.'; return; }
  const distances = [];
  for (let i = 1; i <= 4; i++) {
    const label = ($('#rcD' + i + 'L').value || '').trim();
    const price = $('#rcD' + i + 'P').value === '' ? 0 : Number($('#rcD' + i + 'P').value);
    if (label && Number.isFinite(price) && (price > 0 || rcInfoOnly)) {
      const d = { label, priceMxn: price };
      const earlyPrice = Number($('#rcD' + i + 'E').value);
      const earlyUntil = ($('#rcD' + i + 'U').value || '').trim();
      const hasEarlyPrice = $('#rcD' + i + 'E').value !== '' && Number.isFinite(earlyPrice);
      if (hasEarlyPrice || earlyUntil) {
        if (!hasEarlyPrice || !earlyUntil) { if (st) st.textContent = 'El pronto pago de la distancia ' + i + ' necesita precio Y fecha límite (o ninguno de los dos).'; return; }
        d.earlyPriceMxn = earlyPrice;
        d.earlyUntil = earlyUntil;
      }
      // Categorías personalizadas (2026-12-09): solo se mandan si el
      // organizador abrió el editor de esa distancia y cambió algo
      // respecto a las bandas fijas; si no, la distancia usa las fijas.
      const generalBox = document.getElementById('rcCatGeneral-' + i);
      if (generalBox && generalBox.checked) d.generalCategory = true;
      const catWrap = document.getElementById('rcCat-' + i);
      if (!(generalBox && generalBox.checked) && catWrap && !catWrap.classList.contains('hidden')) {
        const cr = raceCatRowsFrom(document.getElementById('rcCatRows-' + i));
        if (cr.error) { if (st) st.textContent = 'Categorías de la distancia ' + i + ': ' + cr.error; return; }
        const baseCats = DEFAULT_RACE_CATEGORIES.map(r => ({ minAge: r[0], maxAge: r[1] }));
        if (!raceCatRangesEqual(cr.ranges, baseCats)) {
          const verr = raceCatValidateRanges(cr.ranges);
          if (verr) { if (st) st.textContent = 'Categorías de la distancia ' + i + ': ' + verr; return; }
          d.categories = cr.ranges;
        }
      }
      distances.push(d);
    }
  }
  if (!distances.length) { if (st) st.textContent = rcInfoOnly ? 'Agrega al menos una distancia.' : 'Agrega al menos una distancia con su precio.'; return; }
  const rcOnsiteOn = !!($('#rcOnsite') && $('#rcOnsite').checked);
  const rcFeeZone = rcOnsiteOn ? (((document.querySelector('input[name="rcFeeZone"]:checked') || {}).value) || '') : '';
  if (rcOnsiteOn && !rcFeeZone) { if (st) st.textContent = 'Para prender la venta en sitio elige la zona: dentro de la ciudad ($800 MXN) o fuera de la ciudad dentro del estado ($1,500 MXN).'; return; }
  const body = {
    name: $('#rcName').value.trim(),
    eventDate: $('#rcDate').value,
    location: $('#rcLocation').value.trim(),
    description: $('#rcDesc').value.trim(),
    distances,
    shirtSizes: ($('#rcSizes').value || '').split(',').map(s => s.trim()).filter(Boolean),
    maxRunners: $('#rcMax').value ? Number($('#rcMax').value) : null,
    startBib: $('#rcStartBib').value ? Number($('#rcStartBib').value) : 1,
    registrationDeadline: $('#rcDeadline').value || '',
    onsiteSale: rcOnsiteOn,
    onsiteFeeZone: rcFeeZone,
    timingQr: !!($('#rcTiming') && $('#rcTiming').checked),
    photoCoverage: !!($('#rcPhoto') && $('#rcPhoto').checked),
    infoOnly: rcInfoOnly,
    infoText: rcInfoText,
    isHidden: !!($('#rcHidden') && $('#rcHidden').checked),
    organizerId: ($('#rcOrganizer') && $('#rcOrganizer').value) ? Number($('#rcOrganizer').value) : undefined,
  };
  try {
    const r = await api('/api/race-create', { method: 'POST', body: JSON.stringify(body) });
    // Portada opcional: se sube después de crear la carrera (igual que
    // las portadas de los álbumes: se comprime a 1600 px en el teléfono).
    const coverFile = $('#rcCover') && $('#rcCover').files[0];
    if (coverFile) {
      if (st) st.textContent = 'Carrera creada. Subiendo portada…';
      try {
        const dataUrl = await new Promise(res => { const rd = new FileReader(); rd.onload = () => res(String(rd.result)); rd.readAsDataURL(coverFile); });
        const small = await downscaleImage(dataUrl, 1600);
        await api('/api/race-cover-upload', { method: 'POST', body: JSON.stringify({ raceId: Number(r.race.id), dataBase64: small.split(',')[1], mimeType: 'image/jpeg' }) });
      } catch (coverErr) {
        if (st) st.textContent = 'Carrera creada, pero la portada no se pudo subir: ' + (coverErr.message || '');
        reloadOrgPanel();
        return;
      }
    }
    if (st) st.textContent = 'Carrera creada: ' + r.race.name + (r.race.isHidden ? ' (oculta: no se ve en el calendario hasta publicarla)' : '') + '.' + (r.race.timingStatus === 'pendiente' ? ' Cronometraje con QR: pendiente de presupuesto, nos pondremos en contacto contigo por WhatsApp para cotizarlo.' : '') + (r.race.photoStatus === 'pendiente' ? ' Cobertura de fotos gratis para corredores: pendiente, paquete hasta 1,000 fotos por $2,000 MXN; nos pondremos en contacto contigo por WhatsApp.' : '');
    orgTab = 'mis-eventos';
    reloadOrgPanel();
  } catch (err) { if (st) st.textContent = err.message; }
}
// Cuota de venta en sitio (2026-12-09): caja que ve el organizador.
// Si está pendiente, muestra el link de Clip con el monto; si está
// pagada, confirma que la venta ya funciona.
function onsiteFeeBoxHtml(fee, raceId) {
  if (!fee) return '<p class="muted">Venta en sitio prendida: la cuota aún no se generó. Guarda los cambios de la carrera para generar el cobro.</p>';
  const label = fee.zone === 'city' ? 'Dentro de la ciudad' : 'Fuera de la ciudad, dentro del estado';
  if (fee.status === 'completed') return `<p class="ok">Cuota de venta en sitio pagada: $${Number(fee.amountMxn || 0)} MXN (${label}). La venta en sitio ya funciona.</p>`;
  if (fee.status !== 'pending') return '';
  return `<div class="sec-subcard"><p><strong>Cuota de venta en sitio pendiente: $${Number(fee.amountMxn || 0)} MXN (${label})</strong></p>
  <p class="muted">Total a pagar con Clip: $${Number(fee.totalMxn || 0)} MXN (la comisión de Clip, $${Number(fee.clipFeeMxn || 0)} MXN, va incluida para que a OnlyClick le lleguen íntegros los $${Number(fee.amountMxn || 0)} MXN). Sin pagar la cuota, la venta en sitio no funciona.</p>
  ${fee.paymentUrl ? `<p><button type="button" class="primary sec-btn-gold" onclick="window.open('${esc(fee.paymentUrl)}', '_blank', 'noopener')">Pagar $${Number(fee.totalMxn || 0)} MXN con Clip</button></p>` : `<p class="muted">El link de pago aún no se generó.</p><p><button type="button" class="primary" onclick="regenOnsiteFeeLink(${Number(raceId)})">Generar link de pago</button></p>`}
  <button type="button" class="secondary" onclick="verifyOnsiteFee(${Number(raceId)})">Verificar pago</button>
  <p class="muted" id="osFeeStatus-${Number(raceId)}"></p></div>`;
}
async function verifyOnsiteFee(raceId) {
  const st = $('#osFeeStatus-' + raceId);
  try {
    const r = await api('/api/onsite-fee-status', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId) }) });
    if (r.feePayment && r.feePayment.status === 'completed') { if (st) st.textContent = 'Cuota pagada. La venta en sitio ya funciona.'; reloadOrgPanel(); }
    else if (st) st.textContent = 'Todavía no se refleja el pago. Si ya pagaste, espera un momento y vuelve a picar.';
  } catch (e) { if (st) st.textContent = e.message; }
}
async function regenOnsiteFeeLink(raceId) {
  const st = $('#osFeeStatus-' + raceId);
  try {
    await api('/api/onsite-fee-create', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId) }) });
    reloadOrgPanel();
  } catch (e) { if (st) st.textContent = e.message; }
}
async function loadRaceRegs(raceId) {
  const box = $('#raceRegs-' + raceId);
  if (!box) return;
  box.innerHTML = '<p class="muted">Cargando inscritos…</p>';
  let data;
  try { data = await api('/api/race-registrations?raceId=' + Number(raceId)); }
  catch (e) { box.innerHTML = '<p class="error">' + esc(e.message) + '</p>'; return; }
  const t = data.totals;
  // Kit (2026-12-09): Pendiente / Entregado + fecha. Boleto: el
  // organizador ve y comparte el QR de cualquier inscrito confirmado.
  const rows = (data.registrations || []).map(r => `<tr><td>${r.bib != null ? Number(r.bib) : '—'}</td><td>${esc(r.fullName)}${r.origin === 'manual' ? ' <span class="muted">(manual)</span>' : (r.origin === 'onsite' ? ' <span class="muted">(en sitio)</span>' : '')}</td><td>${r.birthDate ? (new Date().getFullYear() - new Date(r.birthDate + 'T12:00:00').getFullYear()) + ' años' : '—'}</td><td>${esc(r.gender)}</td><td>${esc(r.category)}</td><td>${esc(r.distanceLabel)}</td><td>${esc(r.shirtSize)}</td><td>${esc(r.whatsapp)}</td><td>${esc(r.emergencyName)} ${esc(r.emergencyPhone)}</td><td>${esc(r.status)}</td><td>${r.waiverAccepted ? 'Sí · ' + esc(String(r.waiverAcceptedAt || '').slice(0, 10)) + (r.waiverName ? ' · ' + esc(r.waiverName) : '') : 'Falta'}</td><td>${r.kitDeliveredAt ? 'Entregado ' + esc(String(r.kitDeliveredAt).slice(0, 10)) : (r.status === 'completed' ? 'Pendiente' : '—')}</td><td>${r.status === 'completed' ? `<button type="button" onclick="showMyTicket(${Number(r.id)}, 'raceTicketBox-${Number(raceId)}')">Boleto</button>` : ''}</td><td>${String(r.createdAt || '').slice(0, 10)}</td></tr>`).join('');
  box.innerHTML = `
    <p class="muted">Inscritos: ${Number(t.total || 0)} · Confirmados: ${Number(t.confirmed || 0)} · Pendientes: ${Number(t.pending || 0)} · Cobrado bruto ${fmtMxn(t.grossCollected)} · Clip ${fmtMxn(t.clipFees)} · Neto ${fmtMxn(t.net)} · Pendiente por cobrar ${fmtMxn(t.pendingPayout)} · Ya pagado ${fmtMxn(t.paidOut)}</p>
    <div style="overflow-x:auto"><table class="reg-table"><thead><tr><th>Dorsal</th><th>Nombre</th><th>Edad*</th><th>Género</th><th>Categoría</th><th>Distancia</th><th>Talla</th><th>WhatsApp</th><th>Contacto emergencia</th><th>Pago</th><th>Deslinde</th><th>Kit</th><th>Boleto</th><th>Fecha</th></tr></thead><tbody>${rows || '<tr><td colspan="14" class="muted">Todavía no hay inscritos.</td></tr>'}</tbody></table></div>
    <p class="muted">*La edad se calcula a la fecha de la carrera; la categoría sale de la fecha de nacimiento y el género.</p>
    <button type="button" onclick="downloadRaceCsv(${Number(raceId)})">Exportar CSV</button>
    ${t.pendingPayout > 0 ? `<button type="button" class="primary" onclick="requestOrgPayout(${Number(raceId)}, this)">Solicitar pago (${fmtMxn(t.pendingPayout)})</button>` : ''}
    <div id="raceTicketBox-${Number(raceId)}"></div>
    <div class="sec-subcard" style="margin-top:10px">
      <h4>Entrega de kits</h4>
      <p class="muted">Escanea el QR del boleto del corredor o escribe su código o su dorsal.</p>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <input id="kitCode-${Number(raceId)}" placeholder="Código del boleto (OC-123-…)">
        <button type="button" onclick="deliverKitByCode(${Number(raceId)})">Marcar entregado</button>
        <input id="kitBib-${Number(raceId)}" type="number" placeholder="Dorsal" style="max-width:110px">
        <button type="button" onclick="deliverKitByBib(${Number(raceId)})">Entregar por dorsal</button>
        <button type="button" onclick="scanKitQr(${Number(raceId)})">Escanear con cámara</button>
      </div>
      <video id="kitVideo-${Number(raceId)}" style="display:none;width:100%;max-width:320px;border-radius:8px;margin-top:8px" playsinline></video>
      <p class="muted" id="kitStatus-${Number(raceId)}"></p>
    </div>
    <div class="sec-subcard" style="margin-top:10px">
      <h4>Agregar corredor manualmente</h4>
      <p class="muted">Para quien se inscribió en persona (efectivo). Nace confirmado con dorsal; el deslinde se firmó en físico.</p>
      <button type="button" onclick="toggleManualReg(${Number(raceId)})">Agregar corredor manualmente</button>
      <div id="manualReg-${Number(raceId)}" class="hidden" style="margin-top:8px">
        <input id="mrName-${Number(raceId)}" placeholder="Nombre completo">
        <label class="muted">Fecha de nacimiento</label>
        <input id="mrBirth-${Number(raceId)}" type="date">
        <label class="muted">Género</label>
        <select id="mrGender-${Number(raceId)}"><option value="M">Masculino</option><option value="F">Femenino</option></select>
        <label class="muted">Distancia</label>
        <select id="mrDistance-${Number(raceId)}">${(data.race.distances || []).map(d => `<option value="${esc(d.label)}">${esc(d.label)} · $${raceDistPrice(d)}</option>`).join('')}</select>
${(data.race.shirtSizes || []).length ? `<label class="muted">Talla de playera</label><select id="mrSize-${Number(raceId)}">${(data.race.shirtSizes || []).map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select>` : ''}
        <input id="mrWhatsapp-${Number(raceId)}" placeholder="WhatsApp (opcional)">
        <input id="mrEmName-${Number(raceId)}" placeholder="Contacto de emergencia — nombre">
        <input id="mrEmPhone-${Number(raceId)}" placeholder="Contacto de emergencia — teléfono">
        <input id="mrWaiver-${Number(raceId)}" placeholder="Nombre de quien firmó el deslinde en persona">
        <input id="mrEmail-${Number(raceId)}" type="email" placeholder="Correo del corredor (opcional)">
        <p><button type="button" class="primary" onclick="submitManualReg(${Number(raceId)})">Agregar corredor</button></p>
      </div>
      <p class="muted" id="manualRegStatus-${Number(raceId)}"></p>
    </div>
    <div class="sec-subcard" style="margin-top:10px">
      <h4>Importar inscritos con dorsal ya asignado</h4>
      <p class="muted">Para listas que ya existen (dorsales físicos ya entregados). Una línea por corredor: dorsal,nombre,sexo,categoria — sexo F o V. No pide fecha de nacimiento ni talla. Si un dorsal ya es de otra persona, no se carga nada.</p>
      <label class="muted">Distancia</label>
      <select id="impDistance-${Number(raceId)}">${(data.race.distances || []).map(d => `<option value="${esc(d.label)}">${esc(d.label)}</option>`).join('')}</select>
      <textarea id="impCsv-${Number(raceId)}" rows="6" placeholder="dorsal,nombre,sexo,categoria&#10;7,MIA SARELY VILLANUEVA FLORES,F,Discapacidad"></textarea>
      <p><input type="file" id="impCsvFile-${Number(raceId)}" accept=".csv,text/csv,text/plain"> <button type="button" class="primary" onclick="importRegistrationsCsv(${Number(raceId)})">Importar inscritos</button></p>
      <p class="muted" id="impStatus-${Number(raceId)}"></p>
    </div>
    ${data.race.onsiteSale ? (data.onsiteFeePayment && data.onsiteFeePayment.status === 'pending' ? onsiteFeeBoxHtml(data.onsiteFeePayment, raceId) : `<div class="sec-subcard" style="margin-top:10px">
      <h4>Venta en sitio</h4>
      <p class="muted">Para vender en la mesa de registro el día de la carrera. En efectivo queda confirmado con dorsal al momento; con tarjeta se genera el link de pago y queda pendiente hasta que se pague.</p>
      <p class="muted">Requisitos: se necesita señal e internet en el lugar del evento para vender en vivo. Costo del servicio (nos trasladamos al evento): $800 MXN dentro de la ciudad, $1,500 MXN fuera de la ciudad dentro del estado.</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        <input id="osName-${Number(raceId)}" placeholder="Nombre completo">
        <input id="osWhatsapp-${Number(raceId)}" placeholder="WhatsApp (opcional)">
      </div>
      <label class="muted">Fecha de nacimiento</label>
      <input id="osBirth-${Number(raceId)}" type="date">
      <label class="muted">Género</label>
      <select id="osGender-${Number(raceId)}"><option value="M">Masculino</option><option value="F">Femenino</option></select>
      <label class="muted">Distancia</label>
      <select id="osDistance-${Number(raceId)}">${(data.race.distances || []).map(d => `<option value="${esc(d.label)}">${esc(d.label)} · $${raceDistPrice(d)}</option>`).join('')}</select>
${(data.race.shirtSizes || []).length ? `<label class="muted">Talla de playera</label><select id="osSize-${Number(raceId)}">${(data.race.shirtSizes || []).map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select>` : ''}
      <input id="osEmName-${Number(raceId)}" placeholder="Contacto de emergencia — nombre">
      <input id="osEmPhone-${Number(raceId)}" placeholder="Contacto de emergencia — teléfono">
      <input id="osWaiver-${Number(raceId)}" placeholder="Nombre de quien firmó el deslinde en persona">
      <input id="osEmail-${Number(raceId)}" type="email" placeholder="Correo del corredor (opcional)">
      <input id="osCoupon-${Number(raceId)}" placeholder="Código de descuento (opcional)">
      <label class="muted">Forma de pago</label>
      <select id="osPay-${Number(raceId)}"><option value="cash">Efectivo (confirmado al momento)</option><option value="card">Tarjeta (link de Clip)</option></select>
      <label><input id="osKit-${Number(raceId)}" type="checkbox"> Entregar el kit ahora mismo (solo efectivo)</label>
      <p><button type="button" class="primary" onclick="submitOnsiteSale(${Number(raceId)})">Vender en sitio</button></p>
      <div id="osResult-${Number(raceId)}"></div>
      <p class="muted" id="osStatus-${Number(raceId)}"></p>
    </div>`) : ''}
    <div class="sec-subcard" style="margin-top:10px">
      <h4>Cupones de inscripción</h4>
      <p class="muted">Códigos de descuento para esta carrera: tú defines el código y el %; el tope de usos y la expiración son opcionales.</p>
      <button type="button" onclick="toggleRaceCoupons(${Number(raceId)})">Ver cupones</button>
      <div id="raceCoupons-${Number(raceId)}" class="hidden" style="margin-top:8px"></div>
    </div>
    <div class="sec-subcard" style="margin-top:10px">
      <h4>Resultados y certificados</h4>
      <p class="muted">Captura el tiempo final por corredor (HH:MM:SS o MM:SS). Solo tú los ves hasta que los publiques.</p>
      <div id="raceResultsPanel-${Number(raceId)}"><p class="muted">Cargando resultados…</p></div>
      <p style="margin-top:8px"><button type="button" onclick="toggleResultsImport(${Number(raceId)})">Importar por CSV</button> <button type="button" class="primary" id="publishResultsBtn-${Number(raceId)}" onclick="togglePublishResults(${Number(raceId)})">Publicar resultados</button></p>
      <div id="resultsImport-${Number(raceId)}" class="hidden" style="margin-top:8px">
        <p class="muted">Una línea por corredor: dorsal,tiempo — ej. 12,01:23:45. La primera línea puede ser el encabezado.</p>
        <textarea id="resultsCsv-${Number(raceId)}" rows="5" placeholder="dorsal,tiempo&#10;12,01:23:45&#10;13,58:20"></textarea>
        <p><input type="file" id="resultsCsvFile-${Number(raceId)}" accept=".csv,text/csv,text/plain"> <button type="button" onclick="importResultsCsv(${Number(raceId)})">Importar tiempos</button></p>
        <p class="muted" id="resultsImportStatus-${Number(raceId)}"></p>
      </div>
      <p class="muted" id="resultsStatus-${Number(raceId)}"></p>
    </div>`;
  loadRaceResultsPanel(raceId);
}
// ---- Resultados en el panel del organizador (2026-12-09) ----
const raceResultsPublished = {};
async function loadRaceResultsPanel(raceId) {
  const box = $('#raceResultsPanel-' + raceId);
  if (!box) return;
  let data;
  try { data = await api('/api/race-registrations?raceId=' + Number(raceId)); }
  catch (e) { box.innerHTML = '<p class="error">' + esc(e.message) + '</p>'; return; }
  const confirmed = (data.registrations || []).filter(r => r.status === 'completed');
  if (!confirmed.length) { box.innerHTML = '<p class="muted">Todavía no hay corredores confirmados.</p>'; return; }
  box.innerHTML = `<div style="overflow-x:auto"><table class="reg-table"><thead><tr><th>Dorsal</th><th>Nombre</th><th>Distancia</th><th>Tiempo final</th><th></th></tr></thead><tbody>${confirmed.map(r => `<tr><td>${r.bib != null ? Number(r.bib) : '—'}</td><td>${esc(r.fullName)}</td><td>${esc(r.distanceLabel)}</td><td><input id="resTime-${Number(r.id)}" placeholder="HH:MM:SS" value="${esc(r.finishTimeMs != null ? fmtFinishTime(r.finishTimeMs) : '')}" style="max-width:130px"></td><td><button type="button" onclick="saveRaceResult(${Number(raceId)}, ${Number(r.id)})">Guardar</button></td></tr>`).join('')}</tbody></table></div>`;
  try {
    const res = await api('/api/race-results?raceId=' + Number(raceId));
    raceResultsPublished[raceId] = !!res.published;
    const btn = $('#publishResultsBtn-' + raceId);
    if (btn) btn.textContent = res.published ? 'Quitar publicación' : 'Publicar resultados';
  } catch (_) {}
}
async function saveRaceResult(raceId, registrationId) {
  const st = $('#resultsStatus-' + raceId);
  const input = $('#resTime-' + registrationId);
  if (!input) return;
  if (st) st.textContent = 'Guardando…';
  try {
    await api('/api/race-result-set', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId), registrationId: Number(registrationId), finishTime: input.value.trim() }) });
    if (st) st.textContent = 'Tiempo guardado.';
    loadRaceResultsPanel(raceId);
  } catch (e) { if (st) st.textContent = e.message || 'No se pudo guardar el tiempo.'; }
}
function toggleResultsImport(raceId) {
  const box = $('#resultsImport-' + raceId);
  if (box) box.classList.toggle('hidden');
}
async function importResultsCsv(raceId) {
  const st = $('#resultsImportStatus-' + raceId);
  const ta = $('#resultsCsv-' + raceId);
  const fileInput = $('#resultsCsvFile-' + raceId);
  let csv = ta ? ta.value : '';
  if (!csv.trim() && fileInput && fileInput.files[0]) {
    csv = await new Promise(res => { const rd = new FileReader(); rd.onload = () => res(String(rd.result)); rd.readAsText(fileInput.files[0]); });
  }
  if (!csv.trim()) { if (st) st.textContent = 'Pega los tiempos o elige un archivo CSV.'; return; }
  if (st) st.textContent = 'Importando…';
  try {
    const r = await api('/api/race-results-import', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId), csv }) });
    const errs = (r.errors || []).map(e => 'línea ' + e.line + ' (dorsal ' + e.bib + '): ' + e.reason).join(' · ');
    if (st) st.textContent = 'Se importaron ' + Number(r.imported || 0) + ' tiempo(s).' + (errs ? ' No entraron: ' + errs : '');
    loadRaceResultsPanel(raceId);
  } catch (e) { if (st) st.textContent = e.message || 'No se pudieron importar los tiempos.'; }
}
async function togglePublishResults(raceId) {
  const st = $('#resultsStatus-' + raceId);
  const next = !raceResultsPublished[raceId];
  if (st) st.textContent = next ? 'Publicando resultados…' : 'Quitando la publicación…';
  try {
    const r = await api('/api/race-results-publish', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId), published: next }) });
    raceResultsPublished[raceId] = !!r.published;
    const btn = $('#publishResultsBtn-' + raceId);
    if (btn) btn.textContent = r.published ? 'Quitar publicación' : 'Publicar resultados';
    if (st) st.textContent = r.published ? 'Resultados publicados: ya se ven en la página de la carrera.' : 'Resultados ocultos: solo tú los ves.';
  } catch (e) { if (st) st.textContent = e.message || 'No se pudo cambiar la publicación.'; }
}
async function downloadRaceCsv(raceId) {
  let data;
  try { data = await api('/api/race-registrations?raceId=' + Number(raceId)); }
  catch (e) { alert(e.message); return; }
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = ['Dorsal,Nombre,Fecha de nacimiento,Edad a la carrera,Género,Categoría,Distancia,Precio MXN,Comisión Clip MXN,Total pagado MXN,Talla,WhatsApp,Contacto emergencia,Teléfono emergencia,Estado pago,Deslinde firmado,Fecha del deslinde,Quien firmo el deslinde,Kit entregado,Cupón,Origen,Fecha inscripción'];
  for (const r of (data.registrations || [])) {
    const age = r.birthDate && data.race && data.race.eventDate ? (new Date(data.race.eventDate).getFullYear() - new Date(r.birthDate).getFullYear()) : '';
    lines.push([r.bib != null ? r.bib : '', r.fullName, r.birthDate, age, r.gender, r.category, r.distanceLabel, r.priceMxn, r.clipFeeMxn, r.totalMxn, r.shirtSize, r.whatsapp, r.emergencyName, r.emergencyPhone, r.status, r.waiverAccepted ? 'Sí' : 'Falta', r.waiverAcceptedAt || '', r.waiverName || '', r.kitDeliveredAt || '', r.couponCode || '', r.origin === 'manual' ? 'Manual' : (r.origin === 'onsite' ? 'En sitio' : 'En línea'), String(r.createdAt || '').slice(0, 10)].map(q).join(','));
  }
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'inscritos-carrera-' + Number(raceId) + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// ---- Entrega de kits con QR (2026-12-09) ----
// El organizador marca el kit como entregado con el código del boleto
// (escaneado o escrito) o con el dorsal como respaldo. La validación
// del código la hace el servidor.
async function deliverKitByCode(raceId) {
  const st = $('#kitStatus-' + raceId);
  const code = ($('#kitCode-' + raceId).value || '').trim();
  if (!code) { if (st) st.textContent = 'Escribe o escanea el código del boleto.'; return; }
  if (st) st.textContent = 'Revisando boleto…';
  try {
    const r = await api('/api/kit-deliver', { method: 'POST', body: JSON.stringify({ raceId, code }) });
    if (st) st.textContent = 'Kit entregado: ' + r.registration.fullName + ' (dorsal ' + r.registration.bib + ').';
    loadRaceRegs(raceId);
  } catch (e) { if (st) st.textContent = e.message; }
}
async function deliverKitByBib(raceId) {
  const st = $('#kitStatus-' + raceId);
  const bib = ($('#kitBib-' + raceId).value || '').trim();
  if (!bib) { if (st) st.textContent = 'Escribe el dorsal del corredor.'; return; }
  if (st) st.textContent = 'Buscando dorsal…';
  try {
    const r = await api('/api/kit-deliver', { method: 'POST', body: JSON.stringify({ raceId, bib: Number(bib) }) });
    if (st) st.textContent = 'Kit entregado: ' + r.registration.fullName + ' (dorsal ' + r.registration.bib + ').';
    loadRaceRegs(raceId);
  } catch (e) { if (st) st.textContent = e.message; }
}
// Escaneo con cámara: BarcodeDetector de Chrome/Android; si el teléfono
// no lo tiene, se usa el código escrito a mano.
let kitScanStream = null;
function stopKitScan() {
  if (kitScanStream) { kitScanStream.getTracks().forEach(t => t.stop()); kitScanStream = null; }
  document.querySelectorAll('video[id^="kitVideo-"]').forEach(v => { v.style.display = 'none'; v.srcObject = null; });
}
async function scanKitQr(raceId) {
  const st = $('#kitStatus-' + raceId);
  const video = $('#kitVideo-' + raceId);
  if (!('BarcodeDetector' in window)) { if (st) st.textContent = 'Este teléfono no tiene lector de QR en el navegador: escribe el código del boleto a mano.'; return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { if (st) st.textContent = 'No se puede usar la cámara: escribe el código del boleto a mano.'; return; }
  try {
    stopKitScan();
    kitScanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    if (!video) return;
    video.srcObject = kitScanStream;
    video.style.display = '';
    await video.play();
    if (st) st.textContent = 'Apunta la cámara al QR del boleto…';
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    const tick = async () => {
      if (!kitScanStream) return;
      try {
        const codes = await detector.detect(video);
        if (codes && codes.length) {
          const code = codes[0].rawValue || '';
          stopKitScan();
          const input = $('#kitCode-' + raceId);
          if (input) input.value = code;
          deliverKitByCode(raceId);
          return;
        }
      } catch (_) {}
      if (kitScanStream) setTimeout(tick, 400);
    };
    tick();
  } catch (e) {
    if (st) st.textContent = 'No se pudo abrir la cámara: escribe el código del boleto a mano.';
    stopKitScan();
  }
}

// ---- Cronometraje QR privado (2026-12-10) ----
// Evento de prueba, solo el dueño: crea el evento, mete los
// corredores a mano (formato en papel: dorsal, nombre, sexo F/V,
// edad, categoría, teléfono) o genera los dorsales, y escanea los QR
// OC-T-<dorsal> en la meta. El tiempo es hora de escaneo menos hora
// de inicio; un solo escaneo por dorsal. Sin playera: no hay playera
// en este evento (la camiseta es para los primeros 100 en cruzar).
let timingCurrent = null;
let timingCurrentId = null;
let timingTab = 'runners';
let timingScanStream = null;
let timingScanZoom = null; // {min,max,step,value} si la cámara soporta zoom
let timingEditId = null;
// Última categoría que puso el autollenado por edad. Sirve para no
// pisar una categoría escrita a mano (CICE, Discapacidad): solo se
// autollena si el campo está vacío o trae la banda que el propio
// autollenado puso antes.
let timingAutoCategory = '';
// Paginación de la lista de corredores (Orlan 2026-12-11): con los
// 450 dorsales generados la lista salía completita. Se muestra de
// 50 en 50. La página y la búsqueda se conservan al refrescar el
// evento (después de agregar/editar/borrar/generar) para no
// regresar a Orlan a la página 1 cada vez que guarda un corredor;
// al abrir otro evento se vuelve a la página 1 sin búsqueda.
let timingRunnerPage = 1;
let timingRunnerQuery = '';
const TM_RUNNERS_PER_PAGE = 50;
// Sonido/vibración + cola sin señal (Orlan 2026-12-11): en la meta
// escanea sin mirar la pantalla. Cada llegada registrada (en línea o
// guardada en el teléfono) pita agudo y vibra corto; un rechazo
// (duplicado, QR inválido, carrera no iniciada) suena grave y vibra
// distinto. Si se cae la señal, el escaneo se guarda en localStorage
// con su hora exacta y se sube solo al volver la conexión.
let timingAudioCtx = null;
let timingScanQueueSyncing = false;
let timingScanQueueTimer = null;
let timingScanQueueOnlineHook = false;
let timingScanQueueNotice = '';

// Datos de la 12va. Carrera Atlética 6K CICE 2026 (flyer oficial):
// fecha confirmada 2026-12-20 (reprogramada del 13), salida 08:30.
const TM_DEFAULTS = { name: '12va. Carrera Atlética 6K CICE 2026', date: '2026-12-20', time: '08:30', location: 'Colegio de Ingenieros Civiles de Ensenada, A.C. (Calle Lisboa #53, Col. Ampliación Moderna)', distance: '6 km', organizer: 'Colegio de Ingenieros Civiles de Ensenada, A.C.' };
const TM_DEFAULT_CATS = ['Discapacidad', '15-19', '20-29', '30-39', '40-49', '50-59', '60-69', '70-79', 'CICE'];

function timingStartAtIso(dateVal, timeVal) {
  if (!dateVal || !timeVal) return null;
  const d = new Date(dateVal + 'T' + timeVal + ':00');
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

// La hora de inicio se guarda como instante UTC (ISO con Z); al
// mostrarla hay que convertirla a hora de Tijuana (America/Tijuana).
// NUNCA cortar el ISO con slice(11, 16): eso mostraba la hora UTC y
// 08:30 de Tijuana se veía como 16:30. También se usa para prellenar
// el campo de hora al editar: si se prellenara con la hora UTC, al
// guardar se corrompería el inicio (+8 h).
function timingStartTimeLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Tijuana', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  } catch (_) {
    // Sin soporte de zona en Intl: la hora local del teléfono (que
    // está en Tijuana) es la misma.
    const p = n => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }
}
// Estado del evento: Programada (sin iniciar) → En curso (iniciada,
// sin terminar) → Terminada. Salida escalonada (2026-12-19): con
// que haya iniciado Discapacidad ya está En curso, aunque la
// general todavía no salga.
function timingState(ev) {
  if (!ev) return 'Programada';
  if (ev.finishedAt) return 'Terminada';
  if (ev.startedAt || ev.disabilityStartedAt) return 'En curso';
  return 'Programada';
}
// ¿La categoría es Discapacidad? Sin importar mayúsculas/acentos,
// igual que en el servidor.
function timingIsDisabilityCategory(category) {
  const norm = String(category || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return norm.indexOf('discapacidad') !== -1;
}

async function loadTiming() {
  const box = $('#timingBox');
  if (!box) return;
  if (timingCurrentId) { stopTimingScan(); openTimingEvent(timingCurrentId); return; }
  try {
    const data = await api('/api/timing-events');
    const evs = data.events || [];
    box.innerHTML = `
    <div class="sec-field"><label class="sec-label" for="tmName">Nombre del evento</label><input id="tmName" value="${esc(TM_DEFAULTS.name)}"></div>
    <div class="sec-row3">
      <div class="sec-field"><label class="sec-label" for="tmDate">Fecha</label><input id="tmDate" type="date" value="${TM_DEFAULTS.date}"></div>
      <div class="sec-field"><label class="sec-label" for="tmTime">Hora de salida</label><input id="tmTime" type="time" value="${TM_DEFAULTS.time}"></div>
      <div class="sec-field"><label class="sec-label" for="tmDistance">Distancia</label><input id="tmDistance" value="${esc(TM_DEFAULTS.distance)}"></div>
    </div>
    <div class="sec-field"><label class="sec-label" for="tmLocation">Salida y meta</label><input id="tmLocation" value="${esc(TM_DEFAULTS.location)}"></div>
    <div class="sec-field"><label class="sec-label" for="tmOrganizer">Organizador</label><input id="tmOrganizer" value="${esc(TM_DEFAULTS.organizer)}"></div>
    <div class="sec-field"><label class="sec-label" for="tmCats">Categorías (una por línea)</label><textarea id="tmCats" rows="4">${TM_DEFAULT_CATS.join('\n')}</textarea></div>
    <button class="primary sec-btn-gold" onclick="createTimingEvent()">Crear evento de cronometraje</button>
    <p id="tmCreateStatus" class="muted"></p>
    <div class="sec-divider"></div>
    <div class="sec-subhead">Mis eventos de cronometraje</div>
    ${evs.length ? evs.map(e => `<div class="sec-kv"><span><strong>${esc(e.name)}</strong><br><span class="muted">${esc(e.eventDate || 'sin fecha')} · ${esc(e.distance || '')} · ${esc(e.location || '')}</span></span><span><button onclick="openTimingEvent(${Number(e.id)})">Abrir</button></span></div>`).join('') : '<p class="muted">Todavía no hay eventos de cronometraje.</p>'}`;
  } catch (e) { box.innerHTML = '<p class="error">' + esc(e.message || 'No se pudo cargar el cronometraje.') + '</p>'; }
}

async function createTimingEvent() {
  const st = $('#tmCreateStatus');
  const dateVal = $('#tmDate').value;
  const timeVal = $('#tmTime').value;
  const body = { name: ($('#tmName').value || '').trim(), eventDate: dateVal, startAt: timingStartAtIso(dateVal, timeVal), location: ($('#tmLocation').value || '').trim(), distance: ($('#tmDistance').value || '').trim(), organizer: ($('#tmOrganizer').value || '').trim(), categories: ($('#tmCats').value || '').split(/\n/).map(s => s.trim()).filter(Boolean) };
  if (!body.name) { if (st) st.textContent = 'Ponle un nombre al evento.'; return; }
  if (st) st.textContent = 'Creando evento…';
  try {
    const r = await api('/api/timing-event-create', { method: 'POST', body: JSON.stringify(body) });
    timingTab = 'runners';
    openTimingEvent(r.event.id);
  } catch (e) { if (st) st.textContent = e.message; }
}

async function openTimingEvent(id) {
  const box = $('#timingBox');
  if (!box) return;
  // Otro evento: la lista de corredores nace en la página 1 y sin
  // búsqueda. Reabrir el mismo evento conserva página y búsqueda.
  if (Number(id) !== Number(timingCurrentId)) { timingRunnerPage = 1; timingRunnerQuery = ''; }
  timingCurrentId = id;
  timingEditId = null;
  timingAutoCategory = '';
  try {
    timingCurrent = await api('/api/timing-event-get?id=' + Number(id));
    renderTimingDetail();
    // Al abrir el evento se intenta subir lo que haya quedado en la
    // cola sin señal (y queda armado el reintento al volver la red).
    timingStartScanQueueSync();
  } catch (e) { box.innerHTML = '<p class="error">' + esc(e.message || 'No se pudo abrir el evento.') + '</p><button class="secondary" onclick="timingCurrentId=null;timingCurrent=null;loadTiming()">‹ Volver</button>'; }
}
async function refreshTimingEvent() {
  if (!timingCurrentId) return;
  // Sin modo edición fantasma: el re-render reconstruye el
  // formulario vacío en modo "Agregar corredor", así que el estado
  // de edición se resetea para que coincida con lo que se ve. Si no,
  // "Agregar corredor" llamaba en silencio update con un runnerId
  // viejo y el servidor respondía "Ese corredor no es de este
  // evento."
  timingEditId = null;
  timingAutoCategory = '';
  // La página y la búsqueda de la lista NO se resetean aquí: se
  // conservan para que guardar un corredor no regrese a Orlan a la
  // página 1 (timingRunnerListHtml ajusta la página si ya no
  // existe).
  try { timingCurrent = await api('/api/timing-event-get?id=' + Number(timingCurrentId)); renderTimingDetail(); } catch (_) {}
}
function timingShowTab(tab) {
  timingTab = tab;
  ['runners', 'scan', 'results'].forEach(t => {
    const el = document.getElementById('tmTab-' + t);
    if (el) el.classList.toggle('hidden', t !== tab);
  });
  document.querySelectorAll('[data-tmtab]').forEach(b => {
    const on = b.dataset.tmtab === tab;
    b.classList.toggle('primary', on);
    b.classList.toggle('secondary', !on);
  });
  if (tab === 'scan') timingStartScanQueueSync();
  else { stopTimingScan(); timingStopScanQueueSync(); }
}

function renderTimingDetail() {
  const box = $('#timingBox');
  if (!box || !timingCurrent) return;
  // El detalle se reconstruye completo (formulario vacío, botón
  // "Agregar corredor"): el estado de edición nace reseteado para
  // que coincida con lo que se ve en pantalla.
  timingEditId = null;
  timingAutoCategory = '';
  const ev = timingCurrent.event;
  const runners = timingCurrent.runners || [];
  const results = timingCurrent.results || [];
  const state = timingState(ev);
  // Lugar y organizador en líneas separadas con etiqueta; si el
  // nombre del organizador ya viene dentro del lugar, no se repite.
  const orgLine = (ev.organizer && String(ev.location || '').indexOf(ev.organizer) === -1) ? '<br>Organiza: ' + esc(ev.organizer) : '';
  const arrivals = results.filter(r => !r.dnf).length;
  // Salida escalonada: Discapacidad sale primero, la general 2-3
  // min después. Botones según qué oleada ya inició.
  const timingStatusHtml = state === 'Terminada'
    ? '<p><span class="sec-pill">✅ Carrera terminada</span></p>'
    : ev.startedAt
      ? '<p class="muted">⏳ Carrera en curso · general inició ' + esc(timingStartTimeLocal(ev.startedAt)) + ' h' + (ev.disabilityStartedAt ? ' · discapacidad inició ' + esc(timingStartTimeLocal(ev.disabilityStartedAt)) + ' h' : '') + '</p>'
      : ev.disabilityStartedAt
        ? '<p class="muted">♿ Discapacidad en curso · inició ' + esc(timingStartTimeLocal(ev.disabilityStartedAt)) + ' h · la general todavía no inicia</p>'
        : '<p class="muted">📅 Carrera programada · todavía no inicia</p>';
  const timingStartButtonsHtml = state === 'Terminada'
    ? '<button class="secondary" onclick="reopenTimingEvent()">Reabrir carrera</button>'
    : ev.startedAt
      ? '<button class="primary sec-btn-gold" onclick="finishTimingEvent()">Finalizar carrera</button>'
      : ev.disabilityStartedAt
        ? '<button class="primary sec-btn-gold" onclick="startTimingEvent(this, \'general\')">Iniciar general</button>'
        : '<button class="secondary" onclick="startTimingEvent(this, \'discapacidad\')">Iniciar discapacidad</button>'
          + '<button class="primary sec-btn-gold" onclick="startTimingEvent(this)">Iniciar carrera</button>';
  const dnfCount = results.filter(r => r.dnf).length;
  box.innerHTML = `
  <button class="secondary" onclick="timingCurrentId=null;timingCurrent=null;loadTiming()">‹ Todos los eventos</button>
  <h3>${esc(ev.name)}</h3>
  <p class="muted">${esc(ev.eventDate || 'sin fecha')}${ev.startAt ? ' · salida ' + esc(timingStartTimeLocal(ev.startAt)) + ' h' : ' · sin hora de inicio'} · ${esc(ev.distance || '')}<br>Lugar: ${esc(ev.location || 'sin lugar')}${orgLine}</p>
  <p class="muted">${runners.length} corredores · ${arrivals} llegadas registradas${dnfCount ? ' · ' + dnfCount + ' DNF' : ''}</p>
  ${timingStatusHtml}
  <label class="row" style="align-items:flex-start;gap:10px;cursor:pointer"><input type="checkbox" id="tmPublicLookup" ${ev.publicLookup ? 'checked' : ''} onchange="toggleTimingPublicLookup(this)" style="width:22px;height:22px;margin-top:2px"><span><strong>Consulta pública de tiempos</strong><br><span class="muted">Si está encendida, los corredores pueden ver su tiempo por dorsal en onlyclick.com.mx/?tiempos=1 (el QR de la meta), sin cuenta.</span></span></label>
  <p id="tmPublicLookupStatus" class="muted"></p>
  <div class="row">
    ${timingStartButtonsHtml}
    <button class="secondary" onclick="shareTimingWhatsApp()">Compartir por WhatsApp</button>
  </div>
  <p id="tmScanQueueBanner" class="muted" style="display:none"></p>
  <div class="row">
    <button data-tmtab="runners" class="${timingTab === 'runners' ? 'primary' : 'secondary'}" onclick="timingShowTab('runners')">Corredores</button>
    <button data-tmtab="scan" class="${timingTab === 'scan' ? 'primary' : 'secondary'}" onclick="timingShowTab('scan')">Escanear en meta</button>
    <button data-tmtab="results" class="${timingTab === 'results' ? 'primary' : 'secondary'}" onclick="timingShowTab('results')">Resultados</button>
  </div>
  <div id="tmTab-runners" class="${timingTab === 'runners' ? '' : 'hidden'}">${timingRunnersHtml(ev, runners)}</div>
  <div id="tmTab-scan" class="${timingTab === 'scan' ? '' : 'hidden'}">${timingScanHtml(ev)}</div>
  <div id="tmTab-results" class="${timingTab === 'results' ? '' : 'hidden'}">${timingResultsHtml(ev, results)}</div>
  <div class="sec-divider"></div>
  <button class="secondary" onclick="toggleTimingEdit()">Editar evento y categorías</button>
  <div id="tmEditBox" class="hidden">${timingEditHtml(ev)}</div>
  <p></p>
  <button class="secondary" onclick="deleteTimingEvent()">Borrar este evento</button>
  <p id="tmStatus" class="muted"></p>`;
  timingUpdateScanQueueUi();
}

function timingRunnersHtml(ev, runners) {
  const cats = ev.categories || [];
  const datalist = cats.length ? `<datalist id="tmCatList">${cats.map(c => `<option value="${esc(c)}">`).join('')}</datalist>` : '';
  return `
  <div class="sec-subhead">Generar dorsales</div>
  <p class="muted">Crea los dorsales 1..N de un clic (sin nombre; los llenas después al capturar los formatos). Si ya hay algunos, solo agrega los que faltan.</p>
  <div class="row"><input id="tmGenCount" type="number" value="450" min="1" max="2000" style="width:110px"><button class="primary" onclick="timingGenerateBibs()">Generar dorsales</button></div>
  <p id="tmGenStatus" class="muted"></p>
  <div class="sec-divider"></div>
  <div class="sec-subhead">Agregar un corredor</div>
  <p class="muted">Mismos campos que el formato en papel. Sin playera: no hay playera en este evento. Si el dorsal ya existe (generado), se guardan sus datos. La categoría se llena sola según la edad; CICE o Discapacidad se ponen a mano.</p>
  <div class="sec-row3">
    <div class="sec-field"><label class="sec-label">Dorsal</label><input id="tmBib" type="number" inputmode="numeric" placeholder="Ej. 12"></div>
    <div class="sec-field"><label class="sec-label">Nombre</label><input id="tmRunnerName" placeholder="Nombre completo"></div>
    <div class="sec-field"><label class="sec-label">Sexo (F/V)</label><select id="tmGender"><option value="">—</option><option value="F">F</option><option value="V">V</option></select></div>
  </div>
  <div class="sec-row3">
    <div class="sec-field"><label class="sec-label">Edad</label><input id="tmAge" type="number" inputmode="numeric" placeholder="Ej. 34" oninput="timingAgeTyped()"></div>
    <div class="sec-field"><label class="sec-label">Categoría</label><input id="tmCategory" list="tmCatList" placeholder="Ej. 30-39" oninput="timingCategoryTyped()">${datalist}</div>
    <div class="sec-field"><label class="sec-label">Teléfono (opcional)</label><input id="tmPhone" inputmode="tel" placeholder="Ej. 6461234567"></div>
  </div>
  <div class="row"><button class="primary" id="tmAddBtn" onclick="timingAddRunner()">Agregar corredor</button><button class="secondary hidden" id="tmCancelEdit" onclick="timingCancelEdit()">Cancelar edición</button></div>
  <p id="tmAddStatus" class="muted"></p>
  <div class="sec-divider"></div>
  <div class="sec-subhead">Carga masiva</div>
  <p class="muted">Pega una línea por corredor, en este orden: dorsal, nombre, sexo, edad, categoría, teléfono. Si el dorsal ya existe, se actualizan sus datos. La categoría puede ir vacía: se pone sola según la edad.</p>
  <textarea id="tmBulk" rows="4" placeholder="12, Ana López, F, 17, 15-19, 6461234567&#10;13, Juan Pérez, V, 34, 30-39,"></textarea>
  <button class="primary" onclick="timingBulkRunners()">Cargar lista</button>
  <p id="tmBulkStatus" class="muted"></p>
  <div class="sec-divider"></div>
  <div class="sec-subhead">Corredores (${runners.length})</div>
  <input id="tmSearch" value="${esc(timingRunnerQuery)}" placeholder="Buscar dorsal o nombre…" oninput="timingFilterRunners()">
  <div id="tmRunnerList">${timingRunnerListHtml(runners)}</div>`;
}
function timingRunnerRows(runners) {
  if (!runners.length) return '<p class="muted">Todavía no hay corredores. Genera los dorsales o agrégalos a mano.</p>';
  return runners.map(r => `<div class="sec-kv tm-runner" data-bib="${Number(r.bib)}" data-name="${esc((r.name || '').toLowerCase())}"><span><strong>#${Number(r.bib)}</strong> ${esc(r.name || '(sin nombre)')}<br><span class="muted">${esc(r.gender || '—')} · ${r.age != null ? r.age + ' años' : 'sin edad'} · ${esc(r.category || 'sin categoría')}${r.phone ? ' · ' + esc(r.phone) : ''}</span></span><span><button onclick="timingEditRunner(${Number(r.id)})">Editar</button> <button onclick="timingDeleteRunner(${Number(r.id)})">Borrar</button></span></div>`).join('');
}
// El buscador filtra sobre TODOS los corredores del evento, no solo
// sobre la página visible. Dorsal: contiene el texto buscado, y
// "001" también encuentra el dorsal 1.
function timingFilteredRunners(runners) {
  const q = String(timingRunnerQuery || '').trim().toLowerCase();
  const all = runners || [];
  if (!q) return all;
  return all.filter(r => String(Number(r.bib)).includes(q) || (/^\d+$/.test(q) && Number(r.bib) === Number(q)) || String(r.name || '').toLowerCase().includes(q));
}
function timingRunnerPaginationHtml(total, page, pages, start, end) {
  if (total <= TM_RUNNERS_PER_PAGE) return '';
  return `<div class="row tm-pagination" style="align-items:center;margin:8px 0"><button class="secondary" style="flex:0 0 auto;min-width:0" onclick="timingChangeRunnerPage(-1)"${page <= 1 ? ' disabled' : ''}>Anterior</button><span class="muted" style="flex:1;min-width:120px;text-align:center">${start}-${end} de ${total} · Página ${page} de ${pages}</span><button class="secondary" style="flex:0 0 auto;min-width:0" onclick="timingChangeRunnerPage(1)"${page >= pages ? ' disabled' : ''}>Siguiente</button></div>`;
}
// Lista de corredores de 50 en 50 (controles arriba y abajo para no
// tener que bajar toda la página para avanzar). La página guardada
// se ajusta si ya no existe (p. ej. tras borrar corredores).
function timingRunnerListHtml(runners) {
  const all = runners || [];
  if (!all.length) return '<p class="muted">Todavía no hay corredores. Genera los dorsales o agrégalos a mano.</p>';
  const filtered = timingFilteredRunners(all);
  if (!filtered.length) {
    timingRunnerPage = 1;
    return '<p class="muted">No hay corredores que coincidan con la búsqueda.</p>';
  }
  const pages = Math.ceil(filtered.length / TM_RUNNERS_PER_PAGE);
  timingRunnerPage = Math.min(Math.max(1, Math.floor(Number(timingRunnerPage)) || 1), pages);
  const start = (timingRunnerPage - 1) * TM_RUNNERS_PER_PAGE;
  const pageRunners = filtered.slice(start, start + TM_RUNNERS_PER_PAGE);
  const controls = timingRunnerPaginationHtml(filtered.length, timingRunnerPage, pages, start + 1, start + pageRunners.length);
  return controls + timingRunnerRows(pageRunners) + controls;
}
// Al cambiar la búsqueda se vuelve a la página 1 de las
// coincidencias. Solo se re-renderiza la lista: el buscador no
// pierde el foco ni el formulario de arriba se toca.
function timingFilterRunners() {
  const input = $('#tmSearch');
  timingRunnerQuery = input ? (input.value || '') : '';
  timingRunnerPage = 1;
  const list = $('#tmRunnerList');
  if (list) list.innerHTML = timingRunnerListHtml((timingCurrent && timingCurrent.runners) || []);
}
function timingChangeRunnerPage(delta) {
  timingRunnerPage = (Math.floor(Number(timingRunnerPage)) || 1) + (Number(delta) || 0);
  const list = $('#tmRunnerList');
  if (!list) return;
  list.innerHTML = timingRunnerListHtml((timingCurrent && timingCurrent.runners) || []);
  const search = $('#tmSearch');
  if (search && search.scrollIntoView) search.scrollIntoView({ block: 'start' });
}
async function timingGenerateBibs() {
  const st = $('#tmGenStatus');
  const count = Math.floor(Number(($('#tmGenCount') || {}).value)) || 450;
  if (st) st.textContent = 'Generando dorsales…';
  try {
    const r = await api('/api/timing-runners-generate', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, count }) });
    if (st) st.textContent = 'Listo: ' + r.created + ' dorsales nuevos (ya había ' + r.skipped + '). Total: ' + r.total + '.';
    refreshTimingEvent();
  } catch (e) { if (st) st.textContent = e.message; }
}
// Categoría automática según la edad (Orlan 2026-12-10): de las
// categorías del evento, las de forma "NN-NN" son bandas de edad.
// Al escribir la edad se llena sola la categoría (38 → 30-39). Si
// Orlan escribió una a mano (CICE, Discapacidad), no se le pisa:
// solo se autollena si el campo está vacío o trae la banda que el
// propio autollenado puso antes.
function timingCategoryForAge(categories, age) {
  if ((categories || []).some(c => String(c || '').trim().toLowerCase() === 'general')) return 'General';
  if (age == null || age === '' || !Number.isFinite(Number(age))) return '';
  const a = Number(age);
  for (const c of categories || []) {
    const m = /^\s*(\d{1,3})\s*-\s*(\d{1,3})\s*$/.exec(String(c || ''));
    if (m && a >= Number(m[1]) && a <= Number(m[2])) return String(c).trim();
  }
  return '';
}
function timingAgeTyped() {
  const ageEl = document.getElementById('tmAge');
  const catEl = document.getElementById('tmCategory');
  if (!ageEl || !catEl) return;
  const current = String(catEl.value || '').trim();
  if (current && current !== timingAutoCategory) return; // manual: no pisar
  const cats = (timingCurrent && timingCurrent.event && timingCurrent.event.categories) || TM_DEFAULT_CATS;
  const band = timingCategoryForAge(cats, ageEl.value);
  catEl.value = band;
  timingAutoCategory = band;
}
function timingCategoryTyped() {
  const catEl = document.getElementById('tmCategory');
  if (!catEl) return;
  // Si Orlan cambia la categoría a mano, deja de ser del autollenado.
  if (String(catEl.value || '').trim() !== timingAutoCategory) timingAutoCategory = '';
}
async function timingAddRunner() {
  const st = $('#tmAddStatus');
  const body = { eventId: timingCurrentId, bib: Number(($('#tmBib') || {}).value), name: ($('#tmRunnerName') || {}).value || '', gender: ($('#tmGender') || {}).value || '', age: ($('#tmAge') || {}).value || '', category: ($('#tmCategory') || {}).value || '', phone: ($('#tmPhone') || {}).value || '' };
  if (!body.bib) { if (st) st.textContent = 'Escribe el dorsal.'; return; }
  const editing = !!timingEditId;
  if (st) st.textContent = editing ? 'Guardando cambios…' : 'Agregando corredor…';
  try {
    let r;
    if (editing) r = await api('/api/timing-runner-update', { method: 'POST', body: JSON.stringify({ ...body, runnerId: timingEditId }) });
    else r = await api('/api/timing-runner-add', { method: 'POST', body: JSON.stringify(body) });
    // Agregar es upsert: si el dorsal ya existía (generado), el
    // servidor actualiza sus datos y responde updated: true.
    if (st) st.textContent = (editing || r.updated ? 'Datos guardados: ' : 'Corredor agregado: ') + 'dorsal ' + r.runner.bib + (r.runner.name ? ' · ' + r.runner.name : '') + '.';
    timingEditId = null;
  timingAutoCategory = '';
    refreshTimingEvent();
  } catch (e) { if (st) st.textContent = e.message; }
}
function timingEditRunner(runnerId) {
  const r = (timingCurrent.runners || []).find(x => Number(x.id) === Number(runnerId));
  if (!r) return;
  timingEditId = r.id;
  timingAutoCategory = '';
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? '' : v; };
  set('tmBib', r.bib); set('tmRunnerName', r.name); set('tmGender', r.gender); set('tmAge', r.age); set('tmCategory', r.category); set('tmPhone', r.phone);
  const bibEl = document.getElementById('tmBib'); if (bibEl) bibEl.disabled = true;
  const btn = $('#tmAddBtn'); if (btn) btn.textContent = 'Guardar cambios';
  const cancel = $('#tmCancelEdit'); if (cancel) cancel.classList.remove('hidden');
  const st = $('#tmAddStatus'); if (st) st.textContent = 'Editando dorsal ' + r.bib + '.';
  const bibInput = document.getElementById('tmBib'); if (bibInput) bibInput.scrollIntoView({ block: 'center' });
}
function timingCancelEdit() {
  timingEditId = null;
  timingAutoCategory = '';
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('tmBib', ''); set('tmRunnerName', ''); set('tmGender', ''); set('tmAge', ''); set('tmCategory', ''); set('tmPhone', '');
  const bibEl = document.getElementById('tmBib'); if (bibEl) bibEl.disabled = false;
  const btn = $('#tmAddBtn'); if (btn) btn.textContent = 'Agregar corredor';
  const cancel = $('#tmCancelEdit'); if (cancel) cancel.classList.add('hidden');
}
async function timingDeleteRunner(runnerId) {
  if (!confirm('¿Borrar este corredor? Si ya tiene tiempo registrado, primero borra su escaneo en Resultados.')) return;
  try { await api('/api/timing-runner-delete', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, runnerId }) }); refreshTimingEvent(); }
  catch (e) { alert(e.message); }
}
async function timingBulkRunners() {
  const st = $('#tmBulkStatus');
  const lines = ($('#tmBulk') || {}).value || '';
  if (!lines.trim()) { if (st) st.textContent = 'Pega la lista primero.'; return; }
  if (st) st.textContent = 'Cargando lista…';
  try {
    const r = await api('/api/timing-runners-bulk', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, lines }) });
    let msg = 'Listo: ' + r.created + ' nuevos y ' + (r.updated || 0) + ' actualizados de ' + r.total + ' líneas.';
    if (r.errors && r.errors.length) msg += ' Errores: ' + r.errors.slice(0, 5).map(e => 'línea ' + e.line + ' (' + e.reason + ')').join(', ') + (r.errors.length > 5 ? ' y ' + (r.errors.length - 5) + ' más.' : '');
    if (st) st.textContent = msg;
    refreshTimingEvent();
  } catch (e) { if (st) st.textContent = e.message; }
}


// ---- Cola de escaneos sin señal + sonido/vibración ----
// La cola vive en localStorage (sobrevive recargar la página) y cada
// entrada lleva su eventId: es por evento. Formato de entrada:
// { id, eventId, bib, code, scannedAt } con la hora exacta del
// escaneo en el teléfono, para que el tiempo final sea el del cruce
// aunque se suba minutos después.
function timingScanQueueLoad() {
  try {
    const raw = localStorage.getItem('onlyclick_timing_scan_queue_v1');
    const q = raw ? JSON.parse(raw) : [];
    return Array.isArray(q) ? q.filter(e => e && e.eventId != null && e.scannedAt) : [];
  } catch (_) { return []; }
}
function timingScanQueueSave(queue) {
  try { localStorage.setItem('onlyclick_timing_scan_queue_v1', JSON.stringify(queue || [])); return true; }
  catch (_) { return false; }
}
function timingBibFromScanEntry(entry) {
  if (!entry) return null;
  if (entry.bib != null && String(entry.bib).trim() !== '') {
    const b = Number(entry.bib);
    return Number.isFinite(b) && b >= 1 ? Math.floor(b) : null;
  }
  const m = String(entry.code || '').trim().match(/^OC-T-(\d+)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 ? n : null;
}
function timingScanQueueCount(eventId) {
  const q = timingScanQueueLoad();
  if (eventId == null) return q.length;
  return q.filter(e => Number(e.eventId) === Number(eventId)).length;
}
function timingScanQueueText(n) {
  if (n === 1) return '1 escaneo esperando señal, se sube solo';
  return n + ' escaneos esperando señal, se suben solos';
}
function timingScanQueueAdd(entry) {
  const queue = timingScanQueueLoad();
  const bib = timingBibFromScanEntry(entry);
  const dup = queue.some(e => Number(e.eventId) === Number(entry.eventId) && timingBibFromScanEntry(e) === bib);
  if (dup) return false;
  queue.push(entry);
  return timingScanQueueSave(queue);
}
function timingScanQueueRemove(id) {
  timingScanQueueSave(timingScanQueueLoad().filter(e => e.id !== id));
}
function timingScanQueueId() {
  return 'q' + Date.now() + '-' + Math.floor(Math.random() * 1000000000);
}
function timingUpdateScanQueueUi() {
  const n = timingScanQueueCount(timingCurrentId);
  const parts = [];
  if (n > 0) parts.push('⏳ ' + timingScanQueueText(n) + '.');
  if (timingScanQueueNotice) parts.push(timingScanQueueNotice);
  const text = parts.join(' ');
  const status = document.getElementById('tmScanQueueStatus');
  if (status) status.textContent = text;
  const banner = document.getElementById('tmScanQueueBanner');
  if (banner) { banner.textContent = text; banner.style.display = text ? '' : 'none'; }
  return n;
}
// El AudioContext nace/reactiva con el toque en "Escanear con
// cámara" (gesto del usuario, requisito del navegador). Sin archivo
// de audio: oscilador WebAudio. Si el teléfono no soporta audio o
// vibración, no truena: simplemente no suena.
function timingEnsureScanAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!timingAudioCtx) timingAudioCtx = new AC();
    if (timingAudioCtx.state === 'suspended' && timingAudioCtx.resume) timingAudioCtx.resume();
    return timingAudioCtx;
  } catch (_) { return null; }
}
// ok=true: pitido corto agudo + vibración corta (llegada registrada
// o guardada en la cola). ok=false: tono grave más largo + vibración
// doble (rechazo), para distinguir sin mirar la pantalla.
function timingScanFeedback(ok) {
  try { if (navigator.vibrate) navigator.vibrate(ok ? 70 : [140, 70, 140]); } catch (_) {}
  try {
    const ctx = timingAudioCtx || timingEnsureScanAudio();
    if (!ctx || !ctx.createOscillator) return;
    if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const t = ctx.currentTime || 0;
    const dur = ok ? 0.14 : 0.38;
    osc.type = ok ? 'sine' : 'sawtooth';
    osc.frequency.value = ok ? 1568 : 196;
    gain.gain.setValueAtTime(0.18, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + dur);
  } catch (_) {}
}
// Error de red = fetch rechazó (sin señal) o el navegador dice que
// está offline. Un error HTTP trae status (lo adjunta api()) y NO se
// encola: es un rechazo del servidor (duplicado, QR inválido...).
function timingIsNetworkError(e) {
  if (!e) return false;
  if (e.status) return false;
  try { if (navigator.onLine === false) return true; } catch (_) {}
  const msg = String(e.message || e);
  return e.name === 'TypeError' || /failed to fetch|network|load failed|sin conexión|offline/i.test(msg);
}
function timingShowQueuedScan(entry) {
  const bib = timingBibFromScanEntry(entry);
  const runner = ((timingCurrent && timingCurrent.runners) || []).find(r => Number(r.bib) === bib) || {};
  const box = $('#tmScanResult');
  const st = $('#tmScanStatus');
  if (st) st.textContent = timingScanQueueText(timingScanQueueCount(timingCurrentId)) + '.';
  if (!box) return;
  box.innerHTML = '<div class="sec-card" style="text-align:center">'
    + '<div style="font-size:44px;font-weight:800">#' + Number(bib) + '</div>'
    + '<div style="font-size:18px"><strong>' + esc(runner.name || '(sin nombre)') + '</strong>' + (runner.category ? ' · ' + esc(runner.category) : '') + '</div>'
    + '<div style="font-size:20px;font-weight:700">💾 Guardado en el teléfono</div>'
    + '<div class="muted">Sin señal: ' + esc(timingScanQueueText(timingScanQueueCount(timingCurrentId))) + '.</div>'
    + '</div>';
}
// Registra UN escaneo. En línea: POST directo con su hora exacta.
// Sin señal: se encola en localStorage y se confirma igual (pitido
// agudo), porque la llegada ya quedó guardada con su hora. Rechazo
// del servidor: tono grave y mensaje. fromQueue=true es la subida de
// un escaneo guardado: sin pitidos (ya se confirmó al escanear), un
// duplicado se descarta de la cola con aviso y otro rechazo se queda
// en la cola con aviso, sin atorarla.
async function timingSubmitScan(entry, fromQueue) {
  const st = $('#tmScanStatus');
  const bib = timingBibFromScanEntry(entry);
  if (!bib) {
    const msg = 'Ese QR no es de cronometraje: tiene que decir OC-T-<dorsal> (ej. OC-T-123).';
    if (!fromQueue) { timingScanFeedback(false); if (st) st.textContent = msg; }
    return { ok: false, error: new Error(msg) };
  }
  if (!fromQueue && timingCurrent && Number(entry.eventId) === Number(timingCurrentId)) {
    const ev = timingCurrent.event || {};
    // Salida escalonada: cada oleada se bloquea por separado. El
    // corredor se busca por dorsal para saber su categoría; si no
    // se conoce, decide el servidor.
    const runner = (timingCurrent.runners || []).find(r => Number(r.bib) === Number(bib));
    const disabilityWave = runner ? timingIsDisabilityCategory(runner.category) : null;
    let msg = '';
    if (ev.finishedAt) msg = 'Esta carrera ya terminó: el escaneo está cerrado.';
    else if (disabilityWave === true && !ev.disabilityStartedAt) msg = 'Primero inicia discapacidad: pica "Iniciar discapacidad" para arrancar su reloj.';
    else if (disabilityWave === false && !ev.startedAt) msg = 'La general todavía no inicia: pica "Iniciar general" cuando salga. Ahorita solo se registran llegadas de Discapacidad.';
    else if (disabilityWave === null && !ev.startedAt && !ev.disabilityStartedAt) msg = 'Primero inicia la carrera: pica "Iniciar discapacidad" o "Iniciar carrera" para arrancar el reloj.';
    if (msg) {
      timingScanFeedback(false);
      if (st) st.textContent = msg;
      return { ok: false, error: new Error(msg) };
    }
  }
  if (st && !fromQueue) st.textContent = 'Registrando llegada…';
  try {
    const body = { eventId: entry.eventId, scannedAt: entry.scannedAt };
    if (entry.code) body.code = entry.code; else body.bib = bib;
    const r = await api('/api/timing-scan', { method: 'POST', body: JSON.stringify(body) });
    if (fromQueue) {
      timingScanQueueRemove(entry.id);
    } else {
      timingScanFeedback(true);
      timingShowScanResult(r);
    }
    timingUpdateScanQueueUi();
    if (Number(entry.eventId) === Number(timingCurrentId)) refreshTimingScanList();
    return { ok: true, queued: false, result: r };
  } catch (e) {
    if (timingIsNetworkError(e)) {
      if (fromQueue) return { ok: false, queued: true, network: true, error: e };
      if (!timingScanQueueAdd(entry)) {
        timingScanFeedback(false);
        if (st) st.textContent = 'El dorsal ' + bib + ' ya está guardado esperando señal.';
        timingUpdateScanQueueUi();
        return { ok: false, queued: true, duplicateQueued: true, error: e };
      }
      timingScanFeedback(true);
      timingShowQueuedScan(entry);
      timingUpdateScanQueueUi();
      return { ok: true, queued: true };
    }
    const msg = (e && e.message) || 'No se pudo registrar la llegada.';
    if (fromQueue) {
      if (/ya tiene su llegada registrada/.test(msg)) {
        timingScanQueueRemove(entry.id);
        timingScanQueueNotice = 'El dorsal ' + bib + ' ya tenía su llegada registrada: el escaneo guardado se descartó.';
        timingUpdateScanQueueUi();
        if (Number(entry.eventId) === Number(timingCurrentId)) refreshTimingScanList();
        return { ok: false, discarded: true, error: e };
      }
      timingScanQueueNotice = 'No se pudo subir el dorsal ' + bib + ': ' + msg;
      timingUpdateScanQueueUi();
      return { ok: false, queued: true, error: e };
    }
    timingScanFeedback(false);
    if (st) st.textContent = msg;
    return { ok: false, error: e };
  }
}
// Sube la cola en orden. Si sigue sin señal se detiene en el primer
// error de red (los demás esperan); un duplicado se descarta y se
// sigue con el siguiente, sin atorarse.
async function timingSyncScanQueue() {
  if (timingScanQueueSyncing) return { uploaded: 0, discarded: 0, pending: timingScanQueueCount() };
  const queue = timingScanQueueLoad();
  if (!queue.length) { timingUpdateScanQueueUi(); return { uploaded: 0, discarded: 0, pending: 0 }; }
  timingScanQueueSyncing = true;
  let uploaded = 0;
  let discarded = 0;
  try {
    for (const entry of queue) {
      const r = await timingSubmitScan(entry, true);
      if (r.ok && !r.queued) uploaded++;
      else if (r.discarded) discarded++;
      else if (r.network) break;
    }
  } finally {
    timingScanQueueSyncing = false;
  }
  if (uploaded && discarded) timingScanQueueNotice = 'Se subieron ' + uploaded + ' escaneos que esperaban señal y se descartó ' + discarded + ' duplicado.';
  else if (uploaded) timingScanQueueNotice = uploaded === 1 ? 'Se subió 1 escaneo que esperaba señal.' : 'Se subieron ' + uploaded + ' escaneos que esperaban señal.';
  timingUpdateScanQueueUi();
  if ((uploaded || discarded) && timingCurrentId) refreshTimingScanList();
  return { uploaded: uploaded, discarded: discarded, pending: timingScanQueueCount() };
}
// Reintentos automáticos: al volver la conexión (evento online),
// cada 15 s mientras esté en la pestaña de escaneo, y al abrir el
// evento (openTimingEvent llama a esta función).
function timingStartScanQueueSync() {
  try {
    if (!timingScanQueueOnlineHook && window.addEventListener) {
      timingScanQueueOnlineHook = true;
      window.addEventListener('online', function () { timingSyncScanQueue(); });
    }
  } catch (_) {}
  timingSyncScanQueue();
  if (timingScanQueueTimer) return;
  try {
    timingScanQueueTimer = setInterval(function () {
      if (timingTab === 'scan') timingSyncScanQueue();
    }, 15000);
  } catch (_) {}
}
function timingStopScanQueueSync() {
  if (timingScanQueueTimer) { clearInterval(timingScanQueueTimer); timingScanQueueTimer = null; }
}
// Aviso antes de finalizar o compartir con escaneos todavía en el
// teléfono: esos resultados aún no están en el servidor.
function timingConfirmPendingScans(action) {
  const n = timingScanQueueCount(timingCurrentId);
  if (!n) return true;
  return confirm('Todavía hay ' + timingScanQueueText(n) + '. Si ' + action + ' ahora, esos resultados todavía no están en el servidor. ¿Quieres seguir de todos modos?');
}

function timingScanHtml(ev) {
  if (ev.finishedAt) return `<p><span class="sec-pill">✅ Carrera terminada</span></p><p class="muted">El escaneo está cerrado: ya no se registran más llegadas. Si fue por error, reabre la carrera con el botón de arriba. Los resultados están en la pestaña Resultados.</p>`;
  if (!ev.startedAt && !ev.disabilityStartedAt) return `<p class="muted">📅 La carrera todavía no inicia.</p><p class="muted">Primero inicia la salida: pica "Iniciar discapacidad" cuando salga esa categoría, o "Iniciar carrera" para la general; después de eso se pueden registrar las llegadas.</p>`;
  return `
  ${!ev.startedAt && ev.disabilityStartedAt ? '<p class="muted">♿ Discapacidad en curso · inició ' + esc(timingStartTimeLocal(ev.disabilityStartedAt)) + ' h. La general todavía no inicia: ahorita solo se registran llegadas de Discapacidad. Cuando salga la general, pica "Iniciar general" arriba.</p>' : ''}
  <p class="muted">Apunta la cámara al QR de la calcomanía del dorsal. La cámara sigue escaneando: cada QR nuevo registra su llegada. También puedes escribir el código (OC-T-123) o el dorsal a mano. Un solo registro por dorsal. Cada llegada pita y vibra; si se cae la señal, el escaneo se guarda en el teléfono y se sube solo.</p>
  <div id="tmScanOverlay">
    <video id="tmVideo" playsinline style="display:none;width:100%;max-width:480px;border-radius:8px"></video>
    <div id="tmScanControls" style="display:none">
      <div style="position:absolute;top:0;left:0;right:0;display:flex;justify-content:space-between;align-items:center;padding:14px;gap:10px">
        <button class="secondary" style="font-size:18px;padding:12px 18px" onclick="stopTimingScan()">← Regresar</button>
        <span id="tmZoomBtns" style="display:none"><button class="secondary" style="font-size:22px;padding:10px 18px" onclick="timingScanZoomStep(-1)" aria-label="Alejar">−</button> <button class="secondary" style="font-size:22px;padding:10px 18px" onclick="timingScanZoomStep(1)" aria-label="Acercar">+</button></span>
      </div>
      <div style="position:absolute;left:0;right:0;bottom:0;padding:14px">
        <div id="tmScanLast" style="display:none;background:rgba(0,0,0,.65);color:#fff;border-radius:10px;padding:10px 14px;margin-bottom:10px;text-align:center;font-size:18px"></div>
        <div style="display:flex;gap:10px">
          <button class="secondary" style="flex:1;font-size:17px;padding:14px 8px" onclick="shareTimingWhatsApp()">WhatsApp avance</button>
          <button class="primary sec-btn-gold" style="flex:1;font-size:17px;padding:14px 8px" onclick="timingFinishFromScan()">Finalizar carrera</button>
        </div>
      </div>
    </div>
  </div>
  <div class="row"><button class="primary" onclick="scanTimingQr()">Escanear con cámara</button><button class="secondary" onclick="stopTimingScan()">Parar cámara</button></div>
  <div class="sec-row3">
    <div class="sec-field"><label class="sec-label">Código QR</label><input id="tmCode" placeholder="OC-T-123" autocomplete="off"></div>
    <div class="sec-field"><label class="sec-label">o dorsal</label><input id="tmScanBib" type="number" inputmode="numeric" placeholder="Ej. 123"></div>
    <div class="sec-field"><label class="sec-label">&nbsp;</label><button class="primary" onclick="timingScanManual()">Registrar llegada</button></div>
  </div>
  <div id="tmScanResult"></div>
  <p id="tmScanQueueStatus" class="muted"></p>
  <p id="tmScanStatus" class="muted"></p>
  <div class="sec-divider"></div>
  <div class="sec-subhead">Últimas llegadas</div>
  <div id="tmRecentList">${timingRecentHtml()}</div>`;
}
function timingRecentHtml() {
  const results = (timingCurrent && timingCurrent.results) || [];
  const recent = results.filter(r => !r.dnf && r.scannedAt).slice().sort((a, b) => String(b.scannedAt || '').localeCompare(String(a.scannedAt || ''))).slice(0, 8);
  if (!recent.length) return '<p class="muted">Todavía no hay llegadas registradas.</p>';
  return recent.map(r => `<div class="sec-kv"><span><strong>#${Number(r.bib)}</strong> ${esc(r.name || '(sin nombre)')} · ${esc(r.finishTime || 'sin hora de inicio')}</span><span class="muted">Lugar ${r.position != null ? r.position : '—'}</span></div>`).join('');
}
async function timingScanManual() {
  timingEnsureScanAudio();
  const code = ($('#tmCode').value || '').trim();
  const bib = ($('#tmScanBib').value || '').trim();
  if (code) return timingScanByCode(code);
  if (bib) return timingScanByBib(Number(bib));
  timingScanFeedback(false);
  const st = $('#tmScanStatus'); if (st) st.textContent = 'Escanea el QR o escribe el dorsal.';
}
// La hora exacta del escaneo se captura AQUÍ, en el teléfono: en
// línea el servidor la usa tal cual y sin señal viaja en la cola.
async function timingScanByBib(bib) {
  return timingSubmitScan({ id: timingScanQueueId(), eventId: timingCurrentId, bib: Number(bib), code: '', scannedAt: new Date().toISOString() }, false);
}
async function timingScanByCode(code) {
  const r = await timingSubmitScan({ id: timingScanQueueId(), eventId: timingCurrentId, bib: null, code: String(code || '').trim(), scannedAt: new Date().toISOString() }, false);
  if (r && r.ok) { const input = $('#tmCode'); if (input) input.value = ''; }
  return r;
}
async function refreshTimingScanList() {
  try {
    const data = await api('/api/timing-results?eventId=' + Number(timingCurrentId));
    if (timingCurrent) timingCurrent.results = data.results;
    const list = $('#tmRecentList');
    if (list) list.innerHTML = timingRecentHtml();
  } catch (_) {}
}
function timingShowScanResult(r) {
  const last = typeof document !== 'undefined' ? document.getElementById('tmScanLast') : null;
  if (last) { last.style.display = ''; last.innerHTML = '<strong>#' + Number(r.bib) + ' ' + esc(r.name || '(sin nombre)') + '</strong> · ' + esc(r.finishTime || 'sin hora de inicio') + (r.position != null ? ' · Lugar ' + r.position : ''); }
  const box = $('#tmScanResult');
  const st = $('#tmScanStatus');
  if (st) st.textContent = '';
  if (!box) return;
  box.innerHTML = `<div class="sec-card" style="text-align:center">
    <div style="font-size:44px;font-weight:800">#${Number(r.bib)}</div>
    <div style="font-size:18px"><strong>${esc(r.name || '(sin nombre)')}</strong>${r.category ? ' · ' + esc(r.category) : ''}</div>
    <div style="font-size:32px;font-weight:700">${esc(r.finishTime || 'sin hora de inicio')}</div>
    <div class="muted">Lugar general: ${r.position != null ? r.position : '—'}${r.generalWinner ? ' · 🏆 General ' + (String(r.gender || '').toUpperCase() === 'F' ? 'femenil' : 'varonil') + (r.genderPosition != null ? ' ' + r.genderPosition : '') + ' · Categoría: General' : ((r.categoryPosition != null ? ' · Lugar ' + esc(r.category) + ': ' + r.categoryPosition : '') + (r.categoryGenderPosition != null ? ' · Lugar ' + esc(r.category) + ' ' + esc(r.gender || '') + ': ' + r.categoryGenderPosition : ''))}</div>
    ${r.shirt ? '<div>👕 Camiseta (entre los primeros 100)</div>' : ''}
    <div class="muted">Llegadas registradas: ${r.totalScanned}</div>
  </div>`;
}
// Pantalla completa de escaneo (Orlan 2026-12-19): la cámara ocupa
// todo el teléfono, con Regresar, zoom, última llegada, WhatsApp de
// avance y Finalizar carrera encima del video. Se usa
// requestFullscreen si el navegador lo permite y, de todos modos,
// un overlay fijo a pantalla completa, así funciona aunque el
// fullscreen falle. Salir del fullscreen con el gesto del sistema
// no rompe nada: el overlay fijo sigue y el escaneo continúa.
let timingScanFsHook = false;
function timingOpenScanOverlay() {
  const ov = document.getElementById('tmScanOverlay');
  const controls = document.getElementById('tmScanControls');
  const v = document.getElementById('tmVideo');
  if (!ov || !controls || !v) return;
  ov.style.cssText = 'position:fixed;inset:0;background:#000;z-index:9999';
  v.style.cssText = 'display:block;width:100%;height:100%;object-fit:cover';
  controls.style.display = '';
  if (!timingScanFsHook && document.addEventListener) {
    timingScanFsHook = true;
    document.addEventListener('fullscreenchange', function () { /* el overlay fijo sigue aunque salga el fullscreen */ });
  }
  try { if (ov.requestFullscreen) { const pr = ov.requestFullscreen(); if (pr && pr.catch) pr.catch(function () {}); } } catch (_) {}
}
function timingCloseScanOverlay() {
  const ov = document.getElementById('tmScanOverlay');
  const controls = document.getElementById('tmScanControls');
  const v = document.getElementById('tmVideo');
  if (controls) controls.style.display = 'none';
  if (v) { v.style.cssText = 'display:none;width:100%;max-width:480px;border-radius:8px'; v.srcObject = null; }
  if (ov) ov.style.cssText = '';
  try { if (document.fullscreenElement && document.exitFullscreen) { const pr = document.exitFullscreen(); if (pr && pr.catch) pr.catch(function () {}); } } catch (_) {}
}
function stopTimingScan() {
  if (timingScanStream) { timingScanStream.getTracks().forEach(t => t.stop()); timingScanStream = null; }
  timingScanZoom = null;
  const zb = document.getElementById('tmZoomBtns');
  if (zb) zb.style.display = 'none';
  timingCloseScanOverlay();
}
// Finalizar desde la pantalla de escaneo: usa la función de siempre
// (confirma y avisa si hay escaneos en cola); si sí finaliza, se
// cierra la cámara y el overlay.
async function timingFinishFromScan() {
  const ok = await finishTimingEvent();
  if (ok) stopTimingScan();
}
// Zoom de la cámara de escaneo (Orlan 2026-12-19: tenía que acercar
// mucho el teléfono). Si el track soporta zoom se arranca con un
// acercamiento moderado para leer el QR de más lejos y los botones
// − / + lo ajustan dentro del rango que aguante el teléfono. Si no
// soporta zoom, los botones ni se muestran.
async function timingScanApplyZoom(value) {
  if (!timingScanStream || !timingScanZoom) return;
  const track = timingScanStream.getVideoTracks()[0];
  if (!track) return;
  const v = Math.min(timingScanZoom.max, Math.max(timingScanZoom.min, value));
  try { await track.applyConstraints({ advanced: [{ zoom: v }] }); timingScanZoom.value = v; } catch (_) {}
}
function timingScanZoomStep(dir) {
  if (!timingScanZoom) return;
  const step = timingScanZoom.step || 0.5;
  timingScanApplyZoom(timingScanZoom.value + dir * Math.max(step, 0.5));
}
async function scanTimingQr() {
  // Gesto del usuario: aquí nace/reactiva el audio de confirmación.
  timingEnsureScanAudio();
  timingStartScanQueueSync();
  const st = $('#tmScanStatus');
  const video = $('#tmVideo');
  if (!('BarcodeDetector' in window)) { if (st) st.textContent = 'Este teléfono no tiene lector de QR en el navegador: escribe el código a mano.'; return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { if (st) st.textContent = 'No se puede usar la cámara: escribe el código a mano.'; return; }
  try {
    stopTimingScan();
    timingOpenScanOverlay();
    // Resolución alta para leer el QR de más lejos (Orlan 2026-12-19:
    // la cámara abría con poca calidad). Si el teléfono no aguanta
    // esas constraints, se reintenta con las simples de antes.
    try {
      timingScanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } } });
    } catch (_) {
      timingScanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    }
    // Enfoque continuo y zoom moderado inicial, si el teléfono los
    // soporta; cualquier error se ignora y se escanea como antes.
    try {
      const track = timingScanStream.getVideoTracks()[0];
      const caps = track && track.getCapabilities ? track.getCapabilities() : null;
      if (caps && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
        try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (_) {}
      }
      if (caps && caps.zoom && caps.zoom.max > (caps.zoom.min || 1)) {
        timingScanZoom = { min: caps.zoom.min || 1, max: caps.zoom.max, step: caps.zoom.step || 0.5, value: caps.zoom.min || 1 };
        await timingScanApplyZoom(Math.min(2, caps.zoom.max));
        const zb = document.getElementById('tmZoomBtns');
        if (zb) zb.style.display = '';
      }
    } catch (_) {}
    if (!video) { stopTimingScan(); return; }
    video.srcObject = timingScanStream;
    await video.play();
    if (st) st.textContent = 'Apunta la cámara al QR de la calcomanía…';
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    let lastCode = '';
    const tick = async () => {
      if (!timingScanStream) return;
      try {
        const codes = await detector.detect(video);
        if (codes && codes.length) {
          const code = codes[0].rawValue || '';
          if (code && code !== lastCode) {
            lastCode = code;
            timingScanByCode(code);
          }
        }
      } catch (_) {}
      if (timingScanStream) setTimeout(tick, 150);
    };
    tick();
  } catch (e) {
    if (st) st.textContent = 'No se pudo abrir la cámara: escribe el código a mano.';
    stopTimingScan();
  }
}

function timingResultsHtml(ev, results) {
  if (!results.length) return '<p class="muted">Todavía no hay llegadas registradas.</p>';
  let dnfCategory = null;
  const rows = results.map(r => {
    let group = '';
    if (r.dnf && r.category !== dnfCategory) {
      dnfCategory = r.category;
      group = `<tr><td colspan="11"><strong>No cruzaron la meta (DNF) · ${esc(r.category || 'Sin categoría')}</strong></td></tr>`;
    }
    const action = r.dnf ? '' : `<button onclick="timingDeleteScan(${Number(r.scanId)})">Borrar</button>`;
    return group + `<tr><td>${r.position != null ? r.position : '—'}</td><td>${r.generalWinner ? 'General' : (r.categoryPosition != null ? r.categoryPosition : '—')}</td><td>${r.generalWinner ? 'General' : (r.categoryGenderPosition != null ? r.categoryGenderPosition : '—')}</td><td>${r.shirt ? '👕' : ''}</td><td>${Number(r.bib)}</td><td>${esc(r.name || '(sin nombre)')}</td><td>${esc(r.gender || '—')}</td><td>${esc(r.category || '—')}</td><td><strong>${esc(r.dnf ? 'DNF' : (r.finishTime || '—'))}</strong></td><td>${r.dnf ? '—' : esc(String(r.scannedAt || '').slice(11, 19))}</td><td>${action}</td></tr>`;
  }).join('');
  const dnfNote = results.some(r => r.dnf) ? ' Al final, agrupados por categoría, van los DNF: corredores registrados que no cruzaron la meta.' : '';
  return `<p class="muted">Lugar general, lugar en su categoría y lugar en su categoría y rama. Todos cuentan en su categoría. 👕 = camiseta (primeros 100 en cruzar la meta).${dnfNote}</p>
  <div class="row"><button class="primary" onclick="shareTimingWhatsApp()">Compartir por WhatsApp</button><button class="secondary" onclick="downloadTimingCsv()">Descargar resultados (CSV)</button></div>
  <div style="overflow-x:auto"><table class="reg-table"><thead><tr><th>Lugar</th><th>Lugar cat.</th><th>Lugar cat./rama</th><th>👕</th><th>Dorsal</th><th>Nombre</th><th>Sexo</th><th>Categoría</th><th>Tiempo</th><th>Hora</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
async function timingDeleteScan(scanId) {
  if (!confirm('¿Borrar este escaneo? El corredor queda sin tiempo y se puede volver a escanear.')) return;
  try { await api('/api/timing-scan-delete', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, scanId }) }); refreshTimingEvent(); }
  catch (e) { alert(e.message); }
}
// Inicia una oleada de inmediato con la hora actual, sin diálogo
// de elección (decisión de Orlan 2026-12-10): al picar "Iniciar
// discapacidad" o "Iniciar carrera"/"Iniciar general" el reloj de
// esa oleada arranca en ese momento (salida escalonada,
// 2026-12-19). La hora programada (08:30) queda solo como
// referencia en la pantalla y editable en el formulario. Después
// de iniciar, la pestaña de escaneo ya acepta llegadas de esa
// oleada.
async function startTimingEvent(btn, wave) {
  if (btn) btn.disabled = true;
  try {
    await api('/api/timing-event-start', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, wave: wave || 'general' }) });
    timingTab = 'scan';
    refreshTimingEvent();
  } catch (e) { if (btn) btn.disabled = false; alert(e.message); }
}
// Finalizar / reabrir la carrera (solo el dueño, con confirmación).
// Al finalizar se cierra el escaneo y se abre la pantalla de
// resultados; si se picó por error, se reabre.
// Interruptor "Consulta pública de tiempos" (2026-12-11): solo el
// dueño; con él encendido el evento sale en ?tiempos=1.
async function toggleTimingPublicLookup(cb) {
  const status = $('#tmPublicLookupStatus');
  const want = !!(cb && cb.checked);
  if (cb) cb.disabled = true;
  try {
    const r = await api('/api/timing-event-update', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, publicLookup: want }) });
    if (timingCurrent && r.event) timingCurrent.event.publicLookup = !!r.event.publicLookup;
    if (status) status.textContent = want ? '✅ Consulta pública encendida: los corredores ya pueden ver su tiempo en onlyclick.com.mx/?tiempos=1' : 'Consulta pública apagada: este evento ya no aparece en la página de tiempos.';
  } catch (e) {
    if (cb) cb.checked = !want;
    if (status) status.textContent = 'No se pudo guardar: ' + (e.message || 'error del servidor.');
  } finally {
    if (cb) cb.disabled = false;
  }
}
async function finishTimingEvent() {
  if (!timingConfirmPendingScans('finalizas la carrera')) return false;
  if (!confirm('¿Finalizar la carrera? Se cierra el escaneo y ya no se registran más llegadas. Se puede reabrir si fue por error.')) return false;
  try {
    await api('/api/timing-event-finish', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, finished: true }) });
    timingTab = 'results';
    refreshTimingEvent();
    return true;
  } catch (e) { alert(e.message); return false; }
}
async function reopenTimingEvent() {
  if (!confirm('¿Reabrir la carrera? El escaneo vuelve a aceptar llegadas.')) return;
  try {
    await api('/api/timing-event-finish', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId, finished: false }) });
    refreshTimingEvent();
  } catch (e) { alert(e.message); }
}
// Compartir el resumen por WhatsApp: el texto lo arma el servidor
// (podios + total) y dice si la carrera sigue en curso o ya terminó.
async function shareTimingWhatsApp() {
  if (!timingConfirmPendingScans('compartes por WhatsApp')) return;
  try {
    const r = await api('/api/timing-share?eventId=' + Number(timingCurrentId));
    window.open(r.waUrl, '_blank');
  } catch (e) { alert(e.message); }
}
async function downloadTimingCsv() {
  let data;
  try { data = await api('/api/timing-results?eventId=' + Number(timingCurrentId)); }
  catch (e) { alert(e.message); return; }
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = ['Lugar,Lugar categoría,Lugar categoría y rama,Camiseta,Dorsal,Nombre,Sexo,Edad,Categoría,Teléfono,Tiempo,Hora de llegada'];
  const byBib = new Map(((timingCurrent && timingCurrent.runners) || []).map(r => [Number(r.bib), r]));
  for (const r of (data.results || [])) {
    const run = byBib.get(Number(r.bib)) || {};
    lines.push([r.position != null ? r.position : '', r.generalWinner ? 'General' : (r.categoryPosition != null ? r.categoryPosition : ''), r.generalWinner ? 'General' : (r.categoryGenderPosition != null ? r.categoryGenderPosition : ''), r.shirt ? 'Sí' : 'No', r.bib, r.name, r.gender, r.age != null ? r.age : (run.age != null ? run.age : ''), r.category, r.phone || run.phone || '', r.dnf ? 'DNF' : r.finishTime, r.dnf ? '' : (r.scannedAt || '')].map(q).join(','));
  }
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'resultados-cronometraje-' + Number(timingCurrentId) + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function toggleTimingEdit() {
  const box = $('#tmEditBox');
  if (box) box.classList.toggle('hidden');
}
function timingEditHtml(ev) {
  const startTime = ev.startAt ? timingStartTimeLocal(ev.startAt) : '';
  return `
  <div class="sec-field"><label class="sec-label">Nombre del evento</label><input id="tmEditName" value="${esc(ev.name)}"></div>
  <div class="sec-row3">
    <div class="sec-field"><label class="sec-label">Fecha</label><input id="tmEditDate" type="date" value="${esc(ev.eventDate || '')}"></div>
    <div class="sec-field"><label class="sec-label">Hora de salida</label><input id="tmEditTime" type="time" value="${esc(startTime)}"></div>
    <div class="sec-field"><label class="sec-label">Distancia</label><input id="tmEditDistance" value="${esc(ev.distance || '')}"></div>
  </div>
  <div class="sec-field"><label class="sec-label">Salida y meta</label><input id="tmEditLocation" value="${esc(ev.location || '')}"></div>
  <div class="sec-field"><label class="sec-label">Organizador</label><input id="tmEditOrganizer" value="${esc(ev.organizer || '')}"></div>
  <div class="sec-field"><label class="sec-label">Categorías (una por línea)</label><textarea id="tmEditCats" rows="4">${esc((ev.categories || []).join('\n'))}</textarea></div>
  <button class="primary" onclick="timingSaveEdit()">Guardar cambios</button>
  <p id="tmEditStatus" class="muted"></p>`;
}
async function timingSaveEdit() {
  const st = $('#tmEditStatus');
  const dateVal = $('#tmEditDate').value;
  const timeVal = $('#tmEditTime').value;
  const body = { eventId: timingCurrentId, name: ($('#tmEditName').value || '').trim(), eventDate: dateVal, startAt: timingStartAtIso(dateVal, timeVal), location: ($('#tmEditLocation').value || '').trim(), distance: ($('#tmEditDistance').value || '').trim(), organizer: ($('#tmEditOrganizer').value || '').trim(), categories: ($('#tmEditCats').value || '').split(/\n/).map(s => s.trim()).filter(Boolean) };
  if (st) st.textContent = 'Guardando…';
  try {
    await api('/api/timing-event-update', { method: 'POST', body: JSON.stringify(body) });
    if (st) st.textContent = 'Cambios guardados.';
    refreshTimingEvent();
  } catch (e) { if (st) st.textContent = e.message; }
}
async function deleteTimingEvent() {
  if (!confirm('¿Borrar este evento de cronometraje con todos sus corredores y escaneos? No se puede deshacer.')) return;
  try { await api('/api/timing-event-delete', { method: 'POST', body: JSON.stringify({ eventId: timingCurrentId }) }); timingCurrentId = null; timingCurrent = null; loadTiming(); }
  catch (e) { alert(e.message); }
}

// ---- Registro manual por el organizador (2026-12-09) ----
function toggleManualReg(raceId) {
  const box = $('#manualReg-' + raceId);
  if (box) box.classList.toggle('hidden');
}
async function importRegistrationsCsv(raceId) {
  const st = $('#impStatus-' + raceId);
  const fileEl = $('#impCsvFile-' + raceId);
  let csv = ($('#impCsv-' + raceId) ? $('#impCsv-' + raceId).value : '').trim();
  if (!csv && fileEl && fileEl.files && fileEl.files[0]) csv = await fileEl.files[0].text();
  if (!csv) { if (st) st.textContent = 'Pega la lista o elige el archivo CSV.'; return; }
  if (st) st.textContent = 'Importando…';
  try {
    const r = await api('/api/registration-import', { method: 'POST', body: JSON.stringify({ raceId: Number(raceId), distanceLabel: $('#impDistance-' + raceId) ? $('#impDistance-' + raceId).value : '', csv }) });
    if (st) st.textContent = 'Importados: ' + Number(r.imported || 0) + (r.skipped ? ' · ya estaban: ' + Number(r.skipped) : '') + ' · total inscritos: ' + Number(r.total || 0) + '.';
    loadRaceRegs(raceId);
  } catch (e) { if (st) st.textContent = e.message || 'No se pudo importar.'; }
}
async function submitManualReg(raceId) {
  const st = $('#manualRegStatus-' + raceId);
  const body = {
    raceId,
    fullName: ($('#mrName-' + raceId).value || '').trim(),
    birthDate: $('#mrBirth-' + raceId).value,
    gender: $('#mrGender-' + raceId).value,
    distanceLabel: $('#mrDistance-' + raceId).value,
    shirtSize: $('#mrSize-' + raceId) ? $('#mrSize-' + raceId).value : '',
    whatsapp: ($('#mrWhatsapp-' + raceId).value || '').trim(),
    emergencyName: ($('#mrEmName-' + raceId).value || '').trim(),
    emergencyPhone: ($('#mrEmPhone-' + raceId).value || '').trim(),
    waiverName: ($('#mrWaiver-' + raceId).value || '').trim(),
    email: ($('#mrEmail-' + raceId).value || '').trim(),
  };
  if (st) st.textContent = 'Agregando corredor…';
  try {
    const r = await api('/api/registration-manual', { method: 'POST', body: JSON.stringify(body) });
    if (st) st.textContent = 'Corredor agregado: ' + r.registration.fullName + ' · dorsal ' + r.registration.bib + '.';
    loadRaceRegs(raceId);
    reloadOrgPanel();
  } catch (e) { if (st) st.textContent = e.message; }
}

// ---- Venta en sitio (2026-12-09) ----
// El organizador vende en la mesa el día de la carrera. Efectivo:
// confirmado con dorsal al momento (y kit entregado si lo marcó).
// Tarjeta: se genera el link de Clip y queda pendiente hasta pagar.
async function submitOnsiteSale(raceId) {
  const st = $('#osStatus-' + raceId);
  const resBox = $('#osResult-' + raceId);
  const body = {
    raceId,
    fullName: ($('#osName-' + raceId).value || '').trim(),
    birthDate: $('#osBirth-' + raceId).value,
    gender: $('#osGender-' + raceId).value,
    distanceLabel: $('#osDistance-' + raceId).value,
    shirtSize: $('#osSize-' + raceId) ? $('#osSize-' + raceId).value : '',
    whatsapp: ($('#osWhatsapp-' + raceId).value || '').trim(),
    emergencyName: ($('#osEmName-' + raceId).value || '').trim(),
    emergencyPhone: ($('#osEmPhone-' + raceId).value || '').trim(),
    waiverName: ($('#osWaiver-' + raceId).value || '').trim(),
    email: ($('#osEmail-' + raceId).value || '').trim(),
    couponCode: ($('#osCoupon-' + raceId).value || '').trim(),
    paymentMethod: $('#osPay-' + raceId).value,
    deliverKit: !!($('#osKit-' + raceId) && $('#osKit-' + raceId).checked),
  };
  if (st) st.textContent = 'Vendiendo…';
  if (resBox) resBox.innerHTML = '';
  try {
    const r = await api('/api/onsite-sale', { method: 'POST', body: JSON.stringify(body) });
    if (r.paymentMethod === 'cash') {
      const reg = r.registration;
      if (st) st.textContent = 'Vendido: ' + reg.fullName + ' · dorsal ' + reg.bib + (reg.kitDeliveredAt ? ' · kit entregado.' : '.');
    } else {
      if (st) st.textContent = 'Link de pago generado: $' + r.total + ' MXN. El corredor paga con tarjeta y la inscripción queda confirmada sola.';
      if (resBox) resBox.innerHTML = '<p><a href="' + esc(r.checkoutUrl) + '" target="_blank" rel="noopener">Abrir link de pago de Clip ($' + r.total + ' MXN)</a></p><p class="muted">Pendiente hasta que se pague: el dorsal se asigna al confirmarse. Puedes revisar su estado en la tabla de inscritos.</p>';
    }
    loadRaceRegs(raceId);
    reloadOrgPanel();
  } catch (e) { if (st) st.textContent = e.message; }
}

// ---- Cupones de inscripción (2026-12-09) ----
function toggleRaceCoupons(raceId) {
  const box = $('#raceCoupons-' + raceId);
  if (!box) return;
  box.classList.toggle('hidden');
  if (!box.classList.contains('hidden')) loadRaceCoupons(raceId);
}
async function loadRaceCoupons(raceId) {
  const box = $('#raceCoupons-' + raceId);
  if (!box) return;
  box.innerHTML = '<p class="muted">Cargando cupones…</p>';
  let data;
  try { data = await api('/api/list-race-coupons?raceId=' + Number(raceId)); }
  catch (e) { box.innerHTML = '<p class="error">' + esc(e.message) + '</p>'; return; }
  const list = (data.coupons || []).map(c => `<div class="sec-kv"><span><strong>${esc(c.code)}</strong> · ${Number(c.discountPercent)}% · ${c.maxUses != null ? 'usado ' + Number(c.uses) + '/' + Number(c.maxUses) : 'usado ' + Number(c.uses) + ' veces'}${c.expiresAt ? ' · vence ' + esc(String(c.expiresAt).slice(0, 10)) : ''} · ${c.active ? '<span class="ok">Activo</span>' : '<span class="error">Apagado</span>'}</span>${c.active ? `<button type="button" onclick="deactivateRaceCoupon(${Number(c.id)}, ${Number(raceId)})">Apagar</button>` : ''}</div>`).join('');
  box.innerHTML = `${list || '<p class="muted">Todavía no tienes cupones para esta carrera.</p>'}
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px">
      <input id="rcCouponCode-${Number(raceId)}" placeholder="Código (ej. EQUIPO10)">
      <input id="rcCouponPct-${Number(raceId)}" type="number" min="1" max="100" placeholder="Descuento %">
      <input id="rcCouponMax-${Number(raceId)}" type="number" min="1" max="1000" placeholder="Tope de usos (opcional)">
      <input id="rcCouponExp-${Number(raceId)}" type="date" title="Fecha de expiración (opcional)">
    </div>
    <p><button type="button" class="primary" onclick="submitRaceCoupon(${Number(raceId)})">Crear cupón</button></p>
    <p class="muted" id="rcCouponStatus-${Number(raceId)}"></p>`;
}
async function submitRaceCoupon(raceId) {
  const st = $('#rcCouponStatus-' + raceId);
  const body = {
    raceId,
    code: ($('#rcCouponCode-' + raceId).value || '').trim(),
    discountPercent: Number($('#rcCouponPct-' + raceId).value),
    maxUses: $('#rcCouponMax-' + raceId).value ? Number($('#rcCouponMax-' + raceId).value) : null,
    expiresAt: $('#rcCouponExp-' + raceId).value || '',
  };
  try {
    await api('/api/race-coupon-create', { method: 'POST', body: JSON.stringify(body) });
    if (st) st.textContent = 'Cupón creado: ' + body.code.toUpperCase() + '.';
    loadRaceCoupons(raceId);
  } catch (e) { if (st) st.textContent = e.message; }
}
async function deactivateRaceCoupon(couponId, raceId) {
  if (!confirm('¿Apagar este cupón? Ya no se podrá usar, pero los usos que tiene quedan registrados.')) return;
  try {
    await api('/api/deactivate-race-coupon', { method: 'POST', body: JSON.stringify({ couponId }) });
    loadRaceCoupons(raceId);
  } catch (e) { alert(e.message); }
}

async function requestOrgPayout(raceId, btn) {
  if (!confirm('¿Pedir tu pago de esta carrera? Orlan te transfiere a tu CLABE y marca pagado.')) return;
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/organizer-payout-request', { method: 'POST', body: JSON.stringify({ raceId }) });
    alert('Solicitud enviada: $' + Number(r.payout.amountMxn).toFixed(2) + ' MXN por ' + Number(r.payout.registrationsCount) + ' inscripción(es). Orlan te avisará cuando te pague.');
    reloadOrgPanel();
  } catch (e) { alert(e.message); if (btn) btn.disabled = false; }
}

// ---- Vista del carrito ----
function renderCartView() {
  const box = $('#cartBox');
  if (!cart.length) {
    box.innerHTML = '<p>Tu carrito está vacío. Busca tu dorsal y agrega tus fotos.</p><button class="primary" id="cartGoHome">Buscar mis fotos</button>';
    $('#cartGoHome').onclick = () => showView('home');
    return;
  }
  // Si el carrito cambió y el código ya no cuadra (fotos de otro evento
  // o carrito vacío), se quita solo: el servidor lo volvería a rechazar.
  // PRIMERO se quita y DESPUÉS se calculan los totales: al revés, los
  // totales se calculaban con el descuento y luego la línea del
  // descuento leía cartCode.code ya en null y la vista se trababa.
  if (cartCode && !cartCodeStillValid()) cartCode = null;
  const t = cartTotals(cart, cartCode ? cartCode.percent : 0);
  const byId = {};
  cart.forEach(it => { byId[it.id] = it; });
  const lineById = {};
  t.lines.forEach(l => { lineById[l.id] = l; });
  const upsell = packageUpsell();
  // Líneas por separado: primero los paquetes, luego las individuales.
  const packageRows = t.packages.map((pkg, pi) => {
    const first = byId[pkg.photoIds[0]];
    const bibs = pkg.photoIds.map(id => (byId[id] && (byId[id].bibs || []).join(', ')) || 'sin dorsal').join(', ');
    return `<div class="cart-row cart-package">
      <img src="${photoImgUrl(pkg.photoIds[0], true)}" alt="" loading="lazy">
      <div class="cart-info"><strong>Paquete de 10 fotos</strong><span class="muted">Dorsales: ${esc(bibs)}${first && first.eventName ? ' · ' + esc(first.eventName) : ''}</span></div>
      <div class="cart-price"><s class="muted">$${pkg.subtotal}</s> <strong>$${pkg.total} MXN</strong> <span class="badge">-25%</span></div>
      <button data-rmpackage="${pi}" class="secondary">Quitar paquete</button>
    </div>`;
  }).join('');
  const singleRows = t.lines.map(l => {
    const it = byId[l.id];
    return `<div class="cart-row">
      <img src="${photoImgUrl(it.id, true)}" alt="" loading="lazy">
      <div class="cart-info"><strong>Dorsal ${esc((it.bibs || []).join(', ') || 'sin dorsal')}</strong><span class="muted">${esc(it.eventName || '')}</span></div>
      <div class="cart-price">${l.discount ? `<s class="muted">$${l.price}</s> <strong>$${l.lineTotal} MXN</strong> <span class="badge">-${Math.round(l.discount * 100)}%</span>` : `<strong>$${l.lineTotal} MXN</strong>`}</div>
      <button data-rmcart="${it.id}" class="secondary">Quitar</button>
    </div>`;
  }).join('');
  const discountLines = t.codeDiscount
    ? `<p>Descuento por volumen: -$${t.volumeDiscount} MXN</p><p>Código ${esc(cartCode.code)} (-${cartCode.percent}%): -$${t.codeDiscount} MXN</p>`
    : `<p>Descuento: -$${t.discount} MXN</p>`;
  const codeBox = cartCode
    ? `<p>Código aplicado: <strong>${esc(cartCode.code)}</strong> (-${cartCode.percent}%) <button id="dcCodeRemove" class="secondary">Quitar</button></p>`
    : `<div class="row"><input id="dcCodeInput" placeholder="Tengo un código de descuento" style="flex:1" maxlength="20"><button id="dcCodeApply" class="secondary">Aplicar</button></div><p id="dcCodeMsg" class="muted"></p>`;
  box.innerHTML = '<p class="muted">' + cart.length + ' foto(s) · Individuales: 1-3 a precio normal, 4a y 5a con -20%. Cada 10 fotos forman un Paquete de 10 con -25%.</p>' +
    (upsell ? `<p class="cart-upsell">Agrega ${upsell.missing} foto(s) más y llévate el paquete de 10 por $${upsell.packageTotal}.</p>` : '') +
    packageRows + singleRows +
    `<div class="card"><p>Subtotal: $${t.subtotal} MXN</p>${discountLines}
    ${codeBox}
    ${t.total > CART_MAX_TOTAL ? `<p class="error">El total supera el límite de $${CART_MAX_TOTAL} MXN por pago de Clip. Quita fotos o divide tu compra en dos.</p>` : ''}
    <p style="margin-bottom:4px"><strong>Total exacto según cómo pagues, sin sorpresas:</strong></p>
    <div class="pay-methods">
      <div class="pay-row"><span>💳 Tarjeta de crédito o débito · se confirma al instante</span><strong>${fmtMxn(t.total)}</strong></div>
      <div class="pay-row"><span>💵 Oxxo / efectivo · incluye cargo de $5 por pago en Oxxo · tarda hasta 48 h en confirmarse</span><strong>${fmtMxn(t.total + OXXO_SURCHARGE_MXN)}</strong></div>
    </div>
    <div class="row pay-cta-row"><button id="cartPay" class="primary" ${t.total > CART_MAX_TOTAL ? 'disabled' : ''}>Pagar todo · desde $${t.total} MXN</button><button id="cartClear" class="secondary">Vaciar carrito</button></div>
    <div class="row"><button id="cartShare" class="secondary">Compartir carrito</button></div>
    <p id="cartShareStatus" class="muted"></p>
    <p class="muted">Pagas una sola vez con Clip, de forma segura. Descarga sin marca de agua al confirmarse tu pago.</p>
    </div>`;
  box.querySelectorAll('[data-rmcart]').forEach(b => b.onclick = () => { removeFromCart(Number(b.dataset.rmcart)); renderCartView(); });
  box.querySelectorAll('[data-rmpackage]').forEach(b => b.onclick = () => {
    const pkg = t.packages[Number(b.dataset.rmpackage)];
    if (!pkg) return;
    if (!confirm('¿Quitar el paquete de 10 fotos del carrito?')) return;
    pkg.photoIds.forEach(id => removeFromCart(id));
    renderCartView();
  });
  $('#cartPay').onclick = checkoutCart;
  $('#cartClear').onclick = () => { if (confirm('¿Vaciar el carrito?')) { clearCart(); renderCartView(); } };
  const applyBtn = $('#dcCodeApply');
  if (applyBtn) applyBtn.onclick = applyCartCode;
  const codeInput = $('#dcCodeInput');
  if (codeInput) codeInput.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCartCode(); } };
  const removeBtn = $('#dcCodeRemove');
  if (removeBtn) removeBtn.onclick = () => clearCartCode();
  const cartShareBtn = $('#cartShare');
  if (cartShareBtn) cartShareBtn.onclick = shareCart;
}

async function checkoutCart() {
  if (!cart.length) return;
  // Pagar exige sesión, igual que comprar una foto suelta. El carrito
  // queda guardado y al crear cuenta/iniciar sesión se vuelve a él.
  if (!token) { goAuth('register', { type: 'cart' }); return; }
  const t = cartTotals(cart, cartCode ? cartCode.percent : 0);
  if (t.total > CART_MAX_TOTAL) { alert('El total supera el límite de $' + CART_MAX_TOTAL + ' MXN por pago de Clip. Divide tu compra en dos.'); return; }
  const paymentMethod = await choosePaymentMethod(t.total);
  if (!paymentMethod) return;
  const btn = $('#cartPay');
  if (btn) { btn.disabled = true; btn.textContent = 'Abriendo pago seguro…'; }
  try {
    const r = await api('/api/checkout-create-cart', { method: 'POST', body: JSON.stringify({ photoIds: cart.map(x => x.id), code: cartCode ? cartCode.code : undefined, paymentMethod }) });
    if (r.paid) { clearCart(); alert('¡Listo! Esas fotos ya eran tuyas.'); showView('myphotos'); return; }
    if (r.checkoutUrl) { location.href = r.checkoutUrl; return; }
    throw new Error('No se pudo crear el pago con Clip.');
  } catch (e) {
    // El código dejó de valer entre que se aplicó y se pagó (alguien lo
    // usó antes, o el carrito cambió): se quita y se vuelve a pintar.
    if (/código/i.test(e.message || '')) { clearCartCode(true); renderCartView(); alert(e.message); return; }
    // La foto ya no existe o pasó a gratis: se quita sola del carrito.
    const gone = /Foto no encontrada: (\d+)/.exec(e.message);
    const freeNow = /La foto (\d+) es de un evento gratis/.exec(e.message);
    if (gone) { removeFromCart(Number(gone[1])); renderCartView(); alert('Una foto del carrito ya no existe y se quitó. Inténtalo de nuevo.'); return; }
    if (freeNow) { removeFromCart(Number(freeNow[1])); renderCartView(); alert('Una foto ahora es gratis: se quitó del carrito, descárgala gratis desde el evento.'); return; }
    alert('No se pudo pagar el carrito: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Pagar todo · desde $' + t.total + ' MXN'; }
  }
}

// Descarga con fetch + blob (igual que la descarga de una foto): el
// token va en el header porque la sesión vive en localStorage.
async function downloadPhotoBlob(photoId) {
  const dlHeaders = {};
  if (token) dlHeaders.Authorization = 'Bearer ' + token;
  const res = await fetch(`/api/photo?id=${photoId}`, { headers: dlHeaders });
  if (!res.ok) throw new Error('descarga ' + res.status);
  const blob = await res.blob();
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl; a.download = `onlyclick-foto-${photoId}.jpg`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
}

async function downloadCartPhotos(ids) {
  for (const id of ids) {
    try { await downloadPhotoBlob(id); } catch (_) {}
    await new Promise(r => setTimeout(r, 400));
  }
  alert('Descargas iniciadas — busca las fotos en Descargas.');
}

function cartPaidBox(photoIds) {
  const n = photoIds.length;
  const box = $('#cartBox');
  box.innerHTML = `<div class="card"><h3>¡Pago confirmado!</h3><p>${n} foto(s) ya son tuyas y están en "Mis fotos".</p><div class="row"><button id="cartDlAll" class="primary">Descargar todas</button><button id="cartGoPhotos" class="secondary">Ver en Mis fotos</button></div></div>`;
  $('#cartGoPhotos').onclick = () => showView('myphotos');
  $('#cartDlAll').onclick = () => downloadCartPhotos(photoIds);
}

// Regreso desde Clip tras pagar un carrito (?view=cart&pid=...).
async function handleCartReturn(pid, paid, pay, isPackage) {
  showView('cart');
  const box = $('#cartBox');
  if (paid === '1') {
    box.innerHTML = '<p>Verificando tu pago…</p>';
    try {
      const s = await api('/api/checkout-status', { method: 'POST', body: JSON.stringify({ paymentRequestId: pid }) });
      if (s.paid) { if (isPackage) (s.photoIds || []).forEach(id => removeFromCart(id)); else clearCart(); cartPaidBox(s.photoIds || []); return; }
      box.innerHTML = '<p>Tu pago está en proceso. No pagues de nuevo: en cuanto Clip lo confirme, las fotos aparecerán en "Mis fotos". Si pagaste en efectivo, puede tardar hasta 48 horas.</p><div class="row"><button id="cartVerify" class="secondary">Verificar pago</button></div>';
      const cv = $('#cartVerify');
      if (cv) cv.onclick = () => verifyCartPayment(pid, cv);
      pollCartPayment(pid, isPackage);
      return;
    } catch (_) {
      box.innerHTML = '<p>No pudimos confirmar tu pago todavía. No pagues de nuevo: revisa "Mis fotos" en unos minutos o pica "Verificar pago".</p><div class="row"><button id="cartVerify" class="secondary">Verificar pago</button></div>';
      const cv = $('#cartVerify');
      if (cv) cv.onclick = () => verifyCartPayment(pid, cv);
      return;
    }
  }
  if (pay === 'pending') {
    alert('Tu pago está en proceso. No pagues de nuevo: en cuanto Clip lo confirme, las fotos aparecerán en "Mis fotos". Si pagaste en efectivo, puede tardar hasta 48 horas.');
    const box2 = $('#cartBox');
    if (box2) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<button id="cartVerify" class="secondary">Verificar pago</button>';
      box2.appendChild(row);
      const cv = $('#cartVerify');
      if (cv) cv.onclick = () => verifyCartPayment(pid, cv);
    }
    pollCartPayment(pid, isPackage);
    return;
  }
  if (pay === 'failed') { alert('El pago no se completó (cancelado o vencido). No se realizó el cobro. Tu carrito sigue intacto, puedes intentarlo de nuevo.'); renderCartView(); return; }
  if (pay === 'error') { alert('No pudimos confirmar tu pago todavía. No pagues de nuevo: revisa "Mis fotos" en unos minutos o pica "Verificar pago".'); renderCartView(); }
}
// Pregunta cada 5 s (máx 2 min) si un pago de carrito ya se confirmó.
async function pollCartPayment(pid, isPackage) {
  if (!pid) return;
  for (let i = 0; i < 24; i++) {
    await new Promise(r => setTimeout(r, 5000));
    try {
      const s = await api('/api/checkout-status', { method: 'POST', body: JSON.stringify({ paymentRequestId: pid }) });
      if (s.paid) {
        if (isPackage) (s.photoIds || []).forEach(id => removeFromCart(id)); else clearCart();
        alert('¡Pago confirmado! ' + (s.photoIds || []).length + ' foto(s) ya son tuyas.');
        if (currentView === 'cart') cartPaidBox(s.photoIds || []);
        return;
      }
      if (s.status === 'cancelled' || s.status === 'expired') return;
    } catch (_) { return; }
  }
}

// Borrar foto: solo el fotógrafo dueño de la foto (o el dueño de
// OnlyClick, que puede borrar cualquier foto). Espejo del backend
// (isPhotoOwner): si la foto no trae photographerId (fotos viejas),
// se usa el fotógrafo del evento que se pasa en opts.event.
function canDeletePhoto(p, ev) {
  if (!me || me.role !== 'photographer') return false;
  if (me.isOwner) return true;
  if (p && p.photographerId != null) return Number(p.photographerId) === me.id;
  return !!ev && Number(ev.photographerId) === me.id;
}

function photoCard(p, opts) {
  const freeMode = p.freeMode !== false;
  const price = Number(p.priceMxn || p.price || 0);
  const bibs = (p.bibs || []).map(b => `<span class="badge">Dorsal ${esc(b)}</span>`).join('');
  // Token en la URL solo si el evento es oculto (o no se sabe el evento):
  // en eventos visibles la foto se sirve sin sesión y sin token el edge
  // de Vercel la guarda en caché y la sirve más rápido.
  const needsToken = opts && opts.event ? !!opts.event.isHidden : true;
  // Cuenta atrás de caducidad: solo llega en Mis fotos (listPurchases
  // pone expiresAt). Cuando faltan 15 días o menos, la foto avisa
  // "Se borra en N días" y el número baja solo cada día.
  const daysLeft = p.expiresAt ? Math.ceil((new Date(p.expiresAt).getTime() - Date.now()) / (24 * 3600 * 1000)) : null;
  return `<div class="photo">
    <div class="thumb-wrap"><img src="${photoImgUrl(p.id, true, needsToken)}" loading="lazy" decoding="async" alt="Foto dorsal ${(p.bibs || []).join(', ')}" data-open="${p.id}">${(freeMode || p.owned) ? '' : `<span class="price-pill">$${price} MXN</span>`}</div>
    <div class="meta">${bibs || '<span class="muted">Sin dorsal</span>'}
      ${freeMode ? '<span class="badge free">Gratis</span>' : `<span class="badge">$${price} MXN</span>`}
      ${p.owned ? '<span class="badge owned">Tuya</span>' : ''}
      ${daysLeft != null && daysLeft >= 1 && daysLeft <= 15 ? `<span class="badge warn">Se borra en ${daysLeft} día${daysLeft === 1 ? '' : 's'}</span>` : ''}
      ${p.photographerName ? `<span class="muted">Foto de ${esc(p.photographerName)}</span>` : ''}
      ${(!freeMode && !p.owned && p._pending) ? `<button data-verify="${p.id}" class="primary">Verificar pago</button>` : `<button data-save="${p.id}" class="primary">${freeMode ? 'Guardar gratis' : (p.owned ? 'Guardar' : 'Pagar y descargar · $' + price + ' MXN')}</button>`}
      ${!freeMode && !p.owned && !p._pending ? `<button data-cart="${p.id}" class="secondary cart-btn" ${cartHas(p.id) ? 'disabled' : ''}>${cartHas(p.id) ? 'En el carrito ✓' : 'Agregar al carrito'}</button>` : ''}
      ${opts && opts.quality && Number(p.amount || 0) > 0 && p.qualityAvailable !== false && (!p.qualityAvailableUntil || Date.now() <= new Date(p.qualityAvailableUntil).getTime()) ? `<button data-quality="${p.id}" class="secondary">Solicitar foto en calidad para imprimir</button>` : ''}
      ${opts && opts.remove ? `<button data-remove="${p.id}" data-paid="${Number(p.amount || 0) > 0 ? '1' : '0'}" class="secondary">Quitar de Mis fotos</button>` : ''}
      ${opts && opts.delete && canDeletePhoto(p, opts.event) ? `<button data-delete="${p.id}" class="secondary">Eliminar foto</button>` : ''}
    </div></div>`;
}

// Foto vendida: al picar una venta se abre la foto en la vista
// ampliada (lightbox), igual que al picarla en el álbum. Se busca en
// el evento porque /api/sales solo trae el id de la foto.
async function openSoldPhoto(photoId, eventId) {
  if (!Number.isInteger(photoId) || !Number.isInteger(eventId)) return;
  try {
    const r = await api('/api/event-get?eventId=' + eventId);
    const photo = (r.photos || []).find(p => Number(p.id) === photoId);
    if (photo) openLightbox(photo, r.photos || []);
  } catch (_) { /* si no cargó, no pasa nada */ }
}

// Vista ampliada (lightbox): se abre al picar una foto de la cuadrícula
// o al entrar con un link compartido (/?event=..&photo=..). Aquí vive
// todo lo de la foto ampliada: qué incluye, detalles (archivo,
// resolución, tamaño), compartir, y el botón del carrito con su precio.
// Navegación (2026-12-08, Orlan): dentro de la vista ampliada se pasa
// a la foto anterior/siguiente de la misma lista de la que se vino
// (resultados de la búsqueda por dorsal, fotos del álbum, etc.) con los
// botones ‹ ›, deslizando con el dedo o con las flechas del teclado, sin
// salirse. `list` es esa lista; si no se pasa, se usa currentPhotos
// cuando la foto está ahí, y si no, solo esa foto.
function openLightbox(p, list) {
  lightboxPhoto = p;
  if (Array.isArray(list) && list.length) lightboxList = list;
  else if (currentPhotos.some(x => x.id === p.id)) lightboxList = currentPhotos;
  else lightboxList = [p];
  lightboxIndex = lightboxList.findIndex(x => x.id === p.id);
  // El fotógrafo de la foto (o el dueño) siempre la tiene: el botón
  // dice "Guardar" y no "Pagar y descargar" (2026-12-06, ventas).
  if (me && (me.isOwner || (p.photographerId != null && Number(p.photographerId) === me.id))) p.owned = true;
  trackView('photo', p.id, p.eventId || null);
  const freeMode = p.freeMode !== false;
  const price = Number(p.priceMxn || p.price || 0);
  lightboxFreeMode = freeMode;
  lightboxPriceMxn = price;
  // Token en la vista ampliada: hace falta cuando los bytes dependen
  // de quién mira — álbum oculto (solo el dueño) o evento de PAGO (el
  // que compró ve el original, el que no compró ve la miniatura; sin
  // token el servidor no sabe quién eres y al comprador le saldría la
  // miniatura chica en vez del original). En evento gratis y visible no
  // hace falta: la foto es igual para todos y sin token el edge la
  // guarda en caché. Si no se sabe el evento, se deja el token (seguro).
  const lbNeedsToken = (p.eventId != null && Number(p.eventId) === Number(currentEvent)) ? (currentEventHidden || !freeMode) : true;
  $('#lbImg').src = photoImgUrl(p.id, false, lbNeedsToken);
  $('#lbInfo').textContent = `Dorsal: ${(p.bibs || []).join(', ') || 'sin dorsal'} · ${freeMode ? 'Descarga gratis' : '$' + price + ' MXN'}` + (p.photographerName ? ` · Foto de ${p.photographerName}` : '');
  $('#lbSave').textContent = freeMode ? 'Guardar gratis' : (p.owned ? 'Guardar' : 'Pagar y descargar · $' + price + ' MXN');
  $('#lbSave').dataset.save = p.id;
  // En el navegador de Facebook/Instagram: botón para abrir la foto
  // en una pestaña nueva (ahí se puede guardar con pulsación larga).
  const lbOpen = $('#lbOpen');
  lbOpen.style.display = isInAppBrowser() ? '' : 'none';
  lbOpen.onclick = () => { window.open(photoImgUrl(p.id, false, lbNeedsToken), '_blank'); };
  // Botón del carrito en la vista ampliada: solo fotos de pago sin comprar.
  const lbCart = $('#lbCart');
  lbCart.style.display = (!freeMode && !p.owned) ? '' : 'none';
  lbCart.dataset.cart = p.id;
  lbCart.disabled = cartHas(p.id);
  lbCart.textContent = cartHas(p.id) ? 'En el carrito ✓' : 'Agregar al carrito · $' + price + ' MXN';
  // "Verificar pago" en la vista ampliada: solo foto de pago sin
  // comprar y con un pago pendiente del usuario (se pregunta una vez
  // al abrir, con la rama {photoIds} que lee el estado local). Cuando
  // hay pendiente, el botón principal (#lbSave) pasa a ser "Verificar
  // pago" y no se muestra un segundo botón: así no se puede pagar dos
  // veces la misma foto (Orlan, 2026-11-22).
  const lbVerify = $('#lbVerify');
  if (lbVerify) {
    lbVerify.style.display = 'none';
    lbVerify.onclick = () => verifyPhotoPayment(p.id, lbVerify);
    if (!freeMode && !p.owned && token) {
      api('/api/checkout-status', { method: 'POST', body: JSON.stringify({ photoIds: [p.id] }) }).then(s => {
        if (lightboxPhoto !== p) return;
        const st = (s.photos || [])[0];
        if (st && st.status === 'pending') { p._pending = true; $('#lbSave').textContent = 'Verificar pago'; }
      }).catch(() => {});
    }
  }
  // Borrar foto en la vista ampliada: solo el dueño de la foto. Aquí
  // no siempre se conoce el evento, así que sin photographerId solo el
  // dueño de OnlyClick la ve (en la cuadrícula del evento sí se usa el
  // fotógrafo del evento como respaldo).
  const lbDelete = $('#lbDelete');
  if (lbDelete) {
    lbDelete.style.display = canDeletePhoto(p, null) ? '' : 'none';
    lbDelete.onclick = () => deletePhotoFlow(p.id);
  }
  // Lo que incluye + detalles (archivo, dorsal, fotógrafo, evento,
  // resolución y tamaño cuando se conocen).
  const inc = $('#lbIncludes');
  if (inc) inc.innerHTML = `<strong>Lo que incluye</strong><br>✓ Descarga inmediata<br>✓ Alta resolución${freeMode ? '' : '<br>✓ Sin marca de agua'}<br>✓ Uso personal`;
  const det = $('#lbDetails');
  if (det) {
    const detBase = `<strong>Detalles</strong><br>Archivo: ${esc(p.filename || ('onlyclick-foto-' + p.id + '.jpg'))}<br>Dorsal: ${esc((p.bibs || []).join(', ') || 'sin dorsal')}` + (p.photographerName ? `<br>Foto de ${esc(p.photographerName)}` : '') + (p.eventName ? `<br>Evento: ${esc(p.eventName)}` : '');
    const metaLine = () => {
      if (p.widthPx && p.heightPx) return `<br>Resolución: ${p.widthPx} × ${p.heightPx} px` + (p.sizeKb ? `<br>Tamaño: ${p.sizeKb >= 1024 ? (p.sizeKb / 1024).toFixed(1) + ' MB' : p.sizeKb + ' KB'}` : '');
      return '<br>Resolución: —';
    };
    det.innerHTML = detBase + metaLine();
    // Si la foto no trae resolución/tamaño (fotos viejas), se piden una
    // vez y se rellenan al llegar; si falla, queda el "—".
    if (!p.widthPx || !p.heightPx || !p.sizeKb) {
      api('/api/photo-meta?id=' + p.id).then(m => {
        if (lightboxPhoto !== p) return;
        if (m.widthPx) p.widthPx = m.widthPx;
        if (m.heightPx) p.heightPx = m.heightPx;
        if (m.sizeKb) p.sizeKb = m.sizeKb;
        det.innerHTML = detBase + metaLine();
      }).catch(() => {});
    }
  }
  const lbShare = $('#lbShare');
  if (lbShare) lbShare.onclick = () => sharePhoto(p);
  // Marca de agua en la vista previa de pago: el servidor ya sirve la
  // miniatura en vez del original; este texto va encima.
  $('#lbWm').style.display = (!freeMode && !p.owned) ? 'flex' : 'none';
  $('#lightbox').style.display = 'flex';
  lightboxPushed = true;
  lastBackAtHome = 0;
  // Al pasar de foto no se apila historial: se reemplaza la entrada, así
  // la flecha de atrás sigue cerrando la vista ampliada y no retrocede
  // foto por foto.
  if (lightboxReplacing) {
    lightboxReplacing = false;
    replaceNav({ view: currentView, lightbox: p.id });
  } else {
    pushNav({ view: currentView, lightbox: p.id });
  }
  updateLightboxNav();
}

// ---- Navegación dentro de la vista ampliada (2026-12-08) ----
// La lista visible puede crecer por paginación ("Ver más fotos" concatena
// en currentPhotos): si la lista actual contiene la foto abierta y es más
// larga que la guardada, se usa la actual para no quedarse corta.
function lightboxListNow() {
  if (lightboxPhoto && currentPhotos.length > lightboxList.length && currentPhotos.some(x => x.id === lightboxPhoto.id)) {
    lightboxList = currentPhotos;
  }
  return lightboxList;
}
function lightboxStep(dir) {
  if (!lightboxPhoto) return;
  const list = lightboxListNow();
  const i = list.findIndex(x => x.id === lightboxPhoto.id);
  if (i < 0) return;
  const next = i + dir;
  // En la primera no se va más atrás y en la última no más adelante.
  if (next < 0 || next >= list.length) return;
  lightboxReplacing = true;
  openLightbox(list[next], list);
}
function updateLightboxNav() {
  const prev = $('#lbPrev'), next = $('#lbNext'), counter = $('#lbCounter');
  if (!prev || !next) return;
  const list = lightboxListNow();
  const i = lightboxPhoto ? list.findIndex(x => x.id === lightboxPhoto.id) : -1;
  const show = list.length > 1 && i >= 0;
  prev.style.display = show ? '' : 'none';
  next.style.display = show ? '' : 'none';
  prev.disabled = i <= 0;
  next.disabled = i < 0 || i >= list.length - 1;
  if (counter) {
    counter.style.display = show ? '' : 'none';
    counter.textContent = show ? (i + 1) + ' / ' + list.length : '';
  }
}

// Borrar una foto del álbum: pregunta primero y, si se confirma, la
// borra en el servidor y saca la tarjeta de la vista sin recargar la
// página. Si la foto ya se vendió, el servidor la bloquea (400) y se
// muestra el motivo. Una foto a la vez.
async function deletePhotoFlow(photoId) {
  if (!confirm('¿Eliminar esta foto? No se puede deshacer.')) return;
  try {
    await api('/api/photo-delete', { method: 'POST', body: JSON.stringify({ photoId }) });
    const btn = document.querySelector(`[data-delete="${photoId}"]`);
    if (btn) { const card = btn.closest('.photo'); if (card) card.remove(); }
    const i = currentPhotos.findIndex(x => x.id === photoId);
    if (i >= 0) currentPhotos.splice(i, 1);
    if (lightboxPhoto && lightboxPhoto.id === photoId) hideLightbox();
    const grid = document.querySelector('#evGrid');
    if (grid && !grid.querySelector('.photo')) grid.innerHTML = '<p>No hay fotos todavía.</p>';
  } catch (e) { alert(e.message || 'No se pudo eliminar la foto.'); }
}

function bindPhotos(photos) {
  document.querySelectorAll('[data-save]').forEach(b => b.onclick = () => {
    const p = photos.find(x => x.id === Number(b.dataset.save)) || currentPhotos.find(x => x.id === Number(b.dataset.save));
    if (p) savePhoto(p, p.freeMode !== false, p.priceMxn);
  });
  document.querySelectorAll('[data-cart]').forEach(b => b.onclick = () => {
    const p = photos.find(x => x.id === Number(b.dataset.cart)) || currentPhotos.find(x => x.id === Number(b.dataset.cart));
    if (p) addToCart(p);
  });
  document.querySelectorAll('[data-open]').forEach(img => img.onclick = () => {
    const p = photos.find(x => x.id === Number(img.dataset.open));
    if (p) openLightbox(p, photos);
  });
  document.querySelectorAll('[data-delete]').forEach(b => b.onclick = () => deletePhotoFlow(Number(b.dataset.delete)));
  document.querySelectorAll('[data-verify]').forEach(b => b.onclick = () => verifyPhotoPayment(Number(b.dataset.verify), b));
}

// ---- "Verificar pago" ----
// El frente solo pregunta solo 2 min tras el regreso de Clip
// (pollPayment/pollCartPayment: cada 5 s x24). Con efectivo en OXXO
// Clip tarda más en confirmar, y después de esos 2 min no había forma
// de volver a preguntar: este botón lo hace a mano, cuando el usuario
// quiera. Reutiliza /api/checkout-status, que consulta el estado real
// en Clip; no hay endpoint nuevo ni se pregunta en bucle.
// Marca las fotos con un pago pendiente del usuario (una sola llamada
// con todos los ids): la rama {photoIds} de checkout-status lee las
// filas de pago locales, así que es barata y no toca a Clip. Solo el
// comprador tiene filas pendientes; el dueño de la foto no ve el botón
// en la cuadrícula (el servidor sí le permitiría verificar con
// {photoId}, pero no hay forma de listar sus pendientes sin un
// endpoint nuevo). Sin sesión o sin fotos de pago, no se llama.
async function markPendingPhotos(photos) {
  if (!token || !photos || !photos.length) return;
  const ids = photos.filter(p => p.freeMode === false && !p.owned).map(p => Number(p.id)).filter(Boolean);
  if (!ids.length) return;
  try {
    const s = await api('/api/checkout-status', { method: 'POST', body: JSON.stringify({ photoIds: ids }) });
    const pending = new Set((s.photos || []).filter(x => x.status === 'pending').map(x => Number(x.photoId)));
    photos.forEach(p => { if (pending.has(Number(p.id))) p._pending = true; });
  } catch (_) { /* sin estado de pagos, las tarjetas quedan como antes */ }
}

// Vuelve a preguntar a Clip si un pago pendiente de UNA foto ya se
// confirmó. Pagado: avisa y descarga con el flujo que ya existe.
// Todavía pendiente: no es un fallo, solo hay que esperar. Cancelado o
// vencido: el mensaje que ya existe. Si no se puede preguntar: que lo
// intente de nuevo.
async function verifyPhotoPayment(photoId, btn) {
  if (!photoId) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Verificando…'; }
  try {
    const s = await api('/api/checkout-status', { method: 'POST', body: JSON.stringify({ photoId }) });
    if (s.paid) {
      alert('¡Pago confirmado! Descargando tu foto…');
      try { await downloadPhotoBlob(photoId); } catch (_) { alert('El pago quedó registrado, pero la descarga falló. Abre la foto en el evento y dale "Guardar".'); }
      if (lightboxPhoto && lightboxPhoto.id === photoId) hideLightbox();
      if (currentView === 'myphotos') loadMyPhotos();
      else if (currentEvent) loadEventDetail(currentEvent);
      return;
    }
    if (s.status === 'cancelled' || s.status === 'expired') {
      alert('El pago no se completó (cancelado o vencido). No se realizó el cobro. Puedes intentarlo de nuevo con "Pagar y descargar".');
      if (lightboxPhoto && lightboxPhoto.id === photoId) hideLightbox();
      if (currentEvent) loadEventDetail(currentEvent);
      return;
    }
    alert('Clip todavía no confirma tu pago. No pagues de nuevo, inténtalo en unos minutos.');
  } catch (_) {
    alert('No se pudo verificar el pago. No pagues de nuevo, inténtalo en unos minutos.');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Verificar pago'; }
  }
}

// "Verificar pago" del carrito: vuelve a preguntar a Clip por TODO el
// checkout (paymentRequestId) cuando el efectivo de OXXO tarda.
// Pagado: la caja de "¡Pago confirmado!" que ya existe. Cancelado o
// vencido: el mensaje que ya existe y el carrito sigue intacto.
async function verifyCartPayment(pid, btn) {
  if (!pid) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Verificando…'; }
  try {
    const s = await api('/api/checkout-status', { method: 'POST', body: JSON.stringify({ paymentRequestId: pid }) });
    if (s.paid) { (s.photoIds || []).forEach(id => removeFromCart(id)); cartPaidBox(s.photoIds || []); return; }
    if (s.status === 'cancelled' || s.status === 'expired') { alert('El pago no se completó (cancelado o vencido). No se realizó el cobro. Tu carrito sigue intacto, puedes intentarlo de nuevo.'); renderCartView(); return; }
    alert('Clip todavía no confirma tu pago. No pagues de nuevo, inténtalo en unos minutos.');
  } catch (_) {
    alert('No se pudo verificar el pago. No pagues de nuevo, inténtalo en unos minutos.');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Verificar pago'; }
  }
}

// ---- Búsqueda: un solo botón, 3 métodos (idea de ZebraSnap) ----
// Un botón dorado ("Buscar por selfie o dorsal") en el inicio,
// en el detalle del evento y al final de la página abre este modal con
// 3 tarjetas grandes. Cada tarjeta entra al flujo que YA existe (no se
// reconstruye la búsqueda): selfie -> el buscador por selfie, dorsal ->
// un formulario dentro del mismo modal (Orlan 2026-11-17: que NO queden
// los botones viejos de dorsal/selfie por separado, solo el botón
// grande), ver todas -> el álbum del evento. Si ya estás en
// un evento, ese evento viene preseleccionado; si no, el más reciente.
// (La tercera tarjeta es "Ver todas las fotos": Orlan NO quiso buscar
// por color de ropa, así que el tercer método es recorrer el álbum.)
function onEventDetail() { return currentView === 'events' && !!currentEvent && !!((document.getElementById('eventDetail').innerHTML || '').trim()); }
// Botones de carrera del modal de búsqueda (Orlan 2026-11-18, opción 3):
// en el inicio la persona pica en QUÉ carrera buscar (por defecto la más
// reciente con fotos); dentro de un evento, el evento es fijo y los
// botones se esconden. Sin esto, un dorsal que existe en dos carreras
// distintas era ambiguo: la búsqueda solo miraba la más reciente.
let pickedEventId = null; // carrera elegida con los botones (null = la más reciente con fotos)
function pickedSearchEvent() {
  const id = pickedEventId || latestEventId;
  const ev = (homeEvents || []).find(e => String(e.id) === String(id));
  if (ev) return { id: ev.id, name: ev.name || '' };
  return { id: latestEventId, name: latestEventName || '' };
}
function searchModalEvent() {
  if (onEventDetail()) return { id: currentEvent, name: currentEventName || '' };
  return pickedSearchEvent();
}
function populateSearchEventButtons() {
  const wrap = document.getElementById('searchModalEventWrap');
  const box = document.getElementById('searchModalEventButtons');
  if (!wrap || !box) return;
  // Dentro de un evento no se elige: el evento ya está fijo.
  if (onEventDetail()) { wrap.style.display = 'none'; return; }
  const evs = homeEvents || [];
  if (!evs.length) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';
  if (!pickedEventId || !evs.some(e => String(e.id) === String(pickedEventId))) pickedEventId = latestEventId || evs[0].id;
  box.innerHTML = evs.map(e => `<button type="button" class="ev-pick-btn${String(e.id) === String(pickedEventId) ? ' sel' : ''}" data-ev="${e.id}">${esc(e.name || ('Evento ' + e.id))}${String(e.id) === String(pickedEventId) ? ' ✓' : ''}</button>`).join('');
  box.querySelectorAll('.ev-pick-btn').forEach(b => b.onclick = () => {
    pickedEventId = Number(b.dataset.ev);
    populateSearchEventButtons();
    const p = pickedSearchEvent();
    document.getElementById('searchModalEvent').textContent = p.id ? 'Evento: ' + (p.name || '') : 'Aún no hay eventos publicados.';
  });
}
function searchTargets() {
  // Dónde mostrar el avance y los resultados de la búsqueda por selfie:
  // en el evento si estás ahí, si no en el inicio.
  if (onEventDetail()) return { statusEl: $('#evFaceStatus'), resultsEl: $('#evGrid'), scope: 'event' };
  return { statusEl: $('#searchResults'), resultsEl: $('#searchResults'), scope: 'home' };
}
function showModalCards() {
  const cards = $('#searchModalCards'), bib = $('#searchModalBib');
  if (cards) cards.style.display = '';
  if (bib) bib.style.display = 'none';
}
function showModalBib() {
  const cards = $('#searchModalCards'), bib = $('#searchModalBib');
  if (cards) cards.style.display = 'none';
  if (bib) bib.style.display = '';
  const input = $('#modalBibInput');
  if (input) input.focus();
}
function openSearchModal(pref) {
  const modal = $('#searchModal');
  if (!modal) return;
  populateSearchEventButtons();
  const ev = searchModalEvent();
  const cards = $('#searchModalCards');
  $('#searchModalEvent').textContent = ev.id ? 'Evento: ' + (ev.name || '') : 'Aún no hay eventos publicados.';
  showModalCards();
  cards.innerHTML = `
    <button class="method-card" data-method="selfie"><strong>Por selfie</strong><p>Sube una foto de tu cara y te encontramos en todas las fotos.</p><p class="muted" style="margin-top:4px">Tu selfie nunca se guarda, solo se usa para buscar tus fotos.</p></button>
    <button class="method-card rec" data-method="bib"><strong>Por dorsal<span class="rec-tag">RECOMENDADO</span></strong><p>Escribe tu número de dorsal: es lo más rápido.</p></button>
    <button class="method-card" data-method="all"><strong>Ver todas las fotos</strong><p>Recorre el álbum completo del evento.</p></button>`;
  cards.querySelectorAll('[data-method]').forEach(b => b.onclick = () => {
    const m = b.dataset.method;
    if (m === 'selfie') {
      closeSearchModal();
      const p = searchModalEvent();
      if (!p.id) { alert('Aún no hay eventos para buscar.'); return; }
      const t = searchTargets();
      pickSelfieAndSearch(p.id, p.name, t.statusEl, t.resultsEl);
    } else if (m === 'bib') {
      showModalBib();
    } else if (m === 'all') {
      closeSearchModal();
      const p = searchModalEvent();
      if (!p.id) { showView('events'); return; }
      loadEventDetail(p.id, true);
    }
  });
  const bibBtn = $('#modalBibBtn');
  if (bibBtn) bibBtn.onclick = () => { const v = $('#modalBibInput') ? $('#modalBibInput').value : ''; runBibSearch(v); };
  const bibInput = $('#modalBibInput');
  if (bibInput) bibInput.onkeydown = (e) => { if (e.key === 'Enter') runBibSearch(bibInput.value); };
  const bibBack = $('#modalBibBack');
  if (bibBack) bibBack.onclick = showModalCards;
  if (pref === 'bib') showModalBib();
  modal.style.display = 'flex';
}
function closeSearchModal() { const m = $('#searchModal'); if (m) m.style.display = 'none'; }

// ---------- Documentos legales (Términos y Aviso de privacidad) ----------
// Textos completos aprobados por Orlan el 2026-11-18. Se muestran en un
// modal desde la sección "Legal" de la pestaña Cuenta. No se recorta nada.
const LEGAL_DOCS = {
  terms: { title: "Términos y Condiciones — OnlyClick", html: `<h2>Términos y Condiciones — OnlyClick</h2>
<p>Última actualización: 18 de noviembre de 2026.</p>
<h3>1. Aceptación de los términos</h3>
<p>Al usar OnlyClick aceptas estos términos. Si no estás de acuerdo, no uses la plataforma. Para crear una cuenta debes tener al menos 18 años y capacidad legal para contratar en México. Los menores de edad pueden aparecer en las fotos como participantes de un evento, pero las compras las hace un adulto o su tutor.</p>
<h3>2. Sobre el servicio</h3>
<p>OnlyClick es un marketplace de fotografía deportiva que conecta a fotógrafos con corredores y aficionados. Los fotógrafos publican y venden sus fotos de eventos deportivos; los compradores las encuentran con su número de dorsal o con una selfie, usando herramientas de búsqueda con inteligencia artificial, y las adquieren para uso personal. OnlyClick es operado en Ensenada, Baja California, México. Contacto: WhatsApp 644 453 1015 y onlyclick.com.mx.</p>
<h3>3. Tu cuenta</h3>
<p>Eres responsable de la información que registras y de toda la actividad que ocurra desde tu cuenta. Mantén tu contraseña en privado y avísanos de inmediato si detectas un acceso no autorizado. Una persona no puede operar varias cuentas para evadir límites o sanciones. OnlyClick aprueba a los fotógrafos: para vender primero llenas la solicitud y OnlyClick revisa y aprueba tu cuenta.</p>
<h3>4. Fotos: propiedad y licencia</h3>
<p>Los fotógrafos conservan la propiedad y los derechos de autor de las fotos que suben. Al publicarlas otorgan a OnlyClick una licencia no exclusiva y revocable para alojarlas, mostrarlas, generar vistas previas con marca de agua, detectar dorsales y rostros con IA, y venderlas dentro de la plataforma. Esta licencia se mantiene mientras las fotos estén publicadas y por el tiempo razonable necesario para completar las compras y obligaciones asociadas. Solo puedes subir fotos de las que tengas derechos: material propio o con autorización de quien las tomó.</p>
<h3>5. Eventos y álbumes</h3>
<p>Cada evento tiene un álbum con sus fotos. Los álbumes <strong>caducan 60 días después de la fecha del evento</strong> y se borran solos con todo su contenido (fotos y portada), incluidas las fotos ya compradas. Por eso debes descargar tus fotos antes de que se acabe ese plazo: cuando falten 15 días o menos verás el aviso "Se borra en N días" en Mis fotos y recibirás una notificación.</p>
<p>En los <strong>eventos compartidos</strong>, cualquier fotógrafo aprobado puede unirse con su propio precio por foto; el corredor busca su dorsal una vez y ve juntas las fotos de todos. En los <strong>álbumes exclusivos OnlyClick</strong>, contratados por un organizador, las fotos se descargan gratis para los participantes, el organizador le paga directo a OnlyClick y ningún otro fotógrafo puede subir fotos a la venta en ese álbum.</p>
<h3>6. Precios y descuentos</h3>
<p>El precio por foto lo fija cada fotógrafo para su evento. Aplican descuentos por volumen: la 4ª y 5ª foto tienen 20% de descuento, y el paquete de 10 fotos tiene 25% de descuento sobre el total. Los precios se muestran en pesos mexicanos (MXN) y pueden cambiar para eventos nuevos sin afectar compras ya hechas.</p>
<h3>7. Comisiones y pagos a fotógrafos</h3>
<p>Por cada venta se descuenta en total el <strong>13.65%</strong>: la comisión del procesador de pagos (Clip, 4.06% con IVA incluido) y la comisión de OnlyClick (10% después de Clip). El fotógrafo se queda con el <strong>86.35%</strong> restante. Ejemplo: en una foto de $20 MXN, Clip se queda $0.81, OnlyClick $1.92 y el fotógrafo $17.27.</p>
<p>Todo el dinero de las ventas cae en la cuenta de OnlyClick y OnlyClick le transfiere su parte a cada fotógrafo a su CLABE en un <strong>máximo de 72 horas</strong> después de la venta, y marca el pago como pagado en la plataforma. El fotógrafo puede ver su desglose (ventas, comisiones y pendiente por pagar) en su panel.</p>
<h3>8. Compras y uso permitido</h3>
<p>Cuando compras una foto recibes una licencia personal y no exclusiva para uso privado: imprimirla, guardarla y compartirla en tus redes sociales. No se permite el uso comercial, la reventa, cederla a medios ni usarla en publicidad sin autorización expresa por escrito del fotógrafo. Las vistas previas sin pagar llevan marca de agua ("ONLYCLICK • VISTA PREVIA"); quitar la marca de agua o redistribuir fotos descargadas está prohibido.</p>
<h3>9. Pagos y reembolsos</h3>
<p>Los pagos se procesan con <strong>Clip</strong>: tarjeta de crédito o débito y efectivo en OXXO. El límite por transacción es de $5,000 MXN. Las fotos son un producto digital: <strong>no hay reembolsos una vez descargada la foto</strong>, salvo que la foto esté defectuosa o no corresponda a lo que compraste (por ejemplo, no eres tú o no es tu dorsal). En ese caso repórtalo <strong>dentro de los 7 días</strong> siguientes a la compra desde la página de la orden o por WhatsApp; OnlyClick revisa el caso y puede reembolsar la orden o una parte. Si pagaste en efectivo en OXXO, la confirmación del pago puede tardar hasta 2 días hábiles.</p>
<h3>10. Impuestos</h3>
<p>Los fotógrafos venden por cuenta propia, no como empleados ni agentes de OnlyClick, y son los únicos responsables de declarar esos ingresos y de los impuestos que les correspondan en México (ISR, IVA). OnlyClick no retiene ni paga impuestos por cuenta de los fotógrafos, salvo que la ley lo exija.</p>
<h3>11. Funciones de inteligencia artificial</h3>
<p>OnlyClick usa IA para detectar dorsales en las fotos y para buscar tus fotos con una selfie. Estas funciones se ofrecen tal cual: mejoran con el uso, pero no garantizan resultados perfectos (una foto puede no aparecer aunque salgas en ella, o puede aparecer una que no es tuya; revísala antes de comprar). <strong>Tu selfie no se guarda</strong>: se usa solo para esa búsqueda y se descarta. No usamos las fotos de los fotógrafos para entrenar modelos de terceros.</p>
<h3>12. Conducta aceptable</h3>
<ul>
<li>No puedes usar OnlyClick para subir o compartir contenido ilegal, difamatorio, violento, sexualmente explícito, discriminatorio o que infrinja derechos de terceros.</li>
<li>No puedes interferir con la plataforma, intentar acceder a áreas restringidas, evadir límites de uso, descargar fotos de forma masiva ni usar bots no autorizados para extraer fotos o datos.</li>
<li>No puedes suplantar a otra persona, registrar información falsa ni revender el acceso a tu cuenta.</li>
</ul>
<h3>13. Reportes y contenido ofensivo</h3>
<p>OnlyClick tiene tolerancia cero con el contenido ofensivo y los usuarios abusivos. Cualquier persona puede reportar una foto, un álbum, un evento o un usuario por WhatsApp o desde la plataforma. Revisamos cada reporte y el contenido que incumple estos términos se elimina; la cuenta que lo publicó se suspende o se cierra.</p>
<h3>14. Propiedad intelectual de OnlyClick</h3>
<p>La marca, el logo, el sitio, el código y los materiales de OnlyClick son propiedad de OnlyClick. No puedes copiarlos, modificarlos ni usarlos comercialmente sin autorización por escrito. Las fotos publicadas en la plataforma siguen siendo de sus respectivos fotógrafos.</p>
<h3>15. Reclamaciones por infracción de derechos</h3>
<p>Si crees que una foto u otro contenido publicado en OnlyClick infringe tus derechos, escríbenos por WhatsApp con la información necesaria para evaluar el reclamo (identificación de la obra, prueba de titularidad, enlace del contenido y tus datos de contacto). Retiramos rápido el contenido que claramente infrinja derechos y suspendemos cuentas con infracciones reincidentes.</p>
<h3>16. Enlaces y servicios de terceros</h3>
<p>OnlyClick puede enlazar a sitios o integrarse con servicios de terceros (Clip para pagos, WhatsApp, redes sociales, servicios de alojamiento e IA). No controlamos esos servicios y no respondemos por su contenido, disponibilidad o políticas. Tu uso de servicios externos se rige por sus propios términos.</p>
<h3>17. Comunicaciones</h3>
<p>Aceptas recibir comunicaciones electrónicas relacionadas con tu cuenta, ventas, compras, soporte y novedades del producto. Puedes desactivar las comunicaciones de marketing desde la configuración de tu cuenta. Las comunicaciones operacionales (pagos, avisos de caducidad de álbumes, alertas legales) no se pueden desactivar mientras tengas una cuenta activa.</p>
<h3>18. Sin garantías</h3>
<p>OnlyClick se ofrece tal cual y según disponibilidad. No garantizamos disponibilidad ininterrumpida, precisión absoluta de la IA, conservación indefinida de los archivos ni resultados específicos de venta. Trabajamos para mantener un servicio estable, pero el uso es bajo tu propio riesgo.</p>
<h3>19. Limitación de responsabilidad</h3>
<p>En la máxima medida permitida por la ley, OnlyClick no responde por daños indirectos, incidentales, especiales, punitivos o consecuentes, ni por pérdida de ganancias, datos o reputación derivados del uso de la plataforma. Nuestra responsabilidad total agregada en cualquier caso queda limitada a los montos que nos hayas pagado en los doce meses previos al hecho que motivó el reclamo.</p>
<h3>20. Indemnización</h3>
<p>Te comprometes a mantener indemne a OnlyClick, sus directivos y colaboradores frente a reclamos de terceros derivados del contenido que publiques, del uso indebido de la plataforma o del incumplimiento de estos términos.</p>
<h3>21. Cambios en los términos</h3>
<p>Podemos actualizar estos términos cuando lancemos nuevas funciones, cambien las regulaciones aplicables o necesitemos aclarar reglas. Avisaremos los cambios materiales por correo o dentro de la plataforma antes de que entren en vigor. Si sigues usando la plataforma después de la fecha indicada, aceptas la nueva versión.</p>
<h3>22. Suspensión y terminación</h3>
<p>Puedes cerrar tu cuenta cuando quieras desde tu configuración. Podemos suspender o terminar cuentas que incumplan estos términos, presenten riesgo legal o de seguridad, o realicen fraude. Antes de una terminación definitiva intentamos contactarte y darte oportunidad de apelar, salvo que un cierre inmediato sea necesario por motivos legales.</p>
<h3>23. Ley aplicable</h3>
<p>Estos términos se rigen por las leyes de México. Cualquier controversia se someterá a los tribunales competentes de Ensenada, Baja California, salvo que la ley de protección al consumidor disponga otra cosa de forma obligatoria.</p>
<h3>24. Disposiciones generales</h3>
<p>Si alguna cláusula resulta inválida, las demás siguen vigentes. La falta de ejercicio de un derecho no implica renuncia. No puedes ceder estos términos sin nuestro consentimiento; nosotros sí podemos cederlos a una entidad sucesora. Los reclamos deben presentarse en el plazo máximo de un año desde el hecho que les dio origen, salvo que la ley aplicable establezca lo contrario.</p>` },
  privacy: { title: "Aviso de Privacidad — OnlyClick", html: `<h2>Aviso de Privacidad — OnlyClick</h2>
<p>Última actualización: 18 de noviembre de 2026.</p>
<p>OnlyClick, con domicilio en Ensenada, Baja California, México, es responsable del tratamiento de tus datos personales. Contacto: WhatsApp 644 453 1015 y onlyclick.com.mx.</p>
<h3>1. Información que recopilamos</h3>
<ul>
<li><strong>Datos de cuenta:</strong> correo electrónico, nombre, contraseña (guardada con hash, nunca la vemos en texto plano), tipo de cuenta (atleta o fotógrafo) y el nombre con el que firmas tus fotos.</li>
<li><strong>Datos de fotógrafos:</strong> CLABE para pagarte tus ventas, historial de ventas y ganancias.</li>
<li><strong>Fotos y metadatos:</strong> las imágenes que subes como fotógrafo, los dorsales que detecta la IA, las portadas de los eventos y los datos del álbum.</li>
<li><strong>Selfies para búsqueda:</strong> cuando buscas tus fotos con una selfie, la foto se usa solo para esa búsqueda y <strong>no se guarda</strong>. Se descarta al terminar.</li>
<li><strong>Compras y pagos:</strong> órdenes, fotos compradas, totales y metadatos de pago. Los números de tarjeta los procesa Clip directamente, nunca los guardamos nosotros.</li>
<li><strong>Datos de uso y dispositivo:</strong> páginas que visitas, búsquedas que haces, dirección IP, navegador e idioma, para que la plataforma funcione y para seguridad.</li>
<li><strong>Cookies y tecnologías similares:</strong> solo las estrictamente necesarias para mantener tu sesión activa, recordar tu carrito y tus preferencias. No usamos cookies de publicidad ni de analítica de terceros.</li>
</ul>
<h3>2. Cómo usamos tus datos</h3>
<ul>
<li>Operar la plataforma: mostrar fotos, procesar compras, pagarle a los fotógrafos y darte soporte.</li>
<li>Funciones de IA: detección de dorsales y búsqueda por selfie para que encuentres tus fotos.</li>
<li>Mejorar el servicio: analizar el uso de forma general para detectar errores y priorizar funciones.</li>
<li>Seguridad y prevención de fraude: detectar abuso, proteger cuentas y cumplir obligaciones legales. Los registros de compra se usan para prevenir fraudes y para responder disputas de pago.</li>
<li>Comunicación: enviarte avisos de tu cuenta, de tus ventas o compras, de la caducidad de álbumes y novedades del producto. Puedes salirte del marketing cuando quieras.</li>
</ul>
<p><strong>No vendemos tus datos y no los compartimos con anunciantes.</strong></p>
<h3>3. Reconocimiento facial y datos biométricos</h3>
<ul>
<li>Las fotos de los fotógrafos se procesan con inteligencia artificial (Google Gemini) para detectar dorsales y rostros y ayudarte a encontrar tus fotos.</li>
<li>Cuando buscas por selfie, tu foto se compara con las fotos del evento solo durante esa búsqueda y <strong>se elimina al terminar. No la guardamos, no la vendemos y no la usamos para entrenar modelos de terceros.</strong></li>
<li>La búsqueda por selfie es opcional. Puedes buscar por evento, fecha o dorsal sin necesidad de usarla.</li>
</ul>
<h3>4. Con quién compartimos información</h3>
<ul>
<li><strong>Proveedores de servicio que necesitamos:</strong> Clip (pagos), Supabase (alojamiento, base de datos y almacenamiento de fotos), Vercel (alojamiento del sitio), Google Gemini (inteligencia artificial) y Gmail (correos de avisos y ventas).</li>
<li><strong>Fotógrafos y compradores:</strong> cuando compras, el fotógrafo ve qué se vendió y los datos de la orden que necesita para completarla; nunca recibe tus datos de tarjeta.</li>
<li><strong>Cumplimiento legal y seguridad:</strong> cuando lo requiera la ley, una orden judicial, o para proteger a los usuarios de fraude, abuso o daño inminente.</li>
<li><strong>Transferencias de negocio:</strong> si OnlyClick participa en una fusión, venta o reestructura, tus datos pueden transferirse a la nueva entidad bajo los mismos términos.</li>
</ul>
<h3>5. Cookies</h3>
<p>Usamos solo cookies y almacenamiento local estrictamente necesarios para que la plataforma funcione: mantener tu sesión activa, guardar tu carrito (separado por cuenta) y recordar tus preferencias. No usamos cookies de publicidad ni de medición de terceros. Si desactivas las necesarias, partes de la plataforma pueden dejar de funcionar.</p>
<h3>6. Seguridad</h3>
<ul>
<li>Los datos viajan cifrados (TLS) entre tu teléfono y nuestros servidores.</li>
<li>Las contraseñas se guardan con hash moderno; nunca las vemos en texto plano.</li>
<li>El acceso a los datos se limita al personal autorizado de OnlyClick.</li>
</ul>
<p>Ningún sistema es perfecto. Si encuentras una vulnerabilidad, escríbenos por WhatsApp para arreglarla rápido.</p>
<h3>7. Tus derechos (ARCO)</h3>
<p>Conforme a la Ley Federal de Protección de Datos Personales en Posesión de los Particulares (LFPDPPP), tienes derecho a:</p>
<ul>
<li><strong>Acceso:</strong> saber qué información tenemos sobre ti.</li>
<li><strong>Rectificación:</strong> corregir tu perfil y tus datos.</li>
<li><strong>Cancelación:</strong> pedir que borremos tus datos personales que no debamos conservar por motivos legales.</li>
<li><strong>Oposición:</strong> oponerte a usos específicos (como marketing) o limitar ciertos tratamientos.</li>
<li><strong>Revocación del consentimiento:</strong> salirte de funciones como la búsqueda por selfie y el marketing cuando quieras.</li>
</ul>
<p>Para ejercer estos derechos escríbenos por WhatsApp al 644 453 1015 o desde tu cuenta. Te responderemos en los plazos que marca la ley.</p>
<h3>8. Retención de datos</h3>
<ul>
<li><strong>Datos de cuenta:</strong> se mantienen mientras tu cuenta está activa. Tras eliminarla se borran o anonimizan en un plazo razonable, salvo lo que debamos conservar por obligación legal, contable o anti-fraude.</li>
<li><strong>Fotos:</strong> se mantienen mientras el álbum está publicado. Los álbumes caducan 60 días después de la fecha del evento y se borran con todo su contenido.</li>
<li><strong>Selfies:</strong> nunca se guardan; se descartan al terminar cada búsqueda.</li>
<li><strong>Registros de compras y fiscales:</strong> se conservan el tiempo requerido por la legislación fiscal y contable.</li>
</ul>
<h3>9. Menores de edad</h3>
<p>OnlyClick no se dirige a menores de 18 años para crear cuentas. Sin embargo, los menores pueden aparecer en las fotos como participantes de un evento deportivo, y las compras las hace un adulto o su tutor. Si crees que un menor creó una cuenta o que tenemos información de un menor, escríbenos y la borraremos.</p>
<h3>10. Transferencias internacionales</h3>
<p>OnlyClick opera desde México y usa proveedores ubicados en Estados Unidos (Supabase, Vercel, Google y Clip). Cuando tus datos se procesan en esos servicios, se transfieren conforme a los mecanismos reconocidos por las leyes de privacidad aplicables.</p>
<h3>11. Cambios a este aviso</h3>
<p>Podemos actualizar este aviso cuando lancemos funciones, cambien las regulaciones o cambien proveedores. Avisaremos los cambios materiales por correo o dentro de la plataforma antes de que entren en vigor. La fecha al inicio refleja la versión más reciente.</p>` },
  carreras: { title: "Términos y Condiciones — OnlyClick Carreras", html: `<h2>Términos y Condiciones — OnlyClick Carreras</h2>
<p>Última actualización: 12 de diciembre de 2026.</p>
<p>Estos términos aplican al área de carreras de OnlyClick (carreras.onlyclick.com.mx): inscripciones en línea, boleto con QR, entrega de kits, resultados y tiempos. Están escritos en lenguaje claro; si algo no se entiende, escríbenos por WhatsApp al 644 453 1015.</p>
<h3>1. Qué es OnlyClick Carreras</h3>
<p>OnlyClick Carreras es una plataforma para publicar carreras e inscribirse en línea. <strong>El organizador de cada carrera es el responsable del evento</strong>: la ruta, la fecha, la hora, los premios, la seguridad y todo lo que pase el día de la carrera. OnlyClick pone la herramienta de inscripción, el boleto con QR y, cuando el organizador lo contrata, el cronometraje con QR y las fotos.</p>
<h3>2. Inscripciones y pago</h3>
<ul>
<li>Te inscribes creando tu cuenta y pagando en línea con tarjeta u OXXO, a través de Clip, de forma segura. Nunca guardamos los datos de tu tarjeta.</li>
<li>Al precio de la inscripción se le suma el <strong>cargo por servicio bancario</strong> (la comisión de la pasarela de pago), que paga el atleta. El total que vas a pagar se te muestra antes de confirmar; no hay cargos sorpresa después.</li>
<li><strong>Tu inscripción queda confirmada solo cuando el pago se confirma.</strong> Con tarjeta suele ser en minutos; con OXXO puede tardar horas y hasta 1 o 2 días hábiles. Mientras el pago no se confirme, tu lugar y tu número de dorsal no están apartados.</li>
<li>Si la carrera tiene cupo y se llena, las inscripciones se cierran. Si tiene fecha límite, después de esa fecha ya no te puedes inscribir en línea.</li>
<li>Tu número de dorsal se asigna en orden de pago confirmado.</li>
</ul>
<h3>3. Boleto con QR y entrega de kits</h3>
<ul>
<li>Al confirmarse tu pago, en tu cuenta, en «Mis inscripciones», te aparece tu <strong>boleto con código QR</strong> y tu número de dorsal. Ese QR es personal: no lo compartas, porque quien lo presente puede recoger tu kit.</li>
<li>Para recoger tu kit enseñas el QR desde tu teléfono o en captura de pantalla. El organizador lo escanea y queda marcada la entrega; el mismo QR no se puede usar dos veces.</li>
<li>El lugar, la fecha y el horario de entrega de kits los pone el organizador en la página de la carrera. Si no recoges tu kit en ese horario, es con el organizador, no con OnlyClick.</li>
</ul>
<h3>4. Carta responsiva</h3>
<p>Al inscribirte aceptas la <strong>carta responsiva digital</strong> de la carrera: declaras que estás en condiciones físicas de participar, que asumes el riesgo propio de la actividad deportiva y que autorizas el uso de tu imagen en las fotos del evento. La aceptación queda registrada con fecha y hora en tu inscripción. Si no estás de acuerdo, no completes la inscripción.</p>
<h3>5. Cancelaciones y reembolsos</h3>
<ul>
<li><strong>Los reembolsos los decide el organizador</strong> de cada carrera, según sus reglas. OnlyClick procesa el reembolso cuando el organizador lo autoriza.</li>
<li>Si el organizador cancela la carrera, él decide si reembolsa, reprograma o transfiere tu inscripción a otra fecha, y debe avisarte. OnlyClick le ayuda a comunicarlo por la plataforma.</li>
<li>El cargo por servicio bancario puede no ser reembolsable, porque lo cobra la pasarela de pago y no se devuelve.</li>
<li>Si pagaste y tu inscripción no se confirmó (por ejemplo, pagaste en OXXO después de la fecha límite), escríbenos por WhatsApp y lo revisamos contigo y con el organizador.</li>
</ul>
<h3>6. Cambios de fecha o de lugar</h3>
<p>Si el organizador cambia la fecha, la hora o el lugar de la carrera, debe avisarlo por la plataforma y por sus canales. Tu inscripción sigue valiendo para la nueva fecha, salvo que el organizador diga otra cosa. OnlyClick no es responsable de esos cambios, pero te avisamos en cuanto el organizador los publique.</p>
<h3>7. Resultados y tiempos con QR</h3>
<ul>
<li>Cuando la carrera tiene cronometraje con QR, tu tiempo se registra al escanear el QR de tu dorsal en la meta.</li>
<li>Los tiempos y lugares son <strong>de referencia</strong>: pueden corregirse si hay un error de lectura, un dorsal tapado o una reclamación. El resultado oficial lo valida el organizador.</li>
<li>Si tu tiempo no aparece o está mal, repórtalo al organizador el mismo día de la carrera, cuando todavía se puede revisar.</li>
</ul>
<h3>8. Fotos del evento</h3>
<p>Cuando OnlyClick cubre las fotos de la carrera, podrás buscarlas por tu número de dorsal o por selfie y comprarlas en onlyclick.com.mx. Al inscribirte autorizas que tu imagen aparezca en esas fotos, como dice la carta responsiva. Los álbumes se borran 60 días después del evento, así que descarga tus fotos antes.</p>
<h3>9. Carreras solo informativas</h3>
<p>Algunas carreras aparecen en el calendario solo como información, con la marca «Solo informativa». En esos casos <strong>no hay inscripción en OnlyClick</strong>: puede ser presencial con el organizador o sin inscripción, solo presentarse. Nosotros no cobramos ni generamos boleto. La página de la carrera dice cómo participar.</p>
<h3>10. Responsabilidades del organizador</h3>
<ul>
<li>Publicar información verdadera: fecha, lugar, distancias, precios, cupo, premios y entrega de kits.</li>
<li>Realizar el evento como lo anunció, con la seguridad y los permisos que correspondan.</li>
<li>Entregar los kits y premios ofrecidos y atender las reclamaciones de los corredores.</li>
<li>Decidir y comunicar cancelaciones, cambios y reembolsos.</li>
</ul>
<h3>11. Responsabilidades del corredor</h3>
<ul>
<li>Inscribirte con tus datos verdaderos y en la categoría que te corresponde.</li>
<li>Cuidar tu boleto con QR y presentarlo para recoger tu kit.</li>
<li>Llegar a tiempo, seguir la ruta y las indicaciones del organizador, y correr con tu dorsal visible para que te registren el tiempo y salgas en las fotos.</li>
<li>Participar solo si estás en condiciones de salud para hacerlo.</li>
</ul>
<h3>12. Tus datos personales</h3>
<p>Tus datos de inscripción (nombre, correo, categoría, talla, contacto de emergencia) se usan para operar la carrera y se comparten con el organizador de esa carrera, que los necesita para entregar kits y publicar resultados. El detalle completo está en nuestro <button type="button" class="linklike" onclick="openLegalDoc('privacy')">Aviso de Privacidad</button>. No vendemos tus datos.</p>
<h3>13. Contacto</h3>
<p>Para dudas de la plataforma, tu cuenta o tu pago: WhatsApp 644 453 1015. Para dudas del evento (ruta, kits, premios, cambios): directamente con el organizador, cuyo WhatsApp aparece en la página de su carrera.</p>
<h3>14. Cambios en estos términos</h3>
<p>Podemos actualizar estos términos cuando lancemos funciones nuevas o cambien las reglas aplicables. Avisaremos los cambios importantes dentro de la plataforma. Si sigues usando OnlyClick Carreras después del aviso, aceptas la nueva versión. Estos términos se rigen por las leyes de México.</p>` },
};
function openLegalDoc(key) {
  const doc = LEGAL_DOCS[key]; if (!doc) return;
  const titleEl = $('#legalModalTitle'); if (titleEl) titleEl.textContent = doc.title;
  const body = $('#legalModalBody');
  if (body) { body.innerHTML = doc.html; body.scrollTop = 0; }
  const m = $('#legalModal'); if (m) m.style.display = 'flex';
}
function closeLegalDoc() { const m = $('#legalModal'); if (m) m.style.display = 'none'; }

// ---- Sin resultados: 3 salidas en vez de un "no hay fotos" ----
// Cuando una búsqueda por dorsal o selfie no encuentra nada, se muestra
// "Todavía no te encontramos" con tres caminos: probar con el dorsal,
// probar con la selfie, o ver todo (el álbum en el evento, los eventos
// en el inicio). OnlyClick no tiene panel de filtros: "ajustar filtros"
// es ver todas las fotos del evento (o todos los eventos).
function emptySearchHtml(opts) {
  const what = opts.bib ? 'el dorsal ' + opts.bib : 'tu cara';
  return `<div class="card"><h3>Todavía no te encontramos</h3>
  <p class="muted">No hay fotos con ${esc(what)}${opts.eventName ? ' en ' + esc(opts.eventName) : ' en ningún evento'}.</p>
  <div class="row">
    <button class="primary" data-empty="bib">Prueba con tu dorsal</button>
    <button class="primary" data-empty="selfie">Prueba con una selfie</button>
    <button class="secondary" data-empty="browse">${opts.scope === 'event' ? 'Ver todas las fotos' : 'Ver eventos'}</button>
  </div></div>`;
}
function bindEmptySearch(box, ctx) {
  box.querySelectorAll('[data-empty]').forEach(b => b.onclick = () => {
    const kind = b.dataset.empty;
    if (kind === 'bib') {
      // Abrir el modal ya en el formulario de dorsal (ya no hay campo
      // de dorsal fuera del modal).
      openSearchModal('bib');
    } else if (kind === 'selfie') {
      if (ctx.eventId) pickSelfieAndSearch(ctx.eventId, ctx.eventName, ctx.statusEl, ctx.resultsEl);
      else alert('Aún no hay eventos para buscar.');
    } else if (kind === 'browse') {
      if (ctx.scope === 'event' && ctx.eventId) loadEventDetail(ctx.eventId);
      else showView('events');
    }
  });
}
function emptySearchCtx(eventId, eventName, statusEl, resultsEl) {
  const scope = (onEventDetail() && currentEvent === eventId) ? 'event' : 'home';
  return { eventId, eventName, statusEl, resultsEl, scope };
}

// Dibuja los resultados de una búsqueda por dorsal en la cuadrícula del
// evento (#evGrid) o en el inicio (#searchResults). La búsqueda en vivo y
// la restauración al volver con la flecha de atrás (o cerrar la vista
// ampliada) usan lo mismo: #evGrid YA es una cuadrícula, no se anida otra
// dentro (el título ocupaba la primera celda y TODAS las fotos caían en
// la segunda columna, apiladas a la derecha); en el inicio (#searchResults,
// un div normal) sí hace falta el grid interno.
function renderBibResults(bib, photos, ev, scope) {
  const box = scope === 'event' ? $('#evGrid') : $('#searchResults');
  if (!box) return false;
  currentPhotos = photos;
  // La búsqueda reemplaza la cuadrícula del álbum: esconder "Ver más
  // fotos" (sus fotos son del álbum completo, no de los resultados).
  const evMoreWrap = document.getElementById('evMoreWrap'); if (evMoreWrap) evMoreWrap.style.display = 'none';
  const cards = photos.map(p => photoCard(p)).join('');
  const pkgHtml = packageOffersHtml(photos);
  box.innerHTML = scope === 'event'
    ? `<p style="grid-column: 1 / -1">${photos.length} foto(s) con el dorsal ${esc(bib)}:</p>${pkgHtml}${cards}`
    : `<p>${photos.length} foto(s) con el dorsal ${esc(bib)}:</p>${pkgHtml}<div class="grid">${cards}</div>`;
  bindPackageOffers(box, photos, bib);
  bindPhotos(photos);
  return true;
}

// Al volver con la flecha de atrás (o cerrar la vista ampliada) a un
// estado de búsqueda por dorsal: se vuelven a dibujar esos resultados
// en vez del álbum completo o del inicio. Desde la memoria si es la
// última búsqueda; si no, se vuelve a pedir al servidor (p. ej. se
// buscó otro dorsal después). Si el detalle del evento no está cargado,
// se carga el álbum y encima se ponen los resultados.
async function restoreBibSearch(st) {
  const bib = st.searchBib;
  const eventId = st.event || null;
  const scope = (st.view === 'events' && eventId) ? 'event' : 'home';
  if (scope === 'event') {
    if (!onEventDetail() || currentEvent !== eventId) await loadEventDetail(eventId);
  } else if (st.view === 'events') showView('events');
  else showView('home');
  if (lastBibSearch && lastBibSearch.bib === bib && lastBibSearch.eventId === eventId) {
    renderBibResults(bib, lastBibSearch.photos, { id: eventId }, scope);
    return;
  }
  try {
    const r = await api('/api/search?bib=' + encodeURIComponent(bib) + (eventId ? '&eventId=' + eventId : ''));
    if (r.photos && r.photos.length) {
      lastBibSearch = { bib, eventId, photos: r.photos, scope };
      renderBibResults(bib, r.photos, { id: eventId }, scope);
    }
    // Sin resultados (se borraron): queda el álbum / inicio como está.
  } catch (_) { /* queda la vista como está: álbum o inicio */ }
}

// Buscar por dorsal desde el formulario del modal. En el inicio busca
// en la carrera elegida con los botones del modal (por defecto la más
// reciente con fotos); dentro de un evento, solo en ese evento. Los
// resultados se muestran donde corresponde (inicio o detalle) y el modal
// se cierra al buscar.
async function runBibSearch(bib) {
  bib = String(bib || '').trim();
  if (!bib) return;
  closeSearchModal();
  const ev = searchModalEvent();
  const t = searchTargets();
  const box = t.resultsEl;
  if (!box) return;
  // La búsqueda reemplaza la cuadrícula del álbum: esconder "Ver más
  // fotos" (sus fotos son del álbum completo, no de los resultados).
  const evMoreWrap = document.getElementById('evMoreWrap'); if (evMoreWrap) evMoreWrap.style.display = 'none';
  if (bib.includes('@')) { box.innerHTML = '<p>Escribe solo tu número de dorsal, sin correo.</p>'; return; }
  box.innerHTML = '<p>Buscando…</p>';
  try {
    const r = await api('/api/search?bib=' + encodeURIComponent(bib) + (ev.id ? '&eventId=' + ev.id : ''));
    currentPhotos = r.photos;
    if (r.photos.length) {
      renderBibResults(bib, r.photos, ev, t.scope);
      // La búsqueda queda en el historial: al cerrar la vista ampliada
      // (o picar atrás) se vuelve a estos resultados, no al álbum
      // completo ni a la lista de eventos.
      lastBibSearch = { bib, eventId: ev.id || null, photos: r.photos, scope: t.scope };
      pushNav({ view: currentView, event: ev.id || null, searchBib: bib });
    } else {
      const ctx = emptySearchCtx(ev.id || latestEventId, ev.name || latestEventName, t.statusEl, box);
      box.innerHTML = emptySearchHtml({ bib, eventName: ev.name || latestEventName, scope: ctx.scope });
      bindEmptySearch(box, ctx);
    }
    bindPhotos(r.photos);
    trackView('search', null, ev.id || null, bib);
  } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; }
}

// ---- Búsqueda por selfie, Fase 1 (reconocimiento facial con Gemini) ----
// La selfie se compara contra las fotos del evento en lotes de 8, con 4
// llamadas en paralelo a /api/face-search. Cada lote es una llamada
// corta (el servidor solo lee 8 miniaturas y hace una llamada a Gemini),
// así ninguna pasa de ~10 s y la búsqueda completa de un evento grande
// tarda ~1-3 min. El avance y el tiempo estimado se muestran mientras
// tanto. La selfie NO se sube para guardarse: solo viaja en el cuerpo de
// cada llamada y el servidor la usa y la olvida. No hay cobro en Fase 1.
const FACE_BATCH = 8;
const FACE_WORKERS = 4;

// Resolución de una imagen ya cargada (para guardar los metadatos de la
// foto al subirla: la vista ampliada los muestra sin volver a leerla).
function imageSize(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = reject;
    img.src = dataUrl;
  });
}

// Achica una imagen en el teléfono (el downscale del panel vive dentro
// de loadPhotographer y aquí no se ve): la selfie se manda en 800px.
function downscaleImage(dataUrl, maxW, quality) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, (maxW || 1200) / img.width);
      const c = document.createElement('canvas'); c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', quality || 0.85));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

function faceTimeLeft(startedAt, checked, total) {
  if (!checked || !total || checked >= total) return '';
  const el = (Date.now() - startedAt) / 1000;
  const left = Math.max(0, Math.round((el / checked) * (total - checked)));
  if (left < 60) return ' · quedan ~' + left + ' s';
  return ' · quedan ~' + Math.ceil(left / 60) + ' min';
}

async function runFaceSearch(eventId, eventName, selfieDataUrl, statusEl, resultsEl) {
  const state = { cancelled: false, stopped: '', checked: 0, total: 0, errors: 0, matches: new Map(), startedAt: Date.now() };
  const selfieBase64 = selfieDataUrl.split(',')[1] || '';
  function renderStatus() {
    if (!statusEl) return;
    statusEl.innerHTML = `Buscando tu cara en ${esc(eventName)}… revisadas ${state.checked} de ${state.total} fotos${faceTimeLeft(state.startedAt, state.checked, state.total)} <button id="faceCancel" class="secondary">Cancelar</button>`;
    const c = statusEl.querySelector('#faceCancel');
    if (c) c.onclick = () => { state.cancelled = true; statusEl.textContent = 'Cancelando…'; };
  }
  function renderResults(note) {
    const list = [...state.matches.values()];
    currentPhotos = list;
    // La búsqueda reemplaza la cuadrícula del álbum: esconder "Ver más
    // fotos" (sus fotos son del álbum completo, no de los resultados).
    const evMoreWrap = document.getElementById('evMoreWrap'); if (evMoreWrap) evMoreWrap.style.display = 'none';
    if (!resultsEl) return;
    if (list.length) {
      // #evGrid YA es una cuadrícula: no anidar otra dentro (mismo bug
      // que en la búsqueda por dorsal: el título ocupaba la primera
      // celda y todas las fotos caían en la segunda columna). En el
      // inicio (#searchResults, div normal) sí hace falta el interno.
      const cards = list.map(p => photoCard(p)).join('');
      const title = `${list.length} foto(s) donde sales tú en ${esc(eventName)}:${note ? ' ' + esc(note) : ''}`;
      const pkgHtml = packageOffersHtml(list);
      resultsEl.innerHTML = resultsEl.classList.contains('grid')
        ? `<p style="grid-column: 1 / -1">${title}</p>${pkgHtml}${cards}`
        : `<p>${title}</p>${pkgHtml}<div class="grid">${cards}</div>`;
      bindPackageOffers(resultsEl, list, null);
    } else {
      const ctx = emptySearchCtx(eventId, eventName, statusEl, resultsEl);
      resultsEl.innerHTML = emptySearchHtml({ eventName, scope: ctx.scope }) + '<p class="muted">Tip: prueba con otra selfie de frente y con buena luz.</p>' + (note ? `<p class="muted">${esc(note)}</p>` : '');
      bindEmptySearch(resultsEl, ctx);
    }
    bindPhotos(list);
    if (statusEl && statusEl !== resultsEl) statusEl.textContent = '';
  }
  async function oneChunk(offset) {
    if (state.cancelled) return;
    try {
      const r = await api('/api/face-search', { method: 'POST', body: JSON.stringify({ eventId, selfieBase64, mimeType: 'image/jpeg', offset, limit: FACE_BATCH }) });
      if (!r.ok) {
        // Sin llave de IA o la IA no respondió: no vale la pena seguir.
        state.errors++;
        if (r.reason === 'no-key') { state.stopped = 'no-key'; state.cancelled = true; if (statusEl) statusEl.textContent = 'La búsqueda por selfie no está disponible ahorita, prueba con tu dorsal.'; return; }
        if (r.reason === 'ia-error') { state.stopped = 'ia-error'; state.cancelled = true; if (statusEl) statusEl.textContent = 'La IA no respondió, inténtalo de nuevo en un rato.'; return; }
        return;
      }
      if (state.total === 0) state.total = Number(r.total) || 0;
      state.checked += Number(r.checked) || 0;
      for (const p of (r.matches || [])) if (!state.matches.has(p.id)) state.matches.set(p.id, p);
      renderStatus();
    } catch (_) { state.errors++; state.checked += FACE_BATCH; renderStatus(); }
  }
  if (statusEl) statusEl.textContent = 'Buscando tu cara…';
  // Fase 2: primero se intenta la búsqueda instantánea (caras ya
  // indexadas con Rekognition). Si el evento aún no tiene índice, o no
  // hay llaves de AWS, se sigue con la Fase 1 (lotes con Gemini) y la
  // búsqueda nunca se rompe. Si en la selfie no se ve ninguna cara, se
  // avisa y se para (la Fase 1 tampoco la encontraría).
  try {
    const inst = await api('/api/face-search-instant', { method: 'POST', body: JSON.stringify({ eventId, selfieBase64, mimeType: 'image/jpeg' }) });
    if (inst.ok) {
      const secs = Math.max(1, Math.round((Date.now() - state.startedAt) / 1000));
      for (const p of (inst.matches || [])) if (!state.matches.has(p.id)) state.matches.set(p.id, p);
      state.total = Number(inst.total) || state.matches.size;
      state.checked = state.total;
      renderResults('Búsqueda instantánea · ' + secs + ' s');
      return;
    }
    if (inst.reason === 'no-face') { if (statusEl) statusEl.textContent = 'No se ve tu cara en la selfie, prueba otra de frente y con buena luz.'; return; }
    // no-index / no-key / ia-error: se sigue con la Fase 1 abajo.
  } catch (_) { /* sin conexión al endpoint instantáneo: Fase 1 */ }
  // Primer lote: dice cuántas fotos tiene el evento y calienta la
  // conexión. Los demás lotes van después, 4 en paralelo.
  await oneChunk(0);
  if (!state.cancelled && state.total > FACE_BATCH) {
    const offsets = [];
    for (let o = FACE_BATCH; o < state.total; o += FACE_BATCH) offsets.push(o);
    await runPool(offsets, FACE_WORKERS, oneChunk);
  }
  if (state.cancelled) {
    // Si la IA se detuvo y ya había fotos encontradas, se muestran con
    // el aviso; si no había ninguna, queda el mensaje de error en statusEl.
    if (state.stopped && state.matches.size) { renderResults('La IA dejó de responder, se muestran las fotos revisadas hasta ahora.'); return; }
    if (state.stopped) return;
    // Si se canceló a la mitad, se muestra lo que sí se alcanzó a revisar.
    renderResults('Búsqueda cancelada, se muestran las fotos revisadas hasta ahora.');
    return;
  }
  renderResults(state.errors ? 'Algunas fotos no se pudieron revisar, si no aparece tu foto inténtalo de nuevo.' : '');
}

// Pregunta CÓMO quiere su selfie y luego abre el selector: con la
// cámara de frente ahí mismo ("Tomar foto", capture="user") o con una
// foto que ya tiene ("Elegir de la galería"). Sin capture el navegador
// solo ofrece la galería y el corredor tendría que salirse a tomarse la
// foto y volver a entrar. statusEl muestra el avance, resultsEl las
// fotos encontradas (pueden ser el mismo elemento, como en el inicio).
async function pickSelfieAndSearch(eventId, eventName, statusEl, resultsEl) {
  if (!eventId) { if (statusEl) statusEl.textContent = 'Aún no hay eventos para buscar.'; return; }
  // Sin lugar donde mostrar el selector, abre la galería como antes.
  if (!statusEl || !statusEl.parentNode) { openSelfieInput(false, eventId, eventName, statusEl, resultsEl); return; }
  document.querySelectorAll('.selfie-chooser').forEach(n => n.remove());
  const chooser = document.createElement('div');
  chooser.className = 'selfie-chooser';
  chooser.innerHTML = '<p class="muted">¿Cómo quieres tu selfie?</p><div class="row"><button type="button" class="primary" data-pick="camera">📷 Tomar foto</button><button type="button" class="secondary" data-pick="gallery">🖼️ Elegir de la galería</button></div>';
  statusEl.after(chooser);
  chooser.querySelectorAll('[data-pick]').forEach(b => b.onclick = () => {
    chooser.remove();
    openSelfieInput(b.dataset.pick === 'camera', eventId, eventName, statusEl, resultsEl);
  });
}

// Abre el selector de foto (cámara de frente si withCamera, galería si
// no), achica la selfie y arranca la búsqueda en el evento dado.
function openSelfieInput(withCamera, eventId, eventName, statusEl, resultsEl) {
  const input = document.createElement('input');
  input.type = 'file'; input.accept = 'image/*';
  if (withCamera) input.setAttribute('capture', 'user');
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) { if (statusEl) statusEl.textContent = 'Ese archivo no es una foto.'; return; }
    if (statusEl) statusEl.textContent = 'Preparando tu selfie…';
    const dataUrl = await new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(file); });
    let small = await downscaleImage(dataUrl, 800, 0.85);
    if (small.length > 2.5 * 1024 * 1024) small = await downscaleImage(dataUrl, 500, 0.8);
    runFaceSearch(eventId, eventName, small, statusEl, resultsEl);
  };
  input.click();
}

// Tarjeta de evento: portada, nombre, fecha, fotos reales y precio real
// por foto ("Desde $X MXN/foto" o "Descarga gratis"). NUNCA se inventan
// eventos ni precios: solo se muestran los que devuelve /api/events.
// PAQUETE: mostrar cuando Orlan defina el precio — p. ej. una línea
// "Todas tus fotos $Y MXN" junto al precio por foto. No mostrar precio
// inventado.
function eventCard(e) {
  const price = Number(e.priceMxn || 20);
  // Álbum "Próximo evento": se ve la portada, el título y la fecha con la
  // etiqueta "Próximo evento", SIN precio y SIN abrirse (no hay fotos
  // todavía). La tarjeta lleva data-upcoming para que el clic no abra la
  // galería (bindEventCards), ni al dueño.
  if (e.isUpcoming) {
    return `<div class="event-card" data-ev="${e.id}" data-upcoming="1" role="button" tabindex="0">
    <div class="event-cover-wrap">${e.coverPath ? `<img class="event-cover" src="${coverImgUrl(e.id, !!e.isHidden, e.coverPath)}" alt="" loading="lazy">` : '<div class="event-cover event-cover-empty"></div>'}</div>
    <div class="event-body">
      <strong>${esc(e.name)}</strong> <span class="badge official">Próximo evento</span> ${e.isHidden ? '<span class="badge">Oculto</span>' : ''}
      ${e.photographerName ? `<span class="muted">Fotos de ${esc(e.photographerName)}</span>` : ''}
      <span class="muted">${esc(e.sport)} · ${esc(e.eventDate)} · ${esc(e.location)}</span>
      <span class="event-meta">Las fotos estarán disponibles después de la carrera</span>
      <span class="event-cta">Próximamente</span>
    </div></div>`;
  }
  const priceTxt = e.freeMode ? 'Descarga gratis' : 'Desde $' + price + ' MXN/foto';
  return `<div class="event-card" data-ev="${e.id}" role="button" tabindex="0">
    <div class="event-cover-wrap">${e.coverPath ? `<img class="event-cover" src="${coverImgUrl(e.id, !!e.isHidden, e.coverPath)}" alt="" loading="lazy">` : '<div class="event-cover event-cover-empty"></div>'}<span class="event-count">📷 ${e.photoCount || 0} fotos</span></div>
    <div class="event-body">
      <strong>${esc(e.name)}</strong> ${e.isExclusive ? '<span class="badge official">Exclusivo OnlyClick</span>' : (e.isOfficial ? '<span class="badge official">✓ Álbum oficial Only Click</span>' : '')} ${e.isHidden ? '<span class="badge">Oculto</span>' : ''}
      ${e.photographerName ? `<span class="muted">Fotos de ${esc(e.photographerName)}</span>` : ''}
      ${e.isShared ? `<span class="badge">Evento compartido · ${e.participantsCount || 2} fotógrafos</span>` : ''}
      <span class="muted">${esc(e.sport)} · ${esc(e.eventDate)} · ${esc(e.location)}</span>
      <span class="event-meta">${e.photoCount || 0} fotos · ${priceTxt}</span>
      <span class="event-cta">Ver fotos →</span>
    </div></div>`;
}

function bindEventCards() {
  document.querySelectorAll('[data-ev]').forEach(b => {
    b.onclick = () => {
      // Tarjeta "Próximo evento": no se abre el detalle para nadie (no hay
      // fotos todavía y el detalle repetía la misma tarjeta abajo). El dueño
      // lo gestiona en su panel (Gestión → Mis eventos).
      if (b.dataset.upcoming) { showToast(me && me.isOwner ? 'Es un Próximo evento: gestiónalo en tu panel (Gestión → Mis eventos).' : 'Las fotos estarán disponibles después de la carrera.'); return; }
      loadEventDetail(Number(b.dataset.ev), true);
    };
    b.onkeydown = (e) => { if (e.key === 'Enter') b.onclick(); };
  });
}

// Inicio (público, sin login): tarjetas de eventos recientes + cinta de
// fotos mezcladas de todos los álbumes visibles. El titular del hero es
// estático (HTML); el evento más reciente solo se usa como referencia.
async function loadHome() {
  try {
    // Tienda de fotógrafo (2026-12-16): el inicio es la primera pantalla
    // del subdominio; sin esto la tienda abría genérica (sin plantilla ni
    // nombre) porque initStoreMode solo corría en Explorar eventos.
    await ensureStoreMode();
    const r = await api('/api/events');
    allEventsCache = r.events || [];
    const evs = allEventsCache.filter(eventInStore);
    if (evs.length) {
      // La búsqueda del inicio apunta al evento más reciente CON fotos:
      // los "Próximo evento" (sin fotos todavía) y los ocultos no cuentan.
      // Si ninguno califica, queda en null y la búsqueda es global.
      const searchable = evs.filter(e => !e.isUpcoming && !e.isHidden && (e.photoCount || 0) > 0);
      // Lista para el selector de carrera del modal (más reciente primero).
      homeEvents = [...searchable].sort((a, b) => String(b.eventDate || '').localeCompare(String(a.eventDate || '')));
      const ev = homeEvents[0];
      latestEventId = ev ? ev.id : null; latestEventName = ev ? ev.name : '';
    } else {
      latestEventId = null; latestEventName = ''; homeEvents = [];
    }
    // Inicio dividido en dos secciones: primero los \"Próximos eventos\"
    // (álbumes marcados como próximo, sin fotos todavía) y después los
    // \"Eventos recientes\" (con fotos). Antes todos salían juntos bajo
    // \"Eventos recientes\" y el álbum próximo se confundía con los demás.
    const upcoming = evs.filter(e => e.isUpcoming);
    const recent = evs.filter(e => !e.isUpcoming);
    const sections = [];
    if (upcoming.length) sections.push('<h3>Próximos eventos</h3>' + upcoming.map(e => eventCard(e)).join(''));
    if (recent.length) sections.push('<h3>Eventos recientes</h3>' + recent.map(e => eventCard(e)).join(''));
    // Tienda rosa como la muestra: buscador dorado + "Álbumes de
    // carreras" arriba de las tarjetas blancas (álbumes reales de la
    // tienda; si aún no tiene, se dice claro).
    const rosaHead = storeInfo
      ? '<div class="event-search-gold"><label>🔎 Buscar una carrera en OnlyClick<input id="homeStoreEventSearch" type="search" placeholder="Nombre de la carrera, lugar o fecha"></label><div id="homeStoreEventResults"></div></div>'
        + '<div class="store-albums-head"><h3>📷 Álbumes de carreras</h3><span>Ver todos ›</span><p>Encuentra tus fotos por evento</p></div>'
      : '';
    $('#homeEvents').innerHTML = rosaHead + (evs.length ? sections.join('') : '<p class="muted">' + (storeInfo ? 'Esta tienda todavía no tiene álbumes.' : 'Aún no hay eventos publicados.') + '</p>');
    const homeSearch = $('#homeStoreEventSearch');
    if (homeSearch) homeSearch.addEventListener('input', () => renderStoreEventSearch(homeSearch.value, 'homeStoreEventResults'));
    bindEventCards();
    buildPhotoStrip(evs);
    // El inicio es SOLO fotos (2026-12-08): las carreras con
    // inscripciones abiertas viven en la pestaña "Calendario de
    // carreras" (loadCalendar), ya no mezcladas aquí.
  } catch (e) {
    homeEvents = []; latestEventId = null; latestEventName = '';
    $('#homeEvents').innerHTML = '<p class="muted">No se pudieron cargar los eventos.</p>';
  }
}

// Cinta de fotos del inicio: mezcla fotos de TODOS los álbumes visibles
// (unas del Trijex, otras del último, por ejemplo), repartidas por todo
// cada álbum (principio, medio y final), las revuelve y las hace correr en
// bucle. Sin recorte: cada foto se muestra con su proporción natural para
// que no se corte la cabeza. Los álbumes ocultos NO entran en la cinta:
// un álbum oculto no debe asomarse en el inicio ni siquiera con sus
// fotos. Si no hay fotos, la cinta queda vacía.
async function buildPhotoStrip(evs) {
  const box = $('#photoStrip');
  if (!box) return;
  try {
    // Solo álbumes visibles con fotos, los 5 más nuevos (para no hacer
    // muchas peticiones). Los próximos eventos tampoco entran: aún no
    // tienen fotos que mostrar (y si el dueño ya subió alguna, no se
    // asoma hasta quitar lo de próximo).
    const withPhotos = (evs || []).filter(e => (e.photoCount || 0) > 0 && !e.isHidden && !e.isUpcoming);
    if (!withPhotos.length) { if (storeInfo) buildStoreHeroGrid([], (evs || []).filter(e => e.coverPath && !e.isHidden && !e.isUpcoming)); return; }
    const newest = [...withPhotos].sort((a, b) => String(b.eventDate || '').localeCompare(String(a.eventDate || ''))).slice(0, 5);
    // Solo 10 fotos por álbum: la tira solo muestra 10 en total y antes
    // bajaba cada álbum completo (512 fotos en CANACINTRA) en cada carga
    // del inicio (Orlan 2026-11-22).
    const lists = (await Promise.all(newest.map(ev => api('/api/event-get?eventId=' + ev.id + '&limit=10')))).map(r => (r.photos || []).slice()).filter(l => l.length);
    if (!lists.length) { if (storeInfo) buildStoreHeroGrid([], newest); return; }
    // Reparto: 10 fotos como máximo, una por álbum por ronda, para que el
    // mix se vea (si un álbum tiene pocas fotos, los demás completan).
    const takes = lists.map(() => 0);
    let left = 12;
    while (left > 0) {
      let added = false;
      for (let i = 0; i < lists.length && left > 0; i++) {
        if (takes[i] < lists[i].length) { takes[i]++; left--; added = true; }
      }
      if (!added) break;
    }
    // Spread-pick dentro de cada álbum + round-robin entre álbumes.
    const spread = lists.map((photos, i) => {
      const out = [];
      for (let k = 0; k < takes[i]; k++) out.push(photos[Math.floor(k * photos.length / takes[i])]);
      return out;
    });
    const picked = [];
    for (let r = 0; picked.length < 12; r++) {
      let added = false;
      for (let i = 0; i < spread.length && picked.length < 12; i++) {
        if (r < spread[i].length) { picked.push(spread[i][r]); added = true; }
      }
      if (!added) break;
    }
    if (!picked.length) return;
    for (let i = picked.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = picked[i]; picked[i] = picked[j]; picked[j] = t; }
    if (storeInfo) { buildStoreHeroGrid(picked); return; }
    const imgs = picked.map(p => '<img src="' + stripPhotoUrl(p.id) + '" alt="Foto del evento" loading="lazy">').join('');
    box.innerHTML = '<div class="marquee"><div class="marquee-track">' + imgs + imgs + '</div></div>';
    // Hero grande (2026-12-28): foto real como fondo del hero, LIMPIA
    // sin marca (la única limpia de la portada, Orlan 2026-12-28). La
    // elige el servidor en /api/hero-photo (sin parámetros: nadie puede
    // pedir otra foto ni el original; miniatura 400px, rota a diario).
    // Solo principal: en tiendas ya se regresó arriba con su cuadrícula.
    const hero = document.getElementById('hero');
    if (hero) hero.style.backgroundImage = 'url("/api/hero-photo")';
  } catch (e) { /* sin cinta si falla */ }
}


// Cuadrícula 2x2 en el hero de la tienda (Orlan 2026-12-16): 4 fotos de
// los álbumes del fotógrafo, rotando con fundido una por una. Sin fotos
// ni portadas (tienda nueva) no se muestra nada inventado.
let storeHeroTimer=null;
function buildStoreHeroGrid(picked, coverEvs){
  const grid=$('#storeHeroGrid'); if(!grid||!storeInfo) return;
  let urls=(picked||[]).map(p=>photoImgUrl(p.id,true,false));
  if(urls.length<4) urls=urls.concat((coverEvs||[]).filter(e=>e.coverPath).map(e=>coverImgUrl(e.id,!!e.isHidden,e.coverPath)));
  urls=[...new Set(urls)];
  if(storeHeroTimer){clearInterval(storeHeroTimer);storeHeroTimer=null;}
  if(!urls.length){grid.innerHTML='';return;}
  const title=$('#heroTitle');
  if(title&&title.parentNode&&!title.parentNode.classList.contains('store-hero-top')){
    const wrap=document.createElement('div'); wrap.className='store-hero-top';
    title.parentNode.insertBefore(wrap,title); wrap.appendChild(title); wrap.appendChild(grid);
  }
  const cells=[];
  grid.innerHTML='';
  for(let i=0;i<4;i++){
    const cell=document.createElement('div'); cell.className='store-hero-cell';
    const img=document.createElement('img'); img.alt=''; img.loading='lazy';
    img.src=urls[i%urls.length]; img.className='on';
    img.onerror=()=>{cell.style.visibility='hidden';};
    cell.appendChild(img); grid.appendChild(cell); cells.push(img);
  }
  if(urls.length<=4) return;
  let next=4, turn=0;
  storeHeroTimer=setInterval(()=>{
    if(document.hidden||!grid.isConnected) return;
    const img=cells[turn%4]; turn++;
    const url=urls[next%urls.length]; next++;
    const pre=new Image();
    pre.onload=()=>{img.style.opacity='0'; setTimeout(()=>{img.src=url; img.style.opacity='';},450);};
    pre.src=url;
  },2600);
}

let storeInfo=null;
let storeInitPromise=null;
function storeSlugFromHost(){const h=String(location.hostname||''); const m=h.match(/^([a-z0-9-]+)\.onlyclick\.com\.mx$/); if(!m||['www','carreras'].includes(m[1])) return ''; return m[1];}
async function initStoreMode(){const slug=storeSlugFromHost(); if(!slug) return; document.body.classList.add('store-mode'); try{const r=await api('/api/store-get?slug='+encodeURIComponent(slug)); storeInfo=r.store; document.body.classList.add('store-mode','store-'+storeInfo.template); const storePhoto=storeInfo.photoUrl?'<img class="store-profile-photo" src="'+esc(storeInfo.photoUrl)+'" alt="" onerror="this.remove()">':''; document.title=storeInfo.name+' — OnlyClick'; const brand=document.querySelector('.brand-name'); if(brand){ if(storeInfo.template==='rosa'){ const main=String(storeInfo.name).replace(/\s+fotograf[ií]a\s*$/i,''); brand.innerHTML=(storePhoto||'<svg class="store-cam" viewBox="0 0 96 76" fill="none" stroke="#d81b74" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 66c-5 0-8-4-8-9V24c0-5 3-9 8-9h8l6-8h24l6 8h24c5 0 8 4 8 9v33c0 5-3 9-8 9z"/><circle cx="48" cy="40" r="17"/><path d="M48 23l7 10M65 40l-11 4M57 54l-9-7M39 54l2-12M31 40l12-3M40 26l8 9" stroke-width="4"/><path d="M8 70c18 5 52 5 80-3" stroke="#d4af37"/></svg>')+'<span class="store-brand-text"><span class="store-script">'+esc(main)+'</span>'+(storeInfo.subtitle?'<span class="store-brand-sub">'+esc(storeInfo.subtitle)+'</span>':'')+'<span class="store-brand-tags">📷 Fotos&nbsp;&nbsp;♥ Eventos&nbsp;&nbsp;📍 México</span></span>'; const hd=document.querySelector('header'); if(hd) document.documentElement.style.setProperty('--header-h',hd.offsetHeight+'px'); } else brand.innerHTML=storePhoto+'<span class="store-brand-text2">'+esc(storeInfo.name)+' <span class="brand-carreras">OnlyClick</span>'+(storeInfo.subtitle?'<span class="store-brand-sub">'+esc(storeInfo.subtitle)+'</span>':'')+'</span>'; } const brandBtn=document.getElementById('brandHome'); if(brandBtn) brandBtn.setAttribute('aria-label',storeInfo.name+' — Inicio');}catch(e){document.body.classList.add('store-mode');}}
// Una sola petición store-get compartida entre arranque/inicio/eventos;
// si falla, la promesa se limpia y la siguiente vista reintenta.
function ensureStoreMode(){if(storeInfo||!storeSlugFromHost()) return Promise.resolve(); if(!storeInitPromise) storeInitPromise=initStoreMode().finally(()=>{storeInitPromise=null;}); return storeInitPromise;}

let allEventsCache=[];
function normSearch(s){return String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();}
// Álbum en esta tienda: propio o compartido donde participa (oficial o no, Orlan 2026-12-16).
function eventInStore(e){return !storeInfo||e.photographerId===storeInfo.photographerId||(e.participantIds||[]).includes(storeInfo.photographerId);}
// Orden buscador: oficial primero, luego más reciente.
function sortStoreHits(hits){return hits.slice().sort((a,b)=>((b.isOfficial?1:0)-(a.isOfficial?1:0))||String(b.eventDate||'').localeCompare(String(a.eventDate||''))||(b.id-a.id));}
function otherStoreCard(e){
  const stores=(e.stores||[]).filter(s=>!storeInfo||s.photographerId!==storeInfo.photographerId);
  const links=stores.length?stores.map(s=>`<a class="event-cta" href="${esc(s.url)}/?event=${e.id}">Ver fotos en la tienda de ${esc(s.name)} →</a>`).join(' '):`<a class="event-cta" href="https://onlyclick.com.mx/?event=${e.id}">Ver fotos en OnlyClick →</a>`;
  return `<div class="event-card"><div class="event-cover-wrap">${e.coverPath?`<img class="event-cover" src="${coverImgUrl(e.id,!!e.isHidden,e.coverPath)}" alt="" loading="lazy">`:'<div class="event-cover event-cover-empty"></div>'}<span class="event-count">📷 ${e.photoCount||0} fotos</span></div><div class="event-body"><strong>${esc(e.name)}</strong>${e.isOfficial?' <span class="badge official">✓ Álbum oficial Only Click</span>':''}${e.photographerName?`<span class="muted">Fotos de ${esc(e.photographerName)}</span>`:''}<span class="muted">${esc(e.sport)} · ${esc(e.eventDate)} · ${esc(e.location)}</span><span class="event-meta">${e.photoCount||0} fotos</span>${links}</div></div>`;
}
function renderStoreEventSearch(q,boxId){
  const box=$('#'+(boxId||'storeEventResults')); if(!box) return;
  const query=normSearch(q).trim();
  if(!query){box.innerHTML='';return;}
  // Lista de álbumes relacionados: cada álbum es su tarjeta (si dos
  // fotógrafos cubrieron sin oficial, salen los dos). Oficial primero.
  const words=query.split(/\s+/).filter(Boolean);
  const hits=sortStoreHits(allEventsCache.filter(e=>!e.isHidden&&words.every(w=>normSearch([e.name,e.sport,e.location,e.eventDate,e.photographerName].join(' ')).includes(w))));
  box.innerHTML=hits.length?'<h3>Resultados en OnlyClick</h3><div class="events-grid">'+hits.map(e=>eventInStore(e)?eventCard(e):otherStoreCard(e)).join('')+'</div>':'<p class="muted">No encontramos esa carrera en OnlyClick.</p>';
  bindEventCards();
}
async function loadEvents() {
  await ensureStoreMode();
  const r = await api('/api/events'); allEventsCache=r.events||[]; let evs=allEventsCache; if(storeInfo) evs=evs.filter(eventInStore);
  // Buscador en tiendas Y en la página principal (Orlan 2026-12-16):
  // misma lista de álbumes relacionados, oficial primero. En la
  // principal eventInStore es true para todos, así que cada resultado
  // abre ahí mismo. En carreras no va (es inscripciones, no fotos).
  const searchHtml=!isCarrerasHost()?'<div class="event-search-gold"><label>🔎 Buscar una carrera en OnlyClick<input id="storeEventSearch" type="search" placeholder="Nombre de la carrera, lugar o fecha"></label><div id="storeEventResults"></div></div>':'';
  $('#eventList').innerHTML = searchHtml + (evs.length ? evs.map(e => eventCard(e)).join('') : (storeInfo?'<p>Esta tienda todavía no tiene álbumes.</p>':'<p>Todavía no hay álbumes.</p>'));
  const input=$('#storeEventSearch'); if(input) input.addEventListener('input',()=>renderStoreEventSearch(input.value));
  bindEventCards();
}

// Pestañas del calendario de carreras (2026-12-09, Orlan, como NextGoal):
// "Próximas carreras", "Calendario" (cuadrícula del mes) y "Carreras
// finalizadas". Por defecto activa "Próximas carreras"; se recuerda la
// última pestaña al recargar la lista (p. ej. tras eliminar una carrera).
let calendarTab = 'list';

// Carreras virtuales en el calendario (2026-12-27, Orlan): el reto se
// marca en TODOS sus días y sale en Próximas/Finalizadas como las demás,
// pero NO es una carrera de inscripción del servidor: se inyecta solo en
// el cliente (aquí) para no crear una carrera duplicada con pagos ni
// dorsales y para no tocar /api/races, que también usan el enlace bonito
// por slug y otros paneles. La inscripción real vive en /virtuales.html.
// Para un reto futuro basta agregar otra entrada a esta lista con sus
// fechas (eventDate = primer día, endDate = último día, inclusive).
const VIRTUAL_CALENDAR_EVENTS = [{
  id: 'virtual-reto-25k-2026-12-28',
  isVirtual: true,
  name: 'Reto Virtual 25K — Only Dust',
  eventDate: '2026-12-28',
  endDate: '2027-01-02',
  url: '/virtuales.html',
  location: 'Virtual — corre desde donde estés',
  summary: '25 km acumulados, del 28 de diciembre al 2 de enero. Corre lo que quieras cada día, por partes o los 25 km en un solo día, desde donde estés.',
  detail: 'Inscripción gratis con tu cuenta de OnlyClick. Cada tramo se guarda y se suma a tu acumulado.',
}];
// Todos los días que abarca un evento virtual (inclusive), como
// 'YYYY-MM-DD'. Se calcula en UTC para que la zona horaria no corra días.
function virtualCalendarDays(ev) {
  const days = [];
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String((ev && ev.eventDate) || ''));
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String((ev && (ev.endDate || ev.eventDate)) || ''));
  if (!a || !b) return days;
  let t = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
  const end = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]));
  while (t <= end && days.length < 62) {
    const d = new Date(t);
    days.push(d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'));
    t += 24 * 60 * 60 * 1000;
  }
  return days;
}
// Último día de una entrada del calendario: en carreras normales es su
// fecha; en virtuales, el día de cierre (así el reto sigue en Próximas
// durante toda su ventana y pasa a Finalizadas al día siguiente del
// cierre, 2 ene 23:59 Ensenada).
function calendarEntryEndDate(r) {
  return String((r && (r.endDate || r.eventDate)) || '').slice(0, 10);
}
function virtualRaceCard(r) {
  return `<a class="event-card" href="${esc(r.url || '/virtuales.html')}" style="text-decoration:none;color:inherit">
    <div class="event-body">
      <strong>${esc(r.name)}</strong> <span class="badge official">Carrera virtual</span>
      <span class="muted">Del ${esc(fmtFechaCorta(r.eventDate))} al ${esc(fmtFechaCorta(calendarEntryEndDate(r)))} · ${esc(r.location || 'Virtual')}</span>
      <span class="event-meta">${esc(r.summary || '')}</span>
      <span class="muted">${esc(r.detail || 'Inscripción gratis.')}</span>
      <span class="event-cta">Inscribirme gratis →</span>
    </div></a>`;
}
function setCalendarTab(tab) {
  calendarTab = tab;
  document.querySelectorAll('.cal-tab').forEach(b => b.classList.toggle('active', b.dataset.calTab === tab));
  const list = $('#calendarList'), month = $('#calendarMonth'), past = $('#calendarPast');
  if (list) list.classList.toggle('hidden', tab !== 'list');
  if (month) month.classList.toggle('hidden', tab !== 'month');
  if (past) past.classList.toggle('hidden', tab !== 'past');
  if (tab === 'month') renderMonthCalendar();
}

// Calendario de carreras (2026-12-08): las inscripciones viven APARTE
// de las fotos. La pestaña "Calendario" abre esta vista con las carreras
// próximas (fecha, lugar, distancias, precios, cupo/lugares restantes);
// al picar una carrera se abre su página con toda la info y la
// inscripción (loadRace). El inicio sigue siendo solo fotos.
async function loadCalendar() {
  const box = $('#calendarList');
  const pastBox = $('#calendarPast');
  if (!box) return;
  box.innerHTML = '<p class="muted">Cargando carreras…</p>';
  let races = [];
  try {
    const r = await api('/api/races');
    // + retos virtuales (solo cliente, ver VIRTUAL_CALENDAR_EVENTS).
    // Ocultas/borrador fuera del calendario siempre (2026-12-27):
    // se ven en el panel del dueño/organizador, no en Próximas.
    races = (r.races || []).filter(x => !x.isHidden).concat(VIRTUAL_CALENDAR_EVENTS);
  } catch (e) {
    box.innerHTML = '<p class="error">No se pudieron cargar las carreras. Intenta de nuevo.</p>';
    return;
  }
  const _nowCal = new Date(); const today = _nowCal.getFullYear() + '-' + String(_nowCal.getMonth() + 1).padStart(2, '0') + '-' + String(_nowCal.getDate()).padStart(2, '0'); // fecha local: con UTC la carrera de hoy desaparecía en la tarde
  const upcoming = races.filter(x => calendarEntryEndDate(x) >= today).sort((a, b) => String(a.eventDate || '').localeCompare(String(b.eventDate || '')));
  const past = races.filter(x => calendarEntryEndDate(x) < today).sort((a, b) => calendarEntryEndDate(b).localeCompare(calendarEntryEndDate(a)));
  let html = '';
  if (upcoming.length) html += '<h3>Próximas carreras</h3><div class="events-grid">' + upcoming.map(r => raceCard(r)).join('') + '</div>';
  else html += '<p class="muted">No hay carreras próximas con inscripciones por el momento.</p>';
  box.innerHTML = html;
  if (pastBox) {
    let pastHtml = '';
    if (past.length) pastHtml += '<h3>Carreras finalizadas</h3><div class="events-grid">' + past.map(r => raceCard(r)).join('') + '</div>';
    else pastHtml += '<p class="muted">Aún no hay carreras finalizadas.</p>';
    pastBox.innerHTML = pastHtml;
  }
  bindRaceCards();
  // Cuadrícula mensual (2026-12-09): usa la misma lista ya cargada.
  calendarRaces = races;
  renderMonthCalendar();
  setCalendarTab(calendarTab || 'list');
}

// Calendario mensual (2026-12-09, Orlan): abajo de la lista de carreras,
// una cuadrícula del mes con flechas para cambiar de mes; los días con
// carrera llevan un círculo dorado. Al picar un día con una carrera se
// abre; si hay varias, se listan debajo de la cuadrícula.
let calendarRaces = [];
let calendarMonth = null; // { y, m } con m 0-11; null = mes actual
const CAL_MONTH_NAMES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function renderMonthCalendar() {
  const box = $('#calendarMonth');
  if (!box) return;
  if (!calendarMonth) { const n = new Date(); calendarMonth = { y: n.getFullYear(), m: n.getMonth() }; }
  const { y, m } = calendarMonth;
  const byDay = {};
  calendarRaces.forEach(r => {
    // Virtuales: marcados en todos los días de su ventana (Orlan).
    const days = r.isVirtual ? virtualCalendarDays(r) : [String(r.eventDate || '').slice(0, 10)];
    days.forEach(d => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
      (byDay[d] = byDay[d] || []).push(r);
    });
  });
  // Día de semana con UTC (evita que la zona horaria corra el día) y
  // semana Lun-Dom como en el resto de la página.
  const firstDow = (new Date(Date.UTC(y, m, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const now = new Date();
  const todayStr = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  let cells = '';
  ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'].forEach(d => { cells += '<span class="month-dow">' + d + '</span>'; });
  for (let i = 0; i < firstDow; i++) cells += '<span class="month-day-empty"></span>';
  for (let day = 1; day <= daysInMonth; day++) {
    const key = y + '-' + String(m + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    const dayRaces = byDay[key] || [];
    const todayCls = key === todayStr ? ' today' : '';
    if (dayRaces.length) {
      const label = dayRaces.length === 1 ? dayRaces[0].name : dayRaces.length + ' carreras el ' + day + ' de ' + CAL_MONTH_NAMES[m];
      cells += '<button type="button" class="month-day has-race' + todayCls + '" onclick="openMonthDay(\'' + key + '\')" aria-label="' + esc(label) + '"><span class="race-circle">' + day + '</span></button>';
    } else {
      cells += '<span class="month-day' + todayCls + '">' + day + '</span>';
    }
  }
  box.innerHTML = '<div class="month-cal"><div class="month-cal-head">'
    + '<button type="button" class="month-cal-nav" onclick="changeCalendarMonth(-1)" aria-label="Mes anterior">‹</button>'
    + '<strong>' + CAL_MONTH_NAMES[m] + ' de ' + y + '</strong>'
    + '<button type="button" class="month-cal-nav" onclick="changeCalendarMonth(1)" aria-label="Mes siguiente">›</button>'
    + '</div><div class="month-grid">' + cells + '</div>'
    + '<p class="muted" style="margin:8px 0 0">Los días con círculo dorado tienen carrera. Pica el día para verla.</p>'
    + '<div id="monthDayRaces"></div></div>';
}
function changeCalendarMonth(delta) {
  if (!calendarMonth) { const n = new Date(); calendarMonth = { y: n.getFullYear(), m: n.getMonth() }; }
  let mm = calendarMonth.m + delta;
  let yy = calendarMonth.y;
  while (mm < 0) { mm += 12; yy--; }
  while (mm > 11) { mm -= 12; yy++; }
  calendarMonth = { y: yy, m: mm };
  renderMonthCalendar();
}
function openMonthDay(dateStr) {
  const dayRaces = (calendarRaces || []).filter(r => r.isVirtual
    ? virtualCalendarDays(r).includes(dateStr)
    : String(r.eventDate || '').slice(0, 10) === dateStr);
  if (dayRaces.length === 1 && !dayRaces[0].isVirtual) { showView('race'); loadRace(Number(dayRaces[0].id)); return; }
  if (dayRaces.length >= 1) {
    const box = $('#monthDayRaces');
    if (!box) return;
    box.innerHTML = '<h3>Carreras el ' + esc(fmtFechaCorta(dateStr)) + '</h3><div class="events-grid">' + dayRaces.map(r => raceCard(r)).join('') + '</div>';
    bindRaceCards();
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

// Álbum grande: cuántas tarjetas se dibujan de un jalón al abrir el
// álbum y cuántas agrega cada toque de "Ver más fotos" (Orlan
// 2026-11-22: el álbum de 512 fotos tardaba muchísimo en abrir porque
// dibujaba todas las tarjetas a la vez). Las búsquedas escriben sus
// resultados en #evGrid y esconden el botón de "Ver más".
const EV_GRID_BATCH = 60;

async function loadEventDetail(eventId, push) {
  currentEvent = eventId;
  // El detalle vive dentro de la vista de eventos (oculta desde el inicio):
  // sin cambiar a esa vista, el detalle se dibujaba escondido y el clic
  // parecía no hacer nada.
  showView('events');
  if (push) pushNav({ view: 'events', event: eventId });
  // El álbum se pide por páginas de 60 (Orlan 2026-11-22): antes bajaban
  // las 512 fotos de un jalón y en el teléfono tardaba muchísimo.
  // Aviso inmediato de carga (Orlan 2026-11-22): al picar "Ver fotos"
  // no pasaba nada visible por unos segundos y la persona podía salirse
  // o refrescar; ahora se ve luego luego el relojito.
  const detailEl = $('#eventDetail');
  if (detailEl) detailEl.innerHTML = '<p class="muted"><span class="spin"></span> Cargando fotos…</p>';
  const r = await api('/api/event-get?eventId=' + eventId + '&limit=' + EV_GRID_BATCH + '&offset=0');
  // Total real del álbum (la página trae solo 60): lo usa el conteo
  // "Mostrando N de M fotos" y el botón "Ver más fotos".
  const evTotal = r.totalPhotos || r.photos.length;
  currentPhotos = r.photos;
  currentEventName = r.event.name || '';
  currentEventHidden = !!r.event.isHidden; // para el token de la foto ampliada
  currentTipClabe = r.tipClabe || '';
  currentTipName = r.tipName || '';
  // El precio por foto ya viene del servidor (cada fotógrafo el suyo):
  // aquí solo se marca si el evento es gratis.
  r.photos.forEach(p => { p.freeMode = r.event.freeMode; });
  // Si el usuario tiene un pago pendiente en alguna foto, su tarjeta
  // lleva el botón "Verificar pago" (una sola llamada, antes de dibujar).
  await markPendingPhotos(r.photos);
  $('#eventDetail').innerHTML = `
    <h3>${esc(r.event.name)}</h3>
    ${r.event.isHidden ? '<p><span class="badge">Oculto — solo tú lo ves</span></p>' : ''}
    ${r.event.isUpcoming ? '<p><span class="badge official">Próximo evento</span></p><p class="muted">Este álbum se ve como próximo evento: sin precio y sin abrirse para los demás. Quítalo en Gestión cuando subas las fotos.</p>' : ''}
    ${r.event.isExclusive ? '<p><span class="badge official">Exclusivo OnlyClick</span></p>' : (r.isOfficial ? '<p><span class="badge official">✓ Álbum oficial Only Click</span></p>' : '')}
    ${r.photographerName ? `<p class="muted">Fotos de ${esc(r.photographerName)}</p>` : ''}
    ${r.participants && r.participants.length > 1 ? `<p><span class="badge">Evento compartido · ${r.participants.length} fotógrafos</span></p><p class="muted">Participan: ${r.participants.map(pt => esc(pt.displayName) + ' ($' + pt.priceMxn + '/foto)').join(' · ')}</p>` : ''}
    ${me && me.role === 'photographer' && me.approved !== false && r.event.photographerId !== me.id && !r.event.isExclusive ? (r.isParticipant
      ? `<p class="ok">Ya participas en este evento · Tu precio: $${r.myPrice || r.event.priceMxn} MXN por foto</p>`
      : `<div class="card"><p><strong>¿Vas a cubrir este evento?</strong> Únete y sube tus fotos aquí: cada quien vende las suyas a su precio.</p><div class="row"><input id="joinPrice" type="number" min="${me && me.isOwner ? 1 : 50}" max="5000" value="${me && me.isOwner ? 20 : 50}" style="max-width:130px"><button id="joinBtn" class="primary">Unirme a este evento</button></div>${me && !me.isOwner ? '<p class="muted">Mínimo $50 por foto</p>' : ''}<p id="joinStatus" class="muted"></p></div>`) : ''}
    ${r.event.coverPath ? `<img src="${coverImgUrl(eventId, !!r.event.isHidden, r.event.coverPath)}" alt="" style="width:100%;max-height:220px;object-fit:cover;border-radius:8px">` : ''}
    <p class="muted">${esc(r.event.sport)} · ${esc(r.event.eventDate)} · ${esc(r.event.location)} · ${r.event.freeMode ? 'Descarga gratis' : 'De pago · $' + (r.event.priceMxn || 20) + ' MXN por foto'}</p>
    <div class="row"><button class="primary search-all-btn" style="width:100%">Buscar por selfie o dorsal</button></div>
    <p id="evFaceStatus" class="muted"></p>
    ${r.isParticipant ? `<div class="row"><button id="evIndexFacesBtn" class="secondary">⚡ Indexar caras (búsqueda instantánea)</button></div><p id="evIndexStatus" class="muted"></p>` : ''}
    ${r.photos.length === 0 ? `<div class="card" id="notifyCard"><h3>¿Todavía no hay fotos?</h3><p class="muted">Déjanos tu correo y te avisamos en cuanto el fotógrafo suba las fotos de este evento. Solo un correo, sin spam.</p><div class="row"><input id="notifyEmail" type="email" placeholder="Tu correo" style="flex:1"><button id="notifyBtn" class="primary">Avísame cuando haya fotos</button></div><p id="notifyStatus" class="muted"></p></div>` : ''}
    <div class="grid" id="evGrid">${r.photos.slice(0, EV_GRID_BATCH).map(p => photoCard(p, { delete: true, event: r.event })).join('') || '<p>No hay fotos todavía.</p>'}</div>
    ${evTotal > EV_GRID_BATCH ? `<div class="row" id="evMoreWrap"><button id="evMoreBtn" class="secondary">Ver más fotos</button><p id="evMoreCount" class="muted"></p></div>` : ''}`;
  bindPhotos(r.photos);
  // "Ver más fotos": pide la siguiente página de 60 al servidor y la
  // agrega al álbum (antes ya venían todas cargadas en memoria). El
  // conteo se lee de lo ya dibujado y de evTotal, así sigue bien aunque
  // se elimine una foto del álbum.
  const evMoreBtn = $('#evMoreBtn');
  const updateEvMore = () => {
    const grid = $('#evGrid');
    const shown = grid ? grid.querySelectorAll('.photo').length : 0;
    const total = evTotal;
    const c = $('#evMoreCount'), w = $('#evMoreWrap');
    if (c) c.textContent = 'Mostrando ' + shown + ' de ' + total + ' fotos';
    if (w) w.style.display = shown >= total ? 'none' : '';
  };
  if (evMoreBtn) {
    updateEvMore();
    evMoreBtn.onclick = async () => {
      const grid = $('#evGrid'); if (!grid) return;
      const shown = grid.querySelectorAll('.photo').length;
      if (shown >= evTotal) { updateEvMore(); return; }
      evMoreBtn.disabled = true; evMoreBtn.textContent = 'Cargando…';
      try {
        const page = await api('/api/event-get?eventId=' + eventId + '&limit=' + EV_GRID_BATCH + '&offset=' + shown);
        const next = page.photos || [];
        next.forEach(p => { p.freeMode = r.event.freeMode; });
        await markPendingPhotos(next);
        currentPhotos = currentPhotos.concat(next);
        grid.insertAdjacentHTML('beforeend', next.map(p => photoCard(p, { delete: true, event: r.event })).join(''));
        bindPhotos(currentPhotos);
      } catch (_) { /* si falla, el botón queda para reintentar */ }
      evMoreBtn.disabled = false; evMoreBtn.textContent = 'Ver más fotos';
      updateEvMore();
    };
  }
  trackView('event', null, eventId);
  // Al abrir el álbum, bajar directo a la primera foto: el detalle se
  // dibuja DEBAJO de la lista de eventos y sin esto la persona se queda
  // mirando arriba sin ver las fotos (Orlan 2026-11-18). Si el álbum
  // aún no tiene fotos, bajar al inicio del detalle. Salto instantáneo
  // (Orlan 2026-11-22): el suave se perdía mientras las miniaturas
  // seguían cargando y la página se movía sola.
  const scrollTarget = document.getElementById(r.photos.length ? 'evGrid' : 'eventDetail');
  if (scrollTarget && scrollTarget.scrollIntoView) scrollTarget.scrollIntoView({ behavior: 'auto', block: 'start' });
  const notifyBtn = $('#notifyBtn');
  if (notifyBtn) notifyBtn.onclick = async () => {
    const email = ($('#notifyEmail').value || '').trim();
    const st = $('#notifyStatus');
    if (st) st.textContent = 'Guardando…';
    try {
      const res = await api('/api/subscribe-photo-alert', { method: 'POST', body: JSON.stringify({ eventId, email }) });
      if (st) st.textContent = res.hasPhotos ? 'Este evento ya tiene fotos, búscalas arriba.' : 'Listo. Te avisamos a ' + email + ' en cuanto haya fotos.';
    } catch (e) { if (st) st.textContent = e.message; }
  };
  const joinBtn = $('#joinBtn');
  if (joinBtn) joinBtn.onclick = async () => {
    try {
      await api('/api/join-event', { method: 'POST', body: JSON.stringify({ eventId, priceMxn: Number($('#joinPrice').value || (me && me.isOwner ? 20 : 50)) }) });
      loadEventDetail(eventId);
    } catch (e) { const st = $('#joinStatus'); if (st) st.textContent = e.message; }
  };
  // Backfill Fase 2: indexa las caras de las fotos que aún no tienen
  // índice, de 8 en 8, con avance. Solo lo ve quien participa en el
  // evento (para el Trijex viejo es el botón que lo deja instantáneo).
  const evIndexFacesBtn = $('#evIndexFacesBtn');
  if (evIndexFacesBtn) evIndexFacesBtn.onclick = async () => {
    const st = $('#evIndexStatus');
    evIndexFacesBtn.disabled = true;
    try {
      let offset = 0, done = false, faces = 0, indexed = 0, total = 0;
      while (!done) {
        const r = await api('/api/index-photo-faces', { method: 'POST', body: JSON.stringify({ eventId, offset, limit: 8 }) });
        if (!r.ok) { if (st) st.textContent = 'La indexación no está disponible ahorita (falta configurar AWS). La búsqueda por selfie sigue funcionando con la Fase 1.'; evIndexFacesBtn.disabled = false; return; }
        indexed += Number(r.indexed) || 0; faces += Number(r.faces) || 0; total = Number(r.total) || total;
        offset = Number(r.nextOffset) || 0; done = !!r.done;
        if (st) st.textContent = 'Indexando caras… ' + offset + '/' + total + ' fotos';
      }
      if (st) st.textContent = 'Listo: ' + faces + ' caras en ' + indexed + ' fotos. La búsqueda por selfie ya es instantánea en este evento.';
    } catch (e) { if (st) st.textContent = e.message || 'No se pudo indexar.'; evIndexFacesBtn.disabled = false; }
  };
}

async function loadMyPhotos() {
  currentTipClabe = '';
  currentTipName = '';
  // "Mis fotos" sí exige sesión: sin sesión se invita a entrar, no se
  // llama a la API (devolvería 401).
  if (!me) {
    $('#myPhotosList').innerHTML = `<div class="card"><p>Inicia sesión para ver tus fotos guardadas y compradas.</p><button id="myPhotosLogin" class="primary">Iniciar sesión</button></div>`;
    $('#myPhotosLogin').onclick = () => showView('account');
    return;
  }
  const r = await api('/api/my-photos');
  // Aviso de pagos en proceso (Orlan, 2026-11-22): SOLO aparece cuando
  // el usuario tiene pendientes. Cuando todo está normal no se muestra
  // nada nuevo: ni aviso, ni botones, ni mensajes.
  let pendings = [];
  try { const pr = await api('/api/my-pending-payments'); pendings = pr.payments || []; } catch (_) { pendings = []; }
  const notice = pendings.length ? `<div class="card"><p><strong>Tienes ${pendings.length} pago${pendings.length === 1 ? '' : 's'} en proceso.</strong> No pagues de nuevo: en cuanto Clip lo confirme, la foto aparecerá aquí. Si ya pasó un rato, pica "Verificar pago".</p>${pendings.map(pp => `<div class="row"><span class="muted">Pago en proceso · $${Number(pp.amount || 0)} MXN</span><button data-verify="${pp.photoId}" class="secondary">Verificar pago</button></div>`).join('')}</div>` : '';
  $('#myPhotosList').innerHTML = notice + (r.photos.length ? `<div class="grid">${r.photos.map(p => photoCard(p, { remove: true, quality: true })).join('')}</div>` : '<p>Todavía no tienes fotos guardadas.</p>');
  bindPhotos(r.photos);
  // Quitar de Mis fotos: solo la saca de TU lista (la foto sigue en el
  // evento). También las de pago se pueden quitar (Orlan, 2026-11-19):
  // antes de quitar una de pago se avisa que ya no la podrá descargar
  // sin volver a pagarla.
  document.querySelectorAll('[data-quality]').forEach(b => b.onclick = async () => {
    const email = prompt('¿A qué correo te mandamos tu foto en mejor calidad?', (me && me.email) || '');
    if (email == null) return;
    try {
      const r = await api('/api/request-quality', { method: 'POST', body: JSON.stringify({ photoId: Number(b.dataset.quality), email }) });
      b.disabled = true; b.textContent = 'Solicitud enviada ✓';
      alert(r.already ? 'Ya tenías una solicitud pendiente para esta foto. El fotógrafo ya está avisado.' : 'Listo: el fotógrafo recibió tu solicitud y te mandará la foto en mejor calidad a tu correo.');
    } catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-remove]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.remove);
    const paid = b.dataset.paid === '1';
    const msg = paid
      ? '¿Quitar esta foto de Mis fotos? Si la quitas, ya no la podrás descargar sin volver a pagarla.'
      : '¿Quitar esta foto de Mis fotos? Solo se quita de tu lista; la foto sigue en el evento.';
    if (!confirm(msg)) return;
    try { await api('/api/remove-download', { method: 'POST', body: JSON.stringify({ photoId: id }) }); loadMyPhotos(); }
    catch (e) { alert(e.message); }
  });
}

// Dinero en MXN con 2 decimales.
function fmtMxn(n) { return '$' + Number(n || 0).toFixed(2) + ' MXN'; }
// Link de invitación de una solicitud aprobada: se arma con el origen
// actual (onlyclick-zeta.vercel.app hoy, onlyclick.com.mx cuando esté el
// dominio) y el token guardado en la solicitud.
function appInviteHtml(a) {
  const url = location.origin + '/?invite=' + encodeURIComponent(a.inviteToken || '');
  return `<p class="ok">Aprobada — link de invitación (vale hasta ${esc(String(a.inviteExpiresAt || '').slice(0, 10))}):</p>
  <p style="word-break:break-all"><a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a></p>
  <button data-copyinvite="${a.id}">Copiar link</button>
  <button data-app-wa="${a.id}" class="primary">Enviar por WhatsApp</button>`;
}

// ---- Planes de fotógrafos (2026-11-24) ----
// Catálogo de respaldo si /api/plan-status no trae la lista `plans`
// (el servidor es la fuente de verdad; esto solo evita una pestaña
// vacía si el endpoint viejo no la manda). Coincide con el contrato:
// Gratis 15% $0 tope 2,500 · Lite 10% $299 tope 5,000 · Pro 7% $499
// tope 12,000. El plan Legado (10%) no se ofrece: solo lo asigna la
// migración a Sandy y Ricardo.
const PLAN_FALLBACK = [
  { id: 'gratis', label: 'Gratis', commissionRate: 0.15, monthlyFee: 0, uploadCap: 2500 },
  { id: 'lite', label: 'Lite', commissionRate: 0.10, monthlyFee: 299, uploadCap: 5000 },
  { id: 'pro', label: 'Pro', commissionRate: 0.07, monthlyFee: 499, uploadCap: 12000 },
];
function planLabelOf(id) {
  const found = PLAN_FALLBACK.find(p => p.id === id);
  if (found) return found.label;
  if (id === 'extra') return 'Bloque extra (+1,000 fotos)';
  return id === 'legado' ? 'Legado (10%)' : 'Gratis';
}
// Pestaña "Mi plan": resumen del plan actual + tarjetas para cambiar.
// El dueño está fuera del sistema de planes: sin tope ni mensualidad.
function planSectionHtml(s, isOwner) {
  const notice = planReturnNotice; planReturnNotice = '';
  const noticeHtml = notice ? `<p class="ok">${esc(notice)}</p>` : '';
  if (!s) return `${noticeHtml}<p class="error">No se pudo cargar tu plan: el servidor tardó demasiado en responder.</p><button type="button" id="planRetry" class="primary">Reintentar</button>`;
  if (isOwner) return `${noticeHtml}<p><strong>Eres el dueño: sin límites de plan.</strong></p><p class="muted">Tu cuenta no tiene tope de subidas ni precio mínimo por foto, y tus propias fotos se reparten con la tasa histórica del 10%.</p>`;
  const used = Number(s.uploadsUsed || 0);
  const cap = Number(s.uploadCap || 0);
  const left = s.uploadsLeft != null ? Number(s.uploadsLeft) : Math.max(0, cap - used);
  const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
  const statusLabel = { active: 'Activo', grace: 'En gracia', expired: 'Vencido' }[s.status] || s.status || '';
  const dateOf = v => String(v || '').slice(0, 10);
  let expiryHtml = '<p class="muted">Sin vencimiento.</p>';
  if (s.status === 'grace') expiryHtml = `<p><span class="sec-danger">● Tu plan venció el ${esc(dateOf(s.expiresAt))}. Tienes hasta el ${esc(dateOf(s.graceUntil))} para pagar o bajas al plan Gratis.</span></p>`;
  else if (s.status === 'expired') expiryHtml = '<p><span class="sec-danger">● Tu plan pagado venció y bajaste al plan Gratis.</span></p>';
  else if (s.expiresAt) expiryHtml = `<p class="muted">Vence el ${esc(dateOf(s.expiresAt))}.</p>`;
  // Todos los pagos pendientes (del más nuevo al más viejo); si el
  // servidor viejo solo manda pendingPayment, se dibuja ese único.
  // Cada bloque lleva su propio botón dorado de pago y su propio
  // "Verificar pago" (data-plan-verify), nunca ids duplicados.
  const pps = (Array.isArray(s.pendingPayments) && s.pendingPayments.length ? s.pendingPayments : (s.pendingPayment ? [s.pendingPayment] : []));
  const pendingHtml = pps.length ? `<div class="panel-sec">Pago${pps.length > 1 ? 's' : ''} pendiente${pps.length > 1 ? 's' : ''}</div>` + pps.map(pp => `<div class="sec-card">
    <p><strong>Pago pendiente: ${pp.plan === 'extra' ? 'Bloque extra de 1,000 fotos' : 'Plan ' + esc(planLabelOf(pp.plan))} — $${Number(pp.amountMxn || 0)} MXN</strong></p>
    ${pp.paymentUrl ? `<p><button type="button" class="primary sec-btn-gold" data-plan-payurl="${esc(pp.paymentUrl)}">Pagar $${Number(pp.amountMxn || 0)} MXN con Clip</button></p><p class="muted">${pp.plan === 'extra' ? 'Paga aquí con Clip y tu tope de este mes sube +1,000 fotos solo.' : 'Paga aquí con Clip y tu plan se activa solo.'} Después de pagar, pica "Verificar pago".</p>` : '<p class="muted">Orlan te manda el link de pago de Clip.</p>'}
    <button type="button" class="primary sec-btn-gold" data-plan-verify="${Number(pp.id)}">Verificar pago</button>
    <p class="muted plan-verify-status"></p>
    </div>`).join('') : '';
  const plans = (Array.isArray(s.plans) && s.plans.length ? s.plans : PLAN_FALLBACK);
  const cardsHtml = plans.map(p => {
    const isCurrent = p.id === s.plan;
    const canRenew = isCurrent && s.canRenewEarly;
    return `<div class="sec-subcard">
      <p><strong>Plan ${esc(p.label)}</strong>${isCurrent ? ' · <span class="ok">Tu plan actual</span>' : ''}</p>
      <p class="muted">Comisión OnlyClick: ${Math.round(Number(p.commissionRate || 0) * 100)}% · ${Number(p.monthlyFee || 0) ? '$' + Number(p.monthlyFee) + ' MXN/mes' : 'Sin mensualidad'}</p>
      <p class="muted">Tope: ${Number(p.uploadCap || 0).toLocaleString('es-MX')} fotos subidas por mes</p>
      ${canRenew ? '<p class="muted">¿Ya llegaste a tu tope? Renueva hoy y tu conteo de fotos se reinicia; tu plan corre 30 días desde el pago.</p>' : ''}
      <button type="button" data-plan-select="${esc(p.id)}" class="primary" ${isCurrent && !canRenew ? 'disabled' : ''}>${canRenew ? 'Renovar ahora — $' + Number(p.monthlyFee) + ' MXN' : isCurrent ? 'Tu plan actual' : 'Elegir ' + esc(p.label)}</button>
    </div>`;
  }).join('');
  return `${noticeHtml}
    <div class="panel-sec">Tu plan actual</div>
    <div class="sec-card">
    <p><strong>Plan ${esc(s.label || planLabelOf(s.plan))}</strong> · ${esc(statusLabel)}</p>
    <p class="muted">Comisión OnlyClick: ${Math.round(Number(s.commissionRate || 0) * 100)}% · ${Number(s.monthlyFee || 0) ? '$' + Number(s.monthlyFee) + ' MXN/mes' : 'Sin mensualidad'}</p>
    <p><strong>${used.toLocaleString('es-MX')} de ${cap.toLocaleString('es-MX')} fotos subidas este mes</strong> · te quedan ${left.toLocaleString('es-MX')}</p>
    <div style="background:#222;border-radius:8px;height:10px;overflow:hidden"><div style="width:${pct}%;height:10px;background:#d4af37"></div></div>
    ${expiryHtml}
    ${Number(s.extraPhotos || 0) ? `<p class="ok">Incluye +${Number(s.extraPhotos).toLocaleString('es-MX')} fotos de bloques extra comprados este mes.</p>` : ''}
    </div>
    <div class="panel-sec">¿Necesitas subir más fotos este mes?</div>
    <div class="sec-card">
    <p><strong>Bloque extra: +1,000 fotos por $99 MXN</strong></p>
    <p class="muted">Se suma a tu tope de este mes en cuanto se confirma el pago. Puedes comprar varios bloques. El próximo mes tu tope vuelve al de tu plan (no se acumula).</p>
    <button type="button" id="extraBlockBuy" class="primary sec-btn-gold">Comprar bloque extra — $99 MXN</button>
    </div>
    ${pendingHtml}
    <div class="panel-sec">Cambiar de plan</div>
    <div class="sec-card">
    <p class="muted">Al elegir un plan de pago se crea tu pago y el botón para pagar con Clip aparece aquí mismo; tu plan se activa solo cuando Clip confirma el pago. Si ya no quieres un plan de pago, elige Gratis y bajas luego luego.</p>
    ${cardsHtml}
    </div>`;
}
// Bloque "Pagos de planes" del dueño (pestaña Fotógrafos): filas de
// plan_payments, las más recientes primero. Solo las pendientes llevan
// botones: generar el link de Clip o marcar pagado a mano.
function planPaymentsHtml(planPayments) {
  const rows = (planPayments && planPayments.planPayments) || [];
  if (!rows.length) return `<div class="panel-sec">Pagos de planes</div><div class="sec-card"><p class="muted">Todavía no hay pagos de planes.</p></div>`;
  return `<div class="panel-sec">Pagos de planes</div><div class="sec-card">
    <p class="muted">Mensualidades Lite ($299) y Pro ($499) por link de Clip. "Generar link" crea el link de pago; "Marcar pagado" activa el plan por 30 días (para transferencias o efectivo).</p>
    ${rows.map(pp => `<div class="sec-subcard">
      <p><strong>${esc(pp.photographerName || ('Fotógrafo ' + pp.photographerId))}</strong> · ${pp.plan === 'extra' ? esc(planLabelOf(pp.plan)) : 'Plan ' + esc(planLabelOf(pp.plan))} · $${Number(pp.amountMxn || 0)} MXN · ${esc(pp.status || '')} · ${String(pp.createdAt || '').slice(0, 10)}</p>
      ${pp.paidAt ? `<p class="muted">Pagado el ${String(pp.paidAt).slice(0, 10)}</p>` : ''}
      ${pp.paymentUrl ? `<p style="word-break:break-all"><a href="${esc(pp.paymentUrl)}" target="_blank" rel="noopener">Abrir link de pago</a></p>` : ''}
      ${pp.status === 'pending' ? `<div class="sec-actions"><button type="button" data-plan-genlink="${Number(pp.id)}" class="primary">Generar link de pago</button> <button type="button" data-plan-markpaid="${Number(pp.id)}">Marcar pagado</button></div>` : ''}
    </div>`).join('')}
    </div>`;
}
// Organizadores (solo el dueño, sección en Gestión): aprobar cuentas de
// organizador y pagar sus solicitudes de inscripciones (a pedido).
function organizersHtml(organizers, orgPayouts, onsiteFees) {
  const fees = (onsiteFees && onsiteFees.feePayments) || [];
  const orgs = (organizers && organizers.organizers) || [];
  const reqs = (orgPayouts && orgPayouts.requests) || [];
  ownerOrgPayoutReqs = reqs;
  const pending = reqs.filter(r => r.status === 'pending');
  return `<div class="panel-sec">Organizadores</div><div class="sec-card">
    <p class="muted">Aprueba a los organizadores nuevos para que puedan crear carreras con inscripciones. Solo tú ves esta lista.</p>
    ${orgs.length ? orgs.map(o => `<div class="sec-photog"><strong>${esc(o.name)}</strong> · ${esc(o.email)} · ${Number(o.raceCount || 0)} carrera(s) · ${o.approved ? '<span class="ok">Aprobado</span>' : '<span class="error">Pendiente</span>'} ${o.approved ? `<button data-org-reject="${o.id}">Quitar aprobación</button>` : `<button data-org-approve="${o.id}" class="primary">Aprobar</button>`}<br><span class="muted">WhatsApp: ${o.whatsapp ? `<strong>${esc(o.whatsapp)}</strong>` : '<span class="error">sin WhatsApp</span>'}</span> <input type="tel" id="orgWa-${o.id}" value="${esc(o.whatsapp || '')}" placeholder="10 dígitos" style="width:130px"> <button data-org-wa="${o.id}">Guardar WhatsApp</button> <span class="muted" id="orgWaStatus-${o.id}"></span><br><span class="muted">Datos de pago (solo tú y el organizador los ven):</span><br><input id="orgBank-${o.id}" value="${esc(o.payoutBank || '')}" placeholder="Banco" style="width:130px"> <input id="orgHolder-${o.id}" value="${esc(o.payoutHolder || '')}" placeholder="Titular" style="width:180px"> <input id="orgClabe-${o.id}" value="${esc(o.payoutClabe || '')}" placeholder="CLABE 18 dígitos" maxlength="18" inputmode="numeric" style="width:170px"> <button data-org-paydata="${o.id}">Guardar datos de pago</button> <span class="muted" id="orgPayStatus-${o.id}"></span></div>`).join('') : '<p class="muted">No hay organizadores registrados.</p>'}
    </div>
    <div class="panel-sec">Pagos de inscripciones a organizadores</div><div class="sec-card">
    <p class="muted">El organizador cobra cuando lo pide (sin regla de 72 h). Transfiere a su CLABE y luego marca "Pagado". El neto es la suma de los precios de las inscripciones; la comisión de Clip ya la pagaron los atletas.</p>
    ${reqs.length ? reqs.map(r => `<div class="sec-subcard">
      <p><strong>${esc(r.organizerName || '')}</strong> · ${esc(r.raceName || '')} · ${Number(r.registrationsCount || 0)} inscripción(es) · ${esc(r.status)} · ${String(r.createdAt || '').slice(0, 10)}</p>
      <p class="muted">Neto a pagar: ${fmtMxn(r.amountMxn)} · Comisión Clip (la pagaron los atletas): ${fmtMxn(r.clipFeeMxn)}</p>
      <p class="muted">Datos para transferirle: ${r.payoutClabe ? `${r.payoutBank ? 'Banco <strong>' + esc(r.payoutBank) + '</strong> · ' : ''}${r.payoutHolder ? 'Titular <strong>' + esc(r.payoutHolder) + '</strong> · ' : ''}CLABE <strong>${esc(r.payoutClabe)}</strong> <button data-copyclabe="${esc(r.payoutClabe)}">Copiar CLABE</button>` : '<span class="error">El organizador aún no pone su CLABE.</span>'}</p>
      ${r.paidAt ? `<p class="muted">Pagado el ${String(r.paidAt).slice(0, 10)}</p>` : ''}
      ${r.receiptPath ? `<p>📎 Comprobante.jpg · <a href="${payoutReceiptUrl(r.id)}" target="_blank" rel="noopener">Abrir</a> · <a href="${payoutReceiptUrl(r.id)}" download="comprobante-pago-${Number(r.id)}.jpg">Descargar</a></p>
      <div class="sec-actions"><button type="button" onclick="shareOrgPayoutReceipt(${Number(r.id)}, 'owner')">Compartir por WhatsApp</button></div>` : ''}
      ${!r.receiptPath ? `<div class="sec-actions"><button type="button" onclick="document.getElementById('orgReceiptFile-${Number(r.id)}').click()">Adjuntar comprobante</button></div>
      <input type="file" id="orgReceiptFile-${Number(r.id)}" accept="image/*" style="display:none" onchange="uploadOrgPayoutReceipt(${Number(r.id)}, this)">
      <p class="muted" id="orgReceiptStatus-${Number(r.id)}"></p>` : ''}
      ${r.status === 'pending' ? `<button data-org-pay="${Number(r.id)}" class="primary sec-btn-gold">Marcar como pagado</button>` : ''}
    </div>`).join('') : '<p class="muted">No hay solicitudes de pago de organizadores.</p>'}
    </div>
    <div class="panel-sec">Cuotas de venta en sitio</div><div class="sec-card">
    <p class="muted">Cuota que paga el organizador a OnlyClick por vender en sitio ($800 dentro de la ciudad, $1,500 fuera dentro del estado). "Marcar pagado" activa la venta en sitio sin que entre dinero por Clip.</p>
    ${fees.length ? fees.map(f => `<div class="sec-subcard">
      <p><strong>${esc(f.organizerName || '')}</strong> · ${esc(f.raceName || '')} · ${f.zone === 'city' ? 'Dentro de la ciudad' : 'Fuera de la ciudad, dentro del estado'} · $${Number(f.amountMxn || 0)} MXN · Total Clip $${Number(f.totalMxn || 0)} MXN · ${esc(f.status || '')} · ${String(f.createdAt || '').slice(0, 10)}</p>
      ${f.paidAt ? `<p class="muted">Pagado el ${String(f.paidAt).slice(0, 10)}</p>` : ''}
      ${f.paymentUrl ? `<p style="word-break:break-all"><a href="${esc(f.paymentUrl)}" target="_blank" rel="noopener">Abrir link de pago</a></p>` : ''}
      ${f.status === 'pending' ? `<div class="sec-actions"><button type="button" data-onsite-fee-markpaid="${Number(f.id)}">Marcar pagado</button></div>` : ''}
    </div>`).join('') : '<p class="muted">Todavía no hay cuotas de venta en sitio.</p>'}
    </div>`;
}
// aquí, al terminar de redibujar el panel (la subida redibuja el panel
// y borraría el mensaje si se pusiera antes).
function showUploadCapError() {
  const msg = pendingCapError; pendingCapError = '';
  if (!msg) return;
  const st = document.getElementById('upStatus');
  if (!st) return;
  st.textContent = msg + ' ';
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'primary'; b.textContent = 'Ver mi plan';
  b.onclick = () => goPanelSection('plan');
  st.appendChild(b);
}
// Regreso del link de pago de un plan (Clip redirige a /?plan=pagado
// o /?plan=error): aviso y limpieza del parámetro, como handlePayReturn.
function handlePlanReturn() {
  const q = new URLSearchParams(location.search);
  const plan = q.get('plan');
  if (!plan) return;
  try { history.replaceState({}, '', location.pathname); } catch (_) {}
  if (plan === 'pagado') { planReturnNotice = 'Pago recibido, tu plan se activó.'; alert('Pago recibido, tu plan se activó.'); }
  else if (plan === 'error') { planReturnNotice = 'El pago no se completó, inténtalo de nuevo.'; alert('El pago no se completó, inténtalo de nuevo.'); }
}

// Panel del dueño EN CARRERAS (2026-12-11, Orlan): solo lo de
// carreras — aprobar organizadores, pagar inscripciones y cuotas de
// venta en sitio. Nada del panel de fotógrafo, que vive en la
// página principal.
// Sección Cronometraje QR del dueño en carreras (2026-12-11):
// solicitudes pendientes de presupuesto (WhatsApp del organizador,
// Activar/Rechazar) + la misma UI de tiempos de siempre para los
// eventos de puro cronometraje (ej. CICE). Solo Orlan la ve.
function photoRequestsHtml(data) {
  const pending = (data && data.pending) || [];
  const active = (data && data.active) || [];
  const waLink = (r) => {
    const digits = String(r.organizerWhatsapp || '').replace(/\D/g, '');
    if (digits.length !== 10) return '<span class="error">sin WhatsApp</span>';
    const text = 'Hola, soy Orlan de OnlyClick. Me pediste cobertura de fotos gratis para corredores para tu carrera "' + r.raceName + '". Es el paquete hasta 1,000 fotos con descargas gratis por $2,000 MXN. ¿Lo confirmamos?';
    return '<a href="https://wa.me/52' + digits + '?text=' + encodeURIComponent(text) + '" target="_blank" rel="noopener"><strong>' + esc(r.organizerWhatsapp) + '</strong> (confirmar paquete)</a>';
  };
  return `<div class="panel-sec">Cobertura de fotos</div><div class="sec-card">
    <p class="muted">Solicitudes de organizadores pendientes: paquete hasta 1,000 fotos con descargas gratis para los corredores por $2,000 MXN. Confírmalo por WhatsApp y, si acepta, pica Activar.</p>
    ${pending.length ? pending.map(r => `<div class="sec-subcard">
      <p><strong>${esc(r.raceName)}</strong> · ${esc(fmtFechaCorta(r.eventDate))} · ${esc(r.location || '')}</p>
      <p class="muted">Organizador: ${esc(r.organizerName || '')} · WhatsApp: ${waLink(r)}</p>
      <div class="sec-actions"><button type="button" class="primary" data-photo-activate="${Number(r.raceId)}">Activar cobertura de fotos</button> <button type="button" data-photo-reject="${Number(r.raceId)}">Rechazar solicitud</button></div>
    </div>`).join('') : '<p class="muted">No hay solicitudes pendientes.</p>'}
    ${active.length ? '<div class="sec-subhead">Carreras con cobertura de fotos activada</div>' + active.map(r => `<div class="sec-kv"><span><strong>${esc(r.raceName)}</strong><br><span class="muted">${esc(fmtFechaCorta(r.eventDate))} · ${esc(r.organizerName || '')} · hasta 1,000 fotos · $2,000 MXN</span></span></div>`).join('') : ''}
    </div>`;
}
function timingRequestsHtml(data) {
  const pending = (data && data.pending) || [];
  const active = (data && data.active) || [];
  const waLink = (r) => {
    const digits = String(r.organizerWhatsapp || '').replace(/\D/g, '');
    if (digits.length !== 10) return '<span class="error">sin WhatsApp</span>';
    const text = 'Hola, soy Orlan de OnlyClick. Me pediste cronometraje con QR para tu carrera "' + r.raceName + '". Te mando el presupuesto:';
    return '<a href="https://wa.me/52' + digits + '?text=' + encodeURIComponent(text) + '" target="_blank" rel="noopener"><strong>' + esc(r.organizerWhatsapp) + '</strong> (mandar presupuesto)</a>';
  };
  return `<div class="panel-sec">Cronometraje QR</div><div class="sec-card">
    <p class="muted">Solicitudes de organizadores pendientes de presupuesto: mándale la cotización por WhatsApp y, si acepta, pica Activar. Al activarlo se crea el evento de tiempos vinculado a su carrera.</p>
    ${pending.length ? pending.map(r => `<div class="sec-subcard">
      <p><strong>${esc(r.raceName)}</strong> · ${esc(fmtFechaCorta(r.eventDate))} · ${esc(r.location || '')}</p>
      <p class="muted">Organizador: ${esc(r.organizerName || '')} · WhatsApp: ${waLink(r)}<br>Distancias: ${esc((r.distances || []).join(', '))}${r.maxRunners ? ' · Cupo: ' + Number(r.maxRunners) : ''}</p>
      <div class="sec-actions"><button type="button" class="primary" data-timing-activate="${Number(r.raceId)}">Activar cronometraje</button> <button type="button" data-timing-reject="${Number(r.raceId)}">Rechazar solicitud</button></div>
    </div>`).join('') : '<p class="muted">No hay solicitudes pendientes.</p>'}
    ${active.length ? '<div class="sec-subhead">Carreras con cronometraje activado</div>' + active.map(r => `<div class="sec-kv"><span><strong>${esc(r.raceName)}</strong><br><span class="muted">${esc(fmtFechaCorta(r.eventDate))} · ${esc(r.organizerName || '')}</span></span><span><button type="button" onclick="openTimingEvent(${Number(r.timingEventId)})">Abrir cronometraje</button></span></div>`).join('') : ''}
    <div class="sec-divider"></div>
    <div id="timingBox"><p class="muted">Cargando…</p></div>
    </div>`;
}
async function loadOwnerCarreras() {
  const box = $('#orgPanel');
  if (!box || !me || !me.isOwner) return;
  box.innerHTML = '<p class="muted">Cargando…</p>';
  const [organizers, orgPayouts, onsiteFees, timingReqs, photoReqs] = await Promise.all([
    api('/api/list-organizers').catch(() => ({ organizers: [] })),
    api('/api/organizer-payout-requests').catch(() => ({ requests: [] })),
    api('/api/onsite-fee-payments').catch(() => ({ feePayments: [] })),
    api('/api/timing-requests').catch(() => ({ pending: [], active: [] })),
    api('/api/photo-requests').catch(() => ({ pending: [], active: [] })),
  ]);
  // Arriba: Crear carrera + Mis carreras del dueño (mismo panel de
  // organizador, 2026-12-12); abajo organizadores y cronometraje.
  box.innerHTML = '<div id="ownerRacePanel"></div>' + organizersHtml(organizers, orgPayouts, onsiteFees) + photoRequestsHtml(photoReqs) + timingRequestsHtml(timingReqs);
  await loadOrganizer(false, '#ownerRacePanel');
  bindOwnerOrganizerButtons(loadOwnerCarreras);
  document.querySelectorAll('[data-timing-activate]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Activar el cronometraje con QR en esta carrera? Se crea su evento de tiempos.')) return;
    try {
      const r = await api('/api/timing-request-activate', { method: 'POST', body: JSON.stringify({ raceId: Number(b.dataset.timingActivate) }) });
      timingCurrentId = r.event && r.event.id;
      alert('Cronometraje activado. Ya puedes meter corredores y escanear en meta.');
      loadOwnerCarreras();
    } catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-timing-reject]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Rechazar esta solicitud de cronometraje? El organizador puede volver a pedirlo.')) return;
    try { await api('/api/timing-request-reject', { method: 'POST', body: JSON.stringify({ raceId: Number(b.dataset.timingReject) }) }); loadOwnerCarreras(); }
    catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-photo-activate]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Activar la cobertura de fotos gratis para corredores en esta carrera? Paquete hasta 1,000 fotos por $2,000 MXN.')) return;
    try { await api('/api/photo-request-activate', { method: 'POST', body: JSON.stringify({ raceId: Number(b.dataset.photoActivate) }) }); alert('Cobertura de fotos activada.'); loadOwnerCarreras(); }
    catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-photo-reject]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Rechazar esta solicitud de cobertura de fotos? El organizador puede volver a pedirla.')) return;
    try { await api('/api/photo-request-reject', { method: 'POST', body: JSON.stringify({ raceId: Number(b.dataset.photoReject) }) }); loadOwnerCarreras(); }
    catch (e) { alert(e.message); }
  });
  loadTiming();
}
// Botones de organizadores del dueño (aprobar, WhatsApp, pagar,
// cuota en sitio, copiar CLABE): los comparten el panel de fotógrafo
// en la principal y el panel del dueño en carreras.
function bindOwnerOrganizerButtons(reload) {
  document.querySelectorAll('[data-org-approve]').forEach(b => b.onclick = async () => {
    try { await api('/api/approve-organizer', { method: 'POST', body: JSON.stringify({ userId: Number(b.dataset.orgApprove), approve: true }) }); alert('Organizador aprobado. Ya puede crear carreras.'); reload(); }
    catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-org-reject]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Quitarle la aprobación a este organizador? Ya no podrá crear carreras, pero sus carreras e inscripciones se quedan.')) return;
    try { await api('/api/approve-organizer', { method: 'POST', body: JSON.stringify({ userId: Number(b.dataset.orgReject), approve: false }) }); alert('Aprobación quitada.'); reload(); }
    catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-org-wa]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.orgWa);
    const input = document.getElementById('orgWa-' + id);
    const st = document.getElementById('orgWaStatus-' + id);
    const digits = String(input ? input.value : '').replace(/\D/g, '');
    if (digits.length !== 10) { if (st) st.textContent = 'El WhatsApp debe tener 10 dígitos.'; return; }
    try { await api('/api/set-organizer-whatsapp', { method: 'POST', body: JSON.stringify({ userId: id, whatsapp: digits }) }); if (st) st.textContent = 'WhatsApp guardado.'; reload(); }
    catch (e) { if (st) st.textContent = e.message; }
  });
  document.querySelectorAll('[data-org-paydata]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.orgPaydata);
    const st = document.getElementById('orgPayStatus-' + id);
    const bank = (document.getElementById('orgBank-' + id).value || '').trim();
    const holder = (document.getElementById('orgHolder-' + id).value || '').trim();
    const clabe = (document.getElementById('orgClabe-' + id).value || '').replace(/[\s-]/g, '');
    if ((clabe || bank || holder) && !(clabe && bank && holder)) { if (st) st.textContent = 'Pon banco, titular y CLABE completos.'; return; }
    if (clabe && !/^\d{18}$/.test(clabe)) { if (st) st.textContent = 'La CLABE debe tener 18 dígitos.'; return; }
    try { await api('/api/set-organizer-payment', { method: 'POST', body: JSON.stringify({ userId: id, bank, holder, clabe }) }); if (st) st.textContent = 'Datos de pago guardados.'; reload(); }
    catch (e) { if (st) st.textContent = e.message; }
  });
  document.querySelectorAll('[data-org-pay]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Ya le transferiste a su CLABE? Esto marca el pago como pagado y le avisa al organizador.')) return;
    b.disabled = true;
    try { await api('/api/organizer-payout-mark-paid', { method: 'POST', body: JSON.stringify({ payoutId: Number(b.dataset.orgPay) }) }); alert('Pago marcado como pagado.'); reload(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  document.querySelectorAll('[data-onsite-fee-markpaid]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Marcar esta cuota de venta en sitio como pagada? La venta en sitio se activa en esa carrera.')) return;
    b.disabled = true;
    try { await api('/api/onsite-fee-mark-paid', { method: 'POST', body: JSON.stringify({ feePaymentId: Number(b.dataset.onsiteFeeMarkpaid) }) }); alert('Cuota de venta en sitio registrada y venta activada.'); reload(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  document.querySelectorAll('[data-copyclabe]').forEach(b => b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.copyclabe); b.textContent = 'Copiado ✓'; setTimeout(() => { b.textContent = 'Copiar CLABE'; }, 2000); }
    catch (_) { alert('No se pudo copiar, cópiala a mano: ' + b.dataset.copyclabe); }
  });
}

async function loadPhotographer() {
  const box = $('#photoPanel');
  if (isStoreHost()) { box.innerHTML = ''; return; } // tienda = solo atleta
  if (!me || me.role !== 'photographer') { box.innerHTML = '<p>Solo la cuenta de fotógrafo ve este panel.</p>'; return; }
  // Todas las peticiones del panel salen A LA VEZ: antes iban una por
  // una, esperando cada respuesta, y el panel tardaba 10-20 s en abrir.
  // Ahora el tiempo total es más o menos el de la petición más lenta.
  // Iconos del panel en lista (SVG simples en dorado, sin emoji).
  const pIco = {
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0 5 5m-5-5L7 9"/><path d="M4 20h16"/></svg>',
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>',
    tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 11V4h7l10 10-7 7L3 11z"/><circle cx="8" cy="9" r="1.6" fill="currentColor" stroke="none"/></svg>',
    chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 20V10M12 20V4M19 20v-7"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M17.5 15.4c2 .7 3.4 2.2 3.9 4.6"/></svg>',
    wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="6" width="18" height="14" rx="2.5"/><path d="M3 10h18M16 15h2"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/></svg>',
    plan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="14" rx="2.5"/><path d="M3 10h18M7 15h4"/></svg>',
    store: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10v9h16v-9"/><path d="M3 6l1.5-3h15L21 6c0 2-1.6 3.5-3.5 3.5S14 8 14 6c0 2-1.6 3.5-3.5 3.5S7 8 7 6c0 2-1.6 3.5-3.5 3.5S3 8 3 6z"/><path d="M9.5 19v-5h5v5"/></svg>',
    logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5M10 8l-4 4 4 4M6 12h10"/></svg>',
  };
  const panelRow = (icon, label, onclick, danger) => `<button type="button" class="panel-row${danger ? ' danger' : ''}" onclick="${onclick}"><span class="panel-ico">${pIco[icon]}</span><span class="panel-label">${label}</span><span class="panel-chev">›</span></button>`;
  // Inicio del panel en lista (se usa en el dibujo rápido y en el
  // completo: es el mismo marcado, para que no se desincronice).
  const panelHomeHtml = (dueCount) => `
    <div id="panelListHome">
    ${dueCount ? `<p class="error">● Tienes ${dueCount} pago(s) a fotógrafos vencido(s) (72 h). Revisa la pestaña "Fotógrafos".</p>` : ''}
    <div class="panel-sec">PANEL FOTÓGRAFO</div>
    <div class="panel-list">
    ${panelRow('plus', 'Crear evento', "goPanelSection('gestion','secCrearEvento')")}
    ${panelRow('upload', 'Subir fotos', "goPanelSection('gestion','secSubirFotos')")}
    ${panelRow('grid', 'Mis eventos', "goPanelSection('gestion','secMisEventos')")}
    ${me.isOwner ? panelRow('clock', 'Cronometraje QR', "goPanelSection('gestion','secCronometraje')") : ''}
    ${me.isOwner ? panelRow('gear', 'Recuperar contraseña de cliente', "goPanelSection('gestion','secResetCliente')") : ''}
    ${panelRow('tag', 'Fotos vendidas', "goPanelSection('ventas')")}
    </div>
    <div class="panel-sec">MI TIENDA</div>
    <div class="panel-list">
    ${panelRow('store', 'Ver mi tienda', 'openMyStorePage()')}
    ${panelRow('tag', 'Copiar link de mi tienda', 'copyMyStoreLink(this)')}
    ${panelRow('upload', 'Compartir mi tienda', 'shareMyStoreLink()')}
    ${panelRow('gear', 'Editar mi tienda', "goPanelSection('tienda')")}
    </div>
    <div class="panel-sec">VENTAS Y ESTADÍSTICAS</div>
    <div class="panel-list">
    ${panelRow('chart', 'Estadísticas', "goPanelSection('estadisticas')")}
    ${me.isOwner ? panelRow('users', 'Fotógrafos', "goPanelSection('fotografos')") : panelRow('wallet', 'Mis ganancias', "goPanelSection('ganancias')")}
    ${panelRow('plan', 'Mi plan', "goPanelSection('plan')")}
    ${panelRow('gear', 'Gestión', "goPanelSection('gestion')")}
    </div>
    <div class="panel-sec">CUENTA</div>
    <div class="panel-list">
    ${panelRow('logout', 'Cerrar sesión', 'doLogout()', true)}
    </div>
    </div>
  `;
  // El panel abre AL INSTANTE con la lista y las secciones en
  // "Cargando…": los datos llegan después (8 llamadas en paralelo) y
  // solo entonces se dibuja el contenido. Antes la lista no aparecía
  // hasta que TODO cargaba y el panel tardaba varios segundos en abrir.
  const homeBefore = document.getElementById('panelListHome');
  const panelWasOpen = !!homeBefore && homeBefore.classList.contains('hidden');
  box.innerHTML = panelHomeHtml(0) +
    '<button type="button" id="panelBack" class="panel-back hidden" onclick="showPanelHome()">‹ Panel fotógrafo</button>' +
    [['gestion', 'Gestión'], ['ventas', 'Fotos vendidas'], ['ganancias', 'Mis ganancias'], ['fotografos', 'Fotógrafos'], ['estadisticas', 'Estadísticas'], ['plan', 'Mi plan'], ['tienda', 'Mi tienda']].map(([t, title]) => `<section data-tabpanel="${t}" class="hidden"><h2 class="sec-title">${title}</h2><p class="muted">Cargando…</p></section>`).join('');
  // Todas las peticiones del panel salen A LA VEZ: antes iban una por
  // una, esperando cada respuesta, y el panel tardaba 10-20 s en abrir.
  // Ahora el tiempo total es más o menos el de la petición más lenta.
  // Cada llamada del panel tiene su propio tiempo límite (25 s) y su
  // respaldo: el 2026-11-18 /api/events no contestó en 300 s y, como era
  // la única llamada sin respaldo, el Promise.all nunca se resolvió y
  // todas las secciones se quedaron en "Cargando…". Ahora una llamada
  // atorada ya no puede congelar el panel: vence a los 25 s, usa su
  // respaldo y la sección afectada avisa con Reintentar.
  // Por qué 25 s (2026-11-18 noche): tras el arranque en frío las
  // llamadas del panel tardan 10-17 s en el teléfono (events 12-17 s,
  // stats ~12 s, sales ~11 s) y el límite de 10 s las mataba antes de
  // que el servidor contestara. 25 s cubre el peor caso visto.
  const panelFailed = {};
  const panelApi = (path, fallback, key) => api(path, { timeoutMs: 25000 }).catch(() => { panelFailed[key] = true; return fallback; });
  const panelResults = await Promise.all([
    panelApi('/api/events', { events: [] }, 'events'),
    panelApi('/api/sales', { sales: [], totalDownloads: 0, freeDownloads: 0, revenue: 0 }, 'sales'),
    panelApi('/api/stats', { totals: { photoViews: 0, uniqueViewers: 0, eventViews: 0, totalDownloads: 0, freeDownloads: 0, revenue: 0 }, events: [], topPhotos: [], topBibs: [] }, 'stats'),
    panelApi('/api/my-earnings', null, 'earnings'),
    me.isOwner ? panelApi('/api/payouts-summary', null, 'payouts') : Promise.resolve(null),
    me.isOwner ? panelApi('/api/payouts-history', { payouts: [] }, 'payoutHistory') : Promise.resolve({ payouts: [] }),
    me.isOwner ? panelApi('/api/list-photographers', { photographers: [] }, 'photographers') : Promise.resolve({ photographers: [] }),
    me.isOwner ? panelApi('/api/list-applications', { applications: [] }, 'applications') : Promise.resolve({ applications: [] }),
    panelApi('/api/plan-status', null, 'plan'),
    me.isOwner ? panelApi('/api/plan-payments', { planPayments: [] }, 'planPayments') : Promise.resolve({ planPayments: [] }),
    me.isOwner ? panelApi('/api/list-organizers', { organizers: [] }, 'organizers') : Promise.resolve({ organizers: [] }),
    me.isOwner ? panelApi('/api/organizer-payout-requests', { requests: [] }, 'orgPayouts') : Promise.resolve({ requests: [] }),
    me.isOwner ? panelApi('/api/onsite-fee-payments', { feePayments: [] }, 'onsiteFeePayments') : Promise.resolve({ feePayments: [] }),
    me.isOwner ? panelApi('/api/count-users', null, 'userCounts') : Promise.resolve(null),
    panelApi('/api/event-suggestions', { suggestions: [] }, 'suggestions'),
    panelApi('/api/quality-requests', { requests: [] }, 'qualityRequests'),
  ]).catch(() => null);
  const panelFailedAny = Object.keys(panelFailed).length > 0;
  if (!panelResults) {
    box.innerHTML = panelHomeHtml(0) +
      '<button type="button" id="panelBack" class="panel-back hidden" onclick="showPanelHome()">‹ Panel fotógrafo</button>' +
      '<p class="error">No se pudo cargar el panel. Revisa tu conexión.</p><button class="primary" onclick="loadPhotographer()">Reintentar</button>';
    return;
  }
  const [eventsRes, sales, stats, earnings, payouts, payoutHistory, photographers, applications, planStatus, planPayments, organizers, orgPayouts, onsiteFeePayments, userCounts, suggestionsRes, qualityRes] = panelResults;
  const events = eventsRes.events;
  // Cada fotógrafo ve solo SUS eventos en el panel; el dueño ve todos.
  const myEvents = me.isOwner ? events : events.filter(e => e.photographerId === me.id);
  // Eventos compartidos en los que participo (no los creé): también puedo
  // subir mis fotos ahí, a mi precio.
  const joinedEvents = me.isOwner ? [] : events.filter(e => e.photographerId !== me.id && e.joined);
  // Álbumes OFICIALES OnlyClick en los que aún no participo: puedo subir
  // fotos directo desde Subir fotos (al subir quedo participante a mi
  // precio, mínimo $50). El dueño los ve en Mis eventos.
  const officialEvents = me.isOwner ? [] : events.filter(e => e.isOfficial && !e.isExclusive && e.photographerId !== me.id && !e.joined);
  const suggestions = (suggestionsRes && suggestionsRes.suggestions) || [];
  const sugPending = suggestions.filter(sg => sg.status === 'pending');
  const qualityRequests = (qualityRes && qualityRes.requests) || [];
  const qualityPending = qualityRequests.filter(r => r.status === 'pending');
  const approved = me.isOwner || me.approved !== false;
  // Cooperación voluntaria: bloqueada cuando TODOS sus álbumes son de pago
  // (el mensaje de propina solo sale en fotos gratis). Sin álbumes todavía,
  // se permite guardarla para cuando cree uno gratis.
  const tipEvents = [...myEvents, ...joinedEvents];
  const tipBlocked = tipEvents.length > 0 && !tipEvents.some(e => e.freeMode);
  // Cuenta pendiente de aprobación: no puede crear eventos ni vender
  // todavía. Sí puede dejar su CLABE de pagos y ver sus ganancias (en
  // ceros hasta que venda).
  if (!approved) {
    box.innerHTML = `
    <p class="error">Tu cuenta de fotógrafo está pendiente de aprobación por ONLYCLICK. En cuanto te aprueben podrás crear eventos y subir fotos.</p>
    <div class="panel-sec">Clabe para recibir tus pagos</div>
    <div class="sec-card">
    <p class="muted">Cuando vendas fotos, ONLYCLICK te manda tu parte a esta CLABE cada 72 horas. Son 18 dígitos.</p>
    <div class="sec-field"><label class="sec-label" for="payClabe">Tu CLABE (18 dígitos)</label><input id="payClabe" inputmode="numeric" placeholder="Tu CLABE (18 dígitos)" value="${esc(me.payoutClabe || '')}"></div>
    <button id="paySave" class="primary sec-btn-gold">Guardar CLABE</button>
    <p id="payStatus" class="muted"></p>
    </div>
    <div class="panel-sec">Mis ganancias</div>
    <div class="sec-card">
    ${earnings ? `<div class="sec-kv"><span>Total vendido</span><span class="sec-val">${fmtMxn(earnings.totalSold)}</span></div><div class="sec-kv"><span>Mi parte pendiente</span><span class="sec-val">${fmtMxn(earnings.pendingBalance)}</span></div><div class="sec-kv"><span>Ya me pagaron</span><span class="sec-val">${fmtMxn(earnings.paidShare)}</span></div>` : '<p class="muted">Sin datos todavía.</p>'}
    </div>`;
    $('#paySave').onclick = async () => {
      try { const r = await api('/api/set-payout-clabe', { method: 'POST', body: JSON.stringify({ clabe: $('#payClabe').value }) }); me.payoutClabe = r.payoutClabe || ''; $('#payStatus').textContent = 'CLABE guardada.'; } catch (e) { $('#payStatus').textContent = e.message; }
    };
    return;
  }
  const dueCount = payouts ? (payouts.photographers || []).filter(p => p.isDue && p.pendingBalance > 0).length : 0;
  // Solicitudes de fotógrafos: pendientes (con toda la info para decidir),
  // aprobadas con link pendiente de usar, y revisadas (historial).
  const apps = (applications && applications.applications) || [];
  const appsPending = apps.filter(a => a.status === 'pending');
  const appsOpen = apps.filter(a => a.status === 'approved' && a.photographerId == null);
  const appsReviewed = apps.filter(a => a.status === 'rejected' || (a.status === 'approved' && a.photographerId != null));
  const appCard = (a, withActions) => `
    <div class="sec-subcard">
      <p><strong>${esc(a.name)}</strong> · ${esc(a.city)} · <span class="muted">${String(a.createdAt || '').slice(0, 10)}</span></p>
      <p class="muted">WhatsApp: ${esc(a.phone)} · Eventos: ${esc(a.events)}</p>
      <p class="muted">Cámara: ${esc(a.camera || '—')} · Especialidad: ${esc(a.specialty || '—')}</p>
      <p class="muted">Experiencia con dorsal: ${esc(a.dorsalExp || '—')} · Disponibilidad: ${esc(a.availability || '—')}</p>
      <p class="muted">CLABE para pagos: ${esc(a.clabe || '—')}</p>
      <p class="muted">Trabajo: <a href="${esc(a.sampleLink)}" target="_blank" rel="noopener">${esc(a.sampleLink)}</a></p>
      ${a.message ? `<p class="muted">Mensaje: ${esc(a.message)}</p>` : ''}
      <div class="sec-actions">${withActions ? `<button data-app-approve="${a.id}" class="primary">Aprobar</button> <button data-app-reject="${a.id}">Rechazar</button>` : appInviteHtml(a)}</div>
    </div>`;
  const solicitudesHtml = me.isOwner ? `
    <div class="panel-sec">Solicitudes</div>
    <div class="sec-card">
    <p class="muted">Fotógrafos que llenaron el formulario del inicio. Aprueba al que te guste y se le genera un link para crear su cuenta; si no te convence, recházalo.</p>
    ${appsPending.length || appsOpen.length ? `<div data-pg="applications">${appsPending.map(a => appCard(a, true)).join('')}${appsOpen.map(a => appCard(a, false)).join('')}</div><div data-pg-controls="applications"></div>` : '<p class="muted">No hay solicitudes pendientes.</p>'}
    ${appsReviewed.length ? `<details><summary>Revisadas (${appsReviewed.length})</summary>${appsReviewed.map(a => `<p class="muted">${esc(a.name)} · ${a.status === 'approved' ? 'Aprobada' : 'Rechazada'} · ${String(a.createdAt || '').slice(0, 10)}</p>`).join('')}</details>` : ''}
    </div>` : '';
  // Al recargar el panel las listas vuelven a la página 1 (la pestaña
  // activa sí se recuerda mientras se navega).
  panelPages = {};
  const panelTabs = me.isOwner
    ? [['ventas', 'Ventas'], ['estadisticas', 'Estadísticas'], ['fotografos', 'Fotógrafos'], ['gestion', 'Gestión'], ['plan', 'Mi plan']]
    : [['ventas', 'Ventas'], ['estadisticas', 'Estadísticas'], ['ganancias', 'Mis ganancias'], ['gestion', 'Gestión'], ['plan', 'Mi plan']];
  if (!panelTabs.some(t => t[0] === panelTab)) panelTab = 'ventas';
  // "Mis ganancias" es el mismo bloque para todos: el dueño lo ve dentro
  // de la pestaña Fotógrafos y los demás fotógrafos en su propia pestaña.
  // Fila etiqueta / valor (el total en dorado), como en el resto de las
  // secciones acomodadas.
  const kv = (label, value, gold) => `<div class="sec-kv"><span>${label}</span><span class="sec-val${gold ? ' gold' : ''}">${value}</span></div>`;
  // La comisión de OnlyClick depende del plan del fotógrafo (Gratis 15%,
  // Lite 10%, Pro 7%, Legado 10%; dueño 10% histórico): el % que se
  // muestra sale de plan-status, no de un texto fijo.
  const planRatePct = planStatus && Number.isFinite(Number(planStatus.commissionRate)) ? Math.round(Number(planStatus.commissionRate) * 100) : 10;
  const earningsHtml = earnings ? `${kv('Total vendido', fmtMxn(earnings.totalSold))}${kv('Comisión Clip', fmtMxn(earnings.clipFee))}${kv('Comisión ONLYCLICK (' + planRatePct + '%)', fmtMxn(earnings.orlanFee))}${kv('Mi parte', fmtMxn(earnings.photographerShare), true)}${kv('Pendiente por pagarme', fmtMxn(earnings.pendingBalance))}${kv('Ya me pagaron', fmtMxn(earnings.paidShare))}${earnings.lastPayout ? kv('Último pago', fmtMxn(earnings.lastPayout.amountMxn) + ' el ' + String(earnings.lastPayout.paidAt || '').slice(0, 10)) : ''}<p class="muted">ONLYCLICK te paga tu parte cada 72 horas a tu CLABE. Clip quita 4.06% primero y ONLYCLICK se queda el ${planRatePct}% de lo que queda.</p>` : '<p class="muted">Sin datos todavía.</p>';
  // Fila de un evento propio en "Mis eventos": encabezado con nombre y
  // resumen; los controles (precio, dorsales, ocultar, eliminar) salen
  // debajo al picarla. Cada fila es UN hijo de [data-pg="events"], así
  // la paginación de 10 por página sigue contando eventos, no controles.
  // Paquete de fotos (2026-12-29): campo de precio por evento +
  // calculadora de neto por paquete vendido según el plan. Reutiliza
  // plansNet (la calculadora de planes de index.html): Clip 4.06%
  // primero, comisión OnlyClick sobre lo que queda; la mensualidad
  // Lite/Pro se resta una vez al mes, no por paquete.
  const pkgNet = (price, rate) => (typeof plansNet === 'function' ? plansNet(price, rate, 0) : price * (1 - 0.0406) * (1 - rate));
  const pkgCalcText = (price) => {
    const n = Number(price);
    if (!Number.isFinite(n) || n < 1) return 'Sin precio de paquete: no se ofrece paquete de tus fotos en este evento. Pon un precio y guarda para ofrecerlo desde 3 fotos de la misma persona.';
    const mine = planStatus && Number.isFinite(Number(planStatus.commissionRate)) ? Number(planStatus.commissionRate) : 0.10;
    return 'Por cada paquete de ' + fmtMxn(n) + ' MXN te queda: Gratis (15%) ' + fmtMxn(pkgNet(n, 0.15)) + ' · Lite (10%) ' + fmtMxn(pkgNet(n, 0.10)) + ' · Pro (7%) ' + fmtMxn(pkgNet(n, 0.07)) + ' MXN. Con tu plan actual (' + planRatePct + '%): ' + fmtMxn(pkgNet(n, mine)) + ' MXN por paquete. Clip quita 4.06% primero y luego va la comisión de tu plan; la mensualidad de Lite ($299) o Pro ($499) se resta una vez al mes, no por paquete.';
  };
  const packageFieldHtml = e => (e.freeMode || !(e.photographerId === me.id || e.joined)) ? '' : `<div class="sec-field"><span class="muted">Precio del paquete (todas las fotos de una persona): $</span> <input type="number" data-pkgprice="${e.id}" value="${e.myPackagePrice != null ? Number(e.myPackagePrice) : ''}" placeholder="Sin paquete" min="${me.isOwner ? 1 : 50}" max="5000" style="width:110px;display:inline-block"> <button data-savepkgprice="${e.id}">Guardar paquete</button>${me.isOwner ? '' : ' <span class="muted">Mínimo $50 · vacío = no ofrecer paquete</span>'}<p class="muted" data-pkgcalc="${e.id}">${pkgCalcText(e.myPackagePrice)}</p></div>`;
  const eventRowHtml = e => `
    <div class="sec-ev">
      <button type="button" class="sec-ev-head" onclick="toggleEventRow(this)">
        <span class="sec-ev-name"><strong>${esc(e.name)}</strong> ${e.isHidden ? '<span class="badge">Oculto</span>' : ''} ${e.isExclusive ? '<span class="badge official">Exclusivo OnlyClick</span>' : (e.isOfficial ? '<span class="badge official">✓ Álbum oficial Only Click</span>' : '')} ${e.isUpcoming ? '<span class="badge official">Próximo evento</span>' : ''}<br><span class="muted">${e.photoCount || 0} foto(s) · ${e.freeMode ? 'Gratis' : 'De pago'}${(e.freeMode || e.isExclusive) ? '' : ' · $' + Number(e.priceMxn || 20)}</span></span>
        <span class="sec-chev">›</span>
      </button>
      <div class="sec-ev-body hidden">
        ${e.isExclusive ? '' : `<button data-free="${e.id}">${e.freeMode ? 'Cambiar a pago' : 'Cambiar a gratis'}</button>`}
        ${e.freeMode ? '' : `<div class="sec-field"><span class="muted">Precio por foto: $</span> <input type="number" data-price="${e.id}" value="${Number(e.priceMxn || 20)}" min="${me.isOwner ? 1 : 50}" max="5000" style="width:90px;display:inline-block"> <button data-saveprice="${e.id}">Guardar precio</button>${me.isOwner ? '' : ' <span class="muted">Mínimo $50 por foto</span>'}</div>`}
        ${packageFieldHtml(e)}
        <div class="sec-actions"><button data-share="${e.id}">Compartir</button> <button data-rev="${e.id}">Revisar dorsales</button>${me.isOwner ? ` <button data-hide="${e.id}">${e.isHidden ? 'Mostrar álbum' : 'Ocultar álbum'}</button> <button data-upcoming="${e.id}">${e.isUpcoming ? 'Quitar “Próximo evento”' : 'Marcar como próximo evento'}</button>` : ''} <button data-del="${e.id}">Eliminar evento</button></div>
      </div>
    </div>`;
  const joinedRowHtml = e => `
    <div class="sec-joined">
      <p><strong>${esc(e.name)}</strong> — ${e.photoCount || 0} foto(s) · ${e.freeMode ? 'Gratis' : 'De pago'}</p>
      <div class="sec-inline"><span class="muted">Mi precio: $</span><input type="number" data-myprice="${e.id}" value="${Number(e.myPrice || e.priceMxn || 20)}" min="${me.isOwner ? 1 : 50}" max="5000" style="width:90px;display:inline-block"> <button data-savemyprice="${e.id}">Guardar mi precio</button> <button data-leave="${e.id}">Salir del evento</button>${me.isOwner ? '' : ' <span class="muted">Mínimo $50 por foto</span>'}</div>
      ${packageFieldHtml(e)}
    </div>`;
  // ¿El usuario abrió una sección MIENTRAS cargaba? El esqueleto se
  // reemplaza aquí: si la lista está oculta es que hay una sección
  // abierta y hay que restaurarla al final (panelWasOpen, de arriba,
  // solo cubre la sección abierta ANTES de empezar a cargar).
  const _homeNow = document.getElementById('panelListHome');
  const panelOpenedWhileLoading = !!_homeNow && _homeNow.classList.contains('hidden');
  box.innerHTML = `
    ${panelHomeHtml(dueCount)}
    ${panelFailedAny ? '<p class="error">Algunos datos del panel no se pudieron cargar: el servidor tardó demasiado en responder.</p><button class="primary" onclick="loadPhotographer()">Reintentar</button>' : ''}
    <button type="button" id="panelBack" class="panel-back hidden" onclick="showPanelHome()">‹ Panel fotógrafo</button>
    <section data-tabpanel="gestion">
    <h2 class="sec-title">Gestión</h2>
    <div class="panel-sec" id="secCrearEvento">Crear evento</div>
    <div class="sec-card">
    <div class="sec-field"><label class="sec-label" for="evName">Nombre del evento</label><input id="evName" placeholder="Nombre del evento (ej. Ensenada medio)"></div>
    <div class="sec-row3">
      <div class="sec-field"><label class="sec-label" for="evSport">Deporte</label><input id="evSport" placeholder="Deporte" value="Carrera"></div>
      <div class="sec-field"><label class="sec-label" for="evDate">Fecha</label><input id="evDate" type="date"></div>
      <div class="sec-field"><label class="sec-label" for="evPlace">Lugar</label><input id="evPlace" placeholder="Lugar"></div>
    </div>
    ${me.isOwner ? `<label class="sec-check"><input id="evExclusive" type="checkbox"><span><strong>Álbum exclusivo OnlyClick</strong><br><span class="muted">Solo yo subo fotos, gratis para los participantes. Para cuando un organizador te contrata: él te paga directo y ningún otro fotógrafo puede unirse ni vender en este álbum.</span></span></label>` : ''}
    ${me.isOwner ? `<label class="sec-check"><input id="evOfficial" type="checkbox"><span><strong>Álbum oficial OnlyClick</strong><br><span class="muted">Álbum oficial de la página: cualquier fotógrafo aprobado puede subir sus fotos ahí a su precio (mínimo $50), aunque tú no tomes fotos. Cada quien cobra las suyas.</span></span></label>` : ''}
    ${me.isOwner ? `<label class="sec-check"><input id="evUpcoming" type="checkbox"><span><strong>Próximo evento (aún sin fotos)</strong><br><span class="muted">Se publica la portada, el título y la fecha con la etiqueta "Próximo evento", sin precio y sin abrirse. Cuando subas las fotos, quítalo en Gestión y el álbum se vuelve normal.</span></span></label>` : ''}
    <button id="evCreate" class="primary sec-btn-gold">Crear evento</button>
    </div>
    ${me.isOwner ? `<div class="panel-sec" id="secSugeridos">Eventos sugeridos${sugPending.length ? ' (' + sugPending.length + ' pendiente' + (sugPending.length === 1 ? '' : 's') + ')' : ''}</div>
    <div class="sec-card">
    <p class="muted">Eventos que sugieren tus fotógrafos. Si apruebas uno, se crea el álbum oficial OnlyClick y cualquier fotógrafo aprobado ya puede subir sus fotos ahí a su precio.</p>
    ${sugPending.length ? sugPending.map(sg => `<div class="sec-subcard"><p><strong>${esc(sg.name)}</strong> · ${esc(sg.sport || 'Carrera')}${sg.eventDate ? ' · ' + esc(String(sg.eventDate).slice(0, 10)) : ''}${sg.location ? ' · ' + esc(sg.location) : ''}</p><p class="muted">Lo sugiere ${esc(sg.photographerName || 'un fotógrafo')}</p><div class="sec-actions"><button data-sug-approve="${sg.id}" class="primary">Aprobar y crear álbum oficial</button> <button data-sug-reject="${sg.id}">Rechazar</button></div></div>`).join('') : '<p class="muted">No hay eventos sugeridos pendientes.</p>'}
    ${suggestions.some(sg => sg.status !== 'pending') ? `<details><summary>Revisados (${suggestions.filter(sg => sg.status !== 'pending').length})</summary>${suggestions.filter(sg => sg.status !== 'pending').map(sg => `<p class="muted">${esc(sg.name)} · ${sg.status === 'approved' ? 'Aprobado (álbum oficial creado)' : 'Rechazado'} · ${esc(sg.photographerName || '')}</p>`).join('')}</details>` : ''}
    </div>` : `<div class="panel-sec" id="secSugerirEvento">Sugerir evento</div>
    <div class="sec-card">
    <p class="muted">¿Vas a cubrir una carrera que no tiene álbum? Sugiérela: si OnlyClick la aprueba, se crea el álbum <strong>oficial</strong> y subes tus fotos ahí a tu precio, junto con los demás fotógrafos. Cada quien cobra las suyas.</p>
    <div class="sec-field"><label class="sec-label" for="sgName">Nombre del evento</label><input id="sgName" placeholder="Nombre del evento (ej. Carrera 10K Ensenada)"></div>
    <div class="sec-row3">
      <div class="sec-field"><label class="sec-label" for="sgSport">Deporte</label><input id="sgSport" placeholder="Deporte" value="Carrera"></div>
      <div class="sec-field"><label class="sec-label" for="sgDate">Fecha</label><input id="sgDate" type="date"></div>
      <div class="sec-field"><label class="sec-label" for="sgPlace">Lugar</label><input id="sgPlace" placeholder="Lugar"></div>
    </div>
    <button id="sgSend" class="primary sec-btn-gold">Sugerir evento</button>
    <p id="sgStatus" class="muted"></p>
    ${suggestions.length ? `<p class="muted"><strong>Tus sugerencias:</strong></p>${suggestions.map(sg => `<p class="muted">${esc(sg.name)}${sg.eventDate ? ' · ' + esc(String(sg.eventDate).slice(0, 10)) : ''} — ${sg.status === 'pending' ? 'pendiente de revisión' : (sg.status === 'approved' ? 'aprobada: ya es álbum oficial, sube tus fotos en Subir fotos' : 'no aprobada')}</p>`).join('')}` : ''}
    </div>`}
    <div class="panel-sec" id="secCalidad">Fotos en mejor calidad${qualityPending.length ? ' (' + qualityPending.length + ' pendiente' + (qualityPending.length === 1 ? '' : 's') + ')' : ''}</div>
    <div class="sec-card">
    <p class="muted">Compradores que piden su foto en mejor calidad por correo. Mándale el archivo original a su correo y marca la solicitud como enviada.</p>
    ${qualityRequests.length ? qualityRequests.map(r => `<div class="sec-subcard"><p><strong>${esc(r.eventName || 'Evento')}</strong>${(r.bibs || []).length ? ' · Dorsal ' + esc((r.bibs || []).join(', ')) : ''} · <span class="muted">${esc(String(r.createdAt || '').slice(0, 10))}</span></p><p class="muted">Correo: ${esc(r.email)} · Estado: ${r.status === 'sent' ? 'Enviada ✓' : 'Pendiente'}</p><div class="sec-actions"><a href="mailto:${esc(r.email)}"><button>Escribir correo</button></a>${r.status === 'pending' ? ` <button data-quality-sent="${r.id}" class="primary">Marcar enviada</button>` : ''}</div></div>`).join('') : '<p class="muted">Todavía nadie pide una foto en mejor calidad.</p>'}
    </div>
    <div class="panel-sec">Nombre en tus fotos</div>
    <div class="sec-card">
    <p class="muted">Así sale en cada foto: "Foto de …". Puede ser tu primer nombre, un apodo o el nombre de tu marca o página. Si lo dejas vacío, sale tu primer nombre.</p>
    <div class="sec-field"><label class="sec-label" for="displayName">Nombre</label><input id="displayName" placeholder="Ej. Only Dust" value="${esc(me.displayName || '')}" maxlength="40"></div>
    <button id="displaySave" class="primary sec-btn-gold">Guardar nombre</button>
    <p id="displayStatus" class="muted"></p>
    </div>
    <div class="panel-sec">Clabes</div>
    <div class="sec-card">
    <div class="sec-subhead">Cooperación voluntaria</div>
    <p class="muted">Si pones tu CLABE aquí, al descargar una foto gratis les aparecerá un mensaje invitándolos a cooperar. La CLABE solo sirve para recibir depósitos.</p>
    ${tipBlocked ? '<p class="muted">Tus álbumes son de pago, así que la cooperación voluntaria está desactivada. Si cambias un álbum a gratis, se activa de nuevo.</p>' : ''}
    <div class="sec-field"><label class="sec-label" for="tipClabe">Tu CLABE (18 dígitos)</label><input id="tipClabe" inputmode="numeric" placeholder="Tu CLABE (18 dígitos)" value="${esc(me.tipClabe || '')}"${tipBlocked ? ' disabled' : ''}></div>
    <button id="tipSave" class="primary sec-btn-gold"${tipBlocked ? ' disabled' : ''}>Guardar CLABE</button>
    <p id="tipStatus" class="muted"></p>
    <div class="sec-divider"></div>
    <div class="sec-subhead">CLABE para recibir tus pagos</div>
    <p class="muted">Cuando vendas fotos, ONLYCLICK te manda tu parte (90% de lo que queda después de Clip) a esta CLABE cada 72 horas. Son 18 dígitos.</p>
    <div class="sec-field"><label class="sec-label" for="payClabe">Tu CLABE (18 dígitos)</label><input id="payClabe" inputmode="numeric" placeholder="Tu CLABE (18 dígitos)" value="${esc(me.payoutClabe || '')}"></div>
    <button id="paySave" class="primary sec-btn-gold">Guardar CLABE</button>
    <p id="payStatus" class="muted"></p>
    </div>
    <div class="panel-sec" id="secSubirFotos">Subir fotos</div>
    <div class="sec-card">
    <div class="sec-field"><label class="sec-label" for="upEvent">Evento</label><select id="upEvent">${myEvents.map(e => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}${joinedEvents.map(e => `<option value="${e.id}">${esc(e.name)} · participas</option>`).join('')}${officialEvents.map(e => `<option value="${e.id}">${esc(e.name)} · álbum oficial</option>`).join('')}</select></div>
    <div class="sec-field"><label class="sec-label" for="upFiles">Fotos</label><input id="upFiles" type="file" accept="image/*,.heic,.heif,.cr2,.cr3,.nef,.arw,.dng,.orf,.rw2,.raf" multiple></div>
    <div class="sec-field"><label class="sec-label" for="upFolder">O elige una carpeta completa</label><input id="upFolder" type="file" accept="image/*,.heic,.heif,.cr2,.cr3,.nef,.arw,.dng,.orf,.rw2,.raf" webkitdirectory directory multiple></div>
    <div id="upDrop" style="border:2px dashed #d4af37;border-radius:8px;padding:18px;text-align:center;margin:8px 0">Arrastra aquí tus fotos o una carpeta completa</div>
    <div class="sec-field"><label class="sec-label" for="upPrice">Precio por foto (MXN)</label><input id="upPrice" type="number" placeholder="Precio por foto en MXN (0 si es gratis)" value="0"></div>
    <div id="upList"></div>
    <p id="upStatus" class="muted"></p>
    <button id="upBtn" class="primary sec-btn-gold">Subir fotos</button>
    <button id="upRetryBtn" class="secondary" style="display:none">Reintentar solo las que fallaron</button>
    <p class="muted">Al terminar de subirse, los dorsales se leen solos con IA y se guardan. Si alguna queda sin dorsal, usa "Leer dorsales en lote" en Revisar dorsales.</p>
    </div>
    <div class="panel-sec">Portada del evento</div>
    <div class="sec-card">
    <p class="muted">Una foto aparte que se ve en la lista de eventos. Elige el evento y sube la foto.</p>
    <div class="sec-field"><label class="sec-label" for="covEvent">Evento</label><select id="covEvent">${myEvents.map(e => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select></div>
    <div class="sec-field"><label class="sec-label" for="covFile">Foto de portada</label><input id="covFile" type="file" accept="image/*"></div>
    <div id="covPreview"></div>
    <button id="covBtn" class="primary sec-btn-gold">Subir portada</button>
    <p id="covStatus" class="muted"></p>
    </div>
    <div class="panel-sec" id="secMisEventos">Mis eventos</div>
    <div class="sec-card">
    ${panelFailed.events ? '<p class="error">No se pudieron cargar tus eventos: el servidor tardó demasiado en responder.</p><button class="primary" onclick="loadPhotographer()">Reintentar</button>' : ''}
    <div data-pg="events">${panelFailed.events ? '' : (myEvents.map(e => eventRowHtml(e)).join('') || '<p>Sin eventos.</p>')}</div>
    <div data-pg-controls="events"></div>
    </div>
    ${joinedEvents.length ? `<div class="panel-sec">Eventos en los que participo</div>
    <div class="sec-card">
    <p class="muted">Eventos de otros fotógrafos y álbumes oficiales donde subes tus fotos a tu precio. El creador del evento maneja si es gratis o de pago.</p>
    <div data-pg="joined">${joinedEvents.map(e => joinedRowHtml(e)).join('')}</div>
    <div data-pg-controls="joined"></div>
    </div>` : ''}
    <div class="panel-sec">Revisar dorsales</div>
    <div class="sec-card">
    <div id="revList"></div>
    <p class="muted">Revisar dorsales muestra las fotos ya subidas de un evento: corrige el número o vuelve a leerlo con IA sin volver a subir la foto.</p>
    </div>
    ${me.isOwner ? `<div class="panel-sec">Códigos de descuento</div>
    <div class="sec-card">
    <p class="muted">Códigos únicos y aleatorios por evento: el corredor los mete al pagar y se lleva un descuento extra en toda su compra, aparte de los descuentos por volumen. Cada código sirve las veces que le pongas en "Usos por código" (1 = una sola vez) y cada cuenta solo lo puede usar una vez. Genera los que quieras y pásale la lista al organizador.</p>
    <div class="sec-field"><label class="sec-label" for="dcEvent">Evento</label><select id="dcEvent">${myEvents.filter(e => !e.freeMode && !e.isExclusive).map(e => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select></div>
    <div class="sec-grid2">
      <div class="sec-field"><label class="sec-label" for="dcPercent">Descuento (%)</label><input id="dcPercent" type="number" value="20" min="1" max="100"></div>
      <div class="sec-field"><label class="sec-label" for="dcMaxUses">Usos por código</label><input id="dcMaxUses" type="number" value="1" min="1" max="1000"></div>
      <div class="sec-field"><label class="sec-label" for="dcQty">¿Cuántos códigos?</label><input id="dcQty" type="number" value="10" min="1" max="1000"></div>
      <div class="sec-field"><label class="sec-label" for="dcNote">Nota (solo para uno)</label><input id="dcNote" placeholder="Ej. Para Ana, dorsal 12" maxlength="120"></div>
    </div>
    <div class="row"><button id="dcGenerate" class="primary sec-btn-gold">Generar códigos</button><button id="dcGenerateOne" class="secondary">Generar un código</button><button id="dcDownload" class="secondary">Descargar lista</button></div>
    <p id="dcStatus" class="muted"></p>
    <div id="dcList"></div>
    </div>` : ''}
    ${me.isOwner ? `<div class="panel-sec" id="secCronometraje">Cronometraje QR</div>
    <div class="sec-card">
    <p class="muted">Prueba de tiempos con QR: eventos privados, sin inscripción pública ni pagos. Crea el evento, mete los corredores a mano (o genera los dorsales) y escanea los QR en la meta.</p>
    <div id="timingBox"><p class="muted">Cargando…</p></div>
    </div>` : ''}
    ${me.isOwner ? `<div class="panel-sec" id="secResetCliente">Recuperar contraseña de cliente</div>
    <div class="sec-card">
    <p class="muted">Si a un cliente no le llega el correo para recuperar su contraseña, escribe aquí su correo, genera el enlace y pégaselo por WhatsApp. El enlace vale 1 hora; si se le vence, genera otro.</p>
    <div class="sec-field"><label class="sec-label" for="ownerResetEmail">Correo del cliente</label><input id="ownerResetEmail" type="email" placeholder="cliente@correo.com" autocomplete="off"></div>
    <div class="row"><button id="ownerResetGen" class="primary sec-btn-gold">Generar enlace</button></div>
    <p id="ownerResetStatus" class="muted"></p>
    <div id="ownerResetOut" style="display:none">
      <div class="sec-field"><label class="sec-label" for="ownerResetLink">Enlace para pegar en WhatsApp</label><input id="ownerResetLink" readonly onclick="this.select()"></div>
      <div class="row"><button id="ownerResetCopy" class="secondary">Copiar enlace</button></div>
    </div>
    </div>` : ''}
    </section>
    <section data-tabpanel="ventas">
    <h2 class="sec-title">Fotos vendidas</h2>
    <div class="panel-sec">Resumen</div>
    <div class="sec-card">
    ${kv('Total descargas', sales.totalDownloads)}${kv('Gratis', sales.freeDownloads)}${kv('Ingresos por ventas', '$' + sales.revenue + ' MXN', true)}
    </div>
    <div class="panel-sec">Ventas</div>
    <div class="sec-card">
    <div data-pg="sales">${sales.sales.map(s => `<div class="sec-sale" data-photo-id="${s.photoId}" data-event-id="${s.eventId}" title="Toca para ver la foto"><span><strong>${esc(s.eventName)}</strong><br><span class="muted">Dorsal ${esc((s.bibs || []).join(', '))} · ${esc(s.buyerName)}</span></span><span style="text-align:right"><span class="sec-val gold">$${s.amount}</span><br><span class="muted" style="font-size:12px">Ver foto ›</span></span></div>`).join('') || '<p class="muted">Sin ventas todavía.</p>'}</div>
    <div data-pg-controls="sales"></div>
    </div>
    </section>
    <section data-tabpanel="plan">
    <h2 class="sec-title">Mi plan</h2>
    ${planSectionHtml(planStatus, me.isOwner)}
    </section>
    <section data-tabpanel="tienda">
    <h2 class="sec-title">Mi tienda</h2>
    <div class="panel-sec">Editar mi tienda</div><div class="sec-card"><p class="muted">Tu página propia:</p>${me.storeSlug?`<div class="reward-link"><input readonly value="https://${esc(me.storeSlug)}.onlyclick.com.mx" aria-label="Link de tu página" onclick="this.select()"><button type="button" class="secondary" onclick="copyMyStoreLink(this)">Copiar link</button></div><button type="button" class="primary" style="width:100%;margin-top:8px" onclick="shareMyStoreLink()">Compartir mi página</button><p class="muted">Copia o comparte este link en WhatsApp, Facebook o Instagram.</p>`:`<p class="muted"><strong>tunombre.onlyclick.com.mx</strong> — elige tu nombre abajo y guarda para tener tu link.</p>`}<div class="store-photo-editor">${me.storePhotoUrl?`<img id="storePhotoPreview" class="store-photo-preview" src="${esc(me.storePhotoUrl)}" alt="" onerror="this.outerHTML='<div id=&quot;storePhotoPreview&quot; class=&quot;store-photo-preview store-photo-placeholder&quot;>📷</div>'">`:`<div id="storePhotoPreview" class="store-photo-preview store-photo-placeholder">📷</div>`}<div><strong>Foto de perfil de tu tienda</strong><p class="muted">Se ve arriba en tu página, junto a tu nombre.</p><label>Elige una foto<input id="storePhotoFile" type="file" accept="image/*"></label><button type="button" id="storePhotoUpload" class="secondary">${me.storePhotoUrl?'Cambiar foto de perfil':'Subir foto de perfil'}</button><p id="storePhotoStatus" class="muted"></p></div></div><label>Nombre de tienda<input id="storeSlug" value="${esc(me.storeSlug||'')}" placeholder="juangonzalez"${me.storeSlug?' readonly':''}></label>${me.storeSlug?'<p class="muted">🔒 Nombre fijo: ya no se puede cambiar. Tu foto de perfil, subtítulo y plantilla sí puedes cambiarlos cuando quieras.</p>':'<p class="muted">⚠️ Elige bien tu nombre: una vez que lo guardes quedará fijo y ya no se podrá cambiar.</p>'}<label>Subtítulo (opcional)<input id="storeSubtitle" value="${esc(me.storeSubtitle||'')}" maxlength="60" placeholder="Ej. Fotografía deportiva"></label><p><strong>Plantilla — toca una para ver cómo se verá tu página</strong></p><div class="tpl-grid">${[['rosa','Rosa','Clara, script y tarjetas anchas'],['dorada','Dorada','Negra de lujo, editorial'],['clara','Clara','Blanca minimalista, galería'],['azul','Azul','Deportiva oscura, tech'],['verde','Verde','Clara natural, redondeada']].map(([t,n,d])=>`<label class="tpl-opt"><input type="radio" name="storeTemplate" value="${t}" ${(me.storeTemplate||'dorada')===t?'checked':''}><div class="tpl-prev tp-${t}"><div class="tp-head">${me.storePhotoUrl?`<img class="tp-photo" src="${esc(me.storePhotoUrl)}" alt="">`:''}${esc(me.storeName||me.name||'Tu nombre')}</div><div class="tp-search">🔎 Buscar una carrera</div><div class="tp-card"><div class="tp-img"></div><div class="tp-body"><strong>Álbum de carrera</strong><br><span class="tp-btn">Ver fotos</span></div></div></div><div class="tpl-name">${n}</div><div class="tpl-desc">${d}</div></label>`).join('')}</div><button id="storeSave" class="primary">Guardar mi tienda</button>${me.storeSlug?`<a class="primary" style="display:block;text-align:center;margin-top:10px;text-decoration:none" href="https://${esc(me.storeSlug)}.onlyclick.com.mx" target="_blank" rel="noopener">Ver mi tienda</a><p class="muted">Si tu página todavía no abre, espera unos minutos: se está activando.</p>`:''}</div>
    </section>
    ${me.isOwner ? '' : `<section data-tabpanel="ganancias">
    <h2 class="sec-title">Mis ganancias</h2>
    <div class="panel-sec">Mis ganancias</div>
    <div class="sec-card">
    ${earningsHtml}
    </div>
    </section>`}
    ${me.isOwner && payouts ? `<section data-tabpanel="fotografos">
    <h2 class="sec-title">Fotógrafos</h2>
    ${userCounts ? `<div class="panel-sec">Cuentas registradas</div>
    <div class="sec-card">
    ${kv('Total de cuentas', userCounts.total, true)}${kv('Fotógrafos', userCounts.fotografos)}${kv('Atletas', userCounts.atletas)}${kv('Organizadores', userCounts.organizadores)}${userCounts.otros ? kv('Otros roles', userCounts.otros) : ''}
    </div>` : ''}
    <div class="panel-sec">Mis ganancias</div>
    <div class="sec-card">
    ${earningsHtml}
    </div>
    <div class="panel-sec">Pagos a fotógrafos</div>
    <div class="sec-card">
    <p class="muted">Todo el dinero cae en tu cuenta de Clip. Cada 72 horas desde la primera venta sin pagar, el pago se vence y sale en rojo. Mándale el dinero a su CLABE y luego marca "Pagado".</p>
    ${kv('Vendido', fmtMxn(payouts.totals.totalSold))}${kv('Clip', fmtMxn(payouts.totals.clipFee))}${kv('Tu comisión', fmtMxn(payouts.totals.orlanFee))}${kv('Para fotógrafos', fmtMxn(payouts.totals.photographerShare))}${kv('Pendiente por pagar', fmtMxn(payouts.totals.pendingBalance), true)}
    <div data-pg="payouts">${(payouts.photographers || []).length ? (payouts.photographers || []).map(p => `
    <div class="sec-subcard">
      <p><strong>${esc(p.name)}</strong> ${p.approved ? '<span class="sec-pill">Aprobada</span>' : '<span class="error">(pendiente de aprobación)</span>'} · ${esc(p.email)}</p>
      ${kv('Vendido', fmtMxn(p.totalSold))}${kv('Clip', fmtMxn(p.clipFee))}${kv('Tu comisión', fmtMxn(p.orlanFee))}${kv('Su parte', fmtMxn(p.photographerShare), true)}${kv('Pendiente por pagarle', fmtMxn(p.pendingBalance), true)}
      <p>${p.pendingSince ? (p.isDue ? `<span class="sec-danger">● PAGO VENCIDO — vence desde ${String(p.dueAt || '').slice(0, 10)}</span>` : `<span class="muted">Próximo pago en ${p.hoursUntilDue} h</span>`) : '<span class="muted">Sin ventas pendientes.</span>'}</p>
      <p class="muted">CLABE para pagarle: ${p.payoutClabe ? `<strong>${esc(p.payoutClabe)}</strong> <button data-copyclabe="${esc(p.payoutClabe)}">Copiar CLABE</button>` : '<span class="error">El fotógrafo aún no pone su CLABE.</span>'}</p>
      ${p.lastPayout ? `<p class="muted">Último pago: ${fmtMxn(p.lastPayout.amountMxn)} el ${String(p.lastPayout.paidAt || '').slice(0, 10)}</p>` : ''}
      <button data-pay="${p.photographerId}" class="primary sec-btn-gold" ${p.pendingBalance > 0 ? '' : 'disabled'}>Marcar como pagado</button>
    </div>`).join('') : '<p class="muted">Todavía no hay otros fotógrafos.</p>'}</div>
    <div data-pg-controls="payouts"></div>
    ${(payoutHistory && payoutHistory.payouts && payoutHistory.payouts.length) ? `<div class="panel-sec">Historial de pagos enviados</div><div data-pg="history">` + payoutHistory.payouts.map(h => `<div class="sec-kv"><span>${esc(h.photographerName)}</span><span class="sec-val">${fmtMxn(h.amountMxn)} · ${String(h.paidAt || h.createdAt || '').slice(0, 10)}</span></div>`).join('') + `</div><div data-pg-controls="history"></div>` : ''}
    </div>
    ${solicitudesHtml}
    <div class="panel-sec">Notificaciones en tu teléfono</div>
    <div class="sec-card">
    <p class="muted">Que te suene el teléfono cuando pase algo en la plataforma: fotógrafo nuevo, venta, pago de plan o solicitud de pago. Solo se activa en este teléfono; si lo activas en otro, también suena ahí.</p>
    <div class="row"><button id="pushEnableBtn" class="primary sec-btn-gold">Activar notificaciones en este teléfono</button><button id="pushTestBtn" class="secondary">Mandar prueba</button></div>
    <p id="pushStatus" class="muted"></p>
    </div>
    <div class="panel-sec">Fotógrafos</div>
    <div class="sec-card">
    <p class="muted">Aprueba a los fotógrafos nuevos para que puedan crear eventos y vender. Solo tú ves esta lista.</p>
    <div data-pg="photogs">${(photographers && photographers.photographers && photographers.photographers.length) ? photographers.photographers.map(ph => `<div class="sec-photog"><strong>${esc(ph.name)}</strong> · ${esc(ph.email)} · ${ph.eventCount || 0} evento(s) · Vendido: ${fmtMxn(ph.totalSold)} · Plan ${esc(ph.planLabel || planLabelOf(ph.plan))}${ph.planExpiresAt ? ' · vence ' + String(ph.planExpiresAt).slice(0, 10) : ''} · ${ph.isOwner ? '<span class="muted">Dueño</span>' : (ph.approved ? '<span class="ok">Aprobado</span>' : '<span class="error">Pendiente</span>')} ${(!ph.isOwner && !ph.hasApplication) ? '<span class="error">Sin solicitud</span>' : ''} ${ph.isOwner ? '' : (ph.approved ? `<button data-reject="${ph.id}">Quitar aprobación</button>` : `<button data-approve="${ph.id}" class="primary">Aprobar</button>`)}</div>`).join('') : '<p class="muted">No hay fotógrafos registrados.</p>'}</div>
    <div data-pg-controls="photogs"></div>
    </div>
    ${planPaymentsHtml(planPayments)}
    ${organizersHtml(organizers, orgPayouts, onsiteFeePayments)}
    </section>` : ''}
    <section data-tabpanel="estadisticas">
    <h2 class="sec-title">Estadísticas</h2>
    ${(stats.totals.photoViews || stats.totals.eventViews || stats.totals.totalDownloads)
      ? `<div class="panel-sec">Resumen</div>
    <div class="sec-card">
    ${kv('Vistas de fotos', stats.totals.photoViews)}${kv('Visitantes únicos', stats.totals.uniqueViewers)}${kv('Visitas a eventos', stats.totals.eventViews)}${kv('Descargas', stats.totals.totalDownloads)}${kv('Ingresos', '$' + stats.totals.revenue + ' MXN', true)}
    </div>
    <div class="panel-sec">Por evento</div>
    <div class="sec-card">
    <div data-pg="statsevents">${(stats.events || []).map(e => `<div class="sec-stat"><strong>${esc(e.name)}</strong><br><span class="muted">Vistas: ${e.photoViews} · Visitantes: ${e.uniqueViewers} · Visitas al evento: ${e.eventViews} · Descargas: ${e.downloads} · $${e.revenue} MXN</span></div>`).join('')}</div>
    <div data-pg-controls="statsevents"></div>
    </div>
    <div class="panel-sec">Fotos más vistas</div>
    <div class="sec-card">
    ${(stats.topPhotos || []).length ? (stats.topPhotos || []).map(p => `<div class="sec-top"><img src="${photoImgUrl(p.photoId, true)}" alt="" style="width:56px;height:56px;object-fit:cover;border-radius:6px;vertical-align:middle"> <span><strong>Dorsal ${esc((p.bibs || []).join(', ') || 'sin dorsal')}</strong><br><span class="muted">${esc(p.eventName)} · ${p.views} vista(s) · ${p.downloads} descarga(s)</span></span></div>`).join('') : '<p class="muted">Sin vistas todavía.</p>'}
    </div>
    <div class="panel-sec">Dorsales más buscados</div>
    <div class="sec-card">
    ${(stats.topBibs || []).length ? (stats.topBibs || []).map(b => kv('Dorsal ' + esc(b.bib), b.searches + ' búsqueda(s)')).join('') : '<p class="muted">Sin búsquedas todavía.</p>'}
    </div>`
      : '<p class="muted">Todavía no hay vistas registradas. Se empiezan a contar desde hoy.</p>'}
    </section>`;
  // ---- Códigos de descuento (solo el dueño, sección en Gestión) ----
  // Los códigos se generan en el servidor (aleatorios, nunca en serie)
  // y se guardan por evento; aquí solo se piden, se listan y se
  // descargan. La lista se carga al abrir el panel y al cambiar de evento.
  async function loadDcList() {
    const sel = $('#dcEvent');
    const list = $('#dcList');
    if (!sel || !list) return;
    const eventId = Number(sel.value);
    if (!eventId) { list.innerHTML = '<p class="muted">Crea primero un evento de pago: los códigos solo sirven para eventos donde se cobra por foto.</p>'; return; }
    list.innerHTML = '<p class="muted">Cargando códigos…</p>';
    try {
      const r = await api('/api/list-discount-codes', { method: 'POST', body: JSON.stringify({ eventId }) });
      renderDcList(r.codes || []);
    } catch (e) { list.innerHTML = '<p class="error">No se pudieron cargar los códigos: ' + esc(e.message || '') + '</p>'; }
  }
  function renderDcList(codes) {
    const list = $('#dcList');
    if (!list) return;
    if (!codes.length) { list.innerHTML = '<p class="muted">Todavía no hay códigos para este evento.</p>'; return; }
    const used = codes.filter(c => c.used).length;
    list.innerHTML = `<p class="muted">${codes.length} código(s) · ${used} usado(s) · ${codes.length - used} disponible(s)</p>` + codes.map(c => {
      // "Usos: 3/50". Estado: Desactivado / Agotado (llegó al tope; en
      // códigos de un solo uso se sigue diciendo "Usado por X", como
      // antes) / Disponible (todavía le quedan usos).
      const maxUses = Number(c.maxUses || 1);
      const uses = Number(c.uses || 0);
      const exhausted = !!c.used || uses >= maxUses;
      const status = !c.active ? '<span class="error">Desactivado</span>' : (exhausted ? (maxUses > 1 ? '<span class="muted">Agotado</span>' : '<span class="muted">Usado' + (c.usedByName ? ' por ' + esc(c.usedByName) : '') + '</span>') : '<span class="ok">Disponible</span>');
      return `<div class="sec-kv"><span><strong>${esc(c.code)}</strong> · -${c.discountPercent}% · Usos: ${uses}/${maxUses} · ${status}${c.note ? `<br><span class="muted">${esc(c.note)}</span>` : ''}</span><span class="row"><button data-dccopy="${esc(c.code)}">Copiar</button>${(!c.used && c.active) ? ` <button data-dcdeact="${c.id}">Desactivar</button>` : ''}</span></div>`;
    }).join('');
    list.querySelectorAll('[data-dccopy]').forEach(b => b.onclick = async () => {
      try { await navigator.clipboard.writeText(b.dataset.dccopy); b.textContent = 'Copiado ✓'; setTimeout(() => { b.textContent = 'Copiar'; }, 2000); }
      catch (_) { alert('No se pudo copiar, cópialo a mano: ' + b.dataset.dccopy); }
    });
    list.querySelectorAll('[data-dcdeact]').forEach(b => b.onclick = async () => {
      if (!confirm('¿Desactivar este código? Ya nadie lo podrá usar.')) return;
      b.disabled = true;
      try { await api('/api/deactivate-discount-code', { method: 'POST', body: JSON.stringify({ codeId: Number(b.dataset.dcdeact) }) }); loadDcList(); }
      catch (e) { alert(e.message); b.disabled = false; }
    });
  }
  const ownerResetBtn = $('#ownerResetGen');
  if (ownerResetBtn) ownerResetBtn.onclick = async () => {
    const email = ($('#ownerResetEmail') || {}).value ? $('#ownerResetEmail').value.trim() : '';
    const st = $('#ownerResetStatus');
    if (!email.includes('@')) { if (st) st.textContent = 'Escribe el correo del cliente.'; return; }
    ownerResetBtn.disabled = true;
    if (st) st.textContent = 'Generando…';
    try {
      const r = await api('/api/owner-reset-link', { method: 'POST', body: JSON.stringify({ email }) });
      $('#ownerResetLink').value = r.link;
      $('#ownerResetOut').style.display = '';
      if (st) st.textContent = 'Listo: enlace para ' + r.name + ' (' + r.email + '), vale 1 hora. Pégaselo por WhatsApp.';
    } catch (e) { if (st) st.textContent = e.message; }
    ownerResetBtn.disabled = false;
  };
  const ownerResetCopyBtn = $('#ownerResetCopy');
  if (ownerResetCopyBtn) ownerResetCopyBtn.onclick = async () => {
    const v = ($('#ownerResetLink') || {}).value || '';
    try { await navigator.clipboard.writeText(v); ownerResetCopyBtn.textContent = 'Copiado ✓'; setTimeout(() => { ownerResetCopyBtn.textContent = 'Copiar enlace'; }, 2000); }
    catch (_) { const i = $('#ownerResetLink'); if (i) { i.select(); document.execCommand('copy'); } }
  };
  const dcSel = $('#dcEvent');
  if (dcSel) { dcSel.onchange = loadDcList; loadDcList(); }
  const dcGenBtn = $('#dcGenerate');
  if (dcGenBtn) dcGenBtn.onclick = async () => {
    const sel = $('#dcEvent');
    const st = $('#dcStatus');
    const eventId = sel ? Number(sel.value) : 0;
    if (!eventId) { if (st) st.textContent = 'Crea primero un evento de pago: los códigos solo sirven para eventos donde se cobra por foto.'; return; }
    const qty = Math.floor(Number(($('#dcQty') || {}).value));
    const pct = Math.floor(Number(($('#dcPercent') || {}).value));
    const maxUses = Math.floor(Number(($('#dcMaxUses') || {}).value));
    if (!qty || qty < 1 || qty > 1000) { if (st) st.textContent = '¿Cuántos códigos? Pon un número entre 1 y 1000.'; return; }
    if (!pct || pct < 1 || pct > 100) { if (st) st.textContent = 'El descuento debe ser entre 1% y 100%.'; return; }
    if (!maxUses || maxUses < 1 || maxUses > 1000) { if (st) st.textContent = '¿Usos por código? Pon un número entre 1 y 1000.'; return; }
    dcGenBtn.disabled = true;
    if (st) st.textContent = 'Generando ' + qty + ' códigos…';
    try {
      const r = await api('/api/generate-discount-codes', { method: 'POST', body: JSON.stringify({ eventId, quantity: qty, discountPercent: pct, maxUses }) });
      if (st) st.textContent = 'Listo: ' + r.count + ' códigos nuevos con -' + pct + '% para este evento.' + (maxUses > 1 ? ' Cada código se puede usar ' + maxUses + ' veces (una por cuenta).' : '');
      loadDcList();
    } catch (e) { if (st) st.textContent = e.message; }
    dcGenBtn.disabled = false;
  };
  const dcOneBtn = $('#dcGenerateOne');
  if (dcOneBtn) dcOneBtn.onclick = async () => {
    const sel = $('#dcEvent');
    const st = $('#dcStatus');
    const eventId = sel ? Number(sel.value) : 0;
    if (!eventId) { if (st) st.textContent = 'Crea primero un evento de pago: los códigos solo sirven para eventos donde se cobra por foto.'; return; }
    const pct = Math.floor(Number(($('#dcPercent') || {}).value));
    const maxUses = Math.floor(Number(($('#dcMaxUses') || {}).value));
    if (!pct || pct < 1 || pct > 100) { if (st) st.textContent = 'El descuento debe ser entre 1% y 100%.'; return; }
    if (!maxUses || maxUses < 1 || maxUses > 1000) { if (st) st.textContent = '¿Usos por código? Pon un número entre 1 y 1000.'; return; }
    dcOneBtn.disabled = true;
    if (st) st.textContent = 'Generando un código…';
    try {
      const r = await api('/api/create-discount-code', { method: 'POST', body: JSON.stringify({ eventId, discountPercent: pct, maxUses, note: ($('#dcNote') || {}).value || '' }) });
      if (st) st.textContent = 'Listo: tu código es ' + r.code.code + ' (-' + pct + '%).' + (maxUses > 1 ? ' Se puede usar ' + maxUses + ' veces (una por cuenta).' : '');
      loadDcList();
    } catch (e) { if (st) st.textContent = e.message; }
    dcOneBtn.disabled = false;
  };
  const dcDlBtn = $('#dcDownload');
  if (dcDlBtn) dcDlBtn.onclick = async () => {
    const sel = $('#dcEvent');
    const st = $('#dcStatus');
    const eventId = sel ? Number(sel.value) : 0;
    if (!eventId) { if (st) st.textContent = 'Elige un evento primero.'; return; }
    try {
      const r = await api('/api/list-discount-codes', { method: 'POST', body: JSON.stringify({ eventId }) });
      const avail = (r.codes || []).filter(c => !c.used && c.active !== false && Number(c.uses || 0) < Number(c.maxUses || 1));
      if (!avail.length) { if (st) st.textContent = 'No hay códigos disponibles para descargar en este evento.'; return; }
      const evName = (sel.options[sel.selectedIndex] || {}).text || ('evento-' + eventId);
      const blob = new Blob([avail.map(c => c.code).join('\n') + '\n'], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'codigos-' + String(evName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      if (st) st.textContent = 'Lista descargada: ' + avail.length + ' código(s) disponible(s).';
    } catch (e) { if (st) st.textContent = e.message; }
  };
  // ---- Planes de fotógrafos (2026-11-24) ----
  // Reintentar si /api/plan-status falló al cargar el panel.
  const planRetryBtn = $('#planRetry');
  if (planRetryBtn) planRetryBtn.onclick = () => loadPhotographer();
  // Elegir un plan: Gratis baja luego luego; Lite/Pro crean el pago
  // pendiente CON su link de Clip, para pagar aquí mismo sin Orlan.
  document.querySelectorAll('[data-plan-select]').forEach(b => b.onclick = async () => {
    const plan = b.dataset.planSelect;
    b.disabled = true;
    try {
      const r = await api('/api/plan-select', { method: 'POST', body: JSON.stringify({ plan }) });
      const pp = (r && r.planPayment) || (r && r.id ? r : null);
      if (plan === 'gratis') alert('Listo: volviste al plan Gratis.');
      // El aviso de éxito SOLO si el pago trae link de verdad: sin link
      // no hay botón para pagar y el aviso mentiría (caso Sandy/Lite).
      else if (pp && pp.paymentUrl) alert('Tu pago del plan está listo: pica "Pagar" aquí mismo y paga con Clip; tu plan se activa solo cuando se confirma el pago.');
      else if (pp) alert('No se pudo generar el link de pago de Clip. Inténtalo de nuevo.');
      else alert('Plan actualizado.');
      loadPhotographer();
    } catch (e) { alert(e.message); b.disabled = false; }
  });
  // Comprar bloque extra (+1,000 fotos este mes, $99): crea el pago con
  // link de Clip; el botón de pago aparece en Pagos pendientes.
  const extraBtn = $('#extraBlockBuy');
  if (extraBtn) extraBtn.onclick = async () => {
    extraBtn.disabled = true;
    try {
      const r = await api('/api/extra-block-buy', { method: 'POST', body: '{}' });
      const pp = r && r.planPayment;
      if (pp && pp.paymentUrl) alert('Tu pago del bloque extra está listo: pica "Pagar" en Pagos pendientes y paga con Clip; tu tope sube +1,000 fotos al confirmarse.');
      else alert('No se pudo generar el link de pago de Clip. Inténtalo de nuevo.');
      loadPhotographer();
    } catch (e) { alert(e.message); extraBtn.disabled = false; }
  };
  // Pagar la mensualidad: abre el link de Clip en otra pestaña (el
  // link lo genera plan-select al elegir el plan, sin Orlan). Uno por
  // cada pago pendiente.
  document.querySelectorAll('[data-plan-payurl]').forEach(btn => { btn.onclick = () => window.open(btn.dataset.planPayurl, '_blank', 'noopener'); });
  // Verificar si un pago pendiente del plan ya se confirmó en Clip.
  // Uno por cada pago pendiente: el estado vive dentro de su tarjeta.
  document.querySelectorAll('[data-plan-verify]').forEach(btn => { btn.onclick = async () => {
    const id = Number(btn.dataset.planVerify);
    const st = btn.parentElement ? btn.parentElement.querySelector('.plan-verify-status') : null;
    btn.disabled = true;
    if (st) st.textContent = 'Verificando tu pago con Clip…';
    try {
      const r = await api('/api/plan-payment-status', { method: 'POST', body: JSON.stringify({ planPaymentId: id }) });
      if (r.status === 'completed') { alert(r.plan === 'extra' ? 'Pago confirmado: tu tope de este mes subió +1,000 fotos.' : 'Pago confirmado: tu plan se activó.'); loadPhotographer(); }
      else { if (st) st.textContent = 'Tu pago todavía no está confirmado. Si ya pagaste, espera unos minutos y vuelve a intentarlo.'; btn.disabled = false; }
    } catch (e) { if (st) st.textContent = e.message; btn.disabled = false; }
  }; });
  // Dueño: generar el link de Clip para un pago de plan pendiente.
  document.querySelectorAll('[data-plan-genlink]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    try {
      const r = await api('/api/plan-payment-create', { method: 'POST', body: JSON.stringify({ planPaymentId: Number(b.dataset.planGenlink) }) });
      const url = (r && (r.paymentUrl || (r.planPayment && r.planPayment.paymentUrl))) || '';
      if (url) {
        try { await navigator.clipboard.writeText(url); alert('Link de pago generado y copiado: ' + url); }
        catch (_) { alert('Link de pago: ' + url); }
      } else alert('Link generado.');
      loadPhotographer();
    } catch (e) { alert(e.message); b.disabled = false; }
  });
  // Dueño: marcar un pago de plan como pagado a mano (transferencia o
  // efectivo): activa el plan del fotógrafo por 30 días.
  document.querySelectorAll('[data-plan-markpaid]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Marcar este pago de plan como pagado? Se activa el plan del fotógrafo por 30 días.')) return;
    b.disabled = true;
    try { await api('/api/plan-payment-mark-paid', { method: 'POST', body: JSON.stringify({ planPaymentId: Number(b.dataset.planMarkpaid) }) }); alert('Pago de plan registrado y plan activado.'); loadPhotographer(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  // Dueño: marcar una cuota de venta en sitio como pagada a mano
  // (transferencia o efectivo): activa la venta en sitio en la carrera.
  document.querySelectorAll('[data-onsite-fee-markpaid]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Marcar esta cuota de venta en sitio como pagada? La venta en sitio se activa en esa carrera.')) return;
    b.disabled = true;
    try { await api('/api/onsite-fee-mark-paid', { method: 'POST', body: JSON.stringify({ feePaymentId: Number(b.dataset.onsiteFeeMarkpaid) }) }); alert('Cuota de venta en sitio registrada y venta activada.'); loadPhotographer(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  $('#evCreate').onclick = async () => {
    try { await api('/api/event-create', { method: 'POST', body: JSON.stringify({ name: $('#evName').value, sport: $('#evSport').value, eventDate: $('#evDate').value, location: $('#evPlace').value, isExclusive: !!($('#evExclusive') && $('#evExclusive').checked), isOfficial: !!($('#evOfficial') && $('#evOfficial').checked), isUpcoming: !!($('#evUpcoming') && $('#evUpcoming').checked) }) }); alert('Evento creado.'); loadPhotographer(); loadEvents(); } catch (e) { alert(e.message); }
  };
  const sgSendBtn = $('#sgSend');
  if (sgSendBtn) sgSendBtn.onclick = async () => {
    const name = $('#sgName').value.trim();
    if (!name) { $('#sgStatus').textContent = 'Ponle nombre al evento.'; return; }
    sgSendBtn.disabled = true;
    try {
      const r = await api('/api/suggest-event', { method: 'POST', body: JSON.stringify({ name, sport: $('#sgSport').value, eventDate: $('#sgDate').value, location: $('#sgPlace').value }) });
      alert(r.already ? 'Ese evento ya lo habías sugerido: sigue pendiente de revisión.' : 'Evento sugerido. OnlyClick lo revisa y te avisa si se crea el álbum oficial.');
      loadPhotographer();
    } catch (e) { $('#sgStatus').textContent = e.message; sgSendBtn.disabled = false; }
  };
  document.querySelectorAll('[data-quality-sent]').forEach(b => b.onclick = async () => { try { await api('/api/quality-request-sent', { method: 'POST', body: JSON.stringify({ requestId: Number(b.dataset.qualitySent) }) }); loadPhotographer(); } catch (e) { alert(e.message); } });
  document.querySelectorAll('[data-sug-approve]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Aprobar y crear el álbum oficial de este evento? Los fotógrafos ya podrán subir sus fotos ahí.')) return;
    b.disabled = true;
    try { await api('/api/review-event-suggestion', { method: 'POST', body: JSON.stringify({ suggestionId: Number(b.dataset.sugApprove), action: 'approve' }) }); alert('Álbum oficial creado.'); loadPhotographer(); loadEvents(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  document.querySelectorAll('[data-sug-reject]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Rechazar este evento sugerido? No se crea ningún álbum.')) return;
    b.disabled = true;
    try { await api('/api/review-event-suggestion', { method: 'POST', body: JSON.stringify({ suggestionId: Number(b.dataset.sugReject), action: 'reject' }) }); loadPhotographer(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  $('#displaySave').onclick = async () => {
    try { const r = await api('/api/set-display-name', { method: 'POST', body: JSON.stringify({ displayName: $('#displayName').value }) }); me.displayName = r.displayName || ''; const shown = me.displayName || (me.name || '').split(' ')[0]; $('#displayStatus').textContent = 'Nombre guardado: tus fotos dirán "Foto de ' + shown + '".'; } catch (e) { $('#displayStatus').textContent = e.message; }
  };
  $('#tipSave').onclick = async () => {
    try { const r = await api('/api/set-tip', { method: 'POST', body: JSON.stringify({ clabe: $('#tipClabe').value }) }); me.tipClabe = r.tipClabe || ''; $('#tipStatus').textContent = 'CLABE guardada.'; } catch (e) { $('#tipStatus').textContent = e.message; }
  };
  // CLABE para recibir los pagos de las ventas (la pone el fotógrafo).
  const paySaveBtn = $('#paySave');
  if (paySaveBtn) paySaveBtn.onclick = async () => {
    try { const r = await api('/api/set-payout-clabe', { method: 'POST', body: JSON.stringify({ clabe: $('#payClabe').value }) }); me.payoutClabe = r.payoutClabe || ''; $('#payStatus').textContent = 'CLABE guardada.'; } catch (e) { $('#payStatus').textContent = e.message; }
  };
  // Notificaciones push (solo el dueño, sección en Fotógrafos): el
  // botón pide el permiso y suscribe este teléfono; el de prueba manda
  // un push para comprobar que suena.
  const pushBtn = $('#pushEnableBtn');
  if (pushBtn) { pushBtn.onclick = () => togglePushNotifications(); refreshPushButton(); }
  const pushTestBtn = $('#pushTestBtn');
  if (pushTestBtn) pushTestBtn.onclick = sendPushTest;
  // Dueño: copiar la CLABE del fotógrafo para pagarle.
  document.querySelectorAll('[data-copyclabe]').forEach(b => b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.copyclabe); b.textContent = 'Copiado ✓'; setTimeout(() => { b.textContent = 'Copiar CLABE'; }, 2000); }
    catch (_) { alert('No se pudo copiar, cópiala a mano: ' + b.dataset.copyclabe); }
  });
  // Dueño: ya le mandó el dinero al fotógrafo — liquida su saldo.
  document.querySelectorAll('[data-pay]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.pay);
    const row = payouts && (payouts.photographers || []).find(p => p.photographerId === id);
    const amount = row ? fmtMxn(row.pendingBalance) : '';
    if (!confirm(`¿Ya le mandaste ${amount || 'el saldo pendiente'} a ${row ? row.name : 'este fotógrafo'}? Esto marca su saldo como pagado.`)) return;
    b.disabled = true;
    try { const r = await api('/api/payouts-mark-paid', { method: 'POST', body: JSON.stringify({ photographerId: id }) }); alert('Pago registrado: ' + fmtMxn(r.payout.amountMxn) + ' a ' + (r.payout.name || '') + ' (' + (r.downloadsSettled || 0) + ' venta(s)).'); loadPhotographer(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  // Dueño: aprobar o quitar la aprobación de un fotógrafo.
  document.querySelectorAll('[data-approve]').forEach(b => b.onclick = async () => {
    try { await api('/api/approve-photographer', { method: 'POST', body: JSON.stringify({ userId: Number(b.dataset.approve), approve: true }) }); alert('Fotógrafo aprobado. Ya puede crear eventos.'); loadPhotographer(); }
    catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-reject]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Quitarle la aprobación a este fotógrafo? Ya no podrá crear eventos ni subir fotos, pero sus eventos y ventas se quedan.')) return;
    try { await api('/api/approve-photographer', { method: 'POST', body: JSON.stringify({ userId: Number(b.dataset.reject), approve: false }) }); alert('Aprobación quitada.'); loadPhotographer(); }
    catch (e) { alert(e.message); }
  });
  // Dueño: aprobar / quitar aprobación a organizadores.
  document.querySelectorAll('[data-org-approve]').forEach(b => b.onclick = async () => {
    try { await api('/api/approve-organizer', { method: 'POST', body: JSON.stringify({ userId: Number(b.dataset.orgApprove), approve: true }) }); alert('Organizador aprobado. Ya puede crear carreras.'); loadPhotographer(); }
    catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-org-reject]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Quitarle la aprobación a este organizador? Ya no podrá crear carreras, pero sus carreras e inscripciones se quedan.')) return;
    try { await api('/api/approve-organizer', { method: 'POST', body: JSON.stringify({ userId: Number(b.dataset.orgReject), approve: false }) }); alert('Aprobación quitada.'); loadPhotographer(); }
    catch (e) { alert(e.message); }
  });
  // Dueño: guardar el WhatsApp de un organizador (para compartirle el
  // comprobante directo a su chat).
  document.querySelectorAll('[data-org-wa]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.orgWa);
    const input = document.getElementById('orgWa-' + id);
    const st = document.getElementById('orgWaStatus-' + id);
    const digits = String(input ? input.value : '').replace(/\D/g, '');
    if (digits.length !== 10) { if (st) st.textContent = 'El WhatsApp debe tener 10 dígitos.'; return; }
    try { await api('/api/set-organizer-whatsapp', { method: 'POST', body: JSON.stringify({ userId: id, whatsapp: digits }) }); if (st) st.textContent = 'WhatsApp guardado.'; loadPhotographer(); }
    catch (e) { if (st) st.textContent = e.message; }
  });
  document.querySelectorAll('[data-org-paydata]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.orgPaydata);
    const st = document.getElementById('orgPayStatus-' + id);
    const bank = (document.getElementById('orgBank-' + id).value || '').trim();
    const holder = (document.getElementById('orgHolder-' + id).value || '').trim();
    const clabe = (document.getElementById('orgClabe-' + id).value || '').replace(/[\s-]/g, '');
    if ((clabe || bank || holder) && !(clabe && bank && holder)) { if (st) st.textContent = 'Pon banco, titular y CLABE completos.'; return; }
    if (clabe && !/^\d{18}$/.test(clabe)) { if (st) st.textContent = 'La CLABE debe tener 18 dígitos.'; return; }
    try { await api('/api/set-organizer-payment', { method: 'POST', body: JSON.stringify({ userId: id, bank, holder, clabe }) }); if (st) st.textContent = 'Datos de pago guardados.'; loadPhotographer(); }
    catch (e) { if (st) st.textContent = e.message; }
  });
  // Dueño: marcar pagada una solicitud de pago de inscripciones.
  document.querySelectorAll('[data-org-pay]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Ya le transferiste a su CLABE? Esto marca el pago como pagado y le avisa al organizador.')) return;
    b.disabled = true;
    try { await api('/api/organizer-payout-mark-paid', { method: 'POST', body: JSON.stringify({ payoutId: Number(b.dataset.orgPay) }) }); alert('Pago marcado como pagado.'); loadPhotographer(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  // Dueño: revisar solicitudes de fotógrafos (aprobar genera el link).
  document.querySelectorAll('[data-app-approve]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Aprobar a este fotógrafo y generarle su link de invitación?')) return;
    b.disabled = true;
    try { await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: Number(b.dataset.appApprove), decision: 'approved' }) }); alert('Fotógrafo aprobado. El link de invitación está en su tarjeta: cópialo o mándaselo por WhatsApp.'); loadPhotographer(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  document.querySelectorAll('[data-app-reject]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Rechazar esta solicitud? El fotógrafo no podrá crear su cuenta con link.')) return;
    b.disabled = true;
    try { await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: Number(b.dataset.appReject), decision: 'rejected' }) }); loadPhotographer(); }
    catch (e) { alert(e.message); b.disabled = false; }
  });
  // Copiar el link de invitación de una solicitud aprobada.
  document.querySelectorAll('[data-copyinvite]').forEach(b => b.onclick = async () => {
    const a = apps.find(x => x.id === Number(b.dataset.copyinvite));
    if (!a) return;
    const url = location.origin + '/?invite=' + encodeURIComponent(a.inviteToken || '');
    try { await navigator.clipboard.writeText(url); b.textContent = 'Copiado ✓'; setTimeout(() => { b.textContent = 'Copiar link'; }, 2000); }
    catch (_) { alert('No se pudo copiar, cópialo a mano: ' + url); }
  });
  // Mandar el link de invitación por WhatsApp al solicitante.
  document.querySelectorAll('[data-app-wa]').forEach(b => b.onclick = () => {
    const a = apps.find(x => x.id === Number(b.dataset.appWa));
    if (!a) return;
    const digits = String(a.phone || '').replace(/\D/g, '');
    const waPhone = digits.length === 10 ? '52' + digits : digits;
    const url = location.origin + '/?invite=' + encodeURIComponent(a.inviteToken || '');
    const msg = `Hola ${a.name}, tu solicitud para ser fotógrafo de OnlyClick fue aprobada. Crea tu cuenta con este link: ${url}`;
    window.open('https://wa.me/' + waPhone + '?text=' + encodeURIComponent(msg), '_blank');
  });
  function renderCovPreview() { const ev = events.find(e => e.id === Number($('#covEvent').value)); $('#covPreview').innerHTML = ev && ev.coverPath ? `<img src="${coverImgUrl(ev.id, undefined, ev.coverPath)}&t=${Date.now()}" alt="" style="width:100%;max-height:180px;object-fit:cover;border-radius:8px">` : '<p class="muted">Este evento aún no tiene portada.</p>'; }
  $('#covEvent').onchange = renderCovPreview;
  renderCovPreview();
  $('#covBtn').onclick = async () => {
    const file = $('#covFile').files[0];
    if (!file) { alert('Elige una foto para la portada.'); return; }
    $('#covStatus').textContent = 'Subiendo portada…';
    try {
      const dataUrl = await new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(file); });
      const small = await downscale(dataUrl, 1600);
      await api('/api/event-cover', { method: 'POST', body: JSON.stringify({ eventId: Number($('#covEvent').value), dataBase64: small.split(',')[1], mimeType: 'image/jpeg' }) });
      $('#covStatus').textContent = 'Portada guardada.';
      loadPhotographer(); loadEvents();
    } catch (e) { $('#covStatus').textContent = e.message; }
  };
  // --- Lectura automática de dorsales ---
  // 1) Visión por IA (Gemini, gratis) en el servidor: lee el número como lo
  //    vería una persona. 2) Si no hay llave de IA o falla, OCR local mejorado
  //    en el teléfono. El número siempre queda editable antes de subir.
  let upRows = [];
  let ocrWorker = null;
  let ocrLibPromise = null;
  function loadTesseract() {
    if (typeof Tesseract !== 'undefined') return Promise.resolve();
    if (!ocrLibPromise) ocrLibPromise = new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
      sc.onload = () => resolve();
      sc.onerror = () => { ocrLibPromise = null; reject(new Error('No se pudo cargar el lector de dorsales. Revisa tu conexión e inténtalo de nuevo.')); };
      document.head.appendChild(sc);
    });
    return ocrLibPromise;
  }
  async function getOcrWorker() {
    if (ocrWorker) return ocrWorker;
    await loadTesseract();
    ocrWorker = await Tesseract.createWorker('eng');
    await ocrWorker.setParameters({ tessedit_char_whitelist: '0123456789' });
    return ocrWorker;
  }
  function downscale(dataUrl, maxW, quality) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, (maxW || 1200) / img.width);
        const c = document.createElement('canvas'); c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', quality || 0.85));
      };
      img.onerror = () => reject(new Error('formato no compatible con el navegador (¿HEIC o RAW?): expórtala a JPG y vuelve a intentarlo'));
      img.src = dataUrl;
    });
  }
  // Prepara la foto para el OCR: gris, más contraste y blanco/negro.
  function preprocess(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const maxW = 2000; const scale = Math.min(1, maxW / img.width);
        const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, w, h);
        const d = ctx.getImageData(0, 0, w, h); const px = d.data;
        for (let i = 0; i < px.length; i += 4) {
          const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
          const v = (g - 128) * 1.8 + 128 > 150 ? 255 : 0;
          px[i] = px[i + 1] = px[i + 2] = v;
        }
        ctx.putImageData(d, 0, 0);
        resolve(c.toDataURL('image/png'));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }
  // Elige el número más confiable: prefiere 2-4 dígitos; un solo dígito solo
  // si la confianza es muy alta (así un "90" no se convierte en "1").
  function pickBib(words) {
    const cands = [];
    for (const w of (words || [])) {
      const t = String(w.text || '').replace(/\D/g, '');
      const c = Number(w.confidence || 0);
      if (t.length >= 2 && t.length <= 4 && c >= 40) cands.push({ n: t, c });
      else if (t.length === 1 && c >= 85) cands.push({ n: t, c });
    }
    if (!cands.length) return '';
    const multi = cands.filter(x => x.n.length >= 2);
    const pool = multi.length ? multi : cands;
    pool.sort((a, b) => (b.c - a.c) || (b.n.length - a.n.length));
    return pool[0].n;
  }
  async function readBibWithOcr(worker, dataUrl) {
    const prepped = await preprocess(dataUrl);
    for (const psm of ['6', '11']) {
      await worker.setParameters({ tessedit_pageseg_mode: psm });
      const { data } = await worker.recognize(prepped);
      const got = pickBib(data.words);
      if (got) return got;
    }
    return '';
  }
  async function readBibAuto(dataUrl) {
    try {
      const small = await downscale(dataUrl, 1600);
      const r = await api('/api/read-bib', { method: 'POST', body: JSON.stringify({ dataBase64: small.split(',')[1], mimeType: 'image/jpeg' }) });
      if (r && r.ok) {
        const list = Array.isArray(r.bibs) ? r.bibs : (r.bib ? [r.bib] : []);
        const joined = list.join(', ');
        return { bib: joined, source: joined ? 'ia' : 'ia-none' };
      }
    } catch (_) { /* sin IA: cae al OCR local */ }
    try {
      const worker = await getOcrWorker();
      const got = await readBibWithOcr(worker, dataUrl);
      return { bib: got, source: got ? 'ocr' : 'none' };
    } catch (_) { return { bib: '', source: 'none' }; }
  }
  // --- Subida: formato, errores visibles, carpeta y arrastrar-soltar ---
  // HEIC/HEIF/RAW no se pueden decodificar en la mayoría de navegadores:
  // se marcan con el motivo en vez de intentar subirlos a ciegas.
  const UP_INCOMPATIBLE_EXT = ['heic', 'heif', 'hif', 'cr2', 'cr3', 'nef', 'arw', 'dng', 'orf', 'rw2', 'raf', 'sr2', 'pef', 'x3f', 'iiq', '3fr', 'fff', 'erf', 'kdc', 'dcr', 'mrw'];
  const UP_IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'].concat(UP_INCOMPATIBLE_EXT);
  const upExt = f => { const m = String((f && f.name) || '').toLowerCase().match(/\.([a-z0-9]+)$/); return m ? m[1] : ''; };
  function upFormatError(file) {
    const ext = upExt(file), type = String((file && file.type) || '').toLowerCase();
    if (UP_INCOMPATIBLE_EXT.includes(ext) || /heic|heif/.test(type) || /x-(canon|nikon|sony|adobe|fuji|olympus|panasonic)/.test(type))
      return 'formato no compatible (' + (ext ? ext.toUpperCase() : type) + '): expórtala a JPG y vuelve a intentarlo';
    return '';
  }
  const upIsPhoto = f => String((f && f.type) || '').startsWith('image/') || UP_IMAGE_EXT.includes(upExt(f));
  function upFriendlyError(e) {
    const msg = String((e && e.message) || e || '');
    if (/tope/i.test(msg)) return msg;
    if (/413|payload|too large|entity too large|10\s*mb|demasiado grande|pesa/i.test(msg)) return 'pesa más de 10 MB: expórtala a JPG más ligero y vuelve a intentarlo';
    if (/failed to fetch|network|load failed|conexi/i.test(msg)) return 'falló la conexión al subirla: revisa tu internet y reinténtala';
    return msg || 'error desconocido al subirla: reinténtala';
  }
  function renderUpList() {
    $('#upList').innerHTML = upRows.map((row, i) => `
      <div class="row" style="align-items:center">
        <span class="muted" style="flex:1;min-width:120px">${esc(row.file.name)}</span>
        <input id="upBib-${i}" inputmode="numeric" placeholder="Dorsal" value="${esc(row.bibs)}" style="max-width:130px">
        <span id="upState-${i}" class="${row.error ? 'error' : 'muted'}">${esc(row.error || row.status || '')}</span>
      </div>`).join('');
    document.querySelectorAll('#upList input[id^="upBib-"]').forEach(inp => inp.oninput = () => { upRows[Number(inp.id.split('-')[1])].bibs = inp.value; });
    updateUpRetryBtn();
  }
  function updateUpRetryBtn() {
    const b = document.getElementById('upRetryBtn'); if (!b) return;
    const fails = upRows.filter(r => r.failed && !r.uploaded).length;
    b.style.display = fails ? '' : 'none';
    b.textContent = 'Reintentar solo las que fallaron' + (fails ? ' (' + fails + ')' : '');
  }
  function setUpFiles(fileList) {
    const all = [...(fileList || [])];
    const photos = all.filter(upIsPhoto);
    const ignored = all.length - photos.length;
    upRows = photos.map(f => ({ file: f, bibs: '', status: '', error: upFormatError(f), failed: false, uploaded: false }));
    renderUpList();
    const bad = upRows.filter(r => r.error).length;
    $('#upStatus').textContent = photos.length
      ? photos.length + ' foto(s) listas para subir — al terminar, los dorsales se leen solos con IA.'
        + (ignored ? ' Se ignoraron ' + ignored + ' archivo(s) por no ser foto.' : '')
        + (bad ? ' Ojo: ' + bad + ' en formato no compatible (HEIC/RAW): expórtalas a JPG, están marcadas en la lista.' : '')
      : (ignored ? 'No se encontró ninguna foto: se ignoraron ' + ignored + ' archivo(s) por no ser foto.' : '');
  }
  $('#upFiles').onchange = () => setUpFiles($('#upFiles').files);
  $('#upFolder').onchange = () => setUpFiles($('#upFolder').files);
  // Arrastrar y soltar archivos o una carpeta completa sobre la zona.
  async function collectDroppedFiles(dt) {
    const items = [...((dt && dt.items) || [])];
    const entries = items.map(it => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
    if (!entries.length) return [...((dt && dt.files) || [])];
    const out = [];
    async function walk(entry) {
      if (entry.isFile) { await new Promise(res => entry.file(f => { out.push(f); res(); }, () => res())); }
      else if (entry.isDirectory) {
        const reader = entry.createReader();
        for (;;) {
          const batch = await new Promise(res => reader.readEntries(res, () => res([])));
          if (!batch.length) break;
          for (const child of batch) await walk(child);
        }
      }
    }
    for (const entry of entries) await walk(entry);
    return out;
  }
  const upDrop = $('#upDrop');
  if (upDrop) {
    upDrop.addEventListener('dragover', e => { e.preventDefault(); upDrop.style.background = 'rgba(212,175,55,.15)'; });
    upDrop.addEventListener('dragleave', () => { upDrop.style.background = ''; });
    upDrop.addEventListener('drop', async e => {
      e.preventDefault(); upDrop.style.background = '';
      setUpFiles(await collectDroppedFiles(e.dataTransfer));
    });
  }
  // Álbum exclusivo: el precio por foto no aplica (gratis). Al elegir un
  // álbum exclusivo, el precio se fija en 0 y el campo se deshabilita.
  $('#upEvent').onchange = () => {
    const ev = events.find(e => e.id === Number($('#upEvent').value));
    const excl = !!(ev && ev.isExclusive);
    $('#upPrice').disabled = excl;
    if (excl) { $('#upPrice').value = 0; $('#upStatus').textContent = 'Álbum exclusivo OnlyClick: las fotos son gratis.'; }
    else if (ev && ev.isOfficial && !ev.joined && ev.photographerId !== me.id) {
      if (!Number($('#upPrice').value)) $('#upPrice').value = 50;
      $('#upStatus').textContent = 'Álbum oficial OnlyClick: sube tus fotos a tu precio (mínimo $50). Al subir quedas participante de este álbum.';
    }
    else if ($('#upStatus').textContent.includes('Álbum exclusivo') || $('#upStatus').textContent.includes('Álbum oficial')) $('#upStatus').textContent = '';
  };
  $('#upEvent').onchange();
  // Sube las filas indicadas (todas las pendientes o solo las fallidas).
  // Cada fila guarda su error real y se muestra junto a su nombre; las ya
  // subidas no se vuelven a subir. Si algo falla NO se redibuja el panel,
  // para que la lista, los motivos y el botón de reintento sigan visibles.
  async function uploadUpRows(rows) {
    const eventId = Number($('#upEvent').value);
    if (!eventId) return alert('Primero crea un evento.');
    const upEv = events.find(e => e.id === eventId);
    // Álbum exclusivo: solo el dueño sube fotos (el servidor también lo
    // bloquea; esto es solo para avisar antes de subir).
    if (upEv && upEv.isExclusive && !me.isOwner) return alert('Este álbum es exclusivo OnlyClick: solo el dueño sube fotos.');
    const upBtn = $('#upBtn'), retryBtn = document.getElementById('upRetryBtn');
    upBtn.disabled = true; if (retryBtn) retryBtn.disabled = true;
    let n = 0, fails = 0;
    try {
      await runPool(rows, 3, async (row) => {
        const i = upRows.indexOf(row);
        const stateEl = () => document.getElementById('upState-' + i);
        try {
          const fmtErr = upFormatError(row.file);
          if (fmtErr) throw new Error(fmtErr);
          const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(new Error('no se pudo leer el archivo en tu equipo: reinténtala')); r.readAsDataURL(row.file); });
          // Se comprime a 1600px antes de subir: pesa mucho menos, sube más
          // rápido y ocupa menos espacio en Supabase. Además se genera una
          // miniatura de 400px (~30-50 KB) para que la galería cargue rápido;
          // si falla, la subida sigue igual y la galería usa la foto completa.
          // Si el navegador no decodifica (HEIC/RAW), downscale rechaza con
          // el motivo claro en vez de subir el original a ciegas.
          const small = await downscale(dataUrl, 1600);
          if (!small || !small.startsWith('data:image/jpeg')) throw new Error('formato no compatible: expórtala a JPG y vuelve a intentarlo');
          const b64 = small.split(',')[1];
          if (b64.length * 3 / 4 > 10 * 1024 * 1024) throw new Error('pesa más de 10 MB: expórtala a JPG más ligero y vuelve a intentarlo');
          // Metadatos de la foto para la vista ampliada (resolución y
          // tamaño): se guardan con la foto; si no se pueden leer, la
          // subida sigue igual y la vista ampliada los calcula después.
          let widthPx = null, heightPx = null;
          try { const dims = await imageSize(small); widthPx = dims.w; heightPx = dims.h; } catch (_) {}
          const sizeKb = Math.max(1, Math.round((b64.length * 3 / 4) / 1024));
          let thumbB64 = '';
          try {
            const thumb = await downscale(dataUrl, 400, 0.8);
            if (thumb && thumb.startsWith('data:image/jpeg') && thumb.length < small.length) thumbB64 = thumb.split(',')[1];
          } catch (_) {}
          const bibs = String(row.bibs || '').split(',').map(x => x.trim()).filter(Boolean);
          await api('/api/photo-upload', { method: 'POST', body: JSON.stringify({ eventId, filename: row.file.name, mimeType: 'image/jpeg', dataBase64: b64, thumbBase64: thumbB64, bibs, price: (upEv && upEv.isExclusive) ? 0 : Number($('#upPrice').value || 0), widthPx, heightPx, sizeKb }) });
          row.uploaded = true; row.failed = false; row.error = ''; row.status = '✓ subida';
          n++;
        } catch (e) {
          // Tope del plan (403): se guarda el mensaje para mostrarlo con
          // el botón "Ver mi plan" junto al resumen de errores.
          if (e && /tope/i.test(e.message || '')) pendingCapError = e.message;
          row.failed = true; row.error = upFriendlyError(e); row.status = '';
          fails++;
        }
        const st = stateEl();
        if (st) { st.textContent = row.error || row.status || ''; st.className = row.error ? 'error' : 'muted'; }
        $('#upStatus').textContent = 'Subiendo… ' + (n + fails) + '/' + rows.length + (fails ? ' · ' + fails + ' fallaron' : '');
      });
    } finally {
      upBtn.disabled = false; if (retryBtn) retryBtn.disabled = false;
    }
    const failedRows = rows.filter(r => r.failed && !r.uploaded);
    if (failedRows.length) {
      const detail = failedRows.slice(0, 20).map(r => r.file.name + ' — ' + r.error).join('; ')
        + (failedRows.length > 20 ? '; y ' + (failedRows.length - 20) + ' más (mira la lista)' : '');
      $('#upStatus').textContent = n + ' foto(s) subida(s). ' + failedRows.length + ' fallaron: ' + detail;
      if (pendingCapError) {
        const capMsg = pendingCapError; pendingCapError = '';
        $('#upStatus').textContent += ' ' + capMsg + ' ';
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'primary'; b.textContent = 'Ver mi plan';
        b.onclick = () => goPanelSection('plan');
        $('#upStatus').appendChild(b);
      }
      updateUpRetryBtn();
      const shortDetail = failedRows.slice(0, 3).map(r => r.file.name + ' — ' + r.error).join('; ')
        + (failedRows.length > 3 ? '; y ' + (failedRows.length - 3) + ' más' : '');
      alert(n + ' foto(s) subida(s). ' + failedRows.length + ' fallaron: ' + shortDetail + '. El motivo de cada una quedó en la lista; usa "Reintentar solo las que fallaron".');
    } else {
      alert(n + ' foto(s) subida(s).');
      loadPhotographer();
    }
    // Al terminar de subirse, los dorsales se leen solos con IA, en
    // segundo plano, y se guardan. No se espera: la lectura sigue sola.
    if (n) autoReadBibsAfterUpload(eventId);
    if (n) autoIndexFacesAfterUpload(eventId);
  }
  $('#upBtn').onclick = async () => {
    if (!upRows.length) setUpFiles($('#upFiles').files);
    const rows = upRows.filter(r => !r.uploaded);
    if (!rows.length) return alert(upRows.length ? 'Esas fotos ya se subieron. Elige fotos nuevas.' : 'Elige al menos una foto.');
    await uploadUpRows(rows);
  };
  const upRetryBtn = document.getElementById('upRetryBtn');
  if (upRetryBtn) upRetryBtn.onclick = async () => {
    const rows = upRows.filter(r => r.failed && !r.uploaded);
    if (!rows.length) return alert('No hay fotos fallidas por reintentar.');
    await uploadUpRows(rows);
  };
  document.querySelectorAll('[data-free]').forEach(b => b.onclick = async () => {
    const ev = events.find(e => e.id === Number(b.dataset.free));
    await api('/api/set-free-mode', { method: 'POST', body: JSON.stringify({ eventId: ev.id, freeMode: !ev.freeMode }) });
    loadPhotographer(); loadEvents();
  });
  // Ocultar/mostrar álbum (solo el dueño, solo sus álbumes): se actualiza
  // el panel y las listas sin recargar la página entera.
  document.querySelectorAll('[data-hide]').forEach(b => b.onclick = async () => {
    const ev = events.find(e => e.id === Number(b.dataset.hide));
    try { await api('/api/set-event-hidden', { method: 'POST', body: JSON.stringify({ eventId: ev.id, isHidden: !ev.isHidden }) }); loadPhotographer(); loadEvents(); } catch (e) { alert(e.message); }
  });
  // Marcar/quitar "Próximo evento" (solo el dueño, solo sus álbumes):
  // se actualiza el panel y las listas sin recargar la página entera.
  document.querySelectorAll('[data-upcoming]').forEach(b => b.onclick = async () => {
    const ev = events.find(e => e.id === Number(b.dataset.upcoming));
    try { await api('/api/set-event-upcoming', { method: 'POST', body: JSON.stringify({ eventId: ev.id, isUpcoming: !ev.isUpcoming }) }); loadPhotographer(); loadEvents(); } catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-saveprice]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.saveprice);
    const inp = document.querySelector(`[data-price="${id}"]`);
    if (!me.isOwner && Number(inp.value) < 50) return alert('El precio mínimo por foto es $50 MXN.');
    try { await api('/api/set-event-price', { method: 'POST', body: JSON.stringify({ eventId: id, priceMxn: Number(inp.value) }) }); alert('Precio guardado: $' + inp.value + ' MXN por foto.'); loadPhotographer(); } catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-savemyprice]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.savemyprice);
    const inp = document.querySelector(`[data-myprice="${id}"]`);
    if (!me.isOwner && Number(inp.value) < 50) return alert('El precio mínimo por foto es $50 MXN.');
    try { await api('/api/set-my-event-price', { method: 'POST', body: JSON.stringify({ eventId: id, priceMxn: Number(inp.value) }) }); alert('Tu precio en este evento: $' + inp.value + ' MXN por foto.'); loadPhotographer(); } catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-pkgprice]').forEach(inp => inp.oninput = () => {
    const calc = document.querySelector(`[data-pkgcalc="${inp.dataset.pkgprice}"]`);
    if (calc) calc.textContent = pkgCalcText(inp.value === '' ? null : Number(inp.value));
  });
  document.querySelectorAll('[data-savepkgprice]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.savepkgprice);
    const inp = document.querySelector(`[data-pkgprice="${id}"]`);
    const raw = inp ? String(inp.value).trim() : '';
    const price = raw === '' ? null : Number(raw);
    if (price != null && (!Number.isFinite(price) || price < 1 || price > 5000)) return alert('El precio del paquete debe ser entre $1 y $5,000 MXN, o vacío para no ofrecer paquete.');
    if (!me.isOwner && price != null && price < 50) return alert('El precio mínimo del paquete es $50 MXN.');
    try {
      const r = await api('/api/set-package-price', { method: 'POST', body: JSON.stringify({ eventId: id, packagePriceMxn: price }) });
      alert(r.packagePriceMxn != null ? 'Paquete guardado: $' + r.packagePriceMxn + ' MXN por todas las fotos de una persona (desde 3 fotos).' : 'Paquete quitado: ya no se ofrece paquete de tus fotos en este evento.');
      loadPhotographer();
    } catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-leave]').forEach(b => b.onclick = async () => {
    const id = Number(b.dataset.leave);
    if (!confirm('¿Salir de este evento? Ya no podrás subir fotos ahí.')) return;
    try { await api('/api/leave-event', { method: 'POST', body: JSON.stringify({ eventId: id }) }); alert('Saliste del evento.'); loadPhotographer(); } catch (e) { alert(e.message); }
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    const ev = events.find(e => e.id === Number(b.dataset.del));
    if (!confirm(`¿Borrar el evento "${ev.name}" con sus ${ev.photoCount || 0} foto(s)? Se libera el espacio, pero no se puede deshacer.`)) return;
    try { const r = await api('/api/event-delete', { method: 'POST', body: JSON.stringify({ eventId: ev.id }) }); alert('Evento borrado. Se eliminaron ' + (r.photos || 0) + ' foto(s).'); loadPhotographer(); loadEvents(); } catch (e) { alert(e.message); }
  });
  // Compartir álbum (desde el panel del fotógrafo): abre el menú de
  // compartir del teléfono con el link del álbum y el texto del evento.
  document.querySelectorAll('[data-share]').forEach(b => b.onclick = () => {
    const ev = events.find(e => e.id === Number(b.dataset.share));
    if (ev) shareEvent(ev);
  });
  document.querySelectorAll('[data-rev]').forEach(b => b.onclick = async () => {
    const ev = events.find(e => e.id === Number(b.dataset.rev));
    const box = $('#revList');
    box.innerHTML = '<p class="muted">Cargando fotos…</p>';
    try {
      const r = await api('/api/event-get?eventId=' + ev.id);
      // Filtro por dorsal + "Mostrar más": la lista solo mostraba las
      // primeras 100 fotos y no había forma de llegar a las demás (ni de
      // buscar una en concreto). El filtro esconde las filas cuyo dorsal
      // no contiene lo escrito; "Mostrar más" carga las siguientes 100
      // filas sin perder el filtro ni lo ya editado. El lote sigue
      // procesando TODAS las fotos como antes.
      const revTotal = r.photos.length;
      let revShown = Math.min(100, revTotal);
      const revRowHtml = p => `
        <div class="row" style="align-items:center">
          <img src="${photoImgUrl(p.id, true)}" loading="lazy" decoding="async" alt="" style="width:64px;height:64px;object-fit:cover;border-radius:8px">
          <input id="revBib-${p.id}" type="search" inputmode="numeric" autocomplete="one-time-code" placeholder="Dorsal" value="${esc((p.bibs || []).join(', '))}" style="max-width:130px">
          <button data-reread="${p.id}">Releer con IA</button>
          <button data-savebib="${p.id}">Guardar</button>
          <span id="revState-${p.id}" class="muted"></span>
        </div>`;
      const updateRevCount = visible => {
        const el = document.getElementById('revCount'); if (!el) return;
        const q = (document.getElementById('revFilter').value || '').trim();
        el.textContent = q ? 'Filtro "' + q + '": ' + visible + ' foto(s) de ' + revTotal + '.' : 'Mostrando ' + revShown + ' de ' + revTotal + ' fotos' + (revTotal > 100 ? ' — el lote procesa todas.' : '.');
      };
      const applyRevFilter = () => {
        const q = (document.getElementById('revFilter').value || '').trim().toLowerCase();
        let visible = 0;
        box.querySelectorAll('#revRows .row').forEach(row => {
          const inp = row.querySelector('input[id^="revBib-"]');
          const show = !q || (inp ? inp.value : '').toLowerCase().includes(q);
          row.style.display = show ? '' : 'none';
          if (show) visible++;
        });
        updateRevCount(visible);
      };
      const bindRevButtons = scope => {
        scope.querySelectorAll('[data-reread]').forEach(rb => rb.onclick = async () => {
          const id = Number(rb.dataset.reread);
          const st = document.getElementById('revState-' + id); if (st) st.textContent = 'Leyendo…';
          try {
            const r2 = await api('/api/read-bib', { method: 'POST', body: JSON.stringify({ photoId: id }) });
            const list = Array.isArray(r2.bibs) ? r2.bibs : (r2.bib ? [r2.bib] : []);
            if (r2.ok && list.length) { document.getElementById('revBib-' + id).value = list.join(', '); if (st) st.textContent = '✓ IA'; }
            else if (r2.ok) { if (st) st.textContent = 'La IA no vio dorsal claro'; }
            else if (r2.reason === 'no-key') { if (st) st.textContent = 'Sin llave de IA todavía'; }
            else if (st) st.textContent = 'La IA falló' + (r2.status ? ' (error ' + r2.status + ')' : '') + (r2.detail ? ': ' + r2.detail : '');
          } catch (e) { if (st) st.textContent = e.message || 'No se pudo releer'; }
        });
        scope.querySelectorAll('[data-savebib]').forEach(sb => sb.onclick = async () => {
          const id = Number(sb.dataset.savebib);
          const bibs = document.getElementById('revBib-' + id).value.split(',').map(s => s.trim()).filter(Boolean);
          await api('/api/photo-update', { method: 'POST', body: JSON.stringify({ photoId: id, bibs }) });
          const st = document.getElementById('revState-' + id); if (st) st.textContent = '✓ guardado';
        });
      };
      box.innerHTML = '<h4>' + esc(r.event.name) + ' — ' + r.photos.length + ' foto(s)</h4><button id="batchRead" class="primary">Leer dorsales en lote (IA)</button> <span id="batchStatus" class="muted"></span>' + (me && me.isOwner ? ' <button id="backfillThumbs" class="secondary">Generar miniaturas</button> <span id="backfillStatus" class="muted"></span>' : '') + '<p style="margin:10px 0 4px"><input id="revFilter" type="search" placeholder="Buscar dorsal…" autocomplete="off" style="max-width:200px"> <span id="revCount" class="muted"></span></p><div id="revRows">' + r.photos.slice(0, revShown).map(revRowHtml).join('') + '</div>' + (revTotal > 100 ? '<button id="revMore" class="secondary">Mostrar más</button>' : '');
      // Lote: lee con IA solo las fotos sin dorsal, de 3 en 3, y guarda cada
      // una en cuanto queda. Si se cierra la página, lo ya guardado queda y
      // al darle otra vez continúa con las que faltan.
      const batchBtn = document.getElementById('batchRead');
      if (batchBtn) batchBtn.onclick = async () => {
        if (!(r.photos || []).some(p => !(p.bibs || []).length)) { document.getElementById('batchStatus').textContent = 'Todas las fotos ya tienen dorsal.'; return; }
        batchBtn.disabled = true;
        const bStatus = (done, total, ok, none, err) => { const el = document.getElementById('batchStatus'); if (el) el.textContent = 'Leyendo… ' + done + '/' + total + ' · ✓ ' + ok + ' · sin dorsal ' + none + ' · errores ' + err; };
        const res = await batchReadBibs(r.photos, bStatus, (p, st2, list, errText) => {
          const st = document.getElementById('revState-' + p.id);
          if (st2 === 'ok') {
            const inp = document.getElementById('revBib-' + p.id); if (inp) inp.value = list.join(', ');
            if (st) st.textContent = '✓ IA';
          } else if (st2 === 'none') { if (st) st.textContent = 'Sin dorsal claro'; }
          else { if (st) st.textContent = errText; }
        });
        batchBtn.disabled = false;
        const el = document.getElementById('batchStatus'); if (el) el.textContent = 'Terminado: ' + res.ok + ' con dorsal, ' + res.none + ' sin dorsal claro, ' + res.err + ' con error. Si quedaron con error, dale otra vez al botón.';
      };
      // Generar miniaturas (solo el dueño): las fotos viejas no tienen
      // miniatura y la galería baja la foto completa (~300 KB) por cada
      // vista — eso se comió la cuota de Supabase. El botón llama al
      // endpoint en lotes de 6 hasta terminar; si se cierra la página, lo
      // ya guardado queda y al darle otra vez continúa con las que faltan.
      // La foto original no se toca: solo se crea la copia chiquita.
      const bfBtn = document.getElementById('backfillThumbs');
      if (bfBtn) bfBtn.onclick = async () => {
        bfBtn.disabled = true;
        const bfStatus = document.getElementById('backfillStatus');
        let cursor = 0, done = 0, created = 0, fails = 0, total = 0;
        try {
          for (;;) {
            const r = await api('/api/backfill-thumbs', { method: 'POST', body: JSON.stringify({ eventId: ev.id, limit: 6, cursor }) });
            created += r.created || 0; fails += (r.failed || []).length; done += r.processed || 0; total = done + (r.remaining || 0);
            if (bfStatus) bfStatus.textContent = 'Generando miniaturas… ' + done + '/' + total + (fails ? ' · ' + fails + ' fallaron' : '');
            if (r.done || !r.nextCursor) break;
            cursor = r.nextCursor;
          }
          if (bfStatus) bfStatus.textContent = 'Listo: ' + created + ' miniatura(s) generada(s)' + (fails ? ' · ' + fails + ' fallaron' : '') + '. La galería ya carga fotos chiquitas.';
        } catch (e) {
          if (bfStatus) bfStatus.textContent = 'Error: ' + (e && e.message ? e.message : 'no se pudieron generar las miniaturas');
        } finally { bfBtn.disabled = false; }
      };
      const revRowsEl = document.getElementById('revRows');
      bindRevButtons(revRowsEl);
      document.getElementById('revFilter').oninput = applyRevFilter;
      applyRevFilter();
      const revMoreBtn = document.getElementById('revMore');
      if (revMoreBtn) revMoreBtn.onclick = () => {
        const next = Math.min(revShown + 100, revTotal);
        const tmp = document.createElement('div');
        tmp.innerHTML = r.photos.slice(revShown, next).map(revRowHtml).join('');
        bindRevButtons(tmp);
        while (tmp.firstChild) revRowsEl.appendChild(tmp.firstChild);
        revShown = next;
        if (revShown >= revTotal) revMoreBtn.remove();
        applyRevFilter();
      };
    } catch (e) { box.innerHTML = '<p class="muted">' + esc(e.message) + '</p>'; }
  });
  // Lista y paginación: se aplican después de cada render del panel.
  // El panel siempre abre en la lista, salvo que el usuario ya hubiera
  // abierto una sección (antes de cargar, o mientras cargaba): ahí se
  // queda donde estaba.
  if ((panelWasOpen || panelOpenedWhileLoading) && document.querySelector(`#photoPanel [data-tabpanel="${panelTab}"]`)) showPanelTab(panelTab); else showPanelHome();
  applyPanelPagination();
  // Si la última subida pegó en el tope del plan, el mensaje + botón
  // "Ver mi plan" se dibujan aquí (la subida redibuja el panel).
  if (pendingCapError) showUploadCapError();
  // Cronometraje QR (solo el dueño, sección en Gestión): si el panel
  // se redibuja con un evento abierto, se vuelve a abrir ahí.
  loadTiming();
}

// ---- Consulta pública de tiempos (?tiempos=1, 2026-12-11) ----
// Sin cuenta: el corredor elige la carrera (solo salen las que el
// dueño encendió), mete su dorsal y ve su tarjeta. El QR grande de
// la meta apunta a onlyclick.com.mx/?tiempos=1; con &evento=<id> la
// carrera ya viene elegida.
let publicTimingEvents = [];
async function loadPublicTiming() {
  const sel = $('#ptEvent');
  const box = $('#ptResult');
  if (!sel) return;
  try {
    const data = await api('/api/timing-public-events');
    publicTimingEvents = data.events || [];
    if (!publicTimingEvents.length) {
      sel.innerHTML = '<option value="">Todavía no hay carreras en consulta</option>';
      if (box) box.innerHTML = '<p class="muted">Todavía no hay ninguna carrera con la consulta de tiempos encendida. Vuelve a intentarlo cuando termine tu carrera.</p>';
      return;
    }
    sel.innerHTML = publicTimingEvents.map(ev => '<option value="' + Number(ev.id) + '">' + esc(ev.name) + (ev.eventDate ? ' · ' + esc(ev.eventDate) : '') + '</option>').join('');
    const wanted = Number(new URLSearchParams(location.search).get('evento'));
    if (wanted && publicTimingEvents.some(ev => Number(ev.id) === wanted)) sel.value = String(wanted);
  } catch (e) {
    if (box) box.innerHTML = '<p class="error">No se pudieron cargar las carreras. Revisa tu conexión e inténtalo otra vez.</p>';
  }
}
function publicTimingCardHtml(d) {
  if (!d || !d.found) return '<p class="error" style="font-size:17px">' + esc((d && d.message) || 'No encontramos ese dorsal en esta carrera.') + '</p>';
  const head = '<h3 style="margin:0 0 4px;font-size:24px">' + esc(d.name) + '</h3>'
    + '<p class="muted" style="margin:0 0 12px">Dorsal ' + Number(d.bib) + (d.category ? ' · Categoría ' + esc(d.category) : '') + (d.branch ? ' · ' + esc(d.branch) : '') + '</p>';
  if (!d.hasTime) return head + '<p style="font-size:17px">⏳ ' + esc(d.message || 'Todavía no hay tiempo registrado para este dorsal.') + '</p>';
  const catLine = d.generalWinner
    ? '🏆 <strong>General ' + esc(String(d.branch || '').toLowerCase()) + ' ' + Number(d.genderPosition) + '</strong> (entre los 3 primeros de tu rama)'
    : (d.categoryGenderPosition != null ? 'Lugar en tu categoría y rama: <strong>' + Number(d.categoryGenderPosition) + '</strong>' : (d.categoryPosition != null ? 'Lugar en tu categoría: <strong>' + Number(d.categoryPosition) + '</strong>' : ''));
  return head
    + '<p style="font-size:44px;font-weight:800;margin:6px 0">' + esc(d.finishTime) + '</p>'
    + '<p style="font-size:18px;margin:4px 0">Lugar general: <strong>' + Number(d.position) + '</strong></p>'
    + (catLine ? '<p style="font-size:18px;margin:4px 0">' + catLine + '</p>' : '')
    + (d.shirt ? '<p style="font-size:18px;margin:4px 0">👕 ¡Te tocó camiseta! (primeros 100 en cruzar)</p>' : '')
    + '<p class="muted" style="margin-top:12px">' + esc(d.event ? d.event.name : '') + (d.event && d.event.state === 'En curso' ? ' · carrera en curso, tu lugar ya no cambia' : '') + '</p>'
    + '<canvas id="ptCertCanvas" width="1200" height="850" style="width:100%;max-width:600px;border-radius:8px;margin-top:12px"></canvas>'
    + '<p><button type="button" class="primary" onclick="downloadPublicCertificate(' + Number(d.bib) + ')">Descargar certificado (PNG)</button></p>';
}
function downloadPublicCertificate(bib) {
  const canvas = document.getElementById('ptCertCanvas');
  if (!canvas) return;
  canvas.toBlob(blob => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'certificado-dorsal-' + Number(bib) + '.png';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, 'image/png');
}
async function searchPublicTiming() {
  const sel = $('#ptEvent');
  const bibInput = $('#ptBib');
  const box = $('#ptResult');
  const eventId = sel ? Number(sel.value) : 0;
  const bib = bibInput ? Number(bibInput.value) : 0;
  if (!eventId) { if (box) box.innerHTML = '<p class="error">Primero elige tu carrera.</p>'; return; }
  if (!Number.isInteger(bib) || bib < 1) { if (box) box.innerHTML = '<p class="error">Escribe tu número de dorsal.</p>'; return; }
  if (box) box.innerHTML = '<p class="muted">Buscando tu tiempo…</p>';
  try {
    const data = await api('/api/timing-public-result?eventId=' + eventId + '&bib=' + bib);
    if (box) box.innerHTML = publicTimingCardHtml(data);
    const canvas = document.getElementById('ptCertCanvas');
    if (canvas && data && data.hasTime) drawCertificate(canvas, { fullName: data.name, raceName: data.event ? data.event.name : '', distanceLabel: data.event && data.event.distance ? data.event.distance : '', category: data.category || '', finishTime: data.finishTime, position: data.categoryGenderPosition != null ? data.categoryGenderPosition : data.position, positionScope: data.categoryGenderPosition != null ? 'category' : '', raceLocation: data.event ? (data.event.location || '') : '', raceDate: data.event ? (data.event.eventDate || '') : '' });
  } catch (e) {
    if (box) box.innerHTML = '<p class="error">' + esc(e.message || 'No se pudo consultar. Inténtalo otra vez.') + '</p>';
  }
}

// Separación real en carreras (Orlan 2026-12-11): "Mis
// inscripciones" muestra SOLO las inscripciones del atleta y "Mis
// carreras" SOLO el panel del organizador/dueño; "Mi cuenta" muestra
// nombre/datos, notificaciones, cerrar sesión y lo legal, sin la
// lista duplicada. En la principal no toca nada.
function applyAccountSection() {
  if (isStoreHost()) { ['view-photographer', 'view-organizer'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; }); return; }
  const legal = [document.getElementById('legalSec'), document.getElementById('legalList')];
  if (!isCarrerasHost() || !me) { legal.forEach(el => { if (el) el.style.display = ''; }); return; }
  const panel = accountSection === 'panel';
  const org = me.role === 'organizer' || me.isOwner;
  const show = (id, on) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
  show('profileCard', !panel);
  show('pushAcctCard', !panel);
  show('rewardsBtn', false);
  show('myRegsCard', panel && !org);
  show('view-organizer', panel && org);
  show('view-photographer', false);
  legal.forEach(el => { if (el) el.style.display = panel ? 'none' : ''; });
}

function showView(v, section) {
  // Un estado viejo del historial (versión anterior) puede traer una vista
  // que ya no existe ('search', 'photographer'): caer al inicio.
  if (!['home', 'events', 'calendar', 'myphotos', 'account', 'cart', 'notifications', 'rewards', 'race', 'tiempos'].includes(v)) v = 'home';
  // Notificaciones es para cualquier usuario con sesión (atletas
  // incluidos); sin sesión, caer al inicio.
  if (v === 'notifications' && !me) v = 'home';
  // Recompensas también necesita sesión.
  if (v === 'rewards' && !me) v = 'home';
  // En carreras las vistas de fotos NO existen (2026-12-12): cualquier
  // camino que pida inicio/eventos/mis fotos/carrito (historial viejo,
  // link profundo de fotos, fallback) cae al calendario. El hero de
  // fotos jamás se renderiza en el subdominio.
  if (isCarrerasHost() && ['home', 'events', 'myphotos', 'cart'].includes(v)) v = 'calendar';
  ['home', 'events', 'calendar', 'myphotos', 'account', 'cart', 'notifications', 'rewards', 'race', 'tiempos'].forEach(x => {
    const el = $('#view-' + x);
    if (el) el.classList.toggle('hidden', x !== v);
  });
  const prevSection = accountSection;
  if (v === 'account' && (section === 'panel' || section === 'cuenta')) accountSection = section;
  document.querySelectorAll('button[data-view]').forEach(b => b.classList.toggle('active',
    b.dataset.view === v && !(isCarrerasHost() && v === 'account' && b.dataset.accountSection && b.dataset.accountSection !== accountSection)));
  if (v !== currentView || (v === 'account' && accountSection !== prevSection)) {
    currentView = v; lastBackAtHome = 0;
    pushNav({ view: v, section: v === 'account' ? accountSection : undefined });
  }
  // Ir a Inicio siempre deja arriba del todo, como volver a entrar a
  // la página: el scroll se quedaba donde estaba y se caía a media
  // página, en la sección de organizadores (Orlan 2026-11-18).
  if (v === 'home' && window.scrollTo) window.scrollTo(0, 0);
  if (v === 'home') loadHome();
  if (v === 'events') loadEvents();
  if (v === 'calendar') loadCalendar();
  if (v === 'myphotos') loadMyPhotos();
  if (v === 'cart') renderCartView();
  if (v === 'notifications') loadNotifications();
  if (v === 'rewards') loadRewards();
  if (v === 'account') applyAccountSection();
  // En carreras solo se carga lo de la sección abierta; en la
  // principal todo como antes.
  const panel = !isCarrerasHost() || accountSection === 'panel';
  if (v === 'account' && me && me.role === 'photographer' && !isCarrerasHost() && !isStoreHost()) loadPhotographer();
  if (v === 'account' && me && me.role === 'organizer' && panel && !isStoreHost()) loadOrganizer(false, '#orgPanel');
  if (v === 'account' && me && me.isOwner && isCarrerasHost() && me.role !== 'organizer' && panel) loadOwnerCarreras();
  if (v === 'account' && me && (!isCarrerasHost() || (panel && me.role !== 'organizer' && !me.isOwner))) loadMyRegistrations();
  if (v === 'tiempos') loadPublicTiming();
}

// ---- Notificaciones: avisos del dueño a los fotógrafos, noticias para
// los atletas y avisos de caducidad para TODOS (atletas incluidos) ----
// El botón se ve para cualquier usuario con sesión (antes solo
// fotógrafos: los atletas no tenían cómo enterarse de que sus fotos
// iban a desaparecer).
function updateNotificationsNav() {
  const show = !!me;
  document.querySelectorAll('button[data-view="notifications"]').forEach(b => { b.style.display = show ? '' : 'none'; });
}
function updateNotifBadge(n) {
  ['notifCountTop', 'notifCountBottom'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = String(n || 0);
    el.classList.toggle('hidden', !n);
  });
}
// Conteo de no leídos al entrar con sesión (avisos + caducidades). Si
// el endpoint falla, no se rompe nada: el badge queda oculto.
async function refreshNotifBadge() {
  if (!me) { updateNotifBadge(0); return; }
  try { const r = await api('/api/list-announcements'); updateNotifBadge(r.unreadCount || 0); }
  catch (_) { updateNotifBadge(0); }
}
// Revisión de Recompensas una vez por sesión (atletas y fotógrafos
// con sesión): si el atleta es de los primeros 100, le asegura su
// cupón de agradecimiento y su aviso de campanita aunque nunca abra
// Recompensas; si es fotógrafo, le otorga las ventas sin comisión que
// ya se ganó. Fire-and-forget: no frena la carga ni muestra nada;
// si falla, no pasa nada. Al terminar refresca el numerito de la
// campanita por si llegó un aviso nuevo.
let rewardsCheckDone = false;
function checkRewardsOnce() {
  if (rewardsCheckDone || !me || (me.role !== 'athlete' && me.role !== 'photographer')) return;
  rewardsCheckDone = true;
  api('/api/rewards-check').then(() => refreshNotifBadge()).catch(() => {});
}
async function loadNotifications() {
  const list = $('#notifList'), status = $('#notifStatus'), form = $('#notifForm');
  if (form) form.style.display = (me && me.isOwner && !isStoreHost()) ? '' : 'none';
  wireNotifPushNudge();
  try {
    const r = await api('/api/list-announcements');
    const items = r.announcements || [];
    // Avisos de caducidad primero (atletas y fotógrafos): álbumes que
    // desaparecen en 15 días o menos.
    const warn = (r.expiring || []).map(w => `<div class="card"><strong>El álbum ${esc(w.eventName)} desaparecerá en ${w.daysLeft} día${w.daysLeft === 1 ? '' : 's'}.</strong><p>Descarga tus fotos antes de que se borre.</p></div>`).join('');
    list.innerHTML = (warn + (items.length
      ? items.map(x => `<div class="card"><strong>${esc(x.title)}</strong><p>${esc(x.body).replace(/\n/g, '<br>')}</p><p class="muted">${esc(String(x.createdAt || '').slice(0, 10))}${(me && me.isOwner) ? ' · ' + esc(audienceLabel(x.audience)) : ''}</p></div>`).join('')
      : '')).trim() || '<p>No hay avisos todavía.</p>';
    if (status) status.textContent = '';
    // Al abrirlas ya se vieron: marcar leídas y limpiar el numerito.
    api('/api/mark-announcements-read', { method: 'POST', body: JSON.stringify({}) }).then(() => updateNotifBadge(0)).catch(() => {});
  } catch (e) {
    list.innerHTML = '';
    if (status) status.textContent = 'No se pudieron cargar los avisos. Intenta de nuevo.';
  }
}
// Etiqueta del público de una noticia (solo la ve el dueño en su lista).
function audienceLabel(aud) {
  if (aud === 'athletes') return 'Para atletas';
  if (aud === 'photographers') return 'Para fotógrafos';
  if (aud === 'organizers') return 'Para organizadores';
  if (aud === 'all') return 'Para todos';
  return 'Para fotógrafos';
}

// ---- Notificaciones push web (2026-11-30; desde 2026-12-07 también
// para atletas y fotógrafos, no solo el dueño) ----
// El permiso se pide SOLO al picar el botón de activar: los
// navegadores castigan el auto-prompt al cargar. Si el navegador no
// soporta push, el botón simplemente explica que no se puede en ese
// teléfono. La suscripción de ESTE navegador se re-sincroniza con el
// servidor en cada arranque con sesión (idempotente: el mismo
// endpoint no se duplica en el servidor).
function pushSupported() {
  return ('Notification' in window) && ('serviceWorker' in navigator) && ('PushManager' in window);
}
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
async function syncPushSubscription() {
  try {
    if (!me || !pushSupported()) return;
    if (Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return;
    await api('/api/push-subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
  } catch (_) { /* la suscripción es opcional: la app sigue igual */ }
}
// Estado del botón de push: activado (este teléfono ya está
// suscrito), desactivado, o no soportado en este navegador. Sin
// argumentos usa el botón del panel del dueño; los botones de Mi
// cuenta y de Notificaciones pasan sus propios ids y su texto (el de
// prueba solo existe en el panel del dueño: testBtnId null = no hay).
const PUSH_ON_TEXT_ATHLETE = 'Activadas en este teléfono: te suena cuando lleguen tus fotos o te llegue un mensaje de OnlyClick.';
async function refreshPushButton(btnId, statusId, testBtnId, onText) {
  const btn = $(btnId || '#pushEnableBtn'), st = $(statusId || '#pushStatus'), testBtn = testBtnId === undefined ? $('#pushTestBtn') : (testBtnId ? $(testBtnId) : null);
  if (!btn) return;
  if (!pushSupported()) {
    btn.disabled = true;
    btn.textContent = 'Este navegador no soporta notificaciones';
    if (st) st.textContent = 'En este teléfono o navegador no se pueden activar. Prueba en Chrome de Android.';
    if (testBtn) testBtn.disabled = true;
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      btn.textContent = 'Desactivar notificaciones en este teléfono';
      btn.dataset.pushOn = '1';
      if (st) st.textContent = onText || 'Activadas en este teléfono: te suena cuando haya un fotógrafo nuevo, una venta o un pago pendiente.';
      if (testBtn) testBtn.disabled = false;
    } else {
      btn.textContent = 'Activar notificaciones en este teléfono';
      delete btn.dataset.pushOn;
      if (st) st.textContent = Notification.permission === 'denied' ? 'Las bloqueaste en el navegador: actívalas en los ajustes del sitio para poder usarlas.' : 'Te va a pedir permiso el navegador; solo se activa en este teléfono.';
      if (testBtn) testBtn.disabled = true;
    }
  } catch (_) {
    if (st) st.textContent = 'No se pudo revisar el estado de las notificaciones.';
  }
}
async function togglePushNotifications(btnId, statusId, testBtnId, onText) {
  const btn = $(btnId || '#pushEnableBtn'), st = $(statusId || '#pushStatus');
  if (!btn || !pushSupported()) return;
  btn.disabled = true;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      // Desactivar: borra la suscripción del navegador y del servidor.
      try { await api('/api/push-unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }); } catch (_) {}
      await sub.unsubscribe();
      if (st) st.textContent = 'Desactivadas en este teléfono.';
    } else {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        if (st) st.textContent = 'Sin tu permiso no se pueden activar. Si las bloqueaste, actívalas en los ajustes del sitio.';
        return;
      }
      const newSub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) });
      await api('/api/push-subscribe', { method: 'POST', body: JSON.stringify({ subscription: newSub.toJSON() }) });
      if (st) st.textContent = 'Activadas en este teléfono. Te va a sonar cuando pase algo en la plataforma.';
    }
  } catch (e) {
    if (st) st.textContent = 'No se pudieron activar: ' + (e.message || 'error del navegador.');
  } finally {
    btn.disabled = false;
    await refreshPushButton(btnId, statusId, testBtnId, onText);
  }
}
// Conecta un botón de push (Mi cuenta o Notificaciones) con el
// mismo toggle del panel del dueño. Si se pasa nudgeId, el aviso
// suave se esconde solo cuando ya está suscrito.
async function wirePushButton(btnId, statusId, onText, nudgeId) {
  const btn = $(btnId);
  if (!btn) return;
  const updateNudge = () => {
    if (!nudgeId) return;
    const n = $(nudgeId);
    if (n) n.style.display = (btn.dataset.pushOn === '1') ? 'none' : '';
  };
  btn.onclick = async () => { await togglePushNotifications(btnId, statusId, null, onText); updateNudge(); };
  await refreshPushButton(btnId, statusId, null, onText);
  updateNudge();
}
// Botón de push en Mi cuenta (atletas y fotógrafos, 2026-12-07). Para
// el organizador no hay avisos, así que la tarjeta se esconde. El
// aviso suave es la propia tarjeta: pregunta si quieren que les suene
// y solo pide el permiso al picar el botón.
async function wireAccountPushButton() {
  const card = $('#pushAcctCard');
  if (!card) return;
  if (!me || me.role === 'organizer') { card.style.display = 'none'; return; }
  card.style.display = '';
  await wirePushButton('#pushEnableBtnAcct', '#pushStatusAcct', PUSH_ON_TEXT_ATHLETE);
}
// ---- Aviso de notificaciones al abrir la app (2026-12-07) ----
// Como app web (TWA), Chrome NO permite activar notificaciones solo:
// el permiso del navegador solo se pide tras un toque del usuario, por
// eso existe el botón de Mi cuenta. Lo más cerca de una app normal es
// preguntar UNA sola vez al abrir la app: Sí o Ahora no. La respuesta
// (acepte o rechace) se guarda en este teléfono y el aviso NO vuelve
// a salir jamás; el botón de Mi cuenta queda como única forma de
// activarlo después. Si el usuario pica Sí, Chrome muestra SU propio
// diálogo ("¿Permitir notificaciones de onlyclick.com.mx?"); si ahí
// dice que no, Chrome bloquea futuros intentos hasta reactivarlo a
// mano en los ajustes del sitio.
const PUSH_FIRST_RUN_KEY = 'oc-push-asked';
function pushFirstRunAnswered() {
  try { return localStorage.getItem(PUSH_FIRST_RUN_KEY) === '1'; } catch (_) { return false; }
}
function markPushFirstRunAnswered() {
  try { localStorage.setItem(PUSH_FIRST_RUN_KEY, '1'); } catch (_) {}
}
function hidePushFirstRun() {
  const card = $('#pushFirstRun');
  if (card) card.style.display = 'none';
}
let pushFirstRunWired = false;
async function maybeShowPushFirstRun() {
  const card = $('#pushFirstRun');
  if (!card) return;
  if (!me || me.role === 'organizer' || pushFirstRunAnswered()) { hidePushFirstRun(); return; }
  if (!pushSupported()) { hidePushFirstRun(); return; }
  if (Notification.permission === 'denied') { markPushFirstRunAnswered(); hidePushFirstRun(); return; }
  try {
    const reg = await navigator.serviceWorker.ready;
    if (await reg.pushManager.getSubscription()) { markPushFirstRunAnswered(); hidePushFirstRun(); return; }
  } catch (_) { /* si no se puede revisar la suscripción, preguntar igual */ }
  card.style.display = '';
  if (pushFirstRunWired) return;
  pushFirstRunWired = true;
  const yesBtn = $('#pushFirstRunYes'), noBtn = $('#pushFirstRunNo');
  if (yesBtn) yesBtn.onclick = async () => {
    markPushFirstRunAnswered();
    await togglePushNotifications('#pushFirstRunYes', '#pushFirstRunStatus', null, PUSH_ON_TEXT_ATHLETE);
    hidePushFirstRun();
  };
  if (noBtn) noBtn.onclick = () => { markPushFirstRunAnswered(); hidePushFirstRun(); };
}
// Aviso suave en Notificaciones (2026-12-07): pregunta si quieren que
// les suene cuando llegue un mensaje; solo pide el permiso al picar el
// botón. Se esconde solo cuando ya está suscrito, y también cuando el
// usuario ya contestó el aviso de primer arranque (Sí o Ahora no):
// una respuesta basta, no se le vuelve a preguntar jamás.
async function wireNotifPushNudge() {
  const nudge = $('#pushNudge');
  if (!nudge) return;
  if (!me || me.role === 'organizer') { nudge.style.display = 'none'; return; }
  if (pushFirstRunAnswered()) { nudge.style.display = 'none'; return; }
  nudge.style.display = '';
  await wirePushButton('#pushEnableBtnNotif', '#pushStatusNotif', PUSH_ON_TEXT_ATHLETE, '#pushNudge');
}
async function sendPushTest() {
  const st = $('#pushStatus');
  try {
    const r = await api('/api/push-test', { method: 'POST', body: JSON.stringify({}) });
    if (st) {
      if (r.disabled) { st.textContent = 'El servidor aún no tiene las llaves VAPID: falta ponerlas en Vercel.'; }
      else {
        let msg = 'Prueba enviada a ' + (r.sent || 0) + ' suscripción(es). Si no te suena, revisa el permiso del navegador.';
        if ((r.failed || 0) > 0) msg += ' Fallidas: ' + r.failed + ' (Google no las aceptó' + ((r.removed || 0) > 0 ? '; se borraron ' + r.removed + ' suscripción(es) muerta(s)' : '') + '). Desactiva y vuelve a activar las notificaciones, luego prueba de nuevo.';
        st.textContent = msg;
      }
    }
  } catch (e) { if (st) st.textContent = e.message; }
}
async function publishAnnouncement() {
  const st = $('#notifFormStatus');
  const title = $('#notifTitle').value.trim();
  const body = $('#notifBody').value.trim();
  const audience = ($('#notifAudience') && $('#notifAudience').value) || 'athletes';
  const sent = { athletes: 'Noticia publicada para los atletas.', photographers: 'Aviso publicado para los fotógrafos.', all: 'Noticia publicada para todos.' };
  try {
    await api('/api/create-announcement', { method: 'POST', body: JSON.stringify({ title, body, audience }) });
    $('#notifTitle').value = '';
    $('#notifBody').value = '';
    if ($('#notifAudience')) $('#notifAudience').value = 'athletes';
    if (st) st.textContent = sent[audience] || sent.athletes;
    loadNotifications();
  } catch (e) { if (st) st.textContent = e.message; }
}

// ---- Botón atrás del teléfono ----
// Cada vista y cada foto ampliada deja un paso en el historial del
// navegador, así la flecha de atrás regresa dentro de la app (cierra la
// foto, vuelve a la lista de eventos, cambia de vista) en vez de sacarte
// de la página. Desde el inicio, la primera vez avisa y la segunda
// seguida sí sale.
function pushNav(state) {
  if (suppressPush) return;
  try { history.pushState(state, ''); } catch (_) {}
}
// Igual que pushNav pero reemplaza la entrada actual en vez de apilar
// otra (al pasar de foto dentro de la vista ampliada).
function replaceNav(state) {
  if (suppressPush) return;
  try { history.replaceState(state, ''); } catch (_) {}
}
function hideLightbox() {
  $('#lightbox').style.display = 'none';
  lightboxPhoto = null;
  lightboxList = [];
  lightboxIndex = -1;
  lightboxPushed = false;
}
function closeLightbox() {
  if (lightboxPushed) { history.back(); return; }
  hideLightbox();
}
function atHome() {
  return currentView === 'home' && !lightboxPhoto && !(($('#eventDetail').innerHTML || '').trim());
}
function showExitToast() {
  const t = document.createElement('div');
  t.textContent = 'Pulsa atrás otra vez para salir de OnlyClick';
  t.style.cssText = 'position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:#26262c;color:#fff;padding:10px 16px;border-radius:8px;z-index:99;font-size:15px';
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}
function guardHomeExit() {
  lastBackAtHome = Date.now();
  try { history.pushState({ view: 'home', homeGuard: true }, ''); } catch (_) {}
  showExitToast();
}
function applyNavState(st) {
  // Muestra la vista del estado sin empujar otro paso al historial.
  suppressPush = true;
  try {
    if (lightboxPhoto) hideLightbox();
    // Volver a una búsqueda por dorsal: se restauran sus resultados, no
    // el álbum completo ni el inicio (2026-12-08, Orlan).
    if (st && st.searchBib) { restoreBibSearch(st); return; }
    if (st && st.event) { showView('events'); loadEventDetail(st.event); }
    else if (st && st.view) {
      if (st.view === 'events') $('#eventDetail').innerHTML = '';
      showView(st.view, st.section);
    } else { showView('home'); }
  } finally { suppressPush = false; }
}
window.addEventListener('popstate', (e) => {
  const st = e.state;
  if (!st) {
    if (atHome()) {
      if (Date.now() - lastBackAtHome < 2500) return; // segunda vez: salir
      guardHomeExit();
      return;
    }
    applyNavState({ view: 'home' });
    return;
  }
  if (st.homeGuard) {
    if (atHome()) {
      if (Date.now() - lastBackAtHome < 2500) { try { history.go(-2); } catch (_) {} return; }
      guardHomeExit();
      return;
    }
    applyNavState(st);
    return;
  }
  applyNavState(st);
});

document.querySelectorAll('button[data-view]').forEach(b => b.onclick = () => { if (isStoreHost() && b.dataset.view === 'account') { goMainAccount(); return; } showView(b.dataset.view, b.dataset.accountSection); });
// Modal de búsqueda: un solo botón en inicio, evento y cierre de página.
document.addEventListener('click', (e) => { if (e.target.closest('.search-all-btn')) openSearchModal(); if (e.target.closest('#exploreEventsBtn')) showView('events'); });
const searchModalClose = $('#searchModalClose');
if (searchModalClose) searchModalClose.onclick = closeSearchModal;
const searchModalEl = $('#searchModal');
if (searchModalEl) searchModalEl.addEventListener('click', (e) => { if (e.target === searchModalEl) closeSearchModal(); });
// Documentos legales: filas de la sección "Legal" en la pestaña Cuenta.
const legalTermsRow = $('#legalTermsRow');
if (legalTermsRow) legalTermsRow.onclick = () => openLegalDoc('terms');
const legalPrivacyRow = $('#legalPrivacyRow');
if (legalPrivacyRow) legalPrivacyRow.onclick = () => openLegalDoc('privacy');
const legalCarrerasRow = $('#legalCarrerasRow');
if (legalCarrerasRow) { legalCarrerasRow.style.display = isCarrerasHost() ? '' : 'none'; legalCarrerasRow.onclick = () => openLegalDoc('carreras'); }
const legalModalClose = $('#legalModalClose');
if (legalModalClose) legalModalClose.onclick = closeLegalDoc;
const legalModalX = $('#legalModalX');
if (legalModalX) legalModalX.onclick = closeLegalDoc;
const legalModalEl = $('#legalModal');
if (legalModalEl) legalModalEl.addEventListener('click', (e) => { if (e.target === legalModalEl) closeLegalDoc(); });
const notifPublishBtn = $('#notifPublish');
if (notifPublishBtn) notifPublishBtn.onclick = publishAnnouncement;
$('#brandHome').onclick = () => showView(isCarrerasHost() ? 'calendar' : 'home');
$('#cartTopBtn').onclick = () => showView('cart');
$('#lbCart').onclick = () => { if (lightboxPhoto) addToCart(lightboxPhoto); };
$('#lbClose').onclick = () => closeLightbox();
// Navegación dentro de la vista ampliada: botones ‹ ›, deslizar con el
// dedo o arrastrar con el ratón, y flechas del teclado. El arrastre
// horizontal de más de 50 px (que domine sobre el vertical) pasa de foto;
// el gesto con dos dedos (pellizco para zoom) y el deslizamiento vertical
// (scroll) no pasan. Un solo camino según el navegador: eventos de
// puntero (ratón, dedo o lápiz) cuando existen, para no pasar dos veces
// con el mismo gesto (el táctil también dispara puntero); táctil solo en
// navegadores viejos sin PointerEvent.
const lbPrevBtn = $('#lbPrev'), lbNextBtn = $('#lbNext');
if (lbPrevBtn) lbPrevBtn.onclick = () => lightboxStep(-1);
if (lbNextBtn) lbNextBtn.onclick = () => lightboxStep(1);
const lbEl = $('#lightbox');
if (lbEl) {
  let lbSwipeX = null, lbSwipeY = null, lbSwipeId = null, lbSwipeCancel = false;
  const lbSwipeEnd = (x, y) => {
    if (lbSwipeX == null || !lightboxPhoto) { lbSwipeX = null; lbSwipeY = null; lbSwipeId = null; lbSwipeCancel = false; return; }
    const dx = x - lbSwipeX, dy = y - lbSwipeY;
    const cancel = lbSwipeCancel;
    lbSwipeX = null; lbSwipeY = null; lbSwipeId = null; lbSwipeCancel = false;
    if (!cancel && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) lightboxStep(dx < 0 ? 1 : -1);
  };
  if (window.PointerEvent) {
    lbEl.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary) { lbSwipeCancel = true; return; } // segundo dedo: pellizco, no swipe
      if (e.target && e.target.closest && e.target.closest('button, a, input, select, textarea')) return;
      lbSwipeX = e.clientX; lbSwipeY = e.clientY; lbSwipeId = e.pointerId; lbSwipeCancel = false;
      try { lbEl.setPointerCapture(e.pointerId); } catch (_) {}
    });
    lbEl.addEventListener('pointerup', (e) => {
      if (e.pointerId !== lbSwipeId) return;
      lbSwipeEnd(e.clientX, e.clientY);
    });
    lbEl.addEventListener('pointercancel', () => { lbSwipeX = null; lbSwipeY = null; lbSwipeId = null; lbSwipeCancel = false; });
  } else {
    lbEl.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) { lbSwipeX = null; return; }
      lbSwipeX = e.touches[0].clientX;
      lbSwipeY = e.touches[0].clientY;
    }, { passive: true });
    lbEl.addEventListener('touchend', (e) => {
      if (lbSwipeX == null || !lightboxPhoto) return;
      const t = (e.changedTouches && e.changedTouches[0]) || null;
      if (!t) { lbSwipeX = null; lbSwipeY = null; return; }
      lbSwipeEnd(t.clientX, t.clientY);
    }, { passive: true });
  }
}
document.addEventListener('keydown', (e) => {
  if (!lightboxPhoto) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.key === 'ArrowRight') { e.preventDefault(); lightboxStep(1); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); lightboxStep(-1); }
  else if (e.key === 'Escape') { closeLightbox(); }
});
// Si la foto tiene un pago en proceso, el botón principal es
// "Verificar pago": no se crea otro checkout (Orlan, 2026-11-22).
$('#lbSave').onclick = () => {
  if (!lightboxPhoto) return;
  if (lightboxPhoto._pending) { verifyPhotoPayment(lightboxPhoto.id, $('#lbSave')); return; }
  savePhoto(lightboxPhoto, lightboxFreeMode, lightboxPriceMxn);
};
// Si la URL trae ?invite=... (link de invitación aprobado por Orlan):
// se verifica y se prepara el registro como fotógrafo con ese token.
// Si el link ya no vale, se avisa y el registro normal sigue funcionando.
async function checkInvite() {
  if (isCarrerasHost()) return; // invitación de fotógrafo: vive en la principal
  inviteToken = new URLSearchParams(location.search).get('invite') || '';
  if (!inviteToken) return;
  const banner = $('#inviteBanner');
  try {
    const r = await api('/api/invite-status?token=' + encodeURIComponent(inviteToken));
    if (r.valid) {
      mode = 'register';
      $('#authTitle').textContent = 'Crear cuenta';
      $('#authSubmit').textContent = 'Crear mi cuenta';
      $('#authToggle').textContent = '¿Ya tienes cuenta? Iniciar sesión';
      $('#authName').style.display = '';
      $('#authRole').style.display = '';
      $('#authRole').value = 'photographer';
      updatePhotogNotice();
      if (banner) banner.innerHTML = `<p class="ok">Invitación de OnlyClick para ${esc(r.name)}: crea tu cuenta para unirte como fotógrafo.</p>`;
    } else {
      inviteToken = '';
      if (banner) banner.innerHTML = '<p class="error">Este link de invitación ya no es válido. Llena el formulario de fotógrafo en el inicio.</p>';
    }
  } catch (_) { /* sin conexión: el registro normal sigue funcionando */ }
  showView('account');
}

// ---- Recompensas (2026-11-20) ----
// Si la URL trae ?ref=CODIGO (link de referido): sin sesión, el
// registro muestra "Te invitó [nombre]" y el código viaja con el
// registro (variable + localStorage, por si cambia de pantalla).
// Con sesión, se ignora: el referido solo cuenta al crear la cuenta.
async function checkReferral() {
  const q = new URLSearchParams(location.search);
  let code = (q.get('ref') || '').trim().toUpperCase();
  if (!code) { try { code = (localStorage.getItem('oc_ref') || '').trim().toUpperCase(); } catch (_) {} }
  if (!code || me) return;
  referralCode = code;
  try { localStorage.setItem('oc_ref', code); } catch (_) {}
  const banner = $('#inviteBanner');
  try {
    const r = await api('/api/referral-info?code=' + encodeURIComponent(code));
    if (r.valid) {
      mode = 'register';
      $('#authTitle').textContent = 'Crear cuenta';
      $('#authSubmit').textContent = 'Crear mi cuenta';
      $('#authToggle').textContent = '¿Ya tienes cuenta? Iniciar sesión';
      $('#authName').style.display = '';
      $('#authRole').style.display = '';
      updatePhotogNotice();
      // Si el invitador es fotógrafo, NO se promete la estrella al
      // registrarse: ahí la estrella solo llega cuando el fotógrafo
      // referido hace su primera venta (recompensas de fotógrafos).
      if (banner) banner.innerHTML = r.inviterRole === 'photographer'
        ? `<p class="ok">Te invitó ${esc(r.inviterName)} 🎉 Crea tu cuenta en OnlyClick.</p>`
        : `<p class="ok">Te invitó ${esc(r.inviterName)} 🎉 Crea tu cuenta y a ${esc(r.inviterName)} le llega una estrella.</p>`;
      if (!isCarrerasHost()) showView('account');
    } else {
      referralCode = '';
      try { localStorage.removeItem('oc_ref'); } catch (_) {}
    }
  } catch (_) { /* sin conexión: el registro normal sigue funcionando */ }
}

let rewardsData = null;

async function loadRewards() {
  const box = $('#rewardsBox');
  if (!box) return;
  if (!me) { box.innerHTML = '<p class="muted">Entra a tu cuenta para ver tus recompensas.</p>'; return; }
  box.innerHTML = '<p class="muted">Cargando tus recompensas…</p>';
  try {
    rewardsData = await api('/api/rewards');
    renderRewards(rewardsData);
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(e.message || 'No se pudieron cargar tus recompensas.')}</p>`;
  }
}

function rewardStars(n, total) {
  let s = '';
  for (let i = 0; i < total; i++) s += i < n ? '★' : '☆';
  return s;
}

function couponHtml(c, label) {
  return `<div class="reward-coupon"><p style="margin:0 0 6px"><strong>${esc(label)}</strong></p><p class="code" style="margin:6px 0">${esc(c.code)}</p><p class="muted" style="margin:6px 0">10% en tu próxima compra, un solo uso.</p><button type="button" class="secondary" data-copy-code="${esc(c.code)}">Copiar código</button></div>`;
}

function renderRewards(d) {
  const box = $('#rewardsBox');
  if (!box) return;
  // El subtítulo de la vista cambia por rol (el de atletas no le
  // sirve al fotógrafo); el id está en index.html (#rewardsSubtitle).
  const sub = $('#rewardsSubtitle');
  if (d && d.role === 'photographer') {
    if (sub) sub.textContent = 'Como fotógrafo ganas de otra forma: invita a otros fotógrafos y vende tus fotos para ganar ventas sin comisión.';
    renderPhotographerRewards(d);
    return;
  }
  if (sub) sub.textContent = 'Invita a tus amigos a OnlyClick y gana. Por cada amigo que abra su cuenta con tu link, ganas 1 estrella. Con 3 estrellas te damos un cupón de 10% de descuento en tu próxima compra.';
  const stars = Math.min(Number(d.stars || 0), Number(d.starsNeeded || 3));
  const needed = Number(d.starsNeeded || 3);
  const referredNames = (d.referred || []).map(r => esc(r.name)).join(', ');
  let html = '';
  // Tarjeta de agradecimiento a los primeros 100 (solo atletas de los
  // primeros 100): diseño dorado/negro de OnlyClick, con botón Compartir
  // y botón Copiar mensaje (Facebook no acepta texto prellenado de otras
  // apps: el mensaje se copia y se pega en la publicación).
  if (d.earlyAthlete) {
    html += `<div class="reward-gold" id="early100Card"><h3>¡Eres de los primeros 100! 🎉</h3><p class="big">Gracias por ser parte de OnlyClick desde el inicio.</p><p>Aquí tienes 10% en tu próxima compra.</p>${d.earlyCoupon ? couponHtml(d.earlyCoupon, 'Tu cupón de agradecimiento') : '<p class="muted">Tu cupón se está generando…</p>'}<button type="button" class="primary" id="shareEarlyBtn" style="width:100%">Compartir</button><button type="button" class="secondary" id="copyEarlyMsgBtn" style="width:100%;margin-top:8px">Copiar mensaje</button><p class="reward-note">En Facebook el texto no se comparte solo: pica "Copiar mensaje" y pégalo en tu publicación.</p></div>`;
  }
  html += `<h3 style="margin-top:16px">Invita a tus amigos ⭐</h3><p class="muted">Manda tu link a tus amigos. Cuando un amigo abra su cuenta con tu link, ganas 1 estrella. Con ${needed} estrellas te damos un cupón de 10% en tu próxima compra.</p><div class="reward-stars" aria-label="${stars} de ${needed} estrellas">${rewardStars(stars, needed)}</div><p><strong>${stars} / ${needed} estrellas</strong>${referredNames ? ' — ya invitaste a: ' + referredNames : ''}</p><div class="reward-link"><input id="refLinkInput" readonly value="${esc(d.referralLink)}" aria-label="Tu link de referido"><button type="button" class="secondary" id="copyRefBtn">Copiar</button></div><button type="button" class="primary" id="shareReferralBtn" style="width:100%;margin-top:8px">Compartir</button><button type="button" class="secondary" id="copyReferralMsgBtn" style="width:100%;margin-top:8px">Copiar mensaje</button><p class="reward-note">En Facebook el texto no se comparte solo: pica "Copiar mensaje" y pégalo en tu publicación.</p>`;
  if (d.referralCoupon) html += couponHtml(d.referralCoupon, '¡Ya tienes tu cupón por invitar a 3 amigos! 🎉');
  else if (stars < needed) html += `<p class="reward-note">Te faltan ${needed - stars} ${needed - stars === 1 ? 'amigo' : 'amigos'} para tu cupón de 10%.</p>`;
  else html += `<p class="reward-note">Tu cupón se está generando… vuelve a abrir Recompensas.</p>`;
  html += `<p class="reward-note">Solo se puede usar UN cupón por compra: si tienes dos cupones de 10%, usa uno en una compra y el otro queda para la siguiente.</p>`;
  box.innerHTML = html;
  const copyBtn = $('#copyRefBtn');
  if (copyBtn) copyBtn.onclick = async () => { await copyTextToClipboard(d.referralLink); showToast('Link copiado.'); };
  box.querySelectorAll('[data-copy-code]').forEach(b => { b.onclick = async () => { await copyTextToClipboard(b.getAttribute('data-copy-code')); showToast('Código copiado.'); }; });
  const shareBtn = $('#shareEarlyBtn');
  if (shareBtn) shareBtn.onclick = () => shareEarly100(d);
  const copyMsgBtn = $('#copyEarlyMsgBtn');
  if (copyMsgBtn) copyMsgBtn.onclick = async () => { const ok = await copyTextToClipboard(early100ShareText(referralShareLinkFor(d, 'primeros100'))); showToast(ok ? 'Copiado, pégalo en Facebook o Instagram' : 'No se pudo copiar; copia tu link de arriba.'); };
  const shareRefBtn = $('#shareReferralBtn');
  if (shareRefBtn) shareRefBtn.onclick = () => shareReferral(d);
  const copyRefMsgBtn = $('#copyReferralMsgBtn');
  if (copyRefMsgBtn) copyRefMsgBtn.onclick = async () => { const ok = await copyTextToClipboard(referralInviteShareText(referralShareLinkFor(d, 'referidos'))); showToast(ok ? 'Copiado, pégalo en Facebook o Instagram' : 'No se pudo copiar; copia tu link de arriba.'); };
}

// Pantalla de Recompensas del FOTÓGRAFO (Orlan, 2026-11-20): NADA de
// lo de atletas (sin cupón de 10% ni tarjeta de los primeros 100).
// Tres cosas: su banco de ventas sin comisión, referir fotógrafos y
// sus hitos de ventas.
function renderPhotographerRewards(d) {
  const box = $('#rewardsBox');
  if (!box) return;
  const bank = Math.max(0, Math.floor(Number(d.freeSalesBank || 0)));
  const stars = Math.min(Number(d.photographerStars || 0), Number(d.photographerStarsNeeded || 3));
  const needed = Number(d.photographerStarsNeeded || 3);
  const sold = Math.max(0, Math.floor(Number(d.soldCount || 0)));
  const milestoneSize = Math.max(1, Math.floor(Number(d.milestoneSize || 50)));
  const blocks = Math.max(0, Math.floor(Number(d.milestoneBlocks || 0)));
  const inBlock = sold - blocks * milestoneSize;
  const nextAt = (blocks + 1) * milestoneSize;
  const remaining = nextAt - sold;
  const pct = Math.min(100, Math.round((inBlock / milestoneSize) * 100));
  const referredList = (d.referredPhotographers || []).map(r => esc(r.name) + (r.hasSold ? ' ✓ ya vendió' : ' — aún no vende')).join(', ');
  let html = '';
  // Banco de ventas sin comisión.
  html += `<div class="reward-gold" id="photogBankCard"><h3>${bank > 0 ? 'Tienes ' + bank + (bank === 1 ? ' venta' : ' ventas') + ' sin comisión 🎉' : 'Ventas sin comisión'}</h3>${bank > 0 ? `<p class="big">En tus próximas ${bank} ventas, la comisión de OnlyClick es $0.</p><p>Te quedas con lo pagado menos la comisión de Clip. Se descuentan solas al confirmarse cada pago.</p>` : `<p class="big">Aún no tienes ventas sin comisión.</p><p>Gánalas invitando fotógrafos o vendiendo fotos: cada 3 fotógrafos que invitaste y ya vendieron, y cada ${milestoneSize} fotos vendidas, te dan 2 ventas sin comisión.</p>`}</div>`;
  // Referir fotógrafos.
  html += `<h3 style="margin-top:16px">Invita fotógrafos 📸</h3><p class="muted">Manda tu link a otros fotógrafos deportivos. Cuando un fotógrafo que invitaste haga su primera venta, ganas 1 estrella. Con ${needed} estrellas te damos 2 ventas sin comisión.</p><div class="reward-stars" aria-label="${stars} de ${needed} estrellas">${rewardStars(stars, needed)}</div><p><strong>${stars} / ${needed} estrellas</strong>${referredList ? ' — ya invitaste a: ' + referredList : ''}</p><div class="reward-link"><input id="refLinkInput" readonly value="${esc(d.referralLink)}" aria-label="Tu link de referido"><button type="button" class="secondary" id="copyRefBtn">Copiar</button></div><button type="button" class="primary" id="sharePhotogBtn" style="width:100%;margin-top:8px">Compartir</button><button type="button" class="secondary" id="copyPhotogMsgBtn" style="width:100%;margin-top:8px">Copiar mensaje</button><p class="reward-note">En Facebook el texto no se comparte solo: pica "Copiar mensaje" y pégalo en tu publicación.</p>`;
  if (stars < needed) html += `<p class="reward-note">Te faltan ${needed - stars} ${needed - stars === 1 ? 'fotógrafo' : 'fotógrafos'} que vendan para tus próximas 2 ventas sin comisión.</p>`;
  // Hitos de ventas.
  html += `<h3 style="margin-top:16px">Tus ventas 🏆</h3><p class="muted">Fotos vendidas: <strong>${sold}</strong></p><div style="background:#222;border-radius:8px;height:10px;overflow:hidden"><div style="width:${pct}%;height:10px;background:#d4af37"></div></div><p class="reward-note">Te faltan ${remaining} fotos para llegar a ${nextAt} vendidas y ganar 2 ventas sin comisión.</p>`;
  box.innerHTML = html;
  const copyBtn = $('#copyRefBtn');
  if (copyBtn) copyBtn.onclick = async () => { await copyTextToClipboard(d.referralLink); showToast('Link copiado.'); };
  const shareBtn = $('#sharePhotogBtn');
  if (shareBtn) shareBtn.onclick = () => sharePhotographer(d);
  const copyMsgBtn = $('#copyPhotogMsgBtn');
  if (copyMsgBtn) copyMsgBtn.onclick = async () => { const ok = await copyTextToClipboard(photographerShareText(d.referralLink)); showToast(ok ? 'Copiado, pégalo en Facebook o Instagram' : 'No se pudo copiar; copia tu link de arriba.'); };
}

// Texto para compartir de fotógrafos (borrador; Orlan lo revisa en su
// teléfono). Es el MISMO texto en Compartir, en Copiar mensaje y en la
// vista previa del link (Open Graph). Mantener en sync con
// photographerShareText de api/_lib/handlers.js.
function photographerShareText(link) {
  return '¡Vendo mis fotos de carrera en OnlyClick! 📸 ¿Eres fotógrafo deportivo? Únete con mi link y vende tus fotos en tus eventos. ' + (link || '');
}

// Compartir de fotógrafos: igual que el de los primeros 100, pero con
// su texto. OJO: Facebook no acepta texto prellenado de otras apps —
// al compartir ahí solo llega el link; por eso existe el botón
// "Copiar mensaje".
async function sharePhotographer(d) {
  const data = d || rewardsData;
  if (!data) return;
  const link = data.referralLink || '';
  const text = photographerShareText(link);
  try {
    if (navigator.share) { await navigator.share({ title: 'OnlyClick', text, url: link }); return; }
    throw new Error('no-share');
  } catch (e) {
    if (e && e.name === 'AbortError') return; // lo canceló, no hacer nada
    const ok = await copyTextToClipboard(text);
    showToast(ok ? 'Copiado, pégalo en Instagram o Facebook' : 'No se pudo copiar; copia tu link de arriba.');
  }
}

// Copia texto al portapapeles; si no hay clipboard (navegador viejo),
// usa un textarea temporal.
async function copyTextToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_) { return false; }
  }
}

// Link de referido para COMPARTIR desde una tarjeta (Orlan, 2026-11-20
// ~14:39): cada tarjeta lleva su propio parámetro `compartir` para que
// la vista previa de Facebook sea distinta — `primeros100` para la
// tarjeta de los primeros 100, `referidos` para la de invitar amigos.
// Sin kind (o kind desconocido) devuelve el link pelón de siempre.
// Mantener en sync con referralShareLink de api/_lib/handlers.js.
function referralShareLink(code, kind) {
  const base = 'https://onlyclick.com.mx/?ref=' + String(code || '').toUpperCase();
  if (kind === 'primeros100' || kind === 'referidos') return base + '&compartir=' + kind;
  return base;
}

// Link de la tarjeta que se está compartiendo (con su parámetro
// `compartir`); si por algo no viene el código, usa el link pelón.
function referralShareLinkFor(d, kind) {
  const data = d || rewardsData;
  if (!data) return '';
  if (data.referralCode) return referralShareLink(data.referralCode, kind);
  return data.referralLink || '';
}

// Texto para compartir de la tarjeta de REFERIDOS (invitar amigos;
// palabras de Orlan, 2026-11-20 ~14:39): SOLO una invitación a la
// página para conseguir recompensas, SIN mencionar los primeros 100.
// Mantener en sync con referralInviteShareText de api/_lib/handlers.js.
function referralInviteShareText(link) {
  return '¡Te invito a OnlyClick! 📸 Crea tu cuenta y obtén recompensas en tus primeras compras. Regístrate con mi link: ' + (link || '');
}

// Texto para compartir la recompensa de los primeros 100 (palabras de
// Orlan, 2026-11-20). Es el MISMO texto en Compartir, en Copiar mensaje
// y en la vista previa del link (Open Graph). Mantener en sync con
// early100ShareText de api/_lib/handlers.js.
function early100ShareText(link) {
  return '¡Obtuve una recompensa por ser de las primeras 100 cuentas registradas en OnlyClick! 📸 Tú también crea tu cuenta y obtén recompensas en tus primeras compras. Regístrate con mi link: ' + (link || '');
}

// Compartir la tarjeta de los primeros 100: con compartir nativo del
// teléfono, se comparte el mensaje con el link de referido (así, si
// alguien se registra con ese link, cuenta como referido y suma
// estrella); sin él, se copia el texto y se avisa dónde pegarlo.
// OJO: Facebook no acepta texto prellenado de otras apps — al compartir
// ahí solo llega el link; por eso existe el botón "Copiar mensaje".
// El link lleva &compartir=primeros100 para que la vista previa sea la
// de los primeros 100 y no la de invitación.
async function shareEarly100(d) {
  const data = d || rewardsData;
  if (!data) return;
  const link = referralShareLinkFor(data, 'primeros100');
  const text = early100ShareText(link);
  try {
    if (navigator.share) { await navigator.share({ title: 'OnlyClick', text, url: link }); return; }
    throw new Error('no-share');
  } catch (e) {
    if (e && e.name === 'AbortError') return; // lo canceló, no hacer nada
    const ok = await copyTextToClipboard(text);
    showToast(ok ? 'Copiado, pégalo en Instagram o Facebook' : 'No se pudo copiar; copia tu link de arriba.');
  }
}

// Compartir la tarjeta de REFERIDOS (invitar amigos): igual que la de
// los primeros 100, pero con el texto de invitación y el link con
// &compartir=referidos (la vista previa NO menciona los primeros 100).
async function shareReferral(d) {
  const data = d || rewardsData;
  if (!data) return;
  const link = referralShareLinkFor(data, 'referidos');
  const text = referralInviteShareText(link);
  try {
    if (navigator.share) { await navigator.share({ title: 'OnlyClick', text, url: link }); return; }
    throw new Error('no-share');
  } catch (e) {
    if (e && e.name === 'AbortError') return; // lo canceló, no hacer nada
    const ok = await copyTextToClipboard(text);
    showToast(ok ? 'Copiado, pégalo en Instagram o Facebook' : 'No se pudo copiar; copia tu link de arriba.');
  }
}

// Aviso al registrarse como fotógrafo sin invitación: primero el formulario del inicio.
function updatePhotogNotice() {
  var n = $('#photogNotice'); if (n) {
    var show = mode === 'register' && $('#authRole').value === 'photographer' && !inviteToken;
    n.style.display = show ? '' : 'none';
  }
  // Aviso al registrarse como organizador: ONLYCLICK debe aprobar la cuenta.
  var o = $('#orgNotice'); if (o) {
    o.style.display = (mode === 'register' && $('#authRole').value === 'organizer') ? '' : 'none';
  }
  // WhatsApp del organizador (2026-11-29): obligatorio al registrarse
  // como organizador; con él, el botón de compartir el comprobante abre
  // directo su chat de WhatsApp.
  var w = $('#authWhatsapp'); if (w) {
    w.style.display = (mode === 'register' && $('#authRole').value === 'organizer') ? '' : 'none';
  }
}
$('#authRole').onchange = updatePhotogNotice;
// Ojito ver/ocultar contraseña (Orlan, 2026-11-20): alterna el tipo del
// input entre password y text; el valor escrito se conserva. El botón es
// type="button" en el HTML, así nunca envía el formulario.
function bindPassEye(btnId, inputId) {
  const btn = $(btnId), input = $(inputId);
  if (!btn || !input) return;
  btn.onclick = () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? '🙈' : '👁️';
    btn.setAttribute('aria-label', show ? 'Ocultar contraseña' : 'Mostrar contraseña');
    btn.title = show ? 'Ocultar contraseña' : 'Mostrar contraseña';
  };
}
bindPassEye('#toggleAuthPass', '#authPass');
bindPassEye('#toggleResetPass', '#resetPass');
$('#authToggle').onclick = () => setAuthMode(mode === 'login' ? 'register' : 'login');
$('#authSubmit').onclick = async () => {
  const body = { email: $('#authEmail').value, password: $('#authPass').value };
  try {
    let r;
    if (mode === 'register') { body.name = $('#authName').value; body.role = $('#authRole').value; if (body.role === 'organizer') { const digits = String($('#authWhatsapp').value || '').replace(/\D/g, ''); if (digits.length !== 10) { $('#authMsg').innerHTML = '<p class="error">El WhatsApp debe tener 10 dígitos.</p>'; return; } body.whatsapp = digits; } if (inviteToken) body.inviteToken = inviteToken; if (referralCode) body.referralCode = referralCode; r = await api('/api/auth-register', { method: 'POST', body: JSON.stringify(body) }); }
    else r = await api('/api/auth-login', { method: 'POST', body: JSON.stringify(body) });
    saveToken(r.token); await refreshAuth();
    // El link de invitación ya se usó: se quita de la URL.
    if (inviteToken) { inviteToken = ''; try { history.replaceState({}, '', location.pathname); } catch (_) {} }
    // El link de referido ya se usó: se olvida (un amigo cuenta una
    // sola vez, al crear la cuenta).
    if (referralCode) { referralCode = ''; try { localStorage.removeItem('oc_ref'); } catch (_) {} }
    // El autocompletado de Chrome a veces deja el correo en el buscador
    // de dorsal al entrar: si parece correo, se limpia.
    const bibEl = $('#bibInput'); if (bibEl && bibEl.value.includes('@')) bibEl.value = '';
    // Intención pendiente: regresar directo a la foto/carrito/carrera
    // que traía antes de crear cuenta o iniciar sesión (2026-12-28).
    if (!(await resumePendingIntent())) showView(isCarrerasHost() ? 'calendar' : 'home');
  } catch (e) { $('#authMsg').innerHTML = `<p class="error">${esc(e.message)}</p>`; }
};
$('#authForgot').onclick = () => { const box = $('#forgotBox'); box.style.display = box.style.display === 'none' ? '' : 'none'; };
$('#forgotSend').onclick = async () => {
  const email = $('#forgotEmail').value.trim();
  if (!email.includes('@')) { $('#forgotStatus').textContent = 'Escribe un correo válido.'; return; }
  $('#forgotStatus').textContent = 'Enviando…';
  try { await api('/api/password-forgot', { method: 'POST', body: JSON.stringify({ email }) }); $('#forgotStatus').textContent = 'Si el correo está registrado, te llegó un enlace para restablecer tu contraseña.'; }
  catch (e) { $('#forgotStatus').textContent = e.message; }
};
$('#resetSend').onclick = async () => {
  const pass = $('#resetPass').value;
  if (pass.length < 6) { $('#resetStatus').textContent = 'La contraseña debe tener al menos 6 caracteres.'; return; }
  try {
    await api('/api/password-reset', { method: 'POST', body: JSON.stringify({ token: resetToken, password: pass }) });
    $('#resetStatus').textContent = 'Contraseña actualizada. Ya puedes entrar con la nueva.';
    $('#resetBox').style.display = 'none';
    history.replaceState({}, '', location.pathname);
  } catch (e) { $('#resetStatus').textContent = e.message; }
};

// Estado inicial en el historial para que la primera flecha de atrás no
// saque de la app.
try { history.replaceState({ view: isCarrerasHost() ? 'calendar' : 'home' }, ''); } catch (_) {}

// Si la URL trae ?reset=... (enlace del correo), mostrar el formulario
// de nueva contraseña aunque haya sesión iniciada.
resetToken = new URLSearchParams(location.search).get('reset') || '';
if (resetToken) {
  forceResetView = true;
  $('#resetBox').style.display = '';
  $('#forgotBox').style.display = 'none';
  $('#authTitle').textContent = 'Nueva contraseña';
}

// El botón "Entrar" del encabezado vive en #session (y el avatar con
// las iniciales cuando hay sesión): un solo manejador cubre el botón
// que ya trae el HTML, el que dibuja refreshAuth sin sesión y el que
// dibuja si la sesión no contesta. Antes el botón solo aparecía cuando
// /api/auth-status contestaba, y sin sesión no había con qué entrar
// desde arriba.
$('#session').addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#loginBtn')) showView('account'); });

// La sesión se resuelve primero: el inicio, el regreso de un pago y
// los links profundos usan el carrito, y el carrito activo depende de
// quién tiene la sesión (setActiveCart corre dentro de refreshAuth).
applyCarrerasIdentity();
if (!isCarrerasHost()) { applyCrossLinkTab(); ensureStoreMode(); }
initOcAssistant();
// En carreras la vista inicial se fija DE INMEDIATO, antes de resolver
// la sesión: calendario siempre (ver carrerasInitialView). Así ni un
// ?fbclid= de Facebook ni una sesión guardada dejan el hero de fotos
// en pantalla mientras carga. /<slug> y ?race= se abren encima cuando
// handleDeepLinks los resuelve.
if (isCarrerasHost()) { suppressPush = true; try { showView(carrerasInitialView(location.pathname, location.search)); } finally { suppressPush = false; } }
refreshAuth().finally(async () => {
  if (!isCarrerasHost()) loadHome();
  handlePayReturn();
  handlePlanReturn();
  await handleDeepLinks();
  // Red de seguridad: si algo dejó el inicio de fotos en carreras
  // (no debería, showView lo mapea al calendario), volver al calendario.
  if (isCarrerasHost() && currentView === 'home' && !resetToken) showView('calendar');
  updateCartBadge();
});
if (resetToken) showView('account');
checkInvite();
// Si la URL trae ?unirme=1 (link para mandar a un fotógrafo), abrir el
// inicio con el formulario "Soy fotógrafo, quiero unirme" ya desplegado.
if (!isCarrerasHost() && new URLSearchParams(location.search).get('unirme')) goToPhotographerForm();
// Consulta pública de tiempos: ?tiempos=1 abre directo la página
// para corredores (QR grande en la meta), sin cuenta.
if (new URLSearchParams(location.search).get('tiempos') && currentView !== 'tiempos') showView('tiempos');
if (isInAppBrowser()) { const b = $('#inAppBanner'); if (b) b.style.display = ''; }

// ---------- Botón flotante "volver arriba" ----------
// Aparece al bajar más de 300px y al picarlo regresa arriba suave.
// Es global: sirve en el inicio, el panel, la galería y cualquier vista.
function initToTopBtn() {
  const btn = document.getElementById('toTopBtn');
  if (!btn) return;
  const onScroll = () => { btn.classList.toggle('show', window.scrollY > 300); };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
  btn.addEventListener('click', () => { window.scrollTo({ top: 0, behavior: 'smooth' }); });
}
initToTopBtn();

// ---------- Botón flotante "Ayuda" + preguntas frecuentes ----------
// El botón vive abajo a la IZQUIERDA (el de "volver arriba" está a la
// derecha) y abre un modal con buscador + acordeón de preguntas.
// Si la respuesta no está, el botón de WhatsApp abre el chat de Orlan.
const HELP_FAQ_FOTOS = [
  { q: '¿Cómo busco mis fotos por número de dorsal?', a: 'En el álbum, pica «Buscar por selfie o dorsal», escribe tu número de dorsal y te salen solo tus fotos, sin revisar una por una.' },
  { q: '¿Cómo busco mis fotos por selfie?', a: 'En el álbum, pica «Buscar por selfie o dorsal», luego «Por selfie»: tómate una foto o elige una de tu galería. Tu selfie solo se usa para buscar, no se guarda.' },
  { q: '¿Cuánto cuesta cada foto?', a: 'El precio lo pone el fotógrafo de cada evento y se ve en la foto.' },
  { q: '¿Cómo pago?', a: 'Con tarjeta, en OXXO o en efectivo, a través de Clip, de forma segura. Cuando se confirma tu pago te llega un aviso.' },
  { q: 'Ya pagué, ¿dónde descargo mis fotos?', a: 'En «Mis fotos», ahí están todas las que compraste, listas para descargar.' },
  { q: '¿Cuánto tiempo están mis fotos en la app?', a: '60 días después del evento. Cuando falten 15 días o menos te avisamos en «Mis fotos» para que las descargues antes de que se borren.' },
  { q: 'Busqué mi dorsal y no salió nada, ¿qué hago?', a: 'Puede ser que tu número no se vea en la foto o que el fotógrafo aún no suba todas las fotos. Prueba buscando por selfie.' },
  { q: '¿Puedo comprar varias fotos con descuento?', a: 'Sí: la 4a y 5a foto tienen 20% de descuento, y el paquete de 10 fotos tiene 25% de descuento. El carrito te avisa cuando te falta poco para el paquete.' },
  { q: 'Soy fotógrafo, ¿cómo vendo mis fotos aquí?', a: 'En el inicio pica «Soy fotógrafo, quiero unirme a OnlyClick» y llena el formulario. Revisamos tu solicitud y te avisamos.' },
  { q: '¿Cómo creo mi cuenta?', a: 'Pica «Crear cuenta» y regístrate con tu correo y una contraseña. Para entrar solo necesitas tu correo y contraseña.' },
];

// Ayuda del área de CARRERAS (Orlan 2026-12-12): en el subdominio el
// botón "? Ayuda" responde dudas de inscripciones, no de fotos.
const HELP_FAQ_CARRERAS = [
  { q: '¿Cómo me inscribo a una carrera?', a: 'En el calendario pica la carrera, elige tu distancia y categoría, llena tus datos, acepta la carta responsiva y paga con tarjeta u OXXO. Tu inscripción queda confirmada cuando el pago se confirma.' },
  { q: '¿Dónde está mi boleto con QR?', a: 'En tu cuenta, en «Mis inscripciones»: abre tu carrera y ahí está tu boleto con QR y tu número de dorsal. Enséñalo desde tu teléfono o en captura de pantalla.' },
  { q: '¿Cómo recojo mi kit?', a: 'En el lugar y horario que dice la página de la carrera, enseñando tu boleto con QR. El organizador lo escanea y te entrega tu kit y tu dorsal.' },
  { q: 'Pagué en OXXO y no aparece mi inscripción, ¿qué hago?', a: 'El pago en OXXO puede tardar horas y hasta 1 o 2 días hábiles en confirmarse. Cuando se confirme, tu inscripción y tu boleto aparecen solos en «Mis inscripciones».' },
  { q: '¿Cómo veo mis resultados y mi tiempo?', a: 'En la página de la carrera, cuando el organizador publique los resultados. Si la carrera tuvo cronometraje con QR, tu tiempo se registró al escanear tu dorsal en la meta.' },
  { q: '¿Cómo me llegan los avisos del organizador?', a: 'Activa las notificaciones en «Mi cuenta» y te llegan al teléfono los avisos de tus carreras: entrega de kits, cambios de horario y resultados.' },
  { q: '¿Dónde veo las fotos de la carrera?', a: 'En onlyclick.com.mx, busca el álbum del evento y encuentra tus fotos por tu número de dorsal o por selfie.' },
  { q: 'La carrera dice «Solo informativa», ¿cómo me inscribo?', a: 'Esa carrera no se inscribe en línea: la página dice cómo participar, si es presencial con el organizador o solo presentarse y correr.' },
  { q: '¿Cómo contacto al organizador?', a: 'En la página de la carrera está su botón de WhatsApp. Para dudas de tu cuenta o tu pago, escríbenos a nosotros por el botón de abajo.' },
  { q: 'Soy organizador, ¿cómo publico mi carrera?', a: 'Crea tu cuenta como organizador y OnlyClick la aprueba. Ya aprobada, en «Mis carreras» creas tu carrera con inscripciones en línea y recibes el precio íntegro.' },
];
function helpFaqForHost() { return isCarrerasHost() ? HELP_FAQ_CARRERAS : HELP_FAQ_FOTOS; }
function helpWhatsAppUrl() {
  const text = isCarrerasHost() ? 'Hola, tengo una duda sobre las carreras de OnlyClick.' : 'Hola, tengo una duda sobre OnlyClick.';
  return 'https://wa.me/526444531015?text=' + encodeURIComponent(text);
}
const HELP_WHATSAPP_URL = 'https://wa.me/526444531015?text=' + encodeURIComponent('Hola, tengo una duda sobre OnlyClick.');
function renderHelpFaq(filter) {
  const list = $('#helpFaqList'); if (!list) return;
  const q = (filter || '').trim().toLowerCase();
  list.innerHTML = '';
  let shown = 0;
  helpFaqForHost().forEach(item => {
    if (q && !(item.q.toLowerCase().includes(q) || item.a.toLowerCase().includes(q))) return;
    shown++;
    const wrap = document.createElement('div');
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'help-faq-q'; btn.textContent = item.q;
    const ans = document.createElement('div');
    ans.className = 'help-faq-a'; ans.textContent = item.a;
    btn.onclick = () => { const open = ans.classList.toggle('open'); btn.classList.toggle('open', open); };
    wrap.appendChild(btn); wrap.appendChild(ans);
    list.appendChild(wrap);
  });
  const noRes = $('#helpNoResults'); if (noRes) noRes.style.display = shown ? 'none' : '';
}
function openHelpModal() {
  const t = $('#helpTitle'); if (t) t.textContent = isCarrerasHost() ? 'Ayuda de carreras' : 'Ayuda';
  const sp = $('#helpSearch'); if (sp) sp.placeholder = isCarrerasHost() ? 'Busca tu duda... (p. ej. boleto, kit, pago)' : 'Busca tu duda... (p. ej. dorsal, pago, selfie)';
  renderHelpFaq('');
  const s = $('#helpSearch'); if (s) s.value = '';
  const m = $('#helpModal'); if (m) m.style.display = 'flex';
}
function closeHelpModal() { const m = $('#helpModal'); if (m) m.style.display = 'none'; }
function initHelpBtn() {
  const btn = $('#helpBtn'); if (!btn) return;
  btn.onclick = openHelpModal;
  const search = $('#helpSearch');
  if (search) search.addEventListener('input', () => renderHelpFaq(search.value));
  const x = $('#helpModalX'); if (x) x.onclick = closeHelpModal;
  const close = $('#helpModalClose'); if (close) close.onclick = closeHelpModal;
  const wa = $('#helpWhatsAppBtn');
  if (wa) wa.onclick = () => window.open(helpWhatsAppUrl(), '_blank');
  const m = $('#helpModal');
  if (m) m.addEventListener('click', (e) => { if (e.target === m) closeHelpModal(); });
  renderHelpFaq('');
}
initHelpBtn();

document.addEventListener('click',async e=>{if(e.target.id==='storePhotoUpload'){const input=document.querySelector('#storePhotoFile'); const file=input&&input.files&&input.files[0]; const st=document.querySelector('#storePhotoStatus'); if(!file){if(st)st.textContent='Primero elige una foto.'; return;} e.target.disabled=true; if(st)st.textContent='Subiendo foto…'; try{const dataUrl=await new Promise((res,rej)=>{const rd=new FileReader(); rd.onload=()=>res(String(rd.result)); rd.onerror=rej; rd.readAsDataURL(file);}); const small=await downscaleImage(dataUrl,800,0.85); if(!String(small).startsWith('data:image/jpeg')) throw new Error('Esa foto no se pudo leer (puede ser HEIC). Elige una foto JPG o PNG.'); const r=await api('/api/store-photo-upload',{method:'POST',body:JSON.stringify({dataBase64:small.split(',')[1],mimeType:'image/jpeg'})}); if(me)me.storePhotoUrl=r.photoUrl; const prev=document.querySelector('#storePhotoPreview'); if(prev){const img=document.createElement('img'); img.id='storePhotoPreview'; img.className='store-photo-preview'; img.src=r.photoUrl; img.alt='Foto de perfil de tu tienda'; prev.replaceWith(img);} document.querySelectorAll('.tp-head').forEach(h=>{let im=h.querySelector('.tp-photo'); if(!im){im=document.createElement('img'); im.className='tp-photo'; im.alt=''; h.prepend(im);} im.src=r.photoUrl;}); e.target.textContent='Cambiar foto de perfil'; if(st)st.textContent='Foto de perfil guardada. Ya se ve en tu tienda.';}catch(err){if(st)st.textContent=err.message;}finally{e.target.disabled=false;} return;} if(e.target.id==='storeSave'){if(!(me&&me.storeSlug)&&!confirm('Tu nombre de tienda quedará fijo y ya no se podrá cambiar. ¿Guardar así?'))return; try{const r=await api('/api/store-update',{method:'POST',body:JSON.stringify({slug:document.querySelector('#storeSlug').value,subtitle:(document.querySelector('#storeSubtitle')||{}).value||'',template:(document.querySelector('input[name=storeTemplate]:checked')||{}).value||'dorada'})});alert(r.message||('Tu tienda se guardó. En los próximos minutos se va a activar tu página: '+r.url));location.reload();}catch(err){alert(err.message);}}});
