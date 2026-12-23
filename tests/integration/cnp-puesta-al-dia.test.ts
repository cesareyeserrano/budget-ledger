// @vitest-environment jsdom
/**
 * Feature cambio-no-se-pierde — una página que cargó atrasada se pone al día sola (FR-3605).
 * TCs: TC-CNP-051h · 052e · 053e.
 *
 * El store real contra un servidor falso que guarda revisión y estado como el de verdad (409 si la
 * revisión base no es la vigente). `revisionVista(n)` es lo que el canal en vivo llama al saludar.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSeed } from "@/domain";
import type { LedgerState } from "@/domain/types";
import { P0 } from "../helpers/periods";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Api {
  revision: number;
  stored: LedgerState;
  /** Lecturas del libro que han LLEGADO al servidor. */
  gets: number;
  /** Si está puesta, la próxima lectura responde lo que había al llegar, pero solo al soltarla. */
  retener: boolean;
  soltar: () => void;
}

function stubServer(stored: LedgerState, revision: number): Api {
  const api: Api = { revision, stored, gets: 0, retener: false, soltar: () => {} };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, req?: RequestInit) => {
      const u = String(url);
      if (u.includes("/preferences/horizon")) return new Response("{}", { status: 404 });
      if ((req?.method ?? "GET") === "PUT") {
        const body = JSON.parse(String(req!.body)) as { baseRevision: number; state: LedgerState };
        if (body.baseRevision !== api.revision) {
          return new Response(JSON.stringify({ error: { code: "revision_conflict" }, revision: api.revision }), { status: 409 });
        }
        api.revision += 1;
        api.stored = body.state;
        return new Response(JSON.stringify({ revision: api.revision }), { status: 200 });
      }
      api.gets += 1;
      // El snapshot se toma cuando LLEGA la petición.
      const snapshot = JSON.stringify({ revision: api.revision, state: api.stored });
      if (api.retener) {
        api.retener = false;
        await new Promise<void>((r) => { api.soltar = r; });
      }
      return new Response(snapshot, { status: 200 });
    })
  );
  return api;
}

const renombrada = (s: LedgerState, id: string, nombre: string): LedgerState => ({
  ...s,
  nodes: s.nodes.map((n) => (n.id === id ? { ...n, name: nombre } : n)),
});

async function cargarStore() {
  vi.resetModules();
  return (await import("@/state/store")).useLedgerStore;
}
const nombre = (s: LedgerState, id: string) => s.nodes.find((n) => n.id === id)!.name;

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); });

describe("cambio-no-se-pierde · una página atrasada se pone al día sola", () => {
  const semilla = buildSeed("local", P0);
  const MERCADO = semilla.nodes.find((n) => n.level === "category")!.id;

  /** @aitri-trace FR-ID: FR-3605, US-ID: US-3605, AC-ID: AC-3605a, TC-ID: TC-CNP-051h */
  it("TC-CNP-051h: una página atrasada se pone al día al recibir el saludo", async () => {
    const api = stubServer(semilla, 6);
    const store = await cargarStore();
    await store.getState().hydrate();
    expect(api.gets).toBe(1);
    // Otra sesión escribe: el servidor pasa a la 7 y esta página no se entera.
    api.stored = renombrada(semilla, MERCADO, "Súper");
    api.revision = 7;

    store.getState().revisionVista(7);
    await delay(20);

    expect(api.gets).toBe(2);
    expect(nombre(store.getState().data, MERCADO)).toBe("Súper");
    // La revisión local es la 7: el siguiente guardado sale con ella y entra sin conflicto.
    store.getState().renameNode(MERCADO, "Súper 2");
    await delay(20);
    expect(api.revision).toBe(8);
    expect(nombre(api.stored, MERCADO)).toBe("Súper 2");
  });

  /** @aitri-trace FR-ID: FR-3605, US-ID: US-3605, AC-ID: AC-3605b, TC-ID: TC-CNP-052e */
  it("TC-CNP-052e: una página al día no vuelve a pedir el libro", async () => {
    const api = stubServer(semilla, 6);
    const store = await cargarStore();
    await store.getState().hydrate();
    expect(api.gets).toBe(1);

    store.getState().revisionVista(6);
    store.getState().revisionVista(5);
    await delay(20);

    expect(api.gets).toBe(1);
  });

  /** @aitri-trace FR-ID: FR-3605, US-ID: US-3605, AC-ID: AC-3605a, TC-ID: TC-CNP-053e */
  it("TC-CNP-053e: si el saludo llega antes de terminar la primera carga, no se retrocede", async () => {
    const api = stubServer(semilla, 6);
    const store = await cargarStore();
    const revisiones: number[] = [];
    api.retener = true;
    const carga = store.getState().hydrate(); // su lectura llega con el servidor en la 6 y se retiene
    await delay(5);
    expect(api.gets).toBe(1);
    api.stored = renombrada(semilla, MERCADO, "Súper");
    api.revision = 7;

    store.getState().revisionVista(7); // el saludo llega antes que la respuesta de la carga
    await delay(5);
    expect(api.gets).toBe(1); // todavía no hay con qué comparar: no pide nada
    const dejarDeMirar = store.subscribe((s) => { revisiones.push(nombre(s.data, MERCADO) === "Súper" ? 7 : 6); });
    api.soltar();
    await carga;
    await delay(20);
    dejarDeMirar();

    expect(api.gets).toBe(2);
    expect(nombre(store.getState().data, MERCADO)).toBe("Súper");
    // Una vez en la 7, no vuelve a la 6.
    const primera7 = revisiones.indexOf(7);
    expect(primera7).toBeGreaterThanOrEqual(0);
    expect(revisiones.slice(primera7)).not.toContain(6);
  });
});
