/**
 * Feature cambio-no-se-pierde — el canal en vivo saluda con la revisión vigente (FR-3605) y el sync
 * en vivo sigue igual (NFR-3602).
 * TCs: TC-CNP-050h · 054f · 081e · 082f.
 *
 * Rutas reales contra Postgres. Los plazos son tiempos de espera de lectura, no mediciones.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { signUp } from "./helpers/authClient";
import { truncateAll, closeTestDb } from "./helpers/db";
import { getSessionUser } from "@/server/session";
import { saveLedger } from "@/server/data/ledgerRepo";
import { buildSeed } from "@/domain";
import { GET as streamGET } from "@/app/api/v1/sync/stream/route";
import { PUT as ledgerPUT } from "@/app/api/v1/ledger/route";
import type { LedgerState, PeriodKey } from "@/domain/types";
import { GMV, gmvBase } from "../../fixtures/gmv-base";

const PASSWORD = "Contra$eña123";
const ORIGIN = "http://localhost:3100";
const PREV: PeriodKey = "2026-07";
const M: PeriodKey = "2026-08";
const HOY = "2026-08-25";

let ipCounter = 0;
const nextIp = () => `10.38.${Math.floor((++ipCounter) / 250)}.${ipCounter % 250}`;

/** Una cuenta con sesión; con `revision` > 0, además con el libro de ejemplo llevado a esa revisión. */
async function cuenta(email: string, revision: number): Promise<{ cookie: string; userId: string; state: LedgerState }> {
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
  for (let rev = 0; rev < revision; rev++) {
    const guardado = await saveLedger(userId, state, rev);
    if (!guardado.ok) throw new Error(`no se pudo sembrar: ${JSON.stringify(guardado)}`);
  }
  return { cookie, userId, state };
}

/** Un stream abierto del que se va leyendo texto. `cerrar()` lo cancela, como un navegador que se va. */
interface Stream { texto: () => string; hasta: (fragmento: string, ms?: number) => Promise<boolean>; durante: (ms: number) => Promise<string>; cerrar: () => Promise<void> }
const abiertos: Stream[] = [];

async function abrir(cookie: string): Promise<Stream> {
  const res = await streamGET(new Request(`${ORIGIN}/api/v1/sync/stream`, { headers: { origin: ORIGIN, cookie } }));
  expect(res.status).toBe(200);
  const lector = res.body!.getReader();
  const dec = new TextDecoder();
  let acumulado = "";
  let vivo = true;
  void (async () => {
    try {
      while (vivo) {
        const { done, value } = await lector.read();
        if (done) break;
        acumulado += dec.decode(value, { stream: true });
      }
    } catch { /* cancelado */ }
  })();
  const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const s: Stream = {
    texto: () => acumulado,
    hasta: async (fragmento, ms = 3000) => {
      const fin = Date.now() + ms;
      while (Date.now() < fin) {
        if (acumulado.includes(fragmento)) return true;
        await pausa(10);
      }
      return acumulado.includes(fragmento);
    },
    durante: async (ms) => { await pausa(ms); return acumulado; },
    cerrar: async () => { vivo = false; await lector.cancel().catch(() => {}); },
  };
  abiertos.push(s);
  return s;
}

const put = (cookie: string, body: unknown) =>
  ledgerPUT(new Request(`${ORIGIN}/api/v1/ledger`, {
    method: "PUT",
    headers: { origin: ORIGIN, cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
const renombrada = (state: LedgerState, nombre: string): LedgerState => ({
  ...state,
  nodes: state.nodes.map((n) => (n.id === GMV.mercado ? { ...n, name: nombre } : n)),
});

beforeEach(async () => {
  await truncateAll();
  process.env.LEDGER_TODAY = HOY;
});
afterEach(async () => {
  for (const s of abiertos.splice(0)) await s.cerrar();
});
afterAll(async () => {
  delete process.env.LEDGER_TODAY;
  await closeTestDb();
});

describe("cambio-no-se-pierde · el canal en vivo saluda con la revisión vigente", () => {
  /** @aitri-trace FR-ID: FR-3605, US-ID: US-3605, AC-ID: AC-3605a, TC-ID: TC-CNP-050h */
  it("TC-CNP-050h: el canal en vivo saluda con la revisión vigente", async () => {
    const c = await cuenta("cnp-hola-050@example.com", 7);

    const s = await abrir(c.cookie);

    expect(await s.hasta('event: hello\ndata: {"revision":7}\n\n')).toBe(true);
    const texto = s.texto();
    expect(texto.startsWith(": connected\n\n")).toBe(true);
    expect(texto.indexOf(": connected")).toBeLessThan(texto.indexOf("event: hello"));
  });

  /** @aitri-trace FR-ID: FR-3605, US-ID: US-3605, AC-ID: AC-3605a, TC-ID: TC-CNP-054f */
  it("TC-CNP-054f: sin libro no hay saludo, y el saludo nunca lleva datos de otra cuenta", async () => {
    const sinLibro = await cuenta("cnp-hola-054a@example.com", 0);
    await cuenta("cnp-hola-054b@example.com", 9);

    const s = await abrir(sinLibro.cookie);
    const texto = await s.durante(300);

    expect(texto).toBe(": connected\n\n");
    expect(texto).not.toContain("hello");
    expect(texto).not.toContain("revision");
    expect(texto).not.toContain("9");
  });
});

describe("cambio-no-se-pierde · el sync en vivo sigue igual tras el saludo", () => {
  /** @aitri-trace FR-ID: NFR-3602, TC-ID: TC-CNP-081e */
  it("TC-CNP-081e: tras el saludo, el evento revision sigue llegando igual", async () => {
    const c = await cuenta("cnp-hola-081@example.com", 6);
    const s = await abrir(c.cookie);
    expect(await s.hasta('event: hello\ndata: {"revision":6}\n\n')).toBe(true);

    const res = await put(c.cookie, { baseRevision: 6, state: renombrada(c.state, "Súper") });

    expect(res.status).toBe(200);
    expect(await s.hasta('event: revision\ndata: {"revision":7}\n\n')).toBe(true);
  });

  /** @aitri-trace FR-ID: NFR-3602, TC-ID: TC-CNP-082f */
  it("TC-CNP-082f: el stream de otra cuenta no recibe nada", async () => {
    const uno = await cuenta("cnp-hola-082a@example.com", 6);
    const dos = await cuenta("cnp-hola-082b@example.com", 4);
    const sUno = await abrir(uno.cookie);
    const sDos = await abrir(dos.cookie);
    expect(await sUno.hasta('data: {"revision":6}')).toBe(true);
    expect(await sDos.hasta('data: {"revision":4}')).toBe(true);
    const antes = sDos.texto();

    const res = await put(uno.cookie, { baseRevision: 6, state: renombrada(uno.state, "Súper") });

    expect(res.status).toBe(200);
    // La cuenta 1 sí lo recibe: la publicación ocurrió; la 2 no recibe nada en ese plazo.
    expect(await sUno.hasta('event: revision\ndata: {"revision":7}\n\n')).toBe(true);
    expect(await sDos.durante(300)).toBe(antes);
  });
});
