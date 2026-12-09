// teszt.mjs — futtatás: node teszt.mjs
// A Worker és az Apps Script XML-feldolgozásának ellenőrzése, valódi
// szerverek nélkül. A minta-XML a docs.szamlazz.hu bejövő-számla XSD-jének
// elemsorrendjét követi (a <szallito><id> szándékosan az <alap><id> előtt).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const pdfB64 = Buffer.from('%PDF-1.4\n%teszt\n').toString('base64');

const bejovo = `<?xml version="1.0" encoding="UTF-8"?>
<!-- minta -->
<szamlabe xmlns="http://www.szamlazz.hu/szamlabe">
  <szallito><id>777</id><nev>Company B Kft.</nev><cim><irsz>1234</irsz><cim>Fő u. 1.</cim></cim><adoszam>12345678-2-13</adoszam></szallito>
  <alap><id>123456</id><szamlaszam>E-KBOSS-2026-118</szamlaszam><forras>34</forras><iktatoszam></iktatoszam><tipus>SZ</tipus>
        <kelt>2026-11-02</kelt><telj>2026-10-30</telj><fizh>2026-11-17</fizh><devizanem>HUF</devizanem><teszt>false</teszt></alap>
  <vevo><nev>Company A Kft.</nev><adoszam>87654321-2-41</adoszam></vevo>
  <tetelek><tetel><nev>Előfizetés</nev><brutto>1000</brutto></tetel></tetelek>
  <osszegek><afakulcsossz><brutto>1000</brutto></afakulcsossz><totalossz><netto>3142</netto><afa>848</afa><brutto>3990</brutto></totalossz></osszegek>
  <pdf>${pdfB64.slice(0, 8)}
${pdfB64.slice(8)}</pdf>
</szamlabe>`;
const kimeno = bejovo.replace(/szamlabe/g, 'szamla');

// ── Worker ──
const mod = await import(new URL('./worker/index.js', import.meta.url));
const worker = mod.default;
const KULCS = 'k'.repeat(35) + 'CMPA';
const env = { APPS_SCRIPT_URL: 'https://script.example/exec', APPS_SCRIPT_TOKEN: 'tok&en' };
const req = (key, body, path = '/szamlazz', method = 'POST') =>
  new Request('https://w.example' + path, { method, headers: key ? { 'X-Szamlazzhu-Key': key } : {}, body: method === 'POST' ? body : undefined });

assert.equal(mod.rootName(bejovo), 'szamlabe');
assert.equal(mod.rootName(kimeno), 'szamla');
assert.equal(mod.extractId(bejovo), '123456', 'az <alap><id>, nem a <szallito><id>');

let seen;
globalThis.fetch = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ ok: true, iktatoszam: 'SZR-1' })); };

seen = null;
assert.equal((await worker.fetch(req(null, bejovo), env)).status, 403, 'hiányzó kulcs');
assert.equal((await worker.fetch(req('rossz', bejovo), env)).status, 403, 'túl rövid kulcs');
assert.equal(seen, null, 'nyilvánvalóan rossz kulccsal el se jut az Apps Scriptig');
assert.equal((await worker.fetch(req(KULCS, '<nyugta/>'), env)).status, 400, 'nem támogatott típus');
assert.equal((await worker.fetch(req(KULCS, '<szamlabe><alap></alap></szamlabe>'), env)).status, 400, 'nincs id');
assert.equal((await worker.fetch(req(null, '', '/', 'GET'), env)).status, 200, 'élet-jel');
assert.equal((await worker.fetch(req(KULCS, bejovo, '/mas'), env)).status, 404);

let res = await worker.fetch(req(KULCS, bejovo), env);
assert.equal(res.status, 200);
assert.equal(await res.text(), '<?xml version="1.0" encoding="UTF-8"?><szamlabevalasz xmlns="http://www.szamlazz.hu/szamlabevalasz"><alap><id>123456</id><iktatoszam>SZR-1</iktatoszam></alap></szamlabevalasz>');
assert.equal(seen.url, `https://script.example/exec?token=tok%26en&key=${KULCS}`, 'a kulcs URL-paraméterben megy');
assert.equal(seen.init.body, bejovo, 'változatlanul továbbítja');

// Banki tranzakció (adatkapcsolat 4.0): a gyökér alatti <id>, üres válasz
const banktranz = `<?xml version="1.0" encoding="UTF-8"?>
<banktranz xmlns="http://www.szamlazz.hu/banktranz"><id>98765</id><bankszamla>11773016-22222222</bankszamla>
<erteknap>2026-11-20</erteknap><irany>KI</irany><tipus>Átutalás</tipus><technikai>false</technikai><osszeg>849250</osszeg>
<devizanem>HUF</devizanem><partner><nev>Minta Kft.</nev><bankszamla>11111111-22222222</bankszamla></partner><kozlemeny>2525H0620</kozlemeny></banktranz>`;
assert.equal(mod.rootName(banktranz), 'banktranz');
assert.equal(mod.extractId(banktranz), '98765');
res = await worker.fetch(req(KULCS, banktranz), env);
assert.equal(res.status, 200);
assert.equal(await res.text(), '<?xml version="1.0" encoding="UTF-8"?><banktranzvalasz xmlns="http://www.szamlazz.hu/banktranzvalasz"></banktranzvalasz>');

res = await worker.fetch(req(KULCS, kimeno, '/szamlazz/ki'), env);
assert.equal(await res.text(), '<?xml version="1.0" encoding="UTF-8"?><szamlavalasz xmlns="http://www.szamlazz.hu/szamlavalasz"><alap><id>123456</id><iktatoszam>SZR-1</iktatoszam></alap></szamlavalasz>');

globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'unknown key' }));
assert.equal((await worker.fetch(req(KULCS, bejovo), env)).status, 403, 'ismeretlen kulcs');
globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'tele' }));
assert.equal((await worker.fetch(req(KULCS, bejovo), env)).status, 500, 'mentési hiba → újrapróbálás');
globalThis.fetch = async () => { throw new Error('net'); };
assert.equal((await worker.fetch(req(KULCS, bejovo), env)).status, 502, 'hálózati hiba → újrapróbálás');
globalThis.fetch = async () => new Response('<html>Google bejelentkezés</html>');
assert.equal((await worker.fetch(req(KULCS, bejovo), env)).status, 502, 'nem JSON → újrapróbálás');

// ── Apps Script tiszta függvények ──
const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(dir + 'apps-script/Code.gs', 'utf8'), ctx);
const m = ctx.kinyer_(bejovo);
assert.equal(m.irany, 'Bejövő');
assert.equal(m.id, '123456');
assert.equal(m.szamlaszam, 'E-KBOSS-2026-118');
assert.equal(m.kelt, '2026-11-02');
assert.equal(m.telj, '2026-10-30');
assert.equal(m.fizh, '2026-11-17');
assert.equal(m.szallitoAdoszam, '12345678-2-13');
assert.equal(ctx.honapDatum_(m.telj, m.kelt, 'x'), '2026-10-30', 'teljesítés hónapja dönt');
assert.equal(ctx.honapDatum_('', m.kelt, 'x'), '2026-11-02');
assert.equal(ctx.honapDatum_('', '', '2026-11-08'), '2026-11-08');
assert.equal(m.tipus, 'SZ');
assert.equal(m.deviza, 'HUF');
assert.equal(m.nav, true);
assert.equal(m.szallito, 'Company B Kft.');
assert.equal(m.vevo, "Company A Kft.");
assert.equal(m.brutto, '3990', 'a totalossz bruttója, nem a tételé');
assert.equal(Buffer.from(m.pdfBase64, 'base64').toString(), '%PDF-1.4\n%teszt\n');
assert.equal(ctx.kinyer_(kimeno).irany, 'Kimenő');
assert.equal(ctx.kinyer_('<nyugta/>').irany, '');
assert.equal(ctx.kinyer_(bejovo.replace(/<pdf>[\s\S]*<\/pdf>/, '<pdf></pdf>')).pdfBase64, '');
assert.equal(ctx.fajlnev_(m.telj, m.szallito, m.brutto, m.deviza, m.szamlaszam), '2026-10-30_Company-B-Kft_3990Ft_E-KBOSS-2026-118');
assert.equal(ctx.fajlnev_('2026-10-30', 'X', '120.5', 'EUR', ''), '2026-10-30_X_121EUR');
assert.equal(ctx.fajlnev_('2026-10-30', 'X', '', 'HUF', ''), '2026-10-30_X');

const cegek = { mappaA: { nev: 'Company A', kulcs: KULCS }, mappaB: { nev: 'Company B Kft.', kulcs: 'h'.repeat(35) + 'CMPA' } };
assert.deepEqual({ ...ctx.cegKulcsbol_(cegek, 'h'.repeat(35) + 'CMPA') }, { id: 'mappaB', nev: 'Company B Kft.' });
assert.equal(ctx.cegKulcsbol_(cegek, 'x'.repeat(40)), null);
assert.equal(ctx.cegKulcsbol_(cegek, ''), null);
const jelek = {
  'Company A': ['company-a@example.com', 'company a', 'companya', '12121212'],
  'Company B Kft.': ['company-b@example.com', 'company b', 'companyb', '23232323'],
};
// kézi továbbítás a cég fiókjából (a Vetomag-s példa)
assert.equal(ctx.cegFelismerese_('owner@example.com "Company A Kft." <Company-A@example.com>', 'Számla', jelek), 'Company A');
// automatikus továbbítás: a címzett a céges cím
assert.equal(ctx.cegFelismerese_('company-b@example.com Vetomag Kft <konyveles@vetomag.hu>', '', jelek), 'Company B Kft.');
// a címekből nem derül ki, a szövegből igen (adószám)
assert.equal(ctx.cegFelismerese_('valaki@x.hu', 'Vevő: adószám 23232323-2-17', jelek), 'Company B Kft.');
// mindkét cím szerepel → a szöveg dönt
assert.equal(ctx.cegFelismerese_('company-a@example.com company-b@example.com', 'Számlakibocsátó fiók: Company B Kft.', jelek), 'Company B Kft.');
// magánszámla → nem céges
assert.equal(ctx.cegFelismerese_('owner@example.com rendelo@x.hu', 'Tisztelt Minta Péter! Számlája', jelek), '');
// nem egyértelmű → nem mentjük
assert.equal(ctx.cegFelismerese_('x@y.hu', 'Company A és Company B', jelek), '');

const vetomagTorzs = '*Da:* "Company A Kft." <company-a@example.com>\n*A:* Éva\n\n---------- Forwarded message ---------\nFrom: Vetomag Kft <konyveles@vetomagszamla.hu>\nSubject: Számla';
assert.equal(ctx.eredetiKuldo_('"Company A Kft." <company-a@example.com>', vetomagTorzs, jelek), 'Vetomag Kft');
assert.equal(ctx.eredetiKuldo_('Vetomag Kft <konyveles@vetomagszamla.hu>', '', jelek), 'Vetomag Kft');
// saját címről újratovábbítva: a láncban a cég, majd a Vetomag — a Vetomag kell
const ujra = '*Da:* "Company A Kft." <company-a@example.com>\n' + vetomagTorzs;
assert.equal(ctx.eredetiKuldo_('Péter Minta <owner@example.com>', ujra, jelek, ['owner@example.com']), 'Vetomag Kft');

// ── PDF-szöveg ──
const fizmodNelkul = ({ fizmod, ...x }) => x;
const soros = `VETOMAG Kft.\nAdószám: 45454545-2-03\nVevő: Company A Kft. Adószám: 12121212-2-17\nSzámlaszám: KSZ-2026-014756\nSzámla kelte: 2026.10.28.\nTeljesítés dátuma: 2026.10.27.\nFizetési határidő: 2026. november 12.\nNettó összesen 10 228\nÁFA 2 762\nFizetendő összeg: 12 990 Ft`;
let p = ctx.pdfAdatok_(soros, ['12121212', '23232323']);
assert.deepEqual(fizmodNelkul(p), { kelt: '2026-10-28', telj: '2026-10-27', fizh: '2026-11-12', szamlaszam: 'KSZ-2026-014756', brutto: 12990, penznem: 'HUF', adoszam: '45454545-2-03' });

const tablazatos = `Számla\nSorszám: E-2026/118\nSzámla kelte    Teljesítés dátuma    Fizetési határidő\n2026-11-02       2026-10-31           2026-11-16\nBruttó összesen: 1.234,50 EUR`;
p = ctx.pdfAdatok_(tablazatos, []);
assert.equal(p.kelt, '2026-11-02'); assert.equal(p.telj, '2026-10-31'); assert.equal(p.fizh, '2026-11-16');
assert.equal(p.szamlaszam, 'E-2026/118'); assert.equal(p.brutto, 1234.5);

// valódi elrendezés (Vetomag): címke és érték külön sorban, „Számla összesen”
const vetomag = `SZÁMLA\n\nSzállító: VETOMAG Kft.\n\nHU-1111 Mintafalu Adószám: 56565656-2-03\n\nVevő: Company A Kft.\n\nAdószám: 12121212-2-17\n\nFizetés módja Finanszírozás\n\nTeljesítés dátuma 2026.10.26\n\nSzámla kelte 2026.10.28\n\nFizetési határidő 2027.08.31\n\nSzámlaszám KSZ-2026-014756\n\nDevizanem HUF\n\nMegnevezés VTSZ/SZJ Mennyiség Egységár Nettó Áfa Áfa érték Bruttó\n\n2 000,00 kg 194,40000 388 800,00 FA 0,00 388 800,00\n\nÖsszesen: 388 800,00 0,00 388 800,00\n\nSzámla összesen: 388 800,00\n\nazaz: Háromszáznyolcvannyolcezer-nyolcszáz Magyar forint`;
p = ctx.pdfAdatok_(vetomag, ['12121212', '23232323']);
assert.equal(p.fizmod, 'Finanszírozás');
assert.deepEqual(fizmodNelkul(p), { kelt: '2026-10-28', telj: '2026-10-26', fizh: '2027-08-31', szamlaszam: 'KSZ-2026-014756', brutto: 388800, penznem: 'HUF', adoszam: '56565656-2-03' });

p = ctx.pdfAdatok_('Kelt: Budapest, 2026.10.05.\nVégösszeg: 4 990', []);
assert.equal(p.kelt, '2026-10-05'); assert.equal(p.telj, ''); assert.equal(p.brutto, 4990);
assert.deepEqual(fizmodNelkul(ctx.pdfAdatok_('olvashatatlan', [])), { kelt: '', telj: '', fizh: '', szamlaszam: '', brutto: '', penznem: '', adoszam: '' });

// szkennelt számla (BHS-4): „SZĆMLA” betűkészlet, „Kibocsátás” mint kelt,
// a végösszeg felirata és értéke külön blokkban
const bhs = "Scanner-irod26112712381 \n\n1. eredeti példány\n\nSZĆ ML A\n\nSzállító:\n\nK-L-M-7 BT\n\nMintaváros\n\nKossuth utca 2.\n\n1234\n\nMHB Bank Nyrt\n\n11773016-11111111-00000000 Adószám: 34343434-2-17\n\nTeljesítés\n\n2026.10.31\n\nKibocsátás\n\n2026.10.26\n\nAzonosító\n\nMegnevezés\n\nSzámviteli munka\n\n1\n\nTB ügyintézés\n\n2\n\n27%-os CPA Összesen\n\nSZCMLA ÖSSZESEN:\n\nReg.fel.: K-E-M-7 Bt. Program azonosító: UJEGYKE v2025.07\n\nVevő:\n\nCompany B Kft.\n\nMintaváros\n\nFő utca 1\n\n1234\n\nAdószám: 23232323-2-17\n\nEsedékesség\n\n2026.10.31\n\nSzámlaszám\n\n2600332\n\nFizetési mód átutalás\n\nEgységár\n\nNettó CFA érték\n\n%\n\nСРА Összege\n\nÖsszesen\n\nMennyiség\n\n1.00 hó\n\n100000.00\n\n100,000 27\n\n27,000\n\n127,000\n\n4.00 fö\n\n3500.00\n\n14,000 27\n\n3,780\n\n17,780\n\n114,000\n\n30,780\n\n144, 780\n\n114,000\n\n30,780\n\n144,780\n\nazaz\n\negyszáznegyvennégyezer-hétszáznyolcvan Ft.";
p = ctx.pdfAdatok_(bhs, ['12121212', '23232323']);
assert.deepEqual(fizmodNelkul(p), { kelt: '2026-10-26', telj: '2026-10-31', fizh: '2026-10-31', szamlaszam: '2600332', brutto: 144780, penznem: 'HUF', adoszam: '34343434-2-17' });

// szkennelt BHS, csoportos címkék és dátumok (a 2600331 dátumai a NAV szerint)
p = ctx.pdfAdatok_("Scanner-irod26112712380 \n\n1. eredeti példány\n\nSZĆ MLA\n\nSzállító:\n\nK-L-M-7 BT\n\nMintaváros\n\nKossuth utca 2.\n\n1234\n\nMHB Bank Nyrt\n\n11773016-11111111-00000000\n\nAdószám: 34343434-2-17\n\nTeljesítés\n\nKibocsátás\n\n2026.10.26\n\n2026.10.31\n\nAzonosító\n\nMegnevezés\n\nSzámviteli munka\n\n1\n\n27%-os CFA összesen\n\nSZCMLA ÖSSZESEN:\n\nazaz\n\nReg.felh.: K-L-M-7 Bt.. Program azonositó: UJEGYKE v2026.07\n\nVev ö:\n\nCompany A Kft.\n\nMintaváros\n\nFő utca 1\n\n1234\n\nRaiffeisen Bank Zrt\n\n11773016-22222222-00000000 Adószám: 12121212-2-17\n\nEsedékesség\n\n2026.10.31\n\nSzámlaszám\n\n2600331\n\nFizetési mód\n\nátutalás\n\nEgységár\n\nNettó СРА érték\n\n%\n\nCFA Összege\n\nÖsszesen\n\nMennyiség\n\negyszázhuszonhétezer Ft\n\n1.00 hó\n\n100000.00\n\n100,000 27\n\n27,000\n\n127,000\n\n100,000\n\n27,000\n\n127,000\n\n100,000\n\n27,000\n\n127,000\n\nA számla megfelel a hatályos jogszabályi előírásoknak. A számla a Forint-Soft Kft számlázó programjával készült.\n", ['12121212', '23232323']);
assert.deepEqual(fizmodNelkul(p), { kelt: '2026-10-26', telj: '2026-10-31', fizh: '2026-10-31', szamlaszam: '2600331', brutto: 127000, penznem: 'HUF', adoszam: '34343434-2-17' });
// a „SZÁMLA ÖSSZESEN” alatti sor már a tétel mennyisége („1.00 hó”)
p = ctx.pdfAdatok_("Scanner-irod26102209581 \n\n1. eredeti példány\n\nSZĆ MLA\n\nSzállító:\n\nK-L-M-7 BT\n\nMintaváros\n\nKossuth utca 2.\n\n1234\n\nMHB Bank Nyrt\n\n11773016-11111111-00000000\n\nAdószám: 34343434-2-17\n\nTeljesítés\n\nReg.felh. K-L-N-7 Bt. Program azonosító: UJEGYKE v2026.07\n\nVevő:\n\nCompany B Kft.\n\nMintaváros\n\nFő utca 1\n\n1234\n\nAdószám: 23232323-2-17\n\nKibocsátás\n\nEsedékesség\n\n2026.09.30\n\n2026.09.28\n\n2026.09.30\n\nSzámlaszám 2600290\n\nFizetési mód\n\nátutalás\n\nAzonosító Megnevezés\n\nMennyiség\n\nEgységár\n\nNettó\n\nérték\n\nСВА\n\nCEA\n\nÖsszesen\n\n8\n\nösszege\n\nSzámviteli munka\n\n1\n\nTB ügyintézés\n\n2\n\n27%-os CFA összesen\n\nSZCMLA ÖSSZESEN:\n\n1.00 ho\n\n100000.00\n\n100,000 27\n\n27,000\n\n127,000\n\n4.00 £\n\n3500.00\n\n14,000 27\n\n3,780\n\n17,780\n\n114,000\n\n30,780\n\n144,780\n\n114,000\n\n30,780\n\n144,780\n\nazaz\n\negyszáznegyvennégyezer-hétszáznyolcvan Ft\n\nA számla megfelel a hatályos jogszabályi előírásoknak.\n\nA számla a Forint-Soft Kft számlázó programjával készült.\n", ['12121212', '23232323']);
assert.deepEqual(fizmodNelkul(p), { kelt: '2026-09-28', telj: '2026-09-30', fizh: '2026-09-30', szamlaszam: '2600290', brutto: 144780, penznem: 'HUF', adoszam: '34343434-2-17' });
// angol nyelvű, euros számla
p = ctx.pdfAdatok_("Invoice\n\nInvoice number 9BF0758D 18309306 Date of issue December 1, 2026 Date due December 1, 2026\n\nAnthropic Ireland, Limited\n\n6th Floor, South Bank House Barrow Street Dublin 4 D04 TR29 Ireland support@anthropic.com\n\nIE VAT IE4276970QH\n\nBill to\n\nOwner Sampletown Fo u. 1 1234 Hungary\n\n36 30 000 0000 owner@example.com HU VAT HU23232323\n\n€18.00 due December 1, 2026\n\nPay online\n\nReverse charge applies - Customer to account for tax under Article 196 of Directive 2006/112/EC.\n\nDescription Qty Unit price Tax Amount\n\nClaude Pro Dec 1, 2026 Jan 1, 2027\n\n1 €18.00 0% 1\n\n€18.00\n\nSubtotal €18.00 Total €18.00 Amount due €18.00\n\n1 Tax to be paid on reverse charge basis\n\n9BF0758D 18309306 · €18.00 due December 1, 2026 Page 1 of 1\n", ['12121212', '23232323']);
assert.deepEqual(fizmodNelkul(p), { kelt: '2026-12-01', telj: '', fizh: '2026-12-01', szamlaszam: '9BF0758D 18309306', brutto: 18, penznem: 'EUR', adoszam: 'IE4276970QH' });

// a robot valódi szövegfelismerése (BHS 2600290): az „ÖSSZESEN:” utáni sor már a mennyiség
p = ctx.pdfAdatok_("91. sor: 2026-09-30_BT-K-L-M-7_Scanner-irod26102209581.pdf ===\n1. eredeti példány \nReg.felh.: K-L-M-7 Bt. Program azonosító: UJEGYKE v2026.07 \nS ZĆ ML A \nSzállító: \nK-L-M-7 BT \nMintaváros \nKossuth utca 2. \n1234 \nMHB Bank Nyrt \n11773016-11111111-00000000 \nAdószám: 34343434-2-17 \nVe v ö: \nCompany B Kft. \nMintaváros \nFő utca 1 \n1234 \nAdószám: 23232323-2-17 \nTeljesítés \nKibocsátás \nEsedékesség \n2026.09.30 \n2026.09.28 \n2026.09.30 \nSzámlaszám 2600290 \nFizetési mód \nátutalás \nAzonosító \nMegnevezés \nMennyiség \nEgységár \nNettó \nérték \nĆFA \n8/9 \nCFA \nÖsszege \nÖsszesen \nSzámviteli munka \n1 \nTB ügyintézés \n2 \n27%-os CFA összesen \nSZCMLA ÖSSZESEN: \n1.00 hó \n100000.00 \n100,000 27 \n27,000 \n127,000 \n4.00 fö \n3500.00 \n14,000 27 \n3,780 \n17,780 \n114,000 \n30,780 \n144,780 \n114,000 \n30,780 \n144,780 \nazaz \negyszáznegyvennégyezer-hétszáz nyolcvan Ft \nA számla megfelel a hatályos jogszabályi elöirásoknak. \nA számla a Forint - Soft Kft számlázó programjával készült. \n\n", ['12121212', '23232323']);
assert.equal(p.brutto, 144780); assert.equal(p.szamlaszam, '2600290'); assert.equal(p.kelt, '2026-09-28'); assert.equal(p.telj, '2026-09-30');
assert.equal(ctx.fizetesiMod_('Fizetés módja \nFinanszírozás\n'), 'Finanszírozás');
assert.equal(ctx.fizetesiMod_('Fizetési mód átutalás'), 'átutalás');

// Gemini-válasz feldolgozása
const gemini = (obj, ok = 'STOP') => ({ candidates: [{ finishReason: ok, content: { parts: [{ text: JSON.stringify(obj) }] } }] });
p = ctx.geminiValaszFeldolgozasa_(gemini({ szamlaszam: '2600332', tipus: 'szamla', kelt: '2026-10-26', telj: '2026-10-31', fizh: '2026-10-31',
  brutto: 144780, penznem: 'Ft', kiallito_nev: 'K-L-M-7 Bt.', kiallito_adoszam: '34343434-2-17', vevo_nev: 'Company B Kft.',
  vevo_adoszam: '23232323-2-17', fizetesi_mod: 'átutalás' }));
assert.equal(p.brutto, 144780); assert.equal(p.penznem, 'HUF'); assert.equal(p.kiallito, 'K-L-M-7 Bt.'); assert.equal(p.fizmod, 'átutalás');
assert.equal(ctx.cegFelismerese_('', p.vevoNev + ' ' + p.vevoAdoszam, jelek), 'Company B Kft.');
p = ctx.geminiValaszFeldolgozasa_(gemini({ szamlaszam: '', tipus: 'egyeb', kelt: '26.10.2026', telj: '', fizh: '', brutto: '144 780', penznem: '',
  kiallito_nev: '', kiallito_adoszam: '', vevo_nev: '', vevo_adoszam: '', fizetesi_mod: '' }));
assert.equal(p.kelt, ''); assert.equal(p.brutto, 144780);
assert.throws(() => ctx.geminiValaszFeldolgozasa_({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }));
assert.throws(() => ctx.geminiValaszFeldolgozasa_({ promptFeedback: { blockReason: 'OTHER' } }));

// a robot valódi szövegfelismerése: dátumok a címke és a számlaszám között, ill. „26 0 0 3 3 2”
assert.equal(ctx.pdfAdatok_("93. sor (szövegfelismerés): 2026-10-31_BT-K-L-M-7_Scanner-irod26112712380.pdf ===\n1. eredeti példány \nSzállító: \nK-L-M-7 BT \nMintaváros \nKossuth utca 2. \n1234 \nMHB Bank Nyrt \n11773016-11111111-00000000 \nAdószám: \n34343434-2-17 \ns z Z Ć M \nM LA \nReg.felh. K-L-M-7 Bt. \n: \nProgram azonosító: UJEGYKE v2026.07 \nVe v ö: \nCompany A Kft. \nMintaváros \nFő utca 1 \n1234 \nRaiffeisen Bank Zrt \n11773016-22222222-00000000 \nAdószám: 12121212-2-17 \nTeljesítés \nKibocsátás \nEsedékesség \nSzámlaszám \n2026.10.31 \n2026.10.26 \n2026.10.31 \n2600331 \nFizetési mód átutalás \nAzonosító \nMegnevezés \nMennyiség \nEgységár \nNettó \nérték \nĆ FA \nCFA összege \nÖsszesen \nSzámviteli munka \n1 \n27%-os CFA összesen \nSZÓMLA ÖSSZESEN: \nazaz \negyszázhuszonhétezer Ft \n1.00 hó \n100000.00 \n100,000 27 \n27,000 \n127,000 \n100,000 \n27,000 \n127,000 \n100,000 \n27,000 \n127,000 \nA számla megfelel a hatályos jogszabályi elöirásoknak. A számla a Forint - Soft Kft számlázó programjával készült. \n\n", ['12121212', '23232323']).szamlaszam, '2600331');
assert.equal(ctx.pdfAdatok_("94. sor (szövegfelismerés): 2026-10-31_BT-K-L-M-7_Scanner-irod26112712381.pdf ===\n1. eredeti példány \nSzállító: \nK-L-M-7 BT \nMintaváros \nKossuth utca 2. \n1234 \nMHB Bank Nyrt \n11773016-11111111-00000000 \nAdószám: 34343434-2-17 \nSZĆ ML A \nVe v ö: \nCompany B Kft. \nMintaváros \nFő utca 1 \n1234 \nReg.felh.: K-L-M-7 Bt. Program azonosító: UJEGYKE v2026.07 \nAdószám: 23232323-2-17 \nTeljesítés \nKibocsátás \nEsedékesség \n2026.10.31 \n2026.10.26 \n2026.10.31 \nSzámlaszám \n26 0 0 3 3 2 \nFizetési mód \nátutalás \nAzonosító \nMegnevezés \nMennyiség \nEgységár \nNettó \nérték \nĆFA \n응 \nĆFA \nÖsszesen \nÖsszege \nSzámviteli munka \n1 \nTB ügyintézés \n2 \n27%-os CFA összesen \nSZCMLA ÖSSZESEN: \n1.00 hồ \n100000.00 \n100,000 27 \n27,000 \n127,000 \n4.00 fö \n3500.00 \n14,000 27 \n3,780 \n17,780 \n114,000 \n30,780 \n144, \n780 \n114,000 \n30,780 \n144,780 \nazaz \negyszáznegyvennégyezer-hétszáznyolcvan Ft \nA számla megfelel a hatályos jogszabályi elöirásoknak. A számla a Forint - Soft Kft számlázó programjával készült. \n\n", ['12121212', '23232323']).szamlaszam, '2600332');
assert.equal(ctx.szamlaszam_('Bankszámlaszám: 11773016-11111111-00000000\nSzámlaszám: ABC-12'), 'ABC-12');

// ── Egyeztetés ──
const S = (o) => Object.assign({ 'Irány': 'Bejövő', 'Cég': 'Company A', 'Egyeztetés': '', 'PDF': '' }, o);
const sorok = [
  S({ 'Forrás': 'NAV (számlázz.hu)', 'Számlaszám': 'KSZ-2026-014756', 'PDF': 'nincs PDF', 'Partner adószám': '45454545-2-03', 'Bruttó': 12990 }),
  S({ 'Forrás': 'NAV (számlázz.hu)', 'Számlaszám': 'X-1', 'PDF': 'nincs PDF', 'Partner adószám': '99999999-2-11', 'Bruttó': 5000 }),
  S({ 'Forrás': 'NAV (számlázz.hu)', 'Számlaszám': 'Y-7', 'PDF': 'nincs PDF', 'Partner adószám': '22222222-2-22', 'Bruttó': 800 }),
  S({ 'Forrás': 'számlázz.hu', 'Számlaszám': 'E-5', 'PDF': 'https://pdf/e5' }),
  S({ 'Forrás': 'Gmail', 'Számlaszám': 'ksz 2026 014756', 'PDF': 'https://pdf/vetomag' }),
  S({ 'Forrás': 'Gmail', 'Számlaszám': '', 'Partner adószám': '22222222-2-22', 'Bruttó': 800.4, 'PDF': 'https://pdf/y7' }),
  S({ 'Forrás': 'Gmail', 'Számlaszám': 'INV-9', 'PDF': 'https://pdf/meta' }),
  S({ 'Forrás': 'Gmail', 'Cég': 'Company B Kft.', 'Számlaszám': 'X-1', 'PDF': 'https://pdf/masik-ceg' }),
];
const e = ctx.egyeztetesEredmeny_(sorok).map(x => ({ ...x }));
assert.deepEqual(e[0], { egyeztetes: 'OK – PDF e-mailből', pdf: 'https://pdf/vetomag' }, 'számlaszám szerint');
assert.deepEqual(e[1], { egyeztetes: 'HIÁNYZÓ PDF', pdf: '' }, 'a másik cég PDF-je nem számít');
assert.deepEqual(e[2], { egyeztetes: 'OK – PDF e-mailből', pdf: 'https://pdf/y7' }, 'adószám + összeg szerint');
assert.equal(e[3].egyeztetes, 'OK');
assert.equal(e[4].egyeztetes, 'OK – NAV-ban megvan');
assert.equal(e[6].egyeztetes, 'NAV-ban nem található (pl. külföldi számla)');
assert.equal(e[7].egyeztetes, 'NAV-ban nem található (pl. külföldi számla)');

// havonta azonos összegű számlák (könyvelési díj): csak számlaszám szerint párosít,
// és a korábban tévesen beírt e-mailes PDF-linket visszaveszi
const B = (o) => S(Object.assign({ 'Cég': 'Company B Kft.', 'Partner adószám': '34343434-2-17', 'Bruttó': 144780 }, o));
const havi = [
  B({ 'Forrás': 'NAV (számlázz.hu)', 'Számlaszám': '2600332', 'PDF': 'https://pdf/szept' }),
  B({ 'Forrás': 'NAV (számlázz.hu)', 'Számlaszám': '2600351', 'PDF': 'https://pdf/okt' }),
  B({ 'Forrás': 'Gmail', 'Számlaszám': '2600290', 'Kelt': '2026-09-28', 'PDF': 'https://pdf/szept' }),
  B({ 'Forrás': 'Gmail', 'Számlaszám': '2600332', 'Kelt': '2026-10-26', 'PDF': 'https://pdf/okt' }),
];
const eh = ctx.egyeztetesEredmeny_(havi).map(x => ({ ...x }));
assert.deepEqual(eh[0], { egyeztetes: 'OK – PDF e-mailből', pdf: 'https://pdf/okt' });
assert.deepEqual(eh[1], { egyeztetes: 'HIÁNYZÓ PDF', pdf: 'nincs PDF' });
assert.equal(eh[2].egyeztetes, 'nincs NAV-adat erre az időszakra');
assert.equal(eh[3].egyeztetes, 'OK – NAV-ban megvan');

// számkódolt ékezetek, Ft → HUF, NAV-os 2099-es határidő
const kodolt = bejovo.replace('<nev>Company B Kft.</nev>', '<nev>Cz&amp;#233;kus Istv&#225;n</nev>')
  .replace('<devizanem>HUF</devizanem>', '<devizanem>Ft</devizanem>').replace('<fizh>2026-11-17</fizh>', '<fizh>2099-12-31</fizh>');
const k = ctx.kinyer_(kodolt);
assert.equal(k.szallito, 'Czékus István');
assert.equal(k.deviza, 'HUF');
assert.equal(k.fizh, '');

console.log('Minden teszt rendben.');

// díjbekérő: nem számla
{
  const d = ctx.egyeztetesEredmeny_([S({ 'Forrás': 'számlázz.hu', 'Típus': 'D', 'Számlaszám': 'D-1', 'PDF': 'https://pdf/d1' })]);
  assert.equal(d[0].egyeztetes, 'díjbekérő – nem számla');
  console.log('Díjbekérő-teszt rendben.');
}

// ── MBH számlatörténet (kitalált adatokkal, a valódi fix szélességű elrendezésben) ──
{
  const hely = (s, poz, ertek) => s.slice(0, poz) + ertek + s.slice(poz + ertek.length);
  const ures = ' '.repeat(1125);
  const sor = ({ kod, ref, osszeg, datum, partner = '', szamla = '', kozl = '', megn = '', bankos = 'Partner Bank' }) => {
    let s = hely(ures, 0, kod);
    s = hely(s, 8, '000' + ref.padEnd(12) + (osszeg < 0 ? '-' : ' ') + String(Math.round(Math.abs(osszeg) * 100)).padStart(15, '0') + 'HUF');
    const terheles = osszeg < 0;
    if (partner) {
      s = hely(s, terheles ? 636 : 182, partner);
      s = hely(s, terheles ? 776 : 322, szamla);
      s = hely(s, terheles ? 496 : 42, bankos);
    }
    s = hely(s, 356, kozl);
    s = hely(s, terheles ? 875 : 824, '117730162222222200000000HUF' + String(Math.round(Math.abs(osszeg) * 100)).padStart(16, '0') + datum);
    return hely(s, 934, megn);
  };
  const fajl = [
    hely(hely(ures, 0, '11'), 10, '117730162222222200000000HUFCompany B Farming Kf                            20261130'),
    sor({ kod: '12905', ref: 'PCGP1', osszeg: -304, datum: '20261113', megn: 'GIRO átutalás jutaléka' }),
    sor({ kod: '12C77', ref: 'PCGP1', osszeg: -12700, datum: '20261113', partner: 'FAKER Kft', szamla: 'HU1', kozl: 'SM-2026/5568', megn: 'GIRO átutalás terhelése' }),
    sor({ kod: '12297', ref: 'PCGP1', osszeg: -57, datum: '20261113', partner: 'FAKER Kft', szamla: 'HU1', kozl: 'SM-2026/5568', megn: 'Tranzakciós díjrész' }),
    sor({ kod: '12905', ref: 'PCGP1', osszeg: -3264, datum: '20261113', megn: 'GIRO átutalás jutaléka' }),
    sor({ kod: '12C77', ref: 'PCGP1', osszeg: -2084000, datum: '20261113', partner: 'Minta Gábor', szamla: 'HU2', kozl: 'BTESA1874025', megn: 'GIRO átutalás terhelése' }),
    sor({ kod: '12C77', ref: 'PCGP2', osszeg: -110609, datum: '20261109', partner: 'GEPKER ZRT', szamla: 'HU3', kozl: 'OB/ZHV14', megn: 'GIRO átutalás terhelése' }),
    sor({ kod: '12C77', ref: 'PCGP2', osszeg: -110609, datum: '20261109', partner: 'GEPKER ZRT', szamla: 'HU3', kozl: 'OB/ZHV14', megn: 'GIRO átutalás terhelése' }),
    sor({ kod: '12217', ref: 'PIGP3', osszeg: 39425000, datum: '20261120', partner: 'GABONA VEVO KFT.', szamla: 'HU4', kozl: 'ECMPB-2026-15', megn: 'GIRO átutalás jóváírása' }),
    sor({ kod: '12C77', ref: 'PCGP4', osszeg: -125000, datum: '20261110', partner: 'NAV SZJA', szamla: 'HU5', kozl: '23232323-2-17', megn: 'GIRO átutalás terhelése', bankos: 'Magyar Államkincstár' }),
    sor({ kod: '12C77', ref: 'PCGP5', osszeg: -214662, datum: '20261110', partner: 'Minta Anna', szamla: 'HU6', kozl: 'BÉR', megn: 'GIRO átutalás terhelése' }),
    sor({ kod: '12A73', ref: 'ZTRF6', osszeg: -782000, datum: '20261111', kozl: 'Folyószámlahitel tőketörlesztés', megn: 'Folyószámlahitel tőketörlesztés' }),
    sor({ kod: '12C77', ref: 'PCGP7', osszeg: -500000, datum: '20261113', partner: 'Autolizing Zrt', szamla: 'HU7', kozl: 'FV/2022/1', megn: 'GIRO átutalás terhelése' }),
    '13', '14',
  ].join('\r\n');
  const b = ctx.bankSorok_(fajl);
  assert.equal(b.szamla, '117730162222222200000000');
  assert.equal(b.nev, 'Company B Farming Kf');
  assert.equal(ctx.cegFelismerese_('', b.nev, jelek), 'Company B Kft.');
  assert.equal(b.tetelek.length, 8, 'a díjsorok a fő tételhez kerülnek, az ismétlődő tétel egyszer');
  const faker = b.tetelek.find(t => t.kozlemeny === 'SM-2026/5568');
  assert.equal(faker.osszeg, -12700); assert.equal(faker.dij, -361); assert.equal(faker.datum, '2026-11-13'); assert.equal(faker.partner, 'FAKER Kft');
  assert.equal(b.tetelek.find(t => t.kozlemeny === 'BTESA1874025').dij, -3264);
  const kj = b.tetelek.find(t => t.osszeg > 0);
  assert.equal(kj.partner, 'GABONA VEVO KFT.'); assert.equal(kj.osszeg, 39425000);

  b.tetelek.forEach(t => { t.kategoria = ctx.bankKategoria_(t, ['12121212', '23232323']); });
  assert.equal(b.tetelek.find(t => t.partner === 'NAV SZJA').kategoria, 'adó / járulék / támogatás');
  assert.equal(b.tetelek.find(t => t.kozlemeny === 'BÉR').kategoria, 'bér');
  assert.equal(b.tetelek.find(t => /tőketörlesztés/.test(t.megnevezes)).kategoria, 'hitel');

  const szamlak = [
    { irany: 'Bejövő', szamlaszam: 'SM-2026/5568', brutto: 12700, kelt: '2026-11-10', fizh: '2026-11-18' },
    { irany: 'Bejövő', szamlaszam: 'BTESA187025', brutto: 2084000, kelt: '2026-11-10', fizh: '' },
    { irany: 'Bejövő', szamlaszam: '0B/ZHV14', brutto: 110609, kelt: '2026-10-29', fizh: '2026-11-10' },
    { irany: 'Kimenő', szamlaszam: 'E-CMPB-2026-15', brutto: 39425000, kelt: '2026-10-27', fizh: '2026-10-31' },
    { irany: 'Bejövő', szamlaszam: 'X-1', brutto: 500000, kelt: '2026-11-01', fizh: '2026-11-15' },
    { irany: 'Bejövő', szamlaszam: 'X-2', brutto: 500000, kelt: '2026-11-02', fizh: '2026-11-15' },
    { irany: 'Bejövő', szamlaszam: 'D-9', brutto: 125000, kelt: '2026-11-01', tipus: 'D' },
  ];
  const p = ctx.bankParositas_(b.tetelek, szamlak);
  const parja = (kozl) => { const i = b.tetelek.findIndex(t => t.kozlemeny === kozl); return [...p[i].szamlak].map(j => szamlak[j].szamlaszam).join(',') + '|' + p[i].mod; };
  assert.equal(parja('SM-2026/5568'), 'SM-2026/5568|számlaszám');
  assert.equal(parja('BTESA1874025'), 'BTESA187025|összeg', 'egyetlen pontos összegű jelölt');
  assert.equal(parja('OB/ZHV14'), '0B/ZHV14|számlaszám', 'O betű = 0');
  assert.equal(parja('ECMPB-2026-15'), 'E-CMPB-2026-15|számlaszám', 'bevétel a kimenő számlával');
  assert.equal(parja('FV/2022/1'), '|');
  assert.match(p[b.tetelek.findIndex(t => t.kozlemeny === 'FV/2022/1')].megjegyzes, /2 azonos összegű/);
  assert.equal(parja('23232323-2-17'), '|', 'adó: nem párosít (a díjbekérőhöz sem)');
  console.log('Bank-tesztek rendben.');
}

// pénzmozgás a bank szerint
{
  const B = (o) => Object.assign({ 'Cég': 'Company B Kft.', 'Dátum': '2026-11-13', 'Banki díj': 0, 'Kategória': '', 'Számla': '' }, o);
  const h = ctx.bankOsszesites_([
    B({ 'Összeg': -12700, 'Banki díj': -361, 'Számla': 'SM-2026/5568' }),
    B({ 'Összeg': 39425000, 'Számla': 'E-CMPB-2026-15' }),
    B({ 'Összeg': -214662, 'Banki díj': -1302, 'Kategória': 'bér' }),
    B({ 'Összeg': -125000, 'Banki díj': -867, 'Kategória': 'adó / járulék / támogatás' }),
    B({ 'Összeg': 25887888, 'Kategória': 'adó / járulék / támogatás' }),
    B({ 'Összeg': -1404, 'Kategória': 'banki díj' }),
    B({ 'Összeg': 1691868, 'Kategória': 'hitel' }),
    B({ 'Összeg': -782000, 'Kategória': 'hitel' }),
    B({ 'Összeg': -219030, 'Banki díj': -1329 }),
    B({ 'Összeg': -10416354, 'Kategória': 'finanszírozás' }),
    B({ 'Összeg': 5000 }),
    B({ 'Dátum': '2026-10-30', 'Összeg': -635, 'Kategória': 'banki díj' }),
    B({ 'Cég': 'Company A', 'Összeg': -1 }),
  ], ['Company B Kft.', 'Company A']);
  const fej = ctx.BANK_HAVI_FEJ || ['Hónap', 'Számlákra fizetve', 'Számla nélküli kiadás', 'Bér', 'Adó, járulék', 'Banki díjak',
    'Hiteltörlesztés', 'Számlákból befolyt', 'Támogatás, visszatérítés', 'Hitelfelvét', 'Egyéb bevétel'];
  const nov = Object.fromEntries(fej.map((n, i) => [n, h[0].sorok[1][i]]));
  assert.equal(h[0].sorok[0][0], '2026-10');
  assert.equal(h[0].sorok[0][5], 635);
  assert.deepEqual(nov, { 'Hónap': '2026-11', 'Számlákra fizetve': 12700, 'Számla nélküli kiadás': 219030 + 10416354, 'Bér': 214662,
    'Adó, járulék': 125000, 'Banki díjak': 361 + 1302 + 867 + 1404 + 1329, 'Hiteltörlesztés': 782000, 'Számlákból befolyt': 39425000,
    'Támogatás, visszatérítés': 25887888, 'Hitelfelvét': 1691868, 'Egyéb bevétel': 5000 });
  assert.equal(h[1].sorok.length, 1);
  console.log('Banki összesítő-teszt rendben.');
}

// más hivatkozás a közleményben: csak valószínű párosítás
{
  const p = ctx.bankParositas_([{ datum: '2026-11-20', osszeg: -849250, kozlemeny: '2525H0620', kategoria: '' }],
    [{ irany: 'Bejövő', szamlaszam: '2626H2375', brutto: 849250, kelt: '2026-10-21', fizh: '2026-11-20' }]);
  assert.equal(p[0].mod, 'összeg');
  assert.match(p[0].megjegyzes, /^ellenőrizd: a közleményben „2525H0620” áll/);
  assert.equal(ctx.masHivatkozas_('GABONA VEVO Kft E-CMPB-14', 'E-CMPB-2026-14'), '');
  assert.equal(ctx.masHivatkozas_('66427047', '66427047'), '');
  const a = ctx.osszesitoAdatok_([
    { 'Cég': 'H', 'Irány': 'Bejövő', 'Pénznem': 'HUF', 'Teljesítés': '2026-10-20', 'Fizetési határidő': '2026-11-20', 'Bruttó': 849250,
      'Partner': 'Magbolt', 'Számlaszám': '2626H2375', 'Fizetési mód': 'átutalás', 'Fizetve': '2026-11-20 ? (a közleményben „2525H0620” áll)' },
    { 'Cég': 'H', 'Irány': 'Bejövő', 'Pénznem': 'HUF', 'Teljesítés': '2026-10-20', 'Fizetési határidő': '2026-11-20', 'Bruttó': 100,
      'Partner': 'X', 'Számlaszám': 'X-1', 'Fizetési mód': 'átutalás', 'Fizetve': '2026-11-19' },
  ], ['H'], '2026-12-04', { H: ['2026-10-30', '2026-11-30'] });
  assert.equal(a.lejart.length, 1, 'a „?”-es nem számít kifizetettnek');
  assert.equal(a.lejart[0][1], 14);
  assert.equal(a.lejart[0][3], 'Magbolt');
  const b = ctx.osszesitoAdatok_([{ 'Cég': 'S', 'Irány': 'Bejövő', 'Pénznem': 'HUF', 'Teljesítés': '2026-10-01', 'Fizetési határidő': '2026-10-05',
    'Bruttó': 5, 'Partner': 'P', 'Számlaszám': 'P-1', 'Fizetési mód': 'átutalás' }], ['S'], '2026-12-04', { H: ['2026-10-30', '2026-11-30'] });
  assert.equal(b.lejart.length, 0, 'bankkivonat nélkül nem mondjuk lejártnak');
  console.log('Ellenőrizendő párosítás-teszt rendben.');
}

// .STM export (nincs megnevezés): tételkódok alapján
{
  const t = (kod, partner, kozlemeny) => ({ kod, partner, kozlemeny, megnevezes: '', dijtetel: false });
  assert.equal(ctx.bankKategoria_(Object.assign(t('12A76', '', ''), { megnevezes: ctx.BANK_KODOK ? ctx.BANK_KODOK['12A76'] : 'Hitelfolyósítás folyószámlahitel' }), []), 'hitel');
  assert.equal(ctx.bankKategoria_(t('12C77', 'Mváros Önk. Minta', '500000000738075'), []), 'adó / járulék / támogatás');
  assert.equal(ctx.bankKategoria_(t('12C77', 'LÁPAFŐ KÖZSÉGI ÖNKORM. PÓTLÉK', '58'), []), 'adó / járulék / támogatás');
  console.log('STM-kategória-teszt rendben.');
}

// számlázz.hu banki tranzakció: mezők és duplikátum-szűrés a kivonattal
{
  const t = ctx.banktranzAdatok_(banktranz);
  assert.equal(t.id, '98765'); assert.equal(t.datum, '2026-11-20'); assert.equal(t.osszeg, -849250);
  assert.equal(t.partner, 'Minta Kft.'); assert.equal(t.partnerSzamla, '11111111-22222222', 'a partner számlája, nem a sajátunk');
  assert.equal(t.sajatSzamla, '11773016-22222222'); assert.equal(t.kozlemeny, '2525H0620'); assert.equal(t.technikai, false);
  assert.equal(ctx.banktranzAdatok_(banktranz.replace('<irany>KI', '<irany>BE')).osszeg, 849250);
  const s = (ceg, datum, osszeg, dij, szlz) => ({ ceg, datum, osszeg, dij, szlz });
  const sorok = [
    s('H', '2026-11-20', -849250, -1200, false),
    s('H', '2026-11-20', -849250, 0, true),   // ugyanaz a kivonatban → törlendő
    s('H', '2026-11-20', -1200, 0, true),     // a díj, ami a kivonatban a fő tétel mellett van → törlendő
    s('H', '2026-11-20', -849250, 0, true),   // második ugyanilyen: a kivonatban csak egy van → marad
    s('S', '2026-11-20', -849250, 0, true),   // másik cég → marad
  ];
  assert.deepEqual(Array.from(ctx.bankDuplikatumok_(sorok)), [1, 2]);
  // a kivonat időszakán belül minden számlázz.hu-s sor kiesik, a széleken csak az egyezők
  const idoszak = [
    s('H', '2026-11-02', -5000, 0, false), s('H', '2026-11-30', -100, 0, false),
    s('H', '2026-11-02', -986, 0, true),     // első nap, nem egyezik → marad
    s('H', '2026-11-15', -359, 0, true),     // közbülső nap → kiesik
    s('H', '2026-11-30', -100, 0, true),     // utolsó nap, egyezik → kiesik
    s('H', '2026-12-01', -100, 0, true),     // a kivonat után → marad
    s('S', '2026-11-15', -359, 0, true),     // másik cég → marad
  ];
  assert.deepEqual(Array.from(ctx.bankDuplikatumok_(idoszak)), [3, 4]);
  // díjak a partner nevével is „banki díj”-ak
  assert.equal(ctx.szlzKategoria_('2610205829', 'AXIÁL KFT', 'Tranzakciós díjrész', false), 'banki díj');
  assert.equal(ctx.szlzKategoria_('FeedBC: E001', '', 'GIRO átutalás jutaléka', false), 'banki díj');
  assert.equal(ctx.szlzKategoria_('2610205829', 'AXIÁL KFT', 'GIRO átutalás terhelése', false), '');
  assert.equal(ctx.szlzKategoria_('', '', 'Hitelfolyósítás folyószámlahitel', false), 'hitel');
  assert.equal(ctx.szlzKategoria_('', 'Társ.bizt.járulék', 'GIRO átutalás terhelése', false), 'adó / járulék / támogatás');
  assert.equal(ctx.szlzKategoria_('426046 UEM PENZVISSZATERITES', 'BASF HUNGARIA KFT.', 'GIRO átutalás jóváírása', false), 'adó / járulék / támogatás');
  console.log('Banki tranzakció (számlázz.hu) teszt rendben.');
}


// ── Kifizetés állapota a banki párokból ─────────────────────────────────
{
  assert.equal(JSON.stringify(ctx.kifizetesAllapot_([])), JSON.stringify({ datum: '', allapot: '', jegyzet: '' }));
  const egy = ctx.kifizetesAllapot_([{ datum: '2026-10-13', osszeg: 59700, megjegyzes: '' }]);
  assert.equal(egy.allapot, 'kifizetve');
  assert.equal(egy.datum, '2026-10-13');
  assert.equal(egy.jegyzet, '');
  const valoszinu = ctx.kifizetesAllapot_([{ datum: '2026-10-01', osszeg: 127000, megjegyzes: 'ellenőrizd: a közleményben „X1” áll' }]);
  assert.equal(valoszinu.allapot, 'ellenőrizd');
  assert.match(valoszinu.jegyzet, /X1/);
  const ketto = ctx.kifizetesAllapot_([
    { datum: '2026-10-13', osszeg: 100, megjegyzes: 'eltérő összeg: számla 200 Ft, utalás 100 Ft' },
    { datum: '2026-10-20', osszeg: 100, megjegyzes: '' }]);
  assert.equal(ketto.allapot, 'eltérő összeg');
  assert.equal(ketto.datum, '2026-10-20', 'a legutolsó utalás dátuma');
  assert.equal(ctx.allapotFelirat_('díjbekérő – nem számla', 'https://x'), 'OK', 'a díjbekérőnél is a PDF számít');
  assert.equal(ctx.allapotFelirat_('OK – PDF e-mailből', 'nincs PDF'), 'HIÁNYZÓ PDF');
  assert.equal(ctx.fizetesiModNorm_('ja/method of payment banki átutalás szám'), 'átutalás');
  assert.equal(ctx.szovegSzam_('1 587 500'), 1587500);
  assert.equal(ctx.szovegSzam_('MGKR-1'), null);
  
// ── Kézzel rendezve és heti összefoglaló ─────────────────────────────────
{
  assert.equal(ctx.allapotFelirat_('', 'nincs PDF', true), 'KÉZZEL RENDEZVE');
  assert.equal(ctx.allapotFelirat_('', 'https://x', true), 'OK');
  assert.equal(ctx.kezi_(true), true);
  assert.equal(ctx.kezi_('TRUE'), true);
  assert.equal(ctx.kezi_(''), false);
  const sor = (o) => Object.assign({ 'Cég': 'A Kft.', 'Irány': 'Bejövő', 'Kelt': '2026-11-01', 'Teljesítés': '2026-11-01',
    'Fizetési mód': 'átutalás', 'Pénznem': 'HUF', 'Típus': 'SZ', 'Kifizetés': '', 'Egyeztetés': 'OK', 'PDF': 'https://x' }, o);
  const sorok = [
    sor({ 'Partner': 'Lejárt Bt.', 'Számlaszám': 'L-1', 'Bruttó': 1000, 'Fizetési határidő': '2026-11-20' }),
    sor({ 'Partner': 'Kézi Bt.', 'Számlaszám': 'K-1', 'Bruttó': 2000, 'Fizetési határidő': '2026-11-21', 'Kézzel rendezve': true,
          'Egyeztetés': 'KÉZZEL RENDEZVE', 'PDF': 'nincs PDF' }),
    sor({ 'Partner': 'Esedékes Kft.', 'Számlaszám': 'E-1', 'Bruttó': 3000, 'Fizetési határidő': '2026-12-09' }),
    sor({ 'Partner': 'Hiány Kft.', 'Számlaszám': 'H-1', 'Bruttó': 4000, 'Egyeztetés': 'HIÁNYZÓ PDF', 'PDF': 'nincs PDF',
          'Kifizetés': 'ellenőrizd', 'Fizetési mód': 'bankkártya' }),
  ];
  const l = ctx.hetiOsszefoglaloTartalom_(sorok, ['A Kft.'], '2026-12-07', { 'A Kft.': ['2026-11-01', '2026-12-02'] }, 'https://sheet');
  assert.match(l.targy, /1 lejárt, 1 esedékes, 1 hiányzó PDF/);
  assert.match(l.szoveg, /Lejárt Bt\./);
  assert.doesNotMatch(l.szoveg, /Kézi Bt\./, 'a kézzel rendezett sor kimarad');
  assert.match(l.szoveg, /Hiány Kft\. H-1 4 000 Ft \(ellenőrizd\)/);
  assert.match(l.szoveg, /2026\.12\.02 \(5 napja\) – RÉGI/);
  assert.match(l.html, /https:\/\/sheet/);
  console.log(l.targy);
}

assert.equal(ctx.vesszoCsere_('=IF(A1>1,"a, b",COUNTA(B1,C1))'), '=IF(A1>1;"a, b";COUNTA(B1;C1))', 'idézőjelen belül marad a vessző');
  assert.equal(ctx.partnerEgyezik_('VILLANYOS Kft.', 'VILLANYOS Ipari, Kereskedelmi és Szolgáltató Kft'), true);
  assert.equal(ctx.partnerEgyezik_('Autolizing Zrt', 'Bank Lízing Zrt.'), false);
  {
    const p = ctx.bankParositas_([{ datum: '2026-10-13', osszeg: -503927, kozlemeny: 'FV/2022/15297', kategoria: '', partner: 'Autolizing Zrt' }],
      [{ irany: 'Bejövő', szamlaszam: '2026/01238525', brutto: 503927, tipus: 'SZ', kelt: '2026-10-05', fizh: '2026-10-15', partner: 'Autolizing Zrt.' }]);
    assert.match(p[0].megjegyzes, /^közlemény: „FV\/2022\/15297”/, 'azonos partnernél nem „ellenőrizd”');
    assert.equal(ctx.kifizetesAllapot_([{ datum: '2026-10-13', osszeg: 503927, megjegyzes: p[0].megjegyzes }]).allapot, 'kifizetve');
  }
  console.log('Kifizetés és állapot teszt rendben.');
}

{
  // Telefonnal fotózott számla a Drive-ban
  assert.equal(ctx.kepTipus_('image/heic', 'IMG_9435.heic'), 'image/heic');
  assert.equal(ctx.kepTipus_('application/octet-stream', 'IMG_1.HEIC'), 'image/heic');
  assert.equal(ctx.kepTipus_('image/jpeg', 'x.jpg'), 'image/jpeg');
  assert.equal(ctx.kepTipus_('', 'x.JPG'), 'image/jpeg');
  assert.equal(ctx.kepTipus_('application/pdf', 'szamla.pdf'), '');
  assert.equal(ctx.kepTipus_('application/vnd.google-apps.spreadsheet', 'Számlanapló'), '');
  assert.equal(ctx.geminiKeres_('QUJD', true, 'image/heic').contents[0].parts[0].inlineData.mimeType, 'image/heic');
  assert.equal(ctx.geminiKeres_('QUJD', true).contents[0].parts[0].inlineData.mimeType, 'application/pdf');
  console.log('Fotós számla teszt rendben.');
}
