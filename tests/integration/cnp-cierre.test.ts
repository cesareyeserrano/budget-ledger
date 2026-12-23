// @vitest-environment jsdom
/**
 * Feature cambio-no-se-pierde — cerrar o reabrir el mes desde una página atrasada se reintenta solo,
 * y solo si el mes que el usuario confirmó sigue siendo el que toca (FR-3604).
 * TCs: TC-CNP-040h · 041e · 042f · 043f · 044f · 111e · 122f.
 *
 * El servidor falso decide qué mes cierra con su propio reloj, como el de verdad: recibe solo la revisión.
 */
import { afterEach, describe, expect, it } from "vitest";
import { nextClosable } from "@/domain/closure";
import type { LedgerState, PeriodKey } from "@/domain/types";
import {
  ARRIENDO, CONFLICTO, GMV, M, PREV, delay, libro, limpiar, presupuesto, servidorFalso, storeHidratado,
} from "../helpers/cnp-servidor";

afterEach(limpiar);

const AGOSTO_15 = new Date(2026, 7, 15, 10, 0);
const SEPTIEMBRE_15 = new Date(2026, 8, 15, 10, 0);
const frontera = (s: LedgerState) => s.closure?.closedThrough ?? null;
type Store = Awaited<ReturnType<typeof storeHidratado>>;
/** El mes que la pantalla ofrece cerrar: la misma expresión con la que se rotula el botón. */
const ofrecido = (store: Store, actual: PeriodKey) => nextClosable(store.getState().data, actual, store.getState().activePeriods());
const otroPresupuesto = (s: LedgerState): LedgerState => ({ ...s, budgets: { ...s.budgets, [ARRIENDO]: { [M]: 900_000 } } });

describe("cambio-no-se-pierde · FR-3604 el cierre desde una página atrasada", () => {
  /** @aitri-trace FR-ID: FR-3604, US-ID: US-3604, AC-ID: AC-3604a, TC-ID: TC-CNP-040h */
  it("TC-CNP-040h: cerrar Julio 2026 desde una página atrasada se reintenta y cierra", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    expect(ofrecido(store, M)).toBe(PREV);
    api.otraSesion(otroPresupuesto); // → 7
    api.log.length = 0;

    await store.getState().closeMonth();

    expect(api.log.map((p) => `${p.metodo} ${p.ruta} ${p.status}`)).toEqual([
      "POST /api/v1/closure 409", "GET /api/v1/ledger 200", "POST /api/v1/closure 200",
    ]);
    expect(frontera(api.stored)).toBe(PREV);
    expect(frontera(store.getState().data)).toBe(PREV);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(900_000);
    expect(store.getState().toast).toBe("Julio 2026 cerrado.");
  });

  /** @aitri-trace FR-ID: FR-3604, US-ID: US-3604, AC-ID: AC-3604b, TC-ID: TC-CNP-041e */
  it("TC-CNP-041e: reabrir Julio 2026 desde una página atrasada se reintenta y reabre", async () => {
    const api = servidorFalso({ ...libro(), closure: { closedThrough: PREV, reopened: null } });
    const store = await storeHidratado(AGOSTO_15);
    expect(frontera(store.getState().data)).toBe(PREV);
    api.otraSesion(otroPresupuesto);
    api.log.length = 0;

    await store.getState().reopenMonth();

    expect(api.log.map((p) => `${p.metodo} ${p.ruta} ${p.status}`)).toEqual([
      "DELETE /api/v1/closure 409", "GET /api/v1/ledger 200", "DELETE /api/v1/closure 200",
    ]);
    expect(api.stored.closure?.reopened).toBe(PREV);
    expect(frontera(api.stored)).not.toBe(PREV); // Julio ya no está cerrado
    expect(store.getState().data.closure?.reopened).toBe(PREV);
    expect(store.getState().toast).toBe("Julio 2026 reabierto: ya puedes corregirlo.");
  });

  /** @aitri-trace FR-ID: FR-3604, US-ID: US-3604, AC-ID: AC-3604c, TC-ID: TC-CNP-042f */
  it("TC-CNP-042f: si otra sesión ya cerró Julio, confirmar «Cerrar Julio» no cierra Agosto", async () => {
    const api = servidorFalso();
    api.periodoActual = "2026-09"; // con el reloj en septiembre, el servidor SÍ podría cerrar agosto
    const store = await storeHidratado(SEPTIEMBRE_15);
    expect(ofrecido(store, "2026-09")).toBe(PREV);
    api.otraSesion((s) => ({ ...s, closure: { closedThrough: PREV, reopened: null } })); // → 7
    api.log.length = 0;

    await store.getState().closeMonth();

    expect(api.cierres()).toHaveLength(1); // el 409, y ningún reintento
    expect(frontera(api.stored)).toBe(PREV); // Agosto NO se cerró
    expect(store.getState().toast).toBe("Julio 2026 ya estaba cerrado.");
    expect(frontera(store.getState().data)).toBe(PREV); // la pantalla trae la frontera del servidor
  });

  /** @aitri-trace FR-ID: FR-3604, US-ID: US-3604, AC-ID: AC-3604a, TC-ID: TC-CNP-043f */
  it("TC-CNP-043f: con 409 en cada intento el cierre se reintenta 3 veces y avisa", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.siempre409 = true;
    api.log.length = 0;

    await store.getState().closeMonth();
    await delay(20);

    expect(api.cierres().map((p) => p.status)).toEqual([409, 409, 409, 409]); // 1 + 3 reintentos
    expect(frontera(api.stored)).toBeNull();
    expect(frontera(store.getState().data)).toBeNull();
    expect(store.getState().toast).toBe(CONFLICTO);
  });

  /** @aitri-trace FR-ID: FR-3604, US-ID: US-3604, AC-ID: AC-3604c, TC-ID: TC-CNP-044f */
  it("TC-CNP-044f: si otra sesión cambió el mes de inicio, el cierre no se reintenta", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    expect(ofrecido(store, M)).toBe(PREV);
    // La otra sesión declara que la historia empieza en junio: el mes cerrable pasa a ser junio.
    api.otraSesion((s) => ({ ...s, startMonth: "2026-06", openingBalance: 0 }));
    api.log.length = 0;

    await store.getState().closeMonth();

    expect(ofrecido(store, M)).toBe("2026-06"); // ya al día, la pantalla ofrece otro mes
    expect(api.cierres()).toHaveLength(1);
    expect(frontera(api.stored)).toBeNull(); // nada quedó cerrado
    expect(store.getState().toast).toBe(CONFLICTO);
  });
});

describe("cambio-no-se-pierde · el reintento del cierre no rompe lo demás", () => {
  /** @aitri-trace FR-ID: NFR-3605, TC-ID: TC-CNP-111e */
  it("TC-CNP-111e: el reintento del cierre solo usa las rutas de cierre", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.otraSesion(otroPresupuesto);
    api.log.length = 0;

    await store.getState().closeMonth();
    await delay(20);

    expect(frontera(api.stored)).toBe(PREV);
    expect([...new Set(api.log.map((p) => `${p.metodo} ${p.ruta}`))].sort()).toEqual(["GET /api/v1/ledger", "POST /api/v1/closure"]);
    expect(api.puts()).toHaveLength(0); // el libro no se guardó por este motivo
  });

  /** @aitri-trace FR-ID: NFR-3606, TC-ID: TC-CNP-122f */
  it("TC-CNP-122f: el cierre no sale mientras hay un guardado en vuelo, tampoco al reintentar", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.cine ? { ...n, name: "Cine y teatro" } : n)) })); // → 7
    api.maxPeticionesALaVez = 0;
    api.log.length = 0;
    const soltar = api.retenerPut();
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000); // PUT retenido, en vuelo

    const cierre = store.getState().closeMonth();
    await delay(40);
    expect(api.cierres()).toHaveLength(0); // no se llama mientras el PUT no resuelve
    soltar();
    await cierre;
    await delay(40);

    // El guardado recibió 409 y se reaplicó; después salió el cierre. Nunca dos peticiones a la vez.
    expect(api.maxPeticionesALaVez).toBe(1);
    const orden = api.log.map((p) => `${p.metodo} ${p.ruta} ${p.status}`);
    expect(orden.indexOf("POST /api/v1/closure 200")).toBeGreaterThan(orden.indexOf("PUT /api/v1/ledger 200"));
    expect(frontera(api.stored)).toBe(PREV);
    expect(presupuesto(api.stored, ARRIENDO)).toBe(1_000_000);
  });
});
