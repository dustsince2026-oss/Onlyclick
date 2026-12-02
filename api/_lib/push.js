'use strict';
// Notificaciones push web (Web Push) SIN librerías: solo node:crypto.
// Implementa RFC 8292 (VAPID, JWT ES256) + RFC 8291 (cifrado de payload
// aes128gcm con ECDH P-256 + HKDF + AES-128-GCM). Nada de `web-push`:
// el repo no tiene package.json y solo usa módulos built-in de Node.
//
// Llaves VAPID (par P-256, generado 2026-11-30):
// - La PÚBLICA va en public/app.js (es pública por diseño) y en la
//   variable de entorno VAPID_PUBLIC_KEY.
// - La PRIVADA NUNCA va en el repo: solo en Vercel como variable de
//   entorno VAPID_PRIVATE_KEY (y en ~/workspace/onlyclick-vapid/).
// - VAPID_SUBJECT = mailto:dust.since2026@gmail.com.
// Sin las tres variables, el envío es no-op (se registra una sola vez)
// y NADA se rompe: la campanita y los correos siguen como siempre.
const crypto = require('crypto');

const VAPID_SUBJECT_DEFAULT = 'mailto:dust.since2026@gmail.com';
// aes128gcm (RFC 8291): el registro cifrado lleva hasta 4096 bytes.
const RECORD_SIZE = 4096;

let _vapidMissingLogged = false;

// ---- Utilidades base64url ----
function b64urlEncode(buf) { return Buffer.from(buf).toString('base64url'); }
function b64urlDecode(s) { return Buffer.from(String(s || ''), 'base64url'); }

// ---- ECDSA: DER <-> raw (JWS usa R||S crudo, Node firma en DER) ----
function derToRaw(der) {
  // 0x30 len 0x02 lenR R 0x02 lenS S
  let off = 0;
  if (der[off++] !== 0x30) throw new Error('Firma DER inválida');
  let len = der[off++];
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = (len << 8) | der[off++]; }
  if (der[off++] !== 0x02) throw new Error('Firma DER inválida');
  const lenR = der[off++];
  let r = der.slice(off, off + lenR); off += lenR;
  if (der[off++] !== 0x02) throw new Error('Firma DER inválida');
  const lenS = der[off++];
  let s = der.slice(off, off + lenS);
  // Quita el 0x00 de relleno de los enteros positivos y rellena a 32.
  if (r.length === 33 && r[0] === 0) r = r.slice(1);
  if (s.length === 33 && s[0] === 0) s = s.slice(1);
  const out = Buffer.alloc(64);
  r.copy(out, 32 - r.length);
  s.copy(out, 64 - s.length);
  return out;
}
function rawToDer(raw) {
  const r = raw.slice(0, 32);
  const s = raw.slice(32, 64);
  const encInt = (b) => {
    let v = Buffer.from(b);
    while (v.length > 1 && v[0] === 0) v = v.slice(1);
    if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
    return Buffer.concat([Buffer.from([0x02, v.length]), v]);
  };
  const ri = encInt(r), si = encInt(s);
  const body = Buffer.concat([ri, si]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

// ---- Llaves VAPID desde variables de entorno ----
// La privada se guarda como el escalar de 32 bytes en base64url (como
// la genera `web-push`); el punto público se deriva con ECDH. La
// pública se guarda como el punto sin comprimir (65 bytes) en base64url.
function vapidConfig() {
  const pub = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const priv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const sub = String(process.env.VAPID_SUBJECT || VAPID_SUBJECT_DEFAULT).trim();
  if (!pub || !priv || !sub) {
    if (!_vapidMissingLogged) {
      _vapidMissingLogged = true;
      console.error('[push] Sin llaves VAPID (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT): las notificaciones push quedan apagadas, nada se rompe.');
    }
    return null;
  }
  try {
    const pubRaw = b64urlDecode(pub);
    if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) throw new Error('VAPID_PUBLIC_KEY debe ser el punto P-256 sin comprimir (65 bytes) en base64url.');
    const privRaw = b64urlDecode(priv);
    if (privRaw.length !== 32) throw new Error('VAPID_PRIVATE_KEY debe ser el escalar de 32 bytes en base64url.');
    // La privada debe corresponder a la pública: se deriva el punto.
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privRaw);
    const derived = ecdh.getPublicKey();
    if (!derived.equals(pubRaw)) throw new Error('VAPID_PRIVATE_KEY no corresponde a VAPID_PUBLIC_KEY.');
    return {
      subject: sub,
      publicKeyRaw: pubRaw,
      privateKeyRaw: privRaw,
      publicJwk: { kty: 'EC', crv: 'P-256', x: b64urlEncode(pubRaw.slice(1, 33)), y: b64urlEncode(pubRaw.slice(33, 65)) },
    };
  } catch (e) {
    if (!_vapidMissingLogged) {
      _vapidMissingLogged = true;
      console.error('[push] Llaves VAPID inválidas: ' + (e.message || e) + ' — las notificaciones push quedan apagadas.');
    }
    return null;
  }
}

// ---- JWT VAPID (RFC 8292) ----
function buildVapidJwt(cfg, audience, nowSec) {
  const now = nowSec != null ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = { aud: audience, exp: now + 12 * 60 * 60, sub: cfg.subject };
  const input = b64urlEncode(JSON.stringify(header)) + '.' + b64urlEncode(JSON.stringify(payload));
  const privKey = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: cfg.publicJwk.x, y: cfg.publicJwk.y, d: b64urlEncode(cfg.privateKeyRaw) }, format: 'jwk' });
  const der = crypto.sign('sha256', Buffer.from(input), privKey);
  return input + '.' + b64urlEncode(derToRaw(der));
}
// Verificación del JWT (para tests y depuración; el push server real
// la hace en su lado). Devuelve el payload o lanza.
function verifyVapidJwt(token, publicKeyB64url) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('JWT inválido');
  const pubRaw = b64urlDecode(publicKeyB64url);
  const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64urlEncode(pubRaw.slice(1, 33)), y: b64urlEncode(pubRaw.slice(33, 65)) }, format: 'jwk' });
  const ok = crypto.verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), pubKey, rawToDer(b64urlDecode(parts[2])));
  if (!ok) throw new Error('Firma del JWT inválida');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

// ---- HKDF (RFC 5869, SHA-256) ----
function hkdfExtract(salt, ikm) { return crypto.createHmac('sha256', salt).update(ikm).digest(); }
function hkdfExpand(prk, info, len) {
  let out = Buffer.alloc(0);
  let t = Buffer.alloc(0);
  let i = 1;
  while (out.length < len) {
    t = crypto.createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    out = Buffer.concat([out, t]);
    i++;
  }
  return out.slice(0, len);
}

// ---- Cifrado de payload aes128gcm (RFC 8291) ----
// subscription: { p256dh, auth } en base64url (los del navegador).
// Devuelve el registro completo: salt(16) || rs(4) || keyidLen(1) ||
// llave pública efímera(65) || ciphertext+tag(16).
function encryptPayload(subscription, plaintext) {
  const peerPub = b64urlDecode(subscription.p256dh);
  const authSecret = b64urlDecode(subscription.auth);
  if (peerPub.length !== 65 || peerPub[0] !== 0x04) throw new Error('p256dh inválido: debe ser el punto P-256 sin comprimir (65 bytes).');
  if (authSecret.length < 16) throw new Error('auth inválido: debe tener al menos 16 bytes.');
  const salt = crypto.randomBytes(16);
  const local = crypto.createECDH('prime256v1');
  local.generateKeys();
  const sharedSecret = local.computeSecret(peerPub);
  const prk = hkdfExtract(authSecret, sharedSecret);
  const cekInfo = Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0])]);
  const nonceInfo = Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0])]);
  const cek = hkdfExpand(prk, cekInfo, 16);
  const nonce = hkdfExpand(prk, nonceInfo, 12);
  // El texto lleva al final el byte delimitador 0x02 (sin relleno extra).
  const plain = Buffer.concat([Buffer.from(plaintext, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const pubRaw = local.getPublicKey();
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = pubRaw.length;
  return Buffer.concat([header, pubRaw, ct]);
}
// Inverso de encryptPayload, para verificar el round-trip en tests (y
// depurar): descifra con la llave privada de la suscripción.
function decryptPayload(subscriptionPrivateRaw, encrypted) {
  const salt = encrypted.slice(0, 16);
  const rs = encrypted.readUInt32BE(16);
  const keyIdLen = encrypted[20];
  const peerPub = encrypted.slice(21, 21 + keyIdLen);
  const ct = encrypted.slice(21 + keyIdLen);
  // subscriptionPrivateRaw: { d (32 bytes), auth (16+ bytes) }.
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(subscriptionPrivateRaw.d, 'base64url'));
  const sharedSecret = ecdh.computeSecret(peerPub);
  const authSecret = b64urlDecode(subscriptionPrivateRaw.auth);
  const prk = hkdfExtract(authSecret, sharedSecret);
  const cek = hkdfExpand(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0])]), 16);
  const nonce = hkdfExpand(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0])]), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ct.slice(-16));
  const plain = Buffer.concat([decipher.update(ct.slice(0, -16)), decipher.final()]);
  if (plain[plain.length - 1] !== 0x02) throw new Error('Delimitador de relleno inválido');
  return plain.slice(0, -1).toString('utf8');
}

// ---- Envío a UNA suscripción ----
// Devuelve { ok: true } o { ok: false, status, gone: true|false }.
// `gone` = el endpoint ya no existe (410/404): hay que borrar la fila.
async function sendPushToSubscription(subscription, payload) {
  const cfg = vapidConfig();
  if (!cfg) return { ok: false, status: 0, gone: false, disabled: true };
  const endpoint = String(subscription.endpoint || '');
  if (!/^https:\/\//.test(endpoint)) return { ok: false, status: 0, gone: false, error: 'endpoint inválido' };
  const audience = new URL(endpoint).origin;
  const jwt = buildVapidJwt(cfg, audience);
  const body = encryptPayload(subscription, JSON.stringify(payload));
  const headers = {
    'Authorization': 'vapid t=' + jwt + ', k=' + b64urlEncode(cfg.publicKeyRaw),
    'Crypto-Key': 'dh=' + b64urlEncode(body.slice(21, 86)) + ';p256ecdsa=' + b64urlEncode(cfg.publicKeyRaw),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    'TTL': '86400',
  };
  let res;
  try {
    res = await fetch(endpoint, { method: 'POST', headers, body });
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: e.message || String(e) };
  }
  // FCM (endpoint legacy /fcm/send) contesta HTTP 200 aunque el mensaje
  // NO se haya entregado: el éxito real va en el cuerpo JSON
  // {success:1,failure:0} o {success:0,failure:1,results:[{error:'...'}]}.
  // Sin leer el cuerpo, un rechazo se contaba como "enviado" (2026-12-01:
  // el teléfono decía "enviada a 1 suscripción" y nunca sonaba, y la
  // tablet tampoco, con 2 suscripciones frescas).
  let bodyText = '';
  try { bodyText = await res.text(); } catch (_) { bodyText = ''; }
  if (res.ok || (res.status >= 200 && res.status < 300)) {
    let fcm = null;
    try { fcm = JSON.parse(bodyText); } catch (_) { fcm = null; }
    if (fcm && typeof fcm.failure === 'number' && fcm.failure > 0) {
      const errStr = (fcm.results && fcm.results[0] && fcm.results[0].error) || 'rechazado por FCM';
      const gone = /InvalidRegistration|NotRegistered|MismatchSenderId/i.test(String(errStr));
      console.error('[push] FCM rechazó el envío (' + res.status + '): ' + String(errStr).slice(0, 120) + ' — endpoint ' + String(endpoint).slice(0, 60));
      return { ok: false, status: res.status, gone, error: String(errStr) };
    }
    return { ok: true, status: res.status };
  }
  console.error('[push] envío fallido (' + res.status + '): ' + String(bodyText).slice(0, 200) + ' — endpoint ' + String(endpoint).slice(0, 60));
  return { ok: false, status: res.status, gone: res.status === 410 || res.status === 404 };
}

// ---- Envío a TODAS las suscripciones de un usuario ----
// NUNCA lanza: si no hay llaves, si no hay suscripciones o si el envío
// falla, solo se registra y se devuelve el resumen. Las suscripciones
// muertas (410/404) se borran solas para no reintentarlas siempre.
async function sendPushToUser(store, userId, payload) {
  const summary = { sent: 0, failed: 0, removed: 0, disabled: false };
  try {
    const cfg = vapidConfig();
    if (!cfg) { summary.disabled = true; return summary; }
    const subs = await store.listPushSubscriptions(userId);
    if (!subs || !subs.length) return summary;
    for (const sub of subs) {
      try {
        const r = await sendPushToSubscription(sub, payload);
        if (r.ok) { summary.sent++; continue; }
        summary.failed++;
        if (r.gone) {
          try { await store.deletePushSubscriptionByEndpoint(sub.endpoint); summary.removed++; }
          catch (e) { console.error('[push] no se pudo borrar la suscripción muerta: ' + (e.message || e)); }
        } else if (r.status) {
          console.error('[push] envío fallido (' + r.status + ') a ' + String(sub.endpoint || '').slice(0, 60));
        }
      } catch (e) {
        summary.failed++;
        console.error('[push] error enviando a ' + String(sub.endpoint || '').slice(0, 60) + ': ' + (e.message || e));
      }
    }
    return summary;
  } catch (e) {
    console.error('[push] sendPushToUser: ' + (e.message || e));
    return summary;
  }
}

module.exports = {
  vapidConfig, buildVapidJwt, verifyVapidJwt,
  encryptPayload, decryptPayload,
  sendPushToSubscription, sendPushToUser,
  VAPID_SUBJECT_DEFAULT, RECORD_SIZE,
};
