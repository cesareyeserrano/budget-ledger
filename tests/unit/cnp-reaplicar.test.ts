/**
 * Feature cambio-no-se-pierde — `reaplicar`, sola: plegar las intenciones sin confirmar sobre el
 * estado que devolvió el servidor (FR-3601, FR-3602, FR-3603).
 * TCs: TC-CNP-006e · 008e · 024e · 036e · 037f.
 *
 * Las intenciones se arman aquí con las mismas funciones del dominio que usa el store.
 */
import { describe, expect, it } from "vitest";
import { addMovement, createNode, renameNode, setNodeIcon } from "@/domain";
import { adjustCell } from "@/domain/adjust";
import { withUidTape } from "@/domain/ids";
import { findNode } from "@/domain/tree";
import { periodRange } from "@/domain/periods";
import type { LedgerState, Movement, PeriodKey } from "@/domain/types";
import { reaplicar, type Intent } from "@/state/intents";
import { GMV, M, PREV, libro } from "../helpers/cnp-servidor";

const PERIODOS: PeriodKey[] = periodRange(PREV, "2026-12");
const NO_ESTA = { inaplicable: "ausente" as const };
const intencion = (etiqueta: string, toca: PeriodKey[], cinta: string[], aplicar: Intent["aplicar"]): Intent =>
  ({ etiqueta, aplicar, cinta, toca, incierta: false });

const renombrar = (id: string, nombre: string) =>
  intencion("renameNode", [], [], (base) => (findNode(base.nodes, id) ? renameNode(base, id, nombre) : NO_ESTA));
const icono = (id: string, icon: string) =>
  intencion("setNodeIcon", [], [], (base) => (findNode(base.nodes, id) ? setNodeIcon(base, id, icon) : NO_ESTA));

describe("cambio-no-se-pierde · reaplicar", () => {
  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601a, TC-ID: TC-CNP-006e */
  it("TC-CNP-006e: un grupo creado conserva su id al reaplicarse y su orden queda después del remoto", () => {
    const local = libro();
    const cinta: string[] = [];
    const crear = (base: LedgerState) => createNode(base, { type: "expense", level: "group", parentId: null, name: "Hogar" });
    const primera = withUidTape(cinta, () => crear(local));
    const X = primera.nodes[primera.nodes.length - 1]!.id;
    expect(cinta).toEqual([X]);

    const remoto: LedgerState = { ...libro(), movements: libro().movements.map((m, i) => ({ ...m, createdAt: 500 - i })) };
    const foto = JSON.stringify(remoto);
    const r = reaplicar(remoto, [intencion("createNode", [], cinta, crear)]);

    const hogar = r.state.nodes.find((n) => n.name === "Hogar")!;
    expect(hogar.id).toBe(X);
    expect(r.aplicadas).toHaveLength(1);
    // Queda después de los grupos de gasto que el remoto ya tenía.
    const ordenes = remoto.nodes.filter((n) => n.type === "expense" && n.level === "group").map((n) => n.order);
    expect(hogar.order).toBeGreaterThan(Math.max(...ordenes));
    expect(JSON.stringify(remoto)).toBe(foto); // el remoto no se mutó
  });

  /** @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601b, TC-ID: TC-CNP-008e */
  it("TC-CNP-008e: reaplicar 200 cambios sobre un libro de 2.000 movimientos da lo mismo que aplicarlos en serie", () => {
    const base = libro();
    const muchos: Movement[] = Array.from({ length: 2000 - base.movements.length }, (_, i) => ({
      id: `mv-vol-${i}`, ownerId: "local", type: "expense", catId: GMV.restaurantes, subId: null, target: GMV.restaurantes,
      amount: 1, period: M, createdAt: 1000 + i, date: `${M}-10T12:00`,
    }));
    const remoto: LedgerState = {
      ...base,
      nodes: [...base.nodes, ...Array.from({ length: 60 - base.nodes.length }, (_, i) => ({
        id: `g-vol-${i}`, ownerId: "local", type: "expense" as const, level: "group" as const, parentId: null, name: `Vol ${i}`, icon: null, order: 20 + i,
      }))],
      movements: [...base.movements, ...muchos],
      actuals: { ...base.actuals, [GMV.restaurantes]: { [M]: (base.actuals[GMV.restaurantes]?.[M] ?? 0) + muchos.length } },
    };
    expect(remoto.movements).toHaveLength(2000);
    expect(remoto.nodes).toHaveLength(60);
    const intenciones = Array.from({ length: 200 }, () => {
      const cinta: string[] = [];
      return intencion("addMovement", [M], cinta, (b) => addMovement(b, { type: "expense", catId: GMV.mercado, subId: null, amount: 1000, period: M, date: `${M}-12T12:00` }, PERIODOS));
    });
    const antes = remoto.actuals[GMV.mercado]![M]!;

    const r = reaplicar(remoto, intenciones);

    expect(r.state.movements).toHaveLength(2200);
    expect(r.state.actuals[GMV.mercado]![M]! - antes).toBe(200_000);
    expect(r.aplicadas).toHaveLength(200);
    expect(r.descartadas).toHaveLength(0);
    // Y es lo mismo que aplicarlos uno tras otro a mano.
    let enSerie = remoto;
    for (const i of intenciones) enSerie = withUidTape([...i.cinta], () => i.aplicar(enSerie)) as LedgerState;
    expect(r.state.actuals).toEqual(enSerie.actuals);
    expect(new Set(r.state.movements.map((m) => m.id)).size).toBe(2200);
  });

  /** @aitri-trace FR-ID: FR-3602, US-ID: US-3602, AC-ID: AC-3602c, TC-ID: TC-CNP-024e */
  it("TC-CNP-024e: teclear el ejecutado sobre una celda con un movimiento ajeno fija el total sin borrar el movimiento", () => {
    const base = libro();
    // En el remoto, Mercado de agosto tiene un único movimiento, de 50.000 (ejecutado 50.000).
    const remoto: LedgerState = {
      ...base,
      movements: base.movements.map((m) => (m.id === "mv-mercado" ? { ...m, amount: 50_000 } : m)),
      actuals: { ...base.actuals, [GMV.mercado]: { ...base.actuals[GMV.mercado], [M]: 50_000 } },
    };
    const cinta: string[] = [];
    const teclear = intencion("setLeafAmount:ajuste", [M], cinta, (b) => {
      const x = adjustCell(b, GMV.mercado, M, 30_000, `${M}-25T10:00`, PERIODOS);
      return "rejected" in x ? { inaplicable: "regla" as const } : x.state;
    });

    const r = reaplicar(remoto, [teclear]);

    expect(r.aplicadas).toHaveLength(1);
    expect(r.state.actuals[GMV.mercado]![M]).toBe(30_000);
    const deLaCelda = r.state.movements.filter((m) => m.target === GMV.mercado && m.period === M);
    expect(deLaCelda.find((m) => m.id === "mv-mercado")?.amount).toBe(50_000);
    expect(deLaCelda.filter((m) => m.id !== "mv-mercado").map((m) => m.amount)).toEqual([-20_000]);
  });

  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603a, TC-ID: TC-CNP-036e */
  it("TC-CNP-036e: si la otra sesión ya dejó el mismo valor, cuenta como aplicado y no avisa", () => {
    const remoto = renameNode(libro(), GMV.mercado, "Súper");

    const r = reaplicar(remoto, [renombrar(GMV.mercado, "Súper")]);

    expect(r.aplicadas).toHaveLength(1);
    expect(r.descartadas).toHaveLength(0);
    expect(r.state).toEqual(remoto);
  });

  /** @aitri-trace FR-ID: FR-3603, US-ID: US-3603, AC-ID: AC-3603a, TC-ID: TC-CNP-037f */
  it("TC-CNP-037f: un cambio descartado no vuelve a crear lo que la otra sesión borró", () => {
    const base = libro();
    const remoto: LedgerState = { ...base, nodes: base.nodes.filter((n) => n.id !== GMV.mercado) };

    const r = reaplicar(remoto, [renombrar(GMV.mercado, "Súper"), icono(GMV.mercado, "pizza")]);

    expect(r.descartadas.map((d) => d.motivo)).toEqual(["ausente", "ausente"]);
    expect(r.aplicadas).toHaveLength(0);
    expect(r.state).toBe(remoto); // ni una copia: es el mismo estado
    expect(r.state.nodes.some((n) => n.id === GMV.mercado)).toBe(false);
  });
});
