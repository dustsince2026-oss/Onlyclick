// Pruebas del botón flotante de Ayuda con preguntas frecuentes (jsdom).
// Carga public/index.html + public/app.js como <script> clásico (igual
// que el navegador), con fetch simulado. Comprueba:
//  1) El botón #helpBtn existe y dice Ayuda; está a la izquierda
//     (left:16px) mientras el de "volver arriba" está a la derecha
//     (right:16px): no se tapan.
//  2) Al picar Ayuda se abre el modal con las 10 preguntas y respuestas
//     exactas, en acordeón.
//  3) El buscador filtra por pregunta o respuesta y avisa si no hay nada.
//  4) El acordeón abre y cierra al picar la pregunta.
//  5) El botón de WhatsApp abre el chat de Orlan con el mensaje exacto.
//  6) El modal se cierra con la X, con Cerrar y picando fuera (overlay).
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

const EV3 = { id: 3, photographerId: 1, name: 'Triatlon/Duatlón TRIJEX', sport: 'Carrera', eventDate: '2026-11-15', location: 'Ensenada', freeMode: true, priceMxn: 20, photoCount: 10 };

const EXPECTED = [
  ['¿Cómo busco mis fotos por número de dorsal?', 'En el álbum, pica «Buscar por selfie o dorsal», escribe tu número de dorsal y te salen solo tus fotos, sin revisar una por una.'],
  ['¿Cómo busco mis fotos por selfie?', 'En el álbum, pica «Buscar por selfie o dorsal», luego «Por selfie»: tómate una foto o elige una de tu galería. Tu selfie solo se usa para buscar, no se guarda.'],
  ['¿Cuánto cuesta cada foto?', 'El precio lo pone el fotógrafo de cada evento y se ve en la foto.'],
  ['¿Cómo pago?', 'Con tarjeta, en OXXO o en efectivo, a través de Clip, de forma segura. Cuando se confirma tu pago te llega un aviso.'],
  ['Ya pagué, ¿dónde descargo mis fotos?', 'En «Mis fotos», ahí están todas las que compraste, listas para descargar.'],
  ['¿Cuánto tiempo están mis fotos en la app?', '60 días después del evento. Cuando falten 15 días o menos te avisamos en «Mis fotos» para que las descargues antes de que se borren.'],
  ['Busqué mi dorsal y no salió nada, ¿qué hago?', 'Puede ser que tu número no se vea en la foto o que el fotógrafo aún no suba todas las fotos. Prueba buscando por selfie.'],
  ['¿Puedo comprar varias fotos con descuento?', 'Sí: la 4a y 5a foto tienen 20% de descuento, y el paquete de 10 fotos tiene 25% de descuento. El carrito te avisa cuando te falta poco para el paquete.'],
  ['Soy fotógrafo, ¿cómo vendo mis fotos aquí?', 'En el inicio pica «Soy fotógrafo, quiero unirme a OnlyClick» y llena el formulario. Revisamos tu solicitud y te avisamos.'],
  ['¿Cómo creo mi cuenta?', 'Pica «Crear cuenta» y regístrate con tu correo y una contraseña. Para entrar solo necesitas tu correo y contraseña.'],
];
const WA_URL = 'https://wa.me/526444531015?text=' + encodeURIComponent('Hola, tengo una duda sobre OnlyClick.');

function makeMock() {
  return async (url) => {
    const [p] = String(url).split('?');
    if (p === '/api/auth-status') return { ok: true, json: async () => ({ user: null }) };
    if (p === '/api/events') return { ok: true, json: async () => ({ events: [EV3] }) };
    return { ok: true, json: async () => ({}) };
  };
}

async function boot(url) {
  const dom = new JSDOM(html, { url: url || 'https://onlyclick-zeta.vercel.app/', runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  const d = window.document;
  window.fetch = makeMock();
  window.URL.createObjectURL = () => 'blob:fake';
  window.URL.revokeObjectURL = () => {};
  window.confirm = () => true;
  window.alert = () => {};
  window.HTMLElement.prototype.scrollIntoView = function () {};
  const s = d.createElement('script');
  s.textContent = appJs;
  d.body.appendChild(s);
  await sleep(400); // arranque: refreshAuth + loadHome
  return { window, d };
}

(async () => {
  const { window, d } = await boot();
  let openedUrl = null;
  window.open = (url) => { openedUrl = url; return null; };

  const helpBtn = d.getElementById('helpBtn');
  const modal = d.getElementById('helpModal');
  const toTopBtn = d.getElementById('toTopBtn');

  // 1) El botón existe, dice Ayuda y está a la izquierda (el ↑ a la derecha).
  check('botón: existe #helpBtn', !!helpBtn);
  check('botón: dice Ayuda', helpBtn && helpBtn.textContent.includes('Ayuda'), helpBtn && helpBtn.textContent);
  check('botón: es tipo button (no submit)', helpBtn && helpBtn.type === 'button', helpBtn && helpBtn.type);
  const csHelp = helpBtn ? window.getComputedStyle(helpBtn) : null;
  check('botón: está a la izquierda (left 16px)', csHelp && csHelp.left === '16px', csHelp && csHelp.left);
  const csTop = toTopBtn ? window.getComputedStyle(toTopBtn) : null;
  check('botón: el de volver arriba sigue a la derecha (right 16px)', csTop && csTop.right === '16px', csTop && csTop.right);

  // Funciones globales de ayuda. (HELP_FAQ y HELP_WHATSAPP_URL son const
  // del script y no cuelgan de window; su contenido se verifica por el DOM
  // y por el espionaje de window.open más abajo.)
  check('funciones de ayuda son globales', typeof window.openHelpModal === 'function' && typeof window.closeHelpModal === 'function' && typeof window.renderHelpFaq === 'function');

  // 2) Al picar Ayuda se abre el modal con las 10 preguntas exactas.
  check('modal: empieza cerrado', modal && modal.style.display !== 'flex', modal && modal.style.display);
  helpBtn.onclick();
  check('modal: se abre al picar Ayuda', modal.style.display === 'flex', modal.style.display);
  const qs = [...d.querySelectorAll('.help-faq-q')];
  const as = [...d.querySelectorAll('.help-faq-a')];
  check('faq: hay 10 preguntas', qs.length === 10, qs.length);
  check('faq: hay 10 respuestas', as.length === 10, as.length);
  let exact = qs.length === 10 && as.length === 10;
  if (exact) {
    for (let i = 0; i < 10; i++) {
      if (qs[i].textContent !== EXPECTED[i][0] || as[i].textContent !== EXPECTED[i][1]) { exact = false; break; }
    }
  }
  check('faq: preguntas y respuestas son las exactas', exact);
  check('faq: las preguntas son botones no-submit', qs.every(b => b.type === 'button'));

  // 3) El buscador filtra por pregunta o respuesta.
  const search = d.getElementById('helpSearch');
  function typeSearch(t) {
    search.value = t;
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    return [...d.querySelectorAll('.help-faq-q')].map(b => b.textContent);
  }
  let found = typeSearch('selfie');
  // "selfie" está en la 1 (respuesta), la 2 (pregunta y respuesta) y la 7 (respuesta).
  check('buscador: "selfie" deja 3 preguntas', found.length === 3, found);
  check('buscador: "selfie" incluye la de buscar por selfie', found.includes('¿Cómo busco mis fotos por selfie?'));
  found = typeSearch('pago');
  check('buscador: "pago" deja 1 pregunta', found.length === 1, found);
  found = typeSearch('zzzqqq');
  check('buscador: sin coincidencias deja 0', found.length === 0, found);
  check('buscador: sin coincidencias muestra el aviso', d.getElementById('helpNoResults').style.display !== 'none', d.getElementById('helpNoResults').style.display);
  found = typeSearch('');
  check('buscador: al borrar vuelven las 10', found.length === 10, found.length);
  check('buscador: al borrar se esconde el aviso', d.getElementById('helpNoResults').style.display === 'none');

  // 4) El acordeón abre y cierra.
  const q0 = d.querySelectorAll('.help-faq-q')[0];
  const a0 = d.querySelectorAll('.help-faq-a')[0];
  check('acordeón: la respuesta empieza cerrada', !a0.classList.contains('open'));
  q0.onclick();
  check('acordeón: al picar se abre la respuesta', a0.classList.contains('open'));
  q0.onclick();
  check('acordeón: al picar de nuevo se cierra', !a0.classList.contains('open'));

  // 5) El botón de WhatsApp abre el chat de Orlan con el mensaje exacto.
  openedUrl = null;
  d.getElementById('helpWhatsAppBtn').onclick();
  check('whatsapp: abre el link correcto', openedUrl === WA_URL, openedUrl);

  // 6) Cierre: X, botón Cerrar y overlay.
  d.getElementById('helpModalX').onclick();
  check('cierre: la X cierra el modal', modal.style.display === 'none', modal.style.display);
  helpBtn.onclick();
  d.getElementById('helpModalClose').onclick();
  check('cierre: el botón Cerrar cierra el modal', modal.style.display === 'none', modal.style.display);
  helpBtn.onclick();
  modal.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  check('cierre: picar fuera (overlay) cierra el modal', modal.style.display === 'none', modal.style.display);


  // 7) Ayuda por área (2026-12-12): en carreras.onlyclick.com.mx el
  // botón Ayuda abre preguntas de CARRERAS y la fila legal de carreras
  // se ve; en la principal sigue la ayuda de fotos y la fila se oculta.
  check('principal: fila legal de carreras oculta', d.getElementById('legalCarrerasRow').style.display === 'none');
  check('principal: título de ayuda es Ayuda', d.getElementById('helpTitle').textContent === 'Ayuda');
  const c = await boot('https://carreras.onlyclick.com.mx/');
  const cd = c.d;
  let cOpened = null;
  c.window.open = (url) => { cOpened = url; return null; };
  cd.getElementById('helpBtn').onclick();
  check('carreras: título Ayuda de carreras', cd.getElementById('helpTitle').textContent === 'Ayuda de carreras', cd.getElementById('helpTitle').textContent);
  const cqs = [...cd.querySelectorAll('.help-faq-q')].map(b => b.textContent);
  check('carreras: hay 10 preguntas', cqs.length === 10, cqs.length);
  check('carreras: pregunta de inscripción', cqs.includes('¿Cómo me inscribo a una carrera?'));
  check('carreras: pregunta del boleto QR', cqs.includes('¿Dónde está mi boleto con QR?'));
  check('carreras: pregunta de kit', cqs.includes('¿Cómo recojo mi kit?'));
  check('carreras: pregunta de resultados', cqs.includes('¿Cómo veo mis resultados y mi tiempo?'));
  check('carreras: sin preguntas de fotos', !cqs.some(q => q.includes('selfie') || q.includes('descargo mis fotos')), cqs);
  cd.getElementById('helpWhatsAppBtn').onclick();
  check('carreras: WhatsApp con mensaje de carreras', cOpened === 'https://wa.me/526444531015?text=' + encodeURIComponent('Hola, tengo una duda sobre las carreras de OnlyClick.'), cOpened);
  check('carreras: fila legal de carreras visible', cd.getElementById('legalCarrerasRow').style.display !== 'none');
  cd.getElementById('legalCarrerasRow').onclick();
  const legalBody = cd.getElementById('legalModalBody').textContent;
  check('carreras: términos de carreras se abren', cd.getElementById('legalModal').style.display === 'flex' && legalBody.includes('OnlyClick Carreras'));
  check('carreras: términos cubren boleto QR y kits', legalBody.includes('boleto con código QR') && legalBody.includes('entrega de kits'));
  check('carreras: términos cubren carta responsiva', legalBody.includes('carta responsiva'));
  check('carreras: términos cubren reembolsos del organizador', legalBody.includes('Los reembolsos los decide el organizador'));
  check('carreras: términos cubren informativas', legalBody.includes('Inscripción presencial'));
  check('carreras: enlace de términos al pie del calendario', !!cd.getElementById('calendarTermsLink'));
  check('fuente: ruta /terminos-carreras', appJs.includes("legalPath === '/terminos-carreras'"));
  check('fuente: términos de fotos intactos', appJs.includes('Términos y Condiciones — OnlyClick') && appJs.includes('Aviso de Privacidad — OnlyClick'));

  console.log(`\nayuda-faq.test.js: ${pass} pasaron, ${fail} fallaron.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERROR DEL TEST:', e); process.exit(1); });
