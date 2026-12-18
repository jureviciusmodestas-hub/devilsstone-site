# Devil's Stone premium-shop backend (Firebase Cloud Functions)

This is NOT part of the static site that GitHub Pages serves — it's the
PayPal/redeem-code backend, deployed separately to Firebase (project
`devil-s-stone`, region `europe-west1`), as Cloud Functions v2 / Cloud Run
services: `paypalWebhook`, `reconcilePayments` (scheduled, every 15 min),
`reconcileNow` (same logic, on-demand HTTP trigger), `getCode`,
`getCodeByEmail`, `redeemCode`.

It is kept in this repo **purely as a reference/history copy** so the source
isn't only scattered across ad-hoc Cloud Shell folders and zip files
(`devilsstone-functions`, `fix2.zip`...`fix11.zip`, etc. — found 2026-12-18,
evidence that this exact problem — a session losing track of where the
backend lives — has happened at least ~10 times before).

Deploying a change here does **not** redeploy it — that still has to be done
by hand (Cloud Shell, `firebase deploy --only functions`, from a folder with
this file plus a `firebase.json`/`.firebaserc` pointing at project
`devil-s-stone`). After deploying from Cloud Shell, copy the final
`functions/index.js` back here and commit, so this copy never goes stale
again.

See `claude/zinomos-klaidos-ir-sprendimai.md` (claude.ai Project "RPG") for
the known-bug history on this backend, including the 2026-12-18 race
condition fix applied in this file (the `reconciled/<txnId>` transaction
claim in `runReconciliation`).
