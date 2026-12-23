/**
 * Feature cambio-no-se-pierde — arnés de las pruebas de integración del store.
 *
 * Un servidor falso que guarda revisión y estado como el de verdad: un PUT (o un cierre) con una
 * revisión base distinta de la vigente recibe 409 y no cambia nada. Encima, las palancas que cada
 * prueba necesita: retener una petición, hacerla fallar por red, perder su respuesta, responder un
 * rechazo definitivo. La foto de una lectura se toma cuando la petición LLEGA, como haría el servidor.
 */
import { vi } from "vitest";
import { buildSeed } from "@/domain";
import { closeMonth, reopenMonth } from "@/domain/closure";
import { MONTH_CALENDAR } from "@/domain/cycles";
import { activeKeys } from "@/domain/range";
import type { LedgerNode, LedgerState, PeriodKey } from "@/domain/types";
import { GMV, gmvBase } from "../fixtures/gmv-base";

export const M: PeriodKey = "2026-08";
export const PREV: PeriodKey = "2026-07";
/** «Hoy» de estas pruebas: 25 de agosto de 2026. */
export const HOY = new Date(2026, 7, 25, 10, 0);
export const ARRIENDO = "c-arriendo";
export const VIVIENDA = "g-vivienda";
export const CONFLICTO = "Otro dispositivo guardó cambios: se recargó la versión del servidor.";
export { GMV };

export const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** El libro de ejemplo más Gastos › Vivienda › Arriendo, sin cifras. Nada cerrado. */
export function libro(): LedgerState {
  const base = gmvBase(M, PREV);
  const extra: LedgerNode[] = [
    { id: VIVIENDA, ownerId: "local", type: "expense", level: "group", parentId: null, name: "Vivienda", icon: null, order: 7 },
    { id: ARRIENDO, ownerId: "local", type: "expense", level: "category", parentId: VIVIENDA, name: "Arriendo", icon: null, order: 0 },
  ];
  return {
    ...buildSeed("local", PREV),
    nodes: [...base.nodes, ...extra],
    budgets: base.budgets,
    actuals: base.actuals,
    movements: base.movements,
  };
}

export interface Peticion { metodo: string; ruta: string; baseRevision?: number; status: number; state?: LedgerState }

export interface Api {
  revision: number;
  stored: LedgerState;
  /** Todas las peticiones atendidas, en orden de respuesta. */
  log: Peticion[];
  puts: () => Peticion[];
  gets: () => Peticion[];
  /** Otra sesión escribe: cambia el estado y sube la revisión, sin que este cliente se entere. */
  otraSesion: (cambio: (s: LedgerState) => LedgerState) => void;
  /** Todo PUT recibe 409, y cada lectura devuelve una revisión una unidad mayor. */
  siempre409: boolean;
  /** Los próximos N PUT fallan por red SIN aplicarse. */
  putsSinRed: number;
  /** El próximo PUT se aplica, pero su respuesta se pierde por red. */
  perderRespuestaPut: boolean;
  /** El próximo PUT responde este status (500, o 422 con `error`). */
  proximoPut: { status: number; error?: { code: string; detail?: unknown } } | null;
  /** Como `proximoPut`, pero para el primer PUT que llegue con ESTA revisión base. */
  putConBase: { base: number; status: number; error?: { code: string; detail?: unknown } } | null;
  /** Las próximas N lecturas fallan por red. */
  getsSinRed: number;
  /** Retiene la próxima lectura (o el próximo PUT) hasta llamar a lo que devuelve. */
  retenerGet: () => () => void;
  retenerPut: () => () => void;
  /** Milisegundos que tarda cada PUT. */
  latenciaPut: number;
  /** PUT /api/v1/ledger/cycles responde 409 revision_conflict. */
  ciclosEnConflicto: boolean;
  maxPutsALaVez: number;
  maxPeticionesALaVez: number;
  /** Las llamadas al cierre (POST) y a la reapertura (DELETE), en orden. */
  cierres: () => Peticion[];
  /** El periodo en curso según el reloj del servidor: decide qué mes cierra un POST. */
  periodoActual: PeriodKey;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Instala el servidor falso sobre `fetch`. Llamar ANTES de importar el store. */
export function servidorFalso(inicial: LedgerState = libro(), revision = 6): Api {
  let puertaGet: Promise<void> | null = null;
  let puertaPut: Promise<void> | null = null;
  let putsEnVuelo = 0;
  let enVuelo = 0;
  const api: Api = {
    revision, stored: inicial, log: [],
    puts: () => api.log.filter((p) => p.metodo === "PUT" && p.ruta === "/api/v1/ledger"),
    gets: () => api.log.filter((p) => p.metodo === "GET" && p.ruta === "/api/v1/ledger"),
    otraSesion: (cambio) => { api.stored = cambio(structuredClone(api.stored)); api.revision += 1; },
    siempre409: false, putsSinRed: 0, perderRespuestaPut: false, proximoPut: null, putConBase: null, getsSinRed: 0,
    retenerGet: () => { let abrir = () => {}; puertaGet = new Promise<void>((r) => { abrir = r; }); return () => abrir(); },
    retenerPut: () => { let abrir = () => {}; puertaPut = new Promise<void>((r) => { abrir = r; }); return () => abrir(); },
    latenciaPut: 0, ciclosEnConflicto: false, maxPutsALaVez: 0, maxPeticionesALaVez: 0,
    cierres: () => api.log.filter((p) => p.ruta === "/api/v1/closure"),
    periodoActual: M,
  };
  const conflicto = () => json({ error: { code: "revision_conflict" }, revision: api.revision }, 409);

  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    const ruta = new URL(String(url), "http://localhost").pathname;
    const metodo = init?.method ?? "GET";
    if (ruta.endsWith("/preferences/horizon")) return json({}, 404);
    if (ruta === "/api/v1/ledger/cycles" && metodo === "PUT") {
      api.log.push({ metodo, ruta, status: api.ciclosEnConflicto ? 409 : 200 });
      if (api.ciclosEnConflicto) return conflicto();
      api.revision += 1;
      return json({ revision: api.revision }, 200);
    }
    if (ruta === "/api/v1/closure") {
      // Como el servidor de verdad: decide QUÉ mes cierra con su propio reloj y solo recibe la revisión.
      const b = JSON.parse(String(init!.body)) as { baseRevision: number };
      enVuelo += 1;
      api.maxPeticionesALaVez = Math.max(api.maxPeticionesALaVez, enVuelo);
      try {
        const anota = (status: number) => api.log.push({ metodo, ruta, baseRevision: b.baseRevision, status });
        if (api.siempre409 || b.baseRevision !== api.revision) { anota(409); return conflicto(); }
        const rango = activeKeys(api.stored, MONTH_CALENDAR, api.periodoActual, 2);
        const r = metodo === "POST" ? closeMonth(api.stored, api.periodoActual, rango) : reopenMonth(api.stored, rango);
        if (!r.ok) { anota(422); return json({ error: { code: "closure_rejected", detail: { reason: r.reason } } }, 422); }
        api.stored = { ...api.stored, closure: r.closure };
        api.revision += 1;
        anota(200);
        return json({ revision: api.revision, closure: r.closure }, 200);
      } finally {
        enVuelo -= 1;
      }
    }
    if (ruta !== "/api/v1/ledger") throw new Error(`la prueba no espera ${metodo} ${ruta}`);

    enVuelo += 1;
    api.maxPeticionesALaVez = Math.max(api.maxPeticionesALaVez, enVuelo);
    try {
      if (metodo === "PUT") {
        putsEnVuelo += 1;
        api.maxPutsALaVez = Math.max(api.maxPutsALaVez, putsEnVuelo);
        try {
          const body = JSON.parse(String(init!.body)) as { baseRevision: number; state: LedgerState };
          const anota = (status: number) => api.log.push({ metodo, ruta, baseRevision: body.baseRevision, status, state: body.state });
          const puerta = puertaPut; puertaPut = null;
          if (puerta) await puerta;
          if (api.latenciaPut) await delay(api.latenciaPut);
          if (api.putsSinRed > 0) { api.putsSinRed -= 1; anota(0); throw new TypeError("Failed to fetch"); }
          const forzado = api.proximoPut ?? (api.putConBase && api.putConBase.base === body.baseRevision ? api.putConBase : null);
          if (forzado) {
            if (forzado === api.proximoPut) api.proximoPut = null; else api.putConBase = null;
            anota(forzado.status);
            return json(forzado.error ? { error: forzado.error } : {}, forzado.status);
          }
          if (api.siempre409 || body.baseRevision !== api.revision) { anota(409); return conflicto(); }
          api.revision += 1;
          // Como el servidor de verdad: el cierre no viaja en el snapshot, solo lo mueven sus rutas.
          api.stored = { ...body.state, ...(api.stored.closure ? { closure: api.stored.closure } : {}) };
          anota(200);
          if (api.perderRespuestaPut) { api.perderRespuestaPut = false; throw new TypeError("Failed to fetch"); }
          return json({ revision: api.revision }, 200);
        } finally {
          putsEnVuelo -= 1;
        }
      }
      if (api.siempre409) api.revision += 1;
      const foto = JSON.stringify({ revision: api.revision, state: api.stored });
      const sinRed = api.getsSinRed > 0;
      if (sinRed) api.getsSinRed -= 1;
      const puerta = puertaGet; puertaGet = null;
      if (puerta) await puerta;
      if (sinRed) { api.log.push({ metodo, ruta, status: 0 }); throw new TypeError("Failed to fetch"); }
      api.log.push({ metodo, ruta, status: 200 });
      return new Response(foto, { status: 200, headers: { "content-type": "application/json" } });
    } finally {
      enVuelo -= 1;
    }
  }));
  return api;
}

/** El store recién importado e hidratado contra el servidor falso, con «hoy» fijo. */
export async function storeHidratado(hoy: Date = HOY) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(hoy);
  vi.resetModules();
  const store = (await import("@/state/store")).useLedgerStore;
  await store.getState().hydrate();
  await delay(10);
  return store;
}

export function limpiar(): void {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
}

export const nodo = (s: LedgerState, id: string) => s.nodes.find((n) => n.id === id);
export const presupuesto = (s: LedgerState, id: string, p: PeriodKey = M) => s.budgets[id]?.[p];
export const ejecutado = (s: LedgerState, id: string, p: PeriodKey = M) => s.actuals[id]?.[p];
export const movimientosDe = (s: LedgerState, id: string, p: PeriodKey = M) => s.movements.filter((m) => m.target === id && m.period === p);
