/**
 * Feature cambio-no-se-pierde — el servidor acepta el guardado comprimido (FR-3607) sin abrir una vía
 * de abuso (NFR-3608).
 * TCs: TC-CNP-144h · 145e · 146f · 147f · 148f · 150h · 151e · 152f.
 *
 * Rutas reales contra Postgres.
 */
import { gzipSync } from "node:zlib";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { signUp } from "./helpers/authClient";
import { truncateAll, closeTestDb } from "./helpers/db";
import { getSessionUser } from "@/server/session";
import { loadLedger, saveLedger } from "@/server/data/ledgerRepo";
import { buildSeed } from "@/domain";
import { CUERPO_MAX } from "@/server/schemas";
import { mismoContenido } from "@/state/intents";
import { PUT as ledgerPUT } from "@/app/api/v1/ledger/route";
import { POST as closurePOST } from "@/app/api/v1/closure/route";
import type { LedgerState, PeriodKey } from "@/domain/types";
import { GMV, gmvBase } from "../../fixtures/gmv-base";

const PASSWORD = "Contra$eña123";
const ORIGIN = "http://localhost:3100";
const PREV: PeriodKey = "2026-07";
const M: PeriodKey = "2026-08";
const HOY = "2026-08-25";

let ipCounter = 0;
const nextIp = () => `10.37.${Math.floor((++ipCounter) / 250)}.${ipCounter % 250}`;

interface Envio { cookie?: string; origin?: string; encoding?: string }

/** Una petición con el cuerpo ya en bytes: comprimido, corrupto o en claro, según la prueba. */
function reqBytes(url: string, method: string, cuerpo: Uint8Array | string, e: Envio = {}): Request {
  const headers: Record<string, string> = { origin: e.origin ?? ORIGIN, "content-type": "application/json" };
  if (e.cookie) headers.cookie = e.cookie;
  if (e.encoding) headers["content-encoding"] = e.encoding;
  return new Request(`${ORIGIN}${url}`, { method, headers, body: cuerpo as BodyInit });
}
const gz = (body: unknown): Uint8Array => gzipSync(Buffer.from(JSON.stringify(body), "utf8"));

/** Un usuario con el libro de ejemplo guardado y llevado a la revisión 6; ningún mes cerrado. */
async function usuario(email: string): Promise<{ cookie: string; userId: string; state: LedgerState }> {
  const { cookie } = await signUp(email, PASSWORD, email.split("@")[0], nextIp());
  const userId = (await getSessionUser(new Headers({ cookie })))!.userId;
  const base = gmvBase(M, PREV);
  const state: LedgerState = {
    ...buildSeed(userId, PREV),
    nodes: base.nodes.map((n) => ({ ...n, ownerId: userId })),
    budgets: base.budgets,
    actuals: base.actuals,
    movements: base.movements.map((m) => ({ ...m, ownerId: userId })),
  };
  for (let rev = 0; rev < 6; rev++) {
    const guardado = await saveLedger(userId, state, rev);
    if (!guardado.ok) throw new Error(`no se pudo sembrar: ${JSON.stringify(guardado)}`);
  }
  return { cookie, userId, state };
}

const renombrada = (state: LedgerState, nombre: string): LedgerState => ({
  ...state,
  nodes: state.nodes.map((n) => (n.id === GMV.mercado ? { ...n, name: nombre } : n)),
});
const guardado = async (userId: string) => (await loadLedger(userId))!;
const nombreDeMercado = async (userId: string) => (await guardado(userId)).state.nodes.find((n) => n.id === GMV.mercado)!.name;
const codigo = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

beforeEach(async () => {
  await truncateAll();
  process.env.LEDGER_TODAY = HOY;
});
afterAll(async () => {
  delete process.env.LEDGER_TODAY;
  await closeTestDb();
});

describe("cambio-no-se-pierde · el servidor acepta el guardado comprimido", () => {
  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607c, TC-ID: TC-CNP-144h */
  it("TC-CNP-144h: el servidor guarda un cuerpo gzip igual que uno sin comprimir", async () => {
    const u = await usuario("cnp-gz-144@example.com");
    const enviado = renombrada(u.state, "Súper");

    const res = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", gz({ baseRevision: 6, state: enviado }), { cookie: u.cookie, encoding: "gzip" }));

    expect(res.status).toBe(200);
    expect(((await res.json()) as { revision: number }).revision).toBe(7);
    const tras = await guardado(u.userId);
    expect(tras.revision).toBe(7);
    expect(tras.state.nodes.find((n) => n.id === GMV.mercado)!.name).toBe("Súper");
    // El resto llegó entero: mismos nodos, mismos movimientos y mismas cifras que se enviaron.
    expect(tras.state.nodes.map((n) => n.id).sort()).toEqual(enviado.nodes.map((n) => n.id).sort());
    expect(tras.state.movements.map((m) => m.id).sort()).toEqual(enviado.movements.map((m) => m.id).sort());
    expect(tras.state.actuals).toEqual(enviado.actuals);
    expect(tras.state.budgets).toEqual(enviado.budgets);
    // Y el cliente lo reconoce como «lo mismo que envié» tras el viaje real por la base (el dueño y
    // el orden de las listas cambian): es lo que le permite dar por entrado un guardado cuya
    // respuesta se perdió, en vez de repetirlo (FR-3603).
    expect(mismoContenido(enviado, tras.state)).toBe(true);
    expect(mismoContenido(u.state, tras.state)).toBe(false);
  });

  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607c, TC-ID: TC-CNP-145e */
  it("TC-CNP-145e: un cuerpo sin comprimir sigue aceptándose", async () => {
    const u = await usuario("cnp-gz-145@example.com");

    const res = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", JSON.stringify({ baseRevision: 6, state: renombrada(u.state, "Súper") }), { cookie: u.cookie }));

    expect(res.status).toBe(200);
    expect(((await res.json()) as { revision: number }).revision).toBe(7);
    expect(await nombreDeMercado(u.userId)).toBe("Súper");
  });

  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607e, TC-ID: TC-CNP-146f */
  it("TC-CNP-146f: un gzip corrupto recibe 400 y no cambia el libro", async () => {
    const u = await usuario("cnp-gz-146@example.com");
    const basura = new Uint8Array(200).fill(7);

    const corrupto = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", basura, { cookie: u.cookie, encoding: "gzip" }));
    const otra = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", gz({ baseRevision: 6, state: renombrada(u.state, "Súper") }), { cookie: u.cookie, encoding: "br" }));

    expect(corrupto.status).toBe(400);
    expect(await codigo(corrupto)).toBe("invalid_encoding");
    expect(otra.status).toBe(400);
    expect(await codigo(otra)).toBe("invalid_encoding");
    expect((await guardado(u.userId)).revision).toBe(6);
    expect(await nombreDeMercado(u.userId)).toBe("Mercado");
  });

  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607e, TC-ID: TC-CNP-147f */
  it("TC-CNP-147f: un gzip que se expande por encima del máximo recibe 413", async () => {
    const u = await usuario("cnp-gz-147@example.com");
    // JSON válido precedido de espacios hasta pasar del máximo: si llegara a leerse entero, se guardaría.
    const json = Buffer.from(JSON.stringify({ baseRevision: 6, state: renombrada(u.state, "Súper") }), "utf8");
    const bomba = gzipSync(Buffer.concat([Buffer.alloc(CUERPO_MAX.snapshot + 1024, " "), json]));
    expect(bomba.byteLength).toBeLessThan(100 * 1024);

    const res = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", bomba, { cookie: u.cookie, encoding: "gzip" }));

    expect(res.status).toBe(413);
    expect(await codigo(res)).toBe("payload_too_large");
    expect((await guardado(u.userId)).revision).toBe(6);
    expect(await nombreDeMercado(u.userId)).toBe("Mercado");
  });

  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607b, TC-ID: TC-CNP-148f */
  it("TC-CNP-148f: el mismo guardado recibido dos veces se aplica una sola vez", async () => {
    const u = await usuario("cnp-gz-148@example.com");
    const conMovimiento: LedgerState = {
      ...u.state,
      movements: [
        ...u.state.movements,
        { id: "mv-doble", ownerId: u.userId, type: "expense", catId: GMV.mercado, subId: null, target: GMV.mercado, amount: 50_000, period: M, createdAt: 999, date: `${M}-20T12:00` },
      ],
      actuals: { ...u.state.actuals, [GMV.mercado]: { ...u.state.actuals[GMV.mercado], [M]: 100 + 50_000 } },
    };
    const cuerpo = JSON.stringify({ baseRevision: 6, state: conMovimiento });

    const primera = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", cuerpo, { cookie: u.cookie }));
    const segunda = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", cuerpo, { cookie: u.cookie }));

    expect(primera.status).toBe(200);
    expect(((await primera.json()) as { revision: number }).revision).toBe(7);
    expect(segunda.status).toBe(409);
    expect(await codigo(segunda)).toBe("revision_conflict");
    const tras = await guardado(u.userId);
    expect(tras.revision).toBe(7);
    expect(tras.state.movements.filter((m) => m.amount === 50_000)).toHaveLength(1);
  });
});

describe("cambio-no-se-pierde · el cuerpo comprimido pasa por los mismos controles", () => {
  /** @aitri-trace FR-ID: NFR-3608, TC-ID: TC-CNP-150h */
  it("TC-CNP-150h: un cuerpo comprimido pasa por la misma validación", async () => {
    const u = await usuario("cnp-gz-150@example.com");
    const repetido = { baseRevision: 6, state: { ...u.state, nodes: [...u.state.nodes, u.state.nodes[0]] } };

    const enClaro = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", JSON.stringify(repetido), { cookie: u.cookie }));
    const comprimido = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", gz(repetido), { cookie: u.cookie, encoding: "gzip" }));

    expect(enClaro.status).toBe(422);
    expect(await codigo(enClaro)).toBe("invalid_payload");
    expect(comprimido.status).toBe(422);
    expect(await codigo(comprimido)).toBe("invalid_payload");
    expect((await guardado(u.userId)).revision).toBe(6);
  });

  /** @aitri-trace FR-ID: NFR-3608, TC-ID: TC-CNP-151e */
  it("TC-CNP-151e: un cuerpo comprimido sin sesión o con origen ajeno se rechaza sin descomprimirse", async () => {
    const u = await usuario("cnp-gz-151@example.com");
    const cuerpo = gz({ baseRevision: 6, state: renombrada(u.state, "Súper") });

    const sinSesion = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", cuerpo, { encoding: "gzip" }));
    const origenAjeno = await ledgerPUT(reqBytes("/api/v1/ledger", "PUT", cuerpo, { cookie: u.cookie, encoding: "gzip", origin: "https://otro.example" }));

    expect(sinSesion.status).toBe(401);
    expect(origenAjeno.status).toBe(403);
    expect(await codigo(origenAjeno)).toBe("origin_not_allowed");
    expect((await guardado(u.userId)).revision).toBe(6);
    expect(await nombreDeMercado(u.userId)).toBe("Mercado");
  });

  /** @aitri-trace FR-ID: NFR-3608, TC-ID: TC-CNP-152f */
  it("TC-CNP-152f: una ruta que no declara gzip no descomprime", async () => {
    const u = await usuario("cnp-gz-152@example.com");

    const res = await closurePOST(reqBytes("/api/v1/closure", "POST", gz({ baseRevision: 6 }), { cookie: u.cookie, encoding: "gzip" }));

    expect(res.status).toBe(422);
    expect(await codigo(res)).toBe("invalid_payload");
    const tras = await guardado(u.userId);
    expect(tras.revision).toBe(6);
    expect(tras.state.closure?.closedThrough ?? null).toBeNull();
  });
});
