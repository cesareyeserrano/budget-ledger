// @vitest-environment jsdom
/**
 * Feature cambio-no-se-pierde — un cambio rechazado por revisión vieja se vuelve a aplicar solo
 * (FR-3601), conserva lo que escribió la otra sesión (FR-3602) y, si ya no se puede aplicar, se
 * descarta avisando (FR-3603).
 * TCs: TC-CNP-001h · 003e · 004f · 005f · 007e · 009f · 010f · 011e · 021e · 022e · 023f · 030h · 031e ·
 *      032f · 033f · 034f · 035f.
 *
 * El store real contra un servidor falso que guarda revisión y estado como el de verdad.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LedgerState } from "@/domain/types";
import {
  ARRIENDO, CONFLICTO, GMV, M, PREV, delay, ejecutado, libro, limpiar, movimientosDe, nodo, presupuesto,
  servidorFalso, storeHidratado,
} from "../helpers/cnp-servidor";

afterEach(limpiar);

const gasto = (id: string, amount: number) => ({ type: "expense" as const, catId: id, subId: null, amount, period: M, date: `${M}-20T12:00` });
/** Lo que el servidor guarda, comparable con lo que hay en pantalla. */
const igualAlServidor = (data: LedgerState, stored: LedgerState) => {
  expect(data.nodes).toEqual(stored.nodes);
  expect(data.budgets).toEqual(stored.budgets);
  expect(data.actuals).toEqual(stored.actuals);
  expect(data.movements).toEqual(stored.movements);
};

describe("cambio-no-se-pierde · FR-3601 un cambio rechazado se vuelve a aplicar", () => {
  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601a, TC-ID: TC-CNP-001h */
  it("TC-CNP-001h: borrar desde una página atrasada se reaplica y se guarda", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.mercado ? { ...n, parentId: GMV.ocio } : n)) }));
    expect(api.revision).toBe(7);

    expect(store.getState().deleteNode(GMV.prueba)).toBe("ok");
    await delay(40);

    expect(api.revision).toBe(8);
    expect(nodo(api.stored, GMV.prueba)).toBeUndefined();
    expect(nodo(api.stored, GMV.mercado)?.parentId).toBe(GMV.ocio);
    igualAlServidor(store.getState().data, api.stored);
    expect(store.getState().toast).toBeNull();
    expect(store.getState().storageError).toBeNull();
    expect(api.puts().map((p) => [p.baseRevision, p.status])).toEqual([[6, 409], [7, 200]]);
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601b, TC-ID: TC-CNP-003e */
  it("TC-CNP-003e: tres cambios seguidos desde una página atrasada quedan los tres", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, budgets: { ...s.budgets, [ARRIENDO]: { [M]: 900_000 } } }));

    store.getState().renameNode(GMV.mercado, "Súper");
    store.getState().setNodeIcon(GMV.mercado, "pizza");
    expect(store.getState().moveNode(GMV.mercado, { kind: "group", id: GMV.ocio })).toBe("ok");
    await delay(60);

    const mercado = nodo(api.stored, GMV.mercado)!;
    expect(mercado.name).toBe("Súper");
    expect(mercado.icon).toBe("pizza");
    expect(mercado.parentId).toBe(GMV.ocio);
    expect(presupuesto(api.stored, ARRIENDO)).toBe(900_000);
    expect(store.getState().toast).toBeNull();
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601c, TC-ID: TC-CNP-004f */
  it("TC-CNP-004f: con 409 en cada reintento la app deja de insistir al tercero", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.siempre409 = true;

    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    await delay(120);

    expect(api.puts().map((p) => p.status)).toEqual([409, 409, 409, 409]); // el original y 3 reintentos
    await delay(60);
    expect(api.puts()).toHaveLength(4); // y ninguno más
    expect(store.getState().toast).toBe(CONFLICTO);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBeUndefined();
    igualAlServidor(store.getState().data, api.stored);
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601d, TC-ID: TC-CNP-005f */
  it("TC-CNP-005f: red caída durante el reintento: aviso de red, no de conflicto, y el cambio sigue en pantalla", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.cine ? { ...n, name: "Cine y teatro" } : n)) }));
    const avisos: (string | null)[] = [];
    const errores: (string | null)[] = [];
    const dejarDeMirar = store.subscribe((s) => { avisos.push(s.toast); errores.push(s.storageError); });
    api.getsSinRed = 1; // la lectura que sigue al 409 falla por red

    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    await delay(40);

    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(1_000_000);
    expect(store.getState().storageError).toBe("network");
    expect(errores).not.toContain("conflict");
    expect(avisos.filter((a) => a && a.includes("Otro dispositivo"))).toEqual([]);

    // Vuelve la red.
    store.getState().setLeafAmount(GMV.mercado, M, "budget", 200_000);
    await delay(60);
    dejarDeMirar();

    expect(presupuesto(api.stored, ARRIENDO)).toBe(1_000_000);
    expect(presupuesto(api.stored, GMV.mercado)).toBe(200_000);
    expect(nodo(api.stored, GMV.cine)?.name).toBe("Cine y teatro");
    expect(store.getState().storageError).toBeNull();
    expect(errores).not.toContain("conflict");
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601b, TC-ID: TC-CNP-007e */
  it("TC-CNP-007e: una edición hecha mientras viaja la lectura de la reaplicación también se guarda", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, budgets: { ...s.budgets, [ARRIENDO]: { [M]: 900_000 } } }));
    const soltar = api.retenerGet();

    store.getState().renameNode(GMV.mercado, "Súper"); // → 409 → lectura retenida
    await delay(30);
    expect(api.puts().map((p) => p.status)).toEqual([409]);
    store.getState().setNodeIcon(GMV.mercado, "pizza"); // durante la retención
    await delay(30);
    expect(api.puts()).toHaveLength(1); // nada salió mientras la lectura viajaba
    soltar();
    await delay(60);

    const conBase7 = api.puts().filter((p) => p.baseRevision === 7);
    expect(conBase7).toHaveLength(1);
    expect(nodo(conBase7[0]!.state!, GMV.mercado)?.name).toBe("Súper");
    expect(nodo(conBase7[0]!.state!, GMV.mercado)?.icon).toBe("pizza");
    expect(conBase7[0]!.status).toBe(200);
    expect(api.puts().some((p) => p.baseRevision === 7 && nodo(p.state!, GMV.mercado)?.name === "Mercado")).toBe(false);
    expect(presupuesto(api.stored, ARRIENDO)).toBe(900_000);
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601c, TC-ID: TC-CNP-009f */
  it("TC-CNP-009f: salir y entrar con otra cuenta no arrastra cambios de la anterior", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.putsSinRed = 1;
    expect(store.getState().createNode({ type: "expense", level: "group", parentId: null, name: "Hogar" })).not.toBeNull();
    await delay(30);
    expect(store.getState().storageError).toBe("network"); // quedó sin confirmar

    // Sale, y entra la cuenta 2: otro libro, en la revisión 3.
    store.getState().clearForLogout();
    api.stored = libro();
    api.revision = 3;
    await store.getState().hydrate();
    await delay(10);
    api.otraSesion((s) => ({ ...s, budgets: { ...s.budgets, [ARRIENDO]: { [M]: 900_000 } } })); // → 4

    store.getState().renameNode(GMV.mercado, "Súper");
    await delay(60);

    expect(nodo(api.stored, GMV.mercado)?.name).toBe("Súper");
    expect(api.stored.nodes.some((n) => n.name === "Hogar")).toBe(false);
    expect(store.getState().data.nodes.some((n) => n.name === "Hogar")).toBe(false);
    expect(presupuesto(api.stored, ARRIENDO)).toBe(900_000);
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601c, TC-ID: TC-CNP-010f */
  it("TC-CNP-010f: un cambio descartado por Configuración no resucita en un conflicto posterior", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    // BG-096 (30-dic-2026): un guardado que falló por red ya no llega aquí —cambiar el modo lo reintenta
    // antes, y si no entra no cambia el modo—. El cambio que la convergencia de Configuración descarta
    // es ahora el tecleado MIENTRAS viaja la petición del modo: espera en la cola retenida y el 409 lo suelta.
    let soltarCiclos = () => {};
    const ciclosRetenidos = new Promise<void>((r) => { soltarCiclos = r; });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/api/v1/ledger/cycles")) await ciclosRetenidos;
      return base(url as RequestInfo, init);
    }));
    // Cambiar el modo de periodo recibe un conflicto y converge al servidor: descarta, como hoy.
    api.ciclosEnConflicto = true;
    const cambio = store.getState().applyPeriodMode({ mode: "cycle", anchorDay: 21 } as never);
    await delay(10);
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000); // sin confirmar: la cola está retenida
    soltarCiclos();
    await cambio;
    await delay(30);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBeUndefined();

    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.cine ? { ...n, name: "Cine y teatro" } : n)) }));
    store.getState().renameNode(GMV.mercado, "Súper");
    await delay(60);

    expect(nodo(api.stored, GMV.mercado)?.name).toBe("Súper");
    expect(presupuesto(api.stored, ARRIENDO)).toBeUndefined(); // el presupuesto descartado NO aparece
    expect(nodo(api.stored, GMV.cine)?.name).toBe("Cine y teatro");
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601a, TC-ID: TC-CNP-011e */
  it("TC-CNP-011e: hydrate() sobre una app con cambios sin confirmar reaplica en vez de pisarlos", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.putsSinRed = 1;
    store.getState().renameNode(GMV.mercado, "Súper"); // el guardado falla por red
    await delay(30);
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === ARRIENDO ? { ...n, icon: "home" } : n)) })); // → 7

    await store.getState().hydrate(); // lo que hace cada página al montarse, ya con red
    await delay(60);

    expect(nodo(store.getState().data, GMV.mercado)?.name).toBe("Súper");
    expect(nodo(store.getState().data, ARRIENDO)?.icon).toBe("home");
    expect(nodo(api.stored, GMV.mercado)?.name).toBe("Súper");
    expect(nodo(api.stored, ARRIENDO)?.icon).toBe("home");
    expect(store.getState().storageError).toBeNull();
  });
});

describe("cambio-no-se-pierde · FR-3602 la reaplicación conserva lo de la otra sesión", () => {
  /** @aitri-trace FR-ID: FR-3602, US-ID: US-3602, AC-ID: AC-3602b, TC-ID: TC-CNP-021e */
  it("TC-CNP-021e: dos movimientos en la misma celda desde dos sesiones suman", async () => {
    // Una celda limpia: Arriendo de agosto, sin movimientos.
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({
      ...s,
      movements: [...s.movements, { id: "mv-de-a", ownerId: "local", type: "expense", catId: ARRIENDO, subId: null, target: ARRIENDO, amount: 50_000, period: M, createdAt: 900, date: `${M}-19T12:00` }],
      actuals: { ...s.actuals, [ARRIENDO]: { [M]: 50_000 } },
    }));

    expect(store.getState().addMovement(gasto(ARRIENDO, 30_000))).toBe(true);
    await delay(60);

    expect(movimientosDe(api.stored, ARRIENDO).map((m) => m.amount).sort((a, b) => a - b)).toEqual([30_000, 50_000]);
    expect(ejecutado(api.stored, ARRIENDO)).toBe(80_000);
    expect(store.getState().toast).not.toBe(CONFLICTO);
  });

  /** @aitri-trace FR-ID: FR-3602, US-ID: US-3602, AC-ID: AC-3602c, TC-ID: TC-CNP-022e */
  it("TC-CNP-022e: mismo dato desde dos sesiones: gana el último y nada más cambia", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, budgets: { ...s.budgets, [ARRIENDO]: { [M]: 500_000 } } }));
    const rev7: LedgerState = structuredClone(api.stored);

    store.getState().setLeafAmount(ARRIENDO, M, "budget", 700_000);
    await delay(60);

    expect(presupuesto(api.stored, ARRIENDO)).toBe(700_000);
    expect(api.stored.nodes).toEqual(rev7.nodes);
    expect(api.stored.actuals).toEqual(rev7.actuals);
    expect(api.stored.movements).toEqual(rev7.movements);
    expect({ ...api.stored.budgets, [ARRIENDO]: null }).toEqual({ ...rev7.budgets, [ARRIENDO]: null });
  });

  /** @aitri-trace FR-ID: FR-3602, US-ID: US-3602, AC-ID: AC-3602d, TC-ID: TC-CNP-023f */
  it("TC-CNP-023f: la reaplicación no elimina lo que creó la otra sesión", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({
      ...s,
      nodes: [...s.nodes, { id: "g-hogar", ownerId: "local", type: "expense", level: "group", parentId: null, name: "Hogar", icon: null, order: 9 }],
      movements: [...s.movements, { id: "mv-20", ownerId: "local", type: "expense", catId: ARRIENDO, subId: null, target: ARRIENDO, amount: 20_000, period: M, createdAt: 901, date: `${M}-19T12:00` }],
      actuals: { ...s.actuals, [ARRIENDO]: { [M]: 20_000 } },
    }));

    expect(store.getState().deleteNode(GMV.prueba)).toBe("ok");
    await delay(60);

    expect(nodo(api.stored, GMV.prueba)).toBeUndefined();
    expect(nodo(api.stored, "g-hogar")?.name).toBe("Hogar");
    expect(api.stored.movements.find((m) => m.id === "mv-20")?.amount).toBe(20_000);
    expect(nodo(store.getState().data, "g-hogar")?.name).toBe("Hogar");
  });
});

describe("cambio-no-se-pierde · FR-3603 lo que ya no se puede aplicar se descarta y se avisa", () => {
  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603a, TC-ID: TC-CNP-030h */
  it("TC-CNP-030h: renombrar un elemento que la otra sesión borró: se descarta y se avisa", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    // La otra sesión borra Cine (sin cifras ni hijos).
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.filter((n) => n.id !== GMV.cine) }));

    store.getState().renameNode(GMV.cine, "Teatro");
    await delay(60);

    expect(api.puts().map((p) => p.status)).toEqual([409]); // tras el 409 y la lectura, ningún PUT más
    expect(api.gets().length).toBeGreaterThanOrEqual(2);
    igualAlServidor(store.getState().data, api.stored);
    expect(nodo(api.stored, GMV.cine)).toBeUndefined();
    expect(store.getState().toast).toBe(CONFLICTO);
  });

  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603b, TC-ID: TC-CNP-031e */
  it("TC-CNP-031e: de dos cambios pendientes se guarda el aplicable y se descarta el otro, con un solo aviso", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.filter((n) => n.id !== GMV.cine) }));
    const showToast = vi.fn(store.getState().showToast);
    store.setState({ showToast });
    const soltar = api.retenerPut(); // el primer PUT se retiene: los dos cambios viajan juntos

    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    store.getState().renameNode(GMV.cine, "Teatro");
    await delay(20);
    soltar();
    await delay(80);

    expect(presupuesto(api.stored, ARRIENDO)).toBe(1_000_000);
    expect(nodo(api.stored, GMV.cine)).toBeUndefined();
    expect(showToast.mock.calls.filter(([m]) => m === CONFLICTO)).toHaveLength(1);
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603c, TC-ID: TC-CNP-032f */
  it("TC-CNP-032f: un cambio sobre un mes que la otra sesión cerró no se guarda ni se reintenta", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, closure: { closedThrough: PREV, reopened: null } }));
    const antes = ejecutado(api.stored, GMV.mercado, PREV);

    store.getState().setLeafAmount(GMV.mercado, PREV, "actual", 40_000);
    await delay(60);

    expect(api.puts().map((p) => p.status)).toEqual([409]); // ningún PUT después de la lectura
    expect(ejecutado(api.stored, GMV.mercado, PREV)).toBe(antes);
    expect(ejecutado(store.getState().data, GMV.mercado, PREV)).toBe(antes);
    expect(store.getState().toast).toBe("Ese mes está cerrado: el cambio no se guardó.");
  });

  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603d, TC-ID: TC-CNP-033f */
  it("TC-CNP-033f: guardado que entró con la respuesta perdida: no se duplica y no avisa", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    const avisos: (string | null)[] = [];
    const dejarDeMirar = store.subscribe((s) => avisos.push(s.toast));
    api.perderRespuestaPut = true; // el PUT entra (revisión 7), pero su respuesta se pierde

    expect(store.getState().addMovement(gasto(ARRIENDO, 50_000))).toBe(true);
    await delay(40);
    expect(api.revision).toBe(7);
    expect(store.getState().storageError).toBe("network");

    store.getState().setNodeIcon(ARRIENDO, "home");
    await delay(80);
    dejarDeMirar();

    expect(movimientosDe(api.stored, ARRIENDO).map((m) => m.amount)).toEqual([50_000]); // uno, no dos
    expect(ejecutado(api.stored, ARRIENDO)).toBe(50_000);
    expect(nodo(api.stored, ARRIENDO)?.icon).toBe("home");
    expect(avisos.filter((a) => a === CONFLICTO)).toEqual([]);
    expect(store.getState().storageError).toBeNull();
  });

  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603e, TC-ID: TC-CNP-034f */
  it("TC-CNP-034f: guardado incierto y otra sesión escribió después: no se reaplica, lo nuevo sí, y se avisa", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.perderRespuestaPut = true;
    expect(store.getState().addMovement(gasto(GMV.mercado, 50_000))).toBe(true); // entra; respuesta perdida
    await delay(40);
    expect(api.revision).toBe(7);
    api.otraSesion((s) => ({ ...s, budgets: { ...s.budgets, [ARRIENDO]: { [M]: 500_000 } } })); // → 8

    store.getState().setNodeIcon(ARRIENDO, "home");
    await delay(80);

    expect(movimientosDe(api.stored, GMV.mercado).filter((m) => m.amount === 50_000)).toHaveLength(1); // uno, no dos
    expect(presupuesto(api.stored, ARRIENDO)).toBe(500_000);
    expect(nodo(api.stored, ARRIENDO)?.icon).toBe("home");
    expect(store.getState().toast).toBe(CONFLICTO);
  });

  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603c, TC-ID: TC-CNP-035f */
  it("TC-CNP-035f: rechazo definitivo sobre la reaplicación: aviso propio y cero reintentos", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.cine ? { ...n, name: "Cine y teatro" } : n)) })); // → 7
    // El PUT de la reaplicación (base 7) recibe un rechazo definitivo.
    api.putConBase = { base: 7, status: 422, error: { code: "domain_rule_violation", detail: { violations: [] } } };

    const r = store.getState().applyReserveEdit(GMV.viaje, M, "budget", 300);
    expect("rejected" in r).toBe(false);
    await delay(80);

    expect(api.puts().map((p) => [p.baseRevision, p.status])).toEqual([[6, 409], [7, 422]]); // y ninguno más
    expect(store.getState().toast).toBe("El cambio dejaba una reserva por encima de lo permitido: no se guardó.");
    igualAlServidor(store.getState().data, api.stored);
    expect(nodo(store.getState().data, GMV.cine)?.name).toBe("Cine y teatro");
  });
});
