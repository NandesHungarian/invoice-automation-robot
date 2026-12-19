# Architecture and design decisions

This page explains how the robot is put together, in English. The code itself uses Hungarian names;
the glossary at the end maps the main ones.

## Components

```
szamlazz.hu ──push XML──▶ Cloudflare Worker ──POST──▶ Apps Script web app (doPost)
Gmail ───────────────hourly trigger──────────────▶ Apps Script (gmailCsatolmanyokMentese)
Drive "Invoices" folder ─hourly trigger──────────▶ Apps Script (driveFeltoltottekFeldolgozasa_)
                                                      │
                     ┌────────────────────────────────┼─────────────────────────────┐
                     ▼                                ▼                             ▼
     Drive: company/direction/year/month    Google Sheet "invoice log"    Monday summary email
                                             (one tab per company, Bank tab,
                                              Missing PDFs tab, dashboard)
```

### Cloudflare Worker (`worker/index.js`)
szamlazz.hu can push every invoice, every invoice downloaded from the tax authority (NAV) and every bank
transaction to a URL, but it expects a specific XML acknowledgement. Apps Script web apps always answer with a redirect (302),
which szamlazz.hu does not follow. The Worker sits in between: it answers szamlazz.hu
correctly and forwards the payload to Apps Script with a shared token. It returns HTTP 200 only after the
invoice is saved; on any error it returns 5xx, and szamlazz.hu retries for up to 72 hours, so a temporary
failure never loses an invoice. Each company has its own key, so the
robot knows which company an invoice belongs to.

### Apps Script robot (`apps-script/Code.gs`)
Everything else happens here, under the owner's Google account, using Gmail, Drive and Sheets directly.
Two time-driven triggers run it every hour.

### Loader (`apps-script/Betolto.gs`)
The Apps Script editor only contains this small file. `kodFrissitese()` downloads `Code.gs` from GitHub,
stores it in the script cache in chunks and evaluates it. A `git push` therefore deploys the robot, and the
tests in this repository check exactly the code that runs.

### Logical modules inside Code.gs
The robot is one file because the loader pulls a single file from GitHub. Inside, it is grouped like this:

| Module | Main functions |
|---|---|
| Intake | `doPost`, `gmailCsatolmanyokMentese`, `driveFeltoltottekFeldolgozasa_` |
| Reading invoices | `szamlaOlvasas_`, `pdfSzoveg_`, `pdfAdatok_`, `geminiSzamlaAdatok_`, `nemSzamlaIrat_` |
| Photos and scanned batches | `fotoCsoportok_`, `fotoSzamlaMentese_`, `kotegKezelese_`, `pdfSzetvagasa_` |
| Bank confirmations | `bankIgazolas_`, `igazolasOlvasas_`, `bankIgazolasMentese_` |
| Settlements | `maganbolFizetett_`, `kozottiElszamolas_`, `elszamolasokLap_` |
| Storage | `fajlMentese_`, `utvonal_`, `sorHozzaadasa_` |
| Reconciliation | `egyeztetes`, `bankEgyeztetes`, `bankParositas_`, `kifizetesAllapot_` |
| Dashboard and sheet layout | `osszesito`, `kimutatasAdatok_`, `formazas_` |
| Notifications | `hetiOsszefoglaloHaKell_`, `hetiOsszefoglaloTartalom_` |

## Deployment and rollback

**What runs.** The loader always runs the latest `Code.gs` on the branch set in `BETOLTO.AG` (`main`).
Scheduled runs and the web app use a cached copy and check GitHub at most every 10 minutes.
Functions started by hand check GitHub first, so a fix is live immediately.

**What happens if broken code reaches `main`.** Before switching, the loader checks the new code: it must be
long enough, contain the core functions (`doPost`, `egyeztetes`, `bankEgyeztetes`, `gmailCsatolmanyokMentese`)
and compile. If any check fails, it keeps running the last good version and logs why. The last good version is
also saved to Drive, so the robot keeps working even if GitHub is unreachable and the cache has expired.

These checks catch broken files and syntax errors, not logic bugs. Logic is covered by the test suite, which I run
before every push and which GitHub Actions runs on every push in this repository.

**How to roll back.** `git revert <commit>` and push. The robot picks up the reverted code within 10 minutes,
or immediately after running `kodFrissitese()`, which logs the date and message of the commit it loaded.

**Pinning a version.** `BETOLTO.AG` is passed to the GitHub API as a `ref`, so it can also be a tag or a commit SHA.
Setting it to a release tag such as `v1.2` freezes the robot on that version until it is changed back to `main`.

**What I would add next.** A `stable` branch that only moves forward after the tests pass in CI, with the loader
reading from `stable`. Today `main` is used directly, because one person deploys and the tests run before each push.

## Key decisions

**The tax authority's data is the backbone.** Every Hungarian B2B invoice is reported to NAV, and szamlazz.hu
can download them. A row from NAV is certain, while a PDF from an email may be a duplicate, a reminder or a
private bill. So PDFs are attached to NAV rows (by invoice number, then by issuer tax number and total), never
the other way round.

**Free first, AI last.** A PDF is first converted to text with Google Drive's built-in OCR (free), then parsed
with patterns that handle Hungarian invoice layouts: labels and values on separate lines, OCR noise inside
numbers, dates written several ways. Only if the invoice number, date, amount, currency or tax number is missing
or suspicious is the file sent to Gemini with a strict JSON schema. A monthly counter in Script Properties stops
at 50 calls. Electronically generated PDFs and invoices from invoicing software are never sent to Gemini,
because plain parsing reads them exactly.

**Scanned batches are split, not guessed.** A scan longer than 6 pages that contains only images is treated
as a batch. Gemini returns the first and last page of each document, and the answer is only used if the ranges cover
every page exactly once, with no gaps or overlaps. The robot then cuts the PDF with pdf-lib and puts the parts back
into the Drive inbox, where the next hourly run reads them one by one like any uploaded file. pdf-lib is loaded from
this repository and checked against a fixed SHA-256 before it runs. If anything is unclear, the file is set aside and
the owner gets an email.

**Photos of one invoice become one document.** Photos from the same company with the same invoice number, or uploaded
within 15 minutes from the same issuer, are read together in one Gemini call. Gemini also returns the page number on
each photo, so the PDF is built in the right order. If a date looks wrong (missing, or a year that does not fit the
upload), Gemini is asked once more, only about the dates.

**Money between the owners and the companies is tracked, not guessed.** An invoice counts as paid privately only
if there is no transfer for it from the company account while bank data covers its date, and it was paid by card
or cash, or the supplier never appears in the company's bank. Invoices between the two companies are offset in a
pure function (`kozottiElszamolas_`): per direction, oldest first, transfers between the companies are applied
first, then the smaller of the two open totals. It runs on every reconciliation, so new invoices and transfers
are picked up without manual work.

**Never guess on money.** Bank matching runs in two rounds:
1. the invoice number appears in the transfer reference; if it is a proforma number, the advance or final invoice
   issued for that proforma (same partner, same amount, closest date) is used,
2. the amount matches exactly and there is only one candidate invoice in the period.

When several transfers point to the same invoice, they are added up and compared with the total
("paid in several transfers", or "amount differs"). If round 2 finds a match but the reference mentions a different invoice, the result depends on the partner name:
same partner means paid, a different one means "check this". Each status cell gets a note listing the transfers
it is based on and what to verify.

**Idempotent and restartable.** Apps Script stops a run after 6 minutes. Every document gets an ID
(an MD5 of the PDF, or the szamlazz.hu ID), so a file is never added twice. Long loops check a time budget
and leave the rest for the next hourly run, and sheet writes go through `LockService` so overlapping runs cannot
corrupt the log.

**Locale-proof formulas.** With a Hungarian spreadsheet locale, formula arguments are separated by `;`, not `,`.
The robot detects the separator once with a test formula and converts every formula it writes, skipping commas
inside quoted strings. Without this every dashboard formula showed `#ERROR!`.

**Privacy by design.**
- Emails addressed to the owner personally (doctor's bills, private purchases) are recognised and not saved.
- Bank exports with salaries and names never leave the private Drive.
- Tests use synthetic or anonymised data.
- Secrets (tokens, per-company keys, API keys) live in Script Properties or Cloudflare secrets, never in the code.
- The Worker passes its token to Apps Script as a URL parameter. This is a platform limit, not a choice:
  an Apps Script web app cannot read request headers. The token is a long random string that only the Worker
  and the script know.

## Testing

`teszt.mjs`, `teszt-lapok.mjs` and `teszt-betolto.mjs` load `Code.gs` into a Node `vm` sandbox with mocked
`SpreadsheetApp`, `DriveApp`, `GmailApp`, `UrlFetchApp` and so on. Pure functions (parsing, matching, email
content) are tested directly. Sheet formatting and the dashboard are tested against a mock that records
formulas, rules and charts. Run everything with `npm test`.

## Glossary of the main functions

| Hungarian name | What it does |
|---|---|
| `beallitas` | one-time setup: generates the token and per-company keys |
| `idozitoBekapcsolasa` | installs the hourly triggers |
| `doPost` | web app entry point for the Worker |
| `gmailCsatolmanyokMentese` | saves invoice PDFs from Gmail |
| `driveFeltoltottekFeldolgozasa_` | processes PDFs and phone photos dropped into Drive (called by the hourly run) |
| `szamlaOlvasas_` | reads an invoice: OCR first, Gemini if needed |
| `pdfAdatok_` | pattern-based parser for invoice text |
| `nemSzamlaIrat_` | recognises contracts, completion certificates and quotes, which are not saved as invoices |
| `fotoSzamlaMentese_` | reads the photos of one invoice together and joins them into one PDF |
| `kotegKezelese_`, `pdfSzetvagasa_` | splits a scanned batch into one PDF per document |
| `bankIgazolas_` | reads a payment confirmation printed from the netbank |
| `bankKategoria_` | categorises bank items with no invoice: fees, tax, salary, interest, land rent, overdraft, deposit |
| `maganbolFizetett_` | decides whether a company invoice was paid privately (card or cash, no company transfer) |
| `kozottiElszamolas_` | offsets the two companies' invoices against each other and applies transfers between them |
| `elszamolasokLap_` | builds the Settlements tab: privately paid invoices and the balance between the two companies |
| `navAdatPotlas_` | fills in the payment method and due date from the PDF when the tax authority data has none |
| `cegFelismerese_` | decides which company a document belongs to |
| `egyeztetes` | matches NAV rows with PDFs, sets OK / MISSING PDF |
| `bankEgyeztetes`, `bankParositas_` | imports bank transactions and matches them to invoices |
| `kifizetesAllapot_` | payment status and the explanatory cell note |
| `osszesito` | builds the one-page finance dashboard |
| `hetiOsszefoglaloHaKell_` | sends the Monday email |
| `keplet_` | converts formulas to the spreadsheet's locale |
| `kodFrissitese` (loader) | pulls the latest code from GitHub |

Common words: *számla* invoice, *bejövő / kimenő* incoming / outgoing, *cég* company, *partner* partner,
*bruttó* gross total, *fizetési határidő* due date, *kifizetve* paid, *egyeztetés* reconciliation,
*hiányzó* missing, *ellenőrizd* check this, *kézzel rendezve* settled manually.
