/**
 * BG-103 — PUT /api/v1/ledger/start aceptaba una clave de transición como mes de inicio.
 *
 * Módulo:       tests/integration/backend/bg-103-inicio-sin-clave-de-transicion.test.ts
 * Propósito:    `startMonth` tiene que ser una clave del calendario del dueño; antes entraba una transición
 *               que el calendario del dueño no tiene: con «2026-05t» en modo mes la apertura contaba 0
 *               y activar ciclos después respondía 500 (CHECK `cycle_cfg_restore_ck`). Ahora la ruta
 *               responde el 422 `invalid_payload` de un cuerpo malo y la base no cambia; los meses
 *               válidos siguen entrando, y una transición que el calendario sí tiene sigue siendo
 *               legítima (eso lo cubre TC-CIC-114f).
 * Dependencias: ruta real PUT /api/v1/ledger/start; el Postgres efímero; ./helpers/agente.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeTestDb, truncateAll } from "./helpers/db";
import { ORIGIN, apiReq, libro, newUser, revisionDe, sembrar, volcado } from "./helpers/agente";
import { calendarOf, loadLedger } from "@/server/data/ledgerRepo";
import { applyCyclesFor } from "@/server/data/cyclesRepo";
import { startPutSchema } from "@/server/schemas";
import { PUT as startPUT } from "@/app/api/v1/ledger/start/route";

const DIA21 = { mode: "cycle", anchorDay: 21, eomPolicy: "last_day" } as const;

beforeEach(async () => { await truncateAll(); });
afterAll(async () => { await closeTestDb(); });

async function cuenta(email: string): Promise<{ cookie: string; userId: string }> {
  const u = await newUser(email);
  await sembrar(u.userId, libro(u.userId));
  return u;
}
const poner = async (c: { cookie: string; userId: string }, startMonth: string, openingBalance: number | null = 1_000_000) =>
  startPUT(apiReq("/api/v1/ledger/start", {
    method: "PUT", cookie: c.cookie, origin: ORIGIN,
    body: { baseRevision: await revisionDe(c.userId), startMonth, openingBalance },
  }));

describe("BG-103 · el mes de inicio no admite una clave de transición", () => {
  it("BG-103-a: «2026-05t» responde 422 invalid_payload y no escribe nada", async () => {
    const c = await cuenta("bg103-a@example.com");
    const antes = await volcado(c.userId);
    const res = await poner(c, "2026-05t");
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("invalid_payload");
    expect(await volcado(c.userId)).toBe(antes);
    expect((await loadLedger(c.userId))!.state.startMonth ?? null).toBeNull();
  });

  it("BG-103-b: un mes válido sigue entrando y se guarda tal cual", async () => {
    const c = await cuenta("bg103-b@example.com");
    const res = await poner(c, "2026-05");
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ startMonth: "2026-05", openingBalance: 1_000_000 });
    expect((await loadLedger(c.userId))!.state.startMonth).toBe("2026-05");
  });

  it("BG-103-c: en ciclos, una transición que el calendario NO tiene también se rechaza; sus claves reales entran", async () => {
    const c = await cuenta("bg103-c@example.com");
    const ciclos = await applyCyclesFor(c.userId, await revisionDe(c.userId), DIA21, "2026-10-10");
    expect(ciclos.ok, JSON.stringify(ciclos)).toBe(true);
    const claves = calendarOf((await loadLedger(c.userId))!.state, "2026-01", "2026-12").keys("2026-01", "2026-12");
    expect(claves).not.toContain("2026-05t");

    expect((await poner(c, "2026-05t")).status).toBe(422);
    const res = await poner(c, "2026-05");
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await loadLedger(c.userId))!.state.startMonth).toBe("2026-05");
  });

  it("BG-103-d: la forma sigue siendo del esquema — «2026-13» y «2026-5» no llegan al repositorio", async () => {
    const de = (startMonth: string) => startPutSchema.safeParse({ baseRevision: 0, startMonth, openingBalance: 0 }).success;
    expect(de("2026-13")).toBe(false);
    expect(de("2026-5")).toBe(false);
    expect(de("2026-12")).toBe(true);
  });

  it("BG-103-e: con un inicio ya declarado, intentar cambiarlo a una transición lo deja como estaba", async () => {
    const c = await cuenta("bg103-d@example.com");
    expect((await poner(c, "2026-04")).status).toBe(200);
    expect((await poner(c, "2026-06t")).status).toBe(422);
    expect((await loadLedger(c.userId))!.state.startMonth).toBe("2026-04");
  });
});
