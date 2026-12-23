// @vitest-environment jsdom
/**
 * Feature cambio-no-se-pierde — lo que la cola de guardado hacía y debe seguir haciendo: los rechazos
 * definitivos no se reintentan (NFR-3603), un fallo de red avisa sin perder lo editado (NFR-3604) y
 * los guardados salen de uno en uno (NFR-3606).
 * TCs: TC-CNP-090h · 091e · 092f · 100h · 101e · 102f · 120h · 121e.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  ARRIENDO, CONFLICTO, GMV, M, PREV, delay, ejecutado, limpiar, nodo, presupuesto, servidorFalso, storeHidratado,
} from "../helpers/cnp-servidor";

afterEach(limpiar);

describe("cambio-no-se-pierde · NFR-3603 los rechazos definitivos no se reintentan", () => {
  /** @aitri-trace FR-ID: NFR-3603, TC-ID: TC-CNP-090h */
  it("TC-CNP-090h: mes cerrado en un guardado normal: se descarta, se avisa y no se reintenta", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    const antes = ejecutado(api.stored, GMV.mercado, PREV);
    api.proximoPut = { status: 422, error: { code: "closed_period_violation", detail: { periods: [PREV] } } };

    store.getState().setLeafAmount(GMV.mercado, PREV, "actual", 40_000);
    await delay(80);

    expect(api.puts().map((p) => p.status)).toEqual([422]); // 1 PUT, ningún reintento
    expect(ejecutado(store.getState().data, GMV.mercado, PREV)).toBe(antes);
    expect(store.getState().data.movements).toEqual(api.stored.movements);
    expect(store.getState().toast).toBe("Ese mes está cerrado: el cambio no se guardó.");
  });

  /** @aitri-trace FR-ID: NFR-3603, TC-ID: TC-CNP-091e */
  it("TC-CNP-091e: celda descuadrada: mismo texto y cero reintentos", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.proximoPut = { status: 422, error: { code: "cell_movement_mismatch", detail: [{ nodeId: GMV.mercado, period: M }] } };

    store.getState().setLeafAmount(GMV.mercado, M, "actual", 40_000);
    await delay(80);

    expect(api.puts().map((p) => p.status)).toEqual([422]);
    expect(store.getState().toast).toBe("Esa celda no cuadra con sus movimientos: el cambio no se guardó.");
    expect(ejecutado(store.getState().data, GMV.mercado, M)).toBe(ejecutado(api.stored, GMV.mercado, M));
  });

  /** @aitri-trace FR-ID: NFR-3603, TC-ID: TC-CNP-092f */
  it("TC-CNP-092f: tras un rechazo definitivo el cambio rechazado no vuelve en un conflicto posterior", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.proximoPut = { status: 422, error: { code: "period_mismatch", detail: { ids: [] } } };
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    await delay(80);
    expect(store.getState().toast).toBe("Una fecha no corresponde a su periodo: el cambio no se guardó.");
    expect(presupuesto(store.getState().data, ARRIENDO)).toBeUndefined();

    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.cine ? { ...n, name: "Cine y teatro" } : n)) }));
    store.getState().renameNode(GMV.mercado, "Súper");
    await delay(80);

    expect(nodo(api.stored, GMV.mercado)?.name).toBe("Súper");
    expect(presupuesto(api.stored, ARRIENDO)).toBeUndefined(); // el importe rechazado no aparece
    expect(nodo(api.stored, GMV.cine)?.name).toBe("Cine y teatro");
  });
});

describe("cambio-no-se-pierde · NFR-3604 un fallo de red avisa y conserva lo editado", () => {
  /** @aitri-trace FR-ID: NFR-3604, TC-ID: TC-CNP-100h */
  it("TC-CNP-100h: red caída al guardar: se avisa, se conserva y sale con el siguiente guardado", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.putsSinRed = 1;

    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    await delay(40);
    expect(store.getState().storageError).toBe("network");
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(1_000_000);
    expect(presupuesto(api.stored, ARRIENDO)).toBeUndefined();

    // Vuelve la red.
    store.getState().setNodeIcon(GMV.mercado, "pizza");
    await delay(60);

    expect(presupuesto(api.stored, ARRIENDO)).toBe(1_000_000);
    expect(nodo(api.stored, GMV.mercado)?.icon).toBe("pizza");
    expect(store.getState().storageError).toBeNull();
    expect(store.getState().toast).not.toBe(CONFLICTO);
  });

  /** @aitri-trace FR-ID: NFR-3604, TC-ID: TC-CNP-101e */
  it("TC-CNP-101e: un 500 al guardar se trata igual que la red caída", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    const lecturas = api.gets().length;
    api.proximoPut = { status: 500 };

    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    await delay(60);

    expect(store.getState().storageError).toBe("network");
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(1_000_000);
    expect(api.gets().length).toBe(lecturas); // no hay lectura del libro
  });

  /** @aitri-trace FR-ID: NFR-3604, TC-ID: TC-CNP-102f */
  it("TC-CNP-102f: un evento del canal en vivo no borra un cambio sin guardar", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.putsSinRed = 2; // el guardado, y el reintento que dispara el evento
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    await delay(40);
    expect(store.getState().storageError).toBe("network");

    await store.getState().resync(); // un evento `revision` del canal en vivo
    await delay(40);

    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(1_000_000);
    expect(store.getState().storageError).toBe("network");
  });
});

describe("cambio-no-se-pierde · NFR-3606 un solo guardado en vuelo", () => {
  const CELDAS = [GMV.mercado, GMV.restaurantes, GMV.cine, GMV.mascotas, ARRIENDO];

  /** @aitri-trace FR-ID: NFR-3606, TC-ID: TC-CNP-120h */
  it("TC-CNP-120h: cinco cambios seguidos: nunca dos guardados en vuelo", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.latenciaPut = 20;

    CELDAS.forEach((id, i) => store.getState().setLeafAmount(id, M, "budget", 1000 * (i + 1)));
    await delay(250);

    expect(api.maxPutsALaVez).toBe(1);
    CELDAS.forEach((id, i) => expect(presupuesto(api.stored, id)).toBe(1000 * (i + 1)));
  });

  /** @aitri-trace FR-ID: NFR-3606, TC-ID: TC-CNP-121e */
  it("TC-CNP-121e: con un 409 en medio tampoco hay dos peticiones del libro a la vez", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.latenciaPut = 20;
    api.maxPeticionesALaVez = 0;

    store.getState().setLeafAmount(CELDAS[0]!, M, "budget", 1000);
    await delay(5);
    // El servidor se adelanta una revisión antes del segundo PUT.
    setTimeout(() => api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.prueba ? { ...n, name: "Prueba 2" } : n)) })), 20);
    CELDAS.slice(1).forEach((id, i) => store.getState().setLeafAmount(id, M, "budget", 1000 * (i + 2)));
    await delay(300);

    expect(api.puts().some((p) => p.status === 409)).toBe(true);
    expect(api.maxPeticionesALaVez).toBe(1);
    CELDAS.forEach((id, i) => expect(presupuesto(api.stored, id)).toBe(1000 * (i + 1)));
    expect(nodo(api.stored, GMV.prueba)?.name).toBe("Prueba 2");
  });
});
