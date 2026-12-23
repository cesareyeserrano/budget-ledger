// @vitest-environment jsdom
/**
 * BG-088 — tras un conflicto, si la recarga falla, la siguiente edición no pisa al otro dispositivo.
 *
 * Feature cambio-no-se-pierde (FR-3601, 22-dic-2026): el guardado de un cambio del usuario rechazado
 * por revisión vieja ya no se descarta: se vuelve a hacer sobre la versión del servidor. Los casos de
 * abajo que nacen de GUARDAR UNA CELDA se reescribieron a ese contrato: si la lectura que sigue al 409
 * falla, es un fallo de red (aviso de red, la edición sigue en pantalla) y no una recarga debida. Lo
 * que BG-088 protege sigue comprobándose en cada uno: mientras no se lea la versión del servidor, nada
 * de lo que este cliente envíe entra, y lo del otro dispositivo no se pisa. La recarga DEBIDA y sus
 * avisos siguen existiendo donde no hay cambio que repetir: la apertura y el cierre (sin tocar aquí).
 *
 * Un 409 hacía que el repositorio adoptara la revisión del servidor en el acto, antes de tener sus
 * datos, y el store avisaba «se recargó la versión del servidor» sin mirar si la recarga había
 * llegado. Si el GET fallaba, el siguiente guardado salía con la revisión nueva sobre datos viejos,
 * el servidor lo aceptaba y lo que había guardado el otro dispositivo se perdía sin aviso.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { LedgerState, PeriodKey } from "@/domain/types";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * El servidor de mentira, con revisión optimista real. `getFalla` hace responder 500 a las lecturas;
 * `getBasura` las hace responder un cuerpo ilegible; `puerta` retiene la RESPUESTA de la siguiente
 * lectura (la foto se toma al pedirla, como haría el servidor, y llega cuando la puerta se abre).
 */
const api = {
  revision: 0, stored: null as LedgerState | null, getFalla: false, getBasura: false,
  puerta: null as Promise<void> | null, puertaPut: null as Promise<void> | null, log: [] as string[],
};

beforeEach(() => {
  Object.assign(api, { revision: 0, stored: null, getFalla: false, getBasura: false, puerta: null, puertaPut: null, log: [] });
  const conflicto = (ruta: string) => {
    api.log.push(`${ruta} 409`);
    return new Response(JSON.stringify({ error: { code: "revision_conflict" }, revision: api.revision }), { status: 409 });
  };
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, req?: RequestInit) => {
    const u = String(url);
    const method = req?.method ?? "GET";
    if (u.includes("/preferences/horizon")) return new Response("{}", { status: 404 });
    if (method === "PUT" && u.endsWith("/api/v1/ledger/start")) {
      const b = JSON.parse(String(req!.body)) as { baseRevision: number; startMonth: string; openingBalance: number | null };
      // Sin ledger guardado el servidor real también responde 409 (no hay fila que actualizar).
      if (api.stored === null || b.baseRevision !== api.revision) return conflicto("start");
      api.revision += 1;
      api.stored = { ...api.stored!, startMonth: b.startMonth as PeriodKey, openingBalance: b.openingBalance };
      api.log.push("start 200");
      return new Response(JSON.stringify({ revision: api.revision, startMonth: b.startMonth, openingBalance: b.openingBalance }), { status: 200 });
    }
    if (u.endsWith("/api/v1/closure")) {
      const b = JSON.parse(String(req!.body)) as { baseRevision: number };
      if (b.baseRevision !== api.revision) return conflicto("closure");
      throw new Error("la prueba no espera un cierre aceptado");
    }
    if (method === "PUT") {
      const b = JSON.parse(String(req!.body)) as { baseRevision: number; state: LedgerState };
      // `puertaPut` retiene la PETICIÓN: el servidor no la aplica hasta que la puerta se abre.
      const puertaPut = api.puertaPut;
      api.puertaPut = null;
      if (puertaPut) await puertaPut;
      if (b.baseRevision !== api.revision) return conflicto("ledger");
      api.revision += 1; api.stored = b.state; api.log.push("ledger 200");
      return new Response(JSON.stringify({ revision: api.revision }), { status: 200 });
    }
    const falla = api.getFalla;
    const foto = api.getBasura ? "esto no es un ledger" : api.stored === null ? null : JSON.stringify({ revision: api.revision, state: api.stored });
    const puerta = api.puerta;
    api.puerta = null;
    if (puerta) { api.log.push("get retenido"); await puerta; }
    if (falla) { api.log.push("get 500"); return new Response("{}", { status: 500 }); }
    if (foto === null) { api.log.push("get 204"); return new Response(null, { status: 204 }); }
    api.log.push("get 200");
    return new Response(foto, { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

async function hidratado() {
  vi.resetModules();
  const store = (await import("@/state/store")).useLedgerStore;
  await store.getState().hydrate();
  await delay(20);
  const cur = store.getState().activePeriods()[0]! as PeriodKey;
  store.getState().setLeafAmount("c-vivienda", cur, "budget", 100);
  await delay(30);
  api.log.length = 0;
  return { store, cur };
}
/** El otro dispositivo guarda 999 en Vivienda sin que este se entere (no hay evento del sync). */
function escribeElOtro(cur: PeriodKey) {
  api.stored = { ...api.stored!, budgets: { ...api.stored!.budgets, "c-vivienda": { [cur]: 999 } } };
  api.revision += 1;
}
const presupuesto = (s: LedgerState | null, id: string, p: PeriodKey) => s?.budgets[id]?.[p];
const SE_RECARGO = "Otro dispositivo guardó cambios: se recargó la versión del servidor.";
const NO_SE_PUDO = "Otro dispositivo guardó cambios, pero no se pudo recargar su versión.";

describe("BG-088 · un conflicto cuya recarga falla", () => {
  it("al guardar una celda: el aviso no dice «se recargó», y la edición siguiente no pisa al otro", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;

    store.getState().setLeafAmount("c-transporte", cur, "budget", 200); // 409, y la lectura falla
    await delay(40);
    expect(api.log).toEqual(["ledger 409", "get 500"]);
    expect(store.getState().toast).not.toBe(SE_RECARGO);
    expect(store.getState().toast).not.toBe(NO_SE_PUDO);
    expect(store.getState().storageError).toBe("network"); // fallo de red: la edición sigue en pantalla
    expect(presupuesto(store.getState().data, "c-transporte", cur)).toBe(200);

    store.getState().setLeafAmount("c-salario", cur, "budget", 300); // antes de BG-088: PUT aceptado sobre datos viejos
    await delay(40);
    // El guardado SÍ salió —la prueba no pasa porque no se intentó— y el servidor lo rechazó otra vez.
    expect(api.log).toEqual(["ledger 409", "get 500", "ledger 409", "get 500"]);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999); // lo del otro dispositivo sigue ahí
    expect(presupuesto(api.stored, "c-salario", cur)).toBeUndefined();
  });
  it("cuando la lectura vuelve, el guardado siguiente lleva los cambios pendientes sobre la versión del servidor", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);

    api.getFalla = false;
    store.getState().setLeafAmount("c-salario", cur, "budget", 300);
    await delay(40);
    // Nada se descartó, así que no hay aviso de conflicto: los dos cambios de aquí y el del otro están.
    expect(store.getState().toast).not.toBe(SE_RECARGO);
    expect(store.getState().storageError).toBeNull();
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    expect(presupuesto(api.stored, "c-salario", cur)).toBe(300);

    // Y a partir de ahí se guarda con normalidad, sobre la versión del servidor.
    store.getState().setLeafAmount("c-freelance", cur, "budget", 400);
    await delay(40);
    expect(presupuesto(api.stored, "c-freelance", cur)).toBe(400);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
  });
  it("lo que quedó sin guardar también lo reintenta el sync en vivo, sin esperar a otra edición", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);

    expect(store.getState().storageError).toBe("network");

    api.getFalla = false;
    await store.getState().resync(true); // el stream reabre
    await delay(40);
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(store.getState().data, "c-transporte", cur)).toBe(200); // la edición no se perdió
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    expect(store.getState().toast).not.toBe(SE_RECARGO);
    expect(store.getState().storageError).toBeNull();
  });
  it("al declarar la apertura: lo mismo — sin recarga no hay «se recargó» ni guardado encima", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;

    const r = await store.getState().setStart(cur, 5_000);
    expect(r).toMatchObject({ ok: false, reason: "revision_conflict" });
    expect(store.getState().toast).toBe(NO_SE_PUDO);

    store.getState().setLeafAmount("c-salario", cur, "budget", 300);
    await delay(40);
    expect(api.log).toContain("ledger 409"); // el guardado salió, y el servidor lo rechazó
    expect(api.log.filter((l) => l.endsWith(" 200") && !l.startsWith("get"))).toEqual([]);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
  });

  it("al cerrar el mes: lo mismo", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;

    await store.getState().closeMonth();
    expect(api.log).toEqual(["closure 409", "get 500"]);
    expect(store.getState().toast).toBe(NO_SE_PUDO);

    store.getState().setLeafAmount("c-salario", cur, "budget", 300);
    await delay(40);
    expect(api.log).toContain("ledger 409"); // el guardado salió, y el servidor lo rechazó
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-salario", cur)).toBeUndefined();
  });

  it("con la lectura funcionando, un conflicto se resuelve solo: se lee, se repite el cambio y se guarda (control)", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);
    expect(api.log).toEqual(["ledger 409", "get 200", "ledger 200"]);
    expect(store.getState().toast).toBeNull();
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    expect(store.getState().storageError).toBeNull();
  });
});

describe("BG-088 · revisión adversarial: la recarga debida no se cruza con nada", () => {
  /** Conflicto con la lectura fallida: en pantalla sigue la edición (Transporte 200), sin guardar. */
  async function conRecargaDebida() {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);
    api.getFalla = false;
    api.log.length = 0;
    return { store, cur };
  }
  const abrir = () => { let abrirla = () => {}; api.puerta = new Promise<void>((r) => { abrirla = r; }); return () => abrirla(); };

  it("mientras la lectura viaja no sale ningún guardado, y lo tecleado entonces sale después, con lo demás", async () => {
    const { store, cur } = await conRecargaDebida();
    const soltar = abrir();
    const recarga = store.getState().resync();        // un evento del sync: se reintenta lo pendiente…
    await delay(20);
    store.getState().setLeafAmount("c-salario", cur, "budget", 300); // …y el usuario teclea mientras la lectura viaja
    await delay(30);
    expect(api.log).toEqual(["ledger 409", "get retenido"]); // ningún PUT se cruzó con la lectura

    soltar();
    await recarga;
    await delay(40);
    // Un solo guardado tras la lectura, con las dos ediciones sobre la versión del servidor.
    expect(api.log).toEqual(["ledger 409", "get retenido", "get 200", "ledger 200"]);
    expect(store.getState().toast).not.toBe(SE_RECARGO);
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    expect(presupuesto(api.stored, "c-salario", cur)).toBe(300);

    // Lo siguiente que se teclea se guarda con normalidad.
    store.getState().setLeafAmount("c-freelance", cur, "budget", 400);
    await delay(40);
    expect(presupuesto(api.stored, "c-freelance", cur)).toBe(400);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
  });
  it("dos reintentos a la vez no se pisan: el que falla tarde no deshace al que llegó", async () => {
    const { store, cur } = await conRecargaDebida();
    api.getFalla = true;                                // la primera lectura va a fallar…
    const soltar = abrir();                             // …pero tarde
    const primera = store.getState().resync(true);      // el stream se cae
    await delay(10);
    api.getFalla = false;
    const segunda = store.getState().resync(true);      // el stream reabre
    await delay(10);
    soltar();
    await Promise.all([primera, segunda]);
    await delay(40);
    // Lo que quede sin guardar lo recoge la siguiente puesta al día.
    await store.getState().resync(true);
    await delay(40);

    expect(store.getState().toast).not.toBe(SE_RECARGO);
    expect(store.getState().storageError).toBeNull();
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    // Y no quedó nada debido: una edición nueva se guarda, y una reconexión no se la lleva.
    store.getState().setLeafAmount("c-freelance", cur, "budget", 400);
    await delay(40);
    await store.getState().resync(true);
    expect(presupuesto(store.getState().data, "c-freelance", cur)).toBe(400);
    expect(presupuesto(api.stored, "c-freelance", cur)).toBe(400);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
  });
  it("si el reintento llega por otra vía (volver de otra página), también guarda lo pendiente y apaga el aviso fijo", async () => {
    const { store, cur } = await conRecargaDebida();
    expect(store.getState().storageError).toBe("network");
    await store.getState().hydrate();                   // lo que hace cada página al montarse
    await delay(40);
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(store.getState().data, "c-transporte", cur)).toBe(200);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    expect(store.getState().toast).not.toBe(SE_RECARGO);
    expect(store.getState().storageError).toBeNull();
  });
  it("una lectura lenta del sync no pisa lo que se guardó mientras viajaba (control)", async () => {
    const { store, cur } = await hidratado();
    const soltar = abrir();
    const vieja = store.getState().resync();            // una lectura que tardará (foto de ahora)
    await delay(10);
    api.puerta = null;
    store.getState().setLeafAmount("c-salario", cur, "budget", 300);
    await delay(40);                                    // guardada: el cliente ya va por delante
    store.getState().setLeafAmount("c-salario", cur, "budget", 300); // sin cambio: no toca `data`
    soltar();
    await vieja;
    expect(presupuesto(store.getState().data, "c-salario", cur)).toBe(300);
    store.getState().setLeafAmount("c-freelance", cur, "budget", 400);
    await delay(40);
    expect(presupuesto(api.stored, "c-salario", cur)).toBe(300);
    expect(presupuesto(api.stored, "c-freelance", cur)).toBe(400);
  });

  it("salir de la sesión con la recarga del conflicto en vuelo no deja avisos para quien entre después", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;
    const soltar = abrir();
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200); // 409, y su recarga queda en vuelo
    await delay(30);
    store.getState().clearForLogout();
    soltar();
    await delay(40);
    expect(store.getState().toast).toBeNull();
    expect(store.getState().storageError).toBeNull();
  });

  it("si lo que llega tras el conflicto es ilegible, el aviso fijo es el de «no edites», no el de conflicto", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getBasura = true;
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);
    expect(store.getState().storageError).toBe("malformed");
    expect(store.getState().toast).not.toBe(SE_RECARGO);
    // Y nada entró en el servidor mientras no se pudo leer.
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBeUndefined();
  });
  it("un usuario nuevo cuya siembra no llegó: el 409 no culpa a otro dispositivo, y el ledger se siembra", async () => {
    vi.resetModules();
    const store = (await import("@/state/store")).useLedgerStore;
    // La siembra del primer arranque falla: el servidor se queda sin ledger.
    const real = globalThis.fetch;
    let cortar = true;
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, req?: RequestInit) => {
      if (cortar && (req?.method ?? "GET") === "PUT") throw new TypeError("Failed to fetch");
      return real(url as RequestInfo, req);
    }));
    await store.getState().hydrate();
    await delay(20);
    cortar = false;
    expect(api.stored).toBeNull();
    const cur = store.getState().activePeriods()[0]! as PeriodKey;

    const r = await store.getState().setStart(cur, 5_000);
    await delay(60);
    expect(r).toEqual({ ok: false, reason: "ledger_sin_crear" }); // no es un conflicto con nadie
    expect(store.getState().toast).toBeNull();           // nadie más escribió nada
    expect(store.getState().storageError).toBeNull();
    expect(api.stored).not.toBeNull();                   // la siembra, por fin, llegó
    expect(await store.getState().setStart(cur, 5_000)).toEqual({ ok: true });
    await store.getState().resync();
    expect(store.getState().toast).not.toBe(SE_RECARGO);
  });
});

describe("BG-088 · segunda revisión adversarial: avisos que dicen la verdad", () => {
  const abrir = () => { let abrirla = () => {}; api.puerta = new Promise<void>((r) => { abrirla = r; }); return () => abrirla(); };

  it("una lectura con la foto de ANTES del conflicto no salda la recarga debida", async () => {
    const { store, cur } = await hidratado();
    const soltar = abrir();
    const vieja = store.getState().resync();           // lectura del sync con la foto de ahora, retenida
    await delay(10);
    escribeElOtro(cur);                                // el otro dispositivo guarda después
    api.getFalla = true;
    await store.getState().closeMonth();               // 409, y su recarga falla
    expect(store.getState().storageError).toBe("conflict");
    api.getFalla = false;
    soltar();
    await vieja;
    await delay(20);
    // La foto vieja no trae los 999: la deuda sigue, con su aviso, y nadie dice «se recargó».
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(100);
    expect(store.getState().storageError).toBe("conflict");
    expect(store.getState().toast).not.toBe(SE_RECARGO);

    await store.getState().resync();                   // y cuando llega la de verdad, se salda
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(store.getState().toast).toBe(SE_RECARGO);
    expect(store.getState().storageError).toBeNull();
  });

  it("tras un conflicto sin lectura, un guardado que además falla por red no duplica ni pierde nada al volver", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);
    expect(store.getState().storageError).toBe("network");

    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, req?: RequestInit) => {
      if ((req?.method ?? "GET") === "PUT") throw new TypeError("Failed to fetch");
      return real(url as RequestInfo, req);
    }));
    store.getState().setLeafAmount("c-salario", cur, "budget", 300);
    await delay(40);
    expect(store.getState().storageError).toBe("network");

    vi.stubGlobal("fetch", real);
    api.getFalla = false;
    await store.getState().resync(true);
    await delay(60);
    expect(presupuesto(store.getState().data, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-vivienda", cur)).toBe(999);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    expect(presupuesto(api.stored, "c-salario", cur)).toBe(300);
    expect(store.getState().storageError).toBeNull();   // ningún aviso sobrevive a un guardado que llegó
    // Ese guardado salió con una base que el servidor ya había rechazado: no pudo entrar, así que no
    // hay duda que avisar.
    expect(store.getState().toast).not.toBe(SE_RECARGO);
  });
  it("los reintentos que siguen fallando no repiten el aviso", async () => {
    const { store, cur } = await hidratado();
    escribeElOtro(cur);
    api.getFalla = true;
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);
    expect(store.getState().storageError).toBe("network");
    store.setState({ toast: null });
    for (let i = 0; i < 3; i++) { await store.getState().resync(true); await delay(30); }
    expect(store.getState().toast).toBeNull();
    expect(store.getState().storageError).toBe("network");
    expect(presupuesto(store.getState().data, "c-transporte", cur)).toBe(200);
    expect(presupuesto(api.stored, "c-transporte", cur)).toBeUndefined();
  });
  it("volver de otra página con una lectura más vieja que lo ya guardado no la adopta", async () => {
    const { store, cur } = await hidratado();
    let soltarPut = () => {};
    api.puertaPut = new Promise<void>((r) => { soltarPut = r; });
    store.getState().setLeafAmount("c-salario", cur, "budget", 300); // el guardado sale, y tarda en llegar
    await delay(10);
    const soltarGet = abrir();
    const rehidratar = store.getState().hydrate();     // se cambia de página: la lectura lleva la foto de ANTES
    await delay(10);
    soltarPut();                                       // el guardado llega y se confirma…
    await delay(30);
    expect(presupuesto(api.stored, "c-salario", cur)).toBe(300);
    soltarGet();                                       // …y después llega la lectura vieja
    await rehidratar;
    expect(presupuesto(store.getState().data, "c-salario", cur)).toBe(300); // lo guardado sigue en pantalla

    api.log.length = 0;
    store.getState().setLeafAmount("c-freelance", cur, "budget", 400);
    await delay(40);
    expect(api.log).toEqual(["ledger 200"]);           // y la edición siguiente no choca con nadie
    expect(store.getState().toast).toBeNull();
  });

  it("si el servidor volvió a una revisión anterior (respaldo restaurado), tras el 409 se adopta lo que diga", async () => {
    const { store, cur } = await hidratado();
    store.getState().setLeafAmount("c-salario", cur, "budget", 300);
    await delay(40);
    // Se restaura un respaldo: el servidor queda en una revisión MENOR que la del cliente, sin el 300.
    api.stored = { ...api.stored!, budgets: { "c-vivienda": { [cur]: 100 } } };
    api.revision -= 1;
    store.getState().setLeafAmount("c-transporte", cur, "budget", 200);
    await delay(40);
    // Se adopta el respaldo (el 300 ya confirmado no vuelve) y encima queda solo el cambio pendiente.
    expect(store.getState().storageError).toBeNull();
    expect(presupuesto(store.getState().data, "c-salario", cur)).toBeUndefined();
    expect(presupuesto(api.stored, "c-salario", cur)).toBeUndefined();
    expect(presupuesto(api.stored, "c-transporte", cur)).toBe(200);
    store.getState().setLeafAmount("c-freelance", cur, "budget", 400);
    await delay(40);
    expect(presupuesto(api.stored, "c-freelance", cur)).toBe(400); // y sigue pudiendo guardar
  });
});

