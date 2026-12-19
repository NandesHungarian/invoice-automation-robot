/**
 * ENGLISH SUMMARY
 * The robot itself. Runs inside Google Apps Script under the owner's Google account.
 * Identifiers are in Hungarian because the users are Hungarian; see docs/ARCHITECTURE.md
 * for an English map of the main functions.
 *
 *  doPost                     receives e-invoices + bank transactions from szamlazz.hu (via the Worker)
 *  gmailCsatolmanyokMentese   hourly: saves invoice PDFs from Gmail, reads them, adds rows to the log
 *  driveFeltoltottekFeldolgozasa_  hourly (from the Gmail run): PDFs / phone photos dropped into the Drive folder, scanned batches split
 *  egyeztetes                 matches official (NAV) invoice rows with their PDFs
 *  bankEgyeztetes             matches bank transactions to invoices, categorises the rest
 *  osszesito                  rebuilds the one-page finance dashboard
 *
 * Config (KONFIG) holds placeholders in this public copy. Secrets are never in the code:
 * beallitas() generates them and stores them in Script Properties.
 */
/**
 * apps-script/Code.gs
 * ─────────────────────────────────────────────────────
 * Számla-robot — Google Apps Script (a privát Google-fiókkal fut, ahová a
 * céges számlák továbbítódnak).
 *
 * A Drive „Számlák” mappájában minden almappa egy cég (pl. Company A,
 * Company B Kft.). Minden cég saját számlázz.hu-kulcsot kap, ebből
 * tudjuk, melyik cég fiókjából jött a számla.
 *
 * 1. doPost: a Cloudflare Worker ide továbbítja a számlázz.hu XML-t (a saját
 *    és a NAV-ból lehívott számlákat is). → PDF + XML a cég mappájába, egy sor
 *    a Számlanaplóba.
 * 2. gmailCsatolmanyokMentese (óránként): a postafiók új leveleiből a
 *    „számla” szót tartalmazó, PDF-es, céges leveleket menti. A PDF szövegéből
 *    kiolvassa a dátumokat, a számlaszámot, az összeget és a kiállító
 *    adószámát; magánszámlát nem ment.
 * 3. egyeztetes (minden futás végén): a NAV-os sorokat összeveti az e-mailben
 *    jött PDF-ekkel, és beírja az eredményt az „Egyeztetés” oszlopba.
 *
 * A mappa hónapja a teljesítés dátuma (ha nincs, a kelt; ha az sincs, a levél
 * dátuma) — l. KONFIG.HONAP.
 *
 * Kell hozzá a Drive API szolgáltatás (Szolgáltatások → Drive API → v3) a
 * PDF-szöveg kiolvasásához.
 *
 * Titkos érték ebben a fájlban NINCS: a kulcsokat a beallitas() generálja és
 * a Script tulajdonságai közé menti (TOKEN, KEY_POSTFIX, CEGEK, SHEET_ID).
 */

const KONFIG = {
  // A „Számlák” mappa (company-b@example.com osztotta meg); alatta minden
  // almappa egy cég. Új cég: új almappa, majd a beallitas() újrafuttatása.
  SZAMLAK_MAPPA_ID: 'YOUR_INVOICES_FOLDER_ID',

  // Miről ismerjük fel egy levélben, melyik cégé (a cégmappa nevével). Előbb a
  // levél címzett/feladó címeit nézzük, utána a tárgyat és a szöveget
  // (továbbított levélnél ott van az eredeti címzett is). Kisbetűvel.
  CEG_JELEK: {
    'Company A': ['company-a@example.com', 'company a', 'companya', '12121212'],
    'Company B Kft.': ['company-b@example.com', 'company b', 'companyb', '23232323'],
  },

  // A saját adószámok (első 8 számjegy) — a PDF-ben a kiállítóét keressük,
  // ezeket kihagyjuk.
  SAJAT_ADOSZAMOK: ['12121212', '23232323'],

  // A saját cégek neve partnerként (a Partnerek lap ezt nem tanulhatja félre).
  SAJAT_NEVEK: { '12121212': "Company A Kft.", '23232323': 'Company B Kft.' },

  // Akiknek földbérleti díjat fizetünk akkor is, ha a közleményben nem áll „földbérlet”.
  FOLDBERLET_PARTNEREK: ['Minta Ilona'],

  // Saját (nem céges) címek: ha innen jön a levél, az is csak továbbítás —
  // a kiállítót a továbbított részből keressük.
  SAJAT_CIMEK: ['owner@example.com'],

  // Melyik dátum hónapjába kerüljön a számla: 'telj' (teljesítés) vagy 'kelt'.
  HONAP: 'telj',

  // Gmail-keresés a számlás levelekre (tárgy és szöveg). A Gmail egész
  // szavakra keres, ezért kellenek a ragozott alakok is.
  // A számlázz.hu-s értesítőket kihagyjuk: azok a számlák az adatkapcsolaton
  // jönnek, PDF-fel együtt.
  SZAMLA_KERESES: '(számla OR számlát OR számlája OR számlánkat OR számlák OR számlaértesítő OR díjbekérő ' +
                  'OR szamla OR invoice) has:attachment -from:szamlazz.hu',

  // Első futáskor eddig nézünk vissza.
  KEZDO_DATUM: '2026/10/01',

  // Az e-mailes PDF-eket előbb a Google ingyenes szövegfelismerője + a
  // címkekereső olvassa. A Geminit (GEMINI_API_KEY) csak akkor hívjuk, ha így
  // hiányzik vagy gyanús egy fontos mező — ez pénzbe kerülhet, ezért:
  // a legolcsóbb modell, és havonta legfeljebb GEMINI_HAVI_MAX hívás.
  GEMINI_MODELLEK: ['gemini-3.5-flash-lite'],
  GEMINI_HAVI_MAX: 50,


  // Magánból fizetett számlák, amelyeket a robot magától nem ismer fel (pl. a partnernek
  // máskor a cég is utalt): számlaszámok, vagy számlaszám nélküli sornál az Azonosító.
  MAGANBOL_FIZETETT: ['SZ/0000001/00001/00001', 'A00000001/0001/00001',
                      'scan:00000000000000000000000000000001'],   // példa: számlaszám nélküli papírszámla

  // Kézzel rendezettnek vett számlák: számlaszám → megjegyzés. Az egyeztetés bepipálja
  // a „Kézzel rendezve” oszlopot, és (ha üres) beírja a megjegyzést. Ha bekerült, törölhető innen.
  KEZI_RENDEZETT: {},

  // Banki tétel kategóriája a közlemény alapján (ha a Kategória cella üres): közleményrészlet → kategória.
  BANK_KATEGORIAK: {},
};

// A Számlanaplóban minden cégnek saját munkalapja van, ezekkel az oszlopokkal.
// A technikai oszlopok (a duplikáció-szűréshez és a számlázz.hu-nyugtához)
// a sor végén vannak, rejtve.
const OSZLOPOK = ['Irány', 'Kelt', 'Teljesítés', 'Fizetési határidő', 'Partner', 'Bruttó', 'Fizetési mód', 'Fizetve', 'Kifizetés',
                  'Egyeztetés', 'Kézzel rendezve', 'Megjegyzés', 'Számlaszám', 'PDF', 'Partner adószám', 'Pénznem', 'E-számla', 'XML', 'Forrás', 'Típus',
                  'Rögzítve', 'Cég', 'Azonosító', 'Iktatószám'];
const REJTETT_OSZLOPOK = ['Cég', 'Azonosító', 'Iktatószám'];

// ── Egyszeri beállítás ────────────────────────────────────────────────────

/**
 * Egyszer kell futtatni a szerkesztőből (Futtatás → beallitas).
 * Létrehozza a titkos tokent, cégenként egy számlázz.hu-kulcsot, a
 * Számlanaplót, és bekapcsolja az óránkénti Gmail-mentést. A Végrehajtási
 * naplóba kiírja, mit hova kell bemásolni. A kulcsokat ne küldd el senkinek,
 * csevegésbe se. Többször is futtatható, a meglévő kulcsokat nem írja felül.
 */
function beallitas() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('KEY_POSTFIX')) props.setProperty('KEY_POSTFIX', veletlen_(5).toUpperCase());
  if (!props.getProperty('TOKEN')) props.setProperty('TOKEN', veletlen_(40));
  const cegek = cegek_();
  lapok_();
  idozitoBekapcsolasa();

  Logger.log('Számlák mappa: ' + gyoker_().getUrl());
  Logger.log('keypostfix (a regisztrációs levélbe): ' + props.getProperty('KEY_POSTFIX'));
  Logger.log('APPS_SCRIPT_TOKEN (Cloudflare-be): ' + props.getProperty('TOKEN'));
  Object.keys(cegek).forEach(id => {
    Logger.log('SZAMLAZZ_KEY – ' + cegek[id].nev + ' (ennek a cégnek a számlázz.hu-fiókjába): ' + cegek[id].kulcs);
  });
}

/** Óránkénti Gmail-mentés bekapcsolása (a beallitas() is meghívja). */
function idozitoBekapcsolasa() {
  const marVan = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'gmailCsatolmanyokMentese');
  if (!marVan) ScriptApp.newTrigger('gmailCsatolmanyokMentese').timeBased().everyHours(1).create();
}

/** A Számlák mappa almappái a cégek; mindegyik kap egy saját kulcsot. */
function cegek_() {
  const props = PropertiesService.getScriptProperties();
  const cegek = JSON.parse(props.getProperty('CEGEK') || '{}');
  const it = gyoker_().getFolders();
  while (it.hasNext()) {
    const mappa = it.next();
    const nev = mappa.getName().trim();
    if (nev.charAt(0) === '_') continue;
    if (!cegek[mappa.getId()]) cegek[mappa.getId()] = { nev: nev, kulcs: veletlen_(35) + props.getProperty('KEY_POSTFIX') };
    cegek[mappa.getId()].nev = nev;
  }
  props.setProperty('CEGEK', JSON.stringify(cegek));
  return cegek;
}

// ── Webapp: a Cloudflare Worker hívja ─────────────────────────────────────

function doGet() {
  return json_({ ok: true, service: 'szamla-robot' });
}

function doPost(e) {
  try {
    const props = PropertiesService.getScriptProperties();
    if (!e || !e.parameter || !props.getProperty('TOKEN') || e.parameter.token !== props.getProperty('TOKEN')) {
      return json_({ ok: false, error: 'unauthorized' });
    }
    const ceg = cegKulcsbol_(JSON.parse(props.getProperty('CEGEK') || '{}'), e.parameter.key);
    if (!ceg) return json_({ ok: false, error: 'unknown key' });

    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      const xml = e.postData.contents;
      if (/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:[\w-]+:)?banktranz\b/.test(xml)) {
        return json_(mentsBanktranz_(xml, ceg));
      }
      return json_(mentsSzamlazzXml_(xml, ceg));
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function mentsSzamlazzXml_(xml, ceg) {
  const meta = kinyer_(xml);
  if (!meta.irany || !meta.id) return { ok: false, error: 'unsupported document or missing <alap><id>' };

  // A számlázz.hu ugyanazt a számlát többször is elküldi (pl. ha változik a
  // fizetési állapota). Az <alap><id> alapján ismerjük fel; ilyenkor nem
  // mentünk újra, csak ugyanazzal az iktatószámmal nyugtázzuk.
  const azon = ceg.id + ':' + (meta.irany === 'Bejövő' ? 'be' : 'ki') + ':' + meta.id;
  const talalat = azonKeres_(azon);
  if (talalat) return { ok: true, iktatoszam: talalat.iktatoszam, duplicate: true };
  const sheet = lap_(ceg.nev);

  const kimeno = meta.irany === 'Kimenő';
  const datum = honapDatum_(meta.telj, meta.kelt, Utilities.formatDate(new Date(), 'Europe/Budapest', 'yyyy-MM-dd'));
  const mappa = utvonal_(DriveApp.getFolderById(ceg.id), [meta.irany, datum.slice(0, 4), datum.slice(5, 7)]);
  const nev = fajlnev_(datum, kimeno ? meta.vevo : meta.szallito, meta.brutto, meta.deviza, meta.szamlaszam);

  let pdfUrl = 'nincs PDF';
  if (meta.pdfBase64) {
    const blob = Utilities.newBlob(Utilities.base64Decode(meta.pdfBase64), 'application/pdf', nev + '.pdf');
    pdfUrl = mappa.createFile(blob).getUrl();
  }
  const xmlUrl = utvonal_(mappa, ['_adatok']).createFile(nev + '.xml', xml, 'text/xml').getUrl();

  // Folyó sorszám az összes cégre (a korábbi, soronkénti számozás 1000 alatt volt).
  const props = PropertiesService.getScriptProperties();
  const sorszam = Number(props.getProperty('IKTATO_SORSZAM') || 1000) + 1;
  props.setProperty('IKTATO_SORSZAM', String(sorszam));
  const iktatoszam = 'SZR-' + Utilities.formatDate(new Date(), 'Europe/Budapest', 'yyyyMMdd') + '-' + sorszam;
  sorHozzaadasa_(sheet, {
    'Azonosító': azon, 'Iktatószám': iktatoszam, 'Cég': ceg.nev, 'Irány': meta.irany,
    'Kelt': meta.kelt, 'Teljesítés': meta.telj, 'Fizetési határidő': meta.fizh,
    'Partner': kimeno ? meta.vevo : meta.szallito, 'Partner adószám': kimeno ? meta.vevoAdoszam : meta.szallitoAdoszam,
    'Számlaszám': meta.szamlaszam, 'Bruttó': meta.brutto, 'Pénznem': meta.deviza, 'PDF': pdfUrl, 'XML': xmlUrl,
    'Forrás': meta.nav ? 'NAV (számlázz.hu)' : 'számlázz.hu', 'Típus': meta.tipus, 'Rögzítve': new Date(),
    'Fizetési mód': meta.fizmod, 'E-számla': meta.eszamla,
  });
  return { ok: true, iktatoszam: iktatoszam };
}

// ── Gmail-csatolmányok (időzítő hívja) ────────────────────────────────────

function gmailCsatolmanyokMentese() {
  const props = PropertiesService.getScriptProperties();
  const most = new Date();
  // Az előző futás óta érkezett levelek (egy óra átfedéssel; a duplikációt a
  // Számlanapló azonosítója szűri). Első futáskor a KEZDO_DATUM óta.
  // Az előző futás óta érkezett levelek (egy óra átfedéssel; a duplikációt az
  // azonosító szűri, a már elutasított PDF-et a KIHAGYOTT lista).
  const utolso = Number(props.getProperty('GMAIL_UTOLSO') || 0);
  const ota = utolso ? 'after:' + Math.floor(utolso / 1000 - 3600) : 'after:' + KONFIG.KEZDO_DATUM;
  const kihagyott = JSON.parse(props.getProperty('GMAIL_KIHAGYOTT') || '{}');
  Object.keys(kihagyott).forEach(k => { if (most.getTime() - kihagyott[k] > 10 * 86400000) delete kihagyott[k]; });
  const stat = { level: 0, pdfNelkul: 0, nemCeges: 0, nemSzamla: 0, mentett: 0, igazolas: 0, koteg: 0 };
  // Az Apps Script egy futása legfeljebb 6 perc; előtte megállunk, és a
  // következő futás (az időpont frissítése nélkül) onnan folytatja.
  const kezdet = Date.now();
  let felbeszakadt = false;

  GmailApp.search(KONFIG.SZAMLA_KERESES + ' ' + ota, 0, 100).forEach(thread => {
    thread.getMessages().forEach(msg => {
      if (felbeszakadt || Date.now() - kezdet > IDOKORLAT_MS) { felbeszakadt = true; return; }
      stat.level++;
      // Az Apple Mail (és más levelezők) a PDF-et gyakran „beágyazott”
      // csatolmányként küldi — ezeket is kérjük, a típusszűrő úgyis csak a
      // PDF-eket hagyja meg.
      const pdfek = msg.getAttachments({ includeInlineImages: true, includeAttachments: true })
        .filter(a => a.getContentType() === 'application/pdf' || /\.pdf$/i.test(a.getName()));
      if (!pdfek.length) { stat.pdfNelkul++; return; }

      const cimek = [msg.getTo(), msg.getCc(), msg.getFrom(), msg.getHeader('X-Forwarded-For')].join(' ');
      // A levél alapján sejtett cég — PDF-enként felülírja, ha a számlán
      // (vevő neve, adószáma) egyértelműen szerepel egy cégünk. Így egy
      // levélben jöhet mindkét cég számlája is.
      const levelCeg = cegFelismerese_(cimek, msg.getSubject() + '\n' + msg.getPlainBody(), KONFIG.CEG_JELEK);

      const levelDatum = Utilities.formatDate(msg.getDate(), 'Europe/Budapest', 'yyyy-MM-dd');
      const kuldo = eredetiKuldo_(msg.getFrom(), msg.getPlainBody(), KONFIG.CEG_JELEK, KONFIG.SAJAT_CIMEK);
      pdfek.forEach(att => {
        if (Date.now() - kezdet > IDOKORLAT_MS) { felbeszakadt = true; return; }
        // A PDF tartalma alapján azonosítunk: ugyanaz a számla több levélből
        // (pl. többszöri továbbítás) is csak egyszer kerül be.
        const azon = 'pdf:' + md5_(att.getBytes());
        if (kihagyott[azon] || azonMegvan_(azon)) return;
        // Kötegben szkennelt PDF (sok oldal, benne több számla, igazolás): szétvágjuk,
        // a részeket a következő futás olvassa be. Az elektronikus (szöveges) hosszú számla marad egyben.
        const attBlob = att.copyBlob();
        const oldal = attBlob.getBytes().length > NAGY_PDF_BAJT ? 999 : oldalszam_(attBlob);
        if (oldal > MAX_SZAMLA_OLDAL && szkennelt_(attBlob)) {
          const mod = kotegKezelese_(att.copyBlob().setName(att.getName()), oldal, null);
          if (mod !== 'egy') {
            if (mod === 'felre') kotegErtesito_([att.getName() + ' (' + msg.getSubject() + ')']);
            stat.koteg++;
            kihagyott[azon] = most.getTime();
            return;
          }
        }

        let adat = {};
        let pdfCeg = '';
        let hiba = false;
        let igazolas = null;
        let szoveg = '';
        try {
          const olvasas = szamlaOlvasas_(att.copyBlob(), cimek + '\n' + msg.getPlainBody());
          adat = olvasas.adat;
          szoveg = olvasas.szoveg;
          pdfCeg = cegFelismerese_('', olvasas.cegSzoveg, KONFIG.CEG_JELEK);
          igazolas = olvasas.bankIgazolas || null;
        } catch (err) {
          hiba = true;   // átmeneti hiba lehet: a következő futás újrapróbálja
          Logger.log('PDF-kiolvasás nem sikerült (' + att.getName() + '): ' + err);
        }
        // Banki igazolás: nem számla — a Bank lapra kerül, és a párosítás kifizetettnek jelöli a számlát.
        if (igazolas) {
          if (bankIgazolasMentese_(att.copyBlob(), igazolas, pdfCeg || levelCeg)) stat.igazolas++;
          kihagyott[azon] = most.getTime();
          return;
        }
        // Ami nem számla (pl. szerződés, teljesítésigazolás, árajánlat a „számla” szóval a levélben).
        if (nemSzamlaIrat_(adat, szoveg)) {
          stat.nemSzamla++;
          if (!hiba) kihagyott[azon] = most.getTime();
          Logger.log('Nem számlának látszó PDF, nem mentem: ' + att.getName() + ' (' + msg.getSubject() + ')');
          return;
        }
        const cegNev = pdfCeg || levelCeg;
        const cegMappa = cegNev ? cegMappaNevbol_(cegNev) : null;
        if (!cegMappa) { stat.nemCeges++; kihagyott[azon] = most.getTime(); return; }          // nem céges (vagy nem egyértelmű) → nem mentjük
        // Ugyanaz a számla más fájlként (pl. újra letöltve): számlaszám alapján.
        const sheet = lap_(cegNev);
        if (adat.szamlaszam && gmailSzamlaMarMegvan_(sheet, cegNev, adat.szamlaszam)) { kihagyott[azon] = most.getTime(); return; }
        const datum = honapDatum_(adat.telj, adat.kelt, levelDatum);
        const mappa = utvonal_(cegMappa, ['Bejövő', datum.slice(0, 4), datum.slice(5, 7)]);
        const partner = adat.kiallito || kuldo;
        const nev = datum + '_' + slug_(partner) + '_' + slug_(att.getName().replace(/\.pdf$/i, '')) + '.pdf';
        const url = fajlMentese_(mappa, att.copyBlob().setName(nev)).getUrl();
        const beirva = zarral_(() => sorHozzaadasa_(sheet, {
          'Azonosító': azon, 'Cég': cegNev, 'Irány': 'Bejövő', 'Kelt': adat.kelt || '', 'Teljesítés': adat.telj || '',
          'Fizetési határidő': adat.fizh || '', 'Partner': partner, 'Partner adószám': adat.adoszam || '',
          'Számlaszám': adat.szamlaszam || '', 'Bruttó': adat.brutto || '', 'Pénznem': adat.penznem || '', 'PDF': url,
          'Forrás': 'Gmail', 'Típus': tipusKod_(adat.tipus), 'Fizetési mód': adat.fizmod || '',
          'Rögzítve': new Date(),
        }) || true, 30000);
        if (!beirva) { felbeszakadt = true; return; }
        felvettAzonok_.push(azon);
        if (azonKeszlet_) azonKeszlet_[azon] = true;
        stat.mentett++;
        Logger.log('Felvéve: ' + cegNev + ' – ' + partner + ' ' + (adat.szamlaszam || '') + ' (' + att.getName() + ')');
      });
    });
  });
  props.setProperty('GMAIL_KIHAGYOTT', JSON.stringify(kihagyott));
  Logger.log('Átnézett számlás levelek: ' + stat.level + ', PDF nélkül: ' + stat.pdfNelkul +
             ', nem céges / nem egyértelmű: ' + stat.nemCeges + ', nem számla: ' + stat.nemSzamla +
             ', mentett PDF: ' + stat.mentett + ', banki igazolás: ' + stat.igazolas + ', köteg: ' + stat.koteg);
  if (felbeszakadt) {
    Logger.log('Időkorlát közel: megálltam, a következő futás folytatja (egyeztetés is akkor).');
    return;
  }
  props.setProperty('GMAIL_UTOLSO', String(most.getTime()));
  // A Drive-ba kézzel feltett PDF-ek is ezzel az óránkénti futással mennek.
  try {
    driveFeltoltottekFeldolgozasa_(kezdet);
  } catch (err) {
    Logger.log('Drive-ba feltett PDF-ek feldolgozása nem sikerült: ' + err);
  }
  const eltelt = Date.now() - kezdet;
  Logger.log('Mentés kész ' + Math.round(eltelt / 1000) + ' mp alatt.');
  if (eltelt > EGYEZTETES_HATAR_MS) {
    Logger.log('Az egyeztetés a következő futásra marad (különben kifutnánk a 6 perces korlátból).');
    return;
  }
  egyeztetes();
  felvettEllenorzese_();
  try {
    hetiOsszefoglaloHaKell_();
  } catch (err) {
    Logger.log('Heti összefoglaló nem ment ki: ' + err);
  }
}

/** Ebben a futásban felvett sorok azonosítói (a futás végén ellenőrizzük, megvannak-e). */
const felvettAzonok_ = [];

/** Ha egy most felvett sor sem a cég lapján, sem az archív lapon nincs, szólunk. */
function felvettEllenorzese_() {
  const hianyzik = felvettAzonok_.filter(azon => !azonKeres_(azon));
  if (hianyzik.length) Logger.log('FIGYELEM: ' + hianyzik.length + ' most felvett sor eltűnt a táblázatból: ' + hianyzik.join(', '));
  else if (felvettAzonok_.length) Logger.log('Ellenőrzés: mind a ' + felvettAzonok_.length + ' felvett sor megvan.');
}

/**
 * A táblázatot egyszerre csak egy futás írhatja (óránkénti futás, kézi
 * indítás, a számlázz.hu-tól érkező adat). Ha a zár a megadott időn belül
 * nem szerezhető meg, nem fut le, és null-t ad vissza.
 */
function zarral_(fn, varasMs) {
  const zar = LockService.getScriptLock();
  if (!zar.tryLock(varasMs || 120000)) {
    Logger.log('Egy másik futás dolgozik a táblázaton, ezt most kihagyom (a következő futás pótolja).');
    return null;
  }
  try {
    const eredmeny = fn();
    SpreadsheetApp.flush();
    return eredmeny;
  } finally {
    zar.releaseLock();
  }
}

/** Egy futás ennyi ideig dolgozik fel új PDF-et (a 6 perces korlát előtt). */
const IDOKORLAT_MS = 2.5 * 60 * 1000;
/** Az egyeztetés csak akkor indul, ha a futás eddig ennél rövidebb volt (különben a következő futás végzi). */
const EGYEZTETES_HATAR_MS = 3 * 60 * 1000;

/**
 * Az összes ismert azonosító (cégek lapjai + archív lap), futásonként egyszer
 * beolvasva: így a sok PDF egyenkénti keresése nem viszi el az időt.
 */
let azonKeszlet_ = null;
function azonMegvan_(azon) {
  if (!azonKeszlet_) {
    azonKeszlet_ = {};
    lapok_().concat([archiv_()]).forEach(sheet => {
      if (sheet.getLastRow() < 2) return;
      const fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      const c = fej.indexOf('Azonosító');
      if (c === -1) return;
      sheet.getRange(2, c + 1, sheet.getLastRow() - 1, 1).getValues().forEach(r => { if (r[0]) azonKeszlet_[r[0]] = true; });
    });
  }
  return !!azonKeszlet_[azon];
}

/**
 * Fájl mentése a mappába. Ha ugyanilyen nevű és méretű fájl már ott van
 * (pl. egy félbeszakadt korábbi futásból), azt használja, nem ment újat.
 */
function fajlMentese_(mappa, blob) {
  const meret = blob.getBytes().length;
  const it = mappa.getFilesByName(blob.getName());
  while (it.hasNext()) {
    const f = it.next();
    if (f.getSize() === meret) return f;
  }
  return mappa.createFile(blob);
}

// ── Drive-ba kézzel feltett PDF-ek (a Számlák mappa gyökerében) ──────────

/**
 * A Számlák mappába közvetlenül (nem cégmappába) feltett PDF-ek és telefonos
 * számlafotók (JPG, PNG, HEIC — ezeket a Gemini olvassa): kiolvassa,
 * felismeri a céget, átnevezi és a cég Bejövő/év/hó mappájába teszi, és
 * felveszi a Számlanaplóba („Drive” forrással, az egyeztetés úgy kezeli,
 * mint az e-mailes PDF-eket). Ami nem számla (pl. összesítő, kivonat), a
 * „_Nem számla” mappába kerül; aminél a cég nem egyértelmű, a helyén marad.
 * Az óránkénti Gmail-futás hívja. Visszaadja, hány új számla került a naplóba;
 * a kezdet a futás kezdete (időkorláthoz).
 */
function driveFeltoltottekFeldolgozasa_(kezdet) {
  const gyoker = gyoker_();
  const props = PropertiesService.getScriptProperties();
  // Amit egyszer már átnéztünk, de nem tudtunk elmozdítani (pl. más tulajdona),
  // azt soha többé nem olvassuk be újra.
  const kesz = JSON.parse(props.getProperty('DRIVE_KESZ') || '{}');
  const stat = { mentett: 0, nemSzamla: 0, nemCeges: 0, marMegvan: 0, fotoVar: 0, igazolas: 0, szetvagott: 0, kotegek: [] };
  const ma = Utilities.formatDate(new Date(), 'Europe/Budapest', 'yyyy-MM-dd');
  // Áthelyezés; ha nem megy (a fájl másé), megjegyezzük, hogy kész.
  const athelyez = (f, mappa) => {
    try { f.moveTo(mappa); return true; } catch (err) { kesz[f.getId()] = true; return false; }
  };

  // A kicsik előre: egy nagy fájl ne vegye el az időt a többitől.
  const fajlok = [];
  const it = gyoker.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    if (f.getName().charAt(0) === '_' || kesz[f.getId()]) continue;
    if (f.getMimeType() !== 'application/pdf' && !/\.pdf$/i.test(f.getName()) && !kepTipus_(f.getMimeType(), f.getName())) continue;
    fajlok.push(f);
  }
  fajlok.sort((a, b) => a.getSize() - b.getSize());
  // A kiolvasott fotók: a ciklus után számlánként csoportosítjuk (egy számla több fotón).
  const fotok = [];

  for (const f of fajlok) {
    if (Date.now() - kezdet > IDOKORLAT_MS) { Logger.log('Időkorlát közel: a többit a következő futás veszi.'); break; }
    // Kötegben szkennelt (sok oldalas) PDF: nem olvassuk be egyben, hanem a
    // _Beolvasott/várakozik mappába tesszük, és szólunk, hogy szét kell vágni.
    // Telefonnal fotózott számla (JPG/PNG/HEIC): egy kép = egy oldal; a több oldalas
    // számla fotóit a ciklus után fűzzük össze.
    const kep = kepTipus_(f.getMimeType(), f.getName());
    const oldal = kep ? 1 : f.getSize() > NAGY_PDF_BAJT ? 999 : oldalszam_(f.getBlob());
    if (oldal > MAX_SZAMLA_OLDAL) {
      // Szkennelt köteg: szétvágjuk (a részek a Számlák mappába kerülnek, a következő futás olvassa őket).
      const mod = szkennelt_(f.getBlob()) ? kotegKezelese_(f.getBlob().setName(f.getName()), oldal, f) : 'felre';
      if (mod === 'vagas') { kesz[f.getId()] = true; stat.szetvagott++; continue; }
      if (mod === 'felre') {
        athelyez(f, utvonal_(gyoker, ['_Beolvasott', 'várakozik']));
        kesz[f.getId()] = true;
        stat.kotegek.push(f.getName() + (oldal === 999 ? ' (nagy fájl)' : ' (' + oldal + ' oldal)'));
        continue;
      }
      // 'egy': egyetlen hosszú dokumentum, egyben olvassuk
    }
    const blob = f.getBlob();
    const azon = (kep ? 'kep:' : 'pdf:') + md5_(blob.getBytes());
    if (azonMegvan_(azon)) {
      stat.marMegvan++;
      athelyez(f, utvonal_(gyoker, ['_Nem számla', 'már a naplóban']));
      continue;
    }
    let olvasas = { adat: {}, cegSzoveg: '' };
    try {
      olvasas = szamlaOlvasas_(blob, '', kep);
    } catch (err) {
      Logger.log('PDF-kiolvasás nem sikerült (' + f.getName() + '): ' + err);
      continue;
    }
    const adat = olvasas.adat;
    if (olvasas.bankIgazolas) {
      const igCeg = cegFelismerese_('', olvasas.cegSzoveg, KONFIG.CEG_JELEK);
      if (bankIgazolasMentese_(blob, olvasas.bankIgazolas, igCeg, f)) stat.igazolas++;
      else athelyez(f, utvonal_(gyoker, ['_Nem számla']));
      kesz[f.getId()] = true;
      continue;
    }
    // Fotót csak a Gemini tud megbízhatóan olvasni. Ha nem jutott el hozzá (nincs
    // kulcs, elfogyott a havi keret, hiba), a fotó a helyén marad, és a következő
    // futás újra megpróbálja — nem tesszük a „_Nem számla” mappába.
    if (kep && olvasas.forras === 'szövegfelismerés' && (!adat.szamlaszam || !adat.kelt)) {
      stat.fotoVar++;
      Logger.log('Fotó: most nem sikerült kiolvasni (Gemini nem érhető el), a helyén hagytam: ' + f.getName());
      continue;
    }
    // Bekérő levél, összesítő, egyenlegközlő: számlaszámra hivatkozik, de nem számla.
    const nemSzamlaLevel = /bekérő\s*levél|egyenlegközlő|fizetési\s*emlékeztető|folyószámla-?\s*kivonat|^\s*összesítő/im
      .test(String(olvasas.szoveg || '').slice(0, 3000));
    if (nemSzamlaLevel || nemSzamlaIrat_(adat, olvasas.szoveg)) {
      stat.nemSzamla++;
      athelyez(f, utvonal_(gyoker, ['_Nem számla']));
      Logger.log('Nem számlának látszik, a _Nem számla mappába tettem: ' + f.getName());
      continue;
    }
    const cegNev = cegFelismerese_('', olvasas.cegSzoveg, KONFIG.CEG_JELEK);
    const cegMappa = cegNev ? cegMappaNevbol_(cegNev) : null;
    if (!cegMappa) {
      stat.nemCeges++;
      kesz[f.getId()] = true;   // a helyén marad, de nem olvassuk újra minden órában
      Logger.log('Nem ismerem fel, melyik cégé, a helyén hagytam: ' + f.getName());
      continue;
    }
    if (kep) {
      fotok.push({ fajl: f, blob: blob, mime: kep, azon: azon, adat: adat, cegNev: cegNev, cegMappa: cegMappa,
                   nev: f.getName(), letrehozva: f.getDateCreated().getTime() });
      continue;
    }
    const sheet = lap_(cegNev);
    const datum = honapDatum_(adat.telj, adat.kelt, ma);
    const partner = adat.kiallito || '';
    const kiterjesztes = (f.getName().match(/\.(pdf|jpe?g|png|heic|heif|webp)$/i) || ['.pdf'])[0].toLowerCase();
    const eredeti = f.getName().replace(/\.(pdf|jpe?g|png|heic|heif|webp)$/i, '');
    const ujNev = datum + '_' + slug_(partner || 'ismeretlen') + '_' + slug_(eredeti) + kiterjesztes;
    const cel = utvonal_(cegMappa, ['Bejövő', datum.slice(0, 4), datum.slice(5, 7)]);
    let pdf = f;
    try {
      f.setName(ujNev);
      f.moveTo(cel);
    } catch (err) {
      // Más tulajdonában lévő fájl: másolat a helyére, az eredeti marad.
      pdf = fajlMentese_(cel, blob.setName(ujNev));
      kesz[f.getId()] = true;
    }
    const beirva = zarral_(() => sorHozzaadasa_(sheet, {
      'Azonosító': azon, 'Cég': cegNev, 'Irány': 'Bejövő', 'Kelt': adat.kelt || '', 'Teljesítés': adat.telj || '',
      'Fizetési határidő': adat.fizh || '', 'Partner': partner, 'Partner adószám': adat.adoszam || '',
      'Számlaszám': adat.szamlaszam || '', 'Bruttó': adat.brutto || '', 'Pénznem': adat.penznem || '',
      'PDF': pdf.getUrl(), 'Forrás': 'Drive', 'Típus': tipusKod_(adat.tipus), 'Fizetési mód': adat.fizmod || '',
      'Rögzítve': new Date(),
    }) || true, 30000);
    if (!beirva) { Logger.log('Nem írhattam a táblázatba: ' + f.getName()); continue; }
    felvettAzonok_.push(azon);
    if (azonKeszlet_) azonKeszlet_[azon] = true;
    stat.mentett++;
  }

  // Fotók: ugyanannak a számlának minden oldala egy sor és egy PDF.
  for (const csoport of fotoCsoportok_(fotok)) {
    try {
      if (fotoSzamlaMentese_(csoport, gyoker, ma, kesz)) stat.mentett++;
    } catch (err) {
      Logger.log('Fotós számla mentése nem sikerült (' + csoport.map(o => o.nev).join(', ') + '): ' + err);
    }
  }
  props.setProperty('DRIVE_KESZ', JSON.stringify(kesz));
  Logger.log('Drive-ba feltett PDF-ek – felvéve: ' + stat.mentett + ', nem számla: ' + stat.nemSzamla +
             ', cég nem egyértelmű: ' + stat.nemCeges + ', már a naplóban volt: ' + stat.marMegvan +
             ', szétvágott köteg: ' + stat.szetvagott + ', félretett köteg: ' + stat.kotegek.length +
             ', fotó vár olvasásra: ' + stat.fotoVar + ', banki igazolás: ' + stat.igazolas);
  if (stat.kotegek.length) kotegErtesito_(stat.kotegek);
  return stat.mentett;
}

/** Levél arról, hogy egy kötegben szkennelt PDF-et nem tudtam szétvágni (kézzel kell). */
function kotegErtesito_(lista) {
  try {
    GmailApp.sendEmail(KONFIG.SAJAT_CIMEK[0], 'Számla-robot: kötegben szkennelt PDF vár szétvágásra',
      'Ezek több dokumentumot tartalmaznak egy fájlban, és nem sikerült szétvágnom őket, ezért nem olvastam be:\n\n' +
      lista.join('\n') + '\n\nA Számlák/_Beolvasott/várakozik mappában vannak. Ha szétvágod őket (dokumentumonként ' +
      'egy PDF), és a darabokat a Számlák mappába teszed, a robot beolvassa őket.');
  } catch (err) {
    Logger.log('Értesítő e-mail nem ment ki: ' + err);
  }
}

// ── Kötegben szkennelt PDF szétvágása ────────────────────────────────────

/**
 * Sok oldalas szkennelt PDF (pl. a könyvelőnek egyben beszkennelt számlák és
 * banki igazolások). A Gemini megmondja, melyik oldaltól meddig tart egy-egy
 * dokumentum; a robot szétvágja, a darabokat a Számlák mappába teszi, és a
 * következő óránkénti futás úgy olvassa be őket, mintha kézzel tették volna fel.
 * Az eredeti a Számlák/_Beolvasott/kötegek mappába kerül.
 * Visszaad: 'egy' (egyetlen dokumentum, egyben olvasható), 'vagas' (a vágás
 * elindult), 'felre' (nem sikerült; a hívó teszi félre és szól).
 * f: a Drive-on lévő eredeti (ezt helyezzük át), vagy null (e-mail: másolatot mentünk).
 */
function kotegKezelese_(blob, oldal, f) {
  const nev = blob.getName();
  const reszek = oldal === 999 ? null : kotegReszei_(blob, oldal);
  if (!reszek) {
    if (!f) fajlMentese_(utvonal_(gyoker_(), ['_Beolvasott', 'várakozik']), blob);
    return 'felre';
  }
  if (reszek.length === 1) return 'egy';
  const gyoker = gyoker_();
  const archiv = utvonal_(gyoker, ['_Beolvasott', 'kötegek']);
  let eredeti = f;
  if (f) { try { f.moveTo(archiv); } catch (err) { /* másé: a helyén marad, a DRIVE_KESZ jelzi, hogy kész */ } }
  else eredeti = fajlMentese_(archiv, blob);
  Logger.log('Kötegben szkennelt PDF (' + oldal + ' oldal): ' + nev + ' → ' + reszek.length + ' dokumentum: ' +
             reszek.map(r => r.tol + '–' + r.ig + '. oldal ' + r.megnevezes).join('; '));
  const alap = nev.replace(/\.pdf$/i, '');
  // A pdf-lib aszinkron: a darabok a futás végén készülnek el, a következő futás olvassa be őket.
  pdfSzetvagasa_(blob, reszek).then(darabok => {
    darabok.forEach((d, i) => fajlMentese_(gyoker, d.setName(kotegDarabNev_(alap, reszek[i]))));
    Logger.log('Köteg szétvágva: ' + nev + ' → ' + darabok.length + ' PDF a Számlák mappában (a következő futás olvassa be).');
  }).catch(err => {
    Logger.log('Köteg szétvágása nem sikerült (' + nev + '): ' + err);
    try { eredeti.moveTo(utvonal_(gyoker, ['_Beolvasott', 'várakozik'])); } catch (e) { /* marad a kötegek mappában */ }
    kotegErtesito_([nev + ' (' + oldal + ' oldal)']);
  });
  return 'vagas';
}

/** A darab fájlneve, pl. „Beolvasás (03-04. oldal).pdf” — a sorrendben rendezhető. */
function kotegDarabNev_(alap, r) {
  const k = (n) => (n < 10 ? '0' : '') + n;
  return alap + ' (' + (r.tol === r.ig ? k(r.tol) : k(r.tol) + '-' + k(r.ig)) + '. oldal).pdf';
}

const AI_KOTEG_UTASITAS =
  'Ez a PDF több, egymás után beszkennelt dokumentumot tartalmazhat (számlák, díjbekérők, banki igazolások, ' +
  'szerződések stb.). Add meg sorban, melyik oldaltól melyik oldalig tart egy-egy dokumentum.\n' +
  '- Egy dokumentum: egy számla (akár több oldalas is), egy díjbekérő, egy banki igazolás vagy egy más irat. ' +
  'A számla folytatólagos oldalai (pl. „2/3. oldal”, tételsorok folytatása) ugyanahhoz a dokumentumhoz tartoznak.\n' +
  '- Minden oldal pontosan egy dokumentumhoz tartozzon, kihagyás és átfedés nélkül; az üres oldal az előtte ' +
  'lévő dokumentumhoz.\n' +
  '- tol, ig: az első és az utolsó oldal sorszáma a PDF-ben, 1-től.\n' +
  '- tipus: szamla, nyugta, dijbekero, elolegszamla, jovairas, bankigazolas vagy egyeb.\n' +
  '- megnevezes: rövid leírás, pl. a számla vagy díjbekérő sorszáma és a kiállító neve, vagy „banki igazolás”.';
const AI_KOTEG_MEZOK = ['dokumentumok'];

/** A Gemini szerinti dokumentumhatárok, ellenőrizve; null, ha nincs Gemini vagy a válasz nem jó. */
function kotegReszei_(blob, oldal) {
  const g = geminiProbalkozas_((kulcs, modell) => geminiOlvasas_(
    [{ mime: 'application/pdf', data: Utilities.base64Encode(blob.getBytes()) }],
    kulcs, modell, AI_KOTEG_UTASITAS + '\nA PDF ' + oldal + ' oldalas.', AI_KOTEG_MEZOK,
    (a) => (Array.isArray(a.dokumentumok) ? a.dokumentumok : [])));
  if (!g) return null;
  const reszek = kotegReszek_(oldal, g.eredmeny);
  if (!reszek) Logger.log('A köteg oldalhatárai nem egyértelműek (' + blob.getName() + '): ' + JSON.stringify(g.eredmeny));
  return reszek;
}

/** A dokumentumhatárok sorrendben, hézag és átfedés nélkül az 1..db oldalakra; különben null (tiszta függvény). */
function kotegReszek_(db, dokumentumok) {
  if (!Array.isArray(dokumentumok) || !dokumentumok.length || !(db > 0)) return null;
  const r = dokumentumok.map(d => ({
    tol: Number(d.tol), ig: Number(d.ig), tipus: String(d.tipus || ''), megnevezes: String(d.megnevezes || '').trim(),
  })).sort((a, b) => a.tol - b.tol);
  let kov = 1;
  for (const x of r) {
    if (x.tol !== kov || !(x.ig >= x.tol) || Math.round(x.tol) !== x.tol || Math.round(x.ig) !== x.ig) return null;
    kov = x.ig + 1;
  }
  return kov === db + 1 ? r : null;
}

/**
 * A PDF darabolása a pdf-lib könyvtárral (aszinkron). Visszaad: Promise<[Blob]>,
 * reszek szerint ({ tol, ig } 1-től számozott oldalak).
 */
async function pdfSzetvagasa_(blob, reszek) {
  const PDFDocument = pdfLib_().PDFDocument;
  const forras = await PDFDocument.load(new Uint8Array(blob.getBytes()), { ignoreEncryption: true });
  const ki = [];
  for (const r of reszek) {
    const uj = await PDFDocument.create();
    const idx = [];
    for (let i = r.tol - 1; i < r.ig; i++) idx.push(i);
    (await uj.copyPages(forras, idx)).forEach(o => uj.addPage(o));
    // objektumfolyam nélkül: így a szkennelt darabot a szkennelt_ felismeri (és mehet a Gemininek)
    const b = await uj.save({ useObjectStreams: false });
    ki.push(Utilities.newBlob(Array.from(new Int8Array(b.buffer, b.byteOffset, b.byteLength)), 'application/pdf', 'resz.pdf'));
  }
  return ki;
}

/**
 * A pdf-lib (MIT licenc, 1.17.1) a GitHub-tárolóból, a robot kódja mellől
 * (pdf-lib.min.js), ellenőrzőösszeggel. Ritkán kell (csak köteghez), ezért nem tároljuk.
 */
const PDF_LIB = { UTVONAL: 'apps-script/pdf-lib.min.js',
                  SHA256: '0f9a5cad07941f0826586c94e089d89b918c46e5c17cf2d5a3c6f666e3bc694f' };
let PDF_LIB_ = null;
function pdfLib_() {
  if (PDF_LIB_) return PDF_LIB_;
  const repo = typeof BETOLTO === 'object' ? BETOLTO : { REPO: 'YOUR_GITHUB_USER/YOUR_REPO', AG: 'main' };
  const v = UrlFetchApp.fetch('https://api.github.com/repos/' + repo.REPO + '/contents/' + PDF_LIB.UTVONAL + '?ref=' + repo.AG, {
    headers: { Authorization: 'Bearer ' + PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN'),
               Accept: 'application/vnd.github.raw' },
    muteHttpExceptions: true,
  });
  if (v.getResponseCode() !== 200) throw new Error('a pdf-lib nem tölthető le (HTTP ' + v.getResponseCode() + ')');
  const bajtok = v.getContent();
  const hash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bajtok)
    .map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
  if (hash !== PDF_LIB.SHA256) throw new Error('a pdf-lib ellenőrzőösszege nem egyezik');
  // A pdf-lib mentés közben setTimeout-tal „pihen”; az Apps Scriptben ilyen nincs — azonnal továbbmegy.
  if (typeof globalThis.setTimeout !== 'function') {
    globalThis.setTimeout = (fn) => { fn(); return 0; };
    globalThis.clearTimeout = () => {};
  }
  const ns = {};
  new Function(Utilities.newBlob(bajtok).getDataAsString('UTF-8')).call(ns);
  if (!ns.PDFLib || !ns.PDFLib.PDFDocument) throw new Error('a pdf-lib nem töltődött be');
  PDF_LIB_ = ns.PDFLib;
  return PDF_LIB_;
}

/**
 * Egy fotós számla (egy vagy több oldal) mentése. Több oldalnál a Gemini az
 * összes oldalt egyszerre olvassa, az oldalak egy PDF-be kerülnek a cég
 * Bejövő/év/hó mappájába, az eredeti fotók a _Beolvasott/fotók mappába.
 * Gyanús dátumnál a Gemini még egyszer, célzottan megnézi a dátumot; ha akkor
 * is gyanús, a fájl a feltöltés hónapjába kerül, és a sor megjegyzést kap.
 * Ha a PDF nem készül el, az első fotó a PDF, a többi linkje a megjegyzésbe kerül.
 */
function fotoSzamlaMentese_(csoport, gyoker, ma, kesz) {
  let kodolt = null;   // base64 csak akkor, ha tényleg megy a Gemininek
  const base64 = () => kodolt || (kodolt = csoport.map(o => ({ mime: o.mime, data: Utilities.base64Encode(o.blob.getBytes()) })));
  let adat = fotoAdatokOsszevonasa_(csoport.map(o => o.adat), ma);
  if (csoport.length > 1) {
    const g = geminiProbalkozas_((kulcs, modell) =>
      geminiOlvasas_(base64(), kulcs, modell, AI_UTASITAS + AI_TOBB_OLDAL, AI_MEZOK.concat(['oldalszamok'])));
    if (g) {
      const egyben = g.eredmeny;
      const sorrend = oldalSorrend_(csoport.length, egyben.oldalszamok);
      if (sorrend) csoport = sorrend.map(i => csoport[i]);
      Object.keys(adat).forEach(k => { if (!egyben[k]) egyben[k] = adat[k]; });
      adat = egyben;
    }
    Logger.log('Több oldalas fotós számla (' + csoport.length + ' oldal): ' + csoport.map(o => o.nev).join(', '));
  }
  const elso = csoport[0];
  const megjegyzes = [];
  let datum = honapDatum_(adat.telj, adat.kelt, ma);
  if (gyanusDatum_(adat.kelt || adat.telj, ma)) {
    const g = geminiProbalkozas_((kulcs, modell) =>
      geminiOlvasas_(base64(), kulcs, modell, AI_DATUM_UTASITAS, AI_DATUM_MEZOK));
    const ujra = g ? g.eredmeny : null;
    if (ujra && !gyanusDatum_(ujra.kelt || ujra.telj, ma)) {
      Logger.log('Dátum újraolvasva: ' + (adat.kelt || adat.telj || 'nincs') + ' → ' + (ujra.kelt || ujra.telj));
      AI_DATUM_MEZOK.forEach(m => { if (ujra[m]) adat[m] = ujra[m]; });
      datum = honapDatum_(adat.telj, adat.kelt, ma);
    } else {
      megjegyzes.push('a fotón olvasott dátum gyanús (' + (adat.kelt || adat.telj || 'nincs') + ') – ellenőrizd');
      datum = ma;
    }
  }
  const cegNev = elso.cegNev;
  const partner = adat.kiallito || '';
  const cel = utvonal_(elso.cegMappa, ['Bejövő', datum.slice(0, 4), datum.slice(5, 7)]);
  const elotag = datum + '_' + slug_(partner || 'ismeretlen') + '_';
  const kiterjesztes = (o) => (o.nev.match(/\.(jpe?g|png|heic|heif|webp)$/i) || ['.jpg'])[0].toLowerCase();
  const eredeti = (o) => slug_(o.nev.replace(/\.(jpe?g|png|heic|heif|webp)$/i, ''));

  let pdf = null;
  if (csoport.length > 1) {
    try {
      const nev = elotag + slug_(adat.szamlaszam || eredeti(elso)) + '.pdf';
      pdf = fajlMentese_(cel, fotokPdfbe_(csoport.map(o => o.fajl)).setName(nev));
    } catch (err) {
      Logger.log('A fotókat nem sikerült egy PDF-be fűzni: ' + err);
    }
  }
  // Az eredeti fotók: egy PDF mellett a _Beolvasott/fotók mappába, különben a hónap mappájába.
  const hova = pdf ? utvonal_(gyoker, ['_Beolvasott', 'fotók']) : cel;
  const fotoFajlok = csoport.map(o => {
    const ujNev = elotag + eredeti(o) + kiterjesztes(o);
    try {
      o.fajl.setName(ujNev);
      o.fajl.moveTo(hova);
      return o.fajl;
    } catch (err) {
      // Más tulajdonában lévő fájl: az eredeti marad; PDF nélkül másolat kerül a helyére.
      kesz[o.fajl.getId()] = true;
      return pdf ? o.fajl : fajlMentese_(hova, o.blob.setName(ujNev));
    }
  });
  if (!pdf) {
    pdf = fotoFajlok[0];
    if (fotoFajlok.length > 1) megjegyzes.push('további oldalak: ' + fotoFajlok.slice(1).map(f => f.getUrl()).join(' '));
  }
  const sheet = lap_(cegNev);
  const beirva = zarral_(() => sorHozzaadasa_(sheet, {
    'Azonosító': elso.azon, 'Cég': cegNev, 'Irány': 'Bejövő', 'Kelt': adat.kelt || '', 'Teljesítés': adat.telj || '',
    'Fizetési határidő': adat.fizh || '', 'Partner': partner, 'Partner adószám': adat.adoszam || '',
    'Számlaszám': adat.szamlaszam || '', 'Bruttó': adat.brutto || '', 'Pénznem': adat.penznem || '',
    'PDF': pdf.getUrl(), 'Forrás': 'Drive', 'Típus': tipusKod_(adat.tipus), 'Fizetési mód': adat.fizmod || '',
    'Megjegyzés': megjegyzes.join('; '), 'Rögzítve': new Date(),
  }) || true, 30000);
  if (!beirva) { Logger.log('Nem írhattam a táblázatba: ' + elso.nev); return false; }
  csoport.forEach(o => {
    felvettAzonok_.push(o.azon);
    if (azonKeszlet_) azonKeszlet_[o.azon] = true;
  });
  return true;
}

/**
 * A fotók egy A4-es PDF-be, oldalanként egy kép. A HEIC-et a PDF-készítő nem
 * ismeri, ezért a Drive saját, nagy felbontású előnézeti képét (JPEG) használjuk;
 * ez a telefon szerinti elforgatást is helyesen mutatja.
 */
function fotokPdfbe_(fajlok) {
  const oldalak = fajlok.map(f => {
    const kep = fotoJpegkent_(f);
    const bajtok = kep.getBytes();
    const meret = kepMeret_(bajtok) || { w: 210, h: 297 };
    return { mime: kep.getContentType() || 'image/jpeg', data: Utilities.base64Encode(bajtok), w: meret.w, h: meret.h };
  });
  return Utilities.newBlob(fotoPdfHtml_(oldalak), 'text/html', 'oldalak.html').getAs('application/pdf');
}

/** A fotó JPEG/PNG képként: a Drive előnézeti képe, vagy JPG/PNG-nél maga a fájl. */
function fotoJpegkent_(f) {
  try {
    const link = (Drive.Files.get(f.getId(), { fields: 'thumbnailLink' }) || {}).thumbnailLink;
    if (link) {
      const v = UrlFetchApp.fetch(link.replace(/=s\d+$/, '') + '=s2400', {
        headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true,
      });
      const b = v.getBlob();
      if (v.getResponseCode() === 200 && /^image\/(jpeg|png)/.test(String(b.getContentType()))) return b;
      Logger.log('Előnézeti kép nem jött (' + f.getName() + '): HTTP ' + v.getResponseCode() + ', ' + b.getContentType());
    }
  } catch (err) {
    Logger.log('Előnézeti kép hiba (' + f.getName() + '): ' + err);
  }
  if (/jpeg|png/.test(kepTipus_(f.getMimeType(), f.getName()))) return f.getBlob();
  throw new Error('a fotónak (' + f.getName() + ') még nincs előnézeti képe a Drive-ban');
}

/**
 * Telefonnal fotózott számla képtípusa (a Gemini ezeket fogadja), vagy '' ha nem kép.
 * A Drive a HEIC-et néha „application/octet-stream”-ként tárolja, ezért a név is számít.
 */
function kepTipus_(mime, nev) {
  const m = String(mime || '').toLowerCase();
  if (/^image\/(jpeg|png|heic|heif|webp)$/.test(m)) return m;
  const k = (String(nev || '').match(/\.(jpe?g|png|heic|heif|webp)$/i) || [])[1];
  if (!k) return '';
  const kk = k.toLowerCase();
  return 'image/' + (kk === 'jpg' ? 'jpeg' : kk);
}

/** Ennél nagyobb vagy több oldalas PDF-et kötegnek veszünk, nem egy számlának. */
const NAGY_PDF_BAJT = 8 * 1024 * 1024;
const MAX_SZAMLA_OLDAL = 6;

/** A PDF oldalszáma a fájl szerkezetéből (olvasás nélkül, gyorsan). 0, ha nem derül ki. */
function oldalszam_(blob) {
  const t = blob.getDataAsString('ISO-8859-1');
  // Az oldalfa (/Type /Pages) /Count értékei közül a legnagyobb a teljes oldalszám.
  let max = 0;
  const re = /\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages\b/g;
  let m;
  while ((m = re.exec(t))) max = Math.max(max, Number(m[1] || m[2]));
  return max;
}

/** E-mailből vagy kézzel Drive-ba feltett PDF-ből jött sor (nem hivatalos forrás). */
function emailes_(forras) {
  return forras === 'Gmail' || forras === 'Drive';
}

/**
 * Nem számla (szerződés, teljesítésigazolás, árajánlat): se számlaszám, se kelt;
 * vagy nincs számlaszáma, és a Gemini „egyeb”-nek látta, vagy a címe ilyen irat.
 */
function nemSzamlaIrat_(adat, szoveg) {
  const eleje = String(szoveg || '').slice(0, 3000);
  // Bankszámlakivonat (pl. e-mailben továbbítva): a forgalma a Bank lapra a letöltött kivonatból jön.
  if (/kivonat/i.test(eleje) && /nyitó\s*egyenleg|záró\s*egyenleg/i.test(eleje)) return true;
  if (szamlaszamErvenyes_(adat.szamlaszam)) return false;
  if (!adat.kelt || adat.tipus === 'egyeb') return true;
  return /^\s*(teljesítés\s*-?\s*igazolás|(megbízási|vállalkozási|tervezési|adásvételi|keret)?\s*szerződés|árajánlat|(kifizetési|támogatási)\s+kérelem)\s*$/im
    .test(eleje) || /(kifizetési|támogatási)\s+kérelem/i.test(eleje.slice(0, 300));
}

/** Számlaszámnak elfogadható-e: legalább 2 betű/számjegy, és nem bankszámlaszám (IBAN). */
function szamlaszamErvenyes_(szamlaszam) {
  const t = String(szamlaszam || '').replace(/\s/g, '');
  return t.replace(/[^0-9A-Za-z]/g, '').length >= 2 && !/^[A-Z]{2}\d{14,32}$/i.test(t);
}

/** A Gemini szerinti típus a lap kódjaival (díjbekérő: D, előlegszámla: ES), ahogy a számlázz.hu-s soroknál. */
function tipusKod_(t) {
  return { dijbekero: 'D', elolegszamla: 'ES' }[t] || t || '';
}

/**
 * Szkennelt sor, amelyhez később megjött a NAV-sor (ugyanaz a cég, irány és számlaszám):
 * párok { szk, nav } (tiszta függvény). A szkennelt sor PDF-je a NAV-sorhoz kerül.
 */
function szkenneltNavParok_(sorok) {
  const norm = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const parok = [], foglalt = {};
  sorok.forEach((s, i) => {
    if (s['Forrás'] !== 'Szkennelt' || norm(s['Számlaszám']).length < 5) return;
    const j = sorok.findIndex((n, k) => !foglalt[k] && k !== i && n['Forrás'] !== 'Szkennelt' && !emailes_(n['Forrás']) &&
      n['Irány'] === s['Irány'] && n['Cég'] === s['Cég'] && norm(n['Számlaszám']) === norm(s['Számlaszám']));
    if (j === -1) return;
    foglalt[j] = true;
    parok.push({ szk: i, nav: j });
  });
  return parok;
}

/** A szkennelt sorok összevonása a később megjött NAV-sorral: PDF, megjegyzés át; a szkennelt sor az archív lapra. */
function szkenneltSorokOsszevonasa_(sheet) {
  const adat = sheet.getDataRange().getValues();
  const fej = adat[0];
  const o = (nev) => fej.indexOf(nev) + 1;
  const sorok = adat.slice(1).map(r => { const x = {}; fej.forEach((n, i) => { x[n] = r[i]; }); return x; });
  const parok = szkenneltNavParok_(sorok);
  if (!parok.length) return;
  const arch = archiv_();
  parok.forEach(p => {
    const szk = sorok[p.szk], nav = sorok[p.nav];
    const navPdf = String(nav['PDF'] || '');
    if ((!navPdf || navPdf === 'nincs PDF') && szk['PDF']) sheet.getRange(p.nav + 2, o('PDF')).setValue(szk['PDF']);
    if (o('Megjegyzés') && !nav['Megjegyzés'] && szk['Megjegyzés']) sheet.getRange(p.nav + 2, o('Megjegyzés')).setValue(szk['Megjegyzés']);
    if (kezi_(szk['Kézzel rendezve']) && o('Kézzel rendezve')) sheet.getRange(p.nav + 2, o('Kézzel rendezve')).setValue(true);
    osszevonas_(sheet, o, p.nav, nav, szk);
    sorHozzaadasa_(arch, szk);
  });
  const torolt = sorokEltavolitasa_(sheet, parok.map(p => sorok[p.szk]['Azonosító']));
  if (torolt.length) Logger.log(sheet.getName() + ' – szkennelt sor összevonva a NAV-sorral: ' + torolt.length);
}

/** Számlaként felvett nem-számla sor: e-mailes vagy Drive-os, „egyeb” típusú, számlaszám nélküli, nem kézi. */
function nemSzamlaSor_(s) {
  if (!emailes_(s['Forrás']) || kezi_(s['Kézzel rendezve']) || szamlaszamErvenyes_(s['Számlaszám'])) return false;
  // „egyeb” típus, vagy se kelt, se érvényes számlaszám (pl. bankkivonat, kifizetési kérelem)
  return String(s['Típus']) === 'egyeb' || !s['Kelt'];
}

/**
 * A korábban számlaként felvett nem-számla iratok (pl. szerződés): a sor törlődik,
 * a PDF a Számlák/_Nem számla mappába kerül (nem a kukába).
 */
function nemSzamlaSorokRendezese_(sheet) {
  const adat = sheet.getDataRange().getValues();
  const fej = adat[0];
  const sorok = adat.slice(1).map(r => { const o = {}; fej.forEach((n, i) => { o[n] = r[i]; }); return o; }).filter(nemSzamlaSor_);
  if (!sorok.length) return;
  const mappa = utvonal_(gyoker_(), ['_Nem számla']);
  sorok.forEach(s => {
    const id = (/\/d\/([^/?]+)/.exec(String(s['PDF'] || '')) || [])[1];
    try {
      if (id) DriveApp.getFileById(id).moveTo(mappa);
    } catch (err) {
      Logger.log('A PDF nem került át a _Nem számla mappába (' + s['Partner'] + '): ' + err);
    }
  });
  const torolt = sorok.filter(s => sorokEltavolitasa_(sheet, [s['Azonosító']]).length);
  torolt.forEach(s => Logger.log(
    'Nem számla, kivettem a számlák közül (PDF: Számlák/_Nem számla): ' + sheet.getName() + ' – ' + s['Partner']));
  // A Partnerek lapon az ezekből tanult név is törlődik, ha más sor nem hivatkozik az adószámra.
  const adoszamok = torolt.map(s => adoszamKulcs_(s['Partner adószám'])).filter(Boolean);
  if (!adoszamok.length) return;
  const maradt = {};
  lapok_().forEach(l => {
    const a = l.getDataRange().getValues();
    const c = a[0].indexOf('Partner adószám');
    if (c !== -1) a.slice(1).forEach(r => { const k = adoszamKulcs_(r[c]); if (k) maradt[k] = true; });
  });
  const pLap = partnerLap_();
  const pAdat = pLap.getDataRange().getValues();
  for (let i = pAdat.length - 1; i >= 1; i--) {
    if (adoszamok.indexOf(String(pAdat[i][0])) !== -1 && !maradt[String(pAdat[i][0])]) pLap.deleteRow(i + 1);
  }
}

/**
 * Egy számla-PDF adatai. Előbb az ingyenes út: a Google szövegfelismerője +
 * a címkekereső. Csak ha így hiányzik/gyanús egy fontos mező, és van
 * GEMINI_API_KEY, és a havi keretből még van, akkor kérdezzük a Geminit (a
 * PDF-et képként is látja, így a szkennelt számlát is).
 * Visszaad: { adat, cegSzoveg (a cégfelismeréshez), szoveg (naplóhoz), forras }.
 */
function szamlaOlvasas_(blob, levelSzoveg, kepMime) {
  // Fotónál (kepMime: 'image/jpeg' stb.) a Google szövegfelismerője a JPG-t és PNG-t
  // olvassa, a HEIC-et nem; ha nem megy, üres szöveggel megyünk tovább a Geminihez.
  let t = '';
  if (!kepMime || /jpeg|png/.test(kepMime)) {
    try { t = pdfSzoveg_(blob); } catch (err) { if (!kepMime) throw err; }
  }
  // Banki igazolás („Online Számlatörténet”): nem számla, hanem fizetési bizonyíték.
  const igazolas = bankIgazolas_(t);
  if (igazolas) return igazolasOlvasas_(blob, kepMime, t, igazolas);
  const ingyenes = { adat: pdfAdatok_(t, KONFIG.SAJAT_ADOSZAMOK), cegSzoveg: t, szoveg: t, forras: 'szövegfelismerés' };
  // Elektronikus (szöveges) PDF-et és a számlázóprogramok számláit soha nem
  // küldjük a Gemininek — azokat a hagyományos módszer pontosan olvassa.
  if (!kepMime && (!szkennelt_(blob) || /szamlazz\.hu|billingo/i.test(String(levelSzoveg || '')))) return ingyenes;
  if (!hianyos_(ingyenes.adat)) return ingyenes;

  const g = geminiProbalkozas_((kulcs, modell) => geminiSzamlaAdatok_(blob, kulcs, modell, kepMime));
  if (!g) return ingyenes;
  const adat = g.eredmeny;
  if (adat.tipus === 'bankigazolas') return igazolasOlvasas_(blob, kepMime, t, { hianyos: true });
  // A cégfelismeréshez a teljes felismert szöveg is jó (vevő neve, adószáma).
  return { adat: adat, cegSzoveg: adat.vevoNev + ' ' + adat.vevoAdoszam + '\n' + t,
           szoveg: JSON.stringify(adat) + '\n' + t, forras: g.modell };
}

/**
 * Banki igazolás olvasása: ha a szövegből nem jött ki minden (szkennelt lap),
 * a Gemini olvassa. Visszaad: { adat: {}, cegSzoveg, szoveg, forras, bankIgazolas }.
 */
function igazolasOlvasas_(blob, kepMime, t, igazolas) {
  let ig = igazolas;
  let forras = 'szövegfelismerés';
  if (ig.hianyos) {
    const g = geminiProbalkozas_((kulcs, modell) => geminiOlvasas_(
      [{ mime: kepMime || 'application/pdf', data: Utilities.base64Encode(blob.getBytes()) }],
      kulcs, modell, AI_BANK_UTASITAS, AI_BANK_MEZOK, aiBankAdatok_));
    if (g) {
      // ami a Geminiből hiányzik, azt a szövegből olvasott mezőkből pótoljuk
      const szovegbol = igazolas.hianyos && igazolas.osszeg !== undefined ? igazolas : {};
      ig = g.eredmeny;
      ['datum', 'osszeg', 'kozlemeny', 'partner', 'ugyfel', 'tranzakcio', 'partnerSzamla']
        .forEach(k => { if (!ig[k] && szovegbol[k]) ig[k] = szovegbol[k]; });
      ig.hianyos = !ig.datum || !ig.osszeg;
      forras = g.modell;
    }
  }
  return { adat: {}, cegSzoveg: (ig.ugyfel || '') + '\n' + t, szoveg: t, forras: forras, bankIgazolas: ig };
}

/**
 * Gemini-hívás a havi kerettel (GEMINI_HAVI_MAX) és a modellek sorrendjével.
 * A hivas(kulcs, modell) végzi a kérést. Visszaad: { eredmeny, modell }, vagy
 * null, ha nincs kulcs, elfogyott a keret, vagy egyik modell sem sikerült.
 */
function geminiProbalkozas_(hivas) {
  const props = PropertiesService.getScriptProperties();
  const kulcs = props.getProperty('GEMINI_API_KEY');
  if (!kulcs) return null;
  const honap = Utilities.formatDate(new Date(), 'Europe/Budapest', 'yyyy-MM');
  const szamlalo = JSON.parse(props.getProperty('GEMINI_SZAMLALO') || '{}');
  if ((szamlalo[honap] || 0) >= KONFIG.GEMINI_HAVI_MAX) {
    Logger.log('Gemini: az e havi ' + KONFIG.GEMINI_HAVI_MAX + ' hívás elfogyott.');
    return null;
  }
  for (const modell of KONFIG.GEMINI_MODELLEK) {
    try {
      szamlalo[honap] = (szamlalo[honap] || 0) + 1;
      props.setProperty('GEMINI_SZAMLALO', JSON.stringify(szamlalo));
      return { eredmeny: hivas(kulcs, modell), modell: modell };
    } catch (err) {
      Logger.log('Gemini (' + modell + ') nem sikerült: ' + err);
      // Fizetési / jogosultsági hiba a projekt egészére vonatkozik: a többi modell sem menne.
      if (/HTTP (401|402|403)/.test(String(err))) break;
    }
  }
  return null;
}

/**
 * Szkennelt (csak képekből álló) PDF-e. A szöveges PDF-ben betűkészlet
 * („/Font”) van; a szkennerből jöttben csak képek. Ha a PDF tömörített
 * objektumfolyamot („/ObjStm”) használ, nem látunk bele — ilyenkor
 * szövegesnek vesszük, hogy biztosan ne kerüljön pénzbe.
 */
function szkennelt_(blob) {
  const s = Utilities.newBlob(blob.getBytes()).getDataAsString('ISO-8859-1');
  return s.indexOf('/Font') === -1 && s.indexOf('/ObjStm') === -1 && s.indexOf('/Image') !== -1;
}

/** Hiányzik vagy gyanús-e egy fontos mező az ingyenes kiolvasás után. */
function hianyos_(a) {
  // 100 Ft alatti „végösszeg” forintos számlán szinte biztosan egy tétel mennyisége.
  const osszegRossz = !Number(a.brutto) || (a.penznem === 'HUF' && Number(a.brutto) > 0 && Number(a.brutto) < 100);
  return !a.szamlaszam || !a.kelt || !(a.telj || a.fizh) || osszegRossz || !a.penznem || !a.adoszam;
}

const AI_UTASITAS =
  'Ez egy számla, nyugta vagy díjbekérő PDF-je (lehet szkennelt kép is). Olvasd ki az adatait pontosan úgy, ' +
  'ahogy a dokumentumon állnak — ne találgass; ami nincs rajta vagy nem olvasható, az legyen üres szöveg ' +
  '(az összegnél 0).\n' +
  '- Dátumok ÉÉÉÉ-HH-NN alakban: kelt = kiállítás/kibocsátás napja, telj = teljesítés napja, ' +
  'fizh = fizetési határidő/esedékesség.\n' +
  '- brutto: a fizetendő bruttó végösszeg számként (ezres elválasztó nélkül; jóváírásnál, sztornónál negatív). ' +
  'Ne a tételsorok mennyiségét vagy egységárát add meg.\n' +
  '- penznem: ISO-kód (HUF, EUR, …); „Ft” = HUF.\n' +
  '- szamlaszam: a számla sorszáma szóközök nélkül, ahogy a számlán áll.\n' +
  '- kiallito_*: aki a számlát kiállította (szállító, eladó); vevo_*: a vevő. Adószám úgy, ahogy a számlán áll ' +
  '(magyar: 12345678-1-23; külföldi: országkóddal, pl. IE4276970QH).\n' +
  '- fizetesi_mod: szó szerint a számláról (pl. „átutalás”, „Finanszírozás”, „készpénz”, „bankkártya”).\n' +
  '- tipus: szamla, nyugta, dijbekero, elolegszamla, jovairas vagy egyeb. Ha a dokumentum nem számla, hanem egy ' +
  'utalás banki igazolása (pl. „Online Számlatörténet”, terhelési vagy jóváírási értesítő): bankigazolas. Ha más, ' +
  'nem számla jellegű irat (szerződés, teljesítésigazolás, árajánlat, megrendelés): egyeb, és a szamlaszam üres ' +
  '(a szerződés vagy megrendelés száma nem számlaszám).';

// Banki igazolás (egy utalás adatai a bank netbankjából) — ha a szövegfelismerés nem elég.
const AI_BANK_UTASITAS =
  'Ez egy banki igazolás egyetlen utalásról (pl. MBH „Online Számlatörténet”). Olvasd ki pontosan, ne találgass; ' +
  'ami nincs rajta, az legyen üres szöveg (az összegnél 0).\n' +
  '- datum: a könyvelés dátuma (ha nincs, az értéknap) ÉÉÉÉ-HH-NN alakban.\n' +
  '- osszeg: a terhelés összege negatív számként, a jóváírás összege pozitívként (ezres elválasztó nélkül).\n' +
  '- kozlemeny: a közlemény szó szerint.\n' +
  '- partner: terhelésnél a címzett (kedvezményezett) neve, jóváírásnál a megbízó neve.\n' +
  '- ugyfel: a számlatulajdonos ügyfél neve és azonosítója, ahogy a lap tetején áll.\n' +
  '- tranzakcio: a tranzakcióazonosító.\n' +
  '- partner_szamla: az ellenszámla száma.';
const AI_BANK_MEZOK = ['datum', 'osszeg', 'kozlemeny', 'partner', 'ugyfel', 'tranzakcio', 'partner_szamla'];

// A fotók sorrendje nem mindig az oldalak sorrendje (pl. hátulról fotózva): a Gemini megmondja.
const AI_OLDAL_KERES =
  '\nAz oldalszamok mezőbe a képek sorrendjében írd be, hogy az adott kép a számla hányadik oldala, ahogy a ' +
  'lapon áll (pl. „Oldal: 2” vagy „2/3” → 2); ha egy képről nem derül ki, 0.';

// Több fotóból álló számla: minden oldal egy kérésben megy, a Gemini az egészet látja.
const AI_TOBB_OLDAL =
  '\nA képek ugyanannak a számlának az oldalai, sorrendben. Az adatokat az egész számla alapján add meg; ' +
  'a brutto a teljes bruttó végösszeg (gyakran az utolsó oldalon), ne a nettó összeg vagy egy részösszeg.' +
  AI_OLDAL_KERES;

// Gyanús dátum (hiányzik, vagy az évszám nem illik a feltöltés idejéhez): második, célzott olvasás.
const AI_DATUM_UTASITAS =
  'Ez egy számla fotója (több kép esetén ugyanannak a számlának az oldalai). Az előző kiolvasásnál a dátum ' +
  'gyanús volt: hiányzott, vagy az évszám nem illett a feltöltés idejéhez. Nézd meg újra nagyon figyelmesen a ' +
  'kiállítás (kelt), a teljesítés (telj) és a fizetési határidő (fizh) dátumát, az évszám minden számjegyét ' +
  'külön ellenőrizve. Ne a számlán szereplő más dátumot add meg (pl. gyártási év, forgalomba helyezés). ' +
  'ÉÉÉÉ-HH-NN alakban; ami nincs rajta vagy nem olvasható, az legyen üres szöveg. Ne találgass.';
const AI_DATUM_MEZOK = ['kelt', 'telj', 'fizh'];

const AI_MEZOK = ['szamlaszam', 'tipus', 'kelt', 'telj', 'fizh', 'brutto', 'penznem', 'kiallito_nev',
                  'kiallito_adoszam', 'vevo_nev', 'vevo_adoszam', 'fizetesi_mod'];

/** A Gemini válaszsémája (a generationConfig.responseSchema formátuma). */
function aiSema_(mezok) {
  const m = mezok || AI_MEZOK;
  const props = {};
  m.forEach(n => { props[n] = { type: 'STRING' }; });
  ['brutto', 'osszeg'].forEach(n => { if (props[n]) props[n] = { type: 'NUMBER' }; });
  if (props.oldalszamok) props.oldalszamok = { type: 'ARRAY', items: { type: 'NUMBER' } };
  if (props.dokumentumok) {
    const d = ['tol', 'ig', 'tipus', 'megnevezes'];
    props.dokumentumok = { type: 'ARRAY', items: { type: 'OBJECT', required: d, propertyOrdering: d, properties: {
      tol: { type: 'NUMBER' }, ig: { type: 'NUMBER' }, megnevezes: { type: 'STRING' },
      tipus: { type: 'STRING', enum: ['szamla', 'nyugta', 'dijbekero', 'elolegszamla', 'jovairas', 'bankigazolas', 'egyeb'] },
    } } };
  }
  if (props.tipus) props.tipus = { type: 'STRING', enum: ['szamla', 'nyugta', 'dijbekero', 'elolegszamla', 'jovairas', 'egyeb', 'bankigazolas'] };
  return { type: 'OBJECT', properties: props, required: m, propertyOrdering: m };
}

/** A PDF-et a Gemini API-nak küldi (generateContent), JSON-séma szerinti választ kér. */
function geminiSzamlaAdatok_(blob, kulcs, modell, mime) {
  return geminiOlvasas_([{ mime: mime, data: Utilities.base64Encode(blob.getBytes()) }], kulcs, modell);
}

/**
 * Egy vagy több fájl (PDF vagy fotó, base64) a Gemininek egy kérésben.
 * reszek: [{ mime, data }]; utasitas és mezok nélkül a teljes számlaolvasás.
 */
function geminiOlvasas_(reszek, kulcs, modell, utasitas, mezok, feldolgozo) {
  const hivas = (semaval) => UrlFetchApp.fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + modell + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': kulcs },
      payload: JSON.stringify(geminiKeres_(reszek, semaval, null, utasitas, mezok)),
      muteHttpExceptions: true,
    });
  let valasz = hivas(true);
  // Ha a séma formátumát nem fogadja el (400), séma nélkül, csak JSON-kéréssel
  // próbáljuk újra — a mezőket az utasítás is felsorolja.
  if (valasz.getResponseCode() === 400) valasz = hivas(false);
  if (valasz.getResponseCode() !== 200) {
    throw new Error('HTTP ' + valasz.getResponseCode() + ': ' + valasz.getContentText().slice(0, 300));
  }
  const json = JSON.parse(valasz.getContentText());
  const u = json.usageMetadata || {};
  Logger.log('Gemini (' + modell + ') tokenek: be ' + (u.promptTokenCount || '?') + ', ki ' +
             ((u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)));
  return geminiValaszFeldolgozasa_(json, feldolgozo);
}

/** A generateContent kérés törzse (tiszta függvény, tesztelhető). */
function geminiKeres_(adat, semaval, mime, utasitas, mezok) {
  // adat: egy base64 szöveg (mime-mal), vagy több rész: [{ mime, data }] — pl. egy számla oldalai.
  const reszek = Array.isArray(adat) ? adat : [{ mime: mime, data: adat }];
  const m = mezok || AI_MEZOK;
  const config = { responseMimeType: 'application/json', temperature: 0 };
  if (semaval) config.responseSchema = aiSema_(m);
  return {
    contents: [{
      role: 'user',
      parts: reszek.map(r => ({ inlineData: { mimeType: r.mime || 'application/pdf', data: r.data } })).concat([
        { text: (utasitas || AI_UTASITAS) + '\nA válasz egyetlen JSON-objektum ezekkel a kulcsokkal: ' + m.join(', ') + '.' },
      ]),
    }],
    generationConfig: config,
  };
}

/** A Gemini válaszából a kiolvasott adatok (tiszta függvény, tesztelhető). */
function geminiValaszFeldolgozasa_(valasz, feldolgozo) {
  const jelolt = (valasz.candidates || [])[0];
  if (!jelolt) throw new Error('nincs válasz' + (valasz.promptFeedback ? ': ' + JSON.stringify(valasz.promptFeedback) : ''));
  if (jelolt.finishReason && jelolt.finishReason !== 'STOP') throw new Error('félbemaradt: ' + jelolt.finishReason);
  const szoveg = ((jelolt.content || {}).parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
  // séma nélküli válasznál előfordulhat ```json … ``` keret
  const json = szoveg.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  return (feldolgozo || aiAdatok_)(JSON.parse(json));
}

/** A Gemini által kiolvasott banki igazolás, ellenőrizve (a bankIgazolas_ alakjában). */
function aiBankAdatok_(a) {
  const sz = (x) => String(x === undefined || x === null ? '' : x).trim();
  const n = typeof a.osszeg === 'number' ? a.osszeg : Number(sz(a.osszeg).replace(/[^0-9,.\-]/g, '').replace(',', '.'));
  const datum = isoDatum_(sz(a.datum));   // „2026.11.09.” alakban is jöhet
  const osszeg = isFinite(n) && n !== 0 ? n : 0;
  return { datum: datum, osszeg: osszeg, kozlemeny: sz(a.kozlemeny), partner: sz(a.partner), ugyfel: sz(a.ugyfel),
           tranzakcio: sz(a.tranzakcio), partnerSzamla: sz(a.partner_szamla), hianyos: !datum || !osszeg };
}

/** Az AI által kiolvasott mezők a pdfAdatok_ szerinti alakban, ellenőrizve. */
function aiAdatok_(a) {
  const datum = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '').trim()) ? String(d).trim() : '');
  const sz = (x) => String(x === undefined || x === null ? '' : x).trim();
  const brutto = typeof a.brutto === 'number' ? a.brutto : Number(sz(a.brutto).replace(/[\s.]/g, '').replace(',', '.'));
  return {
    kelt: datum(a.kelt),
    telj: datum(a.telj),
    fizh: datum(a.fizh),
    szamlaszam: sz(a.szamlaszam),
    brutto: isFinite(brutto) && brutto !== 0 ? brutto : '',
    penznem: sz(a.penznem).toUpperCase().replace(/^FT$/, 'HUF'),
    adoszam: sz(a.kiallito_adoszam),
    kiallito: sz(a.kiallito_nev),
    vevoNev: sz(a.vevo_nev),
    vevoAdoszam: sz(a.vevo_adoszam),
    fizmod: sz(a.fizetesi_mod),
    tipus: sz(a.tipus),
    oldalszamok: Array.isArray(a.oldalszamok) ? a.oldalszamok.map(Number) : [],
  };
}

/** A PDF szövege a Google beépített PDF-/szövegfelismerőjével (ideiglenes Google Docson át). */
function pdfSzoveg_(blob) {
  const doc = Drive.Files.create({ name: 'szamla-robot-ideiglenes', mimeType: 'application/vnd.google-apps.document' },
                                 blob, { ocrLanguage: 'hu' });
  try {
    return DocumentApp.openById(doc.id).getBody().getText();
  } finally {
    Drive.Files.remove(doc.id);
  }
}

/** Van-e már e-mailből jött sor ugyanennek a cégnek ugyanezzel a számlaszámmal. */
function gmailSzamlaMarMegvan_(sheet, ceg, szamlaszam) {
  const adat = sheet.getDataRange().getValues();
  const fej = adat[0];
  const iCeg = fej.indexOf('Cég'), iSz = fej.indexOf('Számlaszám'), iF = fej.indexOf('Forrás');
  return adat.slice(1).some(r => r[iCeg] === ceg && r[iF] === 'Gmail' && String(r[iSz]) === String(szamlaszam));
}

function cegMappaNevbol_(nev) {
  const it = gyoker_().getFolders();
  while (it.hasNext()) {
    const mappa = it.next();
    if (mappa.getName().trim() === nev) return mappa;
  }
  return null;
}

// ── Egyeztetés: NAV-os sorok ↔ e-mailben jött PDF-ek ─────────────────────

function egyeztetes() {
  if (zarral_(egyeztetes_, 60000) === null) Logger.log('Az egyeztetés most kimaradt.');
}

function egyeztetes_() {
  let t = Date.now();
  const ido = (mi) => { Logger.log(mi + ': ' + Math.round((Date.now() - t) / 1000) + ' mp'); t = Date.now(); };
  const potlasKeret = { db: 5 };   // futásonként legfeljebb ennyi PDF-et olvasunk el a pótláshoz
  lapok_().forEach(sheet => {
    nemSzamlaSorokRendezese_(sheet);
    szkenneltSorokOsszevonasa_(sheet);
    keziRendezes_(sheet);
    try { navAdatPotlas_(sheet, potlasKeret); } catch (err) { Logger.log('Fizetési mód pótlása nem sikerült (' + sheet.getName() + '): ' + err); }
    adattisztitas_(sheet);
    egyeztetesLapon_(sheet);
  });
  ido('Egyeztetés a lapokon');
  partnerNevekEgysegesitese();
  ido('Partnernevek');
  try {
    bankEgyeztetes();
    kozottiElszamolasAlkalmazasa_();
  } catch (err) {
    Logger.log('Banki egyeztetés nem sikerült: ' + err);
  }
  ido('Banki egyeztetés');
  lapok_().forEach(rendezes_);
  osszesito();
  ido('Rendezés és Összesítő');
  try {
    lapok_().forEach(formazas_);
    bankFormazas_();
  } catch (err) {
    Logger.log('Formázás nem sikerült: ' + err);
  }
  try {
    hianyzoPdfLista_();
  } catch (err) {
    Logger.log('A Hiányzó PDF-ek lap nem frissült: ' + err);
  }
  try {
    elszamolasokLap_();
  } catch (err) {
    Logger.log('Az Elszámolások lap nem frissült: ' + err);
  }
  ido('Formázás');
  return true;
}

// ── Szkennelt számlák (Számlák/_Beolvasott) ──────────────────────────────

// ── Banki egyeztetés (MBH számlatörténet a Számlák/_Bank mappából) ────────

const BANK_OSZLOPOK = ['Dátum', 'Cég', 'Összeg', 'Banki díj', 'Partner', 'Közlemény', 'Kategória', 'Számla',
                       'Párosítás', 'Megjegyzés', 'Partner számlaszáma', 'Banki megnevezés', 'Fájl', 'Kulcs'];

function bankLap_() {
  const ss = tablazat_();
  let bank = ss.getSheetByName('Bank');
  if (!bank) {
    bank = ss.insertSheet('Bank');
    bank.getRange(1, 1, 1, BANK_OSZLOPOK.length).setValues([BANK_OSZLOPOK]).setFontWeight('bold');
    bank.setFrozenRows(1);
    bank.hideColumns(BANK_OSZLOPOK.indexOf('Kulcs') + 1);
    bank.getRange('F:F').setNumberFormat('@');
  }
  return bank;
}

/**
 * Banki tranzakció a számlázz.hu-tól (Autokassza → online pénzügyi
 * adatkapcsolat 4.0, <banktranz> XML). A „Bank” lapra kerül; a párosítás a
 * következő egyeztetéskor fut. Ha ugyanez a tétel a letöltött kivonatból is
 * bekerül, a kivonat sora marad (abban a díjak is benne vannak).
 */
function mentsBanktranz_(xml, ceg) {
  const t = banktranzAdatok_(xml);
  if (!t.id) return { ok: false, error: 'missing <id>' };
  const bank = bankLap_();
  const bf = (nev) => BANK_OSZLOPOK.indexOf(nev);
  const kulcs = 'szlz:' + ceg.id + ':' + t.id;
  const adat = bank.getLastRow() > 1 ? bank.getRange(2, 1, bank.getLastRow() - 1, BANK_OSZLOPOK.length).getValues() : [];
  if (adat.some(r => r[bf('Kulcs')] === kulcs)) return { ok: true, duplicate: true };
  if (!t.datum || !t.osszeg) return { ok: true, skipped: true };
  const sorok = adat.map(r => bankDuplaSor_(r, bf)).concat([{ ceg: ceg.nev, datum: t.datum, osszeg: t.osszeg, dij: 0, szlz: true }]);
  if (bankDuplikatumok_(sorok).indexOf(sorok.length - 1) !== -1) return { ok: true, duplicate: true };
  const sor = {
    'Dátum': t.datum, 'Cég': ceg.nev, 'Összeg': t.osszeg, 'Banki díj': '', 'Partner': t.partner,
    'Közlemény': t.kozlemeny, 'Kategória': szlzKategoria_(t.kozlemeny, t.partner, t.tipus, t.technikai),
    'Partner számlaszáma': t.partnerSzamla, 'Banki megnevezés': t.tipus, 'Fájl': 'számlázz.hu', 'Kulcs': kulcs,
  };
  bank.getRange(bank.getLastRow() + 1, 1, 1, BANK_OSZLOPOK.length).setValues([BANK_OSZLOPOK.map(o => sor[o] ?? '')]);
  return { ok: true };
}

/**
 * Banki igazolás (egy utalás PDF-je a netbankból, e-mailben vagy a Drive-on)
 * a Bank lapra. A PDF a Számlák/_Bank/igazolások mappába kerül (fajl: az
 * eredeti Drive-fájl, ezt mozgatjuk; különben a blob másolata). Ha a tétel a
 * letöltött kivonatban már benne van, nem vesszük fel újra; ha a kivonat
 * később hozza, a kivonat sora marad (mint a számlázz.hu-s tételeknél).
 * Igaz, ha az igazolás rendben feldolgozva (felvéve vagy már megvolt).
 */
function bankIgazolasMentese_(blob, ig, cegNev, fajl) {
  if (!cegNev || !ig || ig.hianyos || !ig.datum || !ig.osszeg) {
    Logger.log('Banki igazolás, de nem olvasható ki teljesen vagy nem tudom, melyik cégé: ' +
               (blob.getName() || '') + ' (' + (cegNev || 'cég ?') + ', ' + JSON.stringify(ig || {}) + ')');
    return false;
  }
  const kiterjesztes = (String((fajl ? fajl.getName() : blob.getName()) || '').match(/\.[a-z0-9]{3,4}$/i) || ['.pdf'])[0].toLowerCase();
  const nev = ig.datum + '_' + slug_(ig.partner || 'utalas') + '_' + slug_(ig.kozlemeny || String(Math.round(Math.abs(ig.osszeg)))) + kiterjesztes;
  const mappa = utvonal_(gyoker_(), ['_Bank', 'igazolások']);
  let url = '';
  if (fajl) {
    try { fajl.setName(nev); fajl.moveTo(mappa); url = fajl.getUrl(); } catch (err) { url = ''; }
  }
  if (!url) url = fajlMentese_(mappa, blob.setName(nev)).getUrl();

  const bank = bankLap_();
  const bf = (n) => BANK_OSZLOPOK.indexOf(n);
  const kulcs = 'igazolas:' + (ig.tranzakcio ||
    [cegNev, ig.datum, Math.round(ig.osszeg), szamlaszamKulcs_(ig.kozlemeny)].join('|'));
  const adat = bank.getLastRow() > 1 ? bank.getRange(2, 1, bank.getLastRow() - 1, BANK_OSZLOPOK.length).getValues() : [];
  if (adat.some(r => r[bf('Kulcs')] === kulcs)) return true;
  const sorok = adat.map(r => bankDuplaSor_(r, bf)).concat([{ ceg: cegNev, datum: ig.datum, osszeg: ig.osszeg, dij: 0, szlz: true }]);
  if (bankDuplikatumok_(sorok).indexOf(sorok.length - 1) !== -1) {
    Logger.log('Banki igazolás: a tétel már a kivonatban van (' + ig.datum + ', ' + ig.osszeg + ' Ft, ' + ig.kozlemeny + ')');
    return true;
  }
  const sor = {
    'Dátum': ig.datum, 'Cég': cegNev, 'Összeg': ig.osszeg, 'Banki díj': '', 'Partner': ig.partner,
    'Közlemény': ig.kozlemeny, 'Kategória': bankKategoria_({ kozlemeny: ig.kozlemeny, partner: ig.partner, megnevezes: '' }, KONFIG.SAJAT_ADOSZAMOK),
    'Partner számlaszáma': ig.partnerSzamla || '', 'Banki megnevezés': 'banki igazolás', 'Fájl': url, 'Kulcs': kulcs,
  };
  bank.getRange(bank.getLastRow() + 1, 1, 1, BANK_OSZLOPOK.length).setValues([BANK_OSZLOPOK.map(o => sor[o] ?? '')]);
  Logger.log('Banki igazolás felvéve: ' + cegNev + ' ' + ig.datum + ' ' + ig.osszeg + ' Ft – ' + ig.partner + ' (' + ig.kozlemeny + ')');
  return true;
}

/**
 * A számlázz.hu-s tétel kategóriája. A díjak (tranzakciós díjrész, jutalék)
 * itt külön tételként jönnek, a partner nevével — ezek „banki díj”-ak, nem
 * számlafizetések.
 */
function szlzKategoria_(kozlemeny, partner, tipus, technikai) {
  const dij = /díj|jutalék/i.test(tipus || '') || (technikai && !partner);
  return bankKategoria_({ kozlemeny: kozlemeny || '', partner: partner || '', megnevezes: tipus || '', dijtetel: dij }, KONFIG.SAJAT_ADOSZAMOK);
}

/** A <banktranz> mezői (tiszta függvény, tesztelhető). Kiadás (KI) negatív. */
function banktranzAdatok_(xml) {
  const partnerBlokk = (/<(?:[\w-]+:)?partner\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?partner>/.exec(xml) || ['', ''])[1];
  const kulso = xml.replace(/<(?:[\w-]+:)?partner\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?partner>/, '');
  const osszeg = Math.abs(Number(String(elso_(kulso, 'osszeg')).replace(',', '.'))) || 0;
  const ki = /^KI$/i.test(elso_(kulso, 'irany'));
  return {
    id: elso_(kulso, 'id'),
    sajatSzamla: elso_(kulso, 'bankszamla'),
    datum: datum_(elso_(kulso, 'erteknap')),
    osszeg: ki ? -osszeg : osszeg,
    deviza: elso_(kulso, 'devizanem') || 'HUF',
    tipus: elso_(kulso, 'tipus'),
    technikai: /^(true|1)$/i.test(elso_(kulso, 'technikai')),
    partner: elso_(partnerBlokk, 'nev'),
    partnerSzamla: elso_(partnerBlokk, 'bankszamla'),
    kozlemeny: elso_(kulso, 'kozlemeny'),
  };
}

/**
 * MBH „Online Számlatörténet” (egy utalás igazolása) a PDF szövegéből, vagy
 * null, ha nem ilyen. A címke és az érték egy sorban vagy egymás alatti
 * sorban állhat. Ha a fontos mezők (dátum, összeg) nem jönnek ki, { hianyos: true }.
 */
function bankIgazolas_(szoveg) {
  const t = String(szoveg || '');
  if (!/online\s+sz[áa]mlat[öo]rt[ée]net/i.test(t) || !/(terhel[ée]s|j[óo]v[áa][íi]r[áa]s)\s+[öo]sszege/i.test(t)) return null;
  const CIMKEK = ['Tranzakció típusa', 'Beküldő csatorna', 'Megbízó neve', 'Megbízó számlaszáma', 'Megbízó bank', 'Címzett',
    'Ellenszámla száma', 'Közlemény', 'Esedékesség napja', 'Könyvelés', 'Tranzakcióazonosító', 'Narratív', 'Jóváírás',
    'Jóváírandó számla', 'Terhelés', 'Terhelendő számla', 'Értéknap', 'Jutalékok', 'Átváltási', 'Azonosító adatok', 'Kezdeményező'];
  const kis = (x) => x.toLowerCase().normalize('NFC');
  const cimke = (sor) => CIMKEK.some(c => kis(sor).indexOf(kis(c)) === 0);
  const sorok = t.split(/\r?\n/).map(x => x.replace(/\u00a0/g, ' ').trim()).filter(Boolean);
  const mezo = (nev) => {
    const i = sorok.findIndex(x => kis(x).indexOf(kis(nev)) === 0);
    if (i === -1) return '';
    const marad = sorok[i].slice(nev.length).replace(/^\s*:?\s*/, '').trim();
    if (marad) return marad;
    const kov = sorok[i + 1] || '';
    return kov && !cimke(kov) ? kov : '';
  };
  const szam = (x) => {
    const n = Number(String(x || '').replace(/[^0-9,.\-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
    return isFinite(n) && n !== 0 ? Math.abs(n) : 0;
  };
  const terheles = szam(mezo('Terhelés összege'));
  const jovairas = szam(mezo('Jóváírás összege'));
  const osszeg = terheles ? -terheles : jovairas;
  const datum = isoDatum_(mezo('Könyvelés dátuma')) || isoDatum_(mezo('Értéknap'));
  const ugyfel = (/[ÜU]gyf[ée]l\s*:\s*([^\n]*?)(?:\s{2,}|\s+Nyomtat|$)/im.exec(t) || [])[1] || '';
  return {
    datum: datum, osszeg: osszeg, kozlemeny: mezo('Közlemény'),
    partner: terheles ? mezo('Címzett neve') : mezo('Megbízó neve'),
    ugyfel: ugyfel.trim(), tranzakcio: mezo('Tranzakcióazonosító').replace(/\s+/g, ''),
    partnerSzamla: mezo('Ellenszámla száma'),
    // oszloponként tördelt szövegnél a címkék és az értékek elválnak: ilyenkor a Gemini olvas
    hianyos: !datum || !osszeg || (!mezo('Közlemény') && !mezo(terheles ? 'Címzett neve' : 'Megbízó neve')),
  };
}

function bankDuplaSor_(r, bf) {
  return {
    ceg: r[bf('Cég')], datum: isoDatum_(r[bf('Dátum')]), osszeg: Number(r[bf('Összeg')]) || 0,
    dij: Number(r[bf('Banki díj')]) || 0, szlz: /^(szlz|igazolas):/.test(String(r[bf('Kulcs')])),
    igazolas: /^igazolas:/.test(String(r[bf('Kulcs')])),
  };
}

/**
 * A számlázz.hu-tól jött sorok közül azok indexei, amelyek egy letöltött
 * kivonat időszakába esnek — ott a kivonat az irányadó (abban a díjak a fő
 * tétel mellett vannak). A kivonat első és utolsó napján, ahol a kivonat
 * lehet, hogy nem teljes, csak az egyező tételek esnek ki (ugyanaz a cég, nap
 * és összeg, vagy a kivonatsor díja); egy kivonatsor egy számlázz.hu-s sort fed le.
 */
function bankDuplikatumok_(sorok) {
  const keszlet = {}, idoszak = {};
  const tesz = (k) => { keszlet[k] = (keszlet[k] || 0) + 1; };
  sorok.forEach(s => {
    if (s.szlz || !s.datum) return;
    const i = idoszak[s.ceg] = idoszak[s.ceg] || { tol: s.datum, ig: s.datum };
    if (s.datum < i.tol) i.tol = s.datum;
    if (s.datum > i.ig) i.ig = s.datum;
    tesz(s.ceg + '|' + s.datum + '|' + Math.round(s.osszeg));
    if (s.dij) tesz(s.ceg + '|' + s.datum + '|' + Math.round(s.dij));
  });
  const ki = [];
  sorok.forEach((s, i) => {
    if (!s.szlz) return;
    const sz = idoszak[s.ceg];
    if (sz && s.datum > sz.tol && s.datum < sz.ig) { ki.push(i); return; }
    const k = s.ceg + '|' + s.datum + '|' + Math.round(s.osszeg);
    if (keszlet[k]) { keszlet[k]--; ki.push(i); }
  });
  // Ugyanaz az utalás banki igazolásból és a számlázz.hu-ról is (ugyanaz a cég, nap és
  // összeg): a számlázz.hu-s marad (abban több adat van), az igazolás sora kiesik.
  const kiesett = {};
  ki.forEach(i => { kiesett[i] = true; });
  const feed = {};
  sorok.forEach((s, i) => {
    if (!s.szlz || s.igazolas || kiesett[i]) return;
    const k = s.ceg + '|' + s.datum + '|' + Math.round(s.osszeg);
    feed[k] = (feed[k] || 0) + 1;
  });
  sorok.forEach((s, i) => {
    if (!s.igazolas || kiesett[i]) return;
    const k = s.ceg + '|' + s.datum + '|' + Math.round(s.osszeg);
    if (feed[k]) { feed[k]--; ki.push(i); }
  });
  return ki;
}

/**
 * A Számlák/_Bank mappába tett MBH-exportokat („Export text-formátumban,
 * bővített adatokkal (Windows)”, .TXT) beolvassa a „Bank” lapra (egy tétel
 * egyszer, akárhányszor kerül be ugyanaz a fájl), aztán minden tételt
 * összevet a cég számláival, és a számlák „Fizetve” oszlopát kitölti.
 * Minden egyeztetéskor lefut; kézzel is futtatható.
 */
function bankEgyeztetes() {
  const bank = bankLap_();
  const bf = (nev) => BANK_OSZLOPOK.indexOf(nev);

  // 1. Új fájlok beolvasása
  const meglevo = {};
  if (bank.getLastRow() > 1) {
    bank.getRange(2, bf('Kulcs') + 1, bank.getLastRow() - 1, 1).getValues().forEach(r => { meglevo[r[0]] = true; });
  }
  const mappa = utvonal_(gyoker_(), ['_Bank']);
  const fajlok = mappa.getFiles();
  const ujSorok = [];
  while (fajlok.hasNext()) {
    const fajl = fajlok.next();
    if (!/\.(txt|stm)$/i.test(fajl.getName())) continue;
    const b = bankSorok_(fajl.getBlob().getDataAsString('windows-1250'));
    const ceg = cegFelismerese_('', b.nev, KONFIG.CEG_JELEK);
    if (!ceg) { Logger.log('Bankfájl: nem ismerem fel a céget (' + fajl.getName() + ', ' + b.nev + ')'); continue; }
    b.tetelek.forEach(t => {
      const kulcs = b.szamla + '|' + t.kulcs;
      if (meglevo[kulcs]) return;
      meglevo[kulcs] = true;
      ujSorok.push(BANK_OSZLOPOK.map(o => ({
        'Dátum': t.datum, 'Cég': ceg, 'Összeg': t.osszeg, 'Banki díj': t.dij, 'Partner': t.partner,
        'Közlemény': t.kozlemeny, 'Kategória': bankKategoria_(Object.assign({}, t), KONFIG.SAJAT_ADOSZAMOK),
        'Partner számlaszáma': t.partnerSzamla, 'Banki megnevezés': t.megnevezes, 'Fájl': fajl.getName(), 'Kulcs': kulcs,
      })[o] ?? ''));
    });
  }
  if (ujSorok.length) {
    bank.getRange(bank.getLastRow() + 1, 1, ujSorok.length, BANK_OSZLOPOK.length).setValues(ujSorok);
    Logger.log('Új banki tételek: ' + ujSorok.length);
  }
  if (bank.getLastRow() < 2) return;
  // A számlázz.hu-tól jött tételek közül azok, amelyek a kivonatból is bekerültek, törlődnek (alulról felfelé)
  const dupla = bankDuplikatumok_(bank.getRange(2, 1, bank.getLastRow() - 1, BANK_OSZLOPOK.length).getValues().map(r => bankDuplaSor_(r, bf)));
  dupla.sort((a, b) => b - a).forEach(i => bank.deleteRow(i + 2));
  if (dupla.length) Logger.log('Kétszer bekerült banki tételek törölve (a kivonat, ill. a számlázz.hu-s sor maradt): ' + dupla.length);
  if (bank.getLastRow() < 2) return;
  bank.getRange(2, 1, bank.getLastRow() - 1, BANK_OSZLOPOK.length).sort({ column: bf('Dátum') + 1, ascending: true });
  szuro_(bank);

  // A számlázz.hu-s sorok üres kategóriája újraszámolva (pl. a díjsorok
  // korábban kategória nélkül kerültek be). A kézzel beírt kategória marad.
  {
    const n = bank.getLastRow() - 1;
    const adat = bank.getRange(2, 1, n, BANK_OSZLOPOK.length).getValues();
    const kat = adat.map(r => [r[bf('Kategória')]]);
    let valt = 0;
    // Az újabb kategóriák (kamat, folyószámlahitel, betét, földbérlet) a korábbi automatikus
    // értéket („hitel”, „banki díj”, üres) minden sornál felülírják; a kézzel beírt kategória marad.
    const ujabb = ['kamat', 'folyószámlahitel', 'betét', 'földbérlet'];
    adat.forEach((r, i) => {
      const regi = String(r[bf('Kategória')] || '');
      const kozl = String(r[bf('Közlemény')] || '');
      const konfigKat = Object.keys(KONFIG.BANK_KATEGORIAK || {}).find(k => kozl.indexOf(k) !== -1);
      if (konfigKat && regi === '' && !/díj|jutalék/i.test(String(r[bf('Banki megnevezés')] || ''))) {
        kat[i] = [KONFIG.BANK_KATEGORIAK[konfigKat]]; valt++; return;
      }
      const uj = szlzKategoria_(kozl, String(r[bf('Partner')] || ''), String(r[bf('Banki megnevezés')] || ''), false);
      const ures = r[bf('Fájl')] === 'számlázz.hu' && regi === '';
      const felulir = ujabb.indexOf(uj) !== -1 && uj !== regi && (regi === '' || (['hitel', 'banki díj'].indexOf(regi) !== -1 && uj !== 'földbérlet'));
      if (uj && (ures || felulir)) { kat[i] = [uj]; valt++; }
    });
    if (valt) bank.getRange(2, bf('Kategória') + 1, n, 1).setValues(kat);
  }

  // 2. Párosítás cégenként (mindig elölről, így a javítások is átvezetődnek)
  const bAdat = bank.getRange(2, 1, bank.getLastRow() - 1, BANK_OSZLOPOK.length).getValues();
  const parosEredmeny = bAdat.map(r => [r[bf('Számla')], r[bf('Párosítás')], r[bf('Megjegyzés')]]);
  lapok_().forEach(sheet => {
    const adat = sheet.getDataRange().getValues();
    const fej = adat[0];
    const o = (nev) => fej.indexOf(nev);
    const szamlak = adat.slice(1).map(r => ({
      irany: r[o('Irány')], szamlaszam: String(r[o('Számlaszám')]), brutto: r[o('Bruttó')], tipus: r[o('Típus')], partner: String(r[o('Partner')] || ''),
      kelt: isoDatum_(r[o('Kelt')]), fizh: isoDatum_(r[o('Fizetési határidő')]),
      fizmod: fizetesiModNorm_(r[o('Fizetési mód')]), ado: adoszamKulcs_(r[o('Partner adószám')]), kezi: kezi_(r[o('Kézzel rendezve')]),
      azon: String(r[o('Azonosító')] || ''),
    }));
    const indexek = bAdat.map((r, i) => i).filter(i => bAdat[i][bf('Cég')] === sheet.getName());
    const tetelek = indexek.map(i => ({
      datum: isoDatum_(bAdat[i][bf('Dátum')]), osszeg: Number(bAdat[i][bf('Összeg')]),
      kozlemeny: String(bAdat[i][bf('Közlemény')]), kategoria: bAdat[i][bf('Kategória')], partner: String(bAdat[i][bf('Partner')] || ''),
    }));
    const par = bankParositas_(tetelek, szamlak);
    const fizetve = adat.slice(1).map(() => []);
    par.forEach((p, k) => {
      const i = indexek[k];
      parosEredmeny[i] = [p.szamlak.map(j => szamlak[j].szamlaszam).join(', '), p.mod, p.megjegyzes];
      p.szamlak.forEach(j => fizetve[j].push({
        datum: isoDatum_(bAdat[i][bf('Dátum')]), osszeg: Math.round(Math.abs(Number(bAdat[i][bf('Összeg')]))),
        megjegyzes: p.megjegyzes,
      }));
    });
    const f = o('Fizetve'), a = o('Kifizetés');
    if (f === -1) return;
    // A részletek buborékként (jegyzet) a Kifizetés cellán.
    const jc = a !== -1 ? a : f;
    const jegyzetek = sheet.getRange(1, jc + 1, adat.length, 1).getNotes();
    const mj = o('Megjegyzés');
    const bankNapok = tetelek.map(t => t.datum).filter(Boolean).sort();
    const bankIdoszak = { tol: bankNapok[0] || '', ig: bankNapok[bankNapok.length - 1] || '' };
    fizetve.forEach((lista, j) => {
      const r = adat[j + 1];
      let k = kifizetesAllapot_(lista, r[o('Bruttó')]);
      // Finanszírozott vásárlás: a fizetés el van halasztva a határidőig (jövőbeli fizetés).
      if (!k.allapot && !szamlak[j].kezi && /finansz/.test(szamlak[j].fizmod || '') && szamlak[j].irany === 'Bejövő') {
        k = { datum: '', allapot: 'elhatárolt', elteres: 0, jegyzet: 'Finanszírozott vásárlás: a fizetés el van halasztva' +
              (szamlak[j].fizh ? ' eddig: ' + szamlak[j].fizh.replace(/-/g, '.') : '') +
              '. Akkor lesz kifizetett, amikor a finanszírozás kifizetése megérkezik a bankba.' };
      }
      // Kézzel rendezett: az állapot ezt mutassa (a banki részletek a jegyzetben maradnak).
      if (szamlak[j].kezi && k.allapot !== 'kifizetve') k = Object.assign({}, k, { allapot: 'kézzel rendezve' });
      // Nincs utalás a cég számláján, és a fizetési mód / a partner alapján magánból fizették.
      if (!k.allapot && maganbolFizetett_(szamlak[j], tetelek, bankIdoszak)) {
        k = { datum: '', allapot: 'magánból', elteres: 0,
              jegyzet: 'A cég bankszámláján nincs hozzá utalás, ezért magánból fizetettnek vettem (fizetési mód: ' +
                       (szamlak[j].fizmod || 'nincs megadva') + '). Az Elszámolások lapon a cég tartozásaként látszik.' };
      }
      // „!” a Megjegyzésben a kis eltéréssel teljesítettnek vett számlánál; a kézi megjegyzéshez nem nyúlunk.
      if (mj !== -1) {
        const regiMegj = String(r[mj] || ''), ujMegj = elteresMegjegyzes_(k.elteres);
        if ((regiMegj === '' || /^! /.test(regiMegj)) && regiMegj !== ujMegj) sheet.getRange(j + 2, mj + 1).setValue(ujMegj);
      }
      if (k.datum !== isoDatum_(r[f])) {
        sheet.getRange(j + 2, f + 1).setValue(k.datum ? new Date(Number(k.datum.slice(0, 4)), Number(k.datum.slice(5, 7)) - 1, Number(k.datum.slice(8, 10))) : '');
      }
      if (a !== -1 && k.allapot !== String(r[a] || '')) sheet.getRange(j + 2, a + 1).setValue(k.allapot);
      if (k.jegyzet !== String(jegyzetek[j + 1][0] || '')) sheet.getRange(j + 2, jc + 1).setNote(k.jegyzet);
    });
  });
  bank.getRange(2, bf('Számla') + 1, parosEredmeny.length, 3).setValues(parosEredmeny);
  bank.getRange(2, bf('Összeg') + 1, bAdat.length, 2).setNumberFormat('#,##0" Ft";-#,##0" Ft"');
}

/**
 * Magánból (a tulajdonos kártyájával, készpénzzel) fizetett céges számla-e: bejövő, nem díjbekérő,
 * nem a másik saját cégtől jött, nincs hozzá utalás, a kelt a banki adatok időszakában van (és
 * legalább 5 napja), és vagy kártyás/készpénzes, vagy („egyéb”/üres fizetési módnál) a partner
 * soha nem szerepel a cég bankszámláján. Tiszta függvény.
 */
function maganbolFizetett_(s, tetelek, idoszak) {
  if (!s || s.irany !== 'Bejövő' || s.tipus === 'D' || s.kezi || !Number(s.brutto)) return false;
  const kezzel = KONFIG.MAGANBOL_FIZETETT || [];
  if ((s.szamlaszam && kezzel.indexOf(String(s.szamlaszam).trim()) !== -1) || (s.azon && kezzel.indexOf(String(s.azon)) !== -1)) return true;
  if (!s.kelt) return false;
  if ((KONFIG.SAJAT_ADOSZAMOK || []).indexOf(s.ado) !== -1) return false;
  if (!idoszak.tol || s.kelt < idoszak.tol || s.kelt > napokkal_(idoszak.ig, -5)) return false;
  const mod = s.fizmod || '';
  if (mod === 'bankkártya' || mod === 'készpénz') return true;
  if (mod !== '' && mod !== 'egyéb') return false;
  return !tetelek.some(t => t.partner && partnerEgyezik_(t.partner, s.partner));
}

/**
 * Egy számla banki párjaiból: a fizetés dátuma (a legutolsó utalásé), az
 * állapot (kifizetve / eltérő összeg / ellenőrizd / üres) és a részletek a
 * cella jegyzetébe. Az „ellenőrizd” csak valószínű pár (más hivatkozás áll a
 * közleményben), ez nem számít kifizetettnek.
 */
function kifizetesAllapot_(lista, brutto) {
  if (!lista.length) return { datum: '', allapot: '', jegyzet: '', elteres: 0 };
  const biztos = lista.filter(x => !/^ellenőrizd/.test(x.megjegyzes || ''));
  const valasztott = (biztos.length ? biztos : lista).map(x => x.datum).sort();
  let allapot = !biztos.length ? 'ellenőrizd'
    : biztos.some(x => /^eltérő összeg/.test(x.megjegyzes || '')) ? 'eltérő összeg' : 'kifizetve';
  // Az utalások együtt (pl. két részletben) pontosan kiadják a számlát: kifizetve.
  // Kis eltérés (legfeljebb 1% és 2000 Ft, pl. lízingrészletnél a kamat): kifizetve, de jelezzük.
  let elteres = 0;
  if (allapot === 'eltérő összeg' && Number(brutto)) {
    const utalt = biztos.reduce((a, x) => a + Math.abs(Number(x.osszeg) || 0), 0);
    const kulonbseg = utalt - Math.abs(Number(brutto));
    if (Math.abs(kulonbseg) < 1) allapot = 'kifizetve';
    else if (Math.abs(kulonbseg) <= Math.min(2000, Math.abs(Number(brutto)) * 0.01)) { allapot = 'kifizetve'; elteres = Math.round(kulonbseg); }
  }
  const ezres = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const tetelek = lista.map(x => '• ' + x.datum.replace(/-/g, '.') + ' – ' + ezres(x.osszeg) + ' Ft' +
    (x.megjegyzes ? ' (' + x.megjegyzes.replace(/^(ellenőrizd|eltérő összeg): /, '') + ')' : '')).join('\n');
  const fejlec = {
    'ellenőrizd': 'Valószínűleg ez az utalás fizette ki, de nem biztos:',
    'eltérő összeg': 'Az utalt összeg nem egyezik a számla összegével:',
    'kifizetve': lista.length > 1 ? 'Több utalásból fizetve:' : 'Kifizetve:',
  }[allapot];
  const teendo = {
    'ellenőrizd': 'Az összeg egyezik, de a közleményben nem ez a számlaszám áll. Nézd meg a Bank lapon, hogy tényleg erre a számlára ment-e.',
    'eltérő összeg': 'Nézd meg, részletfizetés, túlfizetés vagy hiányzó utalás-e.',
    'kifizetve': '',
  }[allapot];
  const kell = lista.length > 1 || lista.some(x => x.megjegyzes);
  const elteresSor = elteres ? '! Az utalt összeg ' + ezres(Math.abs(elteres)) + ' Ft-tal ' + (elteres > 0 ? 'több' : 'kevesebb') +
    ', mint a számla – kis eltérés, teljesítettnek vettem (pl. kamat, árfolyam, kerekítés).' : '';
  return { datum: valasztott[valasztott.length - 1], allapot: allapot, elteres: elteres,
    jegyzet: kell ? [fejlec, tetelek, elteresSor, teendo].filter(Boolean).join('\n') : '' };
}

/** A Megjegyzés oszlopba: „! … Ft eltérés” (kis eltéréssel teljesítettnek vett számla), vagy üres. */
function elteresMegjegyzes_(elteres) {
  if (!elteres) return '';
  return '! ' + String(Math.abs(elteres)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Ft-tal ' + (elteres > 0 ? 'több' : 'kevesebb') +
    ' ment, mint a számla (kis eltérés, teljesítettnek vettem)';
}

/** Rendezés teljesítés szerint (azon belül kelt szerint); a teljesítés nélküliek a végére. */
function rendezes_(sheet) {
  if (sheet.getLastRow() < 3) return;
  const fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const t = fej.indexOf('Teljesítés') + 1, k = fej.indexOf('Kelt') + 1;
  if (!t) return;
  sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn())
    .sort([{ column: t, ascending: true }, { column: k || t, ascending: true }]);
}

// ── Összesítő lap: számok és grafikonok (minden egyeztetéskor frissül) ────

/** A kimutatás rejtett adatlapja és a „mindkét cég” választás neve. */
const KIMUTATAS_ADAT = '_kimutatás adatai';
const KIMUTATAS_MIND = 'Mindkét cég';
const KIMUTATAS_KPI_FEJ = ['Hatókör', 'Bevétel', 'Kiadás', 'Különbség', 'Kimenő db', 'Bejövő db', 'Esedékes Ft', 'Esedékes db',
  'Lejárt Ft', 'Lejárt db', 'Hiányzó PDF', 'Ellenőrizendő', 'Bank utolsó', 'Nyitott Ft', 'Nyitott db'];
/**
 * A „Különbség idén” kártya: a mezőgazdaság időszakos bevétele miatt évközben
 * félrevezető, ezért most ki van kapcsolva (helyette: nyitott tartozás). Ha már
 * több év adata van, true-ra állítva visszajön.
 */
const KIMUTATAS_KULONBSEG_KARTYA = false;
const KIMUTATAS_KOLTSEG = ['Számlákra fizetve', 'Számla nélküli kiadás', 'Bér', 'Földbérlet', 'Finanszírozás kifizetése', 'Adó, járulék',
                           'Banki díjak', 'Kamat', 'Hiteltörlesztés'];
const HONAP_ROVID = ['jan.', 'febr.', 'márc.', 'ápr.', 'máj.', 'jún.', 'júl.', 'aug.', 'szept.', 'okt.', 'nov.', 'dec.'];

/**
 * A kimutatás táblái hatókörönként („Mindkét cég” és cégenként), hogy a lapon
 * a cégválasztó egyszerű képletekkel válogathasson: mutatók, 12 havi
 * bevétel–kiadás, legnagyobb szállítók, banki kiadások fajtánként (idén),
 * fizetendő számlák. Tiszta függvény (teszthez).
 */
function kimutatasAdatok_(sorok, cegek, ma, bankIdoszak, bankSorok) {
  const MIND = KIMUTATAS_MIND;
  const hatokorok = [MIND].concat(cegek);
  const ossz = osszesitoAdatok_(sorok, cegek, ma, bankIdoszak);
  const ev = ma.slice(0, 4);
  const rovid = (c) => String(c).split(' ')[0];
  const pont = (iso) => String(iso || '').replace(/-/g, '.');
  const osszeg = (t) => t.reduce((x, y) => x + y, 0);
  const fo = (cimke) => ossz.foSzamok.find(r => r[0] === cimke).slice(1);
  const bev = fo('Bevétel'), kia = fo('Kiadás'), ese = fo('Esedékes 30 napon belül');
  const szamla = (s) => (!s['Pénznem'] || s['Pénznem'] === 'HUF') && s['Típus'] !== 'D' &&
    (isoDatum_(s['Teljesítés']) || isoDatum_(s['Kelt'])).slice(0, 4) === ev;
  const db = (c, fn) => sorok.filter(s => s['Cég'] === c && fn(s)).length;
  const nyitott = (s) => !kezi_(s['Kézzel rendezve']);

  const cegKpi = cegek.map((c, i) => {
    const lej = ossz.lejart.filter(l => l[2] === c);
    const b = (bankIdoszak || {})[c];
    return [c, bev[i], kia[i], bev[i] - kia[i],
      db(c, s => szamla(s) && s['Irány'] !== 'Bejövő'), db(c, s => szamla(s) && s['Irány'] === 'Bejövő'),
      ese[i], ossz.esedekes.filter(e => e[1] === c).length,
      Math.round(osszeg(lej.map(l => l[5]))), lej.length,
      db(c, s => s['Egyeztetés'] === 'HIÁNYZÓ PDF' && nyitott(s)),
      db(c, s => ['ellenőrizd', 'eltérő összeg'].indexOf(String(s['Kifizetés'] || '')) !== -1 && nyitott(s)),
      b ? pont(b[1]) : 'nincs adat',
      Math.round(osszeg(ossz.nyitott.filter(x => x[0] === c).map(x => x[1]))), ossz.nyitott.filter(x => x[0] === c).length];
  });
  // a dátumszerű szöveget a táblázat dátummá alakítaná: aposztróffal szöveg marad
  const mind = [MIND];
  for (let j = 1; j <= 11; j++) mind.push(osszeg(cegKpi.map(r => r[j])));
  mind.push(cegek.map((c, i) => rovid(c) + ' ' + cegKpi[i][12]).join(', '));
  mind.push(osszeg(cegKpi.map(r => r[13])), osszeg(cegKpi.map(r => r[14])));
  cegKpi.forEach(r => { r[12] = "'" + r[12]; });
  const kpi = [mind].concat(cegKpi);

  // 12 hónap a mostanival bezárólag
  const honapok = [];
  for (let k = 11; k >= 0; k--) {
    const d = new Date(Number(ev), Number(ma.slice(5, 7)) - 1 - k, 1);
    honapok.push(d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2));
  }
  const cimke = (h, k) => "'" + (k === 0 || h.slice(5) === '01' ? h.slice(0, 4) + '. ' : '') + HONAP_ROVID[Number(h.slice(5)) - 1];
  const haviCeg = {};
  ossz.havi.forEach(x => { haviCeg[x.ceg] = {}; x.sorok.forEach(r => { haviCeg[x.ceg][r[0]] = r; }); });
  // Az idei év halmozva (a mezőgazdaság időszakos bevétele miatt a havi különbség félrevezető),
  // az első adatos hónaptól (a két cég együtt), hogy ne legyen sok üres hónap.
  const idei = honapok.filter(h => h.slice(0, 4) === ev);
  const elso = idei.findIndex(h => cegek.some(c => { const r = (haviCeg[c] || {})[h]; return r && (r[1] || r[2]); }));
  const haviHonapok = elso === -1 ? idei.slice(-1) : idei.slice(elso);
  const havi = [];
  hatokorok.forEach(hk => {
    const kik = hk === MIND ? cegek : [hk];
    let be = 0, ki = 0;
    haviHonapok.forEach((h, k) => {
      be += osszeg(kik.map(c => ((haviCeg[c] || {})[h] || [h, 0, 0])[1]));
      ki += osszeg(kik.map(c => ((haviCeg[c] || {})[h] || [h, 0, 0])[2]));
      havi.push([hk, cimke(h, k), be, ki]);
    });
  });

  const szallitok = [];
  hatokorok.forEach(hk => {
    const lista = hk === MIND ? ossz.szallitok : osszesitoAdatok_(sorok.filter(s => s['Cég'] === hk), [hk], ma, bankIdoszak).szallitok;
    lista.slice(0, 8).forEach(r => szallitok.push([hk, r[0], r[1]]));
  });

  // Banki kiadások fajtánként, az idei év minden hónapjára külön (a lapon hónapokra lehet szűrni)
  const bankHavi = bankOsszesites_(bankSorok || [], cegek);
  const evHonapjai = HONAP_ROVID.map((x, m) => ev + '-' + ('0' + (m + 1)).slice(-2));
  const koltsegCeg = {};
  bankHavi.forEach(c => {
    const sor = {};
    c.sorok.forEach(r => { sor[String(r[0])] = r; });
    koltsegCeg[c.ceg] = KIMUTATAS_KOLTSEG.map(n => evHonapjai.map(h => sor[h] ? sor[h][BANK_HAVI_FEJ.indexOf(n)] : 0));
  });
  const koltseg = [];
  hatokorok.forEach(hk => {
    const kik = hk === MIND ? cegek : [hk];
    KIMUTATAS_KOLTSEG.forEach((n, j) => koltseg.push([hk, n].concat(evHonapjai.map((h, m) =>
      Math.round(osszeg(kik.map(c => ((koltsegCeg[c] || [])[j] || [])[m] || 0)))))));
  });

  const napig = (iso) => Math.round((Date.parse(iso) - Date.parse(ma)) / 86400000);
  const fizetendo = ossz.lejart.map(l => [l[2], l[0], l[5], rovid(l[2]), 'lejárt, ' + l[1] + ' napja', l[3]])
    .concat(ossz.esedekes.map(e => [e[1], e[0], e[4], rovid(e[1]), napig(e[0]) === 0 ? 'ma esedékes' : napig(e[0]) + ' nap múlva', e[2]]));

  return { hatokorok: hatokorok, kpi: kpi, havi: havi, szallitok: szallitok, koltseg: koltseg, fizetendo: fizetendo, reszletek: ossz };
}

/** Az Összesítőhöz és a heti levélhez: a cégek sorai, a mai nap és a bankkivonatok időszaka. */
function osszesitoForras_(ss) {
  const sorok = [];
  lapok_().forEach(sheet => {
    const adat = sheet.getDataRange().getValues();
    adat.slice(1).forEach(r => {
      const o = { 'Cég': sheet.getName() };
      adat[0].forEach((h, i) => { o[h] = r[i]; });
      sorok.push(o);
    });
  });
  const ma = Utilities.formatDate(new Date(), 'Europe/Budapest', 'yyyy-MM-dd');
  const cegek = lapok_().map(s => s.getName());
  // A bankkivonatok időszaka cégenként (a Bank lap tételeiből)
  const bankIdoszak = {};
  const bankLap = ss.getSheetByName('Bank');
  if (bankLap && bankLap.getLastRow() > 1) {
    const ba = bankLap.getDataRange().getValues();
    ba.slice(1).forEach(r => {
      const c = r[ba[0].indexOf('Cég')], d = isoDatum_(r[ba[0].indexOf('Dátum')]);
      if (!c || !d) return;
      const i = bankIdoszak[c] = bankIdoszak[c] || [d, d];
      if (d < i[0]) i[0] = d;
      if (d > i[1]) i[1] = d;
    });
  }
  return { sorok: sorok, cegek: cegek, ma: ma, bankIdoszak: bankIdoszak };
}

/**
 * Az „Összesítő” lapot újraírja a két cég lapjából: fő számok cégenként,
 * havi bevétel–kiadás–különbség (grafikonnal), a legnagyobb szállítók és a
 * következő 30 napban esedékes fizetések. Bruttó, forintos összegek; a
 * díjbekérők kimaradnak (azok nem számlák). Kézzel is futtatható.
 */
function osszesito() {
  const ss = tablazat_();
  const forras = osszesitoForras_(ss);
  const sorok = forras.sorok, ma = forras.ma, cegek = forras.cegek, bankIdoszak = forras.bankIdoszak;
  const bankLap = ss.getSheetByName('Bank');
  let bankSorok = [];
  if (bankLap && bankLap.getLastRow() > 1) {
    const bb = bankLap.getDataRange().getValues();
    bankSorok = bb.slice(1).map(r => { const o = {}; bb[0].forEach((n, i) => { o[n] = r[i]; }); return o; });
  }
  const k = kimutatasAdatok_(sorok, cegek, ma, bankIdoszak, bankSorok);
  const a = k.reszletek;
  const penz = '#,##0" Ft";-#,##0" Ft"';
  const datum = (iso) => iso ? new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) : '';

  // ── A kimutatás adatai egy rejtett lapon (a képletek innen válogatnak a választott cég szerint)
  let adat = ss.getSheetByName(KIMUTATAS_ADAT);
  if (!adat) adat = ss.insertSheet(KIMUTATAS_ADAT);
  adat.hideSheet();
  adat.clear();
  const tabla = (oszlop, fej, t) => {
    adat.getRange(1, oszlop, 1, fej.length).setValues([fej]);
    if (t.length) adat.getRange(2, oszlop, t.length, fej.length).setValues(t);
  };
  tabla(1, KIMUTATAS_KPI_FEJ, k.kpi);                                               // A–O
  tabla(17, ['Hatókör', 'Hónap', 'Bevétel eddig', 'Kiadás eddig'], k.havi);          // Q–T
  tabla(22, ['Hatókör', 'Partner', 'Kiadás'], k.szallitok);                          // V–X
  tabla(26, ['Hatókör', 'Kategória'].concat(HONAP_ROVID), k.koltseg);               // Z–AM
  tabla(41, ['Cég', 'Határidő', 'Bruttó', 'Cég röviden', 'Állapot', 'Partner'],     // AO–AT
    k.fizetendo.map(r => [r[0], datum(r[1]), r[2], r[3], r[4], r[5]]));

  // ── A kimutatás lap
  let lap = ss.getSheetByName('Összesítő');
  if (!lap) lap = ss.insertSheet('Összesítő', 0);
  const elozo = String(lap.getRange(2, 11).getValue() || '');
  // a hónap-jelölőnégyzetek állása (alapból mind be van pipálva)
  const regiPipa = lap.getRange(39, 8, 3, 6).getValues();
  const pipak = HONAP_ROVID.map((x, m) => { const v = regiPipa[m < 6 ? 0 : 2][m % 6]; return typeof v === 'boolean' ? v : true; });
  const valasztott = k.hatokorok.indexOf(elozo) !== -1 ? elozo : KIMUTATAS_MIND;
  lap.getCharts().forEach(c => lap.removeChart(c));
  const teljes = lap.getRange(1, 1, lap.getMaxRows(), lap.getMaxColumns());
  teljes.breakApart();
  teljes.clearDataValidations();
  lap.clear();
  lap.setConditionalFormatRules([]);
  lap.setHiddenGridlines(true);
  lap.setFrozenRows(3);

  const HATTER = '#F4F6F8', FEHER = '#FFFFFF', HALVANY = '#B8C2CC', SOTET = SZIN.fej;
  const Q = "'" + KIMUTATAS_ADAT + "'!", SEL = '$K$2';
  const kp = (i, alap) => 'IFERROR(INDEX(' + Q + oszlopBetu_(i) + '2:' + oszlopBetu_(i) + ',MATCH(' + SEL + ',' + Q + 'A2:A,0)),' + (alap || '0') + ')';

  lap.setColumnWidth(1, 16);
  for (let i = 2; i <= 13; i++) lap.setColumnWidth(i, i % 2 === 0 ? 95 : 135);
  lap.setColumnWidth(14, 16);
  lap.getRange(1, 1, 41, 14).setBackground(HATTER).setFontFamily('Arial');
  [[1, 12], [2, 40], [3, 24], [4, 14], [5, 24], [6, 42], [7, 24], [8, 16], [9, 30], [25, 16], [26, 30]].forEach(x => lap.setRowHeight(x[0], x[1]));

  // Fejléc és cégválasztó
  lap.getRange(2, 2, 2, 12).setBackground(SOTET);
  lap.getRange(2, 2, 1, 7).merge();
  lap.getRange(2, 2).setValue('Pénzügyi kimutatás').setFontSize(18).setFontWeight('bold').setFontColor(FEHER).setVerticalAlignment('middle');
  lap.getRange(3, 2, 1, 7).merge();
  lap.getRange(3, 2).setValue('Frissítve: ' + Utilities.formatDate(new Date(), 'Europe/Budapest', 'yyyy.MM.dd. HH:mm') +
    ' · bruttó, forintban, díjbekérők nélkül · ' + ma.slice(0, 4)).setFontSize(9).setFontColor(HALVANY).setVerticalAlignment('top');
  lap.getRange(2, 10).setValue('Cég:').setFontColor(FEHER).setFontWeight('bold').setHorizontalAlignment('right').setVerticalAlignment('middle');
  lap.getRange(2, 11, 1, 3).merge();
  lap.getRange(2, 11).setValue(valasztott).setBackground(SOTET).setFontColor(FEHER).setFontWeight('bold').setFontSize(11)
    .setVerticalAlignment('middle').setHorizontalAlignment('center')
    .setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(k.hatokorok, true).setAllowInvalid(false).build());
  lap.getRange(3, 10, 1, 4).merge();
  lap.getRange(3, 10).setValue('Válts céget a listában – minden szám és grafikon követi.')
    .setFontSize(9).setFontColor(HALVANY).setHorizontalAlignment('right').setVerticalAlignment('top');

  // Mutatókártyák
  const kartyak = [
    ['BEVÉTEL IDÉN', '=' + kp(2), penz, '=' + kp(5) + '&" kimenő számla"'],
    ['KIADÁS IDÉN', '=' + kp(3), penz, '=' + kp(6) + '&" bejövő számla"'],
    KIMUTATAS_KULONBSEG_KARTYA ? ['KÜLÖNBSÉG IDÉN', '=' + kp(4), penz, 'bevétel – kiadás, bruttó']
      : ['NYITOTT TARTOZÁS', '=' + kp(14), penz, '=' + kp(15) + '&" kifizetetlen bejövő számla"'],
    ['FIZETENDŐ 30 NAPON BELÜL', '=' + kp(7), penz, '=' + kp(8) + '&" számla"'],
    ['LEJÁRT, KIFIZETETLEN', '=' + kp(9), penz, '=' + kp(10) + '&" számla · bank: "&' + kp(13, '""')],
    ['HIÁNYZÓ PDF', '=' + kp(11), '0" db"', '=' + kp(12) + '&" ellenőrizendő fizetés"'],
  ];
  const szabalyok = [];
  kartyak.forEach((kt, i) => {
    const o = 2 + 2 * i;
    lap.getRange(5, o, 3, 2).setBackground(FEHER).setHorizontalAlignment('center')
      .setBorder(true, true, true, true, null, null, HATTER, SpreadsheetApp.BorderStyle.SOLID_THICK);
    lap.getRange(5, o, 1, 2).merge();
    lap.getRange(5, o).setValue(kt[0]).setFontSize(8).setFontWeight('bold').setFontColor(SZIN.szurkeSzoveg).setVerticalAlignment('bottom');
    lap.getRange(6, o, 1, 2).merge();
    lap.getRange(6, o).setFormula(keplet_(kt[1])).setNumberFormat(kt[2]).setFontSize(19).setFontWeight('bold').setFontColor(SOTET).setVerticalAlignment('middle');
    lap.getRange(7, o, 1, 2).merge();
    const al = lap.getRange(7, o).setFontSize(9).setFontColor(SZIN.szurkeSzoveg).setVerticalAlignment('top');
    if (kt[3].charAt(0) === '=') al.setFormula(keplet_(kt[3])); else al.setValue(kt[3]);
    const cella = lap.getRange(6, o);
    if (i === 2 && KIMUTATAS_KULONBSEG_KARTYA) szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(0).setFontColor(SZIN.pirosSzoveg).setRanges([cella]).build());
    if (i === 4) szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThan(0).setFontColor(SZIN.pirosSzoveg).setRanges([cella]).build());
    if (i === 5) szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThan(0).setFontColor(SZIN.narancsSzoveg).setRanges([cella]).build());
  });

  // A grafikonok adatai a lap jobb szélén (P oszloptól), a választott cég szerint
  const seged = (oszlop, fej, forrasOszlopok, hatokorOszlop) => {
    lap.getRange(10, oszlop, 1, fej.length).setValues([fej]).setFontWeight('bold');
    lap.getRange(11, oszlop).setFormula(keplet_('=IFERROR(FILTER(' + Q + forrasOszlopok + ',' + Q + hatokorOszlop + '2:' + hatokorOszlop + '=' + SEL + '),"")'));
  };
  lap.getRange(9, 16).setValue('A grafikonok adatai – a robot tölti, ne írd át.').setFontColor(SZIN.szurkeSzoveg);
  seged(16, ['Hónap', 'Bevétel eddig', 'Kiadás eddig'], 'R2:T', 'Q');
  seged(21, ['Partner', 'Kiadás'], 'W2:X', 'V');
  lap.getRange(10, 24, 1, 2).setValues([['Kategória', 'Összeg']]).setFontWeight('bold');
  lap.getRange(11, 24, KIMUTATAS_KOLTSEG.length, 1).setValues(KIMUTATAS_KOLTSEG.map(n => [n]));
  // AA8:AL8 a hónapok neve, AA9:AL9 a pipák (a diagram alatti jelölőnégyzetekre mutat)
  lap.getRange(8, 27, 1, 12).setValues([HONAP_ROVID]);
  lap.getRange(9, 27, 1, 12).setFormulas([HONAP_ROVID.map((x, m) => '=' + oszlopBetu_(8 + (m % 6)) + (m < 6 ? 39 : 41))]);
  KIMUTATAS_KOLTSEG.forEach((n, j) => lap.getRange(11 + j, 25).setFormula(keplet_('=IFERROR(SUMPRODUCT(FILTER(' + Q + 'AB2:AM,' + Q +
    'Z2:Z=' + SEL + ',' + Q + 'AA2:AA=$X' + (11 + j) + '),$AA$9:$AL$9*1),0)')));
  lap.getRange(11, 17, 12, 2).setNumberFormat(penz);
  lap.getRange(11, 22, 8, 1).setNumberFormat(penz);
  lap.getRange(11, 25, KIMUTATAS_KOLTSEG.length, 1).setNumberFormat(penz);

  const cim = (sor, oszlop, szoveg) => lap.getRange(sor, oszlop).setValue(szoveg).setFontSize(12).setFontWeight('bold')
    .setFontColor(SOTET).setVerticalAlignment('bottom');
  // az első sor a sorozatok neve (különben „Adatsor1” és a fejléc adatként jelenik meg)
  const alap = (g) => (typeof g.setNumHeaders === 'function' ? g.setNumHeaders(1) : g)
    .setOption('backgroundColor', FEHER).setOption('fontName', 'Arial')
    .setOption('legend', { position: 'bottom', textStyle: { color: '#5F6368', fontSize: 11 } });

  cim(9, 2, 'Bevétel és kiadás az év eleje óta (halmozva)');
  lap.insertChart(alap(lap.newChart().asLineChart().addRange(lap.getRange(10, 16, k.havi.filter(r => r[0] === KIMUTATAS_MIND).length + 1, 3))
    .setOption('colors', ['#3C9D6E', '#E8A33D']).setOption('lineWidth', 3).setOption('pointSize', 6)
    .setOption('vAxis', { format: 'short', gridlines: { color: '#E8EAED' }, textStyle: { color: '#5F6368' } })
    .setOption('hAxis', { textStyle: { color: '#5F6368' } }))
    .setPosition(10, 2, 6, 6).setOption('width', 672).setOption('height', 298).build());

  cim(9, 8, 'Legnagyobb szállítók');
  lap.insertChart(alap(lap.newChart().asBarChart().addRange(lap.getRange(10, 21, 9, 2))
    .setOption('colors', ['#3C9D6E']).setOption('legend', { position: 'none' })
    .setOption('hAxis', { format: 'short', gridlines: { color: '#E8EAED' }, textStyle: { color: '#5F6368' } })
    .setOption('vAxis', { textStyle: { color: '#202124', fontSize: 11 } }))
    .setOption('legend', { position: 'none' })
    .setPosition(10, 8, 10, 6).setOption('width', 668).setOption('height', 298).build());

  // Fizetendő lista (legfeljebb 12 sor; a teljes lista lent, a Részletek között)
  cim(26, 2, 'Fizetendő – lejárt és 30 napon belül esedékes');
  lap.getRange(27, 2, 15, 6).setBackground(FEHER)
    .setBorder(true, true, true, true, null, null, HATTER, SpreadsheetApp.BorderStyle.SOLID_THICK);
  lap.getRange(27, 2, 1, 5).setValues([['Határidő', 'Bruttó', 'Cég', 'Állapot', 'Partner']])
    .setFontWeight('bold').setFontSize(9).setFontColor(SZIN.szurkeSzoveg)
    .setBorder(null, null, true, null, null, null, '#DADCE0', SpreadsheetApp.BorderStyle.SOLID);
  lap.getRange(27, 7).setBorder(null, null, true, null, null, null, '#DADCE0', SpreadsheetApp.BorderStyle.SOLID);
  const hatokorFeltetel = '((' + SEL + '="' + KIMUTATAS_MIND + '")+(' + Q + 'AO2:AO=' + SEL + ')>0)';
  lap.getRange(28, 2).setFormula(keplet_('=IFERROR(ARRAY_CONSTRAIN(SORT(FILTER(' + Q + 'AP2:AT,' + Q + 'AO2:AO<>"",' + hatokorFeltetel +
    '),1,TRUE),12,5),"Nincs fizetendő számla.")'));
  lap.getRange(28, 2, 12, 1).setNumberFormat('yyyy.mm.dd');
  lap.getRange(28, 3, 12, 1).setNumberFormat(penz);
  lap.getRange(28, 6, 12, 1).setWrapStrategy(SpreadsheetApp.WrapStrategy.OVERFLOW);
  const db = 'IF(' + SEL + '="' + KIMUTATAS_MIND + '",COUNTA(' + Q + 'AO2:AO),COUNTIF(' + Q + 'AO2:AO,' + SEL + '))';
  lap.getRange(40, 2).setFormula(keplet_('=IFERROR(IF(' + db + '>12,"+ "&(' + db + '-12)&" további – a teljes lista lent, a Részletek között",""),"")'))
    .setFontSize(9).setFontColor(SZIN.szurkeSzoveg);
  szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('lejárt')
    .setFontColor(SZIN.pirosSzoveg).setBold(true).setRanges([lap.getRange(28, 5, 12, 1)]).build());
  lap.setConditionalFormatRules(szabalyok);

  cim(26, 8, 'Mire ment el a pénz (bank szerint)');
  lap.getRange(26, 13).setFormula(keplet_('=IF(AND($AA$9:$AL$9),"egész év",IF(OR($AA$9:$AL$9),ARRAYFORMULA(TEXTJOIN(", ",TRUE,IF($AA$9:$AL$9,$AA$8:$AL$8,""))),"nincs kiválasztott hónap"))'))
    .setHorizontalAlignment('right').setVerticalAlignment('bottom').setFontColor(SZIN.szurkeSzoveg);
  lap.getRange(27, 8, 15, 6).setBackground(FEHER)
    .setBorder(true, true, true, true, null, null, HATTER, SpreadsheetApp.BorderStyle.SOLID_THICK);
  [[38, 0], [40, 6]].forEach(x => {
    lap.getRange(x[0], 8, 1, 6).setValues([HONAP_ROVID.slice(x[1], x[1] + 6)])
      .setHorizontalAlignment('center').setFontSize(9).setFontColor(SZIN.szurkeSzoveg).setVerticalAlignment('bottom');
    lap.getRange(x[0] + 1, 8, 1, 6).insertCheckboxes().setHorizontalAlignment('center')
      .setValues([pipak.slice(x[1], x[1] + 6)]);
  });
  lap.insertChart(alap(lap.newChart().asPieChart().addRange(lap.getRange(10, 24, KIMUTATAS_KOLTSEG.length + 1, 2))
    .setOption('pieHole', 0.55).setOption('pieSliceText', 'percentage')
    .setOption('colors', ['#3C9D6E', '#E8A33D', '#5B8DB8', '#B85B5B', '#7B8180', '#9C7CC4']))
    .setOption('legend', { position: 'right', textStyle: { color: '#202124', fontSize: 11 } })
    .setPosition(27, 8, 10, 6).setOption('width', 668).setOption('height', 222).build());

  // ── Részletek: a teljes listák a kimutatás alatt
  let sor = 43;
  lap.getRange(sor, 2, 1, 12).setBackground(SOTET);
  lap.getRange(sor, 2).setValue('Részletek').setFontSize(12).setFontWeight('bold').setFontColor(FEHER);
  sor += 2;
  const irj = (s0, oszlop, ertekek) => {
    if (!ertekek.length) return null;
    const r = lap.getRange(s0, oszlop, ertekek.length, ertekek[0].length);
    r.setValues(ertekek).setWrap(true).setVerticalAlignment('top');
    return r;
  };
  const fejlec = (r) => r && r.offset(0, 0, 1).setFontWeight('bold').setBackground(SZIN.szurke);

  // 4/a. Lejárt, kifizetetlen számlák (a bank szerint nincs rájuk utalás)
  const idoszakSzoveg = Object.keys(bankIdoszak).map(c => c + ': ' + bankIdoszak[c][0] + ' – ' + bankIdoszak[c][1]).join('; ') || 'még nincs bankkivonat';
  lap.getRange(sor, 2).setValue('Lejárt, kifizetetlen számlák – a bankkivonatok időszakában lejártak, és nincs rájuk utalás (' + idoszakSzoveg + ')').setFontWeight('bold');
  fejlec(irj(sor + 1, 2, [['Határidő', 'Napja lejárt', 'Cég', 'Partner', 'Számlaszám', 'Bruttó']].concat(
    a.lejart.length ? a.lejart : [['–', '', '', 'nincs lejárt, kifizetetlen számla', '', '']])));
  if (a.lejart.length) lap.getRange(sor + 2, 7, a.lejart.length, 1).setNumberFormat(penz);
  sor += Math.max(a.lejart.length, 1) + 3;

  // 4/b. Esedékes fizetések
  lap.getRange(sor, 2).setValue('Esedékes fizetések a következő 30 napban (a már kifizetettek nélkül)').setFontWeight('bold');
  const es = irj(sor + 1, 2, [['Határidő', 'Cég', 'Partner', 'Számlaszám', 'Bruttó', 'Fizetési mód']].concat(
    a.esedekes.length ? a.esedekes : [['–', '', 'nincs esedékes számla', '', '', '']]));
  fejlec(es);
  if (a.esedekes.length) lap.getRange(sor + 2, 6, a.esedekes.length, 1).setNumberFormat(penz);
  sor += Math.max(a.esedekes.length, 1) + 3;
  if (a.kesobbi.length) {
    lap.getRange(sor, 2).setValue('Később esedékes (pl. finanszírozás)').setFontWeight('bold');
    fejlec(irj(sor + 1, 2, [['Határidő', 'Cég', 'Partner', 'Számlaszám', 'Bruttó', 'Fizetési mód']].concat(a.kesobbi)));
    lap.getRange(sor + 2, 6, a.kesobbi.length, 1).setNumberFormat(penz);
    sor += a.kesobbi.length + 3;
  }

  // 5. Utalások, amelyekhez nincs számla (a bankból) — ezeket érdemes bekérni
  const bank = ss.getSheetByName('Bank');
  if (bank && bank.getLastRow() > 1) {
    const b = bank.getDataRange().getValues();
    const h = (n) => b[0].indexOf(n);
    const hianyzo = b.slice(1).filter(r => Number(r[h('Összeg')]) < 0 && !r[h('Számla')] && !r[h('Kategória')])
      .map(r => [isoDatum_(r[h('Dátum')]), r[h('Cég')], r[h('Partner')], String(r[h('Közlemény')]), Number(r[h('Összeg')])]);
    lap.getRange(sor, 2).setValue('Utalások, amelyekhez nem találtam számlát (a Bank lapon a Kategória oszlopba írva el is rejthető)').setFontWeight('bold');
    fejlec(irj(sor + 1, 2, [['Dátum', 'Cég', 'Partner', 'Közlemény', 'Összeg']].concat(
      hianyzo.length ? hianyzo : [['–', '', 'minden utaláshoz van számla', '', '']])));
    if (hianyzo.length) lap.getRange(sor + 2, 6, hianyzo.length, 1).setNumberFormat(penz);
    sor += Math.max(hianyzo.length, 1) + 3;

    // Csak valószínű párosítások (más hivatkozás a közleményben) – ezeket nézd meg
    const ellenorizni = b.slice(1).filter(r => /^ellenőrizd/.test(String(r[h('Megjegyzés')] || '')))
      .map(r => [isoDatum_(r[h('Dátum')]), r[h('Cég')], r[h('Partner')], String(r[h('Közlemény')]), String(r[h('Számla')]), Number(r[h('Összeg')])]);
    if (ellenorizni.length) {
      lap.getRange(sor, 2).setValue('Ellenőrizendő párosítások (az összeg egyezik, de a közleményben más hivatkozás áll)').setFontWeight('bold');
      fejlec(irj(sor + 1, 2, [['Dátum', 'Cég', 'Partner', 'Közlemény', 'Párosított számla', 'Összeg']].concat(ellenorizni)));
      lap.getRange(sor + 2, 7, ellenorizni.length, 1).setNumberFormat(penz);
      sor += ellenorizni.length + 3;
    }

    // 6. Pénzmozgás a bank szerint (bér, adó, banki díj, hitel is)
    const bankHavi = bankOsszesites_(bankSorok, cegek);
    bankHavi.forEach(c => {
      if (!c.sorok.length) return;
      lap.getRange(sor, 2).setValue(c.ceg + ' – pénzmozgás a bank szerint').setFontWeight('bold');
      fejlec(irj(sor + 1, 2, [BANK_HAVI_FEJ].concat(c.sorok.map(r => ["'" + r[0]].concat(r.slice(1))))));
      lap.getRange(sor + 2, 3, c.sorok.length, BANK_HAVI_FEJ.length - 1).setNumberFormat(penz);
      sor += c.sorok.length + 4;
    });
  }
}

// ── Partnerek: egy adószám = egy név ─────────────────────────────────────

/**
 * Ugyanaz a cég különböző neveken jöhet (pl. „K-L-M-7 BT” a NAV-ból és
 * „BT K-L-M-7” az e-mail feladójából). A partnert az adószáma (első 8
 * számjegy) azonosítja — nem a név hasonlósága —, a nevet pedig a
 * „Partnerek” lapról vesszük. Ezen a lapon a név kézzel átírható; a robot
 * csak az új adószámokat veszi fel, a meglévő nevet nem írja felül.
 * Minden egyeztetés végén lefut, kézzel is futtatható.
 */
function partnerNevekEgysegesitese() {
  const lapok = lapok_();
  const pLap = partnerLap_();
  const pAdat = pLap.getDataRange().getValues();
  const meglevo = {};
  pAdat.slice(1).forEach(r => { if (r[0]) meglevo[String(r[0])] = String(r[1] || ''); });

  const minden = [];
  lapok.forEach(sheet => {
    const adat = sheet.getDataRange().getValues();
    adat.slice(1).forEach(r => minden.push(
      { 'Partner': r[adat[0].indexOf('Partner')], 'Partner adószám': r[adat[0].indexOf('Partner adószám')], 'Forrás': r[adat[0].indexOf('Forrás')] }));
  });
  const { nevek, ujak, javitott: javitottAdo } = partnerNevek_(minden, meglevo);
  ujak.forEach(ado => pLap.appendRow([ado, nevek[ado]]));
  pAdat.forEach((r, i) => { if (i && javitottAdo.indexOf(String(r[0])) !== -1) pLap.getRange(i + 1, 2).setValue(nevek[String(r[0])]); });
  if (ujak.length) szuro_(pLap);

  let javitott = 0;
  lapok.forEach(sheet => {
    const adat = sheet.getDataRange().getValues();
    const iP = adat[0].indexOf('Partner'), iA = adat[0].indexOf('Partner adószám');
    adat.slice(1).forEach((r, i) => {
      const nev = nevek[adoszamKulcs_(r[iA])];
      if (nev && nev !== r[iP]) { sheet.getRange(i + 2, iP + 1).setValue(nev); javitott++; }
    });
  });
  if (javitott) Logger.log('Egységesített partnernevek: ' + javitott);
}

/** A „Partnerek” lap (adószám → név). */
function partnerLap_() {
  const ss = tablazat_();
  let sheet = ss.getSheetByName('Partnerek');
  if (!sheet) {
    sheet = ss.insertSheet('Partnerek');
    sheet.getRange(1, 1, 1, 2).setValues([['Adószám', 'Név']]).setFontWeight('bold');
    sheet.getRange('A:A').setNumberFormat('@');   // a vezető nullák és a kötőjelek maradjanak
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function egyeztetesLapon_(sheet) {
  const adat = sheet.getDataRange().getValues();
  const fej = adat[0];
  const objektum = (f, r) => { const o = {}; f.forEach((nev, i) => { o[nev] = r[i]; }); return o; };
  const sorok = adat.slice(1).map(r => objektum(fej, r));
  // A korábban már összevont e-mailes sorok (archív lap) is részt vesznek,
  // hogy a NAV-sor „OK – PDF e-mailből” maradjon.
  const arch = archiv_();
  const archAdat = arch.getDataRange().getValues();
  const archSorok = archAdat.slice(1).map(r => objektum(archAdat[0], r)).filter(s => s['Cég'] === sheet.getName());
  const eredmeny = egyeztetesEredmeny_(sorok.concat(archSorok));
  const o = (nev) => fej.indexOf(nev) + 1;
  const vegsoPdf = sorok.map((s, i) => eredmeny[i].pdf || s['PDF']);
  const torlendo = [];

  sorok.forEach((s, i) => {
    const e = eredmeny[i];
    // A bizonylat fajtája (ha nem sima számla) a Megjegyzésbe, ha az üres.
    const regi = String(s['Egyeztetés'] || '');
    if (o('Megjegyzés') && !s['Megjegyzés'] && TIPUS_NEV[s['Típus']]) sheet.getRange(i + 2, o('Megjegyzés')).setValue(TIPUS_NEV[s['Típus']]);
    const allapot = allapotFelirat_(e.egyeztetes, vegsoPdf[i], kezi_(s['Kézzel rendezve']));
    if (allapot !== regi) sheet.getRange(i + 2, o('Egyeztetés')).setValue(allapot);
    if (e.pdf && e.pdf !== s['PDF']) sheet.getRange(i + 2, o('PDF')).setValue(e.pdf);
  });

  // Összevonás: a párosított e-mailes sor adatai a NAV-sorba (ami ott hiányzik),
  // maga a sor az archív lapra. A már archivált párokból is pótol.
  const navIndex = (pdf) => sorok.findIndex((n, k) => !emailes_(n['Forrás']) && vegsoPdf[k] === pdf);
  // Archiválás: ami (azonosító szerint) már az archív lapon van, nem kerül oda újra.
  const archAzon = {};
  archAdat.slice(1).forEach(r => { archAzon[r[archAdat[0].indexOf('Azonosító')]] = true; });
  const archival = (s) => {
    if (!archAzon[s['Azonosító']]) { sorHozzaadasa_(arch, s); archAzon[s['Azonosító']] = true; }
  };
  sorok.forEach((s, i) => {
    if (!emailes_(s['Forrás']) || eredmeny[i].egyeztetes !== 'OK – NAV-ban megvan') return;
    const j = navIndex(s['PDF']);
    // A NAV-sornak már van (másik) PDF-je: ez csak egy második példány.
    if (j !== -1) osszevonas_(sheet, o, j, sorok[j], s);
    archival(s);
    torlendo.push(i + 2);
  });
  archSorok.forEach(s => {
    const j = navIndex(s['PDF']);
    if (j !== -1) osszevonas_(sheet, o, j, sorok[j], s);
  });

  // Ugyanaz a számla kétszer e-mailből (pl. számla + nyugta ugyanazzal a
  // számlaszámmal): a későbbi az archív lapra kerül.
  const norm = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const latott = {};
  sorok.forEach((s, i) => {
    if (!emailes_(s['Forrás']) || !norm(s['Számlaszám']) || torlendo.indexOf(i + 2) !== -1) return;
    if (latott[norm(s['Számlaszám'])]) { archival(s); torlendo.push(i + 2); }
    else latott[norm(s['Számlaszám'])] = true;
  });
  sorokEltavolitasa_(sheet, torlendo.map(sor => sorok[sor - 2]['Azonosító']));
  if (torlendo.length) Logger.log(sheet.getName() + ' – összevont e-mailes sorok: ' + torlendo.length);
}

/** Szövegként tárolt összeg számmá („1 587 500”, „-26975000”, „35106,5”); ha nem ilyen, null. */
function szovegSzam_(x) {
  if (typeof x !== 'string') return null;
  const t = x.replace(/[\s\u00a0]/g, '');
  return /^-?\d+(?:[.,]\d{1,2})?$/.test(t) ? Number(t.replace(',', '.')) : null;
}

/** A lapon látható állapot: van-e PDF a bizonylathoz (díjbekérőnél is, mert azt is le kell adni). */
function allapotFelirat_(belso, pdf, kezi) {
  return pdf && pdf !== 'nincs PDF' ? 'OK' : kezi ? 'KÉZZEL RENDEZVE' : 'HIÁNYZÓ PDF';
}

/** Be van-e pipálva a „Kézzel rendezve” jelölőnégyzet (a sor kikerül a teendők közül). */
function kezi_(v) {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

/** A számlázz.hu bizonylattípusai olvasható névvel (a sima számla, SZ, nem kap megjegyzést). */
const TIPUS_NEV = { 'D': 'díjbekérő', 'ES': 'előlegszámla', 'VS': 'végszámla', 'SS': 'sztornó számla', 'HS': 'helyesbítő számla' };

/**
 * Sorok törlése azonosító szerint, egyenként, a táblázat saját sortörlésével.
 * Előtte mindig újra megkeresi a sort (így elcsúszott sorszám nem okozhat
 * kárt), utána ellenőrzi, hogy tényleg eltűnt-e. A lapot soha nem írja
 * vissza egészben. Visszaadja a ténylegesen törölt azonosítókat.
 */
function sorokEltavolitasa_(sheet, azonositok) {
  const torolt = [];
  azonositok.filter(Boolean).forEach(azon => {
    const keres = () => {
      const fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      const c = fej.indexOf('Azonosító') + 1;
      if (!c || sheet.getLastRow() < 2) return null;
      const t = sheet.getRange(2, c, sheet.getLastRow() - 1, 1).createTextFinder(String(azon)).matchEntireCell(true).findNext();
      return t ? t.getRow() : null;
    };
    const sor = keres();
    if (!sor) return;
    try {
      sheet.deleteRow(sor);
    } catch (err) {
      Logger.log('Sortörlés nem sikerült (' + sheet.getName() + ', ' + sor + '. sor): ' + err);
      return;
    }
    if (keres()) Logger.log('A sor törlés után is megvan (' + sheet.getName() + ', ' + azon + ') – szűrő lehet bekapcsolva.');
    else torolt.push(azon);
  });
  return torolt;
}

/**
 * A NAV-sorból hiányzó adatok pótlása a párja (e-mailes PDF) alapján: üres
 * dátumok (pl. a NAV nem adja meg a finanszírozott számla határidejét),
 * „egyéb” vagy üres fizetési mód, rövidebb (8 jegyű) adószám.
 */
function osszevonas_(sheet, o, j, nav, pdf) {
  ['Kelt', 'Teljesítés', 'Fizetési határidő'].forEach(m => {
    if (!nav[m] && pdf[m]) { sheet.getRange(j + 2, o(m)).setValue(pdf[m]); nav[m] = pdf[m]; }
  });
  const fizmod = String(nav['Fizetési mód'] || '');
  if (pdf['Fizetési mód'] && (!fizmod || fizmod === 'egyéb') && fizmod !== pdf['Fizetési mód']) {
    sheet.getRange(j + 2, o('Fizetési mód')).setValue(pdf['Fizetési mód']);
    nav['Fizetési mód'] = pdf['Fizetési mód'];
  }
  const adoNav = String(nav['Partner adószám'] || ''), adoPdf = String(pdf['Partner adószám'] || '');
  if (adoPdf.length > adoNav.length && adoPdf.replace(/\D/g, '').indexOf(adoNav.replace(/\D/g, '')) === 0) {
    sheet.getRange(j + 2, o('Partner adószám')).setValue(adoPdf);
    nav['Partner adószám'] = adoPdf;
  }
}

/**
 * Adattisztítás egy lapon (minden egyeztetéskor): a számlaszám és az
 * adószám szövegként (a táblázat ne alakítsa számmá, és a vezető nullák
 * maradjanak), a fizetési mód kisbetűvel.
 */
function adattisztitas_(sheet) {
  const adat = sheet.getDataRange().getValues();
  const fej = adat[0];
  ['Számlaszám', 'Partner adószám'].forEach(m => {
    const c = fej.indexOf(m);
    if (c === -1) return;
    sheet.getRange(2, c + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).setNumberFormat('@');
    adat.slice(1).forEach((r, i) => { if (typeof r[c] === 'number') sheet.getRange(i + 2, c + 1).setValue(String(r[c])); });
  });
  // Szövegként tárolt összeg és dátum (e-mailből kiolvasva) → szám és dátum, hogy formázható és rendezhető legyen.
  const b = fej.indexOf('Bruttó');
  if (b !== -1) {
    adat.slice(1).forEach((r, i) => {
      const szam = szovegSzam_(r[b]);
      if (szam !== null) sheet.getRange(i + 2, b + 1).setValue(szam);
    });
  }
  ['Kelt', 'Teljesítés', 'Fizetési határidő'].forEach(m => {
    const c = fej.indexOf(m);
    if (c === -1) return;
    adat.slice(1).forEach((r, i) => {
      if (typeof r[c] !== 'string') return;
      const d = /^(\d{4})[-.](\d{2})[-.](\d{2})\.?$/.exec(r[c].trim());
      if (d) sheet.getRange(i + 2, c + 1).setValue(new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])));
    });
  });
  const f = fej.indexOf('Fizetési mód');
  if (f !== -1) {
    adat.slice(1).forEach((r, i) => {
      const kisbetu = fizetesiModNorm_(r[f]);
      if (kisbetu !== r[f]) sheet.getRange(i + 2, f + 1).setValue(kisbetu);
    });
  }
}

/** Fizetési mód egységes alakja: kisbetű, felesleges szóközök nélkül. */
function fizetesiModNorm_(s) {
  const t = String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
  // A régi kiolvasó csak az első szót vette ki a „Pénzügyileg nem rendezendő”-ből.
  if (t === 'pénzügyileg') return 'pénzügyileg nem rendezendő';
  // Hibásan kiolvasott hosszú szöveg (pl. „…method of payment banki átutalás…”) → a lényeg.
  if (/átutal/.test(t)) return 'átutalás';
  if (/kártya/.test(t)) return 'bankkártya';
  if (/készpénz/.test(t)) return 'készpénz';
  return t;
}

/** Rejtett lap a NAV-sorral már összevont e-mailes sorok megőrzésére (duplikáció-szűréshez). */
function archiv_() {
  const ss = tablazat_();
  const nev = '_összevont e-mailes sorok';
  let sheet = ss.getSheetByName(nev);
  if (!sheet) {
    sheet = ss.insertSheet(nev);
    sheet.getRange(1, 1, 1, OSZLOPOK.length).setValues([OSZLOPOK]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.hideSheet();
  }
  return sheet;
}

// ── Tiszta függvények (Node-ban is tesztelhetők) ──────────────────────────

/**
 * MBH Vállalati Netbank „Export text-formátumban, bővített adatokkal
 * (Windows)” számlatörténet (fix szélességű sorok, Windows-1250).
 * „11” fejléc: saját számlaszám és név; „12” tételsorok; a díj- és
 * jutaléksorok ugyanazzal a hivatkozással a fő tételhez tartoznak.
 */
function bankSorok_(szoveg) {
  const sorok = String(szoveg).split(/\r?\n/);
  const fejsor = sorok.find(s => s.slice(0, 2) === '11') || '';
  const mezo = (s, a, b) => s.slice(a, b).trim();
  // Díj- és jutaléksorok (a fő tételhez kerülnek, ha van olyan). Az .STM
  // változatban nincs megnevezés, ezért a tételkódok alapján dolgozunk.
  const dijKodok = ['12297', '12905', '12922', '12D15', '12145', '12774', '12775', '12369', '12391', '12887'];
  const tetelek = [];
  const latott = {};
  sorok.filter(s => s.slice(0, 2) === '12').forEach(s => {
    const kod = mezo(s, 0, 8);
    const ref = mezo(s, 11, 23);
    const osszeg = Number(s.slice(24, 39)) / 100 * (s.charAt(23) === '-' ? -1 : 1);
    const blokk = /(\d{24})HUF(\d{16})(\d{8})/.exec(s.slice(800));
    const datum = blokk ? blokk[3].slice(0, 4) + '-' + blokk[3].slice(4, 6) + '-' + blokk[3].slice(6, 8) : '';
    const megnevezes = mezo(s, 934, 1125);
    const kozlemeny = mezo(s, 356, 496);
    const kulcs = [kod, ref, datum, osszeg, kozlemeny].join('|');
    if (latott[kulcs]) return;        // az export ugyanazt a tételt néha kétszer adja
    latott[kulcs] = true;
    const terheles = osszeg < 0;
    // Kártyás vásárlás (12D76): a közleményben „kártyaszám + kereskedő + ország + összeg”.
    const kartyas = kod === '12D76';
    const kereskedo = kartyas ? kozlemeny.replace(/^\d{6,8}\*+\d{4}/, '').replace(/\s*HUN[\d.,]+\s*HUF.*$/i, '').trim() : '';
    tetelek.push({
      kulcs: kulcs, kod: kod, ref: ref, datum: datum, osszeg: osszeg, dij: 0,
      megnevezes: megnevezes || (BANK_KODOK[kod] || ''),
      kozlemeny: kartyas ? 'kártyás vásárlás' : kozlemeny,
      partner: kartyas ? kereskedo : terheles ? mezo(s, 636, 776) : mezo(s, 182, 322),
      partnerSzamla: terheles ? mezo(s, 776, 851) : mezo(s, 322, 356),
      partnerBank: terheles ? mezo(s, 496, 636) : mezo(s, 42, 182),
      dijtetel: dijKodok.indexOf(kod) !== -1,
    });
  });
  // A díjsorok a fő tétel „díj” mezőjébe kerülnek. Egy kötegben több
  // utalásnak is ugyanaz a hivatkozása, ezért: a „díjrész” sor ugyanarra a
  // partnerszámlára és közleménnyel szól, mint a fő tétel; a partner nélküli
  // jutaléksor közvetlenül a saját tétele előtt áll.
  const marad = [];
  tetelek.forEach((t, i) => {
    if (!t.dijtetel) { marad.push(t); return; }
    let f = null;
    if (t.partnerSzamla) {
      f = tetelek.find(x => !x.dijtetel && x.ref === t.ref && x.datum === t.datum &&
                            x.partnerSzamla === t.partnerSzamla && x.kozlemeny === t.kozlemeny);
    } else {
      const kov = tetelek.slice(i + 1).find(x => !x.dijtetel || x.ref !== t.ref);
      if (kov && !kov.dijtetel && kov.ref === t.ref && kov.datum === t.datum) f = kov;
    }
    if (f) f.dij += t.osszeg; else marad.push(t);
  });
  return { szamla: mezo(fejsor, 10, 34), nev: (fejsor.slice(37).split(/\s{3,}/)[0] || '').trim(), tetelek: marad };
}

/** MBH tételkódok megnevezése (az .STM exportban nincs megnevezés). */
const BANK_KODOK = {
  '12C77': 'GIRO átutalás terhelése', '12D04': 'GIRO átutalás terhelése', '12C74': 'Bankon belüli átutalás',
  '12217': 'GIRO átutalás jóváírása', '12D07': 'GIRO átutalás jóváírása', '12143': 'SEPA átutalás terhelése',
  '12D76': 'Vásárlás kártyával', '12A76': 'Hitelfolyósítás folyószámlahitel', '12A73': 'Folyószámlahitel tőketörlesztés',
  '12297': 'Tranzakciós díjrész', '12905': 'GIRO átutalás jutaléka', '12922': 'Bankon belüli átutalás jutaléka',
  '12D15': 'Átutalás jutaléka', '12145': 'SEPA átutalás jutaléka', '12774': 'Mobilbankár havi díj',
  '12775': 'Mobilbankár SMS díj', '12369': 'Számlavezetési díj', '12391': 'Meghitelezett tartozás késedelmi kamata',
  '12887': 'Szolgáltatáscsomag havi díj',
};

/** Banki tétel kategóriája (ami nem számlafizetés: adó, bér, hitel, banki díj). */
function bankKategoria_(t, sajatAdoszamok) {
  const k = (t.kozlemeny + ' ' + t.partner + ' ' + (t.partnerBank || '') + ' ' + t.megnevezes).toLowerCase();
  const bank = (t.megnevezes + ' ' + (t.partner ? '' : t.kozlemeny)).toLowerCase();   // a bank saját megnevezése
  // Kamat (pl. a folyószámlahitel kamata): külön költség.
  if (/kamat/.test(bank) && !t.partner) return 'kamat';
  // A folyószámlahitel lehívása/törlesztése és a betétlekötés csak a saját pénz mozgása: nem kiadás, nem bevétel.
  if (/folyószámlahitel|folyószámla-hitel/.test(bank)) return 'folyószámlahitel';
  if (/betét\s*lekötés|betétlekötés|lekötött betét|betét\s*(visszavezetés|megszüntetés|lejárat)/.test(bank)) return 'betét';
  if (t.dijtetel || /díj|jutalék/.test(t.megnevezes.toLowerCase()) && !t.partner) return 'banki díj';
  if (/hitel|törlesztés/.test(t.megnevezes.toLowerCase())) return 'hitel';
  // Földbérleti díj: nincs róla számla, külön költség.
  const ekezetNelkul = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // (A partner neve alapján csak maga az utalás, a hozzá tartozó banki díjsor nem.)
  if (/f[oö]ld\s*-?\s*b?[eé]rl/.test(k) || (t.partner && !/díjrész|jutalék/.test(k) &&
      (KONFIG.FOLDBERLET_PARTNEREK || []).some(n => ekezetNelkul(t.partner).indexOf(ekezetNelkul(n)) !== -1))) return 'földbérlet';
  // helyi adók, pótlékok is (önkormányzat, „Dvár Önk.”, „Lápafő községi önkorm. pótlék”)
  if (/államkincstár|\bnav\b|adó- és vámhivatal|önkorm|önk\.|pótlék|járulék|társ\.\s?bizt|visszat[eé]r[ií]t[eé]s/.test(k) || sajatAdoszamok.some(a => k.indexOf(a) !== -1)) return 'adó / járulék / támogatás';
  if (/\bbér\b|mozgóbér|munkabér/.test(k)) return 'bér';
  return '';
}

/**
 * Banki tételek ↔ számlák. Nincs hasonlóság alapú találgatás:
 *  1. a közleményben szerepel a számla sorszáma (betűk és számjegyek
 *     egyezése; az O betű és a 0 nem különbözik), vagy
 *  2. az összeg pontosan egyezik, és a lehetséges időszakban (kelt − 5 naptól
 *     a határidő + 60 napig) egyetlen ilyen összegű, még nem párosított
 *     számla van ugyanabban az irányban.
 * Kiadásnál a bejövő, bevételnél a kimenő számlák jöhetnek szóba.
 * Visszaad: tételenként { szamlak: [számla indexek], mod, megjegyzes }.
 */
function bankParositas_(tetelek, szamlak) {
  const norm = (s) => String(s || '').toUpperCase().replace(/O/g, '0').replace(/[^A-Z0-9]/g, '');
  const foglalt = {};
  const ki = tetelek.map(() => ({ szamlak: [], mod: '', megjegyzes: '' }));
  const jeloltek = (t) => szamlak.map((s, i) => ({ s: s, i: i }))
    .filter(x => (t.osszeg < 0) === (x.s.irany === 'Bejövő') && x.s.tipus !== 'D');

  // 1. kör: számlaszám a közleményben
  tetelek.forEach((t, ti) => {
    const kozl = norm(t.kozlemeny);
    if (!kozl || t.kategoria) return;
    const talalt = jeloltek(t).filter(x => norm(x.s.szamlaszam).length >= 5 && kozl.indexOf(norm(x.s.szamlaszam)) !== -1);
    if (!talalt.length) return;
    talalt.forEach(x => { foglalt[x.i] = true; });
    const szamlaOsszeg = talalt.reduce((a, x) => a + Math.abs(Number(x.s.brutto) || 0), 0);
    ki[ti] = { szamlak: talalt.map(x => x.i), mod: 'számlaszám',
               megjegyzes: Math.abs(szamlaOsszeg - Math.abs(t.osszeg)) >= 1
                 ? 'eltérő összeg: számla ' + Math.round(szamlaOsszeg) + ' Ft, utalás ' + Math.round(Math.abs(t.osszeg)) + ' Ft' : '' };
  });

  // 1/b. kör: a közleményben egy díjbekérő száma áll. A díjbekérő nem számla:
  // az utalás az utána kiállított, ugyanannyira szóló előleg- vagy végszámlát
  // fizeti ugyanannál a partnernél (a díjbekérő keltétől az utalás után 60 napig;
  // több ilyen közül az utaláshoz legközelebbi keltűt). Kelt nélküli vagy
  // „egyeb” típusú sor (pl. számlának vett banki igazolás) nem jöhet szóba.
  const napKulonbseg = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
  tetelek.forEach((t, ti) => {
    const kozl = norm(t.kozlemeny);
    if (ki[ti].szamlak.length || t.kategoria || !kozl) return;
    const dijbekero = szamlak.find(s => s.tipus === 'D' && (t.osszeg < 0) === (s.irany === 'Bejövő') &&
      norm(s.szamlaszam).length >= 5 && kozl.indexOf(norm(s.szamlaszam)) !== -1);
    if (!dijbekero) return;
    const lehet = jeloltek(t).filter(x => !foglalt[x.i] && Math.abs(Math.abs(Number(x.s.brutto) || 0) - Math.abs(t.osszeg)) < 1 &&
      partnerEgyezik_(x.s.partner, dijbekero.partner) && x.s.kelt && x.s.tipus !== 'egyeb' &&
      x.s.kelt >= napokkal_(dijbekero.kelt || t.datum, -5) && x.s.kelt <= napokkal_(t.datum, 60));
    if (!lehet.length) return;
    lehet.sort((a, b) => napKulonbseg(a.s.kelt || t.datum, t.datum) - napKulonbseg(b.s.kelt || t.datum, t.datum));
    foglalt[lehet[0].i] = true;
    ki[ti] = { szamlak: [lehet[0].i], mod: 'díjbekérő', megjegyzes: 'díjbekérő: ' + dijbekero.szamlaszam };
  });

  // 2. kör: pontos összeg, egyetlen jelölt az időszakban. Az „adó / járulék”
  // kategóriájú tétel is számlát fizethet (pl. államkincstári számlára utalt
  // díj), de csak akkor, ha a partner neve is egyezik a számláéval.
  tetelek.forEach((t, ti) => {
    const ado = t.kategoria === 'adó / járulék / támogatás';
    if (ki[ti].szamlak.length || (t.kategoria && !ado)) return;
    const lehet = jeloltek(t).filter(x => !foglalt[x.i] && Math.abs(Math.abs(Number(x.s.brutto) || 0) - Math.abs(t.osszeg)) < 1 &&
      (!x.s.kelt || t.datum >= napokkal_(x.s.kelt, -5)) && t.datum <= napokkal_(x.s.fizh || x.s.kelt || t.datum, 60) &&
      (!ado || partnerEgyezik_(t.partner, x.s.partner)));
    if (ado && lehet.length !== 1) return;
    if (lehet.length === 1) {
      foglalt[lehet[0].i] = true;
      // Ha a közleményben egy másik számlaszámnak látszó hivatkozás áll (pl. egy
      // tavalyi számla száma), a párosítás csak valószínű: kézzel kell ellenőrizni.
      // Ha viszont a partner is ugyanaz (pl. a közleményben szerződés- vagy ügyfélszám áll), kifizetettnek vesszük.
      const mas = masHivatkozas_(t.kozlemeny, lehet[0].s.szamlaszam);
      // Kártyás fizetés (a közleményben a kártyaszám csillagozva) a kelt napjától a határidő (ha nincs: a kelt)
      // utáni 5. napig: a közleményben nem lehet számlaszám, az összeg és a nap dönt.
      const kartyas = /\d{4,8}\*{3,}\d{4}/.test(t.kozlemeny) && lehet[0].s.kelt &&
        t.datum >= napokkal_(lehet[0].s.kelt, -1) && t.datum <= napokkal_(lehet[0].s.fizh > lehet[0].s.kelt ? lehet[0].s.fizh : lehet[0].s.kelt, 5);
      const megj = !mas ? '' : kartyas ? 'kártyás fizetés'
        : partnerEgyezik_(t.partner, lehet[0].s.partner) ? 'közlemény: „' + mas + '”'
        : 'ellenőrizd: a közleményben „' + mas + '” áll';
      ki[ti] = { szamlak: [lehet[0].i], mod: 'összeg', megjegyzes: megj };
    } else if (lehet.length > 1) {
      ki[ti].megjegyzes = lehet.length + ' azonos összegű számla – kézzel kell választani';
    }
  });

  // 3. kör: ugyanaz a partner, az összeg csak kicsit tér el (legfeljebb 1% és 2000 Ft, pl. a
  // lízingrészlet kamata), és egyetlen ilyen számla van az időszakban.
  tetelek.forEach((t, ti) => {
    if (ki[ti].szamlak.length || ki[ti].megjegyzes || t.kategoria || !t.partner) return;
    const lehet = jeloltek(t).filter(x => {
      const b = Math.abs(Number(x.s.brutto) || 0), d = Math.abs(b - Math.abs(t.osszeg));
      return !foglalt[x.i] && b && d >= 1 && d <= Math.min(2000, b * 0.01) && partnerEgyezik_(t.partner, x.s.partner) &&
        (!x.s.kelt || t.datum >= napokkal_(x.s.kelt, -5)) && t.datum <= napokkal_(x.s.fizh || x.s.kelt || t.datum, 60);
    });
    if (lehet.length !== 1) return;
    foglalt[lehet[0].i] = true;
    ki[ti] = { szamlak: [lehet[0].i], mod: 'kis eltérés',
               megjegyzes: 'eltérő összeg: számla ' + Math.round(Math.abs(Number(lehet[0].s.brutto))) + ' Ft, utalás ' + Math.round(Math.abs(t.osszeg)) + ' Ft' };
  });
  // 4. kör: a finanszírozás kifizetése („FINANSZÍROZÁS” a közleményben) ugyanannak a partnernek
  // a finanszírozott, még nyitott számláit rendezi, amelyek határideje az utalás körül van
  // (±60 nap), a legrégebbitől, amíg az összeg kitart. Ami nem talál számlát (pl. a tavalyi
  // finanszírozás, aminek a számlái nincsenek a táblában), az a kimutatásban „Finanszírozás kifizetése”.
  tetelek.forEach((t, ti) => {
    if (ki[ti].szamlak.length || t.kategoria || t.osszeg >= 0 || !/finansz/i.test(t.kozlemeny)) return;
    const lehet = jeloltek(t).filter(x => !foglalt[x.i] && /finansz/i.test(String(x.s.fizmod || '')) && x.s.fizh &&
      partnerEgyezik_(t.partner, x.s.partner) && t.datum >= napokkal_(x.s.fizh, -60) && t.datum <= napokkal_(x.s.fizh, 60))
      .sort((a, b) => (String(a.s.kelt) + a.s.szamlaszam).localeCompare(String(b.s.kelt) + b.s.szamlaszam));
    let marad = Math.abs(t.osszeg);
    const valasztott = [];
    lehet.forEach(x => { const b = Math.abs(Number(x.s.brutto) || 0); if (b && b <= marad + 1) { valasztott.push(x); marad -= b; } });
    if (!valasztott.length) return;
    valasztott.forEach(x => { foglalt[x.i] = true; });
    ki[ti] = { szamlak: valasztott.map(x => x.i), mod: 'finanszírozás',
               megjegyzes: marad >= 1 ? 'finanszírozás: ' + Math.round(marad) + ' Ft nem számlához tartozik (pl. kamat)' : '' };
  });
  return ki;
}

/**
 * Számlaszámnak látszó hivatkozás a közleményben, ami nem a megadott számla
 * száma (vagy üres szöveg). Számlaszámnak látszik: legalább 6 betű/számjegy,
 * benne legalább 4 számjegy (pl. 2525H0620, FV/2022/15297, BTESA1874025).
 */
function masHivatkozas_(kozlemeny, szamlaszam) {
  const norm = (s) => String(s || '').toUpperCase().replace(/O/g, '0').replace(/[^A-Z0-9]/g, '');
  const sajat = norm(szamlaszam);
  const darabok = String(kozlemeny || '').split(/[\s,;*]+/).filter(d => {
    const n = norm(d);
    return n.length >= 6 && (n.match(/\d/g) || []).length >= 4;
  });
  const mas = darabok.find(d => norm(d) !== sajat && norm(d).indexOf(sajat) === -1 && sajat.indexOf(norm(d)) === -1);
  return mas || '';
}

/**
 * Ugyanaz-e a partner a bankban és a számlán (pl. „Autolizing Zrt” és
 * „Autolizing Zrt.”, „VILLANYOS Kft.” és „VILLANYOS Ipari… Kft”): a cégforma
 * és az írásjelek nélküli név eleje egyezik.
 */
function partnerEgyezik_(a, b) {
  const tiszta = (x) => String(x || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w && ['KFT', 'ZRT', 'NYRT', 'BT', 'RT', 'EV', 'KORLATOLT', 'FELELOSSEGU', 'TARSASAG'].indexOf(w) === -1).join('');
  const x = tiszta(a), y = tiszta(b);
  const n = Math.min(6, x.length, y.length);
  return n >= 3 && x.slice(0, n) === y.slice(0, n);
}

/** Dátum ÉÉÉÉ-HH-NN szövegként (a táblázat Date-et vagy szöveget ad vissza). */
function isoDatum_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return v.getFullYear() + '-' + ('0' + (v.getMonth() + 1)).slice(-2) + '-' + ('0' + v.getDate()).slice(-2);
  }
  const m = /(\d{4})[.\-\/]\s*(\d{1,2})[.\-\/]\s*(\d{1,2})/.exec(String(v || ''));
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : '';
}

/** Napok hozzáadása egy ÉÉÉÉ-HH-NN dátumhoz. */
function napokkal_(iso, napok) {
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + napok));
  return d.toISOString().slice(0, 10);
}

/**
 * Pénzmozgás a bank szerint, cégenként és hónaponként (a Bank lap soraiból).
 * A kiadások pozitív számként. Oszlopok: BANK_HAVI_FEJ.
 */
const BANK_HAVI_FEJ = ['Hónap', 'Számlákra fizetve', 'Számla nélküli kiadás', 'Bér', 'Adó, járulék', 'Banki díjak',
                       'Hiteltörlesztés', 'Számlákból befolyt', 'Támogatás, visszatérítés', 'Hitelfelvét', 'Egyéb bevétel',
                       'Földbérlet', 'Kamat', 'Finanszírozás kifizetése'];

function bankOsszesites_(sorok, cegek) {
  return cegek.map(ceg => {
    const h = {};
    sorok.filter(s => s['Cég'] === ceg).forEach(s => {
      const honap = isoDatum_(s['Dátum']).slice(0, 7);
      if (!honap) return;
      const o = h[honap] = h[honap] || BANK_HAVI_FEJ.slice(1).reduce((a, k) => { a[k] = 0; return a; }, {});
      const osszeg = Number(s['Összeg']) || 0;
      const ki = osszeg < 0;
      const kat = String(s['Kategória'] || '');
      o['Banki díjak'] += -(Number(s['Banki díj']) || 0);
      if (kat === 'folyószámlahitel' || kat === 'betét') { /* saját pénz mozgása: se kiadás, se bevétel */ }
      else if (kat === 'kamat') o['Kamat'] += -osszeg;
      else if (kat === 'földbérlet') o['Földbérlet'] += -osszeg;
      // a számlához nem párosult finanszírozás-kifizetés (pl. a tavalyi finanszírozott vásárlásé)
      else if (ki && !s['Számla'] && (kat === 'finanszírozás' || (!kat && /finansz/i.test(String(s['Közlemény'] || ''))))) o['Finanszírozás kifizetése'] += -osszeg;
      else if (kat === 'banki díj') o['Banki díjak'] += -osszeg;
      else if (kat === 'bér') o['Bér'] += -osszeg;
      else if (kat === 'hitel') o[ki ? 'Hiteltörlesztés' : 'Hitelfelvét'] += Math.abs(osszeg);
      else if (kat === 'adó / járulék / támogatás') { if (ki) o['Adó, járulék'] += -osszeg; else o['Támogatás, visszatérítés'] += osszeg; }
      else if (s['Számla']) o[ki ? 'Számlákra fizetve' : 'Számlákból befolyt'] += Math.abs(osszeg);
      else if (ki) o['Számla nélküli kiadás'] += -osszeg;   // ide kerül a kézzel adott egyéb kategória is
      else o['Egyéb bevétel'] += osszeg;
    });
    return { ceg: ceg, sorok: Object.keys(h).sort().map(k => [k].concat(BANK_HAVI_FEJ.slice(1).map(n => Math.round(h[k][n])))) };
  });
}

/**
 * Az Összesítő lap számai a két cég soraiból. Csak forintos, nem díjbekérő
 * sorok; a hónap a teljesítés (ha nincs: a kelt) hónapja.
 */
function osszesitoAdatok_(sorok, cegek, ma, bankIdoszak) {
  const ev = ma.slice(0, 4);
  const hatar = napokkal_(ma, 30);
  const nemKellUtalni = ['bankkártya', 'készpénz', 'pénzügyileg nem rendezendő'];
  const tetelek = sorok.map(s => ({
    ceg: s['Cég'],
    be: s['Irány'] === 'Bejövő',
    honap: (isoDatum_(s['Teljesítés']) || isoDatum_(s['Kelt'])).slice(0, 7),
    fizh: isoDatum_(s['Fizetési határidő']),
    partner: String(s['Partner'] || ''),
    szamlaszam: String(s['Számlaszám'] || ''),
    // a két cég közti, részben beszámított/kifizetett számlánál a hátralék számít
    brutto: String(s['Kifizetés'] || '') === 'részben rendezve' && /^hátralék: ([\d ]+) Ft/.test(String(s['Megjegyzés'] || ''))
      ? Number(/^hátralék: ([\d ]+) Ft/.exec(String(s['Megjegyzés']))[1].replace(/ /g, '')) : Number(s['Bruttó']) || 0,
    fizmod: fizetesiModNorm_(s['Fizetési mód']),
    pdfHianyzik: !/^https?:/.test(String(s['PDF'] || '')),
    eszamla: s['E-számla'] === 'igen',
    kezi: kezi_(s['Kézzel rendezve']),
    // a csak valószínű („ellenőrizd”) párosítás nem számít kifizetettnek
    fizetve: s['Kifizetés'] !== undefined ? ['kifizetve', 'eltérő összeg', 'magánból', 'beszámítva', 'kézzel rendezve'].indexOf(String(s['Kifizetés'])) !== -1
      : !!s['Fizetve'] && String(s['Fizetve']).indexOf('?') === -1,
  })).filter((t, i) => (!sorok[i]['Pénznem'] || sorok[i]['Pénznem'] === 'HUF') && sorok[i]['Típus'] !== 'D' && t.honap);

  const osszeg = (lista) => Math.round(lista.reduce((x, t) => x + t.brutto, 0));
  const esedekesSor = (t) => [t.fizh, t.ceg, t.partner, t.szamlaszam, t.brutto, t.fizmod];
  // 0 Ft-os (pl. előleggel kiegyenlített végszámla) és mínuszos (jóváíró) számlát nem kell utalni.
  const utalando = tetelek.filter(t => t.be && t.fizh && t.brutto > 0 && !t.fizetve && !t.kezi && nemKellUtalni.indexOf(t.fizmod) === -1);
  const esedekes = utalando.filter(t => t.fizh >= ma && t.fizh <= hatar).sort((x, y) => x.fizh < y.fizh ? -1 : 1);
  const kesobbi = utalando.filter(t => t.fizh > hatar).sort((x, y) => x.fizh < y.fizh ? -1 : 1);
  const napja = (iso) => Math.round((Date.parse(ma) - Date.parse(iso)) / 86400000);
  // Lejártnak csak az számít, aminek a határideje a cég bankkivonatainak
  // időszakába esik (különben nem tudhatjuk, kifizették-e).
  const lefedett = (t) => { const b = (bankIdoszak || {})[t.ceg]; return !!b && t.fizh >= b[0] && t.fizh <= b[1]; };
  const lejart = utalando.filter(t => t.fizh < ma && lefedett(t)).sort((x, y) => x.fizh < y.fizh ? -1 : 1)
    .map(t => [t.fizh, napja(t.fizh), t.ceg, t.partner, t.szamlaszam, t.brutto]);

  const foSzamok = [
    ['Bevétel'].concat(cegek.map(c => osszeg(tetelek.filter(t => t.ceg === c && !t.be && t.honap.slice(0, 4) === ev)))),
    ['Kiadás'].concat(cegek.map(c => osszeg(tetelek.filter(t => t.ceg === c && t.be && t.honap.slice(0, 4) === ev)))),
  ];
  foSzamok.push(['Különbség'].concat(cegek.map((c, i) => foSzamok[0][i + 1] - foSzamok[1][i + 1])));
  foSzamok.push(['Számlák száma'].concat(cegek.map(c => tetelek.filter(t => t.ceg === c && t.honap.slice(0, 4) === ev).length)));
  foSzamok.push(['Hiányzó PDF (elektronikus számla)'].concat(cegek.map(c => tetelek.filter(t => t.ceg === c && t.eszamla && t.pdfHianyzik && !t.kezi).length)));
  foSzamok.push(['Esedékes 30 napon belül'].concat(cegek.map(c => osszeg(esedekes.filter(t => t.ceg === c)))));

  const havi = cegek.map(c => {
    const honapok = {};
    tetelek.filter(t => t.ceg === c).forEach(t => {
      const h = honapok[t.honap] = honapok[t.honap] || { be: 0, ki: 0 };
      if (t.be) h.ki += t.brutto; else h.be += t.brutto;
    });
    const kulcsok = Object.keys(honapok).sort().slice(-12);
    return { ceg: c, sorok: kulcsok.map(k => [k, Math.round(honapok[k].be), Math.round(honapok[k].ki), Math.round(honapok[k].be - honapok[k].ki)]) };
  });

  const partnerek = {};
  tetelek.filter(t => t.be).forEach(t => { partnerek[t.partner] = (partnerek[t.partner] || 0) + t.brutto; });
  const szallitok = Object.keys(partnerek).map(p => [p, Math.round(partnerek[p])])
    .filter(x => x[1] > 0).sort((x, y) => y[1] - x[1]).slice(0, 10);

  return { foSzamok: foSzamok, havi: havi, szallitok: szallitok,
           esedekes: esedekes.map(esedekesSor), kesobbi: kesobbi.map(esedekesSor), lejart: lejart,
           nyitott: utalando.map(t => [t.ceg, t.brutto]) };
}

/**
 * A partner azonosító kulcsa az adószámból: magyar adószámnál az első 8
 * számjegy (a „12345678-2-41”, „12345678” és „HU12345678” ugyanaz), külföldi
 * uniós adószámnál az egész (pl. „IE4276970QH”). Ha nincs adószám: üres.
 */
function adoszamKulcs_(s) {
  const t = String(s || '').toUpperCase().replace(/\s/g, '');
  const hu = /^(?:HU)?(\d{8})(?:-\d-\d{2})?$/.exec(t);
  if (hu) return hu[1];
  return /^[A-Z]{2}[0-9A-Z]{6,13}$/.test(t) ? t : '';
}

/**
 * Adószám → partnernév. A „Partnerek” lapon már szereplő (esetleg kézzel
 * javított) nevek maradnak. Új adószámnál a hivatalos forrásból (NAV,
 * számlázz.hu) jött név a leggyakoribb; ha csak e-mailből ismerjük, az.
 * Visszaad: { nevek, ujak (a lapra felveendő új adószám-kulcsok) }.
 */
function partnerNevek_(sorok, meglevo) {
  const nevek = Object.assign({}, meglevo);
  const jeloltek = {};
  sorok.forEach(s => {
    const k = adoszamKulcs_(s['Partner adószám']);
    const nev = String(s['Partner'] || '').trim();
    if (!k || !nev) return;
    const j = jeloltek[k] = jeloltek[k] || { hivatalos: {}, email: {} };
    const csoport = emailes_(s['Forrás']) ? j.email : j.hivatalos;
    csoport[nev] = (csoport[nev] || 0) + 1;
  });
  const leggyakoribb = (o) => Object.keys(o).sort((a, b) => o[b] - o[a])[0];
  const ujak = [], javitott = [];
  Object.keys(jeloltek).forEach(k => {
    if (nevek[k]) return;
    nevek[k] = leggyakoribb(jeloltek[k].hivatalos) || leggyakoribb(jeloltek[k].email);
    ujak.push(k);
  });
  // A saját cégek neve rögzített: egy félreolvasott irat nem írhatja felül.
  Object.keys(KONFIG.SAJAT_NEVEK || {}).forEach(k => {
    if (!(k in nevek) || nevek[k] === KONFIG.SAJAT_NEVEK[k]) return;
    nevek[k] = KONFIG.SAJAT_NEVEK[k];
    if (ujak.indexOf(k) === -1) javitott.push(k);
  });
  return { nevek: nevek, ujak: ujak, javitott: javitott };
}

/** Melyik cégé a kulcs: { id, nev } vagy null. */
function cegKulcsbol_(cegek, kulcs) {
  if (!kulcs) return null;
  for (const id of Object.keys(cegek)) {
    if (cegek[id].kulcs === kulcs) return { id: id, nev: cegek[id].nev };
  }
  return null;
}

/**
 * Melyik cégé a levél. Előbb a címek döntenek; ha azok alapján nem
 * egyértelmű, a tárgy és a szöveg (cégnév, adószám, továbbított fejlécek).
 * Ha egyik sem, vagy több cég is egyformán illik: üres szöveg.
 */
function cegFelismerese_(cimek, szoveg, jelek) {
  const talal = (s) => Object.keys(jelek).filter(ceg => jelek[ceg].some(j => s.indexOf(j) !== -1));
  const cimTalalat = talal(String(cimek || '').toLowerCase());
  if (cimTalalat.length === 1) return cimTalalat[0];
  const szovegTalalat = talal(String(szoveg || '').toLowerCase());
  const jeloltek = cimTalalat.length ? cimTalalat.filter(c => szovegTalalat.indexOf(c) !== -1) : szovegTalalat;
  return jeloltek.length === 1 ? jeloltek[0] : '';
}

/**
 * A számla kiállítója a fájlnévhez. Ha a levelet maga a cég továbbította
 * kézzel, a továbbított részből („From: Vetomag Kft <…>”) vesszük az eredetit.
 */
function eredetiKuldo_(felado, szoveg, jelek, sajatCimek) {
  const sajat = (s) => {
    const lo = String(s).toLowerCase();
    return Object.keys(jelek).some(ceg => jelek[ceg].some(j => lo.indexOf(j) !== -1)) ||
           (sajatCimek || []).some(c => lo.indexOf(c) !== -1);
  };
  const tisztit = (s) => String(s).replace(/<.*>/, '').replace(/[*"]/g, '').trim();
  if (!sajat(felado)) return tisztit(felado);
  const re = /^\s*\*?(?:From|Feladó|Da|Von)\s*:\*?\s*(.+)$/gim;
  let m;
  while ((m = re.exec(String(szoveg || '')))) {
    if (!sajat(m[1])) return tisztit(m[1]);
  }
  return tisztit(felado);
}

/** Melyik dátum hónapjába kerüljön (KONFIG.HONAP szerint, tartalékkal). */
function honapDatum_(telj, kelt, tartalek) {
  return (KONFIG.HONAP === 'telj' ? (telj || kelt) : (kelt || telj)) || tartalek;
}

/**
 * Gyanús-e egy fotóról olvasott kiállítási dátum (ÉÉÉÉ-HH-NN) a feltöltés
 * napjához (ma) képest: hiányzik, egy évnél régebbi évből való, vagy a jövőben van.
 */
function gyanusDatum_(d, ma) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || '').trim());
  const n = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ma || '').trim());
  if (!m || !n) return true;
  const nap = (x) => Date.UTC(Number(x[1]), Number(x[2]) - 1, Number(x[3])) / 86400000;
  return Number(m[1]) < Number(n[1]) - 1 || nap(m) > nap(n) + 2;
}

/** Számlaszám összehasonlításhoz: nagybetű, csak betű és szám. */
function szamlaszamKulcs_(s) {
  return String(s === undefined || s === null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * A fotók számlánként csoportosítva (egy számla több fotón). Egy csoport:
 * azonos cég és számlaszám. A számlaszám nélküli fotó ahhoz a csoporthoz
 * kerül, amelyiknél ugyanaz a kiállító adószáma és 15 percen belül töltötték
 * fel; különben külön csoport. A csoporton belül fájlnév szerinti sorrend
 * (a telefon a képeket sorszámozza: IMG_9435, IMG_9436 …).
 */
function fotoCsoportok_(fotok) {
  const csoportok = [];
  const kulcsSzerint = {};
  const szamosak = fotok.filter(o => szamlaszamKulcs_(o.adat.szamlaszam));
  const szamNelkuliek = fotok.filter(o => !szamlaszamKulcs_(o.adat.szamlaszam));
  szamosak.forEach(o => {
    const k = o.cegNev + '|' + szamlaszamKulcs_(o.adat.szamlaszam);
    if (!kulcsSzerint[k]) { kulcsSzerint[k] = []; csoportok.push(kulcsSzerint[k]); }
    kulcsSzerint[k].push(o);
  });
  szamNelkuliek.forEach(o => {
    const adoszam = szamlaszamKulcs_(o.adat.adoszam).slice(0, 8);
    const hova = adoszam && csoportok.find(cs => cs.some(p =>
      p.cegNev === o.cegNev && szamlaszamKulcs_(p.adat.adoszam).slice(0, 8) === adoszam &&
      Math.abs(p.letrehozva - o.letrehozva) <= 15 * 60 * 1000));
    if (hova) hova.push(o); else csoportok.push([o]);
  });
  csoportok.forEach(cs => cs.sort((a, b) => a.nev.localeCompare(b.nev, 'en', { numeric: true })));
  return csoportok.sort((a, b) => Math.min(...a.map(o => o.letrehozva)) - Math.min(...b.map(o => o.letrehozva)));
}

/**
 * Egy számla oldalankénti adataiból egy (ha a közös Gemini-olvasás nem megy):
 * minden mezőnél az első kitöltött; dátumnál az első nem gyanús; az összegnél
 * a legnagyobb (a bruttó végösszeg nagyobb a nettónál és a részösszegeknél).
 */
function fotoAdatokOsszevonasa_(adatok, ma) {
  const ki = {};
  const mezok = {};
  adatok.forEach(a => Object.keys(a).forEach(k => { mezok[k] = true; }));
  Object.keys(mezok).forEach(k => { ki[k] = (adatok.find(a => a[k]) || {})[k] || ''; });
  ['kelt', 'telj'].forEach(k => {
    const jo = adatok.map(a => a[k]).filter(Boolean);
    ki[k] = jo.find(d => !gyanusDatum_(d, ma)) || jo[0] || '';
  });
  const osszegek = adatok.map(a => Number(a.brutto)).filter(x => isFinite(x) && x !== 0);
  ki.brutto = osszegek.length ? osszegek.reduce((m, x) => (Math.abs(x) > Math.abs(m) ? x : m)) : '';
  return ki;
}

/** JPEG vagy PNG kép mérete pixelben a fájl fejlécéből ({ w, h }), vagy null. */
function kepMeret_(bajtok) {
  const b = (i) => bajtok[i] & 0xff;
  if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) {
    return { w: (b(16) << 24 | b(17) << 16 | b(18) << 8 | b(19)) >>> 0, h: (b(20) << 24 | b(21) << 16 | b(22) << 8 | b(23)) >>> 0 };
  }
  if (b(0) !== 0xff || b(1) !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bajtok.length) {
    if (b(i) !== 0xff) { i++; continue; }
    const jel = b(i + 1);
    if (jel === 0xd8 || jel === 0x01 || (jel >= 0xd0 && jel <= 0xd7)) { i += 2; continue; }
    const hossz = b(i + 2) << 8 | b(i + 3);
    // SOF-jelölők (C0–CF), kivéve a C4 (DHT), C8 (JPG) és CC (DAC) jelölőt
    if (jel >= 0xc0 && jel <= 0xcf && jel !== 0xc4 && jel !== 0xc8 && jel !== 0xcc) {
      return { w: b(i + 7) << 8 | b(i + 8), h: b(i + 5) << 8 | b(i + 6) };
    }
    i += 2 + hossz;
  }
  return null;
}

/**
 * HTML a fotókból (oldalanként egy kép, A4-re méretezve), a PDF-készítéshez.
 * oldalak: [{ mime, data (base64), w, h }]. A kép kisebb a lapnál, hogy a
 * PDF-készítő alapmargóival se csússzon át a következő oldalra.
 */
function fotoPdfHtml_(oldalak) {
  const MAX_W = 180, MAX_H = 250;   // mm
  const html = oldalak.map((o, i) => {
    const arany = Math.min(MAX_W / (o.w || 1), MAX_H / (o.h || 1));
    const w = Math.round((o.w || 1) * arany), h = Math.round((o.h || 1) * arany);
    const tores = i < oldalak.length - 1 ? 'page-break-after:always;' : '';
    return '<div style="text-align:center;' + tores + '"><img src="data:' + (o.mime || 'image/jpeg') + ';base64,' +
           o.data + '" style="width:' + w + 'mm;height:' + h + 'mm"></div>';
  }).join('');
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>@page{size:A4;margin:10mm}body{margin:0}</style>' +
         '</head><body>' + html + '</body></html>';
}

/**
 * A képek új sorrendje (indexek) a rajtuk olvasott oldalszámok szerint, vagy
 * null, ha nem egyértelmű (hiányzik, ismétlődik, vagy nem minden képen van).
 */
function oldalSorrend_(db, oldalszamok) {
  const o = Array.isArray(oldalszamok) ? oldalszamok.map(Number) : [];
  if (o.length !== db || o.some(x => !(x > 0) || Math.round(x) !== x) || new Set(o).size !== db) return null;
  const sorrend = o.map((x, i) => i).sort((a, b) => o[a] - o[b]);
  return sorrend.every((x, i) => x === i) ? null : sorrend;
}

// PDF-szöveg feldolgozása. A magyar számlák elrendezése cégenként más, ezért
// címkék után keresünk („Teljesítés”, „Fizetendő”…). Táblázatos fejlécnél
// (több címke egy sorban, alattuk a dátumok) sorrend szerint párosítunk. Amit
// nem talál, üresen marad — nem találgat.

const CIMKEK = {
  kelt: ['számla kelte', 'kiállítás dátuma', 'kiállítás kelte', 'kiállítás napja', 'kibocsátás dátuma', 'kibocsátás',
         'kiállítás', 'számla kelt', 'kelte', 'kelt', 'date of issue', 'invoice date', 'issue date', 'date paid'],
  telj: ['teljesítés dátuma', 'teljesítés időpontja', 'teljesítés kelte', 'teljesítés napja', 'teljesítés'],
  fizh: ['fizetési határidő', 'fiz. határidő', 'fizetési határideje', 'esedékesség', 'határidő', 'date due', 'due date'],
};

function pdfAdatok_(szoveg, sajatAdoszamok) {
  // Néhány számlázóprogram betűkészlete az „Á”-t „Ć”-nek nyomtatja (SZĆMLA),
  // a felismerő ebből „C”-t is olvashat — ezeket visszaírjuk.
  const t = String(szoveg || '').replace(/\u00a0/g, ' ')
    .replace(/sz[ćčc]mla/gi, 'számla').replace(/sz[áa]mlasz[ćčc]m/gi, 'számlaszám');
  const datumok = cimkesDatumok_(t);
  const adoszamok = (t.match(/\b\d{8}-\d-\d{2}\b/g) || []).filter(a => sajatAdoszamok.indexOf(a.slice(0, 8)) === -1);
  return {
    kelt: datumok.kelt || '',
    telj: datumok.telj || '',
    fizh: datumok.fizh || '',
    szamlaszam: szamlaszam_(t),
    brutto: osszeg_(t),
    penznem: penznem_(t),
    adoszam: adoszamok[0] || kulfoldiAdoszam_(t, sajatAdoszamok),
    fizmod: fizetesiMod_(t),
  };
}

/** „Fizetés módja: átutalás” / „Fizetési mód” után a következő szó (akár a következő sorban). */
function fizetesiMod_(t) {
  // A teljes érték kell (pl. „Pénzügyileg nem rendezendő”), nem csak az első szó;
  // a sor végéig, vagy ha ugyanabban a sorban újabb címke jön („…: ”), addig.
  const m = /fizet[ée]s(?:i)? m[óo]d(?:ja)?[ \t]*[:.]?\s*([A-Za-zÁÉÍÓÖŐÚÜŰáéíóöőúüű][^\n]*)/i.exec(t);
  if (!m) return '';
  return m[1].replace(/\s+\S+:.*$/, '').replace(/\s{2,}.*$/, '').trim().slice(0, 40);
}

/** Külföldi (uniós) adószám, pl. „VAT IE4276970QH” — a saját „HU23232323”-t kihagyja. */
function kulfoldiAdoszam_(t, sajatAdoszamok) {
  const re = /\bVAT\s*(?:no\.?|number|id)?\s*[:.]?\s*([A-Z]{2}[0-9A-Z]{8,12})\b/gi;
  let m;
  while ((m = re.exec(t))) {
    const sz = m[1].toUpperCase();
    if (!sajatAdoszamok.some(a => sz.indexOf(a) !== -1)) return sz;
  }
  return '';
}

const ANGOL_HONAPOK = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const HONAPOK = ['január', 'február', 'március', 'április', 'május', 'június', 'július', 'augusztus', 'szeptember',
                 'október', 'november', 'december'];

/** Az összes dátum egy szövegrészben, sorrendben, ÉÉÉÉ-HH-NN alakban. */
function datumokSzovegben_(s) {
  const re = new RegExp('(\\d{4})\\s*[.\\-/]\\s*(\\d{1,2})\\s*[.\\-/]\\s*(\\d{1,2})|(\\d{4})\\.?\\s*(' +
                        HONAPOK.join('|') + ')\\s*(\\d{1,2})', 'gi');
  const ki = [];
  let m;
  while ((m = re.exec(s))) {
    const ev = m[1] || m[4];
    const ho = m[2] ? Number(m[2]) : HONAPOK.indexOf(m[5].toLowerCase()) + 1;
    const nap = Number(m[3] || m[6]);
    if (ho >= 1 && ho <= 12 && nap >= 1 && nap <= 31) ki.push(ev + '-' + ('0' + ho).slice(-2) + '-' + ('0' + nap).slice(-2));
  }
  // Angol: „December 1, 2026”, „Dec 1, 2026”, „1 December 2026”.
  if (!ki.length) {
    const ho = '(' + ANGOL_HONAPOK.join('|') + ')[a-z]*\\.?';
    const re2 = new RegExp('\\b' + ho + '\\s+(\\d{1,2}),?\\s+(\\d{4})|\\b(\\d{1,2})\\s+' + ho + '\\s+(\\d{4})', 'gi');
    while ((m = re2.exec(s))) {
      const h = ANGOL_HONAPOK.indexOf((m[1] || m[5]).toLowerCase()) + 1;
      const nap = Number(m[2] || m[4]);
      const ev = m[3] || m[6];
      if (nap >= 1 && nap <= 31) ki.push(ev + '-' + ('0' + h).slice(-2) + '-' + ('0' + nap).slice(-2));
    }
  }
  return ki;
}

function cimkesDatumok_(t) {
  const ki = {};
  const sorok = t.split('\n');
  const also = sorok.map(s => s.toLowerCase());

  // 1) Táblázatos fejléc: egy sorban több dátum-címke, a következő sorban a dátumok.
  for (let i = 0; i < also.length; i++) {
    const helyek = [];
    Object.keys(CIMKEK).forEach(mezo => {
      for (const c of CIMKEK[mezo]) {
        const p = also[i].indexOf(c);
        if (p !== -1) { helyek.push({ mezo: mezo, p: p }); break; }
      }
    });
    if (helyek.length < 2) continue;
    const sajatSor = datumokSzovegben_(sorok[i]);
    const kovetkezo = sajatSor.length ? [] : datumokSzovegben_(sorok.slice(i + 1, i + 3).join(' '));
    if (sajatSor.length || kovetkezo.length < helyek.length) continue;
    helyek.sort((a, b) => a.p - b.p).forEach((h, j) => { if (!ki[h.mezo]) ki[h.mezo] = kovetkezo[j]; });
  }

  // 1b) Szkennelt számla: a felismerő a címkéket és a dátumokat külön
  //     sorokba, csoportosan adja („Teljesítés / Kibocsátás / 2026.10.26 /
  //     2026.10.31”), és a sorrendjük nem megbízható. Ilyenkor a fizetési
  //     határidő a helye szerint, a kelt a korábbi, a teljesítés a későbbi
  //     dátum. (Ha a kelt a teljesítésnél későbbi, ez téved — ezért csak
  //     ennél a csoportos elrendezésnél használjuk.)
  const cimkeSor = (s) => {
    const x = s.trim().toLowerCase().replace(/[:.]$/, '');
    return Object.keys(CIMKEK).find(mezo => CIMKEK[mezo].indexOf(x) !== -1);
  };
  const datumSor = (s) => /^\s*\d{4}\s*[.\-/]\s*\d{1,2}\s*[.\-/]\s*\d{1,2}\.?\s*$/.test(s) ? datumokSzovegben_(s)[0] : '';
  const nemUres = sorok.filter(s => s.trim());
  let varo = [];
  for (let i = 0; i < nemUres.length; i++) {
    const mezo = cimkeSor(nemUres[i]);
    if (mezo) { if (varo.indexOf(mezo) === -1) varo.push(mezo); continue; }
    if (!datumSor(nemUres[i]) || !varo.length) continue;
    const d = [];
    while (i < nemUres.length && datumSor(nemUres[i])) d.push(datumSor(nemUres[i++]));
    i--;
    if (d.length === varo.length) {
      if (varo.length === 1) { if (!ki[varo[0]]) ki[varo[0]] = d[0]; }
      else {
        const fi = varo.indexOf('fizh');
        if (fi !== -1 && !ki.fizh) ki.fizh = d[fi];
        const tobbi = d.filter((_, j) => j !== fi).sort();
        const mezok = varo.filter(m => m !== 'fizh');
        if (mezok.length === 2) { if (!ki.kelt) ki.kelt = tobbi[0]; if (!ki.telj) ki.telj = tobbi[1]; }
        else if (mezok.length === 1 && !ki[mezok[0]]) ki[mezok[0]] = tobbi[0];
      }
    }
    varo = [];
  }

  // 2) „Címke: dátum” — az első dátum a címke után (max. 60 karakteren belül).
  Object.keys(CIMKEK).forEach(mezo => {
    if (ki[mezo]) return;
    for (const c of CIMKEK[mezo]) {
      const lo = t.toLowerCase();
      let p = lo.indexOf(c);
      while (p !== -1) {
        // „teljesítés” ne találja meg a „fizetési határidő” stb. részeként; a
        // „kelt” ne a „kelte” előtagjaként.
        const utana = t.slice(p + c.length, p + c.length + 60);
        const d = datumokSzovegben_(utana)[0];
        if (d && !/^[a-záéíóöőúüű]/i.test(utana)) { ki[mezo] = d; break; }
        p = lo.indexOf(c, p + 1);
      }
      if (ki[mezo]) break;
    }
  });
  return ki;
}

function szamlaszam_(t) {
  const angol = /invoice (?:number|no\.?)\s*[:.#]?\s*([A-Z0-9][A-Z0-9\-\/]{2,}(?: \d{4,})*)/i.exec(t);
  if (angol) return angol[1];
  // A címke után a következő néhány sorban az első olyan érték, ami nem dátum.
  // Szkennelt számlán a felismerő a számjegyeket szóközzel szétszedheti
  // („26 0 0 3 3 2”), és a címke és az érték közé dátumok kerülhetnek.
  // (a „Bankszámlaszám” ne számítson)
  const re = /(?<![a-záéíóöőúüű])(?:számlaszám|számla sorszáma|számla száma|sorszám)\s*[:.]?/gi;
  let c;
  while ((c = re.exec(t))) {
    const sorok = t.slice(c.index + c[0].length).split('\n').slice(0, 8);
    for (const sor of sorok) {
      let s = sor.trim();
      if (!s || datumokSzovegben_(s).length) continue;
      if (/^\d[\d ]*\d$/.test(s)) s = s.replace(/ /g, '');
      const m = /^([A-Z0-9][A-Z0-9\-\/]{2,})/i.exec(s);
      if (m && /\d/.test(m[1])) return m[1];
      break;
    }
  }
  return '';
}

/** A számla pénzneme („Devizanem HUF”, „Pénznem: EUR”), alapból üres. */
function penznem_(t) {
  const m = /(?:devizanem|pénznem)\s*[:.]?\s*([A-Z]{3})\b/i.exec(t);
  if (m) return m[1].toUpperCase();
  if (/\bFt\b|forint|\bHUF\b/i.test(t)) return 'HUF';
  return /€|\bEUR\b/.test(t) ? 'EUR' : '';
}

/**
 * Pénzösszegnek látszó számok a szövegben: ezres tagolással (szóköz, pont,
 * vessző), tizedesekkel vagy „Ft/HUF/EUR” utótaggal. Kimaradnak az adószámok,
 * bankszámlaszámok, dátumok és a szóközzel tagolt, de pénznem és tizedes
 * nélküli számok (pl. telefonszám).
 */
function penzosszegek_(t) {
  const re = /(?<![\d\-\/.,A-Za-z])(\d{1,3}(?:(?: |[.,] ?)\d{3})+|\d+)([.,]\d{2})?(\s*(?:Ft|HUF|EUR|€))?(?![\d\-\/]|[.,]\d)/gi;
  const ki = [];
  let m;
  while ((m = re.exec(t))) {
    if (!(m[2] || m[3] || /[.,]/.test(m[1]))) continue;
    ki.push(Number(m[1].replace(/[ .,]/g, '') + (m[2] ? '.' + m[2].slice(1) : '')));
  }
  return ki;
}

/** A fizetendő bruttó összeg (forintban vagy a számla devizájában), számként. */
function osszeg_(t) {
  // 1) Közvetlenül a felirat után álló szám („Fizetendő összeg: 12 990 Ft”).
  const cimkek = ['fizetendő összeg', 'fizetendő végösszeg', 'összesen fizetendő', 'számla végösszege',
                  'számla összesen', 'bruttó végösszeg', 'bruttó összesen', 'végösszeg', 'fizetendő',
                  'amount due', 'amount paid', 'total due', 'total'];
  const lo = t.toLowerCase();
  for (const c of cimkek) {
    const p = lo.lastIndexOf(c);
    if (p === -1) continue;
    // csak ugyanabban a sorban: a következő sor már lehet egy tétel mennyisége
    const m = /^[ \t:.]*(?:€|EUR|HUF|Ft)?[ \t]?(-?\d{1,3}(?:(?: |[.,] ?)\d{3})+|-?\d+)([.,]\d{1,2})?(?!\d)/.exec(t.slice(p + c.length, p + c.length + 60));
    if (m) return Number(m[1].replace(/[ .,]/g, '') + (m[2] ? '.' + m[2].slice(1) : ''));
  }
  // 2) Táblázatos számlán a felirat és az érték elválik — ilyenkor a
  //    legnagyobb pénzösszeg a végösszeg.
  const osszegek = penzosszegek_(t);
  return osszegek.length ? Math.max.apply(null, osszegek) : '';
}

/**
 * NAV-os bejövő sorok ↔ Gmailből jött PDF-ek. Visszaadja soronként az
 * Egyeztetés szövegét és (ha a NAV-os sorhoz most találtunk PDF-et) a PDF
 * linkjét.
 */
function egyeztetesEredmeny_(sorok) {
  const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const ado8 = (s) => String(s || '').replace(/\D/g, '').slice(0, 8);
  const gmail = sorok.map((s, i) => ({ s: s, i: i })).filter(x => emailes_(x.s['Forrás']));
  const gmailPdfek = gmail.map(g => g.s['PDF']).filter(Boolean);
  const navSorok = sorok.map((s, i) => ({ s: s, i: i }))
    // a szkennelt (NAV-ban nem szereplő) sorok megtartják a saját megjegyzésüket
    .filter(x => x.s['Irány'] === 'Bejövő' && !emailes_(x.s['Forrás']) && x.s['Forrás'] !== 'Szkennelt');
  const parja = {};   // gmail sor indexe → NAV sor indexe
  const navPar = {};  // NAV sor indexe → gmail sor

  // 1. kör: számlaszám szerint. 2. kör: kiállító adószáma + összeg, de csak
  // olyan e-mailes sorral, amelyiknek nincs számlaszáma — a havonta azonos
  // összegű számlák (pl. könyvelési díj) így nem keveredhetnek össze.
  const parosit = (feltetel) => navSorok.forEach(n => {
    if (n.i in navPar) return;
    const g = gmail.find(g => !(g.i in parja) && n.s['Cég'] === g.s['Cég'] && feltetel(n.s, g.s));
    if (g) { parja[g.i] = n.i; navPar[n.i] = g; }
  });
  parosit((n, g) => norm(n['Számlaszám']) && norm(n['Számlaszám']) === norm(g['Számlaszám']));
  // Szövegfelismerési ráadás a számlaszám végén (pl. „100000000001Teljes”): elég, ha azzal kezdődik.
  parosit((n, g) => norm(n['Számlaszám']).length >= 8 && norm(g['Számlaszám']).indexOf(norm(n['Számlaszám'])) === 0 &&
    !/\d/.test(norm(g['Számlaszám']).slice(norm(n['Számlaszám']).length)));
  parosit((n, g) => !norm(g['Számlaszám']) && ado8(n['Partner adószám']) &&
    ado8(n['Partner adószám']) === ado8(g['Partner adószám']) && Math.abs(Number(n['Bruttó']) - Number(g['Bruttó'])) < 1);

  const ki = sorok.map(s => ({ egyeztetes: s['Egyeztetés'] || '', pdf: '' }));
  navSorok.forEach(n => {
    const pdf = n.s['PDF'];
    // Saját PDF: a számlázz.hu-tól jött; az e-mailes PDF linkjét mi írtuk be.
    const sajatPdf = pdf && pdf !== 'nincs PDF' && gmailPdfek.indexOf(pdf) === -1;
    const g = navPar[n.i];
    if (g) {
      ki[n.i] = { egyeztetes: 'OK – PDF e-mailből', pdf: sajatPdf || pdf === g.s['PDF'] ? '' : g.s['PDF'] };
      ki[g.i] = { egyeztetes: 'OK – NAV-ban megvan', pdf: '' };
    } else {
      // Ha korábban tévesen egy másik számla e-mailes PDF-jét kapta, visszavesszük.
      ki[n.i] = { egyeztetes: sajatPdf ? 'OK' : 'HIÁNYZÓ PDF', pdf: !sajatPdf && pdf && pdf !== 'nincs PDF' ? 'nincs PDF' : '' };
    }
    // A díjbekérő nem számla: az összegét az előleg- vagy végszámla tartalmazza.
    if (n.s['Típus'] === 'D') ki[n.i].egyeztetes = 'díjbekérő – nem számla';
  });
  gmail.forEach(g => {
    if (g.i in parja) return;
    // A számlázz.hu a KEZDO_DATUM óta küldi a NAV-adatokat; a korábbiakhoz nincs mivel összevetni.
    const kelt = String(g.s['Kelt'] instanceof Date ? Utilities.formatDate(g.s['Kelt'], 'Europe/Budapest', 'yyyy-MM-dd') : g.s['Kelt'] || '');
    const korabbi = kelt && kelt < KONFIG.KEZDO_DATUM.replace(/\//g, '-');
    ki[g.i] = { egyeztetes: korabbi ? 'nincs NAV-adat erre az időszakra' : 'NAV-ban nem található (pl. külföldi számla)', pdf: '' };
  });
  return ki;
}

// XML-feldolgozás. Szerkezet a docs.szamlazz.hu szerint: bejövő számla
// <szamlabe>, kimenő <szamla> gyökér; mindkettőben <szallito>, <alap>, <vevo>,
// <tetelek>, <osszegek><totalossz><brutto>, és a base64 PDF a <pdf> elemben.

function kinyer_(xml) {
  const gyoker = gyokerNev_(xml);
  const alap = blokk_(xml, 'alap');
  const total = blokk_(blokk_(xml, 'osszegek'), 'totalossz');
  const szallito = blokk_(xml, 'szallito');
  const vevo = blokk_(xml, 'vevo');
  return {
    irany: gyoker === 'szamlabe' ? 'Bejövő' : gyoker === 'szamla' ? 'Kimenő' : '',
    id: elso_(alap, 'id'),
    szamlaszam: elso_(alap, 'szamlaszam'),
    kelt: datum_(elso_(alap, 'kelt')),
    telj: datum_(elso_(alap, 'telj')),
    // Ha a NAV nem ad határidőt, a számlázz.hu 2099-12-31-et küld helyette.
    fizh: datum_(elso_(alap, 'fizh')).replace('2099-12-31', ''),
    tipus: elso_(alap, 'tipus') + (elso_(alap, 'teszt') === 'true' ? ' (teszt)' : ''),
    // A NAV-ból jött számláknál a <fizmod> üres, csak az egységesített („egyéb”) van meg.
    fizmod: elso_(alap, 'fizmod') || elso_(alap, 'fizmodunified'),
    // A NAV szerint elektronikus számla-e (1) vagy papír (0).
    eszamla: { '1': 'igen', 'true': 'igen', '0': 'nem (papír)', 'false': 'nem (papír)' }[elso_(alap, 'eszamla')] || '',
    deviza: (elso_(alap, 'devizanem') || 'HUF').replace(/^Ft$/i, 'HUF'),
    nav: elso_(alap, 'forras') === '34',   // 34 = a NAV Online Számlából lehívott számla
    szallito: elso_(szallito, 'nev') || 'Ismeretlen',
    szallitoAdoszam: elso_(szallito, 'adoszam'),
    vevo: elso_(vevo, 'nev') || 'Ismeretlen',
    vevoAdoszam: elso_(vevo, 'adoszam'),
    brutto: elso_(total, 'brutto'),
    pdfBase64: elso_(xml, 'pdf').replace(/\s+/g, ''),
  };
}

/** A gyökérelem neve névtér-előtag nélkül (a deklaráció és a megjegyzések után). */
function gyokerNev_(xml) {
  const m = String(xml).replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '')
    .match(/<(?:[\w-]+:)?([\w-]+)[\s>\/]/);
  return m ? m[1] : '';
}

/** Egy összetett elem (pl. <alap>…</alap>) belseje; ha nincs, üres szöveg. */
function blokk_(xml, nev) {
  const m = new RegExp('<((?:[\\w-]+:)?' + nev + ')\\b[^>]*>([\\s\\S]*?)</\\1>').exec(xml || '');
  return m ? m[2] : '';
}

/** Az első, adott nevű levélelem szövege. */
function elso_(xml, nev) {
  const m = new RegExp('<(?:[\\w-]+:)?' + nev + '\\b[^>]*>\\s*([^<]*?)\\s*</').exec(xml || '');
  return m && m[1] ? xmlDecode_(m[1]) : '';
}

function datum_(s) {
  const m = /(\d{4})[-.\/](\d{2})[-.\/](\d{2})/.exec(s || '');
  return m ? m[1] + '-' + m[2] + '-' + m[3] : '';
}

function xmlDecode_(s) {
  // A számlázz.hu az ékezetes betűket gyakran számkóddal küldi (pl. &#233; = é),
  // néha kétszeresen kódolva (&amp;#233;) — ezért az &amp;-ot vesszük előre.
  return String(s).replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
}

function slug_(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'ismeretlen';
}

function fajlnev_(datum, partner, brutto, deviza, szamlaszam) {
  const szam = Number(String(brutto || '').replace(/\s/g, '').replace(',', '.'));
  const osszeg = szam ? String(Math.round(szam)) + (deviza === 'HUF' ? 'Ft' : deviza) : '';
  return [datum, slug_(partner), osszeg, szamlaszam ? slug_(szamlaszam) : ''].filter(Boolean).join('_');
}

// ── Drive / táblázat segédek ──────────────────────────────────────────────

function gyoker_() {
  return DriveApp.getFolderById(KONFIG.SZAMLAK_MAPPA_ID);
}

/** Almappák bejárása, ami hiányzik, azt létrehozza. */
function utvonal_(mappa, nevek) {
  return nevek.reduce((m, nev) => {
    const it = m.getFoldersByName(nev);
    return it.hasNext() ? it.next() : m.createFolder(nev);
  }, mappa);
}

/** A Számlanapló táblázat (ha még nincs, létrehozza a Számlák mappában). */
let tablazatGyorsitotar_ = null;

function tablazat_() {
  if (tablazatGyorsitotar_) return tablazatGyorsitotar_;
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('SHEET_ID');
  let ss;
  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create('Számlanapló');
    DriveApp.getFileById(ss.getId()).moveTo(gyoker_());
    props.setProperty('SHEET_ID', ss.getId());
  }
  tablazatGyorsitotar_ = ss;
  return ss;
}

/** A cégek nevei (a Számlák mappa almappái, a beallitas() menti el). */
function cegNevek_() {
  const cegek = JSON.parse(PropertiesService.getScriptProperties().getProperty('CEGEK') || '{}');
  const nevek = Object.keys(cegek).map(id => cegek[id].nev);
  return nevek.length ? nevek : Object.keys(KONFIG.CEG_JELEK);
}

/** Egy cég munkalapja; ha nincs, létrehozza fejléccel, szűrővel, rejtett technikai oszlopokkal. */
function lap_(cegNev, ss) {
  ss = ss || tablazat_();
  let sheet = ss.getSheetByName(cegNev);
  if (!sheet) {
    sheet = ss.insertSheet(cegNev);
    sheet.getRange(1, 1, 1, OSZLOPOK.length).setValues([OSZLOPOK]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    REJTETT_OSZLOPOK.forEach(o => sheet.hideColumns(OSZLOPOK.indexOf(o) + 1));
  } else {
    // Később bekerült oszlop a helyére (az OSZLOPOK szerinti következő oszlop elé).
    OSZLOPOK.forEach((o, k) => {
      const fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      if (fej.indexOf(o) !== -1) return;
      const kovetkezo = OSZLOPOK.slice(k + 1).map(x => fej.indexOf(x)).find(i => i !== -1);
      let hova = fej.length + 1;
      if (kovetkezo !== undefined) { hova = kovetkezo + 1; sheet.insertColumnBefore(hova); }
      sheet.getRange(1, hova).setValue(o).setFontWeight('bold');
    });
  }
  szuro_(sheet);
  return sheet;
}

/** Az összes cég munkalapja. */
function lapok_() {
  const ss = tablazat_();
  return cegNevek_().map(nev => lap_(nev, ss));
}

/** Szűrő a teljes táblázaton (új soroknál is kiterjeszti). */
function szuro_(sheet) {
  const oszlopok = sheet.getLastColumn();
  const szuro = sheet.getFilter();
  if (szuro && szuro.getRange().getLastRow() >= sheet.getMaxRows() && szuro.getRange().getLastColumn() >= oszlopok) return;
  if (szuro) szuro.remove();
  sheet.getRange(1, 1, sheet.getMaxRows(), oszlopok).createFilter();
}

/** Egy sor beírása a lap fejléce szerinti sorrendben. */
function sorHozzaadasa_(sheet, mezok) {
  const fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  sheet.appendRow(fej.map(o => (mezok[o] === undefined || mezok[o] === null ? '' : mezok[o])));
  szuro_(sheet);
}

/** Melyik lapon, hányadik sorban van ez az azonosító (vagy null). */
function azonKeres_(azon) {
  for (const sheet of lapok_().concat([archiv_()])) {
    const fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const oszlop = fej.indexOf('Azonosító') + 1;
    if (!oszlop || sheet.getLastRow() < 2) continue;
    const talalat = sheet.getRange(2, oszlop, sheet.getLastRow() - 1, 1).createTextFinder(azon).matchEntireCell(true).findNext();
    if (talalat) return { sheet: sheet, sor: talalat.getRow(), iktatoszam: sheet.getRange(talalat.getRow(), fej.indexOf('Iktatószám') + 1).getValue() };
  }
  return null;
}

function md5_(bajtok) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, bajtok)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function veletlen_(hossz) {
  let s = '';
  while (s.length < hossz) s += Utilities.getUuid().replace(/-/g, '');
  return s.slice(0, hossz);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ── Kinézet (minden egyeztetéskor újra alkalmazva) ───────────────────────

/** Ezek az oszlopok a robotnak kellenek, a lapon elrejtjük őket. */
const TECHNIKAI_OSZLOPOK = ['Partner adószám', 'Pénznem', 'E-számla', 'XML', 'Forrás', 'Típus', 'Rögzítve', 'Cég', 'Azonosító', 'Iktatószám'];
const OSZLOP_SZELESSEG = {
  'Irány': 80, 'Kelt': 95, 'Teljesítés': 95, 'Fizetési határidő': 110, 'Partner': 280, 'Partner adószám': 125,
  'Számlaszám': 170, 'Bruttó': 120, 'Fizetési mód': 110, 'Fizetve': 100, 'Kifizetés': 115, 'Egyeztetés': 130, 'Kézzel rendezve': 85, 'Megjegyzés': 220, 'PDF': 110,
};
const SZIN = {
  fej: '#1F2A36', fejSzoveg: '#FFFFFF',
  zold: '#E6F4EA', zoldSzoveg: '#137333',
  narancs: '#FDEBD9', narancsSzoveg: '#B4561C',
  szurke: '#F1F3F4', szurkeSzoveg: '#5F6368',
  piros: '#FCE8E6', pirosSzoveg: '#C5221F',
};

/** Oszlop betűjele (1 → A, 27 → AA). */
function oszlopBetu_(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** Egy cég lapjának kinézete: fejléc, oszlopszélesség, formátumok, színes állapot. */
function formazas_(sheet) {
  try {
    oszlopSorrend_(sheet);
  } catch (err) {
    Logger.log('Oszlopok átrendezése nem sikerült (' + sheet.getName() + '): ' + err);
  }
  const fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const n = fej.length, max = sheet.getMaxRows();
  const o = (nev) => fej.indexOf(nev) + 1;

  sheet.getRange(1, 1, 1, n).setBackground(SZIN.fej).setFontColor(SZIN.fejSzoveg).setFontWeight('bold')
    .setVerticalAlignment('middle').setWrap(true);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);

  fej.forEach((nev, i) => {
    if (TECHNIKAI_OSZLOPOK.indexOf(nev) !== -1) sheet.hideColumns(i + 1);
    else {
      sheet.showColumns(i + 1);
      if (OSZLOP_SZELESSEG[nev]) sheet.setColumnWidth(i + 1, OSZLOP_SZELESSEG[nev]);
    }
  });

  const tartomany = (nev) => sheet.getRange(2, o(nev), max - 1, 1);
  ['Kelt', 'Teljesítés', 'Fizetési határidő'].forEach(m => { if (o(m)) tartomany(m).setNumberFormat('yyyy.mm.dd'); });
  if (o('Bruttó')) tartomany('Bruttó').setNumberFormat('#,##0" Ft"');
  if (o('PDF')) tartomany('PDF').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP).setFontColor('#1A73E8');
  if (o('Egyeztetés')) tartomany('Egyeztetés').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP).setHorizontalAlignment('center');
  if (o('Megjegyzés')) tartomany('Megjegyzés').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP).setFontColor(SZIN.szurkeSzoveg);
  if (o('Fizetve')) tartomany('Fizetve').setNumberFormat('yyyy.mm.dd');
  if (o('Kézzel rendezve')) {
    // Jelölőnégyzet csak a kitöltött sorokba (az üres sorokban zavaró volna).
    const utolso = Math.max(sheet.getLastRow(), 2);
    tartomany('Kézzel rendezve').clearDataValidations();
    sheet.getRange(2, o('Kézzel rendezve'), utolso - 1, 1).insertCheckboxes().setHorizontalAlignment('center');
  }

  // Színes állapot. A szabályok sorrendje számít: cellánként az első illeszkedő színez.
  const szabalyok = [];
  // A „Kézzel rendezve” pipa azonnal kiszürkíti a sor figyelmeztetéseit (a felirat a következő futáskor vált).
  const X = o('Kézzel rendezve') ? oszlopBetu_(o('Kézzel rendezve')) : '';
  const nemKezi = X ? ',$' + X + '2<>TRUE' : '';
  if (X) {
    const szurkek = ['Egyeztetés', 'Kifizetés', 'Fizetési határidő'].filter(m => o(m)).map(tartomany);
    szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(keplet_('=$' + X + '2=TRUE'))
      .setBackground(SZIN.szurke).setFontColor(SZIN.szurkeSzoveg).setBold(false).setRanges(szurkek).build());
  }
  if (o('Fizetési határidő') && o('Fizetve') && o('Irány') && o('Fizetési mód')) {
    // Lejárt, és nincs rá utalás: a határidő piros.
    const D = oszlopBetu_(o('Fizetési határidő')), K = oszlopBetu_(o('Kifizetés') || o('Fizetve'));
    const A = oszlopBetu_(o('Irány')), J = oszlopBetu_(o('Fizetési mód'));
    szabalyok.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied(keplet_('=AND($' + A + '2="Bejövő",ISNUMBER($' + D + '2),$' + D + '2<TODAY(),$' + K + '2="",$' + J + '2="átutalás"' + nemKezi + ')'))
      .setBackground(SZIN.piros).setFontColor(SZIN.pirosSzoveg).setBold(true)
      .setRanges([tartomany('Fizetési határidő')]).build());
  }
  if (o('Kifizetés')) {
    const kf = [tartomany('Kifizetés')];
    szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('kifizetve')
      .setFontColor(SZIN.zoldSzoveg).setRanges(kf).build());
    ['magánból', 'elhatárolt', 'kézzel rendezve', 'beszámítva'].forEach(t => szabalyok.push(SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo(t).setFontColor(SZIN.szurkeSzoveg).setRanges(kf).build()));
    szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenCellNotEmpty()
      .setFontColor(SZIN.narancsSzoveg).setBold(true).setRanges(kf).build());
  }
  if (o('Egyeztetés')) {
    const cel = [tartomany('Egyeztetés')];
    szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('OK')
      .setBackground(SZIN.zold).setFontColor(SZIN.zoldSzoveg).setRanges(cel).build());
    szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('HIÁNYZÓ')
      .setBackground(SZIN.narancs).setFontColor(SZIN.narancsSzoveg).setBold(true).setRanges(cel).build());
    szabalyok.push(SpreadsheetApp.newConditionalFormatRule().whenCellNotEmpty()
      .setBackground(SZIN.szurke).setFontColor(SZIN.szurkeSzoveg).setRanges(cel).build());
  }
  sheet.setConditionalFormatRules(szabalyok);
}

/**
 * Az oszlopokat az OSZLOPOK sorrendjébe teszi (balról jobbra haladva csak
 * balra mozgat). Mindenki név szerint keresi az oszlopot, így ez biztonságos.
 */
function oszlopSorrend_(sheet) {
  let fej = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  let hely = 0;
  OSZLOPOK.forEach(nev => {
    const i = fej.indexOf(nev);
    if (i === -1) return;
    if (i !== hely) {
      sheet.moveColumns(sheet.getRange(1, i + 1), hely + 1);
      fej.splice(hely, 0, fej.splice(i, 1)[0]);
    }
    hely++;
  });
}

/**
 * „Hiányzó PDF-ek” lap: a két cég összes PDF nélküli bizonylata partnerenként,
 * soronként egy „ugrás” linkkel a cég lapján lévő sorhoz. Minden egyeztetéskor újraírja.
 */
/** KONFIG.KEZI_RENDEZETT: a felsorolt számlák „Kézzel rendezve” pipát és megjegyzést kapnak. */
function keziRendezes_(sheet) {
  const lista = KONFIG.KEZI_RENDEZETT || {};
  if (!Object.keys(lista).length || sheet.getLastRow() < 2) return;
  const adat = sheet.getDataRange().getValues();
  const fej = adat[0];
  const iSz = fej.indexOf('Számlaszám'), iK = fej.indexOf('Kézzel rendezve'), iM = fej.indexOf('Megjegyzés');
  if (iK === -1) return;
  adat.slice(1).forEach((r, i) => {
    const megj = lista[String(r[iSz]).trim()];
    if (megj === undefined || kezi_(r[iK])) return;
    sheet.getRange(i + 2, iK + 1).setValue(true);
    if (iM !== -1 && (!r[iM] || /^! /.test(String(r[iM])))) sheet.getRange(i + 2, iM + 1).setValue(megj);
    Logger.log('Kézzel rendezettnek jelölve: ' + sheet.getName() + ' – ' + r[iSz]);
  });
}

/**
 * NAV-ból jött bejövő számla, ahol a NAV nem adja meg a fizetési módot („egyéb”/üres) és a
 * határidőt, de van PDF: a PDF-ből (ingyenes szövegfelismerés, Gemini nélkül) pótoljuk,
 * pl. a „Finanszírozás” fizetési módot és a 2027-es határidőt. Minden PDF-et egyszer nézünk meg.
 */
function navAdatPotlas_(sheet, keret) {
  if (keret.db <= 0 || sheet.getLastRow() < 2) return;
  const props = PropertiesService.getScriptProperties();
  const kesz = JSON.parse(props.getProperty('NAV_POTLAS_KESZ') || '{}');
  const adat = sheet.getDataRange().getValues();
  const fej = adat[0];
  const o = (n) => fej.indexOf(n);
  let valt = false;
  adat.slice(1).forEach((r, i) => {
    if (keret.db <= 0) return;
    const mod = fizetesiModNorm_(r[o('Fizetési mód')]);
    const id = (/\/d\/([^/?]+)/.exec(String(r[o('PDF')] || '')) || [])[1];
    const azon = String(r[o('Azonosító')] || '');
    if (r[o('Irány')] !== 'Bejövő' || emailes_(r[o('Forrás')]) || r[o('Forrás')] === 'Szkennelt' ||
        (mod && mod !== 'egyéb') || r[o('Fizetési határidő')] || !id || !azon || kesz[azon]) return;
    keret.db--;
    kesz[azon] = 1; valt = true;
    try {
      const a = pdfAdatok_(pdfSzoveg_(DriveApp.getFileById(id).getBlob()), KONFIG.SAJAT_ADOSZAMOK);
      const ujMod = fizetesiModNorm_(a.fizmod);
      if (a.fizh) sheet.getRange(i + 2, o('Fizetési határidő') + 1).setValue(a.fizh);
      if (ujMod && ujMod !== 'egyéb') sheet.getRange(i + 2, o('Fizetési mód') + 1).setValue(ujMod);
      if (a.fizh || (ujMod && ujMod !== 'egyéb'))
        Logger.log('PDF-ből pótolva: ' + sheet.getName() + ' – ' + r[o('Számlaszám')] + ' (' + (ujMod || '') + ' ' + (a.fizh || '') + ')');
    } catch (err) {
      Logger.log('A PDF nem olvasható a pótláshoz (' + r[o('Számlaszám')] + '): ' + err);
    }
  });
  if (valt) props.setProperty('NAV_POTLAS_KESZ', JSON.stringify(kesz));
}

/** A saját cég adószáma (első 8 számjegy) a lap neve alapján. */
function cegAdoszama_(cegNev) {
  const jelek = (KONFIG.CEG_JELEK || {})[cegNev] || [];
  return (KONFIG.SAJAT_ADOSZAMOK || []).find(a => jelek.indexOf(a) !== -1) || '';
}

/**
 * Az Elszámolások lap adatai (tiszta függvény). lapok: [{ ceg, sorok: [{oszlopnév: érték}] }].
 * magan: a magánból fizetett céges számlák (a cég ennyivel tartozik a tulajdonosnak);
 * kozott: a két saját cég egymásnak kiállított számlái (a fizető cég lapjáról) és a nyitott egyenleg.
 */
function elszamolasAdatok_(lapok) {
  const rendezett = (s) => ['kifizetve', 'eltérő összeg', 'beszámítva'].indexOf(String(s['Kifizetés'] || '')) !== -1 || kezi_(s['Kézzel rendezve']);
  const hatralek = (s) => String(s['Kifizetés'] || '') === 'részben rendezve' && /^hátralék: ([\d ]+) Ft/.test(String(s['Megjegyzés'] || ''))
    ? Number(/^hátralék: ([\d ]+) Ft/.exec(String(s['Megjegyzés']))[1].replace(/ /g, '')) : Number(s['Bruttó']) || 0;
  const magan = [], kozott = [], maganOssz = {}, nyitott = {};
  lapok.forEach(l => {
    const sajat = cegAdoszama_(l.ceg);
    l.sorok.forEach((s, i) => {
      if (String(s['Kifizetés'] || '') === 'magánból') {
        magan.push({ ceg: l.ceg, i: i, s: s });
        if (!s['Pénznem'] || s['Pénznem'] === 'HUF') maganOssz[l.ceg] = (maganOssz[l.ceg] || 0) + (Number(s['Bruttó']) || 0);
      }
      const masik = lapok.find(m => m.ceg !== l.ceg && cegAdoszama_(m.ceg) && cegAdoszama_(m.ceg) === adoszamKulcs_(s['Partner adószám']));
      if (sajat && masik && s['Irány'] === 'Bejövő' && s['Típus'] !== 'D') {
        const nyitva = !rendezett(s);
        kozott.push({ fizeto: l.ceg, kinek: masik.ceg, i: i, s: s, nyitva: nyitva, hatralek: nyitva ? hatralek(s) : 0 });
        if (nyitva) nyitott[l.ceg + '→' + masik.ceg] = (nyitott[l.ceg + '→' + masik.ceg] || 0) + hatralek(s);
      }
    });
  });
  return { magan: magan, maganOssz: maganOssz, kozott: kozott, nyitott: nyitott };
}

/**
 * A két saját cég egymás közötti elszámolása (tiszta függvény).
 * szamlak: [{ kulcs, fizeto, kinek, szamlaszam, brutto, kelt }] — minden számla egyszer;
 * utalasok: { 'A→B': az A cég által a B-nek utalt összeg }.
 * Irányonként a legrégebbi számlától kezdve előbb az utalások, aztán a beszámítás (a két irány
 * nyitott összegének kisebbike) rendezi a számlákat. Visszaad: { allapot: {kulcs: {allapot, utalva,
 * beszamitva, hatralek}}, beszamitas, nyitott: {irány: összeg} }.
 */
function kozottiElszamolas_(szamlak, utalasok) {
  const iranyok = {};
  szamlak.forEach(s => { (iranyok[s.fizeto + '→' + s.kinek] = iranyok[s.fizeto + '→' + s.kinek] || []).push(s); });
  const nyitottElso = {};
  Object.keys(iranyok).forEach(ir => {
    const ossz = iranyok[ir].reduce((a, s) => a + (Number(s.brutto) || 0), 0);
    nyitottElso[ir] = Math.max(0, ossz - (Number((utalasok || {})[ir]) || 0));
  });
  const ir = Object.keys(nyitottElso);
  const ellen = (x) => { const [a, b] = x.split('→'); return b + '→' + a; };
  const allapot = {}, nyitott = {};
  let beszamitas = 0;
  ir.forEach(x => { beszamitas = Math.max(beszamitas, Math.min(nyitottElso[x], nyitottElso[ellen(x)] || 0)); });
  Object.keys(iranyok).forEach(x => {
    let utalas = Number((utalasok || {})[x]) || 0;
    let besz = Math.min(nyitottElso[x], nyitottElso[ellen(x)] || 0);
    nyitott[x] = 0;
    iranyok[x].slice().sort((p, q) => (String(p.kelt) + p.szamlaszam).localeCompare(String(q.kelt) + q.szamlaszam)).forEach(s => {
      const b = Number(s.brutto) || 0;
      const u = Math.min(utalas, b); utalas -= u;
      const k = Math.min(besz, b - u); besz -= k;
      const h = Math.round(b - u - k);
      nyitott[x] += h;
      allapot[s.kulcs] = { allapot: h < 1 ? (k > 0 ? 'beszámítva' : 'kifizetve') : (u + k > 0 ? 'részben rendezve' : ''),
                           utalva: Math.round(u), beszamitva: Math.round(k), hatralek: h };
    });
  });
  return { allapot: allapot, beszamitas: Math.round(beszamitas), nyitott: nyitott };
}

/**
 * A két saját cég egymásnak kiállított számláinak Kifizetés állapota a beszámítás és a cégek
 * közti utalások szerint (a banki egyeztetés után fut, mindkét cég lapján átírja).
 */
function kozottiElszamolasAlkalmazasa_() {
  const lapok = lapok_();
  if (lapok.length !== 2) return;
  const adatok = lapok.map(sheet => ({ sheet: sheet, ceg: sheet.getName(), ado: cegAdoszama_(sheet.getName()), adat: sheet.getDataRange().getValues() }));
  if (adatok.some(a => !a.ado)) return;
  const szamlak = [], helyek = {};
  adatok.forEach(a => {
    const masik = adatok.find(m => m !== a);
    const o = (n) => a.adat[0].indexOf(n);
    a.adat.slice(1).forEach((r, i) => {
      if (adoszamKulcs_(r[o('Partner adószám')]) !== masik.ado || r[o('Típus')] === 'D') return;
      const kulcs = String(r[o('Számlaszám')] || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!kulcs) return;
      (helyek[kulcs] = helyek[kulcs] || []).push({ a: a, i: i });
      if (r[o('Irány')] === 'Bejövő' && !szamlak.some(s => s.kulcs === kulcs)) {
        szamlak.push({ kulcs: kulcs, fizeto: a.ceg, kinek: masik.ceg, szamlaszam: String(r[o('Számlaszám')]), brutto: Number(r[o('Bruttó')]) || 0,
                       kelt: isoDatum_(r[o('Kelt')]) });
      }
    });
  });
  if (!szamlak.length) return;
  // A cégek közti utalás: a fizető cég bankjából a másik cégnek (a díjsorok nélkül).
  const bank = tablazat_().getSheetByName('Bank');
  const utalasok = {}, utolsoNap = {};
  if (bank && bank.getLastRow() > 1) {
    const b = bank.getDataRange().getValues();
    const bf = (n) => b[0].indexOf(n);
    b.slice(1).forEach(r => {
      const osszeg = Number(r[bf('Összeg')]) || 0;
      const a = adatok.find(x => x.ceg === r[bf('Cég')]);
      if (!a || osszeg >= 0 || r[bf('Kategória')] === 'banki díj') return;
      const masik = adatok.find(m => m !== a);
      const nev = (KONFIG.SAJAT_NEVEK || {})[masik.ado] || masik.ceg;
      if (!partnerEgyezik_(String(r[bf('Partner')] || ''), nev) && !partnerEgyezik_(String(r[bf('Partner')] || ''), masik.ceg)) return;
      const ir = a.ceg + '→' + masik.ceg;
      utalasok[ir] = (utalasok[ir] || 0) + Math.abs(osszeg);
      const nap = isoDatum_(r[bf('Dátum')]);
      if (nap > (utolsoNap[ir] || '')) utolsoNap[ir] = nap;
    });
  }
  const e = kozottiElszamolas_(szamlak, utalasok);
  const ft = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Ft';
  szamlak.forEach(s => {
    const al = e.allapot[s.kulcs];
    const ir = s.fizeto + '→' + s.kinek;
    const jegyzet = !al.allapot ? '' : ['A két cég közti elszámolás:',
      al.utalva ? '• utalással rendezve: ' + ft(al.utalva) : '', al.beszamitva ? '• beszámítva a másik cég számláival szemben: ' + ft(al.beszamitva) : '',
      al.hatralek ? '• hátralék: ' + ft(al.hatralek) : ''].filter(Boolean).join('\n');
    (helyek[s.kulcs] || []).forEach(h => {
      const o = (n) => h.a.adat[0].indexOf(n);
      const r = h.a.adat[h.i + 1];
      const sor = h.i + 2;
      if (o('Kifizetés') !== -1 && String(r[o('Kifizetés')] || '') !== al.allapot) h.a.sheet.getRange(sor, o('Kifizetés') + 1).setValue(al.allapot);
      if (o('Kifizetés') !== -1) h.a.sheet.getRange(sor, o('Kifizetés') + 1).setNote(jegyzet);
      if (o('Fizetve') !== -1) {
        const nap = al.utalva && (al.allapot === 'kifizetve' || al.allapot === 'beszámítva') ? utolsoNap[ir] : '';
        if (isoDatum_(r[o('Fizetve')]) !== (nap || '')) h.a.sheet.getRange(sor, o('Fizetve') + 1).setValue(nap ? new Date(Number(nap.slice(0, 4)), Number(nap.slice(5, 7)) - 1, Number(nap.slice(8, 10))) : '');
      }
      if (o('Megjegyzés') !== -1) {
        const regi = String(r[o('Megjegyzés')] || ''), uj = al.allapot === 'részben rendezve' ? 'hátralék: ' + ft(al.hatralek) : '';
        if ((regi === '' || /^hátralék: /.test(regi)) && regi !== uj) h.a.sheet.getRange(sor, o('Megjegyzés') + 1).setValue(uj);
      }
    });
  });
  if (e.beszamitas) Logger.log('A két cég közti beszámítás: ' + ft(e.beszamitas));
}

/** Elszámolások lap: magánból fizetett számlák és a két cég egymás közötti tartozása. */
function elszamolasokLap_() {
  const ss = tablazat_();
  const lapok = lapok_();
  const forras = lapok.map(sheet => {
    const adat = sheet.getDataRange().getValues();
    return { ceg: sheet.getName(), id: sheet.getSheetId(),
             sorok: adat.slice(1).map(r => { const x = {}; adat[0].forEach((n, k) => { x[n] = r[k]; }); return x; }) };
  });
  const e = elszamolasAdatok_(forras);
  const ugras = (ceg, i) => keplet_('=HYPERLINK("#gid=' + forras.find(f => f.ceg === ceg).id + '&range=A' + (i + 2) + '","ugrás →")');
  const ft = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Ft';

  let lap = ss.getSheetByName('Elszámolások');
  if (!lap) lap = ss.insertSheet('Elszámolások', 2);
  lap.clear();
  lap.getRange(1, 1).setValue('Elszámolások').setFontWeight('bold').setFontSize(14);
  lap.getRange(2, 1).setValue('Magánból fizetett céges számlák és a két cég egymás közötti tartozása. A robot minden futáskor frissíti.')
    .setFontColor(SZIN.szurkeSzoveg);
  const fejlec = (sor, cimek) => lap.getRange(sor, 1, 1, cimek.length).setValues([cimek])
    .setBackground(SZIN.fej).setFontColor(SZIN.fejSzoveg).setFontWeight('bold');
  const alcim = (sor, szoveg) => lap.getRange(sor, 1).setValue(szoveg).setFontWeight('bold').setFontSize(12);

  let sor = 4;
  alcim(sor++, 'Magánból fizetett céges számlák – ennyivel tartozik a cég a tulajdonosnak');
  fejlec(sor++, ['Cég', 'Partner', 'Számlaszám', 'Kelt', 'Bruttó', 'Pénznem', 'Fizetési mód', '']);
  const m = e.magan.sort((a, b) => (a.ceg + isoDatum_(a.s['Kelt'])).localeCompare(b.ceg + isoDatum_(b.s['Kelt']), 'hu'));
  if (m.length) {
    lap.getRange(sor, 1, m.length, 8).setValues(m.map(x => [x.ceg, x.s['Partner'], String(x.s['Számlaszám'] || ''), x.s['Kelt'],
      x.s['Bruttó'], x.s['Pénznem'] || 'HUF', x.s['Fizetési mód'] || '', ugras(x.ceg, x.i)]));
    lap.getRange(sor, 3, m.length, 1).setNumberFormat('@');
    lap.getRange(sor, 4, m.length, 1).setNumberFormat('yyyy.mm.dd');
    lap.getRange(sor, 5, m.length, 1).setNumberFormat('#,##0');
    sor += m.length;
  }
  Object.keys(e.maganOssz).forEach(ceg => {
    lap.getRange(sor++, 1, 1, 2).setValues([['Összesen – ' + ceg, ft(e.maganOssz[ceg]) + ' (forintos tételek)']]).setFontWeight('bold');
  });

  sor += 2;
  alcim(sor++, 'A két cég egymás közt');
  lap.getRange(sor++, 1).setValue('Az egymásnak kiállított számlák beszámítódnak (a kisebb tartozás a nagyobbikból levonódik, ' +
    'a legrégebbi számlától kezdve); a cégek közti utalás is a legrégebbi nyitott számlát rendezi.').setFontColor(SZIN.szurkeSzoveg);
  fejlec(sor++, ['Fizet', 'Kinek', 'Számlaszám', 'Kelt', 'Határidő', 'Bruttó', 'Állapot', 'Hátralék', '']);
  if (e.kozott.length) {
    lap.getRange(sor, 1, e.kozott.length, 9).setValues(e.kozott.map(x => [x.fizeto, x.kinek, String(x.s['Számlaszám'] || ''),
      x.s['Kelt'], x.s['Fizetési határidő'], x.s['Bruttó'], String(x.s['Kifizetés'] || '') || 'nyitott', x.hatralek, ugras(x.fizeto, x.i)]));
    lap.getRange(sor, 3, e.kozott.length, 1).setNumberFormat('@');
    lap.getRange(sor, 4, e.kozott.length, 2).setNumberFormat('yyyy.mm.dd');
    lap.getRange(sor, 6, e.kozott.length, 1).setNumberFormat('#,##0" Ft"');
    lap.getRange(sor, 8, e.kozott.length, 1).setNumberFormat('#,##0" Ft"');
    sor += e.kozott.length;
  }
  const cegek = forras.map(f => f.ceg);
  if (cegek.length === 2) {
    const [a, b] = cegek;
    const ab = e.nyitott[a + '→' + b] || 0, ba = e.nyitott[b + '→' + a] || 0;
    const net = ab - ba;
    lap.getRange(sor++, 1, 1, 2).setValues([['Egyenleg (beszámítás után)',
      net === 0 ? 'nincs tartozás' : (net > 0 ? a + ' tartozik: ' + b + ' felé ' : b + ' tartozik: ' + a + ' felé ') + ft(Math.abs(net))]])
      .setFontWeight('bold');
  }
  [190, 300, 190, 95, 110, 120, 140, 120, 80].forEach((w, i) => lap.setColumnWidth(i + 1, w));
}

function hianyzoPdfLista_() {
  const ss = tablazat_();
  const sorok = [];
  lapok_().forEach(sheet => {
    const adat = sheet.getDataRange().getValues();
    const fej = adat[0];
    const o = (n) => fej.indexOf(n);
    adat.slice(1).forEach((r, i) => {
      if (r[o('Egyeztetés')] !== 'HIÁNYZÓ PDF' || kezi_(r[o('Kézzel rendezve')])) return;
      sorok.push([sheet.getName(), r[o('Partner')], String(r[o('Számlaszám')] || ''), r[o('Kelt')], r[o('Bruttó')],
        o('Megjegyzés') === -1 ? '' : r[o('Megjegyzés')],
        keplet_('=HYPERLINK("#gid=' + sheet.getSheetId() + '&range=A' + (i + 2) + '","ugrás →")')]);
    });
  });
  sorok.sort((a, b) => (a[0] + '|' + a[1] + '|' + isoDatum_(a[3])).localeCompare(b[0] + '|' + b[1] + '|' + isoDatum_(b[3]), 'hu'));

  let lap = ss.getSheetByName('Hiányzó PDF-ek');
  if (!lap) { lap = ss.insertSheet('Hiányzó PDF-ek', 1); }
  lap.clear();
  lap.getRange(1, 1).setValue('Hiányzó PDF-ek – ' + sorok.length + ' bizonylat, amihez el kell kérni a PDF-et')
    .setFontWeight('bold').setFontSize(14);
  lap.getRange(2, 1).setValue('Partnerenként rendezve. Az „ugrás →” a cég lapján lévő sorra visz. A robot minden futáskor frissíti.')
    .setFontColor(SZIN.szurkeSzoveg);
  const fej = ['Cég', 'Partner', 'Számlaszám', 'Kelt', 'Bruttó', 'Megjegyzés', ''];
  lap.getRange(4, 1, 1, fej.length).setValues([fej]).setBackground(SZIN.fej).setFontColor(SZIN.fejSzoveg).setFontWeight('bold');
  if (sorok.length) {
    lap.getRange(5, 1, sorok.length, fej.length).setValues(sorok);
    lap.getRange(5, 4, sorok.length, 1).setNumberFormat('yyyy.mm.dd');
    lap.getRange(5, 5, sorok.length, 1).setNumberFormat('#,##0" Ft"');
    lap.getRange(5, 3, sorok.length, 1).setNumberFormat('@');
  }
  lap.setFrozenRows(4);
  [170, 300, 190, 95, 120, 220, 80].forEach((w, i) => lap.setColumnWidth(i + 1, w));
}

/** A Bank lap kinézete. */
function bankFormazas_() {
  const bank = tablazat_().getSheetByName('Bank');
  if (!bank || bank.getLastColumn() < 1) return;
  const fej = bank.getRange(1, 1, 1, bank.getLastColumn()).getValues()[0];
  const max = bank.getMaxRows();
  const o = (nev) => fej.indexOf(nev) + 1;
  bank.getRange(1, 1, 1, fej.length).setBackground(SZIN.fej).setFontColor(SZIN.fejSzoveg).setFontWeight('bold')
    .setVerticalAlignment('middle');
  bank.setRowHeight(1, 32);
  bank.setFrozenRows(1);
  const szelesseg = { 'Dátum': 95, 'Cég': 150, 'Összeg': 120, 'Banki díj': 90, 'Partner': 240, 'Közlemény': 260,
                      'Kategória': 130, 'Számla': 170, 'Párosítás': 150, 'Megjegyzés': 200 };
  fej.forEach((nev, i) => {
    if (nev === 'Kulcs' || nev === 'Fájl' || nev === 'Banki megnevezés' || nev === 'Partner számlaszáma') bank.hideColumns(i + 1);
    else if (szelesseg[nev]) bank.setColumnWidth(i + 1, szelesseg[nev]);
  });
  if (o('Dátum')) bank.getRange(2, o('Dátum'), max - 1, 1).setNumberFormat('yyyy.mm.dd');
  ['Összeg', 'Banki díj'].forEach(m => { if (o(m)) bank.getRange(2, o(m), max - 1, 1).setNumberFormat('#,##0" Ft";[Red]-#,##0" Ft"'); });
  if (o('Közlemény')) bank.getRange(2, o('Közlemény'), max - 1, 1).setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
}

// ── Heti összefoglaló e-mail (hétfő reggel, az óránkénti futásból) ────────

/**
 * Hétfőn 7 óra után az első teljes futás elküldi a heti összefoglalót (hetente
 * egyszer). A legelső alkalommal azonnal megy egy, hogy lásd, milyen.
 */
function hetiOsszefoglaloHaKell_() {
  const props = PropertiesService.getScriptProperties();
  const most = new Date();
  const nap = Utilities.formatDate(most, 'Europe/Budapest', 'u'), ora = Number(Utilities.formatDate(most, 'Europe/Budapest', 'H'));
  const ma = Utilities.formatDate(most, 'Europe/Budapest', 'yyyy-MM-dd');
  const het = napokkal_(ma, 1 - Number(nap)); // a hét hétfője
  const utolso = props.getProperty('HETI_OSSZEFOGLALO');
  if (utolso === het) return;
  if (utolso && (nap !== '1' || ora < 7)) return;
  const ss = tablazat_();
  const forras = osszesitoForras_(ss);
  const level = hetiOsszefoglaloTartalom_(forras.sorok, forras.cegek, forras.ma, forras.bankIdoszak, ss.getUrl());
  GmailApp.sendEmail(KONFIG.SAJAT_CIMEK[0], level.targy, level.szoveg, { htmlBody: level.html, name: 'Számla-robot' });
  props.setProperty('HETI_OSSZEFOGLALO', het);
  Logger.log('Heti összefoglaló elküldve: ' + level.targy);
}

/** A heti levél tartalma (tiszta függvény, teszthez). */
function hetiOsszefoglaloTartalom_(sorok, cegek, ma, bankIdoszak, url) {
  const a = osszesitoAdatok_(sorok, cegek, ma, bankIdoszak);
  const het = napokkal_(ma, 7), multHet = napokkal_(ma, -7);
  const ft = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Ft';
  const pont = (iso) => String(iso || '').replace(/-/g, '.');
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const lejart = a.lejart; // [fizh, napja, cég, partner, számlaszám, bruttó]
  const esedekes = a.esedekes.filter(e => e[0] <= het); // [fizh, cég, partner, számlaszám, bruttó, fizmód]
  const hianyzo = {}, ellenorizd = [], uj = {};
  cegek.forEach(c => { hianyzo[c] = 0; uj[c] = 0; });
  sorok.forEach(s => {
    const c = s['Cég'];
    if (kezi_(s['Kézzel rendezve'])) return;
    if (s['Egyeztetés'] === 'HIÁNYZÓ PDF') hianyzo[c] = (hianyzo[c] || 0) + 1;
    if (['ellenőrizd', 'eltérő összeg'].indexOf(String(s['Kifizetés'] || '')) !== -1) {
      ellenorizd.push([c, s['Partner'], String(s['Számlaszám'] || ''), s['Bruttó'], s['Kifizetés']]);
    }
    const r = isoDatum_(s['Rögzítve']);
    if (r && r >= multHet) uj[c] = (uj[c] || 0) + 1;
  });
  const bank = cegek.map(c => {
    const b = (bankIdoszak || {})[c];
    const napja = b ? Math.round((Date.parse(ma) - Date.parse(b[1])) / 86400000) : null;
    return { ceg: c, utolso: b ? b[1] : '', napja: napja, regi: napja === null || napja > 4 };
  });

  const hianyzoOssz = cegek.reduce((x, c) => x + hianyzo[c], 0);
  const targy = 'Számla-robot heti összefoglaló – ' + pont(ma) + ': ' +
    [lejart.length ? lejart.length + ' lejárt' : '', esedekes.length ? esedekes.length + ' esedékes' : '',
     hianyzoOssz ? hianyzoOssz + ' hiányzó PDF' : ''].filter(Boolean).join(', ').replace(/^$/, 'minden rendben');

  const szakaszok = [];
  const tabla = (fej, sorokT) => '<table style="border-collapse:collapse;font-size:13px">' +
    '<tr>' + fej.map(h => '<th style="text-align:left;padding:3px 10px 3px 0;border-bottom:1px solid #ccc">' + esc(h) + '</th>').join('') + '</tr>' +
    sorokT.map(r => '<tr>' + r.map(x => '<td style="padding:3px 10px 3px 0">' + esc(x) + '</td>').join('') + '</tr>').join('') + '</table>';
  const szakasz = (cim, html, sima) => szakaszok.push({ cim: cim, html: html, sima: sima });

  szakasz('Lejárt, kifizetetlen (' + lejart.length + ')',
    lejart.length ? tabla(['Határidő', 'Cég', 'Partner', 'Számlaszám', 'Bruttó'], lejart.map(l => [pont(l[0]), l[2], l[3], l[4], ft(l[5])])) : '<p>Nincs.</p>',
    lejart.length ? lejart.map(l => '- ' + pont(l[0]) + ' ' + l[3] + ' ' + l[4] + ' ' + ft(l[5])).join('\n') : 'Nincs.');
  szakasz('A következő 7 napban esedékes (' + esedekes.length + ')',
    esedekes.length ? tabla(['Határidő', 'Cég', 'Partner', 'Számlaszám', 'Bruttó'], esedekes.map(e => [pont(e[0]), e[1], e[2], e[3], ft(e[4])])) : '<p>Nincs.</p>',
    esedekes.length ? esedekes.map(e => '- ' + pont(e[0]) + ' ' + e[2] + ' ' + e[3] + ' ' + ft(e[4])).join('\n') : 'Nincs.');
  szakasz('Hiányzó PDF (' + hianyzoOssz + ')',
    '<p>' + cegek.map(c => esc(c) + ': <b>' + hianyzo[c] + '</b>').join('<br>') + '</p><p>A részletes lista a táblázat „Hiányzó PDF-ek” lapján van.</p>',
    cegek.map(c => c + ': ' + hianyzo[c]).join('\n'));
  szakasz('Ellenőrizendő fizetés (' + ellenorizd.length + ')',
    ellenorizd.length ? tabla(['Cég', 'Partner', 'Számlaszám', 'Bruttó', 'Állapot'], ellenorizd.map(e => [e[0], e[1], e[2], ft(e[3]), e[4]])) +
      '<p>A részletek a táblázatban, a Kifizetés cella buborékjában.</p>' : '<p>Nincs.</p>',
    ellenorizd.length ? ellenorizd.map(e => '- ' + e[1] + ' ' + e[2] + ' ' + ft(e[3]) + ' (' + e[4] + ')').join('\n') : 'Nincs.');
  szakasz('Az elmúlt héten felvett bizonylatok',
    '<p>' + cegek.map(c => esc(c) + ': ' + uj[c]).join('<br>') + '</p>', cegek.map(c => c + ': ' + uj[c]).join('\n'));
  szakasz('Banki adatok',
    '<p>' + bank.map(b => esc(b.ceg) + ': ' + (b.utolso ? 'utolsó tétel ' + pont(b.utolso) + ' (' + b.napja + ' napja)' : 'még nem jött banki adat') +
      (b.regi ? ' <b style="color:#C5221F">– régóta nem jött új, nézd meg a számlázz.hu banki kapcsolatát</b>' : '')).join('<br>') +
      '</p><p style="color:#5F6368">A lejárt lista csak a banki adatok időszakára megbízható.</p>',
    bank.map(b => b.ceg + ': ' + (b.utolso ? pont(b.utolso) + ' (' + b.napja + ' napja)' : 'nincs adat') + (b.regi ? ' – RÉGI' : '')).join('\n'));

  const html = '<div style="font-family:Arial,sans-serif;font-size:14px;color:#202124">' +
    szakaszok.map(x => '<h3 style="margin:18px 0 6px;font-size:15px">' + esc(x.cim) + '</h3>' + x.html).join('') +
    '<p style="margin-top:20px"><a href="' + esc(url) + '">Számlanapló megnyitása</a></p>' +
    '<p style="color:#5F6368;font-size:12px">A „Kézzel rendezve” jelölésű sorok kimaradnak ebből a levélből.</p></div>';
  const szoveg = szakaszok.map(x => x.cim + '\n' + x.sima).join('\n\n') + '\n\nSzámlanapló: ' + url;
  return { targy: targy, html: html, szoveg: szoveg };
}

// ── Képletek a táblázat területi beállítása szerint ──────────────────────

/**
 * Magyar (és más, tizedesvesszős) területi beállításnál a képletekben
 * pontosvessző választja el a paramétereket. Futásonként egyszer kipróbáljuk,
 * melyik működik, és a vesszős képleteket ahhoz igazítjuk.
 */
let kepletSep_ = null;
function keplet_(f) {
  if (kepletSep_ === null) kepletSep_ = kepletElvalaszto_();
  return kepletSep_ === ',' ? f : vesszoCsere_(f);
}

/** A vesszőket pontosvesszőre cseréli, az idézőjeles szövegeken kívül. */
function vesszoCsere_(f) {
  let ki = '', idezet = false;
  for (const ch of String(f)) {
    if (ch === '"') idezet = !idezet;
    ki += !idezet && ch === ',' ? ';' : ch;
  }
  return ki;
}

function kepletElvalaszto_() {
  let cella;
  try {
    const ss = tablazat_();
    let lap = ss.getSheetByName(KIMUTATAS_ADAT);
    if (!lap) { lap = ss.insertSheet(KIMUTATAS_ADAT); lap.hideSheet(); }
    cella = lap.getRange(1, 60);
  } catch (err) {
    return ',';
  }
  const probal = (f) => {
    try { cella.setFormula(f); SpreadsheetApp.flush(); return cella.getValue() === 2; } catch (err) { return false; }
  };
  let sep = ',';
  if (!probal('=COUNTA("a","b")') && probal('=COUNTA("a";"b")')) sep = ';';
  try { cella.clearContent(); } catch (err) { /* nem baj */ }
  Logger.log('Képletek elválasztója: ' + (sep === ';' ? 'pontosvessző' : 'vessző'));
  return sep;
}
