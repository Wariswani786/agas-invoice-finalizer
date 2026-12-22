# AGAS Invoice Finaliser

Live dashboard that watches every sales invoice in **ShipOut Amaz**, **Shipout eBay** and **Ship walmart** in Priority, tracks the packages, runs the finalisation SOP checks, and lets you finalise with one click. Everything is stored in **Turso**.

## What it does

Every 30 minutes (and on start-up) it:

1. Pulls all invoices in the three Shipout statuses from Priority and stores them.
2. Checks every invoice **one by one**: UPS and FedEx through their tracking APIs, through a rate limiter (one call at a time, at most `UPS_PER_MINUTE` / `FEDEX_PER_MINUTE`, backs off automatically on a 429). Packages already confirmed moving are not asked again.
3. Runs the SOP checks:
   - **A. Carrier has the package**: any real carrier scan (picked up, origin scan, in transit, delivered). "Label Created" alone fails. `MOVE_RULE=origin` makes it strict: scanned outside Philadelphia.
   - **B. Quantity = Balance to Ship** (`CQUANT`) on every line.
   - **C. Memo remarks**: nothing after "Thank you… your business is always appreciated".
   - **D. Checking box** cleared on eBay/Walmart right before finalising.
4. Sorts invoices into queues: Ready, USPS to check, Memo, Waiting for carrier, Not tracking → Arooj, Qty mismatch → Alfia & Gloria, Fix in Priority → Kavi Shiekh. Plus *All shipments*, *Finalised* (with the new IN number, who and when) and *Activity log*.

**USPS** has no API here: USPS rows are highlighted, with a direct usps.com link for the tracking number, a **Moving · Finalise** button and a **Not yet** button.

**Finalising never happens on its own.** The 30-minute cycle only checks. An invoice is finalised only when a signed-in person clicks Finalise and confirms a dialog that lists every invoice by number; the server refuses any finalise request that does not name each invoice as confirmed. It re-reads the invoice in Priority, re-runs every check, then through the Priority Web SDK unticks Checking (eBay/Walmart), presses *Finalize Invoice/Memo-Agas* (`FIR_CLOSEANINVOICE`), and confirms in Priority that it is final, recording the new invoice number (e.g. T219912 → IN264043816). `DRY_RUN=true` goes through every step without finalising.

## Run locally

```
npm install
copy .env.example .env   # fill it in
npm run mock             # demo data at http://localhost:4100
npm start
```

## Deploy (Render)

`render.yaml` describes the service. Set the secret values (Turso, Priority, UPS, FedEx, `DASHBOARD_USERS`) in the Render dashboard. On the free plan Render sleeps the service after 15 idle minutes; it runs a full check when it wakes and every 30 minutes while awake. Data is in Turso, so nothing is lost.

## Tests

`npm test`
