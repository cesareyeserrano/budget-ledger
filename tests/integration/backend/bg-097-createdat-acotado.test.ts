/**
 * BG-097 — un `createdAt` sin cota congelaba el contador compartido del servidor.
 *
 * Módulo:       tests/integration/backend/bg-097-createdat-acotado.test.ts
 * Propósito:    El PUT del snapshot rechaza (422) un `createdAt` enorme, fraccionario o negativo en
 *               movimientos y en notas de celda, y sigue aceptando los valores de siempre. Y aunque un
 *               valor así ya esté guardado, la secuencia de `nextSeq()` no se envenena: sigue
 *               avanzando para el dueño y para cualquier otra cuenta del proceso.
 * Dependencias: ruta real PUT /api/v1/ledger, ledgerRepo (saveLedger, insertMovement); el Postgres efímero.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";

import { signUp } from "./helpers/authClient";
import { truncateAll, closeTestDb, createTestUser, testDb } from "./helpers/db";
import { getSessionUser } from "@/server/session";
import { buildSeed } from "@/domain";
import { isLeaf } from "@/domain/tree";
import { __resetSeq, nextSeq, seedSeq, seedSeqFrom, SEQ_MAX, SEQ_SEED_MAX } from "@/domain/ids";
import { PUT as ledgerPUT } from "@/app/api/v1/ledger/route";
import { insertMovement, loadLedger, saveLedger } from "@/server/data/ledgerRepo";
import { celdaCuadrada } from "../../helpers/cuadre";
import type { LedgerState, PeriodKey } from "@/domain/types";

const ORIGIN = "http://localhost:3100";
const SEP: PeriodKey = "2026-09";

beforeEach(async () => {
  await truncateAll();
  __resetSeq();
});
afterAll(async () => { await closeTestDb(); });

let ip = 0;
async function usuario(nombre: string): Promise<{ cookie: string; userId: string }> {
  ip += 1;
  const { cookie } = await signUp(`${nombre}@example.com`, "Contra$eña123", nombre, `10.97.0.${ip}`);
  return { cookie, userId: (await getSessionUser(new Headers({ cookie })))!.userId };
}
const put = (cookie: string, baseRevision: number, state: LedgerState) =>
  ledgerPUT(new Request(`${ORIGIN}/api/v1/ledger`, {
    method: "PUT",
    headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, state }),
  }));
const movimientos = async (userId: string) =>
  Number(((await testDb().execute(sql`SELECT count(*) AS n FROM movement WHERE owner_id = ${userId}`)) as unknown as { n: string }[])[0]!.n);

function hoja(s: LedgerState, tipo: "income" | "expense"): string {
  return s.nodes.find((n) => n.type === tipo && isLeaf(n, s.nodes))!.id;
}
/** Un ledger con un gasto cuadrado cuyo `createdAt` es el dado. */
function conGasto(ownerId: string, createdAt: number): LedgerState {
  const seed = buildSeed(ownerId, SEP);
  const s0: LedgerState = { ...seed, budgets: {}, actuals: {}, movements: [] };
  const s = celdaCuadrada(s0, hoja(s0, "expense"), SEP, 5_000);
  return { ...s, movements: s.movements.map((m) => ({ ...m, createdAt })) };
}
/** Un ledger con una nota de celda cuyo `createdAt` es el dado. */
function conNota(ownerId: string, createdAt: number): LedgerState {
  const seed = buildSeed(ownerId, SEP);
  return { ...seed, cellNotes: { [hoja(seed, "expense")]: { [SEP]: [{ id: "nota-1", createdAt, text: "Recibo" }] } } };
}

describe("BG-097 · el PUT del snapshot acota createdAt", () => {
  it("BG-097-a: un movimiento con createdAt 9e18 responde 422 y no se guarda", async () => {
    const { cookie, userId } = await usuario("bg097-enorme");
    const res = await put(cookie, 0, conGasto(userId, 9e18));
    expect(res.status).toBe(422);
    expect(await movimientos(userId)).toBe(0);
  });

  it("BG-097-b: un createdAt fraccionario (1.5) responde 422, no 500", async () => {
    const { cookie, userId } = await usuario("bg097-fraccion");
    const res = await put(cookie, 0, conGasto(userId, 1.5));
    expect(res.status).toBe(422);
    expect(await movimientos(userId)).toBe(0);
  });

  it("BG-097-c: un createdAt negativo responde 422", async () => {
    const { cookie, userId } = await usuario("bg097-negativo");
    expect((await put(cookie, 0, conGasto(userId, -1))).status).toBe(422);
  });

  it("BG-097-d: una nota de celda con createdAt fuera de cota responde 422; la misma con uno normal se guarda", async () => {
    const { cookie, userId } = await usuario("bg097-nota");
    expect((await put(cookie, 0, conNota(userId, 9e18))).status).toBe(422);
    expect((await put(cookie, 0, conNota(userId, 2.5))).status).toBe(422);
    expect((await put(cookie, 0, conNota(userId, 42))).status).toBe(200);
  });

  it("BG-097-e: los valores de siempre entran — 0, un contador pequeño y el borde exacto SEQ_MAX", async () => {
    const { cookie, userId } = await usuario("bg097-control");
    expect((await put(cookie, 0, conGasto(userId, 0))).status).toBe(200);
    expect((await put(cookie, 1, conGasto(userId, 1_234))).status).toBe(200);
    expect((await put(cookie, 2, conGasto(userId, SEQ_MAX))).status).toBe(200);
    expect((await put(cookie, 3, conGasto(userId, SEQ_MAX + 1))).status).toBe(422);
  });
});

describe("BG-097 · un valor ya guardado no envenena la secuencia compartida", () => {
  it("BG-097-f: con un 9e18 guardado por una cuenta, los movimientos nuevos de OTRA cuenta siguen avanzando", async () => {
    const A = "user-bg097-a";
    const B = "user-bg097-b";
    await createTestUser(A, "bg097-a@example.com");
    await createTestUser(B, "bg097-b@example.com");
    // saveLedger no pasa por el esquema: así queda en la base un valor como los de antes del arreglo.
    expect((await saveLedger(A, conGasto(A, 9e18), 0)).ok).toBe(true);
    expect((await saveLedger(B, conGasto(B, 10), 0)).ok).toBe(true);

    const { state: sa } = (await loadLedger(A))!;
    const r1 = await insertMovement(A, { type: "income", catId: hoja(sa, "income"), period: SEP, amount: "1000", date: `${SEP}-10T12:00` });
    const { state: sb } = (await loadLedger(B))!;
    const r2 = await insertMovement(B, { type: "income", catId: hoja(sb, "income"), period: SEP, amount: "1000", date: `${SEP}-11T12:00` });
    const r3 = await insertMovement(B, { type: "income", catId: hoja(sb, "income"), period: SEP, amount: "2000", date: `${SEP}-12T12:00` });
    const c = [r1, r2, r3].map((r) => {
      expect(r && "movement" in r, JSON.stringify(r)).toBe(true);
      return (r as { movement: { createdAt: number } }).movement.createdAt;
    });

    expect(c.every((v) => Number.isSafeInteger(v) && v <= SEQ_MAX)).toBe(true);
    expect(c[1]).toBeGreaterThan(c[0]!);
    expect(c[2]).toBeGreaterThan(c[1]!);
    expect(c[1]).toBeGreaterThan(10);
  });
});

describe("BG-097 · seedSeq ignora un suelo fuera de cota", () => {
  it("BG-097-g: sembrar con 9e18, Infinity o NaN no mueve el contador; nextSeq sigue sumando 1", () => {
    seedSeq(100);
    seedSeq(9e18);
    seedSeq(Number.POSITIVE_INFINITY);
    seedSeq(Number.NaN);
    expect([nextSeq(), nextSeq(), nextSeq()]).toEqual([101, 102, 103]);
  });

  it("BG-097-h: seedSeqFrom salta el valor envenenado y toma el mayor de los válidos", () => {
    seedSeqFrom({
      movements: [{ createdAt: 9e18 }, { createdAt: 70 }],
      cellNotes: { n: { [SEP]: [{ createdAt: 1e300 }, { createdAt: 80 }] } },
    });
    expect(nextSeq()).toBe(81);
  });

  it("BG-097-i: el borde SEQ_SEED_MAX sí siembra y el contador avanza desde ahí sin perder el +1", () => {
    seedSeq(SEQ_SEED_MAX);
    expect([nextSeq(), nextSeq()]).toEqual([SEQ_SEED_MAX + 1, SEQ_SEED_MAX + 2]);
  });
});

describe("BG-113 · todo lo que genera el contador lo acepta el PUT", () => {
  it("BG-113-a: con un createdAt en el tope ya guardado, el movimiento siguiente se puede volver a guardar", async () => {
    const { cookie, userId } = await usuario("bg113-tope");
    expect((await put(cookie, 0, conGasto(userId, SEQ_MAX))).status).toBe(200);
    const { state } = (await loadLedger(userId))!;
    const r = await insertMovement(userId, { type: "income", catId: hoja(state, "income"), period: SEP, amount: "1000", date: `${SEP}-10T12:00` });
    expect(r && "movement" in r, JSON.stringify(r)).toBe(true);
    const tras = (await loadLedger(userId))!;
    const nuevo = tras.state.movements.find((m) => m.type === "income")!;
    expect(nuevo.createdAt).toBeLessThanOrEqual(SEQ_MAX);
    expect((await put(cookie, tras.revision, tras.state)).status).toBe(200);
  });

  it("BG-113-b: un valor aceptado por el PUT pero por encima de la cota de siembra no mueve el contador", () => {
    seedSeq(100);
    seedSeq(SEQ_MAX);
    seedSeqFrom({ movements: [{ createdAt: SEQ_MAX }, { createdAt: SEQ_SEED_MAX + 1 }, { createdAt: 200 }] });
    expect(nextSeq()).toBe(201);
  });
});
