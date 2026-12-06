/**
 * Core of the Fix (update mode) flow once Plaid Link succeeds: the bank has just accepted the owner's sign-in or
 * consent, so the Item's error and any webhook warning are cleared, its webhook URL is set again in production
 * (update mode leaves it as it was) and that 1 Item is synced. The module is plain
 * (not `server-only`) and takes the Plaid client and the sync as arguments, so `scripts/test-reconnect.ts` drives
 * it with fakes; `/api/plaid/repair` passes the real ones.
 */
import type { ItemGetRequest, ItemGetResponse, ItemWebhookUpdateRequest, ItemWebhookUpdateResponse } from "plaid";
import type { AdminClient } from "@/lib/supabase/admin";
import type { SyncResult } from "@/lib/pipeline/sync";
import { openToken } from "@/lib/crypto";
import type { Tables } from "@/types/database";

type Item = Tables<"plaid_items">;

/** The Plaid calls the repair makes; `PlaidApi` satisfies it. */
export interface RepairClient {
  itemGet(req: ItemGetRequest): Promise<{ data: ItemGetResponse }>;
  itemWebhookUpdate(req: ItemWebhookUpdateRequest): Promise<{ data: ItemWebhookUpdateResponse }>;
}

/**
 * Sets the Item back to active with error_code and error_message cleared (warnings such as PENDING_EXPIRATION live
 * in those columns, D18), rereads its consent date, then syncs it from the updated row so the sync starts with no
 * sticky warning left. With `webhook` (production), an Item whose webhook differs is pointed at that URL with
 * /item/webhook/update, since an Item linked before webhooks or under an old domain would otherwise stay silent;
 * a failure there is logged and does not block the repair. Throws when /item/get or the row update fails, before
 * any sync.
 */
export async function repairItem(
  db: AdminClient, stored: Item, plaid: RepairClient, sync: (db: AdminClient, item: Item) => Promise<SyncResult>,
  webhook?: string,
): Promise<SyncResult> {
  const access_token = openToken(stored.access_token);
  const { data } = await plaid.itemGet({ access_token });
  if (webhook && data.item.webhook !== webhook) {
    await plaid.itemWebhookUpdate({ access_token, webhook }).catch((e: { message?: string }) =>
      console.error("[repair] webhook update failed:", e.message));
  }
  const { data: item, error } = await db.from("plaid_items")
      .update({ status: "active", error_code: null, error_message: null,
        consent_expires_at: data.item.consent_expiration_time ?? null })
      .eq("id", stored.id).select("*").single();
  if (error || !item) throw error ?? new Error("item update failed");
  return sync(db, item);
}
