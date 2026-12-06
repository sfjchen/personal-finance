/**
 * Finishes an update-mode Link session ("Fix" on the Accounts page). The bank has just accepted the owner's sign-in
 * or consent, so the Item is set back to active with its error and any webhook warning cleared, its consent date
 * is reread, its webhook URL is set again in production, and that 1 Item is synced right away. The answer carries
 * the sync's error, if any.
 */
import { NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth";
import { plaidClient, plaidEnv } from "@/lib/plaid";
import { webhookUrl } from "@/lib/link-token";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncItem } from "@/lib/pipeline/sync";
import { repairItem } from "@/lib/pipeline/repair";

export const runtime = "nodejs";
export const maxDuration = 300;

/** POST { item_id } → { ok, error? } after the Item is reset and synced. */
export async function POST(req: Request) {
  if (!(await isAuthorizedRequest(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { item_id } = (await req.json().catch(() => ({}))) as { item_id?: string };
  if (!item_id) return NextResponse.json({ error: "item_id required" }, { status: 400 });

  const db = createAdminClient();
  const { data: stored } = await db.from("plaid_items").select("*").eq("item_id", item_id).neq("status", "removed")
      .maybeSingle();
  if (!stored) return NextResponse.json({ error: "item not found" }, { status: 404 });
  try {
    const result = await repairItem(db, stored, plaidClient(), (d, item) => syncItem(d, item, "manual"),
      webhookUrl(plaidEnv(), process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"));
    return NextResponse.json({ ok: !result.error, error: result.error });
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error_message?: string } }; message?: string };
    return NextResponse.json({ error: err.response?.data?.error_message ?? err.message ?? "repair failed" },
      { status: 500 });
  }
}
