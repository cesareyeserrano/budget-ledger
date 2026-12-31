// @vitest-environment jsdom
/**
 * BG-105 — un rechazo definitivo (422) seguido de una recarga que falla ya no hunde la edición siguiente.
 *
 * Las tres ramas de rechazo definitivo del drenador sueltan la cola y recargan la versión del servidor,
 * pero ignoraban si la recarga llegaba. Si fallaba, el cambio rechazado seguía en pantalla detrás de un
 * aviso de dos segundos, y la siguiente edición —en otra categoría, sin nada que ver— salía en un
 * snapshot que todavía lo llevaba: el servidor la rechazaba también y se perdía, con un aviso que
 * culpaba a un mes cerrado. Ahora la recarga queda DEBIDA, con su aviso fijo: el siguiente guardado
 * lee antes la versión del servidor y vuelve a hacer encima solo lo que el usuario hizo después.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LedgerState } from "@/domain/types";
import { ARRIENDO, GMV, M, type Api, delay, limpiar, presupuesto, servidorFalso, storeHidratado } from "../helpers/cnp-servidor";

afterEach(limpiar);

const RECHAZADO = 111_000;

/** El servidor rechaza, con este código, todo snapshot que lleve Arriendo en 111.000: es la regla que rompe. */
function rechazaElArriendo(api: Api, code: string, detail: unknown): void {
  const base = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    if (new URL(String(url), "http://localhost").pathname === "/api/v1/ledger" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { state: LedgerState };
      if (body.state.budgets[ARRIENDO]?.[M] === RECHAZADO) {
        api.log.push({ metodo: "PUT", ruta: "/api/v1/ledger", status: 422, state: body.state });
        return new Response(JSON.stringify({ error: { code, detail } }), { status: 422, headers: { "content-type": "application/json" } });
      }
    }
    return base(url as RequestInfo, init);
  }));
}

const RECHAZOS = [
  ["closed_period_violation", { periods: [M] }],
  ["cell_movement_mismatch", [{ nodeId: ARRIENDO, period: M }]],
  ["domain_rule_violation", {}],
] as const;

describe("BG-105 · rechazo definitivo con la recarga caída", () => {
  for (const [code, detail] of RECHAZOS) {
    it(`BG-105-a (${code}): la edición siguiente se guarda sobre la versión del servidor, sin el cambio rechazado`, async () => {
      const api = servidorFalso();
      const store = await storeHidratado();
      rechazaElArriendo(api, code, detail);
      api.getsSinRed = 1; // la recarga que sigue al rechazo no llega
      store.getState().setLeafAmount(ARRIENDO, M, "budget", RECHAZADO);
      await delay(30);
      // La recarga quedó debida y se dice con un aviso fijo, no solo con el toast de dos segundos.
      expect(store.getState().storageError).toBe("rejected");

      store.getState().setLeafAmount(GMV.mercado, M, "budget", 222_000);
      await delay(40);

      const puts = api.puts();
      expect(puts.at(-1)!.status).toBe(200);
      expect(presupuesto(api.stored, GMV.mercado)).toBe(222_000);
      expect(presupuesto(api.stored, ARRIENDO)).toBeUndefined();
      // Y la pantalla quedó en la versión del servidor con lo nuevo encima.
      expect(presupuesto(store.getState().data, GMV.mercado)).toBe(222_000);
      expect(presupuesto(store.getState().data, ARRIENDO)).toBeUndefined();
      expect(store.getState().storageError).toBeNull();
    });
  }

  it("BG-105-b: si la lectura sigue caída, la edición siguiente no se envía con el cambio rechazado ni se pierde", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    rechazaElArriendo(api, "domain_rule_violation", {});
    api.getsSinRed = 2; // la recarga del rechazo y la de la edición siguiente
    store.getState().setLeafAmount(ARRIENDO, M, "budget", RECHAZADO);
    await delay(30);
    const putsAntes = api.puts().length;

    store.getState().setLeafAmount(GMV.mercado, M, "budget", 222_000);
    await delay(40);

    expect(api.puts()).toHaveLength(putsAntes); // nada salió, y menos con el cambio rechazado dentro
    expect(presupuesto(store.getState().data, GMV.mercado)).toBe(222_000); // sigue en pantalla
    expect(store.getState().storageError).toBe("rejected");

    // Vuelve la red: la puesta al día del canal en vivo lo reintenta y entra lo bueno, sin lo rechazado.
    await store.getState().resync();
    await delay(40);
    expect(presupuesto(api.stored, GMV.mercado)).toBe(222_000);
    expect(presupuesto(api.stored, ARRIENDO)).toBeUndefined();
    expect(presupuesto(store.getState().data, ARRIENDO)).toBeUndefined();
    expect(store.getState().storageError).toBeNull();
  });

  it("BG-105-c: sin otra edición, la puesta al día siguiente salda la recarga debida y retira el aviso", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    rechazaElArriendo(api, "domain_rule_violation", {});
    api.getsSinRed = 1;
    store.getState().setLeafAmount(ARRIENDO, M, "budget", RECHAZADO);
    await delay(30);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(RECHAZADO);

    await store.getState().resync();

    expect(presupuesto(store.getState().data, ARRIENDO)).toBeUndefined();
    expect(store.getState().storageError).toBeNull();
  });

  it("BG-105-d: con la recarga que sí llega no cambia nada: ni aviso fijo ni lectura de más", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    rechazaElArriendo(api, "domain_rule_violation", {});
    store.getState().setLeafAmount(ARRIENDO, M, "budget", RECHAZADO);
    await delay(30);
    expect(store.getState().storageError).toBeNull();
    expect(presupuesto(store.getState().data, ARRIENDO)).toBeUndefined();
    const lecturas = api.gets().length;

    store.getState().setLeafAmount(GMV.mercado, M, "budget", 222_000);
    await delay(40);
    expect(api.gets()).toHaveLength(lecturas);
    expect(presupuesto(api.stored, GMV.mercado)).toBe(222_000);
  });
});
