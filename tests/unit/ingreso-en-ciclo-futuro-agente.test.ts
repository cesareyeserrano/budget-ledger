/**
 * Feature ingreso-en-ciclo-futuro · EP-02 — la parte pura de la puerta del agente.
 *
 * Módulo:       tests/unit/ingreso-en-ciclo-futuro-agente.test.ts
 * Propósito:    Los esquemas con `period` en sus límites (FR-3505, FR-3506, NFR-3505) y la
 *               presentación de un movimiento cuya fecha el calendario no ubica (FR-3508).
 * Dependencias: los esquemas y el repositorio del agente; ninguna base de datos.
 */
import { describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://u:p@localhost:5432/prueba";
process.env.BETTER_AUTH_SECRET ??= "secreto-de-prueba-no-es-de-produccion-0000000000";
process.env.BETTER_AUTH_URL ??= "http://localhost:3100";

import { agentMovementSchema, agentPatchSchema } from "@/server/agent/schemas";
import { toAgentMovement } from "@/server/data/agentRepo";
import { buildCalendar } from "@/domain/cycles";
import type { CycleConfig, LedgerNode, Movement } from "@/domain";

const INGRESO = { type: "income", target: "s", amount: 1, date: "2026-11-19", ref: "r" } as const;

describe("FR-3505 / FR-3506 / NFR-3505 · los esquemas con period", () => {
  it("TC-ICF-043f: periodos mal formados y period en un bolsillo se rechazan", () => {
    // @aitri-tc TC-ICF-043f
    const malos: unknown[] = ["2026-13", "", "202612", null, ["2026-12"], "2026-12x"];
    const fallos = malos.map((period) => agentMovementSchema.safeParse({ ...INGRESO, period }).success);
    expect(fallos).toEqual([false, false, false, false, false, false]);
    expect(agentMovementSchema.safeParse({ type: "transfer", from: "@disponible", to: "s-viaje", amount: 1, date: "2026-11-19", ref: "r", period: "2026-12" }).success).toBe(false);
    expect(agentMovementSchema.safeParse({ ...INGRESO, period: "2026-12" }).success).toBe(true);
    expect(agentMovementSchema.safeParse(INGRESO).success).toBe(true);
  });

  it("TC-ICF-054e: agentPatchSchema acepta period solo y sigue rechazando el cuerpo vacío", () => {
    // @aitri-tc TC-ICF-054e
    expect(agentPatchSchema.safeParse({ period: "2026-12" })).toMatchObject({ success: true, data: { period: "2026-12" } });
    const vacio = agentPatchSchema.safeParse({});
    expect(vacio.success).toBe(false);
    expect(JSON.stringify(vacio.error?.issues)).toContain("Nada que cambiar");
    const extra = agentPatchSchema.safeParse({ period: "2026-12", periodo: "x" });
    expect(extra.success).toBe(false);
    expect(extra.error?.issues[0]?.code).toBe("unrecognized_keys");
  });

  it("TC-ICF-113h: el esquema estricto acepta el ingreso con period", () => {
    // @aitri-tc TC-ICF-113h
    const r = agentMovementSchema.safeParse({ ...INGRESO, period: "2026-12" });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ type: "income", period: "2026-12", date: "2026-11-19" });
  });

  it("TC-ICF-114e: campos parecidos pero desconocidos se rechazan", () => {
    // @aitri-tc TC-ICF-114e
    const a = agentMovementSchema.safeParse({ ...INGRESO, periodo: "2026-12" });
    const b = agentMovementSchema.safeParse({ ...INGRESO, countInOpeningCycle: true });
    expect([a.success, b.success]).toEqual([false, false]);
    expect(JSON.stringify(a.error?.issues)).toContain("unrecognized_keys");
    expect(JSON.stringify(b.error?.issues)).toContain("unrecognized_keys");
  });
});

describe("FR-3508 · presentar un movimiento al agente", () => {
  it("TC-ICF-075e: una fecha que el calendario no ubica da nulos sin lanzar", () => {
    // @aitri-tc TC-ICF-075e
    const cfg: CycleConfig = { mode: "cycle", versions: [{ seq: 1, mode: "cycle", anchorDay: 21, eomPolicy: "last_day", effectiveFrom: "2026-01-01", firstPay: null, restoreStartMonth: "2026-01", createdAt: "2026-01-01T00:00:00.000Z" }] };
    const cal = buildCalendar(cfg, { from: "2026-01", to: "2027-12" });
    const nodes: LedgerNode[] = [{ id: "s", ownerId: "u", type: "income", level: "category", parentId: null, name: "Salario", icon: null, order: 0 }];
    const malo: Movement = { id: "m", ownerId: "u", type: "income", catId: "s", subId: null, target: "s", amount: 1, period: "2026-02", date: "2026-02-30", createdAt: 1 };
    const bueno: Movement = { ...malo, id: "b", date: "2026-11-19", period: "2026-11" };
    expect(() => toAgentMovement(malo, { nodes, cal })).not.toThrow();
    expect(toAgentMovement(malo, { nodes, cal })).toMatchObject({ datePeriod: null, openingCycle: null, targetName: "Salario" });
    expect(toAgentMovement(bueno, { nodes, cal })).toMatchObject({ datePeriod: "2026-11", openingCycle: "2026-12" });
  });
});
