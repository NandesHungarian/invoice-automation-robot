/**
 * ENGLISH SUMMARY
 * Cloudflare Worker. szamlazz.hu (the invoicing service) pushes XML here: invoices,
 * invoices downloaded from the tax authority (NAV) and bank transactions. The Worker answers
 * szamlazz.hu in the format it expects and forwards the payload to the Apps Script web app,
 * which checks the per-company key. Runs on the Cloudflare free tier.
 */
/**
 * worker/index.js
 * ─────────────────────────────────────────────────────
 * Számla-fogadó Cloudflare Worker.
 *
 * A számlázz.hu „Online pénzügyi adatkapcsolat” ide küldi (PUSH, a
 * kiállítás után 15 percen belül) a számlákat XML-ben, a PDF-et base64-ben
 * a <pdf> elemben. A Worker:
 *   1. az X-Szamlazzhu-Key fejléc kulcsával együtt továbbítja az XML-t a
 *      Google Apps Script webappnak. A kulcsot az Apps Script ellenőrzi, mert
 *      ott vannak a cégenkénti kulcsok, és ebből tudja, melyik cég mappájába
 *      mentsen (az Apps Script a fejléceket nem látja, ezért URL-paraméterben
 *      kapja),
 *   2. az Apps Script a Drive-ra ment és a Számlanaplóba ír,
 *   3. CSAK sikeres mentés után válaszol HTTP 200-zal és a számla <id>-jével.
 *      Hiba esetén 5xx — ilyenkor a számlázz.hu 72 órán át újrapróbálja,
 *      tehát átmeneti hiba miatt nem vész el számla.
 *
 * Azért kell ez a köztes réteg, mert a számlázz.hu nem követi az átirányítást
 * (302), az Apps Script webapp pedig mindig átirányít.
 *
 * Formátum: docs.szamlazz.hu/penzugyi-adatkapcsolat (mukodes, bejovo-szamlak,
 * kimeno-szamlak, banki-tranzakciok). Bejövő számla: <szamlabe> gyökér, válasz:
 * szamlabevalasz.xsd; kimenő számla: <szamla> gyökér, válasz: szamlavalasz.xsd;
 * banki tranzakció: <banktranz> gyökér, válasz: banktranzvalasz.xsd. A számlák
 * azonosítója az <alap><id> — a <szallito><id> előbb jön, az NEM az.
 *
 * Beállítandó változók (Cloudflare: Settings → Variables and Secrets):
 *   APPS_SCRIPT_URL    (text)   – az Apps Script webapp /exec URL-je
 *   APPS_SCRIPT_TOKEN  (secret) – az Apps Script TOKEN tulajdonsága
 *
 * Fogadó cím (kimenő, bejövő számlákhoz és banki tranzakciókhoz is ugyanez):
 *   https://<worker-neve>.<fiók>.workers.dev/szamlazz
 */

const VALASZ = {
  szamlabe: 'szamlabevalasz',     // bejövő számla
  szamla: 'szamlavalasz',         // kimenő számla
  banktranz: 'banktranzvalasz',   // banki tranzakció (az Autokasszából, v4.0)
};

/** A gyökérelem neve (névtér-előtag nélkül), pl. „szamlabe”. */
export function rootName(xml) {
  const m = xml.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '').match(/<(?:[\w-]+:)?([\w-]+)[\s>\/]/);
  return m ? m[1] : null;
}

/** A számla azonosítója: <alap><id>…</id></alap>; banki tranzakciónál a gyökér alatti <id>. */
export function extractId(xml) {
  if (rootName(xml) === 'banktranz') {
    const m = xml.match(/<(?:[\w-]+:)?id\b[^>]*>\s*([^<]*?)\s*<\/(?:[\w-]+:)?id>/);
    return m && m[1] ? m[1] : null;
  }
  const alap = xml.match(/<(?:[\w-]+:)?alap\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?alap>/);
  if (!alap) return null;
  const m = alap[1].match(/<(?:[\w-]+:)?id\b[^>]*>\s*([^<]*?)\s*<\/(?:[\w-]+:)?id>/);
  return m && m[1] ? m[1] : null;
}

export function buildResponseXml(root, id, iktatoszam) {
  const valasz = VALASZ[root];
  // banktranzvalasz.xsd: csak egy opcionális <hibakod> — sikernél üres elem
  if (root === 'banktranz') {
    return `<?xml version="1.0" encoding="UTF-8"?><${valasz} xmlns="http://www.szamlazz.hu/${valasz}"></${valasz}>`;
  }
  const ikt = iktatoszam ? `<iktatoszam>${escapeXml(iktatoszam)}</iktatoszam>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<${valasz} xmlns="http://www.szamlazz.hu/${valasz}"><alap><id>${escapeXml(id)}</id>${ikt}</alap></${valasz}>`;
}

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Egyszerű élet-jel, böngészőből is ellenőrizhető
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response('szamla-fogado: ok', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (request.method !== 'POST' || !url.pathname.startsWith('/szamlazz')) {
      return new Response('Not found', { status: 404 });
    }

    // Rossz kulcsra szándékosan nem KEY_ERR-rel válaszolunk: az a számlázz.hu
    // oldalon megszüntetné a kapcsolatot. Így egy elírt beállítás javítható,
    // a számlázz.hu 72 órán át újrapróbálja. A hossz-ellenőrzés csak előszűrő,
    // hogy a nyilvánvalóan idegen kérések el se jussanak az Apps Scriptig.
    const key = request.headers.get('X-Szamlazzhu-Key') || '';
    if (key.length < 10 || key.length > 40) return new Response('Forbidden', { status: 403 });

    const xml = await request.text();
    const root = rootName(xml);
    if (!VALASZ[root]) return new Response(`Unsupported document: ${root}`, { status: 400 });
    const id = extractId(xml);
    if (!id) return new Response('Missing <alap><id>', { status: 400 });

    let result;
    try {
      const target = `${env.APPS_SCRIPT_URL}?token=${encodeURIComponent(env.APPS_SCRIPT_TOKEN || '')}` +
        `&key=${encodeURIComponent(key)}`;
      const res = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: xml,
        redirect: 'follow',
      });
      result = await res.json();
    } catch (err) {
      return new Response(`Upstream error: ${err}`, { status: 502 });
    }

    if (result && result.error === 'unknown key') return new Response('Forbidden', { status: 403 });
    if (!result || !result.ok) {
      return new Response(`Save failed: ${(result && result.error) || 'unknown'}`, { status: 500 });
    }

    return new Response(buildResponseXml(root, id, result.iktatoszam), {
      status: 200,
      headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    });
  },
};
