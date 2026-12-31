/**
 * BL-080 — cargar el libro mientras otro lo guarda devuelve UNA revisión entera, no trozos de dos.
 *
 * Módulo:       tests/integration/backend/bl-080-lectura-de-una-sola-foto.test.ts
 * Propósito:    `loadLedger` leía la cabecera y cada tabla por separado: un guardado en medio daba las
 *               celdas nuevas con el número de revisión viejo. Aquí cada guardado escribe en una celda
 *               el número de la revisión que crea, así que toda carga tiene que traer los dos iguales.
 * Dependencias: ledgerRepo (saveLedger, loadLedger); el Postgres efímero. Cifras inventadas.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeTestDb, createTestUser, truncateAll } from "./helpers/db";
import { libro } from "./helpers/agente";
import { loadLedger, saveLedger } from "@/server/data/ledgerRepo";

const DUENO = "user-bl080";
const GUARDADOS = 60;
const marca = (n: number) => libro(DUENO, { budgets: { "s-mercado": { "2026-10": n } } });

beforeEach(async () => { await truncateAll(); });
afterAll(async () => { await closeTestDb(); });

describe("BL-080 · lectura coherente", () => {
  it("con guardados y cargas a la vez, la celda siempre es la de la revisión que se devuelve", async () => {
    await createTestUser(DUENO, "bl080@example.com");
    expect((await saveLedger(DUENO, marca(1), 0)).ok).toBe(true);

    let guardando = true;
    const torcidas: string[] = [];
    let cargas = 0;
    const lector = async () => {
      while (guardando) {
        const { revision, state } = (await loadLedger(DUENO))!;
        cargas += 1;
        const celda = state.budgets["s-mercado"]?.["2026-10"];
        if (celda !== revision) torcidas.push(`revisión ${revision} con la celda de la ${celda}`);
      }
    };
    const lectores = [lector(), lector(), lector()];
    try {
      for (let r = 1; r <= GUARDADOS; r++) expect(await saveLedger(DUENO, marca(r + 1), r)).toMatchObject({ ok: true, revision: r + 1 });
    } finally {
      guardando = false;
      await Promise.all(lectores);
    }
    expect(cargas).toBeGreaterThan(GUARDADOS / 2);
    expect(torcidas).toEqual([]);
  });
});
