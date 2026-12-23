// @aitri-trace FR-ID: FR-3601, US-ID: US-3601, AC-ID: AC-3601a, TC-ID: TC-CNP-006e
/**
 * Module: state/intents
 * Purpose: El diario de intenciones (feature cambio-no-se-pierde). Cada cambio del usuario se guarda,
 *   además de como snapshot, como una INTENCIÓN: la forma de volver a hacerlo sobre otro estado. Cuando
 *   el servidor rechaza un guardado por revisión vieja (409), el store lee el estado vigente y pliega
 *   sobre él las intenciones sin confirmar (`reaplicar`): lo que escribió la otra sesión se conserva y
 *   solo cambia lo que cada operación toca (FR-3601, FR-3602). Una intención que ya no se puede
 *   aplicar se descarta con su motivo (FR-3603). Puro: no conoce la red ni el store.
 * Dependencies: @/domain/types, @/domain/ids, @/domain/closure
 */
import type { LedgerState, PeriodKey } from "@/domain/types";
import { withUidTape } from "@/domain/ids";
import { isClosed } from "@/domain/closure";

/** Por qué una intención no se puede aplicar sobre un estado. */
export type Inaplicable = "cerrado" | "ausente" | "regla";

export interface Intent {
  /** Nombre de la acción, para depurar. */
  etiqueta: string;
  /**
   * Vuelve a hacer el cambio sobre `base`, con los argumentos que dio el usuario. Recalcula a partir
   * de `base` todo lo que dependa del estado (periodos, calendario, reglas). Devolver `base` tal cual
   * significa «ya estaba así»: cuenta como aplicada.
   */
  aplicar: (base: LedgerState) => LedgerState | { inaplicable: Inaplicable };
  /** Ids que la operación generó la primera vez; al re-ejecutarse los reutiliza en el mismo orden. */
  cinta: string[];
  /** Periodos cuyas cifras toca: si alguno está cerrado en el estado de destino, no se aplica. */
  toca: PeriodKey[];
  /** Su guardado falló por red: pudo haber entrado en el servidor. */
  incierta: boolean;
  /**
   * La operación SUMA sobre lo que haya (no fija un valor) y puede no dejar ningún id por el que
   * reconocerla: repetirla sobre un servidor que ya la tiene la duplicaría. Si queda en duda y no hay
   * id que la delate, no se repite: se descarta avisando.
   */
  aditiva?: boolean;
}

export interface Reaplicacion {
  state: LedgerState;
  aplicadas: Intent[];
  descartadas: { intent: Intent; motivo: Inaplicable }[];
}

/**
 * Pliega las intenciones, en orden, sobre el estado que devolvió el servidor.
 *
 * @param remoto El estado vigente del servidor. No se muta.
 * @param diario Las intenciones sin confirmar, en el orden en que se hicieron.
 * @returns El estado resultante (`remoto` mismo si nada cambió), las aplicadas y las descartadas.
 * @throws Nunca por una intención inaplicable; sí lo que lance el dominio ante un estado corrupto.
 */
export function reaplicar(remoto: LedgerState, diario: readonly Intent[]): Reaplicacion {
  let state = remoto;
  const aplicadas: Intent[] = [];
  const descartadas: Reaplicacion["descartadas"] = [];
  for (const intent of diario) {
    // El dominio no conoce el cierre y la mitad de las acciones no lo comprueban por su cuenta: se
    // mira aquí, igual para todas, contra el estado sobre el que se va a aplicar.
    if (intent.toca.some((p) => isClosed(state.closure, p))) {
      descartadas.push({ intent, motivo: "cerrado" });
      continue;
    }
    const base = state;
    let r: ReturnType<Intent["aplicar"]>;
    try {
      r = withUidTape(intent.cinta, () => intent.aplicar(base));
    } catch {
      // Una intención que revienta sobre el estado remoto no puede dejar la cola atascada (cada
      // guardado repetiría 409 → lectura → excepción): se descarta como cualquier otra que no aplica.
      r = { inaplicable: "regla" };
    }
    if ("inaplicable" in r) {
      descartadas.push({ intent, motivo: r.inaplicable });
      continue;
    }
    state = r;
    aplicadas.push(intent);
  }
  return { state, aplicadas, descartadas };
}

/** Forma canónica: claves ordenadas, sin `undefined`, y sin el dueño (el servidor pone el suyo). */
function canonico(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonico);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      if (k === "ownerId" || o[k] === undefined) continue;
      out[k] = canonico(o[k]);
    }
    return out;
  }
  return v;
}

const porId = <T extends { id: string }>(xs: readonly T[]): T[] => [...xs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Un mapa de cifras sin las celdas en cero ni las hojas vacías: el servidor no las guarda. */
function cifras(m: LedgerState["budgets"]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const id of Object.keys(m)) {
    const fila: Record<string, number> = {};
    for (const [p, n] of Object.entries(m[id] ?? {})) if (n) fila[p] = n;
    if (Object.keys(fila).length) out[id] = fila;
  }
  return out;
}

/**
 * ¿Tienen los dos estados el mismo contenido? Sirve para saber si un guardado cuya respuesta se
 * perdió llegó a entrar: si lo que hay en el servidor es exactamente lo que se envió, entró y nadie
 * escribió después. Compara nodos, cifras, movimientos y notas; el orden de las listas, las celdas
 * en cero y el dueño no cuentan.
 *
 * @returns true si son equivalentes.
 * @throws Nunca.
 */
export function mismoContenido(a: LedgerState, b: LedgerState): boolean {
  const forma = (s: LedgerState) =>
    JSON.stringify(
      canonico({
        nodes: porId(s.nodes),
        budgets: cifras(s.budgets),
        actuals: cifras(s.actuals),
        movements: porId(s.movements),
        cellNotes: s.cellNotes ?? {},
      })
    );
  return forma(a) === forma(b);
}

/** Todos los ids que existen en un estado: nodos, movimientos y notas. */
export function idsDe(s: LedgerState): Set<string> {
  const ids = new Set<string>();
  for (const n of s.nodes) ids.add(n.id);
  for (const m of s.movements) ids.add(m.id);
  for (const porPeriodo of Object.values(s.cellNotes ?? {})) {
    for (const notas of Object.values(porPeriodo ?? {})) {
      if (Array.isArray(notas)) for (const n of notas) if (n && typeof n === "object" && "id" in n) ids.add(String((n as { id: unknown }).id));
    }
  }
  return ids;
}
