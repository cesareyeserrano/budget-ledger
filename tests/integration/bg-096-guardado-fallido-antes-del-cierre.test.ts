// @vitest-environment jsdom
/**
 * BG-096 — un guardado que falló no se descarta en silencio al cerrar el mes ni al cambiar el modo de
 * periodo.
 *
 * Un PUT del libro que falla por red o 5xx deja la edición en pantalla con el aviso de red, y nadie la
 * reintenta mientras el canal en vivo siga conectado. Si el usuario cerraba el mes, el servidor lo
 * cerraba con las cifras SIN esa edición (y el reintento posterior se rechazaba por mes cerrado), o
 * respondía `unbalanced_cells` y la recarga en modo `converge` borraba la edición de la pantalla junto
 * con el aviso. Cambiar el modo de periodo la borraba igual. Ahora, antes de cerrar o de cambiar el
 * modo, lo que no se pudo guardar se reintenta una vez: si llega, la operación sigue sobre cifras que
 * la llevan; si no, la operación no se hace y se dice por qué.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARRIENDO, M, PREV, delay, limpiar, presupuesto, servidorFalso, storeHidratado,
} from "../helpers/cnp-servidor";

afterEach(limpiar);

const AGOSTO_15 = new Date(2026, 7, 15, 10, 0);
const NO_CERRO = "Tu último cambio no se pudo guardar, así que el mes no se cerró. Revisa la conexión y vuelve a intentarlo.";

/** El cierre del servidor responde «hay celdas que no cuadran», como cuando la celda la descuadró otra sesión. */
function cierreDescuadrado(): void {
  const base = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    if (new URL(String(url), "http://localhost").pathname === "/api/v1/closure" && init?.method === "POST") {
      return new Response(JSON.stringify({ error: { code: "closure_rejected", detail: { reason: "unbalanced_cells" } } }), {
        status: 422, headers: { "content-type": "application/json" },
      });
    }
    return base(url as RequestInfo, init);
  }));
}

describe("BG-096 · un guardado fallido no se pierde al cerrar el mes ni al cambiar el modo", () => {
  it("BG-096-a: el cierre reintenta antes el guardado fallido y cierra el mes con la edición dentro", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.proximoPut = { status: 500 };
    store.getState().setLeafAmount(ARRIENDO, PREV, "budget", 555_000);
    await delay(20);
    expect(store.getState().storageError).toBe("network");
    expect(presupuesto(api.stored, ARRIENDO, PREV)).toBeUndefined();
    api.log.length = 0;

    await store.getState().closeMonth();

    // Primero el guardado, después el cierre: el servidor cierra julio con la cifra tecleada.
    expect(api.log.map((p) => `${p.metodo} ${p.ruta} ${p.status}`)).toEqual([
      "PUT /api/v1/ledger 200", "POST /api/v1/closure 200",
    ]);
    expect(presupuesto(api.stored, ARRIENDO, PREV)).toBe(555_000);
    expect(api.stored.closure?.closedThrough).toBe(PREV);
    expect(presupuesto(store.getState().data, ARRIENDO, PREV)).toBe(555_000);
    expect(store.getState().storageError).toBeNull();
    expect(store.getState().toast).toBe("Julio 2026 cerrado.");
  });

  it("BG-096-b: si el reintento vuelve a fallar no se cierra nada, la edición sigue y se dice por qué", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.proximoPut = { status: 500 };
    store.getState().setLeafAmount(ARRIENDO, PREV, "budget", 555_000);
    await delay(20);
    api.putsSinRed = 1; // el reintento tampoco llega
    api.log.length = 0;

    await store.getState().closeMonth();

    expect(api.cierres()).toHaveLength(0);
    expect(api.puts()).toHaveLength(1); // un solo reintento, no un bucle
    expect(api.stored.closure?.closedThrough ?? null).toBeNull();
    expect(presupuesto(store.getState().data, ARRIENDO, PREV)).toBe(555_000);
    expect(store.getState().storageError).toBe("network");
    expect(store.getState().toast).toBe(NO_CERRO);

    // Con la red de vuelta, el siguiente intento guarda y cierra.
    api.log.length = 0;
    await store.getState().closeMonth();
    expect(api.log.map((p) => `${p.metodo} ${p.status}`)).toEqual(["PUT 200", "POST 200"]);
    expect(presupuesto(api.stored, ARRIENDO, PREV)).toBe(555_000);
  });

  it("BG-096-c: con el cierre rechazado por celdas descuadradas, la edición ya guardada sobrevive a la recarga", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.proximoPut = { status: 500 };
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 555_000);
    await delay(20);
    cierreDescuadrado();
    api.log.length = 0;

    await store.getState().closeMonth();

    expect(presupuesto(api.stored, ARRIENDO)).toBe(555_000);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(555_000);
    expect(store.getState().storageError).toBeNull();
    expect(store.getState().toast).toBe("No se pudo cerrar: hay celdas que no cuadran con sus movimientos.");
  });

  it("BG-096-d: cambiar el modo de periodo reintenta antes el guardado fallido y la edición queda tras la recarga", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.proximoPut = { status: 500 };
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 555_000);
    await delay(20);
    api.log.length = 0;

    const res = await store.getState().applyPeriodMode({ mode: "month" });

    expect(res).toEqual({ ok: true });
    expect(api.log.map((p) => `${p.metodo} ${p.ruta} ${p.status}`).slice(0, 2)).toEqual([
      "PUT /api/v1/ledger 200", "PUT /api/v1/ledger/cycles 200",
    ]);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(555_000);
    expect(store.getState().storageError).toBeNull();
  });

  it("BG-096-e: si el reintento falla, el modo de periodo no se cambia y la edición sigue en pantalla", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.proximoPut = { status: 500 };
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 555_000);
    await delay(20);
    api.putsSinRed = 1;
    api.log.length = 0;

    const res = await store.getState().applyPeriodMode({ mode: "month" });

    expect(res).toEqual({ ok: false, code: "unsaved_changes" });
    expect(api.log.filter((p) => p.ruta === "/api/v1/ledger/cycles")).toHaveLength(0);
    expect(api.gets()).toHaveLength(0); // ninguna recarga que la borre
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(555_000);
    expect(store.getState().storageError).toBe("network");
  });

  it("BG-096-f: sin nada pendiente el cierre no hace ningún guardado de más", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.log.length = 0;

    await store.getState().closeMonth();

    expect(api.log.map((p) => `${p.metodo} ${p.status}`)).toEqual(["POST 200"]);
    expect(store.getState().toast).toBe("Julio 2026 cerrado.");
  });
});
