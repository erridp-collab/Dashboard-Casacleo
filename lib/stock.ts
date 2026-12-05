import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { isUniqueViolation } from "@/lib/db-errors";
import { getProductId, getProductQuantity, resolveProductSchema } from "@/lib/products-schema";
import { applyProductQuantityDeltas } from "@/lib/product-quantity";
import { resolveOrganizationId } from "@/lib/organizationContext";
import { isQuantityManagedRefillProduct, type StockStatus } from "@/lib/refill";
import { parseLocalDateIT, todayLocalIT } from "@/lib/localDate";
import { LINEN_ROLES, LINEN_ROLE_VALUES, isLinenRole, type LinenRole } from "@/lib/linen-roles";

export type StockProduct = {
  id: string;
  name: string;
  category?: string | null;
  quantity: number;
  threshold: number;
  consumption_per_checkout?: number;
  unit: string | null;
  stock_status?: StockStatus | null;
};

function normalizeProductName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function toFixedNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function bookingDays(checkIn: string, checkOut: string): number {
  const start = parseLocalDateIT(checkIn);
  const end = parseLocalDateIT(checkOut);
  if (!start || !end) return 0;
  const diffMs = end.getTime() - start.getTime();
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / (24 * 60 * 60 * 1000));
}

export function getBookingConsumptionMap(checkIn: string, checkOut: string, guests: number): Map<string, number> {
  const days = bookingDays(checkIn, checkOut);
  const parsedGuests = Number.isFinite(guests) ? guests : 0;
  const consumptions = new Map<string, number>();

  if (days <= 0 || parsedGuests <= 0) return consumptions;

  // Linen rule per checkout: every 2 guests consume 1 set.
  // 1 set = 2 towels per type + 1 full bed set.
  const setCount = Math.ceil(parsedGuests / 2);
  consumptions.set("asciugamani bidet", setCount * 2);
  consumptions.set("asciugamani doccia", setCount * 2);
  consumptions.set("asciugamani corpo", setCount * 2);
  consumptions.set("set letto estivo", setCount);

  return consumptions;
}

export function getLinenRoleConsumptionMap(guests: number): Map<LinenRole, number> {
  const map = new Map<LinenRole, number>();
  if (guests <= 0) return map;
  for (const role of LINEN_ROLES) {
    const qty = role.consumption(guests);
    if (qty > 0) map.set(role.value, qty);
  }
  return map;
}

export function shoppingDetails(products: StockProduct[]): string {
  const rows = products.map((p) => {
    if (p.stock_status === "TERMINATO") return `- ${p.name}: finito`;
    if (p.stock_status === "A_META") return `- ${p.name}: a metà`;
    const unit = p.unit ? ` ${p.unit}` : "";
    return `- ${p.name}: ${p.quantity}${unit}`;
  });
  return `Prodotti da reintegrare:\n${rows.join("\n")}`;
}

export function shouldIncludeInShoppingList(product: Pick<StockProduct, "name" | "unit"> & { category?: string | null; linen_role?: string | null }): boolean {
  if (product.linen_role && LINEN_ROLE_VALUES.has(product.linen_role)) return false;

  const category = String(product.category ?? "").toUpperCase();
  const name = String(product.name ?? "").toUpperCase();

  if (name === "LENZUOLO SOTTO EXTRA") {
    return false;
  }

  // Biancheria/tessili are managed by LAVATRICI flow, not SPESA.
  if (
    category === "ASCIUGAMANI E BAGNO" ||
    category === "LENZUOLA E COPERTE" ||
    category === "TESSILI E BIANCHERIA"
  ) {
    return false;
  }
  if (
    name.includes("ASCIUGAMANI") ||
    name.includes("LENZUO") ||
    name.includes("FEDER") ||
    name.includes("COPRIPIUM") ||
    name.includes("TAPPETINI") ||
    name.includes("PIUMINO")
  ) {
    return false;
  }

  return true;
}

async function findPendingShoppingIds(organizationId: string): Promise<string[]> {
  const supabase = supabaseAdmin();
  let { data, error } = await supabase
    .from("actions")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("action_type", "SPESA")
    .eq("status", "DA_FARE")
    .is("booking_id", null)
    .order("created_at", { ascending: true });

  // Backward-compatible fallback when actions.created_at is not present.
  if (error?.code === "42703" && String(error.message ?? "").includes("created_at")) {
    const retry = await supabase
      .from("actions")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("action_type", "SPESA")
      .eq("status", "DA_FARE")
      .is("booking_id", null);
    data = retry.data;
    error = retry.error;
  }

  if (error) throw new Error(error.message);
  return (data ?? []).map((a) => String(a.id)).filter(Boolean);
}

/**
 * Può esistere una sola SPESA aperta per organizzazione (indice univoco): prima
 * di riaprirne una completata va rimossa quella aperta, che la sostituisce.
 */
export async function releasePendingShoppingSlot(actionId: string, organizationId: string): Promise<void> {
  const supabase = supabaseAdmin();
  const { data, error } = await supabase
    .from("actions")
    .select("action_type")
    .eq("organization_id", organizationId)
    .eq("id", actionId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (String(data?.action_type ?? "").toUpperCase() !== "SPESA") return;

  const otherIds = (await findPendingShoppingIds(organizationId)).filter((id) => id !== actionId);
  if (otherIds.length === 0) return;

  const { error: deleteErr } = await supabase.from("actions").delete().eq("organization_id", organizationId).in("id", otherIds);
  if (deleteErr) throw new Error(deleteErr.message);
}

async function upsertShoppingAction(
  existingIds: string[],
  today: string,
  details: string,
  organizationId: string,
): Promise<void> {
  const supabase = supabaseAdmin();

  if (existingIds.length === 0) {
    const { error } = await supabase.from("actions").insert({
      booking_id: null,
      organization_id: organizationId,
      action_date: today,
      action_type: "SPESA",
      status: "DA_FARE",
      details,
      amount: 0,
    });
    if (!error) return;
    if (!isUniqueViolation(error)) throw new Error(error.message);

    // Un'altra sincronizzazione in parallelo l'ha appena creata: aggiorniamo quella.
    const createdIds = await findPendingShoppingIds(organizationId);
    if (createdIds.length > 0) await upsertShoppingAction(createdIds, today, details, organizationId);
    return;
  }

  const primaryId = String(existingIds[0]);
  const updateVariants: Record<string, unknown>[] = [
    { action_date: today, details },
    { action_date: today },
    { details },
  ];

  let updated = false;
  for (const payload of updateVariants) {
    const updateErr = await supabase
      .from("actions")
      .update(payload)
      .eq("organization_id", organizationId)
      .eq("id", primaryId);
    if (!updateErr.error) {
      updated = true;
      break;
    }
  }
  if (!updated) throw new Error("Unable to update existing SPESA action");

  if (existingIds.length > 1) {
    const extraIds = existingIds.slice(1);
    const { error: cleanupErr } = await supabase.from("actions").delete().in("id", extraIds);
    if (cleanupErr) throw new Error(cleanupErr.message);
  }
}

export async function syncShoppingAction(organizationId?: string): Promise<void> {
  const supabase = supabaseAdmin();
  const resolvedOrganizationId = await resolveOrganizationId(organizationId);
  if (!resolvedOrganizationId) throw new Error("Unable to resolve organization");
  const schema = await resolveProductSchema(supabase);

  const { data, error } = await supabase
    .from("products")
    .select(`${schema.idColumn}, name, category, ${schema.quantityColumn}, threshold, unit, stock_status`)
    .eq("organization_id", resolvedOrganizationId)
    .order("name", { ascending: true });

  if (error) throw new Error(error.message);

  const products: StockProduct[] = (data ?? []).map((raw) => {
    const row = raw as Record<string, unknown>;
    return {
      id: getProductId(row, schema),
      name: String(row.name ?? ""),
      quantity: getProductQuantity(row, schema),
      threshold: toFixedNumber(row.threshold, 0),
      unit: row.unit === null || row.unit === undefined ? null : String(row.unit),
      category: row.category === null || row.category === undefined ? null : String(row.category),
      stock_status: row.stock_status === null || row.stock_status === undefined ? null : row.stock_status as StockStatus,
    };
  });

  const lowStock = products.filter((p) => {
    if (!shouldIncludeInShoppingList(p)) return false;
    if (p.stock_status === "A_META" || p.stock_status === "TERMINATO") return true;
    return p.stock_status === null && p.quantity <= p.threshold;
  });
  const existingIds = await findPendingShoppingIds(resolvedOrganizationId);

  if (lowStock.length === 0) {
    if (existingIds.length > 0) {
      const { error: deleteErr } = await supabase.from("actions").delete().eq("organization_id", resolvedOrganizationId).in("id", existingIds);
      if (deleteErr) throw new Error(deleteErr.message);
    }
    return;
  }

  const today = todayLocalIT();
  const details = shoppingDetails(lowStock);
  await upsertShoppingAction(existingIds, today, details, resolvedOrganizationId);
}

export async function applyBookingConsumptions(checkIn: string, checkOut: string, guests: number): Promise<void> {
  await applyBookingConsumptionDelta(checkIn, checkOut, guests, 1);
}

export async function applyBookingConsumptionDelta(
  checkIn: string,
  checkOut: string,
  guests: number,
  direction: 1 | -1,
  organizationId?: string,
): Promise<void> {
  const consumptionByName = getBookingConsumptionMap(checkIn, checkOut, guests);
  const consumptionByRole = getLinenRoleConsumptionMap(guests);

  const supabase = supabaseAdmin();
  const resolvedOrganizationId = await resolveOrganizationId(organizationId);
  if (!resolvedOrganizationId) throw new Error("Unable to resolve organization");
  const schema = await resolveProductSchema(supabase);
  const { data, error } = await supabase
    .from("products")
    .select(`${schema.idColumn}, name, category, ${schema.quantityColumn}, consumption_per_checkout, linen_role`)
    .eq("organization_id", resolvedOrganizationId);
  if (error) throw new Error(error.message);

  const deltas: Array<{ id: string; currentQty: number; delta: number }> = [];
  for (const raw of data ?? []) {
    const row = raw as Record<string, unknown>;
    const rawName = String(row.name ?? "");
    const normalized = normalizeProductName(rawName);
    const category = row.category === null || row.category === undefined ? null : String(row.category);
    const rawRole = row.linen_role;

    let consume = 0;

    if (isLinenRole(rawRole)) {
      consume = consumptionByRole.get(rawRole) ?? 0;
    } else {
      consume = consumptionByName.get(normalized) ?? 0;
    }

    const perCheckoutConsume = isQuantityManagedRefillProduct({ name: rawName, category })
      ? toFixedNumber(row.consumption_per_checkout, 0)
      : 0;
    consume += Math.max(0, perCheckoutConsume);

    if (consume <= 0) continue;

    const productId = getProductId(row, schema);
    if (!productId) continue;

    const currentQty = getProductQuantity(row, schema);
    deltas.push({
      id: productId,
      currentQty,
      delta: Number((-consume * direction).toFixed(2)),
    });
  }

  await applyProductQuantityDeltas(supabase, schema, deltas, {
    floorAtZero: true,
  });

  await syncShoppingAction(resolvedOrganizationId);
}
