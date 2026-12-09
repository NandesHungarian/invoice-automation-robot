// teszt-betolto.mjs — a betöltő (Betolto.gs) ellenőrzése utánzott Google-szolgáltatásokkal
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const betolto = fs.readFileSync(dir + 'apps-script/Betolto.gs', 'utf8');
const kod = fs.readFileSync(dir + 'apps-script/Code.gs', 'utf8');

function kornyezet(github) {
  const cacheTar = {}, props = { GITHUB_TOKEN: 'gh' }, drive = {}, naplo = [];
  let githubHivas = 0;
  const ctx = {
    CacheService: { getScriptCache: () => ({
      get: (k) => cacheTar[k] ?? null, put: (k, v) => { cacheTar[k] = v; },
      getAll: (ks) => Object.fromEntries(ks.filter(k => k in cacheTar).map(k => [k, cacheTar[k]])),
      putAll: (o) => Object.assign(cacheTar, o),
    }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    UrlFetchApp: { fetch: (url) => { githubHivas++; const [c, t] = github(url); return { getResponseCode: () => c, getContentText: () => t }; } },
    DriveApp: {
      createFile: (n, t) => { drive.f1 = t; return { getId: () => 'f1' }; },
      getFileById: (id) => { if (!(id in drive)) throw new Error('nincs'); return {
        isTrashed: () => false, setContent: (t) => { drive[id] = t; }, getBlob: () => ({ getDataAsString: () => drive[id] }) }; },
    },
    Utilities: { base64Encode: (x) => String(x).length + ':' + String(x).slice(-50), computeDigest: (a, s) => s, DigestAlgorithm: {}, Charset: {} },
    ContentService: { createTextOutput: (s) => ({ setMimeType: () => s }), MimeType: { JSON: 'json' } },
    Logger: { log: (s) => naplo.push(String(s)) },
  };
  vm.createContext(ctx);
  vm.runInContext(betolto, ctx);
  return { ctx, cacheTar, props, drive, naplo, hivasok: () => githubHivas };
}

const jo = (url) => url.includes('/commits') ? [200, JSON.stringify([{ commit: { message: 'x', committer: { date: 'd' } } }])] : [200, kod];

// 1. letölti, lefuttatja, a webalkalmazás válaszol
{
  const k = kornyezet(jo);
  assert.equal(k.ctx.doGet(), JSON.stringify({ ok: true, service: 'szamla-robot' }));
  assert.equal(k.drive.f1, kod, 'a Drive-ra is elmenti');
  assert.ok(Number(k.cacheTar.KOD_DB) >= 2, 'darabolva kerül a gyorsítótárba');
  // minden burkoló függvény létezik a robotban
  const nevek = [...betolto.matchAll(/^function (\w+)\(.*robot_\((?:'friss')?\)\.(\w+)\(/gm)];
  assert.ok(nevek.length >= 13);
  const robot = k.ctx.robot_();
  nevek.forEach(([, kulso, belso]) => { assert.equal(kulso, belso); assert.equal(typeof robot[belso], 'function', belso); });
  // 10 percen belül nem kérdezi újra a GitHubot (új futás = új környezet, ugyanaz a gyorsítótár)
  const elotte = k.hivasok();
  vm.runInContext('ROBOT_ = null', k.ctx);
  k.ctx.doGet();
  assert.equal(k.hivasok(), elotte, 'gyorsítótárból fut');
}

// 2. GitHub nem elérhető → a Drive-os másolattal fut
{
  const k = kornyezet(() => [500, '']);
  k.props.KOD_FAJL = 'f1'; k.drive.f1 = kod;
  assert.equal(k.ctx.doGet(), JSON.stringify({ ok: true, service: 'szamla-robot' }));
  assert.ok(k.naplo.some(s => /utolsó jó kóddal/.test(s)));
}

// 3. hibás kód a GitHubon → nem vált át, a régivel fut; kézi frissítésnél hibát jelez
{
  const k = kornyezet(jo);
  k.ctx.doGet();
  delete k.cacheTar.KOD_ELLENORIZVE;
  const rossz = kod.replace('function doGet() {', 'function doGet() {{');
  const k2 = kornyezet((url) => [200, rossz]);
  Object.assign(k2.cacheTar, k.cacheTar);
  vm.runInContext('ROBOT_ = null', k2.ctx);
  assert.equal(k2.ctx.doGet(), JSON.stringify({ ok: true, service: 'szamla-robot' }));
  assert.ok(k2.naplo.some(s => /szintaktikai hiba/.test(s)));
  assert.throws(() => k2.ctx.robot_(true), /szintaktikai hiba/);
  assert.match(k2.ctx.kodEllenorzes_('rövid'), /túl rövid/);
}

// 4. nincs token
{
  const k = kornyezet(jo);
  delete k.props.GITHUB_TOKEN;
  assert.throws(() => k.ctx.doGet(), /GITHUB_TOKEN/);
}
// 5. kézi futtatás mindig ránéz a GitHubra, a webalkalmazás nem
{
  const k = kornyezet(jo);
  k.ctx.doGet();
  const n = k.hivasok();
  vm.runInContext('ROBOT_ = null', k.ctx); k.ctx.doGet();
  assert.equal(k.hivasok(), n, 'doGet: gyorsítótár');
  vm.runInContext('ROBOT_ = null', k.ctx);
  try { k.ctx.osszesito(); } catch (e) { /* a táblázat nincs utánozva */ }
  assert.equal(k.hivasok(), n + 1, 'kézi futtatás: friss kód');
}
console.log('Betöltő-tesztek rendben.');
