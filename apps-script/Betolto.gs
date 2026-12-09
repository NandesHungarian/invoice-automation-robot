/**
 * ENGLISH SUMMARY
 * Loader. The only file pasted into the Apps Script editor. kodFrissitese() ("update code")
 * downloads Code.gs from GitHub, caches it and evaluates it, so a git push deploys the robot
 * without copy-pasting. The GitHub token lives in Script Properties, never in the code.
 */
/**
 * Számla-robot – betöltő.
 *
 * Ez a fájl kerül az Apps Script-projektbe (a régi kód helyére). A robot
 * tényleges kódja (apps-script/Code.gs) a GitHubon van: a betöltő legfeljebb
 * 10 percenként megnézi, van-e újabb, és azzal fut. Az utolsó jó változatot a
 * Drive-on is megőrzi („szamla-robot-kod.js”), így ha a GitHub épp nem érhető
 * el, az előzővel fut tovább. Hibás (be nem töltődő) kódra nem vált át.
 *
 * Ezt a fájlt csak akkor kell újra bemásolni, ha a robotba új, kézzel
 * futtatható függvény kerül. Kell hozzá: Szkripttulajdonságok → GITHUB_TOKEN
 * (csak olvasási jog, csak ehhez a tárolóhoz).
 */

const BETOLTO = {
  REPO: 'YOUR_GITHUB_USER/YOUR_REPO',
  AG: 'main',
  UTVONAL: 'apps-script/Code.gs',
  ELLENORZES_PERC: 10,
  DARAB: 40000,         // a gyorsítótár egy értéke legfeljebb 100 KB
  DRIVE_NEV: 'szamla-robot-kod.js',
};

// ── A robot függvényei (a futtatás, az időzítők és a webalkalmazás ezeket hívja) ──
// A webalkalmazás (doGet/doPost) és az óránkénti Gmail-mentés a gyorsítótárból
// fut (10 percenként néz rá a GitHubra); a kézzel futtatott függvények mindig
// előbb megnézik, van-e újabb kód, így egy friss javítás azonnal érvényes.

function beallitas() { return robot_('friss').beallitas(); }
function idozitoBekapcsolasa() { return robot_('friss').idozitoBekapcsolasa(); }
function doGet(e) { return robot_().doGet(e); }
function doPost(e) { return robot_().doPost(e); }
function gmailCsatolmanyokMentese() { return robot_().gmailCsatolmanyokMentese(); }
function regiSorokJavitasa() { return robot_('friss').regiSorokJavitasa(); }
function gmailSorokUjraolvasasa() { return robot_('friss').gmailSorokUjraolvasasa(); }
function egyeztetes() { return robot_('friss').egyeztetes(); }
function beolvasottFeldolgozasa() { return robot_('friss').beolvasottFeldolgozasa(); }
function helyreallitas() { return robot_('friss').helyreallitas(); }
function bankEgyeztetes() { return robot_('friss').bankEgyeztetes(); }
function osszesito() { return robot_('friss').osszesito(); }
function partnerNevekEgysegesitese() { return robot_('friss').partnerNevekEgysegesitese(); }

/** Azonnal letölti a legújabb kódot a GitHubról (különben 10 percen belül magától). */
function kodFrissitese() {
  const props = PropertiesService.getScriptProperties();
  const commit = githubLetoltes_(props.getProperty('GITHUB_TOKEN'),
    '/commits?sha=' + BETOLTO.AG + '&path=' + encodeURIComponent(BETOLTO.UTVONAL) + '&per_page=1', true)[0] || {};
  robot_(true);
  const c = commit.commit || {};
  Logger.log('Kész: a robot a GitHub legfrissebb kódjával fut (' + ((c.committer || {}).date || '') + ' – ' +
    String(c.message || '').split('\n')[0] + ').');
}

// ── Betöltés ──

let ROBOT_ = null;

/**
 * mod: üres = gyorsítótárból (10 percenként néz rá a GitHubra);
 * 'friss' = most nézi meg, de hiba esetén a régivel fut; true = most, és hibát jelez.
 */
function robot_(mod) {
  if (!ROBOT_ || mod) ROBOT_ = kodFuttatasa_(kodBetoltese_(mod));
  return ROBOT_;
}

/** A kódot egy függvénytörzsben futtatja; a nyilvános (aláhúzás nélküli) függvényeit adja vissza. */
function kodFuttatasa_(kod) {
  const nevek = [];
  const re = /^function ([A-Za-z]\w*)\s*\(/gm;
  let m;
  while ((m = re.exec(kod))) if (!/_$/.test(m[1])) nevek.push(m[1]);
  return new Function(kod + '\n;return {' + nevek.map(n => n + ': ' + n).join(', ') + '};')();
}

function kodBetoltese_(mod) {
  const kotelezo = mod === true;
  const cache = CacheService.getScriptCache();
  const props = PropertiesService.getScriptProperties();
  let kod = gyorsitotarOlvas_(cache);
  if (kod && !mod && cache.get('KOD_ELLENORIZVE')) return kod;
  try {
    const uj = githubLetoltes_(props.getProperty('GITHUB_TOKEN'), '/contents/' + BETOLTO.UTVONAL + '?ref=' + BETOLTO.AG, false);
    const hiba = kodEllenorzes_(uj);
    if (hiba) throw new Error('a GitHubon lévő kód nem tölthető be (' + hiba + ')');
    if (uj !== kod) gyorsitotarIr_(cache, uj);
    kod = uj;
    driveMentes_(props, kod);
  } catch (err) {
    if (kotelezo) throw err;
    Logger.log('Frissítés a GitHubról nem sikerült, az utolsó jó kóddal fut: ' + err);
    if (!kod) {
      kod = driveOlvas_(props);
      if (!kod) throw new Error('Nincs betölthető robot-kód: ' + err);
      gyorsitotarIr_(cache, kod);
    }
  }
  cache.put('KOD_ELLENORIZVE', '1', BETOLTO.ELLENORZES_PERC * 60);
  return kod;
}

/** Üres szöveg, ha a kód épnek tűnik és lefordul; különben a hiba oka. */
function kodEllenorzes_(kod) {
  if (typeof kod !== 'string' || kod.length < 20000) return 'túl rövid';
  for (const kell of ['function doPost', 'function egyeztetes', 'function bankEgyeztetes', 'function gmailCsatolmanyokMentese']) {
    if (kod.indexOf(kell) === -1) return 'hiányzik: ' + kell;
  }
  try { new Function(kod); } catch (err) { return 'szintaktikai hiba: ' + err.message; }
  return '';
}

function githubLetoltes_(token, utvonal, json) {
  if (!token) throw new Error('Hiányzik a GITHUB_TOKEN (Projektbeállítások → Szkripttulajdonságok).');
  const v = UrlFetchApp.fetch('https://api.github.com/repos/' + BETOLTO.REPO + utvonal, {
    headers: { Authorization: 'Bearer ' + token, Accept: json ? 'application/vnd.github+json' : 'application/vnd.github.raw' },
    muteHttpExceptions: true,
  });
  const kod = v.getResponseCode();
  if (kod === 401) throw new Error('a GITHUB_TOKEN érvénytelen vagy lejárt — készíts újat');
  if (kod === 403 || kod === 404) throw new Error('a GITHUB_TOKEN nem fér hozzá a tárolóhoz (HTTP ' + kod + ')');
  if (kod !== 200) throw new Error('GitHub HTTP ' + kod);
  return json ? JSON.parse(v.getContentText()) : v.getContentText();
}

function gyorsitotarOlvas_(cache) {
  const db = Number(cache.get('KOD_DB') || 0);
  if (!db) return '';
  const kulcsok = Array.from({ length: db }, (x, i) => 'KOD_' + i);
  const r = cache.getAll(kulcsok);
  if (kulcsok.some(k => typeof r[k] !== 'string')) return '';
  return kulcsok.map(k => r[k]).join('');
}

function gyorsitotarIr_(cache, kod) {
  const ertekek = {};
  let db = 0;
  for (let i = 0; i < kod.length; i += BETOLTO.DARAB) ertekek['KOD_' + db++] = kod.slice(i, i + BETOLTO.DARAB);
  ertekek.KOD_DB = String(db);
  cache.putAll(ertekek, 21600);   // 6 óra (a legtöbb, amit a gyorsítótár enged)
}

function driveMentes_(props, kod) {
  const lenyomat = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, kod, Utilities.Charset.UTF_8));
  if (props.getProperty('KOD_LENYOMAT') === lenyomat) return;
  try {
    const id = props.getProperty('KOD_FAJL');
    let fajl = null;
    try { fajl = id ? DriveApp.getFileById(id) : null; } catch (e) { fajl = null; }
    if (fajl && !fajl.isTrashed()) fajl.setContent(kod);
    else props.setProperty('KOD_FAJL', DriveApp.createFile(BETOLTO.DRIVE_NEV, kod, 'text/plain').getId());
    props.setProperty('KOD_LENYOMAT', lenyomat);
  } catch (err) {
    Logger.log('A kód Drive-os másolata nem frissült: ' + err);
  }
}

function driveOlvas_(props) {
  try {
    const id = props.getProperty('KOD_FAJL');
    return id ? DriveApp.getFileById(id).getBlob().getDataAsString('UTF-8') : '';
  } catch (err) {
    return '';
  }
}
