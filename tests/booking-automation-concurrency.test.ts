import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

// Database in memoria con gli stessi indici univoci della migrazione.
const db = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, nextId: 0 }));
const afterTasks = vi.hoisted(() => [] as Array<() => unknown>);

const UNIQUE_KEYS: Record<string, string[]> = {
  actions: ["organization_id", "booking_id", "action_type", "action_date"],
  action_checklist: ["action_id", "item"],
};

class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private op: "select" | "insert" | "delete" = "select";
  private payload: Row[] = [];
  private wantsSingle = false;

  constructor(private table: string) {}

  select() { return this; }
  order() { return this; }
  single() { this.wantsSingle = true; return this; }
  eq(column: string, value: unknown) { this.filters.push((r) => r[column] === value); return this; }
  in(column: string, values: unknown[]) { this.filters.push((r) => values.includes(r[column])); return this; }
  not(column: string) { this.filters.push((r) => r[column] !== null && r[column] !== undefined); return this; }
  insert(payload: Row | Row[]) { this.op = "insert"; this.payload = Array.isArray(payload) ? payload : [payload]; return this; }
  delete() { this.op = "delete"; return this; }

  private run() {
    const rows = (db.tables[this.table] ??= []);
    const matches = (r: Row) => this.filters.every((f) => f(r));

    if (this.op === "insert") {
      const keys = UNIQUE_KEYS[this.table];
      const clash = keys && this.payload.some((p) => rows.some((r) => keys.every((k) => r[k] === p[k])));
      if (clash) return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
      const created = this.payload.map((p) => ({ id: `id-${++db.nextId}`, ...p }));
      rows.push(...created);
      return { data: this.wantsSingle ? created[0] : created, error: null };
    }
    if (this.op === "delete") {
      db.tables[this.table] = rows.filter((r) => !matches(r));
      return { data: null, error: null };
    }
    return { data: rows.filter(matches), error: null };
  }

  then<T>(resolve: (value: ReturnType<FakeQuery["run"]>) => T, reject?: (reason: unknown) => T) {
    return Promise.resolve().then(() => this.run()).then(resolve, reject);
  }
}

vi.mock("@/lib/supabaseAdmin", () => ({ supabaseAdmin: () => ({ from: (table: string) => new FakeQuery(table) }) }));
vi.mock("@/lib/organizationContext", () => ({ resolveOrganizationId: async (id?: string) => id ?? "org-1" }));
vi.mock("@/lib/stock", () => ({ syncShoppingAction: vi.fn(async () => undefined) }));
vi.mock("next/server", () => ({ after: (task: () => unknown) => { afterTasks.push(task); } }));

import { scheduleBookingDomainResync, syncBookingAutomations } from "@/lib/booking-automation";

function duplicatesBy(table: string, keys: string[]): number {
  const rows = db.tables[table] ?? [];
  return rows.length - new Set(rows.map((r) => keys.map((k) => String(r[k])).join("|"))).size;
}

beforeEach(() => {
  db.tables = {
    bookings: [{ id: "booking-1", organization_id: "org-1", check_in: "2026-12-06", check_out: "2026-12-07" }],
  };
  db.nextId = 0;
  afterTasks.length = 0;
});

describe("syncBookingAutomations in parallelo", () => {
  it("non fallisce e non duplica azioni e checklist quando due esecuzioni si sovrappongono", async () => {
    await Promise.all([syncBookingAutomations("org-1"), syncBookingAutomations("org-1")]);

    expect(db.tables.actions.map((a) => a.action_type).sort()).toEqual(["BIANCHERIA", "PULIZIA"]);
    expect(duplicatesBy("action_checklist", ["action_id", "item"])).toBe(0);
    expect(db.tables.action_checklist.length).toBeGreaterThan(0);
  });
});

describe("scheduleBookingDomainResync", () => {
  it("affida la sincronizzazione ad after(), così il server la porta a termine dopo la risposta", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);

    scheduleBookingDomainResync("bookings.update", { bookingId: "booking-1" }, "org-1");

    expect(afterTasks).toHaveLength(1);
    expect(db.tables.actions ?? []).toHaveLength(0);

    await afterTasks[0]();
    expect(db.tables.actions.length).toBeGreaterThan(0);
  });
});
