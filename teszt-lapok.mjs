// teszt-lapok.mjs — futtatás: node teszt-lapok.mjs
// A Számlanapló munkalapjainak kezelése (átrendezés cégenkénti lapokra,
// szűrő, rejtett oszlopok, duplikáció-szűrés, egyeztetés) egy memóriabeli
// ál-táblázaton, a valódi Google Sheets nélkül.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));

class Lap {
  constructor(nev, sorok = []) { this.nev = nev; this.c = sorok.map(r => r.slice()); this.max = 1000; this.rejtett = new Set(); this.szuro = null; this.elrejtve = false; }
  getName() { return this.nev; }
  setName(n) { this.nev = n; return this; }
  hideSheet() { this.elrejtve = true; }
  getLastRow() {   // mint a Sheets: az üres sorok a végén nem számítanak
    let n = this.c.length;
    while (n > 0 && !this.c[n - 1].some(x => x !== '' && x !== undefined && x !== null)) n--;
    return n;
  }
  getLastColumn() { return Math.max(0, ...this.c.map(r => r.length)); }
  getMaxRows() { return Math.max(this.max, this.c.length); }
  setFrozenRows() {}
  hideColumns(i) { this.rejtett.add(i); }
  appendRow(r) { this.c.push(r.slice()); }
  deleteRow(i) { this.c.splice(i - 1, 1); }
  getFilter() { return this.szuro; }
  insertColumnBefore(i) { this.c.forEach(r => { while (r.length < i - 1) r.push(''); r.splice(i - 1, 0, ''); }); }
  getCharts() { return (this.grafikonok ||= []).slice(); }
  removeChart(g) { this.grafikonok.splice(this.grafikonok.indexOf(g), 1); }
  insertChart(g) { (this.grafikonok ||= []).push(g); }
  newChart() {
    const g = { opciok: {}, tartomanyok: [] };
    const b = new Proxy({}, { get: (_, k) => k === 'build' ? () => g
      : k === 'setOption' ? (n, v) => { g.opciok[n] = v; return b; }
      : k === 'addRange' ? (r) => { g.tartomanyok.push(r); return b; }
      : (...x) => { if (k.startsWith('as')) g.tipus = k.slice(2); return b; } });
    return b;
  }
  clear() { this.c = []; }
  setColumnWidth() {}
  setColumnWidths() {}
  getDataRange() { return this.getRange(1, 1, this.getLastRow(), this.getLastColumn()); }
  getMaxColumns() { return Math.max(26, this.getLastColumn()); }
  setConditionalFormatRules() {}
  setHiddenGridlines() {}
  setRowHeight() {}
  getRange(sor, oszlop, nSor = 1, nOszlop = 1) {
    const lap = this;
    // a formázó hívások (merge, setBorder, setFormula…) itt nem számítanak: láncolható üres függvények
    const tartomany = {
      offset: (ds, do_, n) => lap.getRange(sor + ds, oszlop + do_, n ?? nSor, nOszlop),
      setBackground() { return this; },
      setFontSize() { return this; },
      setFontColor() { return this; },
      clearContent() { for (let i = 0; i < nSor; i++) for (let j = 0; j < nOszlop; j++) if (lap.c[sor - 1 + i]) lap.c[sor - 1 + i][oszlop - 1 + j] = ''; lap.c.length = lap.getLastRow(); return this; },
      sort(szempontok) { if (!Array.isArray(szempontok)) szempontok = [szempontok];
        const resz = lap.c.slice(sor - 1, sor - 1 + nSor);
        const kulcs = (v) => (v === '' || v === undefined ? '￿' : String(v));
        resz.sort((x, y) => { for (const s of szempontok) { const a = kulcs(x[s.column - 1]), b = kulcs(y[s.column - 1]); if (a !== b) return a < b ? -1 : 1; } return 0; });
        lap.c.splice(sor - 1, nSor, ...resz);
        return this;
      },
      getValues: () => Array.from({ length: nSor }, (_, i) => Array.from({ length: nOszlop }, (_, j) => ((lap.c[sor - 1 + i] || [])[oszlop - 1 + j] ?? ''))),
      setValues(v) { v.forEach((r, i) => r.forEach((x, j) => { while (lap.c.length < sor + i) lap.c.push([]); lap.c[sor - 1 + i][oszlop - 1 + j] = x; })); return this; },
      setValue(x) { return this.setValues([[x]]); },
      getValue: () => (lap.c[sor - 1] || [])[oszlop - 1] ?? '',
      setFontWeight() { return this; },
      setNumberFormat() { return this; },
      getLastRow: () => sor + nSor - 1,
      getLastColumn: () => oszlop + nOszlop - 1,
      createFilter() { lap.szuro = { getRange: () => lap.getRange(sor, oszlop, nSor, nOszlop), remove: () => { lap.szuro = null; } }; return lap.szuro; },
      createTextFinder(szoveg) {
        return { matchEntireCell() { return this; }, findNext: () => {
          for (let i = 0; i < nSor; i++) for (let j = 0; j < nOszlop; j++)
            if (String((lap.c[sor - 1 + i] || [])[oszlop - 1 + j]) === szoveg) return { getRow: () => sor + i };
          return null; } };
      },
      setFormula(f) { return this.setValues([[f]]); },
    };
    const proxy = new Proxy(tartomany, { get: (t, k) => (k in t ? t[k] : () => proxy) });
    for (const k of Object.keys(tartomany)) if (typeof tartomany[k] === 'function') tartomany[k] = tartomany[k].bind(proxy);
    return proxy;
  }
}

const lanc = () => { const p = new Proxy({}, { get: () => () => p }); return p; };

function kornyezet(regiNaplo) {
  const lapok = [new Lap('Napló', regiNaplo)];
  const ss = {
    getSheetByName: (n) => lapok.find(l => l.nev === n) || null,
    insertSheet: (n, hely) => { const l = new Lap(n); if (hely === 0) lapok.unshift(l); else lapok.push(l); return l; },
    lapok,
  };
  const props = { SHEET_ID: 'x', CEGEK: JSON.stringify({ a: { nev: 'Company A' }, b: { nev: 'Company B Kft.' } }) };
  const ctx = {
    SpreadsheetApp: { openById: () => ss, flush() {}, BorderStyle: {}, WrapStrategy: {},
      newDataValidation: () => lanc(), newConditionalFormatRule: () => lanc() },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    Utilities: { formatDate: (d, z, f) => ({ 'yyyy-MM-dd': '2026-12-01', 'yyyyMMdd': '20261201' })[f] || '2026.12.01. 12:00' },
    Logger: { log() {} },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(dir + 'apps-script/Code.gs', 'utf8'), ctx);
  return { ctx, ss, props };
}

// régi közös lap, a régi oszloprenddel
const REGI_FEJ = ['Azonosító', 'Iktatószám', 'Cég', 'Irány', 'Kelt', 'Teljesítés', 'Fizetési határidő', 'Partner',
                  'Partner adószám', 'Számlaszám', 'Bruttó', 'Pénznem', 'PDF', 'XML', 'Forrás', 'Típus', 'Egyeztetés',
                  'Rögzítve', 'Fizetési mód'];
const regi = (o) => REGI_FEJ.map(h => o[h] ?? '');
const naplo = [
  REGI_FEJ,
  regi({ 'Azonosító': 'a:be:1', 'Iktatószám': 'SZR-1', 'Cég': 'Company A', 'Irány': 'Bejövő', 'Számlaszám': '2600331', 'Teljesítés': '2026-08-31',
         'Partner adószám': '34343434-2-17', 'Bruttó': 127000, 'PDF': 'https://pdf/szept', 'Forrás': 'NAV (számlázz.hu)', 'Egyeztetés': 'OK – PDF e-mailből' }),
  regi({ 'Azonosító': 'b:be:2', 'Iktatószám': 'SZR-2', 'Cég': 'Company B Kft.', 'Irány': 'Bejövő', 'Számlaszám': 'X-9',
         'Bruttó': 5000, 'PDF': 'nincs PDF', 'Forrás': 'NAV (számlázz.hu)' }),
  regi({ 'Azonosító': 'pdf:aaa', 'Cég': 'Company A', 'Irány': 'Bejövő', 'Számlaszám': '2600289', 'Kelt': '2026-09-28',
         'Partner adószám': '34343434-2-17', 'Bruttó': 127000, 'PDF': 'https://pdf/szept', 'Forrás': 'Gmail', 'Fizetési mód': 'átutalás' }),
];

const { ctx, ss } = kornyezet(naplo);
const [companya, companyb] = ctx.lapok_();
assert.equal(companya.getName(), 'Company A');
assert.equal(companyb.getName(), 'Company B Kft.');

// a régi lap elrejtve, átnevezve; a sorok cégenként szétosztva, új oszloprendben
const regiLap = ss.getSheetByName('Napló (régi)');
assert.ok(regiLap && regiLap.elrejtve);
assert.equal(ss.getSheetByName('Napló'), null);
const fej = companya.c[0];
assert.equal(fej[0], 'Irány', 'az első oszlop már nem az Azonosító');
assert.equal(companya.c.length, 3);
assert.equal(companyb.c.length, 2);
assert.equal(companya.c[1][fej.indexOf('Számlaszám')], '2600331');
assert.equal(companya.c[2][fej.indexOf('Fizetési mód')], 'átutalás');
// rejtett technikai oszlopok, szűrő a teljes lapon
assert.deepEqual([...companya.rejtett].sort((a, b) => a - b), ['Cég', 'Azonosító', 'Iktatószám'].map(o => fej.indexOf(o) + 1));
assert.ok(companya.getFilter());
assert.equal(companya.getFilter().getRange().getLastColumn(), fej.length);
assert.equal(companya.getFilter().getRange().getLastRow(), 1000);

// azonosító keresése bármelyik lapon, a régi iktatószámmal
assert.equal(ctx.azonKeres_('b:be:2').iktatoszam, 'SZR-2');
assert.equal(ctx.azonKeres_('b:be:2').sheet.getName(), 'Company B Kft.');
assert.equal(ctx.azonKeres_('nincs-ilyen'), null);

// új sor a fejléc szerinti sorrendben
ctx.sorHozzaadasa_(companyb, { 'Azonosító': 'pdf:bbb', 'Cég': 'Company B Kft.', 'Számlaszám': 'X-9', 'Forrás': 'Gmail', 'PDF': 'https://pdf/x9', 'Irány': 'Bejövő' });
assert.equal(companyb.c[2][fej.indexOf('Számlaszám')], 'X-9');
assert.equal(companyb.c[2][fej.indexOf('Azonosító')], 'pdf:bbb');

// egyeztetés lapokon: a 2600331-hez tévesen beírt szeptemberi PDF lekerül
companyb.c[2][fej.indexOf('Fizetési mód')] = 'Finanszírozás';
companyb.c[2][fej.indexOf('Partner adószám')] = '';
ctx.egyeztetes();
assert.equal(companya.c[1][fej.indexOf('Egyeztetés')], 'HIÁNYZÓ PDF');
assert.equal(companya.c[1][fej.indexOf('PDF')], 'nincs PDF');
assert.equal(companyb.c[1][fej.indexOf('Egyeztetés')], 'OK');
assert.equal(companyb.c[1][fej.indexOf('PDF')], 'https://pdf/x9');

// összevonás: a párosított e-mailes sor eltűnik a cég lapjáról, adatai a NAV-sorban, maga az archív lapon
assert.equal(companyb.c.length, 2, 'egy számla egy sor');
assert.equal(companyb.c[1][fej.indexOf('Fizetési mód')], 'finanszírozás');
const arch = ss.getSheetByName('_összevont e-mailes sorok');
assert.ok(arch.elrejtve);
assert.equal(arch.c.length, 2);
assert.equal(ctx.azonKeres_('pdf:bbb').sheet.getName(), '_összevont e-mailes sorok', 'újra továbbítva sem kerül be még egyszer');
// újabb egyeztetés: a NAV-sor párja az archív sor, a felirat marad
ctx.egyeztetes();
assert.equal(companyb.c[1][fej.indexOf('Egyeztetés')], 'OK');
assert.equal(companyb.c[1][fej.indexOf('PDF')], 'https://pdf/x9');
assert.equal(arch.c.length, 2);

// másodszor már nem rendez át
ctx.lapok_();
assert.equal(companya.c.length, 3);

// partnernév adószám szerint: a NAV-os név nyer, a „Partnerek” lapon kézzel javított név mindenhol
assert.equal(ctx.adoszamKulcs_('34343434-2-17'), '34343434');
assert.equal(ctx.adoszamKulcs_('HU34343434'), '34343434');
assert.equal(ctx.adoszamKulcs_('34343434'), '34343434');
assert.equal(ctx.adoszamKulcs_('IE4276970QH'), 'IE4276970QH');
assert.equal(ctx.adoszamKulcs_(''), '');
assert.equal(ctx.adoszamKulcs_('2033'), '');
const pn = ctx.partnerNevek_([
  { 'Partner': 'BT K-L-M-7', 'Partner adószám': '34343434-2-17', 'Forrás': 'Gmail' },
  { 'Partner': 'K-L-M-7 BT', 'Partner adószám': '34343434-2-17', 'Forrás': 'NAV (számlázz.hu)' },
  { 'Partner': 'Anthropic Ireland, Limited', 'Partner adószám': 'IE4276970QH', 'Forrás': 'Gmail' },
  { 'Partner': 'Minta Éva', 'Partner adószám': '', 'Forrás': 'Gmail' },
], { '56565656': 'VETOMAG Kft.' });
assert.equal(pn.nevek['34343434'], 'K-L-M-7 BT');
assert.equal(pn.nevek['IE4276970QH'], 'Anthropic Ireland, Limited');
assert.equal(pn.nevek['56565656'], 'VETOMAG Kft.');
assert.deepEqual([...pn.ujak], ['34343434', 'IE4276970QH']);

companya.c[2][fej.indexOf('Partner')] = 'BT K-L-M-7';
companya.c[1][fej.indexOf('Partner')] = 'K-L-M-7 BT';
ctx.partnerNevekEgysegesitese();
assert.equal(companya.c[2][fej.indexOf('Partner')], 'K-L-M-7 BT', 'az e-mailes név a NAV-os nevet kapja');
const partnerek = ss.getSheetByName('Partnerek');
assert.deepEqual(partnerek.c[0], ['Adószám', 'Név']);
const bhs = partnerek.c.find(r => r[0] === '34343434');
assert.equal(bhs[1], 'K-L-M-7 BT');
// kézi javítás a Partnerek lapon → mindenhol ez lesz, és a robot nem írja vissza
bhs[1] = 'K-L-M-7 Bt. (könyvelő)';
ctx.partnerNevekEgysegesitese();
assert.equal(companya.c[1][fej.indexOf('Partner')], 'K-L-M-7 Bt. (könyvelő)');
assert.equal(companya.c[2][fej.indexOf('Partner')], 'K-L-M-7 Bt. (könyvelő)');
assert.equal(partnerek.c.filter(r => r[0] === '34343434').length, 1);

// összevonásnál a NAV-sor üres határidejét a PDF-ből pótolja (archivált párból is)
const archSor = arch.c[1];
archSor[fej.indexOf('Fizetési határidő')] = '2027-08-31';
companyb.c[1][fej.indexOf('Fizetési határidő')] = '';
ctx.egyeztetes();
assert.equal(companyb.c[1][fej.indexOf('Fizetési határidő')], '2027-08-31');

// adattisztítás: számmá alakult számlaszám szöveg lesz, a fizetési mód kisbetűs
companyb.c[1][fej.indexOf('Számlaszám')] = 2600332;
companyb.c[1][fej.indexOf('Fizetési mód')] = 'Átutalás';
ctx.egyeztetes();
assert.equal(companyb.c[1][fej.indexOf('Számlaszám')], '2600332');
assert.equal(companyb.c[1][fej.indexOf('Fizetési mód')], 'átutalás');

// ugyanaz a számla kétszer e-mailből (számla + nyugta): a második az archívba
const elotte = companyb.c.length;
ctx.sorHozzaadasa_(companyb, { 'Azonosító': 'pdf:inv', 'Cég': 'Company B Kft.', 'Számlaszám': '9BF0758D-18309306', 'Forrás': 'Gmail', 'PDF': 'https://pdf/inv', 'Irány': 'Bejövő' });
ctx.sorHozzaadasa_(companyb, { 'Azonosító': 'pdf:rcp', 'Cég': 'Company B Kft.', 'Számlaszám': '9BF0758D 18309306', 'Forrás': 'Gmail', 'PDF': 'https://pdf/rcp', 'Irány': 'Bejövő' });
ctx.egyeztetes();
assert.equal(companyb.c.length, elotte + 1);
assert.equal(companyb.c[companyb.c.length - 1][fej.indexOf('Azonosító')], 'pdf:inv');
assert.equal(ctx.azonKeres_('pdf:rcp').sheet.getName(), '_összevont e-mailes sorok');

// rendezés teljesítés szerint
{
  const t = fej.indexOf('Teljesítés'), sz = fej.indexOf('Számlaszám');
  const datumok = companya.c.slice(1).map(r => r[t]).filter(Boolean);
  assert.deepEqual(datumok, [...datumok].sort());
  assert.equal(companya.c[1][sz], '2600331');
}

// összesítő: számok és grafikonok
{
  const S2 = (o) => Object.assign({ 'Cég': 'Company A', 'Irány': 'Bejövő', 'Pénznem': 'HUF', 'Típus': 'SZ', 'PDF': 'nincs PDF' }, o);
  const a = ctx.osszesitoAdatok_([
    S2({ 'Irány': 'Kimenő', 'Teljesítés': '2026-10-27', 'Bruttó': 1000000, 'Partner': 'GABONA VEVO Kft.' }),
    S2({ 'Teljesítés': '2026-10-20', 'Bruttó': 200000, 'Partner': 'VETOMAG Kft.', 'Fizetési határidő': '2027-08-31', 'Fizetési mód': 'finanszírozás' }),
    S2({ 'Teljesítés': '2026-11-30', 'Bruttó': 127000, 'Partner': 'K-L-M-7 BT', 'Fizetési határidő': '2026-12-10', 'Fizetési mód': 'átutalás', 'E-számla': 'igen' }),
    S2({ 'Teljesítés': '2026-11-11', 'Bruttó': 49082, 'Partner': 'AUTOKER ZRT.', 'Fizetési határidő': '2026-12-05', 'Fizetési mód': 'bankkártya' }),
    S2({ 'Teljesítés': '2026-10-01', 'Bruttó': 20000000, 'Partner': 'MAGKER Kft.', 'Típus': 'D' }),
    S2({ 'Teljesítés': '2026-12-01', 'Bruttó': 18, 'Partner': 'Anthropic', 'Pénznem': 'EUR' }),
    S2({ 'Cég': 'Company B Kft.', 'Teljesítés': new Date(2026, 10, 30), 'Bruttó': 144780, 'Partner': 'K-L-M-7 BT', 'Fizetési határidő': '2026-11-30' }),
  ], ['Company A', 'Company B Kft.'], '2026-12-01');
  const sor = (cimke) => a.foSzamok.find(r => r[0] === cimke);
  assert.deepEqual([...sor('Bevétel')], ['Bevétel', 1000000, 0]);
  assert.deepEqual([...sor('Kiadás')], ['Kiadás', 376082, 144780], 'díjbekérő és EUR nélkül');
  assert.deepEqual([...sor('Különbség')], ['Különbség', 623918, -144780]);
  assert.deepEqual([...sor('Hiányzó PDF (elektronikus számla)')], ['Hiányzó PDF (elektronikus számla)', 1, 0]);
  assert.deepEqual([...sor('Esedékes 30 napon belül')], ['Esedékes 30 napon belül', 127000, 0], 'kártyás és lejárt nélkül');
  assert.deepEqual(JSON.parse(JSON.stringify(a.havi[0].sorok)), [['2026-10', 1000000, 200000, 800000], ['2026-11', 0, 176082, -176082]]);
  assert.equal(a.havi[1].sorok[0][0], '2026-11');
  assert.equal(a.szallitok[0][0], 'K-L-M-7 BT');
  assert.equal(a.szallitok[0][1], 271780);
  assert.equal(a.kesobbi[0][2], 'VETOMAG Kft.');

  ctx.osszesito();
  const o = ss.getSheetByName('Összesítő');
  assert.equal(ss.lapok[0], o, 'az első lap');
  assert.equal(o.c[1][1], 'Pénzügyi kimutatás');
  assert.equal(o.c[1][10], 'Mindkét cég', 'a cégválasztó alapértéke');
  assert.equal(o.getCharts().length, 3);
  const adatLap = ss.getSheetByName('_kimutatás adatai');
  assert.ok(adatLap && adatLap.elrejtve, 'rejtett adatlap');
  assert.equal(adatLap.c[1][0], 'Mindkét cég');
  assert.match(String(o.c[27][1]), /^=IFERROR\(ARRAY_CONSTRAIN\(SORT\(FILTER\('_kimutatás adatai'!AP2:AT/);
  o.c[1][10] = 'Company A';
  ctx.osszesito();
  assert.equal(o.getCharts().length, 3, 'frissítéskor nem duplázódnak a grafikonok');
  assert.equal(o.c[1][10], 'Company A', 'a választott cég megmarad');

  // a kimutatás táblái
  const k = ctx.kimutatasAdatok_([
    S2({ 'Irány': 'Kimenő', 'Teljesítés': '2026-10-27', 'Bruttó': 1000000, 'Partner': 'GABONA VEVO Kft.' }),
    S2({ 'Teljesítés': '2026-11-30', 'Bruttó': 127000, 'Partner': 'K-L-M-7 BT', 'Fizetési határidő': '2026-12-10', 'Fizetési mód': 'átutalás',
         'Egyeztetés': 'HIÁNYZÓ PDF' }),
    S2({ 'Cég': 'Company B Kft.', 'Teljesítés': '2026-11-02', 'Bruttó': 50000, 'Partner': 'X Kft.', 'Fizetési határidő': '2026-11-20',
         'Fizetési mód': 'átutalás', 'Kifizetés': 'ellenőrizd' }),
  ], ['Company A', 'Company B Kft.'], '2026-12-01', { 'Company B Kft.': ['2026-11-01', '2026-11-28'] },
  [{ 'Cég': 'Company B Kft.', 'Dátum': '2026-11-10', 'Összeg': -300000, 'Kategória': 'bér' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(k.hatokorok)), ['Mindkét cég', 'Company A', 'Company B Kft.']);
  const kpi = (h) => k.kpi.find(r => r[0] === h);
  assert.deepEqual(JSON.parse(JSON.stringify(kpi('Company A').slice(1, 12))), [1000000, 127000, 873000, 1, 1, 127000, 1, 0, 0, 1, 0]);
  assert.equal(kpi('Company B Kft.')[8], 50000, 'lejárt Ft');
  assert.equal(kpi('Company B Kft.')[12], "'2026.11.28", 'szövegként, hogy ne legyen belőle dátum');
  assert.equal(kpi('Mindkét cég')[2], 177000);
  assert.equal(kpi('Mindkét cég')[11], 1, 'ellenőrizendő');
  assert.equal(kpi('Company A')[13], 127000, 'nyitott tartozás');
  assert.equal(kpi('Mindkét cég')[13], 177000);
  assert.equal(kpi('Mindkét cég')[14], 2);
  assert.equal(kpi('Mindkét cég').length, 15);
  assert.equal(k.havi.filter(r => r[0] === 'Mindkét cég').length, 3, 'csak az első adatos hónaptól (okt.–dec.)');
  assert.deepEqual(JSON.parse(JSON.stringify(k.havi.find(r => r[0] === 'Mindkét cég' && r[1] === "'nov."))), ['Mindkét cég', "'nov.", 1000000, 177000], 'év eleje óta halmozva');
  assert.equal(k.havi.filter(r => r[0] === 'Company A')[0][1], "'2026. okt.");
  assert.equal(k.koltseg.find(r => r[0] === 'Mindkét cég' && r[1] === 'Bér')[2 + 10], 300000, 'novemberi oszlop');
  assert.equal(k.koltseg.find(r => r[0] === 'Mindkét cég' && r[1] === 'Bér').length, 14);
  assert.equal(k.fizetendo.length, 2);
  assert.equal(k.fizetendo[0][4], 'lejárt, 11 napja');
  assert.equal(k.fizetendo[1][4], '9 nap múlva');
  assert.equal(k.szallitok.find(r => r[0] === 'Company A')[1], 'K-L-M-7 BT');
}

// új oszlop (E-számla) egy régebbi lapon a helyére kerül: a PDF után
{
  const regiFej = ['Irány', 'Kelt', 'Teljesítés', 'Fizetési határidő', 'Partner', 'Partner adószám', 'Számlaszám', 'Bruttó',
                   'Pénznem', 'Fizetési mód', 'Egyeztetés', 'PDF', 'XML', 'Forrás', 'Típus', 'Rögzítve', 'Cég', 'Azonosító', 'Iktatószám'];
  const k2 = kornyezet([]);
  k2.props.ATRENDEZVE = '1';
  k2.ss.lapok.push(new Lap('Company A', [regiFej, regiFej.map(h => h === 'XML' ? 'https://xml' : h === 'PDF' ? 'https://pdf' : '')]));
  const lap = k2.ctx.lap_('Company A');
  assert.equal(lap.c[0].indexOf('E-számla'), lap.c[0].indexOf('PDF') + 1);
  assert.equal(lap.c[1][lap.c[0].indexOf('XML')], 'https://xml', 'az adatok a helyükön maradnak');
}

// az archív lap ismétlődései kitakarítódnak, és ugyanaz a sor nem kerül oda újra
{
  const archLap = ss.getSheetByName('_összevont e-mailes sorok');
  const af = archLap.c[0];
  const minta = archLap.c[1].slice();
  archLap.c.push(minta.slice(), minta.slice(), minta.slice());
  ctx.egyeztetes();
  const azonok = archLap.c.slice(1).map(r => r[af.indexOf('Azonosító')]);
  assert.equal(new Set(azonok).size, azonok.length, 'nincs ismétlődés az archívban');
  const db = archLap.c.length;
  ctx.egyeztetes(); ctx.egyeztetes();
  assert.equal(archLap.c.length, db, 'újabb futások nem másolnak újra');
}

// számlázz.hu-tól jött banki tranzakció a Bank lapra, egyszer
{
  const xml = '<banktranz xmlns="http://www.szamlazz.hu/banktranz"><id>55</id><bankszamla>11773016-22222222</bankszamla>' +
    '<erteknap>2026-11-20</erteknap><irany>KI</irany><tipus>Átutalás</tipus><technikai>false</technikai><osszeg>1000</osszeg>' +
    '<devizanem>HUF</devizanem><partner><nev>Minta Kft.</nev><bankszamla>1-2</bankszamla></partner><kozlemeny>SZ-1</kozlemeny></banktranz>';
  const ceg = { id: 'b', nev: 'Company B Kft.' };
  assert.equal(ctx.mentsBanktranz_(xml, ceg).ok, true);
  assert.equal(ctx.mentsBanktranz_(xml, ceg).duplicate, true, 'újraküldésnél nem kerül be kétszer');
  const bankLap = ss.getSheetByName('Bank');
  const bfej = bankLap.c[0];
  assert.equal(bankLap.c.length, 2);
  assert.equal(bankLap.c[1][bfej.indexOf('Összeg')], -1000);
  assert.equal(bankLap.c[1][bfej.indexOf('Cég')], 'Company B Kft.');
  assert.equal(bankLap.c[1][bfej.indexOf('Kulcs')], 'szlz:b:55');
  assert.equal(bankLap.c[1][bfej.indexOf('Fájl')], 'számlázz.hu');
}

console.log('Munkalap-tesztek rendben.');
