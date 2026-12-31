/**
 * BL-103 — la fecha de un movimiento no puede pasar del año 2100, por ninguna puerta de escritura.
 *
 * Módulo:       tests/integration/backend/bl-103-fecha-con-tope-de-ano.test.ts
 * Propósito:    Una fecha como 9999-01-05 estiraría el calendario del dueño hasta ese año y haría
 *               lento cada cálculo. Se prueban las cinco puertas: registrar y corregir desde el
 *               navegador, registrar y corregir desde el agente, y guardar el libro entero.
 * Dependencias: el Postgres efímero del globalSetup, ./helpers/agente. Cifras inventadas.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeTestDb, truncateAll } from "./helpers/db";
import {
  ORIGIN, agentReq, apiReq, conClave, crearToken, libro, limpiarTopes, newUser, revisionDe, sembrar, superficie, volcado,
} from "./helpers/agente";
import { loadLedger } from "@/server/data/ledgerRepo";
import { applyCyclesFor } from "@/server/data/cyclesRepo";
import { POST as movsPOST } from "@/app/api/agent/v1/movements/route";
import { PATCH as movPATCH } from "@/app/api/agent/v1/movements/[key]/route";
import { POST as apiMovsPOST } from "@/app/api/v1/movements/route";
import { PATCH as apiMovPATCH } from "@/app/api/v1/movements/[id]/route";
import { PUT as ledgerPUT } from "@/app/api/v1/ledger/route";

const LEJOS = "9999-01-05T12:00";

beforeEach(async () => {
  await truncateAll();
  superficie("on");
  limpiarTopes();
});
afterAll(async () => {
  superficie("off");
  await closeTestDb();
});

describe.each([["meses", false], ["ciclos", true]] as const)("BL-103 · tope de año, en modo %s", (modo, ciclos) => {
  it("ninguna puerta guarda una fecha del año 9999", async () => {
    const u = await newUser(`bl103-${modo}@example.com`);
    await sembrar(u.userId, libro(u.userId));
    if (ciclos) {
      const r = await applyCyclesFor(u.userId, await revisionDe(u.userId), { mode: "cycle", anchorDay: 21, eomPolicy: "last_day" }, "2026-10-10");
      expect(r.ok, JSON.stringify(r)).toBe(true);
    }
    const { token } = await crearToken(u.userId);
    const gasto = { type: "expense", target: "s-mercado", amount: 40_000, date: "2026-10-05T12:00", ref: "L1" };
    const alta = await movsPOST(agentReq("/movements", { token, method: "POST", body: gasto }));
    expect(alta.status).toBe(201);
    const { id, period } = (await alta.json()).movement as { id: string; period: string };
    const antes = await volcado(u.userId);

    const nav = { cookie: u.cookie, origin: ORIGIN };
    const estados: Record<string, number> = {
      "agente registra": (await movsPOST(agentReq("/movements", { token, method: "POST", body: { ...gasto, date: LEJOS, ref: "L2" } }))).status,
      "agente corrige": (await movPATCH(agentReq(`/movements/${id}`, { token, method: "PATCH", body: { date: LEJOS } }), conClave(id))).status,
      "navegador registra": (await apiMovsPOST(apiReq("/api/v1/movements", {
        ...nav, method: "POST", body: { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 1_000, period, date: LEJOS },
      }))).status,
      "navegador corrige": (await apiMovPATCH(
        apiReq(`/api/v1/movements/${id}`, { ...nav, method: "PATCH", body: { date: LEJOS } }), { params: Promise.resolve({ id }) },
      )).status,
    };
    const { state, revision } = (await loadLedger(u.userId))!;
    const torcido = { ...state, movements: state.movements.map((m) => ({ ...m, date: LEJOS })) };
    estados["navegador guarda el libro"] = (await ledgerPUT(apiReq("/api/v1/ledger", { ...nav, method: "PUT", body: { baseRevision: revision, state: torcido } }))).status;

    // La puerta del agente contesta 400 `invalid_date`; la del navegador, 422. Las dos rechazan.
    expect(estados).toEqual({
      "agente registra": 400, "agente corrige": 400, "navegador registra": 422, "navegador corrige": 422, "navegador guarda el libro": 422,
    });
    expect(await volcado(u.userId)).toEqual(antes);
  });
});
