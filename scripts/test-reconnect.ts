/**
 * Checks the bank Fix (reconnect) flow up to the bank's own sign-in, with fakes in place of Plaid and the DB:
 * the update-mode link token request for 1 Item (its access token, no products, account selection only for new
 * accounts) next to a new Link's request; the repair that clears the Item's error or webhook warning, rereads its
 * consent date and syncs the cleared row; and the Accounts page chip and health line of a broken Item in each
 * state (sign-in needed, consent ending within 30 days, a webhook warning, a sync that stopped), with or without Fix.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type {
  ItemGetRequest, ItemGetResponse, ItemWebhookUpdateRequest, ItemWebhookUpdateResponse, LinkTokenCreateRequest,
  LinkTokenCreateResponse,
} from "plaid";
import { createLinkToken, webhookUrl, type LinkClient } from "../src/lib/link-token";
import { repairItem, type RepairClient } from "../src/lib/pipeline/repair";
import type { SyncResult } from "../src/lib/pipeline/sync";
import { itemChip } from "../src/lib/item-health";
import { sealToken } from "../src/lib/crypto";
import type { AdminClient } from "../src/lib/supabase/admin";
import type { Tables } from "../src/types/database";

type Item = Tables<"plaid_items">;

const SITE = "https://finance.example.test";
// Noon UTC keeps every fixture date on the same calendar day in any US time zone.
const now = Date.parse("2026-12-02T12:00:00Z"), day = 86_400_000;
const at = (d: number) => new Date(now + d * day).toISOString();

/** Returns a Link client that records each request and answers with a fixed token. */
function linkClient() {
  const reqs: LinkTokenCreateRequest[] = [];
  const client: LinkClient = {
    async linkTokenCreate(req) {
      reqs.push(req);
      return { data: { link_token: "link-production-x" } as LinkTokenCreateResponse };
    },
  };
  return { client, reqs };
}

/** Checks the link token requests for update mode and for a new Item. */
async function checkLinkToken() {
  const { client, reqs } = linkClient();
  assert.equal(await createLinkToken(client, "production", SITE,
    { accessToken: "access-production-1", errorCode: "ITEM_LOGIN_REQUIRED" }), "link-production-x");
  const fix = reqs[0]!;
  assert.equal(fix.access_token, "access-production-1", "update mode names the Item by its opened access token");
  for (const k of ["products", "optional_products", "required_if_supported_products", "transactions", "update"]) {
    assert.ok(!(k in fix), `update mode sends no ${k}`);
  }
  assert.equal(fix.redirect_uri, `${SITE}/accounts`, "OAuth banks return to the Accounts page");
  assert.equal(fix.webhook, undefined, "update mode sends no webhook, since Plaid ignores it there");
  assert.equal(webhookUrl("production", "http://localhost:3000"), undefined, "a live Item never points at localhost");
  assert.equal(webhookUrl("sandbox", SITE), undefined);
  assert.equal(webhookUrl("production", `${SITE}/`), `${SITE}/api/plaid/webhook`, "a trailing slash adds no //");
  assert.deepEqual(fix.user, { client_user_id: "owner" });
  assert.deepEqual(fix.country_codes, ["US"]);

  await createLinkToken(client, "production", SITE, { accessToken: "a", errorCode: "NEW_ACCOUNTS_AVAILABLE" });
  assert.deepEqual(reqs[1]!.update, { account_selection_enabled: true }, "new accounts open account selection");
  for (const code of ["PENDING_EXPIRATION", "PENDING_DISCONNECT", null]) {
    await createLinkToken(client, "production", SITE, { accessToken: "a", errorCode: code });
    assert.equal(reqs.at(-1)!.update, undefined, `${code} needs only a sign-in or consent`);
  }

  await createLinkToken(client, "production", SITE);
  const fresh = reqs.at(-1)!;
  assert.equal(fresh.access_token, undefined);
  assert.deepEqual(fresh.products, ["transactions"]);
  assert.deepEqual(fresh.optional_products, ["investments", "liabilities"]);
  assert.equal(fresh.webhook, `${SITE}/api/plaid/webhook`, "a new Item in production gets the webhook");
  assert.equal(fresh.transactions?.days_requested, 730);
  const asked = [...(fresh.products ?? []), ...(fresh.optional_products ?? [])].map(String);
  for (const p of ["auth", "transfer", "payment_initiation"]) assert.ok(!asked.includes(p), `never ${p}`);

  await createLinkToken(client, "sandbox", SITE);
  await createLinkToken(client, "sandbox", SITE, { accessToken: "a", errorCode: null });
  for (const r of reqs.slice(-2)) {
    assert.equal(r.webhook, undefined, "no webhook in sandbox");
    assert.equal(r.redirect_uri, undefined, "no OAuth redirect in sandbox");
  }
}

/** Builds a stored Item row in a given state. */
function row(over: Partial<Item>): Item {
  return {
    id: "item-uuid", item_id: "plaid-item-1", access_token: "access-production-1", institution_name: "Chase",
    status: "active", error_code: null, error_message: null, consent_expires_at: at(200), last_synced_at: at(-0.01),
    transactions_cursor: "c9", ...over,
  } as Item;
}

/** Returns a fake DB whose plaid_items update merges the patch into `stored` and returns it, or fails. */
function repairDb(stored: Item, fail = false) {
  const patches: Record<string, unknown>[] = [];
  const db = {
    from: (table: string) => {
      assert.equal(table, "plaid_items");
      return {
        update: (patch: Record<string, unknown>) => ({
          eq: (col: string, v: string) => {
            assert.deepEqual([col, v], ["id", stored.id], "only this Item's row is updated");
            patches.push(patch);
            return { select: () => ({ single: async () => (fail ?
              { data: null, error: { message: "update failed" } } :
              { data: { ...stored, ...patch } as Item, error: null }) }) };
          },
        }),
      };
    },
  };
  return { db: db as unknown as AdminClient, patches };
}

/**
 * Returns a Plaid client whose /item/get reports `consent` and the Item's current `webhook`, and records the access
 * tokens it was given and the webhook URLs it was asked to set. `fail` breaks /item/get, `hookFail` the update.
 */
function itemClient(consent: string | null, fail = false, webhook: string | null = null, hookFail = false) {
  const tokens: string[] = [], hooks: string[] = [];
  const boom = () => Object.assign(new Error("Request failed"), { response: { data: { error_code: "INTERNAL" } } });
  const client: RepairClient = {
    async itemGet(req: ItemGetRequest) {
      tokens.push(req.access_token);
      if (fail) throw boom();
      return { data: { item: { consent_expiration_time: consent, webhook } } as ItemGetResponse };
    },
    async itemWebhookUpdate(req: ItemWebhookUpdateRequest) {
      hooks.push(req.webhook ?? "");
      if (hookFail) throw boom();
      return { data: {} as ItemWebhookUpdateResponse };
    },
  };
  return { client, tokens, hooks };
}

/** Returns a sync stand-in that records the rows it was asked to sync. */
function syncSpy(error?: string) {
  const synced: Item[] = [];
  const sync = async (_db: AdminClient, item: Item): Promise<SyncResult> => {
    synced.push(item);
    return { item_id: item.item_id, institution: item.institution_name, added: 2, modified: 0, removed: 0,
      holdings: 0, categorized: 0, transfers: 0, reimbursements: 0, ...(error ? { error } : {}) };
  };
  return { sync, synced };
}

/** Broken states the Fix flow repairs, as the webhook route and the sync store them. */
const BROKEN: Partial<Item>[] = [
  { status: "login_required", error_code: "ITEM_LOGIN_REQUIRED",
    error_message: "The bank needs you to sign in again. Use Fix." },
  { status: "login_required", error_code: "PENDING_EXPIRATION", consent_expires_at: at(10),
    error_message: "Bank access expires on Dec 12, 2026. Use Fix to renew it." },
  { status: "login_required", error_code: "PENDING_DISCONNECT",
    error_message: "The bank will disconnect on Dec 9, 2026. Use Fix to keep it linked." },
  { status: "active", error_code: "NEW_ACCOUNTS_AVAILABLE",
    error_message: "The bank has new accounts. Use Fix to add them." },
  { status: "error", error_code: "USER_PERMISSION_REVOKED",
    error_message: "Access was revoked at the bank. Use Fix to grant it again." },
];

/** Checks that the repair clears each broken state, rereads consent and syncs the cleared row. */
async function checkRepair() {
  process.env.TOKEN_ENC_KEY = randomBytes(32).toString("base64");
  for (const b of BROKEN) {
    const stored = row({ ...b, access_token: sealToken("access-production-1") });
    const { db, patches } = repairDb(stored);
    const { client, tokens, hooks } = itemClient(at(365));
    const { sync, synced } = syncSpy();
    const res = await repairItem(db, stored, client, sync, webhookUrl("production", SITE));
    assert.deepEqual(tokens, ["access-production-1"], "/item/get gets the opened token");
    assert.deepEqual(hooks, [`${SITE}/api/plaid/webhook`], "a Fix in production sets a missing webhook");
    assert.deepEqual(patches, [{ status: "active", error_code: null, error_message: null,
      consent_expires_at: at(365) }], `${b.error_code} is cleared and the consent date reread`);
    assert.equal(synced.length, 1, "the Item is synced right away");
    assert.equal(synced[0]!.error_code, null, "the sync starts from the cleared row, so no sticky warning survives");
    assert.equal(synced[0]!.status, "active");
    assert.equal(synced[0]!.transactions_cursor, "c9", "the sync keeps the stored cursor");
    assert.equal(res.added, 2);
    assert.equal(itemChip(synced[0]!, false, now).health, null, "the repaired Item shows no health line");
  }

  const stored = row(BROKEN[0]!);
  {
    const { db, patches } = repairDb(stored);
    const { client, tokens, hooks } = itemClient(at(365));
    await repairItem(db, stored, client, syncSpy().sync, webhookUrl("sandbox", SITE));
    assert.deepEqual([tokens.length, hooks.length], [1, 0], "sandbox reads the Item and sets no webhook");
    assert.equal(patches[0]!.consent_expires_at, at(365));
  }
  {
    const hook = webhookUrl("production", SITE)!;
    const { client, hooks } = itemClient(at(365), false, hook);
    await repairItem(repairDb(stored).db, stored, client, syncSpy().sync, hook);
    assert.equal(hooks.length, 0, "an Item already on the URL is left alone");
    const stale = itemClient(at(365), false, "https://old.example.test/api/plaid/webhook");
    await repairItem(repairDb(stored).db, stored, stale.client, syncSpy().sync, hook);
    assert.deepEqual(stale.hooks, [hook], "a stale webhook is repointed");
  }
  {
    const { db, patches } = repairDb(stored);
    const { sync, synced } = syncSpy();
    const log = console.error;
    console.error = () => {};
    await repairItem(db, stored, itemClient(null, false, null, true).client, sync, webhookUrl("production", SITE));
    console.error = log;
    assert.deepEqual([patches.length, synced.length], [1, 1],
        "a failed webhook update still clears and syncs the Item");
  }
  {
    const { db, patches } = repairDb(stored);
    const { sync, synced } = syncSpy();
    await repairItem(db, stored, itemClient(null).client, sync);
    assert.equal(patches[0]!.consent_expires_at, null, "a bank with no consent date stores none");
    assert.equal(synced.length, 1);
  }
  {
    const { db } = repairDb(stored);
    const { sync } = syncSpy("ITEM_LOGIN_REQUIRED: still broken");
    assert.equal((await repairItem(db, stored, itemClient(at(365)).client, sync)).error,
      "ITEM_LOGIN_REQUIRED: still broken", "the sync's error reaches the answer");
  }
  {
    const { db, patches } = repairDb(stored);
    const { sync, synced } = syncSpy();
    await assert.rejects(repairItem(db, stored, itemClient(null, true).client, sync));
    assert.deepEqual([patches.length, synced.length], [0, 0], "a failed /item/get leaves the row and skips the sync");
  }
  {
    const { db } = repairDb(stored, true);
    const { sync, synced } = syncSpy();
    await assert.rejects(repairItem(db, stored, itemClient(null).client, sync),
      (e: { message?: string }) => e.message === "update failed");
    assert.equal(synced.length, 0, "a failed update skips the sync");
  }
}

/** Checks the chip state, its word, the health line and the Fix button for each broken state. */
function checkChips() {
  const chip = (over: Partial<Item>, syncing = false) => itemChip(row(over), syncing, now);
  const expect = (over: Partial<Item>, state: string, label: string, text: string | RegExp, fix: boolean) => {
    const c = chip(over);
    assert.equal(c.state, state, `${over.error_code} state`);
    assert.equal(c.label, label, `${over.error_code} label`);
    if (typeof text === "string") assert.equal(c.health?.text, text);
    else assert.match(c.health?.text ?? "", text);
    assert.equal(c.fix, fix, `${over.error_code ?? text} Fix`);
  };

  expect(BROKEN[0]!, "broken", "login required", "The bank needs you to sign in again. Use Fix.", true);
  expect(BROKEN[1]!, "broken", "login required", "Bank access expires on Dec 12, 2026. Use Fix to renew it.", true);
  expect(BROKEN[2]!, "broken", "login required", /^The bank will disconnect .*Use Fix/, true);
  expect(BROKEN[3]!, "ok", "Dec 2", "The bank has new accounts. Use Fix to add them.", true);
  expect(BROKEN[4]!, "broken", "error", "Access was revoked at the bank. Use Fix to grant it again.", true);
  expect({ consent_expires_at: at(10) }, "ok", "Dec 2", "Bank access ends Dec 12, 2026. Use Fix.", true);
  expect({ consent_expires_at: at(-2) }, "ok", "Dec 2", "Bank access expired Nov 30, 2026. Use Fix.", true);
  expect({ last_synced_at: at(-5) }, "ok", "Nov 27", "Not synced since Nov 27, 2026.", false);
  expect({ status: "error", error_code: "INSTITUTION_DOWN", error_message: "x" }, "broken", "error",
    "The bank is not responding. The next sync retries.", false);

  const busy = chip(BROKEN[0]!, true);
  assert.deepEqual([busy.state, busy.label, busy.fix], ["syncing", "syncing", false], "no Fix while syncing");
  assert.equal(busy.health?.text, "The bank needs you to sign in again. Use Fix.", "the line stays while syncing");
  const ok = chip({});
  assert.deepEqual([ok.state, ok.label, ok.health, ok.fix], ["ok", "Dec 2", null, false]);
  assert.equal(chip({ last_synced_at: null }).label, "new");
}

/** Runs every group of checks. */
async function main() {
  await checkLinkToken();
  await checkRepair();
  checkChips();
  console.log("reconnect: all checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
