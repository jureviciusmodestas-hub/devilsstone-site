/**
 * Devil's Stone / Velnio Akmuo — Premium shop backend (PayPal version).
 *
 * Flow:
 *  1. Player clicks "Buy" in-game -> opens a PayPal Payment Link (created by you
 *     in the PayPal dashboard, no code needed for that part).
 *  2. PayPal calls paypalWebhook (server-to-server) once payment is captured.
 *     That function figures out which item was bought (by matching the item
 *     name/description from the order against ITEM_MATCH below), generates a
 *     one-time redeem code, and stores it in the Realtime Database, keyed by
 *     the PayPal order id.
 *  3. In the Payment Link's "Automatinio grąžinimo URL" (auto-redirect) field,
 *     set: https://devilsstone.com/redeem.html
 *     PayPal appends ?token=<ORDER_ID> to that URL automatically on return.
 *  4. redeem.html reads that token and calls getCode with it to show the
 *     buyer their code on screen (polling a few times, since the webhook can
 *     land a second or two after the redirect).
 *  5. The player pastes that code into the in-game "💎 Premium Shop" panel,
 *     which calls redeemCode. The code is marked used and the item is
 *     unlocked client-side (stored in that character's save).
 *
 * Deploy (from the functions/ folder):
 *   npm install
 *   firebase deploy --only functions
 *
 * Before deploying, set your PayPal secrets:
 *   firebase functions:secrets:set PAYPAL_CLIENT_ID
 *   firebase functions:secrets:set PAYPAL_CLIENT_SECRET
 *   firebase functions:secrets:set PAYPAL_WEBHOOK_ID
 * (get these from developer.paypal.com -> Apps & Credentials for the Client
 *  ID/Secret, and from your webhook's own page for the Webhook ID — see the
 *  setup notes you were given alongside this file.)
 *
 * If you still have old Stripe secrets set, you can remove them with:
 *   firebase functions:secrets:destroy STRIPE_SECRET_KEY
 *   firebase functions:secrets:destroy STRIPE_WEBHOOK_SECRET
 */
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

admin.initializeApp({
  databaseURL: "https://devil-s-stone-default-rtdb.europe-west1.firebasedatabase.app",
});
const db = admin.database();

const PAYPAL_CLIENT_ID = defineSecret("PAYPAL_CLIENT_ID");
const PAYPAL_CLIENT_SECRET = defineSecret("PAYPAL_CLIENT_SECRET");
const PAYPAL_WEBHOOK_ID = defineSecret("PAYPAL_WEBHOOK_ID");

// Set to false once you've tested with a real PayPal webhook and it works —
// while true, this uses PayPal's sandbox API host.
const SANDBOX = false;
const PAYPAL_API = SANDBOX ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";

// ---- EDIT THIS: map a keyword found in the purchased item's name/description
// (as you typed it when creating the Payment Link) to the in-game item id.
// Matching is case-insensitive "contains" — keep each keyword specific enough
// that it can't match more than one of your items.
const ITEM_MATCH = [
  { kw: "perkūno", itemId: "mount_perkuno" },
  { kw: "perkuno", itemId: "mount_perkuno" },
  { kw: "thunder horse", itemId: "mount_perkuno" },
  { kw: "vilk", itemId: "mount_wolf" },
  { kw: "wolf", itemId: "mount_wolf" },
  { kw: "auksinis riteris", itemId: "skin_auksinis" },
  { kw: "golden knight", itemId: "skin_auksinis" },
  // skin_sesio (Shadow Mage) removed — it never had a real PayPal Payment
  // Link, so it was never actually purchasable, and was pulled from the
  // in-game shop too.
  { kw: "vėžlys", itemId: "pet_turtle" },
  { kw: "vezlys", itemId: "pet_turtle" },
  { kw: "turtle", itemId: "pet_turtle" },
  // zn_access (Raktas į Užmaršties žemes / Key to the Lands of Oblivion, €2) —
  // was missing entirely, so every real purchase of this item verified fine
  // but silently failed to match and never got a code generated.
  { kw: "užmarš", itemId: "zn_access" },
  { kw: "uzmars", itemId: "zn_access" },
  { kw: "oblivion", itemId: "zn_access" },
  { kw: "zn_access", itemId: "zn_access" },
  // gd_access (Raktas į Dievų zoną / Key to the Realm of the Gods, €2.99)
  { kw: "dievų zon", itemId: "gd_access" },
  { kw: "dievu zon", itemId: "gd_access" },
  { kw: "realm of the gods", itemId: "gd_access" },
  { kw: "gd_access", itemId: "gd_access" },
  // hat_santa (Kalėdinė kepurė / Santa Hat, €2.50)
  { kw: "kalėdinė kepur", itemId: "hat_santa" },
  { kw: "kaledine kepur", itemId: "hat_santa" },
  { kw: "santa hat", itemId: "hat_santa" },
  { kw: "hat_santa", itemId: "hat_santa" },
  // nz_access (Raktas į Anapus Dievų / Key to Beyond the Gods, €5.99)
  { kw: "anapus", itemId: "nz_access" },
  { kw: "beyond the gods", itemId: "nz_access" },
  { kw: "nz_access", itemId: "nz_access" },
];

function matchItemId(text) {
  const t = String(text || "").toLowerCase();
  for (const m of ITEM_MATCH) {
    if (t.includes(m.kw.toLowerCase())) return m.itemId;
  }
  return null;
}

// Fallback for when the keyword match finds nothing (e.g. the Payment Link's
// title/description never made it into this particular webhook event at
// all — this has been observed to happen with simple PayPal "Payment Links",
// and appears to be the actual recurring cause behind several "paid but got
// no code" reports: mount_perkuno/pet_turtle used to both be €4.99 and
// skin_auksinis/skin_sesio both €1.99, so whenever the keyword match missed,
// the amount-based fallback below couldn't tell the pair apart either and
// gave up, leaving the purchase stuck in unmatchedPurchases forever.
// Fix: every item now has a UNIQUE price (see below), so the amount-based
// fallback can always resolve the item even when the keyword match fails.
// Prices must match PREMIUM in game.html AND the live PayPal Payment Link
// price for each item — if you change a price here, change it in both of
// those places too.
const ITEM_PRICES_EUR = {
  mount_perkuno: 4.99,
  pet_turtle: 4.95,
  skin_auksinis: 1.99,
  zn_access: 2.0,
  gd_access: 2.99,
  hat_santa: 2.5,
  nz_access: 5.99,
};
function matchItemIdByAmount(amountValue, currencyCode) {
  if (String(currencyCode || "").toUpperCase() !== "EUR") return null;
  const v = Math.round(parseFloat(amountValue) * 100);
  if (!Number.isFinite(v)) return null;
  const candidates = Object.keys(ITEM_PRICES_EUR).filter(
    (id) => Math.round(ITEM_PRICES_EUR[id] * 100) === v
  );
  return candidates.length === 1 ? candidates[0] : null;
}

function setCors(res) {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
}

// Realtime Database keys can't contain '.', '#', '$', '[', ']', '/' — turn an
// email into a safe key so we can look codes up by the address the buyer
// actually paid with (PayPal's simple "Payment Link" pages never return an
// order id to our site, so this is the only reliable way for a customer to
// retrieve their own code without us doing it by hand).
function emailKey(email) {
  return String(email || "")
    .trim()
    .toLowerCase()
    .replace(/[.#$[\]]/g, "_");
}

// Same idea as emailKey, for the buyer's in-game character name — this is
// what lets the game auto-grant a purchased item the next time that
// character logs in, with no code or email lookup needed at all. Added
// 2026-12-22.
function nameKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[.#$[\]]/g, "_");
}

// Self-reported buyer info fallback. PayPal's own data (webhook payload or
// Transaction Search) frequently doesn't include the buyer's email at all —
// in practice this has been observed for roughly half of all purchases
// (guest/card checkouts, most likely). Confirmed 2026-12-11: zero webhook
// events were ever delivered for this app's "Payment Link" purchases at
// all (PayPal's own Event Logs showed nothing), so reconciliation is the
// only path that ever runs, and it alone cannot be relied on for email
// either. To make lookup actually reliable, the game now records
// `pendingBuys/<id>` = { itemId, email, name, ts, consumed } for every
// purchase attempt (name is the character's in-game name, always known
// client-side — no extra typing needed from the buyer). When a matching
// transaction shows up with no email/name of its own, we borrow the oldest
// not-yet-consumed pending entry for that item instead.
//
// IMPORTANT (2026-12-22): this returns BOTH email and name from the SAME
// single entry, consumed exactly once. Two separate lookup calls (one for
// email, one for name) would each consume their own "oldest unconsumed"
// entry — for two concurrent buyers of the same item, that could silently
// pair buyer A's email with buyer B's name. Always call this once per
// granted code and use both fields from its result together.
// nearTs (optional): the actual transaction's own completion time (ms since
// epoch). Fixed 2026-12-26: this used to always take the OLDEST not-yet-
// consumed pendingBuys entry for the item, with no check that it actually
// belonged to the transaction being processed at all. With two purchases of
// the same item close together (two different buyers, or one buyer retrying
// after an abandoned checkout) this could attach the wrong buyer's name/email
// to a code, or exhaust every real entry on unrelated transactions, leaving a
// later genuine buyer's code with no name/email index at all — generated,
// but unfindable by either getCodeByName or getCodeByEmail. That silent
// failure mode is the most likely explanation for repeated "paid but never
// got anything" reports. Now the CLOSEST entry in time to this specific
// transaction is used instead of the oldest one, and anything more than
// MAX_SKEW_MS away is treated as no match at all rather than guessing.
const PENDING_MAX_SKEW_MS = 6 * 60 * 60 * 1000; // 6 hours
async function pendingBuyerInfo(itemId, nearTs) {
  try {
    const snap = await db.ref("pendingBuys").orderByChild("itemId").equalTo(itemId).get();
    if (!snap.exists()) return { email: null, name: null };
    const val = snap.val();
    const entries = Object.entries(val).filter(([, v]) => v && !v.consumed && (v.email || v.name));
    if (!entries.length) return { email: null, name: null };
    if (Number.isFinite(nearTs)) {
      entries.sort((a, b) => Math.abs((a[1].ts || 0) - nearTs) - Math.abs((b[1].ts || 0) - nearTs));
      if (Math.abs((entries[0][1].ts || 0) - nearTs) > PENDING_MAX_SKEW_MS) {
        return { email: null, name: null };
      }
    } else {
      entries.sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0));
    }
    const [key, v] = entries[0];
    await db.ref("pendingBuys/" + key + "/consumed").set(true);
    return { email: v.email || null, name: v.name || null };
  } catch (e) {
    console.error("pendingBuyerInfo failed:", e);
    return { email: null, name: null };
  }
}

function randomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I to avoid confusion
  let s = "";
  for (let i = 0; i < 10; i++) {
    if (i === 5) s += "-";
    s += chars[Math.floor(Math.random() * chars.length)];
  }
  return s;
}

async function paypalAccessToken() {
  const auth = Buffer.from(
    `${PAYPAL_CLIENT_ID.value()}:${PAYPAL_CLIENT_SECRET.value()}`
  ).toString("base64");
  const r = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw new Error("paypal oauth failed: " + (await r.text()));
  const j = await r.json();
  return j.access_token;
}

async function verifyWebhookSignature(req, accessToken) {
  const body = {
    auth_algo: req.headers["paypal-auth-algo"],
    cert_url: req.headers["paypal-cert-url"],
    transmission_id: req.headers["paypal-transmission-id"],
    transmission_sig: req.headers["paypal-transmission-sig"],
    transmission_time: req.headers["paypal-transmission-time"],
    webhook_id: PAYPAL_WEBHOOK_ID.value(),
    webhook_event: req.body,
  };
  const r = await fetch(`${PAYPAL_API}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("verify call failed: " + (await r.text()));
  const j = await r.json();
  return j.verification_status === "SUCCESS";
}

// POST /paypalWebhook — set this as the webhook URL in your PayPal app,
// subscribed to the "Payment capture completed" event.
exports.paypalWebhook = onRequest(
  { region: "europe-west1", secrets: [PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID], cors: false },
  async (req, res) => {
    try {
      const accessToken = await paypalAccessToken();
      const ok = await verifyWebhookSignature(req, accessToken);
      if (!ok) {
        console.error("PayPal webhook signature verification failed");
        return res.status(400).send("bad signature");
      }
    } catch (e) {
      console.error("Webhook verification error:", e);
      return res.status(500).send("verification error");
    }

    const event = req.body;
    if (event.event_type !== "PAYMENT.CAPTURE.COMPLETED") {
      // Not the event we care about — acknowledge so PayPal stops retrying it.
      return res.json({ received: true, ignored: event.event_type });
    }

    try {
      const capture = event.resource || {};
      // The order id is the capture's supplementary data link back to the order,
      // but the simplest stable key we can always get is the capture id itself.
      const orderId =
        (capture.supplementary_data &&
          capture.supplementary_data.related_ids &&
          capture.supplementary_data.related_ids.order_id) ||
        capture.id;

      // Try a few places PayPal might put the item name/description depending
      // on how the Payment Link was set up.
      const desc =
        capture.custom_id ||
        capture.description ||
        capital(capture.invoice_id) ||
        "";
      const amount = (capture.amount && capture.amount.value) || null;
      const currency = (capture.amount && capture.amount.currency_code) || null;
      // Not always present on a capture webhook (payer details usually live
      // on the order, not the capture) — best-effort, reconciliation below is
      // the reliable source of the payer's email.
      let payerEmail = (capture.payer && capture.payer.email_address) || null;
      let itemId = matchItemId(desc) || matchItemId(JSON.stringify(event));
      let matchedBy = itemId ? "keyword" : null;
      if (!itemId) {
        itemId = matchItemIdByAmount(amount, currency);
        if (itemId) matchedBy = "amount";
      }

      if (!itemId) {
        console.warn("Could not match purchased item for order", orderId, desc, amount, currency);
        // Don't just drop it: log it somewhere a human will actually see it,
        // so a real purchase can still be granted manually instead of
        // vanishing silently. No payer PII (email/name) is stored here.
        try {
          await db.ref("unmatchedPurchases/" + orderId).set({
            desc: String(desc || "").slice(0, 200),
            amount,
            currency,
            ts: admin.database.ServerValue.TIMESTAMP,
          });
        } catch (e2) {
          console.error("Failed to log unmatched purchase:", e2);
        }
        // Still acknowledge the webhook — nothing more we can do automatically.
        return res.json({ received: true, matched: false });
      }

      let buyerName = null;
      if (!payerEmail) {
        const captureTs = capture.create_time ? Date.parse(capture.create_time) : Date.now();
        const pending = await pendingBuyerInfo(itemId, captureTs);
        payerEmail = pending.email;
        buyerName = pending.name;
      }

      const code = randomCode();
      await db.ref("premCodes/" + code).set({
        itemId,
        used: false,
        orderId,
        matchedBy,
        ts: admin.database.ServerValue.TIMESTAMP,
      });
      await db.ref("premSessions/" + orderId).set({ code, itemId });
      if (payerEmail) {
        await db
          .ref("codesByEmail/" + emailKey(payerEmail) + "/" + code)
          .set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
      }
      if (buyerName) {
        await db
          .ref("codesByName/" + nameKey(buyerName) + "/" + code)
          .set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
      }
      res.json({ received: true, matched: true, matchedBy });
    } catch (e) {
      console.error("Failed to process capture:", e);
      res.status(500).send("internal error");
    }
  }
);

function capital(s) {
  return s;
}

// ---------------------------------------------------------------------------
// Safety-net reconciliation. Confirmed 2026-12-08: simple PayPal "Payment
// Links" sometimes never call paypalWebhook at all — not a bug in this file,
// PayPal's own "Webhook Events" log showed nothing either for those orders.
// Relying on the webhook alone can silently lose a real, paid sale.
//
// This job asks PayPal directly, every 15 minutes, for all recently
// completed transactions and grants a code for any that don't have one yet.
// A missed webhook no longer means a missed customer — no human has to
// notice a complaint and grant anything by hand.
//
// Requires the "Transaction Search" feature enabled for this PayPal app:
// developer.paypal.com -> Apps & Credentials -> this app -> Features. If
// it's not enabled, the PayPal call below fails with a 403 and this job
// just logs an error and does nothing else (never breaks the live site).
// ---------------------------------------------------------------------------
async function runReconciliation(lookbackHours, debug) {
  const accessToken = await paypalAccessToken();
  const hours = Number.isFinite(lookbackHours) && lookbackHours > 0 ? lookbackHours : 3;
  // PayPal's Transaction Search index lags a few minutes behind real time;
  // asking for data right up to "now" returns a hard error ("Data for the
  // given start date is not available"). Back off 10 minutes to stay safely
  // inside what PayPal has already indexed.
  const end = new Date(Date.now() - 45 * 60 * 1000);
  const start = new Date(end.getTime() - hours * 60 * 60 * 1000); // overlapping on purpose
  const qs = new URLSearchParams({
    start_date: start.toISOString(),
    end_date: end.toISOString(),
    fields: "all",
    page_size: "100",
  });
  const r = await fetch(`${PAYPAL_API}/v1/reporting/transactions?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  // 2026-12-29: a repeated real complaint ("paid, never got a code") traced to
  // this call returning ok:true with transaction_details empty/zero even many
  // hours after a confirmed real purchase (confirmed independently via the
  // pendingBuys record the game itself wrote at the time of the "buy" click).
  // That is NOT explained by the normal ~45min indexing lag. The most likely
  // cause: PAYPAL_CLIENT_ID/SECRET (the Firebase secrets) belong to a
  // different PayPal business account/app than the one that actually owns
  // the Payment Links being sold - Transaction Search only ever returns
  // transactions for the account whose token is used, so a credential/account
  // mismatch produces exactly this symptom (seen:0 forever, any window size,
  // never a 403). Previously there was no way to tell "really nothing yet"
  // apart from "wrong account" other than guessing. Now the raw response's
  // own total_items count, and the merchant id of the token's own account
  // (from a lightweight identity call), are always logged and returned when
  // debug=1, so this can be diagnosed without touching PayPal's dashboard or
  // Cloud Functions logs by hand.
  // Best-effort only: this endpoint needs an "openid" scope that a plain
  // client-credentials REST app grant often doesn't carry, so this can fail
  // even when everything else is fine - never let it block reconciliation.
  let tokenOwnerId = null;
  try {
    const idRes = await fetch(`${PAYPAL_API}/v1/identity/openidconnect/userinfo?schema=openid`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (idRes.ok) {
      const idJson = await idRes.json();
      tokenOwnerId = idJson.payer_id || idJson.user_id || idJson.email || null;
    }
  } catch (e) {
    // best-effort only - never let this block reconciliation itself
  }
  if (!r.ok) {
    const body = await r.text();
    console.error("Transaction Search failed:", r.status, body, "tokenOwnerId:", tokenOwnerId);
    return { ok: false, status: r.status, body, tokenOwnerId };
  }
  const data = await r.json();
  const txns = data.transaction_details || [];
  if (txns.length === 0) {
    console.log(
      "Reconciliation: zero transactions from PayPal for window",
      start.toISOString(),
      "to",
      end.toISOString(),
      "total_items:",
      data.total_items,
      "tokenOwnerId:",
      tokenOwnerId
    );
  }
  let granted = 0;
  let unmatched = 0;
  let skipped = 0;
  const details = [];

  for (const t of txns) {
    const info = t.transaction_info || {};
    const txnId = info.transaction_id;
    if (!txnId) continue;
    if (info.transaction_status !== "S") {
      skipped++;
      if (debug) details.push({ txnId, reason: "status_not_S", status: info.transaction_status });
      continue;
    }
    const value = parseFloat(info.transaction_amount && info.transaction_amount.value);
    if (!Number.isFinite(value) || value <= 0) {
      skipped++;
      if (debug) details.push({ txnId, reason: "bad_amount", value });
      continue;
    }

    // Already handled — either by the real webhook, or by an earlier/concurrent
    // run of this same job? The old version checked-then-acted in two separate
    // steps (read premSessions, read reconciled, THEN write) which let
    // reconcileNow (triggered on demand) and reconcilePayments (the 15-min
    // schedule) both pass the check at once if they ran close together, and
    // both generate a *different* code for the same purchase — a race
    // condition. A transaction on "reconciled/<txnId>" makes the claim atomic:
    // only one concurrent run can ever win it, so only one code is ever
    // generated per transaction, however many reconcile passes run close
    // together.
    const claim = await db.ref("reconciled/" + txnId).transaction((cur) => {
      if (cur) return; // already claimed/handled -> abort, don't overwrite
      return { status: "claiming", ts: admin.database.ServerValue.TIMESTAMP };
    });
    if (!claim.committed) {
      skipped++;
      if (debug) details.push({ txnId, reason: "already_handled", existing: claim.snapshot.val() });
      continue;
    }

    const cartNames = ((t.cart_info && t.cart_info.item_details) || [])
      .map((i) => `${i.item_name || ""} ${i.item_description || ""}`)
      .join(" ");
    const desc = [info.transaction_subject, info.transaction_note, cartNames]
      .filter(Boolean)
      .join(" ");
    const currency = (info.transaction_amount && info.transaction_amount.currency_code) || null;

    let itemId = matchItemId(desc);
    let matchedBy = itemId ? "keyword" : null;
    if (!itemId) {
      itemId = matchItemIdByAmount(value, currency);
      if (itemId) matchedBy = "amount";
    }

    if (!itemId) {
      await db.ref("unmatchedPurchases/" + txnId).set({
        desc: String(desc || "").slice(0, 200),
        amount: value,
        currency,
        ts: admin.database.ServerValue.TIMESTAMP,
        source: "reconcile",
      });
      await db.ref("reconciled/" + txnId).update({
        status: "unmatched",
        ts: admin.database.ServerValue.TIMESTAMP,
      });
      unmatched++;
      if (debug) details.push({ txnId, reason: "no_item_match", desc, value, currency });
      continue;
    }

    const code = randomCode();
    // PayPal never tells us the buyer's in-game name (it has no idea such a
    // thing exists), so the pending-buy record is consulted every time for
    // that, regardless of whether PayPal already gave us an email. nearTs:
    // this transaction's own completion time, so the pendingBuys entry
    // actually belonging to THIS purchase is picked (see pendingBuyerInfo).
    const txnTs = Date.parse(info.transaction_updated_date || info.transaction_initiation_date || "") || Date.now();
    const pending = await pendingBuyerInfo(itemId, txnTs);
    let payerEmail = (t.payer_info && t.payer_info.email_address) || pending.email;
    const buyerName = pending.name;
    await db.ref("premCodes/" + code).set({
      itemId,
      used: false,
      orderId: txnId,
      matchedBy,
      source: "reconcile",
      ts: admin.database.ServerValue.TIMESTAMP,
    });
    await db.ref("premSessions/" + txnId).set({ code, itemId });
    await db.ref("reconciled/" + txnId).update({
      status: "granted",
      itemId,
      code,
      ts: admin.database.ServerValue.TIMESTAMP,
    });
    if (payerEmail) {
      await db
        .ref("codesByEmail/" + emailKey(payerEmail) + "/" + code)
        .set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
    }
    if (buyerName) {
      await db
        .ref("codesByName/" + nameKey(buyerName) + "/" + code)
        .set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
    }
    granted++;
    if (debug) details.push({ txnId, reason: "granted", itemId, code, payerEmail, buyerName });
  }

  console.log(
    `Reconciliation done: ${granted} granted, ${unmatched} unmatched, ${skipped} skipped (of ${txns.length} transactions seen)`
  );
  return {
    ok: true,
    granted,
    unmatched,
    skipped,
    seen: txns.length,
    // Always included (not just with debug=1) because this is exactly what's
    // needed to tell "really nothing yet, keep waiting" apart from "wrong
    // PayPal account/credentials, will NEVER find anything" without digging
    // through Cloud Functions logs - see the long comment above.
    window: { start: start.toISOString(), end: end.toISOString() },
    totalItemsReportedByPaypal: data.total_items == null ? null : data.total_items,
    tokenOwnerId,
    ...(debug ? { details } : {}),
  };
}

// Runs automatically, forever, every 15 minutes — this is the real fix.
exports.reconcilePayments = onSchedule(
  {
    schedule: "every 15 minutes",
    region: "europe-west1",
    secrets: [PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET],
  },
  async () => {
    try {
      await runReconciliation();
    } catch (e) {
      console.error("reconcilePayments failed:", e);
    }
  }
);

// Same logic, triggerable by hand — open this URL in a browser (or run
// `curl ...`) to reconcile right now instead of waiting up to 15 minutes:
//   https://europe-west1-devil-s-stone.cloudfunctions.net/reconcileNow
exports.reconcileNow = onRequest(
  { region: "europe-west1", secrets: [PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET], cors: true },
  async (req, res) => {
    try {
      const hours = parseFloat(req.query && req.query.hours);
      const debug = req.query && (req.query.debug === "1" || req.query.debug === "true");
      const result = await runReconciliation(hours, debug);
      res.json(result);
    } catch (e) {
      console.error("reconcileNow failed:", e);
      res.status(500).json({ ok: false, error: String((e && e.message) || e) });
    }
  }
);

// ---------------------------------------------------------------------------
// Orders API embedded checkout (added 2026-12-30)
//
// The "Payment Link" + webhook/reconciliation flow above turned out to be
// fundamentally unreliable for this account: PayPal's own Transaction Search
// API (used by reconcileNow/reconcilePayments) returns zero results even for
// a transaction that PayPal's own dashboard lists as completed — confirmed
// 2026-12-30 with fresh, verified-correct API credentials (ruled out as a
// credentials problem) and "Transaction search" shown as an enabled feature
// on the app (ruled out as a feature-permission problem). That leaves this
// as an account-level PayPal backend limitation outside this codebase's
// control. The webhook path is separately confirmed dead (zero events ever
// delivered — see the file header comment).
//
// This is the structural fix: instead of sending the buyer to a standalone
// PayPal "Payment Link" page and hoping to hear back later (via a webhook
// that never fires, or a search API that can't see the transaction), the
// game opens PayPal's own JS SDK Buttons widget right where the buyer
// already is. createOrder/captureOrder below are called directly by that
// widget, and capture is synchronous: PayPal's response to the capture call
// itself says whether the money moved, with no dependency on webhooks,
// Transaction Search, or any later polling/reconciliation step.
//
// The old premCodes/codesByEmail/codesByName/redeem.html/getCode* path is
// kept exactly as-is and still works as a fallback (e.g. buying on one
// device, redeeming on another) — grantCode() below writes into the same
// storage, it's just reached synchronously now instead of via reconciliation.
// ---------------------------------------------------------------------------

// Shared by both the old reconciliation path (above) and the new capture
// path (below): stores a one-time code and indexes it by email/name when
// known, for the getCodeByEmail/getCodeByName/redeemCode fallback. Returns
// the code so the caller can ALSO hand it back directly for an instant
// same-session grant.
async function grantCode(itemId, { email, name, orderId, source }) {
  const code = randomCode();
  await db.ref("premCodes/" + code).set({
    itemId,
    used: false,
    orderId: orderId || null,
    source: source || "orders_api",
    ts: admin.database.ServerValue.TIMESTAMP,
  });
  if (email) {
    await db
      .ref("codesByEmail/" + emailKey(email) + "/" + code)
      .set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
  }
  if (name) {
    await db
      .ref("codesByName/" + nameKey(name) + "/" + code)
      .set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
  }
  return code;
}

// POST /createOrder  { itemId }  -> { ok, id }
//
// The amount is looked up server-side from ITEM_PRICES_EUR — never trust a
// price the client sends, or a player could edit the request and buy a
// €5.99 item for €0.01.
exports.createOrder = onRequest(
  { region: "europe-west1", secrets: [PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET], cors: true },
  async (req, res) => {
    setCors(res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ ok: false });
    const itemId = String((req.body && req.body.itemId) || "");
    const price = ITEM_PRICES_EUR[itemId];
    if (!price) return res.status(400).json({ ok: false, error: "unknown_item" });
    try {
      const accessToken = await paypalAccessToken();
      const r = await fetch(`${PAYPAL_API}/v2/checkout/orders`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [
            {
              custom_id: itemId,
              description: `Devil's Stone: ${itemId}`,
              amount: { currency_code: "EUR", value: price.toFixed(2) },
            },
          ],
        }),
      });
      const data = await r.json();
      if (!r.ok || !data.id) {
        console.error("createOrder failed:", r.status, JSON.stringify(data).slice(0, 500));
        return res.status(502).json({ ok: false, error: "paypal_create_failed" });
      }
      res.json({ ok: true, id: data.id });
    } catch (e) {
      console.error("createOrder error:", e);
      res.status(500).json({ ok: false, error: "internal" });
    }
  }
);

// POST /captureOrder  { orderID, itemId, name, email } -> { ok, itemId, code }
//
// Captures the payment and, only if PayPal's own response says the capture
// actually completed (and for the expected amount), grants the item.
// "capturedOrders/<orderID>" is claimed atomically first so a retried or
// duplicated client call (flaky network, double click, page reload) can
// never grant the same purchase twice — if it's already granted, the same
// code is simply handed back again instead of erroring.
exports.captureOrder = onRequest(
  { region: "europe-west1", secrets: [PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET], cors: true },
  async (req, res) => {
    setCors(res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ ok: false });
    const orderID = String((req.body && req.body.orderID) || "");
    const itemId = String((req.body && req.body.itemId) || "");
    const name = String((req.body && req.body.name) || "").trim() || null;
    const email = String((req.body && req.body.email) || "").trim().toLowerCase() || null;
    if (!orderID || !ITEM_PRICES_EUR[itemId]) {
      return res.status(400).json({ ok: false, error: "bad_request" });
    }
    try {
      const claim = await db.ref("capturedOrders/" + orderID).transaction((cur) => {
        if (cur) return; // abort — already captured or in progress
        return { status: "capturing", itemId, ts: admin.database.ServerValue.TIMESTAMP };
      });
      if (!claim.committed) {
        const existing = claim.snapshot.val();
        if (existing && existing.status === "granted") {
          return res.json({ ok: true, itemId: existing.itemId, code: existing.code, already: true });
        }
        return res.status(409).json({ ok: false, error: "already_in_progress" });
      }

      const accessToken = await paypalAccessToken();
      const r = await fetch(`${PAYPAL_API}/v2/checkout/orders/${encodeURIComponent(orderID)}/capture`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      });
      const data = await r.json();
      const status = data.status;
      const purchaseUnit = (data.purchase_units && data.purchase_units[0]) || {};
      const capture =
        (purchaseUnit.payments && purchaseUnit.payments.captures && purchaseUnit.payments.captures[0]) || {};
      const capturedAmount = capture.amount && parseFloat(capture.amount.value);
      const expected = ITEM_PRICES_EUR[itemId];

      if (!r.ok || status !== "COMPLETED" || capture.status !== "COMPLETED") {
        console.error(
          "captureOrder: not completed",
          r.status,
          status,
          capture.status,
          JSON.stringify(data).slice(0, 500)
        );
        await db.ref("capturedOrders/" + orderID).update({ status: "failed", ts: admin.database.ServerValue.TIMESTAMP });
        return res.status(402).json({ ok: false, error: "not_completed" });
      }
      if (!Number.isFinite(capturedAmount) || Math.round(capturedAmount * 100) !== Math.round(expected * 100)) {
        console.error("captureOrder: amount mismatch", capturedAmount, "expected", expected, "orderID", orderID);
        await db
          .ref("capturedOrders/" + orderID)
          .update({ status: "amount_mismatch", ts: admin.database.ServerValue.TIMESTAMP });
        return res.status(402).json({ ok: false, error: "amount_mismatch" });
      }

      const payerEmail = (data.payer && data.payer.email_address) || email;
      const code = await grantCode(itemId, { email: payerEmail, name, orderId: orderID, source: "orders_api" });
      await db.ref("capturedOrders/" + orderID).update({
        status: "granted",
        itemId,
        code,
        ts: admin.database.ServerValue.TIMESTAMP,
      });
      res.json({ ok: true, itemId, code });
    } catch (e) {
      console.error("captureOrder error:", e);
      await db
        .ref("capturedOrders/" + orderID)
        .update({ status: "error", ts: admin.database.ServerValue.TIMESTAMP })
        .catch(() => {});
      res.status(500).json({ ok: false, error: "internal" });
    }
  }
);

// GET /getCode?session_id=<order id from the ?token= on the return URL>
// -> { code, itemId }  used by redeem.html
exports.getCode = onRequest({ region: "europe-west1", cors: true }, async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const sessionId = req.query.session_id || req.query.order_id || req.query.token;
  if (!sessionId) return res.status(400).json({ ok: false, error: "missing session_id" });
  try {
    const snap = await db.ref("premSessions/" + sessionId).get();
    if (!snap.exists()) return res.status(404).json({ ok: false, error: "not_found" });
    const { code, itemId } = snap.val();
    res.json({ ok: true, code, itemId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "internal" });
  }
});

// GET /getCodeByTxn?txn=<the Transaction ID shown on the buyer's PayPal
//     receipt, e.g. "8XX123456Y789012Z">&email=<optional>&name=<optional>
// -> { ok, code, itemId } or { ok:false, error }
//
// Added 2026-12-30. runReconciliation() above (used by reconcilePayments /
// reconcileNow) asks PayPal's Transaction Search / Reporting API for ALL
// recent transactions in a time window — confirmed this same day to return
// zero results for this account even for a transaction PayPal's own
// dashboard lists as completed, with credentials independently re-verified
// as correct (see the long comment above the Orders API section). That
// bulk "search/report" API needs a separate "Transaction Search" feature
// grant on the PayPal app, which is apparently the part silently not
// working for this account — but a single-resource lookup by the exact
// transaction/capture id (what the buyer can always read straight off their
// own PayPal receipt or confirmation email) is a completely different,
// much lower-privilege PayPal endpoint, gated only by the ordinary payments
// read scope every app has. It can succeed even though bulk search cannot.
//
// Tries the modern Orders/Payments v2 capture lookup first (what "Payment
// Link" / NCP checkouts normally produce under the hood), then falls back
// to the classic v1 Payments lookup in case of an older-style transaction
// id. Whichever responds, the same reconciled/<txnId> atomic claim used by
// runReconciliation() is reused here too, so this can never grant a second,
// duplicate code for a transaction the scheduled job already handled (or
// vice versa) even if both run close together.
exports.getCodeByTxn = onRequest(
  { region: "europe-west1", secrets: [PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET], cors: true },
  async (req, res) => {
    setCors(res);
    if (req.method === "OPTIONS") return res.status(204).send("");
    const txnId = String((req.query && req.query.txn) || "").trim();
    const email = String((req.query && req.query.email) || "").trim();
    const name = String((req.query && req.query.name) || "").trim();
    if (!txnId || !/^[A-Za-z0-9-]{6,30}$/.test(txnId)) {
      return res.status(400).json({ ok: false, error: "invalid_txn" });
    }
    try {
      // Already granted earlier (by this same endpoint, the webhook, or the
      // reconciliation job)? Hand back the existing code instead of
      // claiming/erroring — safe to call this repeatedly (e.g. the buyer
      // retrying or re-submitting the form).
      const already = await db.ref("reconciled/" + txnId).get();
      if (already.exists()) {
        const av = already.val();
        if (av && av.status === "granted" && av.code) {
          return res.json({ ok: true, code: av.code, itemId: av.itemId, already: true });
        }
        if (av && av.status === "unmatched") {
          return res.status(404).json({ ok: false, error: "unmatched_item" });
        }
        // status === "claiming" (another request is mid-flight) — tell the
        // caller to retry shortly rather than racing it.
        return res.status(409).json({ ok: false, error: "busy_retry" });
      }

      const accessToken = await paypalAccessToken();
      let status = null, value = null, currency = null, desc = "";

      const capRes = await fetch(`${PAYPAL_API}/v2/payments/captures/${encodeURIComponent(txnId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (capRes.ok) {
        const cap = await capRes.json();
        status = cap.status || null; // "COMPLETED" when paid
        value = cap.amount && parseFloat(cap.amount.value);
        currency = cap.amount && cap.amount.currency_code;
        desc = [cap.custom_id, cap.invoice_id, cap.note_to_payer].filter(Boolean).join(" ");
      } else {
        // Fall back to the classic v1 Payments API for an older-style id.
        const payRes = await fetch(`${PAYPAL_API}/v1/payments/payment/${encodeURIComponent(txnId)}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!payRes.ok) {
          const body = await payRes.text().catch(() => "");
          console.error("getCodeByTxn: PayPal lookup failed for", txnId, capRes.status, payRes.status, body);
          return res.status(404).json({ ok: false, error: "txn_not_found" });
        }
        const pay = await payRes.json();
        const tx = (pay.transactions && pay.transactions[0]) || {};
        status = pay.state || null; // "approved" when paid
        value = tx.amount && parseFloat(tx.amount.total);
        currency = tx.amount && tx.amount.currency;
        desc = [tx.description, tx.invoice_number, tx.note_to_payer].filter(Boolean).join(" ");
      }

      const paidOk = status === "COMPLETED" || status === "approved" || status === "completed";
      if (!paidOk) {
        return res.status(402).json({ ok: false, error: "not_completed", status });
      }
      if (!Number.isFinite(value) || value <= 0) {
        return res.status(500).json({ ok: false, error: "bad_amount" });
      }

      let itemId = matchItemId(desc);
      let matchedBy = itemId ? "keyword" : null;
      if (!itemId) {
        itemId = matchItemIdByAmount(value, currency);
        if (itemId) matchedBy = "amount";
      }

      // Claim this transaction id atomically — shared with runReconciliation()
      // so the two paths can never both grant a code for the same purchase.
      const claim = await db.ref("reconciled/" + txnId).transaction((cur) => {
        if (cur) return; // someone else claimed it between our GET above and now
        return { status: "claiming", ts: admin.database.ServerValue.TIMESTAMP };
      });
      if (!claim.committed) {
        return res.status(409).json({ ok: false, error: "busy_retry" });
      }

      if (!itemId) {
        await db.ref("unmatchedPurchases/" + txnId).set({
          desc: String(desc || "").slice(0, 200),
          amount: value,
          currency,
          ts: admin.database.ServerValue.TIMESTAMP,
          source: "getCodeByTxn",
        });
        await db.ref("reconciled/" + txnId).update({ status: "unmatched", ts: admin.database.ServerValue.TIMESTAMP });
        return res.status(404).json({ ok: false, error: "unmatched_item" });
      }

      const code = randomCode();
      const pending = await pendingBuyerInfo(itemId, Date.now());
      const payerEmail = email || pending.email;
      const buyerName = name || pending.name;
      await db.ref("premCodes/" + code).set({
        itemId,
        used: false,
        orderId: txnId,
        matchedBy,
        source: "getCodeByTxn",
        ts: admin.database.ServerValue.TIMESTAMP,
      });
      await db.ref("premSessions/" + txnId).set({ code, itemId });
      await db.ref("reconciled/" + txnId).update({ status: "granted", itemId, code, ts: admin.database.ServerValue.TIMESTAMP });
      if (payerEmail) {
        await db.ref("codesByEmail/" + emailKey(payerEmail) + "/" + code).set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
      }
      if (buyerName) {
        await db.ref("codesByName/" + nameKey(buyerName) + "/" + code).set({ itemId, ts: admin.database.ServerValue.TIMESTAMP });
      }
      res.json({ ok: true, code, itemId });
    } catch (e) {
      console.error("getCodeByTxn failed:", e);
      res.status(500).json({ ok: false, error: "internal" });
    }
  }
);

// GET /getCodeByEmail?email=<the email the buyer paid with>
// -> { ok, codes: [{ code, itemId, ts }, ...] }
//
// PayPal's simple "Payment Link" (ncp) pages never send any order id back to
// our site on return, so getCode above (which needs ?token=/?order_id=) can
// never work for those purchases — the return link always arrives empty.
// This is the reliable fallback: every code we grant (via webhook or via the
// 15-minute reconciliation safety net) is also indexed by the payer's email,
// so a customer can always get their own code back just by typing the email
// they paid with, with nobody at Devil's Stone needing to look anything up
// by hand.
exports.getCodeByEmail = onRequest({ region: "europe-west1", cors: true }, async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const email = String(req.query.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return res.status(400).json({ ok: false, error: "invalid_email" });
  }
  try {
    const snap = await db.ref("codesByEmail/" + emailKey(email)).get();
    if (!snap.exists()) return res.json({ ok: true, codes: [] });
    const val = snap.val();
    const codes = Object.keys(val)
      .map((code) => ({ code, itemId: val[code].itemId, ts: val[code].ts || 0 }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 10);
    res.json({ ok: true, codes });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "internal" });
  }
});

// GET /getCodeByName?name=<the character's in-game name>
// -> { ok, codes: [{ code, itemId, ts }, ...] }
//
// Added 2026-12-22. Same idea as getCodeByEmail, but keyed by the buyer's
// character name instead — the game already knows its own player's name with
// no typing needed, so it can call this quietly on login and auto-redeem any
// code it finds (see redeemCode below), with no action from the player at
// all. Kept alongside getCodeByEmail/redeem.html as a fallback for anyone who
// bought on a different device/character than the one the name matches.
exports.getCodeByName = onRequest({ region: "europe-west1", cors: true }, async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const name = String(req.query.name || "").trim();
  if (!name) return res.status(400).json({ ok: false, error: "invalid_name" });
  try {
    const snap = await db.ref("codesByName/" + nameKey(name)).get();
    if (!snap.exists()) return res.json({ ok: true, codes: [] });
    const val = snap.val();
    const codes = Object.keys(val)
      .map((code) => ({ code, itemId: val[code].itemId, ts: val[code].ts || 0 }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 10);
    res.json({ ok: true, codes });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "internal" });
  }
});

// POST /claimName  { name } -> { ok: true } or { ok: false, taken: true }
//
// Added 2026-12-22. Global, account-wide name reservation. Character names
// used to only be checked against the SAME device's own save slots, so two
// different players on two different computers could end up with identical
// names — harmless on its own, but it would make name-based premium-code
// delivery (getCodeByName above) ambiguous between them. An atomic Firebase
// transaction on takenNames/<nameKey> means only one claim can ever win a
// given name, however many requests race for it at once.
exports.claimName = onRequest({ region: "europe-west1", cors: true }, async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ ok: false });
  const name = String((req.body && req.body.name) || "").trim();
  if (!name || name.length < 3) return res.status(400).json({ ok: false, error: "invalid_name" });
  const key = nameKey(name);
  if (!key) return res.status(400).json({ ok: false, error: "invalid_name" });
  try {
    const result = await db.ref("takenNames/" + key).transaction((cur) => {
      if (cur) return; // already claimed -> abort, don't overwrite
      return { name, ts: admin.database.ServerValue.TIMESTAMP };
    });
    if (!result.committed) {
      return res.json({ ok: false, taken: true });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "internal" });
  }
});

// POST /redeemCode  { code } -> { ok, itemId }  used by the game itself
exports.redeemCode = onRequest({ region: "europe-west1", cors: true }, async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ ok: false });
  const code = String((req.body && req.body.code) || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ ok: false, error: "missing code" });
  const ref = db.ref("premCodes/" + code);
  try {
    const result = await ref.transaction((cur) => {
      if (!cur) return cur; // not found -> abort (returns null)
      if (cur.used) return; // already used -> abort transaction
      cur.used = true;
      return cur;
    });
    if (!result.committed || !result.snapshot.exists()) {
      return res.json({ ok: false, error: "invalid_or_used" });
    }
    const { itemId } = result.snapshot.val();
    res.json({ ok: true, itemId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "internal" });
  }
});

// GET /adminLookupBuyer?email=<payer email>  or  ?name=<in-game character name>
//
// Added 2026-12-26. A PayPal receipt/transaction only ever shows the PayPal
// account's own name/email - it has no idea what in-game character made the
// purchase, because that's purely this game's own data. But the game already
// records {itemId, email, name, ts} into pendingBuys the moment someone
// clicks "buy" (see openPremLink() in game.html), and once a purchase is
// matched, the webhook/reconciliation code also indexes the granted code
// under codesByEmail/<emailKey> and codesByName/<nameKey>. This endpoint just
// reads those two places back out so you (the owner) can look up "who
// bought this?" from a PayPal receipt's email, or "what did this character
// buy?" from their name - open the URL in a browser, no tooling needed.
//
// No access control, same as reconcileNow above - this project has no admin
// login system, so this follows the same "unguessable URL" trust level as
// every other owner-only endpoint here. Returns a small HTML table by
// default; add &json=1 for raw JSON.
exports.adminLookupBuyer = onRequest({ region: "europe-west1", cors: true }, async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const email = String((req.query && req.query.email) || "").trim().toLowerCase();
  const name = String((req.query && req.query.name) || "").trim();
  const wantJson = req.query && (req.query.json === "1" || req.query.json === "true");
  if (!email && !name) {
    const msg = { ok: false, error: "give ?email=... or ?name=..." };
    return wantJson
      ? res.status(400).json(msg)
      : res.status(400).send("<p>Give ?email=... or ?name=... in the URL.</p>");
  }
  try {
    const rows = [];
    if (email) {
      const snap = await db.ref("pendingBuys").orderByChild("email").equalTo(email).get();
      if (snap.exists()) {
        const val = snap.val();
        for (const k in val) {
          rows.push({
            source: "pendingBuys",
            name: val[k].name || null,
            email: val[k].email || null,
            itemId: val[k].itemId || null,
            ts: val[k].ts || 0,
            consumed: !!val[k].consumed,
          });
        }
      }
      const csnap = await db.ref("codesByEmail/" + emailKey(email)).get();
      if (csnap.exists()) {
        const cv = csnap.val();
        for (const code in cv) {
          rows.push({ source: "codesByEmail", code, itemId: cv[code].itemId || null, ts: cv[code].ts || 0 });
        }
      }
    }
    if (name) {
      const snap = await db.ref("pendingBuys").orderByChild("name").equalTo(name).get();
      if (snap.exists()) {
        const val = snap.val();
        for (const k in val) {
          rows.push({
            source: "pendingBuys",
            name: val[k].name || null,
            email: val[k].email || null,
            itemId: val[k].itemId || null,
            ts: val[k].ts || 0,
            consumed: !!val[k].consumed,
          });
        }
      }
      const csnap = await db.ref("codesByName/" + nameKey(name)).get();
      if (csnap.exists()) {
        const cv = csnap.val();
        for (const code in cv) {
          rows.push({ source: "codesByName", code, itemId: cv[code].itemId || null, ts: cv[code].ts || 0 });
        }
      }
    }
    // A code existing in codesByEmail/codesByName only means PayPal's payment
    // was matched and a redemption code was generated - it does NOT mean the
    // player ever actually entered it in-game. redeemCode() is what flips
    // premCodes/<code>.used to true (see above), so that's the real signal
    // for "did they actually receive the item". Look that up for every code
    // row found, so "paid" vs "actually redeemed in-game" aren't confused.
    for (const r of rows) {
      if (!r.code) continue;
      try {
        const csnap = await db.ref("premCodes/" + r.code + "/used").get();
        r.redeemed = csnap.exists() ? !!csnap.val() : null; // null = code no longer exists / unknown
      } catch (e) {
        r.redeemed = null;
      }
    }
    rows.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    if (wantJson) return res.json({ ok: true, rows });
    if (!rows.length) {
      return res.send("<p>Nothing found" + (email ? " for email " + email : "") + (name ? " for name " + name : "") + ".</p>");
    }
    const esc = (s) => String(s == null ? "" : s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]);
    const tr = rows
      .map(
        (r) =>
          "<tr><td>" +
          esc(r.ts ? new Date(r.ts).toISOString() : "") +
          "</td><td>" +
          esc(r.source) +
          "</td><td><b>" +
          esc(r.name || "") +
          "</b></td><td>" +
          esc(r.email || "") +
          "</td><td>" +
          esc(r.itemId || "") +
          "</td><td>" +
          esc(r.code || "") +
          "</td><td>" +
          (r.consumed === undefined ? "" : r.consumed ? "yes" : "no") +
          "</td><td><b>" +
          (r.redeemed === undefined ? "" : r.redeemed === null ? "?" : r.redeemed ? "TAIP - gavo žaidime" : "NE - dar negavo") +
          "</b></td></tr>"
      )
      .join("");
    res.send(
      "<html><body style='font-family:monospace'><table border=1 cellpadding=6 cellspacing=0>" +
        "<tr><th>time (UTC)</th><th>source</th><th>name</th><th>email</th><th>itemId</th><th>code</th><th>matched?</th><th>gavo žaidime?</th></tr>" +
        tr +
        "</table></body></html>"
    );
  } catch (e) {
    console.error("adminLookupBuyer failed:", e);
    // Owner-only diagnostic tool, no sensitive data at stake beyond what's
    // already visible here - show the real error instead of a generic
    // message, so a problem can be diagnosed from the browser alone, with
    // no need to open Cloud Functions logs.
    const detail = String((e && e.message) || e || "unknown");
    const msg = { ok: false, error: "internal", detail };
    return wantJson
      ? res.status(500).json(msg)
      : res.status(500).send("<p>Internal error: " + detail.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]) + "</p>");
  }
});
