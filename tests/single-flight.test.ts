import { describe, expect, it, vi } from "vitest";
import { createSingleFlight } from "@/lib/single-flight";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("createSingleFlight", () => {
  it("ignora il secondo tocco mentre il primo salvataggio è in corso", async () => {
    const run = createSingleFlight();
    const gate = deferred();
    const save = vi.fn(() => gate.promise);

    const first = run("booking-1", save);
    const second = run("booking-1", save);
    gate.resolve();
    await Promise.all([first, second]);

    expect(save).toHaveBeenCalledTimes(1);
  });

  it("permette un nuovo salvataggio dopo che il precedente è finito, anche se è fallito", async () => {
    const run = createSingleFlight();
    const save = vi.fn().mockRejectedValueOnce(new Error("rete")).mockResolvedValue(undefined);

    await expect(run("booking-1", save)).rejects.toThrow("rete");
    await run("booking-1", save);

    expect(save).toHaveBeenCalledTimes(2);
  });

  it("non blocca il salvataggio di un'altra prenotazione", async () => {
    const run = createSingleFlight();
    const gate = deferred();
    const save = vi.fn(() => gate.promise);

    const first = run("booking-1", save);
    const second = run("booking-2", save);
    gate.resolve();
    await Promise.all([first, second]);

    expect(save).toHaveBeenCalledTimes(2);
  });
});
