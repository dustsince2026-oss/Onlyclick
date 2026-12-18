// Vista previa Open Graph por host (2026-12-17): carreras.onlyclick.com.mx
// debe anunciar inscripciones ("Inscríbete a tu carrera"), no fotos por
// dorsal. El dominio principal y las tiendas de fotógrafo no cambian:
// solo ese host exacto dispara CARRERAS_OG en server.js.
const fs = require('fs');
const path = require('path');

const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ FAIL: ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
}

check('index.html trae por defecto la tarjeta de fotos', /og:title" content="OnlyClick — Encuentra tus fotos por dorsal"/.test(indexHtml));
check('server.js define CARRERAS_OG con la frase de Orlan', /CARRERAS_OG/.test(serverSrc) && serverSrc.includes('OnlyClick Carreras — Inscríbete a tu carrera'));
check('descripción de inscripciones con QR de kit', /Inscripciones en línea a carreras/.test(serverSrc) && /QR para recoger tu kit/.test(serverSrc));
check('imagen verde de carreras ya existente en public', serverSrc.includes('https://carreras.onlyclick.com.mx/fondo-carreras.jpg') && fs.existsSync(path.join(__dirname, '..', 'public', 'fondo-carreras.jpg')));
check('solo el host exacto de carreras cambia (tiendas intactas)', serverSrc.includes("host === 'carreras.onlyclick.com.mx'") && !/endsWith\(['"]\.onlyclick\.com\.mx/.test(serverSrc));
check('?event= y ?ref= siguen teniendo prioridad sobre el host', /query\.event \? await ogMetaForEvent/.test(serverSrc) && /query\.ref \? await ogMetaForRef/.test(serverSrc));

console.log(`\nog-carreras: ${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
