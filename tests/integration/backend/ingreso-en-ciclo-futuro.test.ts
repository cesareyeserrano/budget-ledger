/**
 * Feature ingreso-en-ciclo-futuro · EP-02 — las dos puertas HTTP.
 *
 * Módulo:       tests/integration/backend/ingreso-en-ciclo-futuro.test.ts
 * Propósito:    Contra Postgres real y los route handlers reales: el guardado completo y el PATCH del
 *               navegador con un periodo elegido (FR-3501, FR-3504), el agente registrando y corrigiendo
 *               con `period` (FR-3505, FR-3506) y los campos `datePeriod`/`openingCycle` (FR-3508). Más
 *               las regresiones de las puertas (NFR-3501, 3503-3508). Cada rechazo se comprueba con su
 *               código exacto Y con que la base no cambió.
 * Dependencias: el Postgres efímero del globalSetup, ./helpers/agente.
 *
 * Cifras inventadas. Ciclos con día de pago 21: «2026-12» va del 21-nov-2026 al 20-dic-2026.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeTestDb, truncateAll } from "./helpers/db";
import {
  ORIGIN, agentReq, apiReq, celda, conClave, crearToken, libro, limpiarTopes, newUser, revisionDe, sembrar, superficie, volcado,
} from "./helpers/agente";
import { closeMonthFor, insertMovement, loadLedger } from "@/server/data/ledgerRepo";
import { applyCyclesFor } from "@/server/data/cyclesRepo";
import type { LedgerState, PeriodKey } from "@/domain";
import { GET as movsGET, POST as movsPOST } from "@/app/api/agent/v1/movements/route";
import { PATCH as movPATCH } from "@/app/api/agent/v1/movements/[key]/route";
import { GET as summaryGET } from "@/app/api/agent/v1/summary/route";
import { GET as periodGET } from "@/app/api/agent/v1/period/route";
import { GET as ledgerGET, PUT as ledgerPUT } from "@/app/api/v1/ledger/route";
import { POST as apiMovsPOST } from "@/app/api/v1/movements/route";
import { PATCH as apiMovPATCH } from "@/app/api/v1/movements/[id]/route";

const DIA21 = { mode: "cycle", anchorDay: 21, eomPolicy: "last_day" } as const;
const CAMPOS_VIGENTES = ["id", "type", "target", "targetName", "amount", "period", "date", "note", "from", "to", "ref", "agent"];

interface Cuenta { cookie: string; userId: string; token: string; tokenId: string }

/** Una cuenta con el árbol de prueba; en ciclos (día 21) salvo que se pida modo mes. */
async function cuenta(email: string, opts: { ciclos?: boolean; state?: (id: string) => LedgerState } = {}): Promise<Cuenta> {
  const u = await newUser(email);
  await sembrar(u.userId, (opts.state ?? ((id: string) => libro(id)))(u.userId));
  if (opts.ciclos ?? true) {
    const r = await applyCyclesFor(u.userId, await revisionDe(u.userId), DIA21, "2026-10-10");
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
  const t = await crearToken(u.userId);
  return { ...u, token: t.token, tokenId: t.id };
}

const registrar = (c: Cuenta, body: unknown): Promise<Response> =>
  movsPOST(agentReq("/movements", { token: c.token, method: "POST", body }));
const corregir = (c: Cuenta, key: string, body: unknown): Promise<Response> =>
  movPATCH(agentReq(`/movements/${encodeURIComponent(key)}`, { token: c.token, method: "PATCH", body }), conClave(key));
const porRef = async (c: Cuenta, ref: string) => (await (await movsGET(agentReq(`/movements?ref=${encodeURIComponent(ref)}`, { token: c.token }))).json()).movement;
const ingreso = (ref: string, date: string, extra: Record<string, unknown> = {}) =>
  ({ type: "income", target: "c-salario", amount: 5_000_000, date, ref, ...extra });

async function creado(c: Cuenta, body: unknown): Promise<{ id: string; movement: Record<string, unknown> }> {
  const res = await registrar(c, body);
  const cuerpo = await res.json();
  expect(res.status, JSON.stringify(cuerpo)).toBe(201);
  return { id: cuerpo.movement.id, movement: cuerpo.movement };
}

async function ingresoDelResumen(c: Cuenta, period: PeriodKey): Promise<number> {
  const r = await (await summaryGET(agentReq(`/summary?period=${period}`, { token: c.token }))).json();
  return r.totals.income.actual;
}

/**
 * Cierra hasta `hasta` inclusive. El servidor deriva qué mes cierra a partir del periodo en curso que
 * recibe; según dónde estén los datos ese es el mismo periodo o el anterior, así que se avanza el
 * periodo en curso hasta que la frontera llega a `hasta`.
 */
async function cerrarHasta(c: Cuenta, hasta: PeriodKey): Promise<void> {
  let enCurso: PeriodKey = hasta;
  for (let i = 0; i < 3; i++) {
    const actual = (await loadLedger(c.userId))!.state.closure?.closedThrough ?? null;
    if (actual === hasta) return;
    const r = await closeMonthFor(c.userId, await revisionDe(c.userId), enCurso);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const [y, m] = enCurso.split("-").map(Number) as [number, number];
    enCurso = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  expect((await loadLedger(c.userId))!.state.closure?.closedThrough).toBe(hasta);
}

/** Un ingreso registrado por el navegador; devuelve su id. */
async function ingresoManual(c: Cuenta, period: PeriodKey, date: string, amount = 1_000_000): Promise<string> {
  const res = await apiMovsPOST(apiReq("/api/v1/movements", {
    method: "POST", cookie: c.cookie, origin: ORIGIN, body: { type: "income", catId: "c-salario", amount, period, date },
  }));
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()).movement.id;
}
const patchNavegador = (c: Cuenta, id: string, body: unknown, cookie = c.cookie) =>
  apiMovPATCH(apiReq(`/api/v1/movements/${id}`, { method: "PATCH", cookie, origin: ORIGIN, body }), { params: Promise.resolve({ id }) });

beforeEach(async () => {
  await truncateAll();
  superficie("on");
  limpiarTopes();
});
afterAll(async () => {
  superficie("off");
  await closeTestDb();
});

describe("FR-3501 / FR-3504 · la puerta del navegador", () => {
  it("TC-ICF-006h: el guardado completo acepta un ingreso diferido y lo conserva tras releer", async () => {
    // @aitri-tc TC-ICF-006h
    const c = await cuenta("admin@admin.com");
    const { revision, state } = await (await ledgerGET(apiReq("/api/v1/ledger", { cookie: c.cookie }))).json();
    state.movements.push({ id: "m-dif", ownerId: c.userId, type: "income", catId: "c-salario", subId: null, target: "c-salario", amount: 1_000_000, period: "2027-06", date: "2026-11-10T12:00", createdAt: 1 });
    state.actuals["c-salario"] = { ...(state.actuals["c-salario"] ?? {}), "2027-06": 1_000_000 };
    const put = await ledgerPUT(apiReq("/api/v1/ledger", { method: "PUT", cookie: c.cookie, origin: ORIGIN, body: { baseRevision: revision, state } }));
    expect(put.status, await put.clone().text()).toBe(200);
    expect((await put.json()).revision).toBe(revision + 1);
    const leido = await (await ledgerGET(apiReq("/api/v1/ledger", { cookie: c.cookie }))).json();
    expect(leido.state.movements.find((m: { id: string }) => m.id === "m-dif")).toMatchObject({ period: "2027-06", date: "2026-11-10T12:00" });
    expect(await celda(c.userId, "c-salario", "2027-06")).toBe(1_000_000);
  });

  it("TC-ICF-007f: el guardado completo rechaza un ingreso en un periodo anterior a su fecha", async () => {
    // @aitri-tc TC-ICF-007f
    const c = await cuenta("admin@admin.com");
    const { revision, state } = await (await ledgerGET(apiReq("/api/v1/ledger", { cookie: c.cookie }))).json();
    state.movements.push({ id: "m-atras", ownerId: c.userId, type: "income", catId: "c-salario", subId: null, target: "c-salario", amount: 1_000_000, period: "2026-10", date: "2026-11-10T12:00", createdAt: 1 });
    state.actuals["c-salario"] = { ...(state.actuals["c-salario"] ?? {}), "2026-10": 1_000_000 };
    const put = await ledgerPUT(apiReq("/api/v1/ledger", { method: "PUT", cookie: c.cookie, origin: ORIGIN, body: { baseRevision: revision, state } }));
    expect(put.status).toBe(422);
    const err = (await put.json()).error;
    expect(err.code).toBe("period_mismatch");
    expect(err.detail.ids).toContain("m-atras");
    expect(await revisionDe(c.userId)).toBe(revision);
  });

  it("TC-ICF-034f: editar con el ciclo resultante cerrado se rechaza y el libro no cambia", async () => {
    // @aitri-tc TC-ICF-034f
    const c = await cuenta("admin@admin.com");
    const id = await ingresoManual(c, "2026-12", "2026-11-10T12:00");
    await cerrarHasta(c, "2027-01");
    const antes = await volcado(c.userId);
    const res = await patchNavegador(c, id, { date: "2027-01-15T12:00" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("closed_period_violation");
    expect(await volcado(c.userId)).toBe(antes);
  });

  it("TC-ICF-038e: el periodo elegido desde el navegador sobrevive a la relectura", async () => {
    // @aitri-tc TC-ICF-038e
    const c = await cuenta("admin@admin.com");
    const id = await ingresoManual(c, "2026-11", "2026-11-10T12:00");
    const res = await patchNavegador(c, id, { period: "2027-06" });
    expect(res.status, await res.clone().text()).toBe(200);
    const leido = await (await ledgerGET(apiReq("/api/v1/ledger", { cookie: c.cookie }))).json();
    expect(leido.state.movements.find((m: { id: string }) => m.id === id)).toMatchObject({ period: "2027-06", date: "2026-11-10T12:00" });
    expect(await celda(c.userId, "c-salario", "2027-06")).toBe(1_000_000);
    expect(await celda(c.userId, "c-salario", "2026-11")).toBe(0);
  });
});

describe("FR-3505 · el agente registra con periodo", () => {
  it("TC-ICF-040h: el agente registra un ingreso en el ciclo que abre", async () => {
    // @aitri-tc TC-ICF-040h
    const c = await cuenta("admin@admin.com");
    const antesNov = await ingresoDelResumen(c, "2026-11");
    const { movement } = await creado(c, ingreso("L900", "2026-11-19", { period: "2026-12" }));
    expect(movement).toMatchObject({ period: "2026-12", date: "2026-11-19" });
    expect(await ingresoDelResumen(c, "2026-12")).toBe(5_000_000);
    expect(await ingresoDelResumen(c, "2026-11")).toBe(antesNov);
  });

  it("TC-ICF-041f: un periodo anterior a la fecha devuelve period_not_allowed", async () => {
    // @aitri-tc TC-ICF-041f
    const c = await cuenta("admin@admin.com");
    const antes = await volcado(c.userId);
    const res = await registrar(c, ingreso("L901", "2026-11-10", { period: "2026-10" }));
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatchObject({ code: "period_not_allowed", detail: { datePeriod: "2026-11", period: "2026-10" } });
    expect(await volcado(c.userId)).toBe(antes);
  });

  it("TC-ICF-042f: un gasto con otro periodo devuelve period_not_allowed", async () => {
    // @aitri-tc TC-ICF-042f
    const c = await cuenta("admin@admin.com");
    const rev = await revisionDe(c.userId);
    const res = await registrar(c, { type: "expense", target: "s-mercado", amount: 50_000, date: "2026-11-10", period: "2026-12", ref: "L902" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("period_not_allowed");
    expect(await revisionDe(c.userId)).toBe(rev);
  });

  it("TC-ICF-044f: un periodo elegido cerrado devuelve closed_period_violation", async () => {
    // @aitri-tc TC-ICF-044f
    const c = await cuenta("admin@admin.com");
    await cerrarHasta(c, "2026-12");
    const rev = await revisionDe(c.userId);
    const res = await registrar(c, ingreso("L903", "2026-11-19", { period: "2026-12" }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("closed_period_violation");
    expect(await revisionDe(c.userId)).toBe(rev);
  });

  it("TC-ICF-045e: idempotencia con periodo: repetir da 200, otro periodo da 409", async () => {
    // @aitri-tc TC-ICF-045e
    const c = await cuenta("admin@admin.com");
    const cuerpo = ingreso("L900", "2026-11-19", { period: "2026-12" });
    const { id } = await creado(c, cuerpo);
    const otra = await registrar(c, cuerpo);
    expect(otra.status).toBe(200);
    expect((await otra.json()).movement.id).toBe(id);
    const choque = await registrar(c, { ...cuerpo, period: "2026-11" });
    expect(choque.status).toBe(409);
    const err = (await choque.json()).error;
    expect(err.code).toBe("reference_conflict");
    expect(err.detail.movement).toMatchObject({ id, period: "2026-12" });
    const conL900 = (await loadLedger(c.userId))!.state.movements.filter((m) => m.origin?.ref === "L900");
    expect(conL900).toHaveLength(1);
  });

  it("TC-ICF-046e: un gasto con period igual al de su fecha se acepta", async () => {
    // @aitri-tc TC-ICF-046e
    const c = await cuenta("admin@admin.com");
    const { movement } = await creado(c, { type: "expense", target: "s-mercado", amount: 50_000, date: "2026-11-10", period: "2026-11", ref: "L903" });
    expect(movement.period).toBe("2026-11");
  });

  it("TC-ICF-047e: paridad: el mismo ingreso por el agente y por el navegador da las mismas cifras", async () => {
    // @aitri-tc TC-ICF-047e
    const a = await cuenta("a@example.com");
    const b = await cuenta("b@example.com");
    await creado(a, ingreso("L904", "2026-11-19", { period: "2026-12" }));
    const res = await apiMovsPOST(apiReq("/api/v1/movements", {
      method: "POST", cookie: b.cookie, origin: ORIGIN,
      body: { type: "income", catId: "c-salario", amount: 5_000_000, period: "2026-12", date: "2026-11-19" },
    }));
    expect(res.status, await res.clone().text()).toBe(201);
    for (const p of ["2026-11", "2026-12"] as PeriodKey[]) {
      const ra = await (await summaryGET(agentReq(`/summary?period=${p}`, { token: a.token }))).json();
      const rb = await (await summaryGET(agentReq(`/summary?period=${p}`, { token: b.token }))).json();
      expect({ t: ra.totals, b: ra.balance }).toEqual({ t: rb.totals, b: rb.balance });
    }
    expect(await celda(a.userId, "c-salario", "2026-12")).toBe(await celda(b.userId, "c-salario", "2026-12"));
  });
});

describe("FR-3506 · el agente corrige el periodo", () => {
  it("TC-ICF-050h: el agente pasa un ingreso al ciclo que abre solo con period", async () => {
    // @aitri-tc TC-ICF-050h
    const c = await cuenta("admin@admin.com");
    await creado(c, ingreso("L910", "2026-11-19"));
    const res = await corregir(c, "ref:L910", { period: "2026-12" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).movement).toMatchObject({ period: "2026-12", date: "2026-11-19" });
  });

  it("TC-ICF-051e: y lo devuelve al ciclo de su fecha", async () => {
    // @aitri-tc TC-ICF-051e
    const c = await cuenta("admin@admin.com");
    await creado(c, ingreso("L910", "2026-11-19", { period: "2026-12" }));
    const res = await corregir(c, "ref:L910", { period: "2026-11" });
    expect(res.status).toBe(200);
    expect((await res.json()).movement.period).toBe("2026-11");
  });

  it("TC-ICF-052f: corregir a un periodo anterior devuelve period_not_allowed", async () => {
    // @aitri-tc TC-ICF-052f
    const c = await cuenta("admin@admin.com");
    await creado(c, ingreso("L910", "2026-11-19"));
    const antes = await volcado(c.userId);
    const res = await corregir(c, "ref:L910", { period: "2026-10" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("period_not_allowed");
    expect(await volcado(c.userId)).toBe(antes);
    expect((await porRef(c, "L910")).period).toBe("2026-11");
  });

  it("TC-ICF-053f: corregir el periodo de un gasto devuelve period_not_allowed", async () => {
    // @aitri-tc TC-ICF-053f
    const c = await cuenta("admin@admin.com");
    await creado(c, { type: "expense", target: "s-mercado", amount: 50_000, date: "2026-11-10", ref: "L911" });
    const res = await corregir(c, "ref:L911", { period: "2026-12" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("period_not_allowed");
  });

  it("TC-ICF-055e: corregir a un ciclo lejano sin datos amplía el rango", async () => {
    // @aitri-tc TC-ICF-055e
    const c = await cuenta("admin@admin.com");
    await creado(c, ingreso("L912", "2026-11-10"));
    const res = await corregir(c, "ref:L912", { period: "2027-06" });
    expect(res.status, await res.clone().text()).toBe(200);
    const lista = await (await movsGET(agentReq("/movements?period=2027-06", { token: c.token }))).json();
    expect(lista.movements.map((m: { ref: string }) => m.ref)).toEqual(["L912"]);
  });
});

describe("FR-3508 · el agente ve dónde cuenta y la propuesta", () => {
  it("TC-ICF-070h: registrar sin periodo devuelve datePeriod y la propuesta", async () => {
    // @aitri-tc TC-ICF-070h
    const c = await cuenta("admin@admin.com");
    const { movement } = await creado(c, ingreso("L920", "2026-11-19"));
    expect(movement).toMatchObject({ period: "2026-11", datePeriod: "2026-11", openingCycle: "2026-12" });
  });

  it("TC-ICF-071e: tras pasarlo, la lectura por referencia lo refleja", async () => {
    // @aitri-tc TC-ICF-071e
    const c = await cuenta("admin@admin.com");
    await creado(c, ingreso("L920", "2026-11-19"));
    expect((await corregir(c, "ref:L920", { period: "2026-12" })).status).toBe(200);
    expect(await porRef(c, "L920")).toMatchObject({ period: "2026-12", datePeriod: "2026-11", openingCycle: "2026-12" });
  });

  it("TC-ICF-072f: fuera de la ventana o en un gasto la propuesta es nula", async () => {
    // @aitri-tc TC-ICF-072f
    const c = await cuenta("admin@admin.com");
    const a = (await creado(c, ingreso("L921", "2026-11-10"))).movement;
    const b = (await creado(c, { type: "expense", target: "s-mercado", amount: 50_000, date: "2026-11-19", ref: "L922" })).movement;
    expect(a).toMatchObject({ openingCycle: null, datePeriod: "2026-11" });
    expect(b).toMatchObject({ openingCycle: null, datePeriod: "2026-11" });
  });

  it("TC-ICF-073e: en modo mes la propuesta siempre es nula", async () => {
    // @aitri-tc TC-ICF-073e
    const c = await cuenta("admin@admin.com", { ciclos: false });
    const { movement } = await creado(c, ingreso("L923", "2026-11-28"));
    expect(movement).toMatchObject({ period: "2026-11", datePeriod: "2026-11", openingCycle: null });
  });

  it("TC-ICF-074h: la lista de un periodo trae los campos nuevos y conserva los viejos", async () => {
    // @aitri-tc TC-ICF-074h
    const c = await cuenta("admin@admin.com");
    await creado(c, ingreso("L930", "2026-11-19"));
    await creado(c, ingreso("L931", "2026-11-10", { amount: 200_000 }));
    await creado(c, { type: "expense", target: "s-mercado", amount: 80_000, date: "2026-11-05", ref: "L932", note: "Plaza" });
    const { period, movements } = await (await movsGET(agentReq("/movements?period=2026-11", { token: c.token }))).json();
    expect(period).toBe("2026-11");
    expect(movements).toHaveLength(3);
    for (const m of movements) expect(Object.keys(m).sort()).toEqual([...CAMPOS_VIGENTES, "datePeriod", "openingCycle"].sort());
    const porReferencia = Object.fromEntries(movements.map((m: { ref: string }) => [m.ref, m]));
    expect(porReferencia.L930).toMatchObject({ type: "income", targetName: "Salario", amount: 5_000_000, period: "2026-11", date: "2026-11-19", datePeriod: "2026-11", openingCycle: "2026-12", from: null, to: null, agent: { id: c.tokenId, name: "Agent-L" } });
    expect(porReferencia.L931).toMatchObject({ amount: 200_000, openingCycle: null });
    expect(porReferencia.L932).toMatchObject({ type: "expense", targetName: "Mercado", note: "Plaza", openingCycle: null });
  });
});

describe("Regresiones de las puertas (NFR-3501, 3503-3508)", () => {
  it("TC-ICF-101h: agente sin periodo: cae en el periodo de su fecha", async () => {
    // @aitri-tc TC-ICF-101h
    const c = await cuenta("admin@admin.com");
    expect((await creado(c, ingreso("L940", "2026-11-10"))).movement.period).toBe("2026-11");
  });

  it("TC-ICF-103f: el navegador sigue rechazando un gasto fuera de su periodo", async () => {
    // @aitri-tc TC-ICF-103f
    const c = await cuenta("admin@admin.com");
    const res = await apiMovsPOST(apiReq("/api/v1/movements", {
      method: "POST", cookie: c.cookie, origin: ORIGIN,
      body: { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 50_000, period: "2026-12", date: "2026-11-10" },
    }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("period_mismatch");
  });

  it("TC-ICF-107h: una operación de bolsillo del agente sigue sin corregirse", async () => {
    // @aitri-tc TC-ICF-107h
    const c = await cuenta("admin@admin.com", { ciclos: false, state: (id) => libro(id, { actuals: { "c-salario": { "2026-10": 3_000_000 } } }) });
    await creado(c, { type: "transfer", from: "@disponible", to: "s-viaje", amount: 200_000, date: "2026-10-10", ref: "L941" });
    const res = await corregir(c, "ref:L941", { amount: 1_000 });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("unsupported_type");
  });

  it("TC-ICF-109f: el navegador rechaza mover un gasto de periodo", async () => {
    // @aitri-tc TC-ICF-109f
    const c = await cuenta("admin@admin.com");
    const res = await apiMovsPOST(apiReq("/api/v1/movements", {
      method: "POST", cookie: c.cookie, origin: ORIGIN,
      body: { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 50_000, period: "2026-11", date: "2026-11-10" },
    }));
    const id = (await res.json()).movement.id;
    const patch = await patchNavegador(c, id, { period: "2026-12" });
    expect(patch.status).toBe(422);
    expect((await patch.json()).error).toMatchObject({ code: "period_mismatch", detail: { ids: [id] } });
    expect((await loadLedger(c.userId))!.state.movements.find((m) => m.id === id)!.period).toBe("2026-11");
  });

  it("TC-ICF-110h: mismo registro dos veces: un solo movimiento", async () => {
    // @aitri-tc TC-ICF-110h
    const c = await cuenta("admin@admin.com");
    const { id } = await creado(c, ingreso("L950", "2026-11-10"));
    const otra = await registrar(c, ingreso("L950", "2026-11-10"));
    expect(otra.status).toBe(200);
    expect((await otra.json()).movement.id).toBe(id);
  });

  it("TC-ICF-111e: dos registros simultáneos con la misma referencia dejan uno", async () => {
    // @aitri-tc TC-ICF-111e
    const c = await cuenta("admin@admin.com");
    const cuerpo = ingreso("L951", "2026-11-19", { period: "2026-12" });
    const [r1, r2] = await Promise.all([registrar(c, cuerpo), registrar(c, cuerpo)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    const [m1, m2] = [(await r1.json()).movement, (await r2.json()).movement];
    expect(m1.id).toBe(m2.id);
    expect((await loadLedger(c.userId))!.state.movements.filter((m) => m.origin?.ref === "L951")).toHaveLength(1);
  });

  it("TC-ICF-112f: misma referencia con otro monto: 409", async () => {
    // @aitri-tc TC-ICF-112f
    const c = await cuenta("admin@admin.com");
    await creado(c, ingreso("L950", "2026-11-10"));
    const res = await registrar(c, ingreso("L950", "2026-11-10", { amount: 4_000_000 }));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("reference_conflict");
  });

  it("TC-ICF-115f: un campo desconocido devuelve 422 invalid_payload", async () => {
    // @aitri-tc TC-ICF-115f
    const c = await cuenta("admin@admin.com");
    const rev = await revisionDe(c.userId);
    const res = await registrar(c, ingreso("L952", "2026-11-19", { period: "2026-12", ownerId: "otro" }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("invalid_payload");
    expect(await revisionDe(c.userId)).toBe(rev);
  });

  it("TC-ICF-116h: registrar en un periodo cerrado sin period sigue dando closed_period_violation", async () => {
    // @aitri-tc TC-ICF-116h
    const c = await cuenta("admin@admin.com");
    await cerrarHasta(c, "2026-11");
    const res = await registrar(c, ingreso("L953", "2026-11-10"));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("closed_period_violation");
  });

  it("TC-ICF-117e: la regla de reserva sigue respondiendo domain_rule_violation", async () => {
    // @aitri-tc TC-ICF-117e
    const c = await cuenta("admin@admin.com", { ciclos: false, state: (id) => libro(id, { actuals: { "c-salario": { "2026-10": 3_000_000 } } }) });
    await creado(c, { type: "transfer", from: "@disponible", to: "s-viaje", amount: 200_000, date: "2026-10-10", ref: "L954" });
    const res = await registrar(c, { type: "transfer", from: "s-viaje", to: "@disponible", amount: 300_000, date: "2026-10-12", ref: "L955" });
    expect(res.status).toBe(422);
    const err = (await res.json()).error;
    expect(err.code).toBe("domain_rule_violation");
    expect(err.detail.violations[0].rule).toBe("piso");
  });

  it("TC-ICF-118f: hoja inválida: sigue invalid_target aunque venga period", async () => {
    // @aitri-tc TC-ICF-118f
    const c = await cuenta("admin@admin.com");
    const res = await registrar(c, { type: "income", target: "g-ingresos", amount: 1_000, date: "2026-11-19", period: "2026-12", ref: "L956" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("invalid_target");
  });

  it("TC-ICF-119h: un libro existente da las mismas cifras tras el cambio", async () => {
    // @aitri-tc TC-ICF-119h
    const c = await cuenta("admin@admin.com");
    const ins = [
      { type: "income", catId: "c-salario", amount: 3_000_000, period: "2026-10", date: "2026-10-05" },
      { type: "income", catId: "c-salario", amount: 3_000_000, period: "2026-12", date: "2026-11-19" },
      { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 400_000, period: "2026-11", date: "2026-11-02" },
      { type: "expense", catId: "c-alimentacion", subId: "s-mercado", amount: 250_000, period: "2026-12", date: "2026-12-01" },
    ] as const;
    for (const m of ins) {
      const r = await insertMovement(c.userId, m as never);
      expect(r && "movement" in r, JSON.stringify(r)).toBe(true);
    }
    const esperado: Record<string, { ing: number; gas: number; disp: number }> = {
      "2026-10": { ing: 3_000_000, gas: 0, disp: 3_000_000 },
      "2026-11": { ing: 0, gas: 400_000, disp: 2_600_000 },
      "2026-12": { ing: 3_000_000, gas: 250_000, disp: 5_350_000 },
      "2027-01": { ing: 0, gas: 0, disp: 5_350_000 },
    };
    for (const [p, e] of Object.entries(esperado)) {
      const r = await (await summaryGET(agentReq(`/summary?period=${p}`, { token: c.token }))).json();
      expect({ p, ing: r.totals.income.actual, gas: r.totals.expense.actual, disp: r.balance.available, res: r.balance.reserved })
        .toEqual({ p, ing: e.ing, gas: e.gas, disp: e.disp, res: 0 });
    }
  });

  it("TC-ICF-121f: el guardado completo sigue rechazando un gasto movido", async () => {
    // @aitri-tc TC-ICF-121f
    const c = await cuenta("admin@admin.com");
    const { revision, state } = await (await ledgerGET(apiReq("/api/v1/ledger", { cookie: c.cookie }))).json();
    state.movements.push({ id: "g-movido", ownerId: c.userId, type: "expense", catId: "c-alimentacion", subId: "s-mercado", target: "s-mercado", amount: 50_000, period: "2026-12", date: "2026-11-10T12:00", createdAt: 1 });
    state.actuals["s-mercado"] = { ...(state.actuals["s-mercado"] ?? {}), "2026-12": 50_000 };
    const put = await ledgerPUT(apiReq("/api/v1/ledger", { method: "PUT", cookie: c.cookie, origin: ORIGIN, body: { baseRevision: revision, state } }));
    expect(put.status).toBe(422);
    const err = (await put.json()).error;
    expect(err.code).toBe("period_mismatch");
    expect(err.detail.ids).toContain("g-movido");
  });

  it("TC-ICF-122h: el periodo solo afecta a la cuenta del token", async () => {
    // @aitri-tc TC-ICF-122h
    const a = await cuenta("a@example.com");
    const b = await cuenta("b@example.com");
    const antesB = await volcado(b.userId);
    await creado(a, ingreso("L960", "2026-11-19", { period: "2026-12" }));
    expect(await celda(a.userId, "c-salario", "2026-12")).toBe(5_000_000);
    expect(await volcado(b.userId)).toBe(antesB);
  });

  it("TC-ICF-123f: entradas adversas en period: 422 sin tocar el libro", async () => {
    // @aitri-tc TC-ICF-123f
    const c = await cuenta("admin@admin.com");
    const antes = await volcado(c.userId);
    const malos: unknown[] = ["9999-12", "2026-12' OR 1=1", "2026-12\u0000", 2026, ["2026-12"], "x".repeat(10_000)];
    for (const [i, period] of malos.entries()) {
      const res = await registrar(c, ingreso(`L97${i}`, "2026-11-19", { period }));
      expect(res.status, String(period).slice(0, 20)).toBe(422);
      expect((await res.json()).error.code).toBe("invalid_payload");
    }
    expect(await volcado(c.userId)).toBe(antes);
  });

  it("TC-ICF-124f: una clave que el calendario de la cuenta no tiene se rechaza", async () => {
    // @aitri-tc TC-ICF-124f
    const c = await cuenta("admin@admin.com", { ciclos: false });
    const rev = await revisionDe(c.userId);
    const res = await registrar(c, ingreso("L980", "2026-11-10", { period: "2026-12t" }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("period_not_allowed");
    expect(await revisionDe(c.userId)).toBe(rev);
  });

  it("TC-ICF-125e: cambiar el periodo de un movimiento de otro usuario: 404", async () => {
    // @aitri-tc TC-ICF-125e
    const a = await cuenta("a@example.com");
    const b = await cuenta("b@example.com");
    const idA = await ingresoManual(a, "2026-11", "2026-11-10T12:00");
    const antes = await volcado(a.userId);
    const res = await patchNavegador(a, idA, { period: "2026-12" }, b.cookie);
    expect(res.status).toBe(404);
    expect(await volcado(a.userId)).toBe(antes);
  });
});

describe("FR-3510 · la consulta de periodo propone el ciclo que abre", () => {
  const periodo = async (c: Cuenta, date: string) => periodGET(agentReq(`/period?date=${date}`, { token: c.token }));

  it("TC-ICF-090h: GET /period propone el ciclo que abre para una fecha de la ventana", async () => {
    // @aitri-tc TC-ICF-090h
    const c = await cuenta("admin@admin.com");
    const res = await periodo(c, "2026-11-19");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      period: "2026-11", mode: "cycle", start: "2026-10-21", end: "2026-11-20", closed: false, incomeOpeningCycle: "2026-12",
    });
  });

  it("TC-ICF-091f: fuera de la ventana no propone nada", async () => {
    // @aitri-tc TC-ICF-091f
    const c = await cuenta("admin@admin.com");
    const fuera = await periodo(c, "2026-11-10");
    expect(fuera.status).toBe(200);
    expect(await fuera.json()).toMatchObject({ period: "2026-11", incomeOpeningCycle: null });
  });

  it("TC-ICF-093f: una fecha inválida sigue respondiendo 400 invalid_date", async () => {
    // @aitri-tc TC-ICF-093f
    const c = await cuenta("admin@admin.com");
    for (const date of ["2026-02-30", "2026-13-01"]) {
      const res = await periodo(c, date);
      expect(res.status, date).toBe(400);
      const cuerpo = await res.json();
      expect(cuerpo.error.code).toBe("invalid_date");
      expect(cuerpo).not.toHaveProperty("incomeOpeningCycle");
    }
  });

  it("TC-ICF-092e: en modo mes nunca propone; con el 21 en lunes festivo la ventana empieza el 16", async () => {
    // @aitri-tc TC-ICF-092e
    const mes = await cuenta("a@example.com", { ciclos: false });
    expect(await (await periodo(mes, "2026-11-28")).json()).toMatchObject({ mode: "month", incomeOpeningCycle: null });
    const ciclos = await cuenta("b@example.com");
    expect(await (await periodo(ciclos, "2028-08-16")).json()).toMatchObject({ period: "2028-08", incomeOpeningCycle: "2028-09" });
    expect(await (await periodo(ciclos, "2028-08-15")).json()).toMatchObject({ period: "2028-08", incomeOpeningCycle: null });
  });
});
