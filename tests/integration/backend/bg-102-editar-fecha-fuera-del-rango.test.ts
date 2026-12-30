/**
 * BG-102 — cambiar la fecha de un movimiento a un periodo fuera del rango de datos se rechazaba,
 * mientras registrar la misma fecha se aceptaba.
 *
 * Módulo:       tests/integration/backend/bg-102-editar-fecha-fuera-del-rango.test.ts
 * Propósito:    Las dos puertas de edición (PATCH del agente y PATCH /api/v1/movements/:id del
 *               navegador) dan al calendario y al rango que juzga la edición TODOS los periodos que
 *               puede tocar: el pedido y el de la fecha nueva. Así una fecha más allá (o antes) de
 *               los datos se corrige igual que se registra. Los rechazos legítimos siguen en pie.
 * Dependencias: el Postgres efímero del globalSetup, ./helpers/agente.
 *
 * Cifras inventadas. Ciclos con día de pago 21: «2026-12» va del 21-nov-2026 al 20-dic-2026.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeTestDb, truncateAll } from "./helpers/db";
import {
  ORIGIN, agentReq, apiReq, celda, conClave, crearToken, libro, limpiarTopes, newUser, revisionDe, sembrar, superficie, volcado,
} from "./helpers/agente";
import { applyCyclesFor } from "@/server/data/cyclesRepo";
import type { PeriodKey } from "@/domain";
import { POST as movsPOST } from "@/app/api/agent/v1/movements/route";
import { PATCH as movPATCH } from "@/app/api/agent/v1/movements/[key]/route";
import { POST as apiMovsPOST } from "@/app/api/v1/movements/route";
import { PATCH as apiMovPATCH } from "@/app/api/v1/movements/[id]/route";

const DIA21 = { mode: "cycle", anchorDay: 21, eomPolicy: "last_day" } as const;

interface Cuenta { cookie: string; userId: string; token: string }

async function cuenta(email: string, ciclos = true): Promise<Cuenta> {
  const u = await newUser(email);
  await sembrar(u.userId, libro(u.userId));
  if (ciclos) {
    const r = await applyCyclesFor(u.userId, await revisionDe(u.userId), DIA21, "2026-10-10");
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
  const t = await crearToken(u.userId);
  return { ...u, token: t.token };
}

const registrar = (c: Cuenta, body: unknown) => movsPOST(agentReq("/movements", { token: c.token, method: "POST", body }));
const corregir = (c: Cuenta, key: string, body: unknown) =>
  movPATCH(agentReq(`/movements/${encodeURIComponent(key)}`, { token: c.token, method: "PATCH", body }), conClave(key));
const gasto = (ref: string, date: string) => ({ type: "expense", target: "s-mercado", amount: 40_000, date, ref });
const ingreso = (ref: string, date: string) => ({ type: "income", target: "c-salario", amount: 2_000_000, date, ref });

async function creado(c: Cuenta, body: unknown): Promise<{ id: string; period: PeriodKey }> {
  const res = await registrar(c, body);
  const cuerpo = await res.json();
  expect(res.status, JSON.stringify(cuerpo)).toBe(201);
  return { id: cuerpo.movement.id, period: cuerpo.movement.period };
}

/** Un movimiento registrado por el navegador; devuelve su id. */
async function delNavegador(c: Cuenta, body: Record<string, unknown>): Promise<string> {
  const res = await apiMovsPOST(apiReq("/api/v1/movements", { method: "POST", cookie: c.cookie, origin: ORIGIN, body }));
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()).movement.id;
}
const patchNavegador = (c: Cuenta, id: string, body: unknown) =>
  apiMovPATCH(apiReq(`/api/v1/movements/${id}`, { method: "PATCH", cookie: c.cookie, origin: ORIGIN, body }), { params: Promise.resolve({ id }) });

beforeEach(async () => {
  await truncateAll();
  superficie("on");
  limpiarTopes();
});
afterAll(async () => {
  superficie("off");
  await closeTestDb();
});

describe("BG-102 · el agente corrige la fecha fuera del rango de datos", () => {
  it("BG-102-a: en ciclos, una fecha cinco meses después de los datos se corrige como se registra", async () => {
    const c = await cuenta("bg102-a@example.com");
    const m = await creado(c, gasto("R1", "2026-10-10"));
    // La misma fecha, registrada: es la referencia de lo que el servidor acepta y dónde lo cuenta.
    const control = await creado(c, gasto("R2", "2027-03-10"));

    const res = await corregir(c, m.id, { date: "2027-03-10" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).movement).toMatchObject({ date: "2027-03-10", period: control.period });
    expect(await celda(c.userId, "s-mercado", control.period)).toBe(80_000);
  });

  it("BG-102-b: y una fecha meses ANTES del primer dato, también", async () => {
    const c = await cuenta("bg102-b@example.com");
    const m = await creado(c, gasto("R1", "2026-11-10"));
    const res = await corregir(c, m.id, { date: "2026-05-10" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).movement).toMatchObject({ date: "2026-05-10", period: "2026-05" });
    expect(await celda(c.userId, "s-mercado", "2026-05")).toBe(40_000);
  });

  it("BG-102-c: un ingreso con fecha anterior a todos los datos Y un periodo posterior válido se acepta", async () => {
    const c = await cuenta("bg102-c@example.com");
    const m = await creado(c, ingreso("R1", "2026-11-10"));
    const res = await corregir(c, m.id, { date: "2025-12-10", period: "2026-06" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).movement).toMatchObject({ date: "2025-12-10", period: "2026-06" });
    expect(await celda(c.userId, "c-salario", "2026-06")).toBe(2_000_000);
  });

  it("BG-102-d: negativo — un periodo ANTERIOR al de la fecha nueva sigue siendo period_not_allowed y nada cambia", async () => {
    const c = await cuenta("bg102-d@example.com");
    const m = await creado(c, ingreso("R1", "2026-11-10"));
    const antes = await volcado(c.userId);
    const res = await corregir(c, m.id, { date: "2027-04-10", period: "2027-02" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("period_not_allowed");
    expect(await volcado(c.userId)).toBe(antes);
  });
});

describe("BG-102 · el navegador corrige la fecha a un mes sin datos", () => {
  it("BG-102-e: en modo mes, del 30-dic al 2-ene del año siguiente se acepta y mueve la celda", async () => {
    const c = await cuenta("bg102-e@example.com", false);
    const id = await delNavegador(c, { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 30_000, period: "2026-12", date: "2026-12-30" });
    const res = await patchNavegador(c, id, { date: "2027-01-02" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).movement).toMatchObject({ period: "2027-01", date: "2027-01-02" });
    expect(await celda(c.userId, "s-mercado", "2026-12")).toBe(0);
    expect(await celda(c.userId, "s-mercado", "2027-01")).toBe(30_000);
  });

  it("BG-102-f: en ciclos, una fecha meses después de los datos se acepta", async () => {
    const c = await cuenta("bg102-f@example.com");
    const id = await delNavegador(c, { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 30_000, period: "2026-11", date: "2026-11-10" });
    const res = await patchNavegador(c, id, { date: "2027-04-10" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).movement).toMatchObject({ period: "2027-04", date: "2027-04-10" });
  });

  it("BG-102-g: un ingreso con fecha anterior a los datos y un periodo posterior válido se acepta", async () => {
    const c = await cuenta("bg102-g@example.com");
    const id = await delNavegador(c, { type: "income", catId: "c-salario", amount: 1_000_000, period: "2026-11", date: "2026-11-10" });
    const res = await patchNavegador(c, id, { date: "2025-12-10", period: "2026-06" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).movement).toMatchObject({ period: "2026-06", date: "2025-12-10" });
  });

  it("BG-102-h: negativo — un gasto con un periodo distinto al de su fecha sigue rechazado y nada cambia", async () => {
    const c = await cuenta("bg102-h@example.com");
    const id = await delNavegador(c, { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 30_000, period: "2026-11", date: "2026-11-10" });
    const antes = await volcado(c.userId);
    const res = await patchNavegador(c, id, { date: "2027-04-10", period: "2027-06" });
    expect(res.status).toBe(422);
    // La puerta del navegador contesta period_not_allowed con su código de siempre, nombrando el movimiento.
    expect((await res.json()).error).toEqual({ code: "period_mismatch", detail: { ids: [id] } });
    expect(await volcado(c.userId)).toBe(antes);
  });
});
