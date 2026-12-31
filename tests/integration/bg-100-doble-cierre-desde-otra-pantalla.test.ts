// @vitest-environment jsdom
/**
 * BG-100 — dos «Cerrar» confirmados desde una pantalla de Cierre reabierta no cierran un mes que nadie
 * confirmó.
 *
 * En el teléfono el guardia contra el doble toque es una ref de UNA pantalla. Con un cierre en vuelo,
 * el usuario podía volver atrás, abrir Cierre otra vez y confirmar de nuevo «Cerrar Julio»: el segundo
 * `closeMonth()` esperaba en la cola y, cuando el primero terminaba, el servidor —que decide el mes con
 * solo la revisión— cerraba AGOSTO. Desde FR-3604 el store anota en el clic el mes confirmado y no pide
 * nada si ya no es el que toca; aquí se fija ese contrato para el doble toque, y que el segundo no tape
 * el aviso de éxito del primero con un «ya estaba cerrado» que el usuario no provocó.
 */
import { afterEach, describe, expect, it } from "vitest";
import { PREV, libro, limpiar, servidorFalso, storeHidratado } from "../helpers/cnp-servidor";

afterEach(limpiar);

const SEPTIEMBRE_15 = new Date(2026, 8, 15, 10, 0);
const AGOSTO = "2026-08";

/** Un usuario atrasado: julio y agosto ya terminaron y ninguno está cerrado. */
function atrasado() {
  const api = servidorFalso();
  api.periodoActual = "2026-09";
  return api;
}

describe("BG-100 · dos «Cerrar» seguidos cierran un solo mes", () => {
  it("BG-100-a: la segunda confirmación de «Cerrar Julio» con la primera en vuelo no pide nada", async () => {
    const api = atrasado();
    const store = await storeHidratado(SEPTIEMBRE_15);
    api.log.length = 0;

    // Las dos confirmaciones se hacen viendo «Cerrar Julio 2026»: la segunda llega antes de que vuelva la primera.
    const primera = store.getState().closeMonth();
    const segunda = store.getState().closeMonth();
    await Promise.all([primera, segunda]);

    expect(api.cierres().map((p) => `${p.metodo} ${p.status}`)).toEqual(["POST 200"]);
    expect(api.stored.closure?.closedThrough).toBe(PREV); // agosto sigue abierto
    expect(store.getState().data.closure?.closedThrough).toBe(PREV);
    // El aviso es el del cierre que se hizo, no un «ya estaba cerrado» de un toque repetido.
    expect(store.getState().toast).toBe("Julio 2026 cerrado.");
  });

  it("BG-100-b: confirmar «Cerrar Agosto» después de cerrar julio sí lo cierra", async () => {
    const api = atrasado();
    const store = await storeHidratado(SEPTIEMBRE_15);

    await store.getState().closeMonth();
    await store.getState().closeMonth(); // la pantalla ya ofrece agosto: es otra confirmación

    expect(api.cierres().map((p) => p.status)).toEqual([200, 200]);
    expect(api.stored.closure?.closedThrough).toBe(AGOSTO);
    expect(store.getState().toast).toBe("Agosto 2026 cerrado.");
  });

  it("BG-100-c: si fue OTRA sesión la que cerró julio, la confirmación lo sigue diciendo y no cierra agosto", async () => {
    const api = atrasado();
    const store = await storeHidratado(SEPTIEMBRE_15);
    api.otraSesion((s) => ({ ...s, closure: { closedThrough: PREV, reopened: null } }));
    api.log.length = 0;

    await store.getState().closeMonth();

    expect(api.cierres().map((p) => p.status)).toEqual([409]);
    expect(api.stored.closure?.closedThrough).toBe(PREV);
    expect(store.getState().toast).toBe("Julio 2026 ya estaba cerrado.");
  });

  it("BG-100-d: tres confirmaciones seguidas siguen cerrando un solo mes", async () => {
    const api = servidorFalso({ ...libro() });
    api.periodoActual = "2026-09";
    const store = await storeHidratado(SEPTIEMBRE_15);
    api.log.length = 0;

    await Promise.all([store.getState().closeMonth(), store.getState().closeMonth(), store.getState().closeMonth()]);

    expect(api.cierres()).toHaveLength(1);
    expect(api.stored.closure?.closedThrough).toBe(PREV);
    expect(store.getState().toast).toBe("Julio 2026 cerrado.");
  });
});
