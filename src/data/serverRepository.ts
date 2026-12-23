// @aitri-trace FR-ID: FR-508, US-ID: US-508, AC-ID: AC-508a, TC-ID: TC-BE-027h
/**
 * Module: data/serverRepository
 * Purpose: Implementación de servidor de LedgerRepository (FR-508, el punto de swap FR-011 raíz).
 *   load → GET /api/v1/ledger (204 → null, el caller siembra, FR-513). save → PUT snapshot con la
 *   revisión base para el lock optimista (ADR-06). Un 409 (stale) o un fallo de red devuelven false
 *   sin corromper el estado local (AC-508c); el caller re-hidrata. NUNCA escribe datos financieros en
 *   localStorage (FR-509).
 * Dependencies: @/domain (tipos), @/data/repository (interfaz LedgerRepository)
 */
import { z } from "zod";
import type { CycleTarget } from "@/domain/cycles";
import type { PeriodModePreview, PeriodModeResult } from "@/state/store";
type PreviewCycles = Extract<PeriodModePreview, { ok: true }>["cycles"];
type PreviewRelocation = Extract<PeriodModePreview, { ok: true }>["relocation"];
import type { Closure, LedgerState } from "@/domain";
import { normalizeClosure } from "@/domain/closure";
import { ledgerStateSchema } from "@/server/schemas";
import type { LedgerRepository } from "./repository";

/**
 * Forma de la respuesta de GET /api/v1/ledger. Reutiliza `ledgerStateSchema` —el MISMO esquema con
 * el que la API valida la escritura— a propósito: un esquema propio aquí derivaría del otro con el
 * tiempo y el contrato dejaría de ser uno solo. `server/schemas` no importa nada de servidor (solo
 * zod y el dominio compartido) y su propio módulo se declara como el contrato cliente/servidor.
 */
const ledgerResponseSchema = z.object({
  revision: z.number().int().gte(0),
  state: ledgerStateSchema,
});

/**
 * Feature cambio-no-se-pierde (FR-3607). Bytes de cuerpo hasta los que se pide `keepalive`: el
 * navegador termina un envío `keepalive` aunque la página se recargue o se cierre, pero solo admite
 * 64 KiB de cuerpo entre todos los que haya en vuelo, y rechaza con un error de red el que se pase.
 * Se deja margen bajo ese tope.
 */
export const KEEPALIVE_MAX = 60_000;

type Envio = { body: string | Uint8Array; gzip: boolean; keepalive: boolean };

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const flujo = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(flujo).arrayBuffer());
}

/**
 * Decide cómo sale el cuerpo de un guardado (FR-3607):
 *  - cabe en el tope → tal cual, como texto, con `keepalive` (libros chicos: nada cambia en el envío);
 *  - no cabe → comprimido con gzip; con `keepalive` solo si comprimido sí cabe;
 *  - no cabe y no se puede comprimir → como antes de la feature, sin `keepalive`.
 * Nunca lanza: un guardado no falla por su tamaño.
 */
export async function cuerpoDeGuardado(json: string): Promise<Envio> {
  const bytes = new TextEncoder().encode(json);
  if (bytes.byteLength <= KEEPALIVE_MAX) return { body: json, gzip: false, keepalive: true };
  if (typeof CompressionStream === "undefined") return { body: json, gzip: false, keepalive: false };
  try {
    const comprimido = await gzip(bytes);
    return { body: comprimido, gzip: true, keepalive: comprimido.byteLength <= KEEPALIVE_MAX };
  } catch {
    return { body: json, gzip: false, keepalive: false };
  }
}

const OK = 200;
const NO_CONTENT = 204;
const UNAUTHORIZED = 401;
const CONFLICT = 409;
const UNPROCESSABLE = 422;

export class ServerRepository implements LedgerRepository {
  /** Revisión vigente conocida (para el lock optimista del PUT). */
  private revision = 0;
  /**
   * true tras un 409: el caller debe re-hidratar.
   *
   * BG-088: un 409 NO adopta la revisión que trae la respuesta. Esa revisión es la de unos datos que
   * este cliente todavía no tiene; adoptarla sola dejaba que, si la recarga fallaba, el guardado
   * siguiente saliera con la revisión nueva sobre datos viejos y el servidor lo aceptara, pisando en
   * silencio lo que guardó el otro dispositivo. La revisión se adopta con sus datos, en la recarga
   * (`adopt`). Mientras no llegue, cada guardado vuelve a recibir 409 — que es lo correcto.
   */
  public conflicted = false;
  /**
   * true tras un 401: la sesión murió (expiró o fue revocada desde otro dispositivo). Se distingue
   * del resto de fallos porque exige una respuesta DISTINTA — volver al login (FR-1102) — y no
   * "reintenta luego". Antes caía en el mismo `false` que un 5xx y la app se quedaba mostrando las
   * finanzas del usuario en una pantalla ya sin sesión.
   */
  public unauthorized = false;
  /**
   * true cuando el servidor respondió 200 pero el cuerpo NO tiene la forma del contrato (BG-012).
   * Es distinto de `null por 204` y hay que distinguirlo: 204 significa "usuario nuevo, siembra";
   * un cuerpo ilegible significa "no sé qué hay ahí arriba, NO siembres encima". Confundirlos
   * sobrescribiría datos reales con la semilla.
   */
  public malformed = false;

  /**
   * Feature cierre-de-mes (FR-2003): la última escritura tocaba cifras de un mes cerrado.
   *
   * Se distingue del fallo de red A PROPÓSITO. Sin esto, un 422 caía en el `return false` genérico
   * y el usuario veía «no se pudo guardar» — un mensaje que le haría reintentar eternamente algo
   * que el servidor nunca va a aceptar. Aquí el rechazo es DEFINITIVO y hay que decirlo.
   */
  public closedViolation: string[] | null = null;
  /**
   * Celdas que la última escritura habría DESCUADRADO (NFR-2502), o `null` si no fue ese el motivo.
   *
   * Se distingue del fallo de red por lo mismo que `closedViolation`: es definitivo. Reintentar el
   * mismo snapshot nunca va a pasar, así que el caller converge al servidor y lo dice, en vez de
   * dejar al usuario reintentando algo que el servidor jamás aceptará.
   */
  public cellMismatch: { nodeId: string; period: string }[] | null = null;
  /**
   * BG-055: otro rechazo DEFINITIVO de la última escritura —`period_mismatch` (una fecha fuera de su
   * periodo) o `domain_rule_violation` (una reserva por encima de lo permitido)—, o `null`. Igual que
   * los dos de arriba: el mismo snapshot nunca se va a aceptar, así que el caller converge y lo dice.
   * `invalid_payload` NO entra aquí: su manejo vigente lo fija TC-FDC-029f.
   */
  public definitiveRejection: "period_mismatch" | "domain_rule_violation" | null = null;

  constructor(private readonly baseUrl: string = "") {}

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  /**
   * Carga el snapshot del ledger del usuario autenticado.
   *
   * El cuerpo se VALIDA, no se castea (BG-012). Antes hacía `as { revision, state }`, que no
   * comprueba nada: un JSON malformado lanzaba en medio de `hydrate()` y uno sintácticamente válido
   * con la forma equivocada entraba entero al store como si fuera un LedgerState. El contrato de
   * `LedgerRepository` promete "Nunca lanza por datos corruptos" y esta es la única implementación
   * viva, así que la promesa la tiene que cumplir aquí (NFR-003 — lo que sí hacía la ruta de
   * localStorage que se retiró).
   *
   * @returns el estado, o null si el servidor devolvió 204 (usuario nuevo → el caller siembra) o si
   *   el cuerpo no cumple el contrato (en ese caso `malformed` queda en true — el caller NO debe
   *   sembrar, ver la nota de esa propiedad)
   * @throws Error si el servidor responde un estado inesperado (p. ej. 401/5xx) — el caller lo maneja
   */
  async load(): Promise<LedgerState | null> {
    const snap = await this.fetchSnapshot();
    if (snap.state === null) {
      // 204: usuario nuevo, la revisión vuelve a 0. Cuerpo ilegible: la revisión NO se toca (ver
      // `fetchSnapshot`).
      if (!this.malformed) this.revision = 0;
      return null;
    }
    this.adopt(snap.revision);
    return snap.state;
  }

  /**
   * GET del snapshot SIN adoptar su revisión (BG-052). Separa leer de aceptar: una recarga cuyo
   * resultado llega después de un cambio local está trayendo un estado ANTERIOR a lo que hay en
   * pantalla, y adoptar su revisión haría que el siguiente PUT saliera con una base que no le
   * corresponde. El llamador decide si adopta (`adopt`) o descarta.
   *
   * @returns `{ revision, state }`; `state` es null por 204 (usuario nuevo) o por un cuerpo que no
   *   cumple el contrato — en ese caso `malformed` queda en true.
   * @throws Error si el servidor responde un estado inesperado (p. ej. 401/5xx) — el caller lo maneja
   */
  async fetchSnapshot(): Promise<{ revision: number; state: LedgerState | null }> {
    const res = await fetch(this.url("/api/v1/ledger"), {
      method: "GET",
      credentials: "include",
      headers: { accept: "application/json" },
    });
    if (res.status === NO_CONTENT) {
      this.malformed = false;
      return { revision: 0, state: null };
    }
    if (res.status === UNAUTHORIZED) {
      this.unauthorized = true;
      throw new Error("load falló: HTTP 401 (sesión inválida)");
    }
    if (res.status !== OK) {
      throw new Error(`load falló: HTTP ${res.status}`);
    }
    // `.catch(() => undefined)`: un cuerpo que ni siquiera es JSON no debe lanzar aquí — el
    // contrato dice que esta función no lanza por datos corruptos, y `undefined` no valida.
    const raw: unknown = await res.json().catch(() => undefined);
    const parsed = ledgerResponseSchema.safeParse(raw);
    if (!parsed.success) {
      // Degrada en vez de romper. NO se toca `revision`: la que teníamos sigue siendo la última
      // buena conocida, y pisarla con 0 haría que el próximo PUT saliera con una base falsa y se
      // llevara un 409 evitable.
      this.malformed = true;
      return { revision: this.revision, state: null };
    }
    return { revision: parsed.data.revision, state: parsed.data.state };
  }

  /** Acepta como vigente la revisión de un snapshot leído con `fetchSnapshot` (BG-052). */
  adopt(revision: number): void {
    this.revision = revision;
    this.conflicted = false;
    this.unauthorized = false;
    this.malformed = false;
  }

  /**
   * Persiste el snapshot completo con lock optimista por revisión.
   * @returns true si aplicó; false si hubo conflicto (409) o fallo de red (el estado local no se corrompe)
   */
  async save(_ownerId: string, state: LedgerState): Promise<boolean> {
    // Cada guardado decide su propio desenlace: una marca de conflicto que quedara de un 409 anterior
    // haría que un fallo de red posterior se tratara como conflicto —descartando la edición local y
    // avisando de «otro dispositivo»— en vez de como fallo de red (BG-052, revisión adversarial).
    this.conflicted = false;
    this.definitiveRejection = null;
    try {
      // FR-3607: el guardado sobrevive a la recarga o al cierre de la página (`keepalive`).
      // Un cuerpo que cabe sale en el mismo instante, sin ceder el turno: solo el que hay que
      // comprimir espera a la compresión.
      const cuerpo = JSON.stringify({ baseRevision: this.revision, state });
      const envio: Envio =
        cuerpo.length * 3 <= KEEPALIVE_MAX // cota superior de sus bytes en UTF-8, sin recorrerlo
          ? { body: cuerpo, gzip: false, keepalive: true }
          : await cuerpoDeGuardado(cuerpo);
      let res = await fetch(this.url("/api/v1/ledger"), {
        method: "PUT",
        credentials: "include",
        headers: envio.gzip
          ? { "content-type": "application/json", "content-encoding": "gzip" }
          : { "content-type": "application/json" },
        body: envio.body as BodyInit,
        keepalive: envio.keepalive,
      });
      // Un servidor (o un proxy) que no entiende el cuerpo comprimido lo rechaza como ilegible. Antes
      // de darlo por fallido se envía una vez como siempre, sin comprimir: sin esto, un libro grande
      // se quedaría reintentando para siempre el mismo envío que nadie va a aceptar.
      if (envio.gzip && (res.status === 400 || res.status === UNPROCESSABLE)) {
        const codigo = ((await res.clone().json().catch(() => ({}))) as { error?: { code?: string } }).error?.code;
        if (codigo === "invalid_encoding" || codigo === "invalid_payload") {
          res = await fetch(this.url("/api/v1/ledger"), {
            method: "PUT",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: cuerpo,
          });
        }
      }
      if (res.status === UNAUTHORIZED) {
        this.unauthorized = true;
        return false;
      }
      if (res.status === CONFLICT) {
        this.conflicted = true; // el caller re-hidrata (last-write-wins informado); ver `conflicted`
        return false;
      }
      if (res.status === UNPROCESSABLE) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: { code?: string; detail?: { periods?: string[] } | { nodeId: string; period: string }[] };
        };
        if (body.error?.code === "closed_period_violation") {
          this.closedViolation = (body.error.detail as { periods?: string[] })?.periods ?? [];
        }
        // Feature diario-de-celda (NFR-2502): la escritura descuadraba una celda. Es un rechazo
        // DEFINITIVO como el del cierre —reintentar no lo arregla—, así que se distingue para que el
        // caller converja y avise en vez de dejarlo en «no pudimos guardar» y reintentar sin fin.
        if (body.error?.code === "cell_movement_mismatch") {
          this.cellMismatch = (body.error.detail as { nodeId: string; period: string }[]) ?? [];
        }
        if (body.error?.code === "period_mismatch" || body.error?.code === "domain_rule_violation") {
          this.definitiveRejection = body.error.code;
        }
        return false;
      }
      if (res.status !== OK) return false;
      const body = (await res.json()) as { revision: number };
      this.revision = body.revision;
      this.conflicted = false;
      this.unauthorized = false;
      this.closedViolation = null;
      this.cellMismatch = null;
      return true;
    } catch {
      // Fallo de red: no propagar; el estado en memoria sigue válido y la fuente de verdad no recibió parcial.
      return false;
    }
  }

  /**
   * Mueve la frontera del cierre (FR-2002, FR-2005).
   *
   * El cuerpo lleva SOLO `baseRevision`: qué mes se cierra lo decide el servidor, así que desde
   * aquí no se puede ni pedir un cierre fuera de orden.
   *
   * @aitri-trace FR-ID: FR-2002, US-ID: US-2002, AC-ID: AC-2005, TC-ID: TC-CDM-010h, TC-CDM-050h
   */
  async closure(
    action: "close" | "reopen"
  ): Promise<{ ok: true; closure: Closure } | { ok: false; reason: string }> {
    try {
      const res = await fetch(this.url("/api/v1/closure"), {
        method: action === "close" ? "POST" : "DELETE",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseRevision: this.revision }),
      });
      if (res.status === UNAUTHORIZED) {
        this.unauthorized = true;
        return { ok: false, reason: "unauthorized" };
      }
      const body = (await res.json().catch(() => ({}))) as {
        revision?: number;
        closure?: unknown;
        error?: { code?: string; detail?: { reason?: string } };
      };
      if (res.status === CONFLICT) {
        this.conflicted = true; // sin adoptar la revisión: ver `conflicted` (BG-088)
        return { ok: false, reason: "revision_conflict" };
      }
      if (res.status !== OK) {
        return { ok: false, reason: body.error?.detail?.reason ?? body.error?.code ?? "rejected" };
      }
      if (typeof body.revision === "number") this.revision = body.revision;
      return { ok: true, closure: normalizeClosure(body.closure) };
    } catch {
      return { ok: false, reason: "network" };
    }
  }

  /**
   * Declara la APERTURA del historial: mes de inicio y saldo inicial (FR-2201/FR-2202/FR-2207).
   *
   * Los DOS valores viajan juntos porque son un solo hecho declarado, y el servidor los escribe en
   * una sola transacción que sube `revision` una vez (ADR-02).
   *
   * A diferencia de `save`, esto NO es optimista: el servidor puede rechazar por regla (422 con
   * `month_closed` o `would_orphan`), así que la UI espera la respuesta antes de dar el cambio por
   * bueno. Es la misma disciplina que ya sigue `closure`.
   *
   * @param startMonth     El mes de inicio propuesto («YYYY-MM»).
   * @param openingBalance El saldo de apertura en pesos enteros ≥ 0, o null si no trae nada previo.
   * @returns `{ok:true}` con los valores confirmados, o `{ok:false, reason}` con el motivo exacto;
   *          `periods` acompaña a `would_orphan` con los meses que quedarían fuera.
   * @throws Nunca. Un fallo de red devuelve `{ok:false, reason:"network"}`.
   *
   * @aitri-trace FR-ID: FR-2207, US-ID: US-2207, AC-ID: AC-2219, TC-ID: TC-MSI-041f, TC-MSI-051f, TC-MSI-061f
   */
  /**
   * Feature ciclos (FR-2403). POST /api/v1/ledger/cycles/preview: calcula, no escribe.
   *
   * @aitri-trace FR-ID: FR-2403, US-ID: US-2403, AC-ID: AC-2409, TC-ID: TC-CIC-020h, TC-CIC-026f
   */
  async previewCycles(target: CycleTarget): Promise<PeriodModePreview> {
    try {
      const res = await fetch(this.url("/api/v1/ledger/cycles/preview"), {
        method: "POST", credentials: "include", headers: { "content-type": "application/json" },
        body: JSON.stringify({ target }),
      });
      if (res.status === UNAUTHORIZED) { this.unauthorized = true; return { ok: false, code: "unauthorized" }; }
      const body = (await res.json().catch(() => ({}))) as { cycles?: PreviewCycles; relocation?: PreviewRelocation; revision?: number; error?: { code?: string; detail?: Record<string, unknown> } };
      if (res.status === CONFLICT) return { ok: false, code: "revision_conflict" }; // sin adoptar la revisión (BG-088)
      if (res.status !== OK || !body.cycles || !body.relocation) return { ok: false, code: body.error?.code ?? "network", detail: body.error?.detail };
      return { ok: true, cycles: body.cycles, relocation: body.relocation };
    } catch {
      return { ok: false, code: "network" };
    }
  }

  /**
   * Feature ciclos (FR-2404/FR-2408/FR-2410). PUT /api/v1/ledger/cycles con el lock optimista.
   *
   * @aitri-trace FR-ID: FR-2404, US-ID: US-2404, AC-ID: AC-2412, TC-ID: TC-CIC-002h, TC-CIC-162f
   */
  async applyCycles(target: CycleTarget): Promise<PeriodModeResult> {
    try {
      const res = await fetch(this.url("/api/v1/ledger/cycles"), {
        method: "PUT", credentials: "include", headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseRevision: this.revision, target }),
      });
      if (res.status === UNAUTHORIZED) { this.unauthorized = true; return { ok: false, code: "unauthorized" }; }
      const body = (await res.json().catch(() => ({}))) as { revision?: number; error?: { code?: string; detail?: Record<string, unknown> } };
      if (res.status === CONFLICT) { this.conflicted = true; return { ok: false, code: "revision_conflict" }; } // sin adoptar la revisión (BG-088)
      if (res.status !== OK) return { ok: false, code: body.error?.code ?? "network", detail: body.error?.detail };
      // NO se adopta la revisión aquí (BG-052): el servidor reescribió el ledger y este cliente aún
      // no tiene esos datos. Adoptarla antes de recargarlos dejaba que una edición hecha mientras
      // tanto saliera con la revisión nueva sobre datos viejos y pisara la reubicación. La adopta la
      // recarga que sigue (`applyPeriodMode` → `doResync`), junto con los datos.
      return { ok: true };
    } catch {
      return { ok: false, code: "network" };
    }
  }

  async saveStart(
    startMonth: string,
    openingBalance: number | null
  ): Promise<
    | { ok: true; startMonth: string; openingBalance: number | null }
    | { ok: false; reason: string; periods?: string[]; period?: string }
  > {
    try {
      const res = await fetch(this.url("/api/v1/ledger/start"), {
        method: "PUT",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseRevision: this.revision, startMonth, openingBalance }),
      });
      if (res.status === UNAUTHORIZED) {
        this.unauthorized = true;
        return { ok: false, reason: "unauthorized" };
      }
      const body = (await res.json().catch(() => ({}))) as {
        revision?: number;
        startMonth?: string;
        openingBalance?: number | null;
        error?: { code?: string; detail?: { periods?: string[]; period?: string } };
      };
      if (res.status === CONFLICT) {
        this.conflicted = true; // sin adoptar la revisión: ver `conflicted` (BG-088)
        return { ok: false, reason: "revision_conflict" };
      }
      if (res.status !== OK) {
        return {
          ok: false,
          reason: body.error?.code ?? "rejected",
          periods: body.error?.detail?.periods,
          period: body.error?.detail?.period,
        };
      }
      if (typeof body.revision === "number") this.revision = body.revision;
      return {
        ok: true,
        startMonth: body.startMonth ?? startMonth,
        openingBalance: body.openingBalance ?? null,
      };
    } catch {
      return { ok: false, reason: "network" };
    }
  }

  /** Revisión vigente conocida (para tests / diagnóstico). */
  get currentRevision(): number {
    return this.revision;
  }
}
