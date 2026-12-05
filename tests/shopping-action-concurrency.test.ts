import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

// Database in memoria con lo stesso indice univoco della migrazione: al massimo
// una SPESA "DA_FARE" senza prenotazione per organizzazione.
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  inserts: [] as Record<string, unknown>[],
  nextId: 0,
}));

const isPendingShopping = (r: Row) => r.action_type === "SPESA" && r.status === "DA_FARE" && !r.booking_id;

class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private op: "select" | "insert" | "update" | "delete" = "select";
  private payload: Row = {};
  private wantsSingle = false;

  constructor(private table: string) {}

  select() { return this; }
  order() { return this; }
  maybeSingle() { this.wantsSingle = true; return this; }
  eq(column: string, value: unknown) { this.filters.push((r) => r[column] === value); return this; }
  neq(column: string, value: unknown) { this.filters.push((r) => r[column] !== value); return this; }
  is(column: string, value: unknown) { this.filters.push((r) => (r[column] ?? null) === value); return this; }
  in(column: string, values: unknown[]) { this.filters.push((r) => values.includes(r[column])); return this; }
  insert(payload: Row) { this.op = "insert"; this.payload = payload; return this; }
  update(payload: Row) { this.op = "update"; this.payload = payload; return this; }
  delete() { this.op = "delete"; return this; }

  private run() {
    const rows = (db.tables[this.table] ??= []);
    const matches = (r: Row) => this.filters.every((f) => f(r));

    if (this.op === "insert") {
      db.inserts.push(this.payload);
      if (isPendingShopping(this.payload) && rows.some((r) => isPendingShopping(r) && r.organization_id === this.payload.organization_id)) {
        return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
      }
      rows.push({ id: `id-${++db.nextId}`, ...this.payload });
      return { data: null, error: null };
    }
    if (this.op === "update") {
      rows.filter(matches).forEach((r) => Object.assign(r, this.payload));
      return { data: null, error: null };
    }
    if (this.op === "delete") {
      db.tables[this.table] = rows.filter((r) => !matches(r));
      return { data: null, error: null };
    }
    const found = rows.filter(matches).map((r) => ({ ...r }));
    return { data: this.wantsSingle ? (found[0] ?? null) : found, error: null };
  }

  then<T>(resolve: (value: ReturnType<FakeQuery["run"]>) => T, reject?: (reason: unknown) => T) {
    return Promise.resolve().then(() => this.run()).then(resolve, reject);
  }
}

vi.mock("@/lib/supabaseAdmin", () => ({ supabaseAdmin: () => ({ from: (table: string) => new FakeQuery(table) }) }));
vi.mock("@/lib/organizationContext", () => ({ resolveOrganizationId: async (id?: string) => id ?? "org-1" }));
vi.mock("@/lib/products-schema", () => ({
  resolveProductSchema: async () => ({ idColumn: "id", quantityColumn: "quantity" }),
  getProductId: (row: Row) => String(row.id),
  getProductQuantity: (row: Row) => Number(row.quantity),
}));

import { releasePendingShoppingSlot, syncShoppingAction } from "@/lib/stock";

const shopping = (id: string, status: string, organizationId = "org-1"): Row => ({
  id, organization_id: organizationId, booking_id: null, action_type: "SPESA", status,
});

beforeEach(() => {
  db.tables = {
    products: [{ id: "p-1", organization_id: "org-1", name: "Caffe", category: "Caffe", quantity: 0, threshold: 2, unit: "pz", stock_status: null }],
    actions: [],
  };
  db.inserts = [];
  db.nextId = 0;
});

describe("syncShoppingAction in parallelo", () => {
  it("lascia una sola spesa aperta e non fallisce quando due esecuzioni si sovrappongono", async () => {
    await Promise.all([syncShoppingAction("org-1"), syncShoppingAction("org-1")]);

    expect(db.tables.actions).toHaveLength(1);
    expect(db.tables.actions[0].details).toContain("Caffe");
  });

  it("non ritenta mai l'inserimento senza organization_id", async () => {
    await Promise.all([syncShoppingAction("org-1"), syncShoppingAction("org-1")]);

    expect(db.inserts.every((row) => row.organization_id === "org-1")).toBe(true);
  });
});

describe("releasePendingShoppingSlot", () => {
  it("rimuove l'altra spesa aperta prima di riaprirne una completata", async () => {
    db.tables.actions = [shopping("fatta", "FATTO"), shopping("aperta", "DA_FARE"), shopping("altra-org", "DA_FARE", "org-2")];

    await releasePendingShoppingSlot("fatta", "org-1");

    expect(db.tables.actions.map((a) => a.id)).toEqual(["fatta", "altra-org"]);
  });

  it("non tocca la spesa aperta se l'azione riaperta non è una spesa", async () => {
    db.tables.actions = [{ ...shopping("pulizia", "FATTO"), action_type: "PULIZIA" }, shopping("aperta", "DA_FARE")];

    await releasePendingShoppingSlot("pulizia", "org-1");

    expect(db.tables.actions).toHaveLength(2);
  });
});
