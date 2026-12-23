/**
 * Feature cambio-no-se-pierde — la lectura del libro espera al guardado en curso (FR-3606) y el
 * servidor sigue rechazando las escrituras con revisión vieja (NFR-3601).
 * TCs: TC-CNP-060h · 061e · 063f · 065e · 070h · 071f · 072f · 073e.
 *
 * Rutas reales contra Postgres. Una escritura «en curso» es una petición cuyo cuerpo se envía en dos
 * trozos con una pausa que la prueba controla: el manejador ya entró y está leyendo el cuerpo.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { signUp } from "./helpers/authClient";
import { truncateAll, closeTestDb } from "./helpers/db";
import { getSessionUser } from "@/server/session";
import { loadLedger, saveLedger } from "@/server/data/ledgerRepo";
import { buildSeed } from "@/domain";
import { GET as ledgerGET, PUT as ledgerPUT } from "@/app/api/v1/ledger/route";
import { POST as closurePOST, DELETE as closureDELETE } from "@/app/api/v1/closure/route";
import { PUT as horizonPUT } from "@/app/api/v1/preferences/horizon/route";
import type { LedgerState, PeriodKey } from "@/domain/types";
import { GMV, gmvBase } from "../../fixtures/gmv-base";

const PASSWORD = "Contra$eña123";
const ORIGIN = "http://localhost:3100";
const PREV: PeriodKey = "2026-07";
const M: PeriodKey = "2026-08";
const HOY = "2026-08-25";

let ipCounter = 0;
const nextIp = () => `10.36.${Math.floor((++ipCounter) / 250)}.${ipCounter % 250}`;

function req(url: string, init: { method?: string; cookie?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${ORIGIN}${url}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

/**
 * Una petición cuyo cuerpo llega en dos trozos: el primero al instante y el segundo cuando la prueba
 * llama a `terminar()`. Mientras tanto el manejador está leyendo el cuerpo: la escritura está en curso.
 */
function reqEnDosTrozos(url: string, method: string, cookie: string, body: unknown): { request: Request; terminar: () => void } {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const mitad = Math.max(1, Math.floor(bytes.byteLength / 2));
  let controlador!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controlador = c;
      c.enqueue(bytes.slice(0, mitad));
    },
  });
  const request = new Request(`${ORIGIN}${url}`, {
    method,
    headers: { origin: ORIGIN, cookie, "content-type": "application/json" },
    body: stream,
    // Node exige declarar el modo dúplex cuando el cuerpo es un stream.
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  return {
    request,
    terminar: () => {
      controlador.enqueue(bytes.slice(mitad));
      controlador.close();
    },
  };
}

/** Deja pasar tiempo real suficiente para que una petición sin retener hubiera respondido. */
const respiro = () => new Promise((r) => setTimeout(r, 250));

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
const nombreDeMercado = async (userId: string) => (await loadLedger(userId))!.state.nodes.find((n) => n.id === GMV.mercado)!.name;

beforeEach(async () => {
  await truncateAll();
  process.env.LEDGER_TODAY = HOY;
});
afterAll(async () => {
  delete process.env.LEDGER_TODAY;
  await closeTestDb();
});

describe("cambio-no-se-pierde · la lectura espera al guardado en curso", () => {
  /** @aitri-trace FR-ID: FR-3606, US-ID: US-3606, AC-ID: AC-3606a, TC-ID: TC-CNP-060h */
  it("TC-CNP-060h: la lectura espera al guardado en curso y devuelve su resultado", async () => {
    // @aitri-tc TC-CNP-060h
    const u = await usuario("cnp060@example.com");
    const put = reqEnDosTrozos("/api/v1/ledger", "PUT", u.cookie, { baseRevision: 6, state: renombrada(u.state, "Súper") });
    const escritura = ledgerPUT(put.request);
    let leida = false;
    const lectura = ledgerGET(req("/api/v1/ledger", { cookie: u.cookie })).then((r) => { leida = true; return r; });
    await respiro();
    expect(leida).toBe(false); // el guardado sigue en curso: la lectura espera
    put.terminar();
    expect((await escritura).status).toBe(200);
    const res = await lectura;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { revision: number; state: LedgerState };
    expect(body.revision).toBe(7);
    expect(body.state.nodes.find((n) => n.id === GMV.mercado)!.name).toBe("Súper");
  });

  /** @aitri-trace FR-ID: FR-3606, US-ID: US-3606, AC-ID: AC-3606b, TC-ID: TC-CNP-061e */
  it("TC-CNP-061e: si el guardado en curso termina en 409, la lectura responde el estado vigente", async () => {
    // @aitri-tc TC-CNP-061e
    const u = await usuario("cnp061@example.com");
    const put = reqEnDosTrozos("/api/v1/ledger", "PUT", u.cookie, { baseRevision: 4, state: renombrada(u.state, "Súper") });
    const escritura = ledgerPUT(put.request);
    const lectura = ledgerGET(req("/api/v1/ledger", { cookie: u.cookie }));
    await respiro();
    put.terminar();
    expect((await escritura).status).toBe(409);
    const res = await lectura;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { revision: number; state: LedgerState };
    expect(body.revision).toBe(6);
    expect(body.state.nodes.find((n) => n.id === GMV.mercado)!.name).toBe("Mercado");
  });

  /** @aitri-trace FR-ID: FR-3606, US-ID: US-3606, AC-ID: AC-3606d, TC-ID: TC-CNP-063f */
  it("TC-CNP-063f: una escritura de otra cuenta no hace esperar", async () => {
    // @aitri-tc TC-CNP-063f
    const uno = await usuario("cnp063a@example.com");
    const dos = await usuario("cnp063b@example.com");
    const put = reqEnDosTrozos("/api/v1/ledger", "PUT", dos.cookie, { baseRevision: 6, state: renombrada(dos.state, "Súper") });
    let escrita = false;
    const escritura = ledgerPUT(put.request).then((r) => { escrita = true; return r; });
    const res = await ledgerGET(req("/api/v1/ledger", { cookie: uno.cookie }));
    expect(res.status).toBe(200);
    expect(escrita).toBe(false); // la lectura de la cuenta 1 respondió con el PUT de la 2 aún en curso
    expect(((await res.json()) as { revision: number }).revision).toBe(6);
    put.terminar();
    expect((await escritura).status).toBe(200);
  });

  /** @aitri-trace FR-ID: FR-3606, US-ID: US-3606, AC-ID: AC-3606d, TC-ID: TC-CNP-065e */
  it("TC-CNP-065e: preferencias no retienen la lectura", async () => {
    // @aitri-tc TC-CNP-065e
    const u = await usuario("cnp065@example.com");
    const put = reqEnDosTrozos("/api/v1/preferences/horizon", "PUT", u.cookie, { horizon: 2 });
    let escrita = false;
    const escritura = horizonPUT(put.request).then((r) => { escrita = true; return r; });
    const res = await ledgerGET(req("/api/v1/ledger", { cookie: u.cookie }));
    expect(res.status).toBe(200);
    expect(escrita).toBe(false); // el PUT de preferencias sigue en curso y la lectura ya respondió
    put.terminar();
    expect((await escritura).status).toBe(200);
  });
});

describe("cambio-no-se-pierde · el servidor sigue rechazando la revisión vieja", () => {
  /** @aitri-trace FR-ID: NFR-3601, TC-ID: TC-CNP-070h */
  it("TC-CNP-070h: un guardado con la revisión vigente sigue entrando", async () => {
    // @aitri-tc TC-CNP-070h
    const u = await usuario("cnp070@example.com");
    const res = await ledgerPUT(req("/api/v1/ledger", { method: "PUT", cookie: u.cookie, body: { baseRevision: 6, state: renombrada(u.state, "Súper") } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revision: 7 });
    expect(await nombreDeMercado(u.userId)).toBe("Súper");
  });

  /** @aitri-trace FR-ID: NFR-3601, TC-ID: TC-CNP-071f */
  it("TC-CNP-071f: un guardado con revisión vieja sigue recibiendo 409 y no escribe", async () => {
    // @aitri-tc TC-CNP-071f
    const u = await usuario("cnp071@example.com");
    const res = await ledgerPUT(req("/api/v1/ledger", { method: "PUT", cookie: u.cookie, body: { baseRevision: 5, state: renombrada(u.state, "Súper") } }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: "revision_conflict" }, revision: 6 });
    expect((await loadLedger(u.userId))!.revision).toBe(6);
    expect(await nombreDeMercado(u.userId)).toBe("Mercado");
  });

  /** @aitri-trace FR-ID: NFR-3601, TC-ID: TC-CNP-072f */
  it("TC-CNP-072f: un cierre con revisión vieja sigue recibiendo 409 y no cierra", async () => {
    // @aitri-tc TC-CNP-072f
    const u = await usuario("cnp072@example.com");
    const res = await closurePOST(req("/api/v1/closure", { method: "POST", cookie: u.cookie, body: { baseRevision: 5 } }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("revision_conflict");
    const guardado = (await loadLedger(u.userId))!;
    expect(guardado.revision).toBe(6);
    expect(guardado.state.closure?.closedThrough ?? null).toBeNull();
  });

  /** @aitri-trace FR-ID: NFR-3601, TC-ID: TC-CNP-073e */
  it("TC-CNP-073e: una reapertura con revisión vieja sigue recibiendo 409", async () => {
    // @aitri-tc TC-CNP-073e
    const u = await usuario("cnp073@example.com");
    const cierre = await closurePOST(req("/api/v1/closure", { method: "POST", cookie: u.cookie, body: { baseRevision: 6 } }));
    expect(cierre.status).toBe(200);
    expect((await loadLedger(u.userId))!.state.closure?.closedThrough).toBe(PREV);
    const res = await closureDELETE(req("/api/v1/closure", { method: "DELETE", cookie: u.cookie, body: { baseRevision: 6 } }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("revision_conflict");
    expect((await loadLedger(u.userId))!.state.closure?.closedThrough).toBe(PREV);
  });
});
