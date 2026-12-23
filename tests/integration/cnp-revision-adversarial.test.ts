// @vitest-environment jsdom
/**
 * Feature cambio-no-se-pierde — hallazgos de la revisión adversarial del 22-dic-2026 sobre la
 * reaplicación (FR-3601, FR-3603), cada uno con la secuencia que lo demostró. No añaden casos al
 * plan: endurecen TC-CNP-034f (un guardado dudoso no se duplica) y TC-CNP-032f (un mes cerrado no
 * se toca) para acciones concretas.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createNode } from "@/domain";
import { isValidMovementPeriod } from "@/domain/cycles";
import { nextClosable } from "@/domain/closure";
import { ARRIENDO, CONFLICTO, GMV, M, PREV, delay, limpiar, movimientosDe, presupuesto, servidorFalso, storeHidratado } from "../helpers/cnp-servidor";

const AGOSTO_15 = new Date(2026, 7, 15, 10, 0);
const SEPTIEMBRE_15 = new Date(2026, 8, 15, 10, 0);

afterEach(limpiar);

describe("cambio-no-se-pierde · revisión adversarial de la reaplicación", () => {
  it("un retiro planeado SIN nota cuyo guardado quedó en duda no se suma dos veces", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.perderRespuestaPut = true; // el plan entra en el servidor; su respuesta se pierde
    expect(store.getState().planWithdrawal(GMV.viaje, M, 100).ok).toBe(true);
    await delay(40);
    const planeado = JSON.stringify(api.stored.budgets);
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.cine ? { ...n, name: "Teatro" } : n)) }));

    store.getState().renameNode(GMV.mercado, "Súper");
    await delay(100);

    // El plan quedó como entró: una vez. Y se avisa, porque no había forma de saber si estaba.
    expect(JSON.stringify(api.stored.budgets)).toBe(planeado);
    expect(api.stored.nodes.find((n) => n.id === GMV.mercado)?.name).toBe("Súper");
    expect(store.getState().toast).toBe(CONFLICTO);
  });

  it("mover un movimiento a un mes que la otra sesión cerró se descarta, y lo demás se guarda", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => ({ ...s, closure: { closedThrough: PREV, reopened: null } }));
    const antes = api.stored.actuals[GMV.mercado]?.[PREV];

    expect(store.getState().editMovement("mv-mercado", { date: `${PREV}-20T12:00` }).ok).toBe(true);
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    await delay(100);

    expect(api.stored.actuals[GMV.mercado]?.[PREV]).toBe(antes); // julio cerrado, intacto
    expect(api.stored.movements.find((m) => m.id === "mv-mercado")?.period).toBe(M);
    expect(api.stored.budgets[ARRIENDO]?.[M]).toBe(1_000_000); // el otro cambio sí
    expect(store.getState().toast).toBe("Ese mes está cerrado: el cambio no se guardó.");
  });

  it("un ajuste reaplicado sobre otro calendario lleva una fecha que cae en su periodo", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    // La otra sesión pasa a ciclos con día 15: el ciclo «2026-08» va del 15-jul al 14-ago.
    api.otraSesion((s) => ({
      ...s,
      cycles: { mode: "cycle", versions: [{ seq: 1, mode: "cycle", anchorDay: 15, eomPolicy: "last_day", effectiveFrom: "2026-06-15", firstPay: null, restoreStartMonth: null, createdAt: "2026-06-15T00:00:00Z" }] },
    } as typeof s));

    store.getState().setLeafAmount(ARRIENDO, M, "actual", 1000);
    await delay(100);

    const calendario = (await import("@/state/store")).calendarFor(api.stored);
    const ajustes = api.stored.movements.filter((m) => m.target === ARRIENDO);
    expect(ajustes).toHaveLength(1);
    expect(isValidMovementPeriod(calendario, ajustes[0]!)).toBe(true);
  });

  it("poner en cero una hoja que la otra sesión convirtió en padre no se da por hecho en silencio", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.otraSesion((s) => createNode(s, { type: "expense", level: "sub", parentId: GMV.mercado, name: "Frutas" }));

    store.getState().setLeafAmount(GMV.mercado, M, "budget", 0);
    await delay(100);

    expect(api.puts().map((p) => p.status)).toEqual([409]); // nada que guardar
    expect(store.getState().toast).toBe(CONFLICTO); // pero se dice
  });
});

describe("cambio-no-se-pierde · revisión adversarial de la cola y del cierre", () => {
  it("«Cerrar julio» con un guardado en vuelo que recibe 409 no cierra agosto", async () => {
    const api = servidorFalso();
    api.periodoActual = "2026-09";
    const store = await storeHidratado(SEPTIEMBRE_15);
    expect(nextClosable(store.getState().data, "2026-09", store.getState().activePeriods())).toBe(PREV);
    api.otraSesion((s) => ({ ...s, closure: { closedThrough: PREV, reopened: null } }));
    api.log.length = 0;
    const soltar = api.retenerPut();
    store.getState().setNodeIcon(ARRIENDO, "home"); // en vuelo, con la base vieja

    const cierre = store.getState().closeMonth(); // el usuario confirma «Cerrar julio»
    await delay(20);
    soltar();
    await cierre;
    await delay(40);

    expect(api.stored.closure?.closedThrough ?? null).toBe(PREV); // agosto NO se cerró
    expect(api.cierres()).toHaveLength(0); // ni se pidió
    expect(store.getState().toast).toBe("Julio 2026 ya estaba cerrado.");
    expect(api.stored.nodes.find((n) => n.id === ARRIENDO)?.icon).toBe("home"); // y el cambio sí quedó
  });

  it("lo tecleado mientras viaja la lectura del reintento del cierre no se pierde", async () => {
    const api = servidorFalso();
    const store = await storeHidratado(AGOSTO_15);
    api.otraSesion((s) => ({ ...s, nodes: s.nodes.map((n) => (n.id === GMV.cine ? { ...n, name: "Cine y teatro" } : n)) }));
    const soltar = api.retenerGet();

    const cierre = store.getState().closeMonth(); // 409 → lectura retenida
    await delay(30);
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000); // durante la lectura
    await delay(10);
    soltar();
    await cierre;
    await delay(80);

    expect(api.stored.closure?.closedThrough).toBe(PREV);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(1_000_000);
    expect(presupuesto(api.stored, ARRIENDO)).toBe(1_000_000);
  });

  it("tras rendirse en un conflicto y recargar, un guardado de respuesta perdida no se duplica", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.siempre409 = true;
    api.latenciaPut = 10;
    const g0 = api.gets().length;
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 1_000_000);
    while (api.gets().length < g0 + 3) await delay(1);
    api.getsSinRed = 1; // la recarga de la rendición falla
    await delay(80);
    expect(api.puts().map((p) => p.status)).toEqual([409, 409, 409, 409]);
    api.siempre409 = false;
    api.latenciaPut = 0;
    await store.getState().hydrate(); // el usuario cambia de página: base nueva
    await delay(20);

    api.perderRespuestaPut = true;
    expect(store.getState().addMovement({ type: "expense", catId: ARRIENDO, subId: null, amount: 50_000, period: M, date: `${M}-20T12:00` })).toBe(true);
    await delay(40);
    store.getState().setNodeIcon(ARRIENDO, "home");
    await delay(80);

    expect(movimientosDe(api.stored, ARRIENDO).map((m) => m.amount)).toEqual([50_000]);
  });

  it("el aviso de un cambio descartado no lo tapa el del cierre", async () => {
    const api = servidorFalso();
    api.periodoActual = "2026-09";
    const store = await storeHidratado(SEPTIEMBRE_15);
    api.putsSinRed = 1;
    store.getState().setLeafAmount(GMV.mercado, PREV, "budget", 950); // queda sin guardar
    await delay(30);
    api.otraSesion((s) => ({ ...s, closure: { closedThrough: PREV, reopened: null } }));

    await store.getState().closeMonth();
    await delay(20);

    expect(presupuesto(store.getState().data, GMV.mercado, PREV)).toBe(900);
    // Su guardado había quedado en duda, así que el aviso es el de conflicto; lo que importa es que se ve.
    expect(store.getState().toast).toContain(CONFLICTO);
    expect(store.getState().toast).toMatch(/Julio 2026 ya estaba cerrado\./);
  });
});
