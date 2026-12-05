/**
 * Esegue al massimo un task alla volta per chiave: le chiamate arrivate mentre
 * il precedente è in corso (es. doppio tocco su "Salva") vengono ignorate.
 */
export function createSingleFlight() {
  const inFlight = new Set<string>();

  return async function run(key: string, task: () => Promise<unknown>): Promise<void> {
    if (inFlight.has(key)) return;
    inFlight.add(key);
    try {
      await task();
    } finally {
      inFlight.delete(key);
    }
  };
}
