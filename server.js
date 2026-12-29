'use strict';
// Servidor local para probar OnlyClick sin desplegar.
// Uso: npm install (opcional, solo para Supabase) && npm run dev
// Abre http://localhost:3000
// En local usa data/db.json + data/uploads/ (no compartido, solo pruebas).
const http = require('http');
const fs = require('fs');
const path = require('path');
const { dispatch, ogMetaForRef, ogMetaForEvent } = require('./api/_lib/handlers');
const { tokenFromReq } = require('./api/_lib/auth');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };

const ROUTES = {
  'auth-register': 'register', 'auth-login': 'login', 'auth-status': 'auth-status',
  'password-forgot': 'password-forgot', 'password-reset': 'password-reset',
  'owner-reset-link': 'owner-reset-link',
  'store-get':'store-get','store-update':'store-update','store-photo':'store-photo','store-photo-upload':'store-photo-upload','events': 'list-events', 'event-create': 'create-event', 'event-get': 'get-event',
  'photo-upload': 'upload-photo', 'backfill-thumbs': 'backfill-thumbs', 'subscribe-photo-alert': 'subscribe-photo-alert', 'photo-meta': 'photo-meta', 'hero-photo': 'hero-photo', 'shared-cart': 'shared-cart', 'search': 'search', 'claim': 'claim', 'purchase': 'purchase',
  'my-photos': 'my-photos', 'remove-download': 'remove-download', 'sales': 'sales', 'set-free-mode': 'set-free-mode', 'set-event-hidden': 'set-event-hidden', 'set-event-upcoming': 'set-event-upcoming',
  'set-tip': 'set-tip', 'event-delete': 'delete-event', 'event-cover': 'upload-cover', 'photo-update': 'update-photo', 'photo-delete': 'delete-photo', 'read-bib': 'read-bib',
  'face-search': 'face-search',
  'face-search-instant': 'face-search-instant', 'index-photo-faces': 'index-photo-faces',
  'checkout-create': 'checkout-create', 'checkout-create-cart': 'checkout-create-cart', 'checkout-create-package': 'checkout-create-package', 'checkout-status': 'checkout-status', 'my-pending-payments': 'my-pending-payments', 'clip-webhook': 'clip-webhook', 'set-event-price': 'set-event-price',
  'validate-discount-code': 'validate-discount-code', 'create-discount-code': 'create-discount-code', 'generate-discount-codes': 'generate-discount-codes', 'list-discount-codes': 'list-discount-codes', 'deactivate-discount-code': 'deactivate-discount-code',
  'track-view': 'track-view', 'stats': 'stats',
  'approve-photographer': 'approve-photographer', 'list-photographers': 'list-photographers',
  'submit-application': 'submit-application', 'list-applications': 'list-applications',
  'review-application': 'review-application', 'invite-status': 'invite-status',
  'create-announcement': 'create-announcement', 'list-announcements': 'list-announcements',
  'mark-announcements-read': 'mark-announcements-read',
  // Notificaciones push web (2026-11-30).
  'push-subscribe': 'push-subscribe', 'push-unsubscribe': 'push-unsubscribe',
  'push-test': 'push-test', 'push-status': 'push-status',
  // Recompensas (2026-11-20): referidos + primeros 100 atletas.
  'rewards': 'rewards', 'rewards-check': 'rewards-check', 'referral-info': 'referral-info',
  'set-payout-clabe': 'set-payout-clabe', 'payouts-summary': 'payouts-summary',
  'payouts-mark-paid': 'payouts-mark-paid', 'payouts-history': 'payouts-history',
  'my-earnings': 'my-earnings',
  'request-quality': 'request-quality', 'quality-requests': 'quality-requests', 'quality-request-sent': 'quality-request-sent',
  'suggest-event': 'suggest-event', 'event-suggestions': 'event-suggestions', 'review-event-suggestion': 'review-event-suggestion',
  'join-event': 'join-event', 'leave-event': 'leave-event',
  'event-participants': 'event-participants',
  'set-display-name': 'set-display-name', 'set-my-event-price': 'set-my-event-price', 'set-package-price': 'set-package-price',
  // Planes de fotógrafo (2026-11-24).
  'plan-status': 'plan-status', 'plan-select': 'plan-select', 'extra-block-buy': 'extra-block-buy',
  'plan-payment-create': 'plan-payment-create', 'plan-payment-status': 'plan-payment-status',
  'plan-payment-mark-paid': 'plan-payment-mark-paid', 'plan-payments': 'plan-payments',
  // Inscripciones a carreras (v1, 2026-11-29)
  'approve-organizer': 'approve-organizer', 'set-organizer-whatsapp': 'set-organizer-whatsapp', 'set-organizer-payment': 'set-organizer-payment', 'list-organizers': 'list-organizers', 'count-users': 'count-users',
  'race-create': 'race-create', 'race-update': 'race-update', 'race-delete': 'race-delete', 'races': 'races', 'race-get': 'race-get',
  'race-cover-upload': 'race-cover-upload',
  'registration-checkout-create': 'registration-checkout-create', 'registration-checkout-status': 'registration-checkout-status', 'registration-waiver': 'registration-waiver', 'my-registrations': 'my-registrations',
  'race-coupon-create': 'race-coupon-create', 'list-race-coupons': 'list-race-coupons', 'deactivate-race-coupon': 'deactivate-race-coupon', 'validate-race-coupon': 'validate-race-coupon',
  'registration-ticket': 'registration-ticket', 'kit-deliver': 'kit-deliver', 'registration-manual': 'registration-manual', 'registration-import': 'registration-import',
  'onsite-sale': 'onsite-sale',
  // Cuota de venta en sitio por Clip (2026-12-09).
  'onsite-fee-status': 'onsite-fee-status', 'onsite-fee-create': 'onsite-fee-create',
  'onsite-fee-mark-paid': 'onsite-fee-mark-paid', 'onsite-fee-payments': 'onsite-fee-payments',
  'race-result-set': 'race-result-set', 'race-results-import': 'race-results-import', 'race-results-publish': 'race-results-publish', 'race-results': 'race-results', 'registration-certificate': 'registration-certificate',
  // Cronometraje QR privado (2026-12-10): evento de prueba, solo el dueño.
  'timing-events': 'timing-events', 'timing-event-create': 'timing-event-create', 'timing-event-update': 'timing-event-update', 'timing-event-get': 'timing-event-get', 'timing-event-delete': 'timing-event-delete',
  'timing-runners-generate': 'timing-runners-generate', 'timing-runner-add': 'timing-runner-add', 'timing-runner-update': 'timing-runner-update', 'timing-runner-delete': 'timing-runner-delete', 'timing-runners-bulk': 'timing-runners-bulk',
  'timing-scan': 'timing-scan', 'timing-scan-delete': 'timing-scan-delete', 'timing-event-finish': 'timing-event-finish', 'timing-event-start': 'timing-event-start', 'timing-share': 'timing-share', 'timing-results': 'timing-results',
  // Consulta pública de tiempos (2026-12-11): página ?tiempos=1.
  'timing-public-events': 'timing-public-events', 'timing-public-result': 'timing-public-result',
  'virtual-join': 'virtual-join', 'virtual-update': 'virtual-update', 'virtual-state': 'virtual-state',
  'virtual-challenge-state': 'virtual-challenge-state', 'virtual-challenge-segment': 'virtual-challenge-segment',
  'virtual-challenge-enroll': 'virtual-challenge-enroll',
  'virtual-challenge-remove': 'virtual-challenge-remove',
  'virtual-challenge-progress': 'virtual-challenge-progress',
  'virtual-challenge-manual-segment': 'virtual-challenge-manual-segment',
  // Solicitud de cronometraje QR desde carreras (2026-12-11).
  'timing-requests': 'timing-requests', 'timing-request-activate': 'timing-request-activate', 'timing-request-reject': 'timing-request-reject',
  'photo-requests': 'photo-requests', 'photo-request-activate': 'photo-request-activate', 'photo-request-reject': 'photo-request-reject',
  'organizer-races': 'organizer-races', 'race-registrations': 'race-registrations',
  'organizer-payout-request': 'organizer-payout-request', 'organizer-payouts': 'organizer-payouts',
  'organizer-payout-requests': 'organizer-payout-requests', 'organizer-payout-mark-paid': 'organizer-payout-mark-paid',
  'organizer-payout-receipt-upload': 'organizer-payout-receipt-upload',
  // NOTA: la ruta simulada 'purchase' se eliminó a propósito: con Clip
  // real, cualquiera podría llamar /api/purchase y descargar sin pagar.
  // El cobro real es POST /api/checkout-create.
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 12 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function escAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
// Reemplaza las etiquetas Open Graph por defecto por las del referido
// (og:title, og:description, og:url; la imagen es la misma siempre) o
// por las del álbum (?event=: título, descripción, url e IMAGEN de la
// portada, con sus dimensiones reales cuando se conocen). Si alguna
// etiqueta no está en el HTML, se deja como está (no rompe).
// Vista previa del subdominio de inscripciones (2026-12-17): al mandar
// el link de carreras.onlyclick.com.mx por WhatsApp salía la tarjeta de
// fotos ("Encuentra tus fotos por dorsal") porque public/index.html trae
// esas etiquetas para todos los dominios. Solo ese host cambia; el
// dominio principal y las tiendas de fotógrafo (*.onlyclick.com.mx)
// quedan como están.
const CARRERAS_OG = {
  siteName: 'OnlyClick Carreras',
  title: 'OnlyClick Carreras — Inscríbete a tu carrera',
  description: 'Inscripciones en línea a carreras: aparta tu lugar, recibe tu QR para recoger tu kit y consulta tu dorsal. Inscríbete en minutos.',
  url: 'https://carreras.onlyclick.com.mx/',
  image: 'https://carreras.onlyclick.com.mx/fondo-carreras.jpg',
  imageWidth: 1600,
  imageHeight: 800,
};
function injectOg(html, og) {
  let out = String(html);
  if (og.siteName) out = out.replace(/(<meta property="og:site_name" content=")[^"]*(")/, (m, p1, p2) => p1 + escAttr(og.siteName) + p2);
  out = out.replace(/(<meta property="og:title" content=")[^"]*(")/, (m, p1, p2) => p1 + escAttr(og.title) + p2);
  out = out.replace(/(<meta property="og:description" content=")[^"]*(")/, (m, p1, p2) => p1 + escAttr(og.description) + p2);
  out = out.replace(/(<meta property="og:url" content=")[^"]*(")/, (m, p1, p2) => p1 + escAttr(og.url) + p2);
  if (og.image) {
    out = out.replace(/(<meta property="og:image" content=")[^"]*(")/, (m, p1, p2) => p1 + escAttr(og.image) + p2);
    if (og.imageWidth != null && og.imageHeight != null) {
      out = out.replace(/(<meta property="og:image:width" content=")[^"]*(")/, (m, p1, p2) => p1 + og.imageWidth + p2);
      out = out.replace(/(<meta property="og:image:height" content=")[^"]*(")/, (m, p1, p2) => p1 + og.imageHeight + p2);
    }
  }
  return out;
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || 'local';
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const query = Object.fromEntries(url.searchParams.entries());

    if (url.pathname === '/api/photo') {
      const result = await dispatch('photo-file', { body: {}, query, ip: clientIp(req), token: tokenFromReq({ ...req, query, headers: req.headers }) });
      res.writeHead(200, {
        'Content-Type': result.file.mimeType,
        'Content-Disposition': result.file.inline ? 'inline' : `attachment; filename="${result.file.filename}"`,
        'Content-Length': result.file.bytes.length,
        // Caché del edge (Vercel): `s-maxage` es lo que lee la CDN;
        // `max-age` solo lo lee el navegador. Solo se cachea cuando los
        // bytes NO dependen de quién pide (lo decide photoFile en
        // handlers.js: miniatura siempre, completa solo en evento gratis).
        // La vista previa y la descarga de un evento de pago llevan
        // `no-store`: la misma URL da miniatura u original según quién
        // pide, y guardarla en el edge filtraría el original o serviría
        // la miniatura a quien compró. ESTE es el servidor que corre en
        // vivo en Vercel (server.js es el entrypoint); api/photo.js es
        // solo el equivalente local y NO se ejecuta en producción.
        'Cache-Control': result.file.cacheable ? 'public, max-age=86400, s-maxage=86400, immutable' : 'private, max-age=0, no-store',
      });
      return res.end(result.file.bytes);
    }

    if (url.pathname === '/api/cover') {
      const result = await dispatch('cover-file', { body: {}, query, ip: clientIp(req), token: tokenFromReq({ ...req, query, headers: req.headers }) });
      res.writeHead(200, {
        'Content-Type': result.file.mimeType,
        'Content-Disposition': 'inline',
        'Content-Length': result.file.bytes.length,
        // Portada: igual para todos los que ven el evento (el álbum
        // oculto exige token en la URL, así que su clave de caché es
        // solo del dueño). Sin `immutable`: la portada sí se puede
        // cambiar; el navegador revalida cada hora y el edge la guarda
        // un día. (Igual que arriba: en vivo corre este server.js, no
        // api/cover.js.)
        'Cache-Control': 'public, max-age=3600, s-maxage=86400',
      });
      return res.end(result.file.bytes);
    }

    // Portada de una carrera de inscripción (v1.1): pública, igual que
    // la de los álbumes. La subida es POST /api/race-cover-upload.
    // Carrera oculta: el token va en la URL y no se cachea (lo decide
    // raceCoverFile en handlers.js con cacheable).
    if (url.pathname === '/api/race-cover') {
      const result = await dispatch('race-cover-file', { body: {}, query, ip: clientIp(req), token: tokenFromReq({ ...req, query, headers: req.headers }) });
      res.writeHead(200, {
        'Content-Type': result.file.mimeType,
        'Content-Disposition': 'inline',
        'Content-Length': result.file.bytes.length,
        'Cache-Control': result.file.cacheable ? 'public, max-age=3600, s-maxage=86400' : 'private, max-age=0, no-store',
      });
      return res.end(result.file.bytes);
    }

    // Comprobante de pago a un organizador (2026-11-29): PRIVADO, no
    // público como la portada. Solo el dueño o el organizador dueño de
    // ese pago (lo decide handlers.js); el token va en la URL (?token=)
    // porque un <img> no manda el header Bearer. Sin caché de ningún
    // tipo: la misma URL da 403 a quien no sea el dueño, y la captura
    // puede mostrar CLABE y cuentas del banco.
    if (url.pathname === '/api/organizer-payout-receipt') {
      const result = await dispatch('organizer-payout-receipt-file', { body: {}, query, ip: clientIp(req), token: tokenFromReq({ ...req, query, headers: req.headers }) });
      res.writeHead(200, {
        'Content-Type': result.file.mimeType,
        'Content-Disposition': 'inline',
        'Content-Length': result.file.bytes.length,
        'Cache-Control': 'private, max-age=0, no-store',
      });
      return res.end(result.file.bytes);
    }

    // Regreso desde Clip tras el pago: verifica con Clip y redirige al
    // corredor a la foto (no devuelve JSON: el navegador viene de Clip).
    if (url.pathname === '/api/checkout-return') {
      const result = await dispatch('checkout-return', { body: {}, query, ip: clientIp(req), token: tokenFromReq({ ...req, query, headers: req.headers }) });
      if (result.redirect) { res.writeHead(302, { Location: result.redirect }); return res.end(); }
      res.writeHead(result.status || 200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result.data));
    }

    if (url.pathname.startsWith('/api/')) {
      const name = url.pathname.slice(5).replace(/\/$/, '');
      const route = ROUTES[name];
      if (!route) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Ruta no encontrada.' })); }
      const body = req.method === 'POST' ? await readBody(req) : {};
      const result = await dispatch(route, { body, query, ip: clientIp(req), token: tokenFromReq({ ...req, body, query, headers: req.headers }) });
      if (result.file) {
        res.writeHead(result.status || 200, {
          'Content-Type': result.file.mimeType,
          'Content-Disposition': result.file.inline ? 'inline' : `attachment; filename="${result.file.filename}"`,
          'Content-Length': result.file.bytes.length,
          // cacheControl propio cuando el handler lo pide (ej. fondo del
          // hero: 1 hora, rota a diario; no el immutable de un día).
          'Cache-Control': result.file.cacheControl || (result.file.cacheable ? 'public, max-age=86400, s-maxage=86400, immutable' : 'private, max-age=0, no-store'),
        });
        return res.end(result.file.bytes);
      }
      res.writeHead(result.status || 200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result.data));
    }

    // Archivos estáticos. Fallback SPA: cualquier ruta que no sea un
    // archivo ni /api/* (ej. el enlace bonito de carrera /<slug> del
    // subdominio carreras.onlyclick.com.mx, 2026-12-11) sirve
    // public/index.html y la app abre la vista que toca; sin esto el
    // enlace bonito daría 404 en producción.
    let file = url.pathname === '/' ? 'index.html' : url.pathname === '/virtual' ? 'virtual.html' : url.pathname === '/virtuales' ? 'virtuales.html' : url.pathname.slice(1);
    file = path.join(PUBLIC, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
    // Vista previa Open Graph con ?ref= o ?event= (2026-11-20 / 2026-11-28):
    // Facebook arma la vista previa del link con las etiquetas de la
    // página. Solo se inyecta cuando viene ?ref= (link de referido) o
    // ?event= (link de álbum: título y PORTADA del evento); sin ellos,
    // la página se sirve igual que siempre. El parámetro &compartir=
    // (primeros100 o referidos) dice QUÉ tarjeta se compartió y cambia
    // la vista previa (ver ogMetaForRef); sin él, la vista previa es la
    // de siempre. Sin caché agresiva: cada link tiene sus propias
    // etiquetas y Facebook debe leer las nuevas. Si algo falla, cae al
    // envío normal de abajo (la página nunca se rompe).
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase().split(':')[0];
    const esCarreras = host === 'carreras.onlyclick.com.mx';
    if (path.basename(file) === 'index.html' && (query.ref || query.event || esCarreras)) {
      try {
        const og = query.event ? await ogMetaForEvent(query.event)
          : query.ref ? await ogMetaForRef(query.ref, undefined, query.compartir)
          : CARRERAS_OG;
        const html = injectOg(fs.readFileSync(file, 'utf8'), og);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, max-age=0, no-cache' });
        return res.end(html);
      } catch (_) { /* envío normal */ }
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message || 'Error del servidor.' }));
  }
});

server.listen(PORT, () => console.log(`OnlyClick local en http://localhost:${PORT}`));
