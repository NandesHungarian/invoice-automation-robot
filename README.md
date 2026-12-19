# Invoice Automation Robot

[![tests](https://github.com/NandesHungarian/invoice-automation-robot/actions/workflows/test.yml/badge.svg)](https://github.com/NandesHungarian/invoice-automation-robot/actions/workflows/test.yml)

A robot that keeps track of every invoice and bank payment for two family-run farming companies in Hungary.
It collects every invoice and bank transaction into one Google Sheet, matches payments to invoices,
and tells the owners what is overdue, what is due this week and which documents are missing.

It runs on free tiers (Google Apps Script, Cloudflare Workers, GitHub). I designed and built it end to end,
using Claude as an AI pair programmer.

<p align="center">
  <img src="docs/flow.svg" alt="Animated diagram: invoices flow from szamlazz.hu, Gmail and scanned paper through a Cloudflare Worker and a Google Apps Script robot into Drive folders, an invoice log, a dashboard and a weekly email" width="100%">
</p>

---

## The problem

- **Four channels, no single view.** Invoices arrived through the invoicing service (szamlazz.hu), as PDF
  attachments in Gmail, on paper, and payments sat in the bank. Each lived in a different place and format.
- **Manual work, twice.** Download, rename, file into folders, check against the bank. Separately for each company.
- **Late discovery.** An unpaid invoice was only noticed when the supplier sent a payment reminder.

## The goal: one sheet that stays up to date by itself

I set three rules for the project:

1. **Minimal manual work.** The robot collects, files and matches. A person only decides where the machine is unsure.
2. **Free or cheap.** Use services the companies already have. Paid AI only as a last resort, with a hard monthly cap.
3. **No guessing.** If a match is not certain, the robot does not decide. It marks the row "check this" and explains why.
   A wrong match is worse than a missing one.

## How it works

### 1. Invoices arrive by three routes and end up in one place

| Source | How it gets in | What happens |
|---|---|---|
| **szamlazz.hu** | Pushes XML instantly. A Cloudflare Worker receives and acknowledges it. | PDF + XML saved, one row in the log. Includes every invoice reported to the tax authority (NAV), so nothing is missed. |
| **Gmail** | Checked every hour. | PDF attachments are read with Google's free OCR. Only if a key field is missing does Gemini get the document. The robot works out which company it belongs to, who issued it, the amount and the due date. Private invoices are skipped, and so are contracts, completion certificates, quotes, bank statements and grant applications that come with an invoice email. |
| **Paper & phone photos** | Scanned PDFs or photos, by email or dropped into a Drive folder. | Photos are read by Gemini. If an invoice has several pages, the photos are joined into one PDF in page order, even if they were taken back to front. If several documents were scanned into one file (for example proformas, an invoice and bank confirmations from the accountant), Gemini tells where each one starts and the robot cuts the PDF into separate files. |

Everything is filed into Drive as `company / incoming or outgoing / year / month` and gets a row in the invoice log.

### 2. Matching: every official invoice gets its PDF

The tax authority's data says which invoices exist. Emails and scans provide the PDFs. The robot pairs them:

1. by invoice number,
2. if there is none, by the issuer's tax number and the total amount.

The status is kept simple: **OK** if the PDF is there, **MISSING PDF** if not. Missing ones are listed on a
separate tab, grouped by supplier, with a link that jumps to the row. A "settled manually" checkbox closes a row
and removes it from every to-do list.

### 3. Bank: payments are matched to invoices

Bank transactions come in through szamlazz.hu's bank feed (or an uploaded statement export).
Payment confirmations printed from the netbank and sent by email are recognised too: they go to the bank tab, not the invoice list.

- **Matched to an invoice** if the invoice number appears in the transfer reference, or if the amount matches exactly
  and the partner is the same.
- **Paid on a proforma?** If the reference has a proforma number, the payment is matched to the advance or final
  invoice issued for it later (same partner, same amount).
- **Paid in parts, or a little off?** Several transfers that add up to the invoice count as paid. A small difference
  (at most 1% and 2,000 Ft, typical for leasing instalments) from the same partner also counts as paid, and the row
  gets a "!" note with the difference.
- **Paid by card?** A card payment with the exact amount within a few days of the invoice is accepted, even though
  the bank text only shows the masked card number.
- **Bought on credit?** Seed bought with supplier financing is a cost when the invoice arrives, and it is shown as a
  deferred payment until the due date. When the financing is paid back, the payment settles those invoices, so the
  cost is not counted twice.
- **Not spending at all.** Overdraft drawdowns and repayments and term deposits are moved out of income and spending.
  Interest and land rent get their own lines.
- **Not sure?** The row is marked "check this", and a cell note explains what the robot saw in the bank and what to verify.
- **No invoice expected?** Bank fees, taxes, salaries and loan repayments are categorised automatically.

### 4. Settlements: private money and the two companies

- **Paid privately.** If a company invoice has no transfer from the company account and it was paid by card or cash
  (or the supplier never appears in the company's bank), it is marked as paid privately. A separate tab lists these
  per company, so it is clear how much the company owes the owners.
- **The two companies invoice each other.** Their invoices are offset against each other: the smaller debt is
  deducted from the larger one, oldest invoice first, and any transfer between the two companies settles the oldest
  open invoice. The same tab shows the balance after offsetting, and it updates when new invoices or transfers arrive.

### 5. Overview: the robot tells you what to do

- **One-page finance dashboard** with a company selector: income, spending, open balance, overdue items,
  a list of what to pay. Farming income is seasonal, so income and spending are shown cumulatively from
  the start of the year rather than month by month.
- **Missing PDFs tab** across both companies.
- **Monday email:** overdue, due this week, missing documents, and a warning if no bank data has arrived for days.

<p align="center">
  <img src="docs/dashboard.png" alt="The one-page finance dashboard: six tiles, a cumulative income and spending chart, top suppliers, the list of invoices to pay and a spending breakdown by category. Amounts and partner names are blurred." width="100%">
  <br><sub>The finance dashboard (in Hungarian, as the owners use it). Amounts and partner names are blurred.</sub>
</p>

<p align="center">
  <img src="docs/missing-pdfs.png" alt="The Missing PDFs tab: invoices the tax authority knows about but whose PDF has not arrived yet, with a link to each row." width="80%">
  <br><sub>Missing PDFs: invoices the tax authority knows about, but whose PDF has not arrived yet.</sub>
</p>

<p align="center">
  <img src="docs/invoice-log.png" alt="The invoice log for one company. Partner names, amounts and invoice numbers are blurred. Statuses are colour-coded and a note explains an uncertain bank match." width="100%">
  <br><sub>The invoice log (column headers in Hungarian). Names, amounts and invoice numbers are replaced with fake text and blurred.</sub>
</p>

## Results after one month

| Metric | Outcome |
|---|---|
| Documents processed | 106 |
| Bank transactions | 257 |
| Matched to invoices | 61 |
| Missing PDFs identified | 34 |
| Manual data entry | 0 |

Nobody types anything in. People only decide the cases the robot flags for review.

## Where AI is used, and where it is not

- **Claude as a development partner.** I decided what the robot should do and how: the workflow, what counts
  as a match, what gets flagged and what the owners need to see. I checked every change against our real invoices
  and bank statements. Claude was my pair programmer for the code. Bugs found in real data were turned into tests,
  which is why the repository has around 400 assertions.
- **Gemini only for hard documents.** Most PDFs are read correctly by plain OCR plus pattern matching.
  Gemini is called only when the invoice number, date or amount cannot be found, using the cheapest model,
  and the code stops at 50 calls a month so cost cannot run away.

## Tech stack and cost

| Part | Role | Cost |
|---|---|---|
| Google Apps Script, Drive, Gmail, Sheets | the robot, storage, the log and dashboard | free |
| Cloudflare Worker | receives pushes from szamlazz.hu | free tier |
| GitHub | source of truth for the code; the robot loads itself from here | free |
| Gemini API | fallback reader for scanned or photographed invoices, max 50 calls/month | free tier |
| szamlazz.hu | invoicing service and bank feed | existing subscription |
| pdf-lib | splits scanned batches into documents | free (MIT) |

## What I learned

1. **Use the official record as the backbone.** What is in the tax authority's system is certain. PDFs are attached to it, not the other way round.
2. **Fit the process to real habits.** People scan several documents into one file and photograph invoices page by page, in any order. At first the robot set such files aside and sent an email. Now it splits the scans and joins the photos itself.
3. **Privacy first.** Private invoices are never saved, and bank data never goes anywhere public. This public copy has every company identifier replaced.

## Repository layout

```
apps-script/
  Code.gs           the robot (~4,000 lines)
  pdf-lib.min.js    pdf-lib 1.17.1 (MIT), used to split scanned batches; loaded with a checksum
  Betolto.gs        loader: pulls Code.gs from GitHub so a push deploys it
  appsscript.json   Apps Script manifest (scopes, time zone)
worker/
  index.js          Cloudflare Worker that receives szamlazz.hu pushes
teszt.mjs           unit tests: parsing, matching, bank import, emails
teszt-lapok.mjs     tests for the sheet formatting and dashboard (mocked Sheets API)
teszt-betolto.mjs   tests for the loader
docs/
  ARCHITECTURE.md   design decisions and an English map of the code
```

The code uses Hungarian names and comments because it was written for Hungarian users and accountants.
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains the main parts in English.

## Deployment and rollback

The Apps Script project only holds the small loader (`Betolto.gs`). It runs the latest `Code.gs` from the `main`
branch: it checks GitHub at most every 10 minutes, and manually started functions check right away.
Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#deployment-and-rollback).

## Running the tests

No dependencies, just Node.js 20 or newer:

```bash
npm test
```

The tests load `Code.gs` into a sandbox with mocked Google services, so they run anywhere, including GitHub Actions.

## About this copy

This is a cleaned public copy of a private, working project. Company names, tax numbers, email addresses,
bank account numbers and Drive IDs are replaced with placeholders, in the tests as well. No real invoice
or bank data is included.
