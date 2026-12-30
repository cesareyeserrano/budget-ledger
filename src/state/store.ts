// @aitri-trace state:store — única fuente de verdad en memoria; acciones mutan el dominio y persisten vía repositorio.
"use client";
import { create } from "zustand";
import type { LedgerState, PeriodKey, NodeType } from "@/domain/types";
import type { ReserveVerdict } from "@/domain/reserve";
import {
  addMovement, buildSeed, createNode, deleteNode, moveNode, renameNode, setLeafAmount, setNodeIcon,
  // BG-095: el ensayo de «¿este cambio de estructura toca un mes cerrado?», antes de guardar.
  structureChangeTouchesClosed,
  addCellNote, applyReserveCellEdit, applyReserveOp, AVAILABLE_ID, removeReserveOp, editReserveOp, seedSeqFrom,
  // saldo-de-bolsillo: el retiro PLANEADO por alcancía, anotado desde el formulario Pres.
  planRetiro, editPlannedRetiro,
  // Feature diario-de-celda: el ajuste que nace de teclear un total y la fecha que propone la celda.
  // `CELL_NOTE_MAX` es el mismo tope de 280 del comentario de celda: un solo número para las dos vías.
  adjustCell, findNode, isDateInPeriod, proposedDate, CELL_NOTE_MAX,
  // FR-2512: las celdas descuadradas que bloquean el cierre — la misma función que el servidor.
  closeBlockers,
  // FR-2505/FR-2506: editar y borrar. Las MISMAS funciones que corre el servidor (ADR-02).
  editMovement, deleteMovement, type MovementPatch, type NegativeCell,
  type NewMovement, type NewNode, type MoveDest, type Plane, type ReserveEditResult, type ReserveOpResult, type DeleteBlock,
} from "@/domain";
import { blockMessage, retiroToast } from "@/components/reserveText";
import { cycleLabel } from "@/components/cycleText";
import { ServerRepository } from "@/data/serverRepository";
import { withUidTape } from "@/domain/ids";
import { idsDe, mismoContenido, reaplicar, type Intent } from "./intents";
import { STORAGE_KEYS } from "@/domain/types";
import { currentPeriodFor, todayISO } from "@/lib/date";
import { buildCalendar, boundsFor, MONTH_CALENDAR, type Calendar, type CycleTarget, type RelocationSummary } from "@/domain/cycles";
import { activeKeys } from "@/domain/range";
import { checkClosureNeighbors } from "@/domain/closure";
import { activeRange, normalizeHorizon, DEFAULT_HORIZON, type Horizon } from "@/domain/range";
import {
  NO_CLOSURE, closureOf, downstreamImpact, isClosed, nextClosable, nextReopenable, normalizeClosure,
  unclosedEndedPeriods,
} from "@/domain/closure";
import type { Closure, ImpactRow } from "@/domain/types";
import { periodYear } from "@/domain/periods";

/**
 * Alcance del filtro Mes/Año. El modo amplio sigue siendo UN AÑO, no todo el rango — decisión del
 * usuario (2026-09-02). Lo que cambia con multi-anio es que hay que decir CUÁL año: antes el modo
 * "year" no llevaba dato porque solo existía uno.
 */
export type PeriodFilter = { mode: "month"; month: PeriodKey } | { mode: "year"; year: number };

/**
 * Lo que devuelven `editMovement` y `deleteMovement` del store (FR-2505, FR-2506).
 *
 * El motivo viaja porque la UI tiene que decir QUÉ pasa, no «no se pudo»: «la celda quedaría en
 * −10.000» y «ese mes está cerrado» piden acciones distintas del usuario. `cells` solo acompaña al
 * rechazo por celda negativa, que es el único que tiene una cifra que enseñar.
 */
export type MovementEditOutcome =
  | { ok: true }
  | { ok: false; reason: "not_found" | "unsupported_type" | "invalid_amount" | "invalid_target" | "period_mismatch" | "period_not_allowed" | "closed" }
  | { ok: false; reason: "negative_cell"; cells: NegativeCell[] };
/** Feature ciclos: lo que devuelve la previsualización (misma forma que la respuesta del servidor). */
export type PeriodModePreview =
  | { ok: true; cycles: Array<{ key: PeriodKey; label: string; start: string; end: string; transition: boolean; current: boolean }>; relocation: RelocationSummary & { note: string } }
  | { ok: false; code: string; detail?: Record<string, unknown> };
export type PeriodModeResult = { ok: true } | { ok: false; code: string; detail?: Record<string, unknown> };

/**
 * EL RANGO ACTIVO, memoizado por IDENTIDAD del estado y del horizonte.
 *
 * Que sea UNA sola lista compartida por la grilla, el Balance y `reserve.ts` no es una
 * optimización: es lo que garantiza que la columna que el usuario ve sea exactamente la que el
 * techo evalúa (TRD, System Architecture). Además, `reserve.ts` memoiza sus barridos por la
 * IDENTIDAD de esta lista, así que devolver un array nuevo en cada lectura invalidaría toda la
 * caché del dominio en cada render.
 */
const rangeMemo = new WeakMap<LedgerState, Map<string, PeriodKey[]>>();

/**
 * El recorte por año, memoizado por IDENTIDAD de la lista completa.
 *
 * Sin esto `filter` devolvería un array NUEVO en cada llamada: los `useMemo` de la grilla y del
 * Balance no acertarían nunca —recalcularían en cada render— y, peor, `reserve.ts` memoiza sus
 * barridos por la identidad de la lista, así que cada render tiraría toda su caché.
 */
const visiblesMemo = new WeakMap<object, Map<number, PeriodKey[]>>();
function visiblesFor(all: PeriodKey[], year: number): PeriodKey[] {
  let byYear = visiblesMemo.get(all as unknown as object);
  if (!byYear) { byYear = new Map(); visiblesMemo.set(all as unknown as object, byYear); }
  let out = byYear.get(year);
  if (!out) { out = all.filter((p) => periodYear(p) === year); byYear.set(year, out); }
  return out;
}
function periodsFor(data: LedgerState, horizon: Horizon, now: PeriodKey): PeriodKey[] {
  let byKey = rangeMemo.get(data);
  if (!byKey) { byKey = new Map(); rangeMemo.set(data, byKey); }
  const key = `${horizon}:${now}`;
  let list = byKey.get(key);
  // Feature ciclos (FR-2407): la lista sale del calendario. En modo mes `MONTH_CALENDAR.keys` ES
  // `periodRange`, así que `activeKeys` devuelve exactamente lo que `activeRange` devolvía (NFR-2401).
  if (!list) { list = activeKeys(data, calendarFor(data), now, horizon); byKey.set(key, list); }
  return list;
}

// ── Feature ciclos: el calendario vigente y «hoy» según él ──────────────────────────────────────
const calendarMemo = new WeakMap<object, Calendar>();
/**
 * El calendario del estado, memoizado por identidad del estado (como `periodsFor`). Sin `cycles`
 * es `MONTH_CALENDAR`: cero cambio para todo ledger previo a la feature.
 *
 * @aitri-trace FR-ID: FR-2407, US-ID: US-2407, AC-ID: AC-2422, TC-ID: TC-CIC-062h, TC-CIC-064f
 */
export function calendarFor(data: LedgerState): Calendar {
  if (!data.cycles || data.cycles.mode !== "cycle") return MONTH_CALENDAR;
  let cal = calendarMemo.get(data);
  if (!cal) { cal = buildCalendar(data.cycles, boundsFor(data, todayISO())); calendarMemo.set(data, cal); }
  return cal;
}
/** El periodo «de hoy» según el calendario del estado (FLAG-1: sustituye al reloj mensual). */
function nowFor(data: LedgerState): PeriodKey {
  return currentPeriodFor(calendarFor(data), todayISO());
}
/** El mes calendario de hoy, para sembrar: la semilla es siempre de modo mes. */
function seedPeriod(): PeriodKey {
  return currentPeriodFor(MONTH_CALENDAR);
}
export function useCalendar(): Calendar {
  return useLedgerStore((s) => calendarFor(s.data));
}
export function useNow(): PeriodKey {
  return useLedgerStore((s) => nowFor(s.data));
}

interface LedgerStore {
  data: LedgerState;
  hydrated: boolean;
  period: PeriodFilter;
  /** Horizonte de planeación: 12 o 24 meses rodantes desde el periodo en curso (FR-1904). */
  horizon: Horizon;
  /** Fija el horizonte y lo persiste en la cuenta del usuario (FR-1907). */
  setHorizon: (h: number) => void;
  /**
   * Declara la APERTURA del historial: mes de inicio y saldo inicial, en una sola escritura
   * (FR-2201/FR-2202/FR-2207). Las cuatro vías de la tarjeta de arranque y el formulario de
   * Configuración convergen aquí.
   *
   * NO es optimista: el servidor puede rechazar por regla, así que el estado local solo cambia
   * cuando la escritura se confirma. Devuelve el resultado para que la UI decida qué mostrar.
   */
  /** Feature ciclos (FR-2403): previsualiza un cambio de periodo. No toca el estado. */
  previewPeriodMode: (target: CycleTarget) => Promise<PeriodModePreview>;
  /** Feature ciclos (FR-2404/FR-2410): aplica el cambio; tras el 200 resincroniza desde el servidor. */
  applyPeriodMode: (target: CycleTarget) => Promise<PeriodModeResult>;
  setStart: (startMonth: PeriodKey, openingBalance: number | null, opts?: { soloSiNoDeclarada?: boolean })
    => Promise<{ ok: true } | { ok: false; reason: string; periods?: string[]; period?: string; recargado?: boolean }>;
  /** Cierra el mes cerrable. El servidor decide CUÁL: aquí no se propone (FR-2002). */
  closeMonth: () => Promise<void>;
  /** Reabre el último mes cerrado (FR-2005). */
  reopenMonth: () => Promise<void>;
  /**
   * El rango ACTIVO: el alcance del CÁLCULO. Lo reciben `computeBalanceSeries` y `reserve.ts`.
   * No lo toca el filtro: recortar el cálculo cambiaría el arrastre y el techo, no la vista.
   */
  activePeriods: () => PeriodKey[];
  /**
   * Las columnas que se PINTAN. Es `activePeriods` pasado por el filtro Mes/Año.
   *
   * Que sean dos listas distintas es deliberado: con el filtro en «Año 2027» el usuario ve doce
   * columnas, pero el saldo con que abre enero de 2027 sale de diciembre de 2026 — un periodo que
   * NO está en pantalla. Si el filtro recortara el cálculo, ese arrastre saldría de cero y las
   * cifras mostradas serían falsas sin que nada lo delatara.
   */
  visiblePeriods: () => PeriodKey[];
  toast: string | null;
  /** El toast vigente ofrece «Deshacer» (retiro de reserva con undo de un nivel, FR-1003/ADR-07). */
  toastUndo: boolean;
  /** Aviso no bloqueante. "network": el guardado no llegó a la fuente de verdad (red caída / 5xx);
   *  antes señalaba la cuota de localStorage, disparador que murió con el modo retirado (FR-1103).
   *  "malformed": el servidor respondió pero con un cuerpo que no cumple el contrato (BG-012) —
   *  no se sembró nada encima y lo que hay en pantalla no es de fiar. */
  storageError: "network" | "malformed" | "conflict" | "rejected" | null;
  /**
   * La sesión murió estando la app abierta (expiró o la revocaron desde otro dispositivo). El gate
   * vuelve al login y los datos en memoria se descartan: FR-1102 exige no dejarlos en pantalla.
   */
  sessionExpired: boolean;
  /** Cierra el episodio de sesión caída tras un login válido; el gate vuelve a hidratar. */
  clearSessionExpired: () => void;
  /**
   * BG-059: la PRIMERA carga no llegó (red caída / 5xx). Sin datos del servidor no hay nada que
   * pintar: el gate muestra el error con «Reintentar» en vez de la semilla vacía, que parecía un
   * libro sin cifras. Una recarga POSTERIOR que falla no lo activa: lo que hay en pantalla es del
   * usuario y sigue siendo válido.
   */
  loadFailed: boolean;
  /**
   * BG-059: al cerrar sesión se descarta lo que hay en memoria, igual que cuando la sesión caduca.
   * Sin esto, si otra cuenta entraba en la misma pestaña y su carga fallaba, se pintaban las cifras
   * de la anterior.
   */
  clearForLogout: () => void;
  /**
   * BG-106: lo que hay que hacer ANTES de cerrar la sesión. Espera, con tope, a los guardados en cola y
   * a la escritura exclusiva en curso, y reintenta una vez el guardado que había fallado. Después de
   * cerrar la sesión ya no se puede guardar nada (el servidor respondería 401).
   *
   * @param topeMs Cuánto esperar como mucho; un servidor colgado no puede dejar al usuario sin salir.
   * @returns true si no queda nada sin guardar.
   */
  prepararSalida: (topeMs?: number) => Promise<boolean>;
  showToast: (msg: string) => void;
  /**
   * Edita una celda transfer de la grilla (modelo v4: el APORTE del mes): valida en el dominio y
   * aplica — jamás journaliza ni genera retiros. Devuelve el resultado tipado para que el editor
   * pinte la franja de bloqueo sin re-derivar nada.
   */
  applyReserveEdit: (leafId: string, month: PeriodKey, plane: Plane, newAmount: number) => ReserveEditResult;
  /**
   * Retiro explícito desde la grilla (fila Retiros): saca de una alcancía hacia Disponible
   * (destino fijo en v1), journaliza y arma el toast con Deshacer.
   */
  applyReserveWithdrawal: (from: string, month: PeriodKey, amount: number, note?: string | null) => ReserveOpResult;
  /** Revierte el último retiro de reserva (un nivel; se descarta con cualquier mutación posterior). */
  undoLastReserveOp: () => void;
  /** Corrige un error: elimina un RETIRO o un MOVER del journal (el saldo se restaura por
   *  construcción — FR-1609; antes solo aceptaba retiros puros y un mover quedaba atrapado). */
  /** FR-1803: eliminar ahora VALIDA. Devuelve el rechazo para que la UI nombre el mes afectado. */
  removeReserveWithdrawal: (movementId: string) => { ok: true } | { ok: false; rejected: ReserveVerdict };
  /** FR-1802: corrige el monto de una operación; 0 la elimina. */
  editReserveOp: (movementId: string, amount: number) => { ok: true } | { ok: false; rejected: ReserveVerdict | "invalid_target" };
  /**
   * FR-3002 (saldo-de-bolsillo): planea sacar de una alcancía en un mes, con su «¿Para qué?» opcional.
   * Suma al retiro planeado de esa alcancía; el rechazo trae el veredicto para que el formulario lo nombre.
   */
  planWithdrawal: (from: string, month: PeriodKey, amount: number, note?: string | null) =>
    { ok: true } | { ok: false; rejected: ReserveVerdict | "invalid_target" | "invalid_note" };
  /** FR-3003: corrige el retiro planeado de una alcancía en un mes; 0 lo elimina con sus notas. */
  editPlannedWithdrawal: (leafId: string, month: PeriodKey, amount: number) =>
    { ok: true } | { ok: false; rejected: ReserveVerdict | "invalid_target" };
  /** Observación manual de una celda de reserva (FR-1012). true si se guardó. */
  addCellNote: (leafId: string, month: PeriodKey, text: string, plane?: "budget" | "actual") => boolean;
  /** Devuelve true si se persistió un movimiento nuevo; false si fue inválido o un doble-tap
   *  (guardado idéntico dentro de 600ms). El registro móvil muestra el overlay solo si true. */
  addMovement: (input: NewMovement) => boolean;
  /** FR-2502: añade un movimiento DESDE la celda — el tipo y la categoría salen de la hoja. true si
   *  se persistió; false si el monto es inválido, la fecha cae fuera del periodo o es un doble-tap. */
  addMovementInCell: (input: { leafId: string; period: PeriodKey; amount: number; note?: string | null; date: string }) => boolean;
  /** FR-2505: edita un movimiento desde el Detalle. El motivo permite decir QUÉ falla, no solo que falló. */
  editMovement: (id: string, patch: MovementPatch) => MovementEditOutcome;
  /** FR-2506: borra un movimiento desde el Detalle. */
  deleteMovement: (id: string) => MovementEditOutcome;
  createNode: (input: NewNode) => string | null;
  renameNode: (id: string, name: string) => void;
  setNodeIcon: (id: string, icon: string) => void;
  /** `closed_period` (BG-095): el cambio tocaría cifras de un mes cerrado; no se aplicó y ya se avisó. */
  deleteNode: (id: string) => "ok" | DeleteBlock | "closed_period";
  moveNode: (id: string, dest: MoveDest) => "ok" | "cross_type" | "invalid_target" | "would_overflow" | "closed_period";
  setLeafAmount: (leafId: string, month: PeriodKey, kind: "budget" | "actual", value: number) => void;
  setPeriod: (p: PeriodFilter) => void;
  hydrate: () => Promise<void>;
  /** Re-carga el estado desde la fuente de verdad (usado por el sync en vivo, FR-511). */
  resync: (porReconexion?: boolean) => Promise<void>;
  /**
   * Feature cambio-no-se-pierde (FR-3605): el canal en vivo dice qué revisión tiene el servidor. Si
   * es posterior a la de esta página, se pone al día; si no, no hace nada (0 lecturas de más).
   */
  revisionVista: (revision: number) => void;
}

const OWNER = "local";

/**
 * ÚNICO punto de construcción del repositorio (FR-1101). Ya no hay swap: Postgres es la única
 * fuente de verdad, así que no queda decisión de producto que encapsular — solo el guard de SSR.
 * La fábrica aparte (data/makeRepo.ts) se retiró: dos puntos con criterios distintos fue el defecto
 * que esta feature corrige (ADR-02).
 *
 * @aitri-trace FR-ID: FR-1101, US-ID: US-1101, AC-ID: AC-1101b, TC-ID: TC-SFU-101h
 */
function makeRepo(): ServerRepository | null {
  if (typeof window === "undefined") return null; // SSR: el gate aún no montó
  return new ServerRepository();
}

/** Ventana (ms) en la que un guardado idéntico se considera doble-tap y no se duplica (FR-212). */
const DOUBLE_TAP_MS = 600;

export const useLedgerStore = create<LedgerStore>((set, get) => {
  const repo = makeRepo();
  // BL-010: escrituras serializadas con coalescencia. Un PUT por mutación sin esperar producía
  // dos guardados con la misma baseRevision: el segundo recibía 409 y el resync machacaba lo que
  // el usuario acababa de teclear. Ahora `persist` solo apunta el snapshot más reciente y el
  // drenador mantiene UN save en vuelo; al terminar, si llegó otro snapshot, envía ese (los
  // intermedios no importan: el modelo es snapshot-replace, ADR-06).
  let pendingSave: LedgerState | null = null;
  let saveInFlight = false;
  /**
   * Feature cambio-no-se-pierde (FR-3601) — el diario: los cambios del usuario que el servidor aún no
   * ha confirmado, cada uno con la forma de volver a hacerlo. Ante un 409 se pliegan sobre el estado
   * vigente del servidor en vez de descartarse.
   *
   * INVARIANTE: el diario y la cola (`pendingSave`) se sueltan JUNTOS, siempre por `soltarPendiente`.
   * Una intención que sobreviviera a la cola que la contenía se re-ejecutaría en un conflicto
   * posterior que no tiene nada que ver con ella: resucitaría un cambio ya descartado.
   */
  let diario: Intent[] = [];
  /**
   * Guardados que fallaron por red: pudieron haber entrado. Cada uno, con el snapshot que envió y
   * cuántas intenciones del diario llevaba. En el siguiente 409 se sabe cuál entró comparando.
   */
  let inciertos: { snapshot: LedgerState; cubre: number }[] = [];
  /** El servidor ya rechazó esta base: un guardado que salga con ella no puede entrar, falle como falle. */
  let baseRechazada = false;
  /** Suelta lo que quedaba por guardar: la cola, el diario y las dudas, a la vez. */
  const soltarPendiente = () => {
    pendingSave = null;
    diario = [];
    inciertos = [];
  };
  /** Reintentos de un guardado rechazado por revisión vieja antes de rendirse (FR-3601). */
  const MAX_REAPLICACIONES = 3;
  // BG-081 (h), revisión adversarial: un guardado que falló por red deja en pantalla un estado que el
  // servidor NO tiene, y ya no está en la cola (`pendingSave` se vació al enviarlo). Mientras esta
  // marca esté puesta, recargar del servidor borraría esa edición; lo que toca es reintentar el
  // guardado. Antes no hacía falta: sin puesta al día al reconectar, el siguiente guardado se la
  // llevaba. Con ella, la reconexión —que llega justo después del corte— la borraba en silencio.
  let sinGuardar = false;
  // Una puesta al día pedida por la reconexión que no pudo correr porque había un guardado en vuelo.
  let puestaAlDiaPendiente = false;
  /** FR-3605: la mayor revisión que el servidor ha dicho tener por el canal en vivo en esta sesión. */
  let mayorRevisionVista = 0;
  // BG-088: hubo un conflicto con otro dispositivo y la recarga de su versión NO llegó. En pantalla
  // sigue el estado perdedor; hasta que la recarga llegue, nada de lo que se edite se va a guardar.
  let convergenciaPendiente = false;
  /**
   * BG-105: el servidor rechazó un guardado de forma definitiva (422) y la recarga de su versión no
   * llegó. En pantalla sigue el cambio rechazado: un snapshot que saliera de ella lo volvería a llevar
   * y hundiría, con él, la edición siguiente. Mientras esté puesta, el drenador lee la versión del
   * servidor antes de enviar y vuelve a hacer encima solo lo que el usuario hizo después (el diario).
   */
  let recargaDebida = false;
  /** BG-100: el último periodo que cerró ESTA página, para reconocer una confirmación repetida. */
  let cerradoAqui: PeriodKey | null = null;
  // La revisión que este cliente tenía cuando se detectó ese conflicto. La deuda solo se salda con una
  // carga POSTERIOR a ella: una lectura que ya viajaba con la foto de antes no trae lo del otro dispositivo.
  let revisionEnConflicto = 0;
  const CONFLICTO = "Otro dispositivo guardó cambios: se recargó la versión del servidor.";
  // BG-095 — un cambio de estructura que el servidor rechazaría por el cierre no se envía.
  const TOCA_CERRADO = "Ese cambio tocaría cifras de un mes cerrado: no se hizo. Reábrelo primero.";
  /**
   * BG-095 — un rechazo DEFINITIVO descarta la cola de guardado: el snapshot pendiente contiene también
   * el cambio rechazado, así que no se puede enviar tal cual. Si en esa cola había algo más (lo que el
   * usuario hizo mientras el guardado viajaba), se pierde con ella; antes el aviso solo hablaba del
   * rechazo. Ahora lo dice, para que el usuario lo repita en vez de darlo por guardado.
   */
  const conLoPosterior = (aviso: string, habiaMas: boolean) =>
    habiaMas ? `${aviso} Tampoco lo que hiciste justo después: revísalo y repítelo.` : aviso;
  const NO_CERRO_SIN_GUARDAR = "Tu último cambio no se pudo guardar, así que el mes no se cerró. Revisa la conexión y vuelve a intentarlo.";
  const CONFLICTO_SIN_RECARGA = "Otro dispositivo guardó cambios, pero no se pudo recargar su versión.";
  // Cuántas cargas del servidor se han adoptado, y cuántas sesiones se han olvidado. Una respuesta que
  // llega tarde se compara contra estos contadores: si entre tanto se adoptó otra carga, o la sesión
  // cambió, lo que traiga ya no decide nada (BG-088, revisión adversarial).
  let cargaGen = 0;
  let sesionEpoca = 0;
  /**
   * Toda carga del servidor que queda adoptada pasa por aquí, venga de donde venga (un conflicto, el
   * sync en vivo, volver de otra página). Si había una recarga de conflicto debida, esta la salda: se
   * apaga su aviso fijo y se dice que la versión del servidor quedó cargada, porque lo editado
   * mientras tanto se acaba de descartar.
   */
  const alCargar = (revision: number) => {
    cargaGen += 1;
    recargaDebida = false; // BG-105: lo cargado ya no trae el cambio rechazado
    // Lo cargado es lo que hay en el servidor y no queda nada local sin guardar (quien llama lo
    // garantiza): cualquier aviso fijo que hubiera —red, cuerpo ilegible— ya no describe nada.
    const habiaAviso = get().storageError;
    if (!convergenciaPendiente) {
      if (habiaAviso === "network" || habiaAviso === "malformed" || habiaAviso === "rejected") set({ storageError: null });
      return;
    }
    if (revision <= revisionEnConflicto) return; // una foto de antes del conflicto: sigue debida
    convergenciaPendiente = false;
    if (habiaAviso) set({ storageError: null });
    get().showToast(CONFLICTO);
  };
  /** Cómo terminó una carga: adoptada, sin ledger en el servidor (204), ilegible, fallida o descartada. */
  type Carga = "ok" | "vacio" | "ilegible" | "fallo" | "descartada";

  /**
   * Recarga desde la fuente de verdad preservando la ventana de undo (BG-011).
   *
   * Dos modos (BG-052). `converge` es el de toda llamada que responde a un rechazo o un conflicto:
   * el servidor gana, lo cargado se adopta SIEMPRE y lo pendiente se suelta, porque nació de un
   * estado perdedor (se descarta avisando, lo dice el llamador). Sin esto, una edición hecha
   * mientras viajaba el GET hacía descartar la recarga y el guardado siguiente salía con la revisión
   * nueva —el 409 ya la había adoptado— sobre datos viejos: pisaba al otro dispositivo en silencio.
   * `si-no-cambio` es el del sync en vivo: si lo local cambió mientras viajaba el GET, lo cargado es
   * anterior a lo que hay en pantalla y se descarta entero, datos y revisión.
   */
  const cargar = async (modo: "converge" | "si-no-cambio" = "converge"): Promise<Carga> => {
    if (!repo) return "fallo";
    const epoca = sesionEpoca;
    try {
      const before = get().data;
      const snap = await repo.fetchSnapshot();
      // La sesión se olvidó mientras el GET viajaba (salir, caducar): esta respuesta ya no es de nadie.
      if (epoca !== sesionEpoca) return "descartada";
      const loaded = snap.state;
      if (!loaded) {
        // BG-012: en un resync, `null` casi nunca es "usuario nuevo" —ya hidratamos antes—: lo normal
        // es un cuerpo ilegible. Se conserva el estado en pantalla, que es el último bueno conocido, y
        // se avisa: en silencio el usuario seguiría editando sobre datos que el servidor ya no confirma.
        if (repo.malformed) { set({ storageError: "malformed" }); return "ilegible"; }
        return "vacio"; // 204: el servidor no tiene ledger (la siembra de un usuario nuevo no llegó)
      }
      // Nunca hacia atrás en el sync en vivo: un snapshot más viejo que lo que este cliente ya tiene es
      // una respuesta que llegó tarde. Adoptarlo borraría de la pantalla lo guardado después, y el
      // siguiente guardado lo borraría del servidor. En `converge` no aplica: corre con la cola
      // retenida, así que no hay respuesta tardía posible, y tras un 409 lo que diga el servidor manda
      // —también si su revisión retrocedió porque se restauró un respaldo—.
      if (modo === "si-no-cambio" && snap.revision < repo.currentRevision) return "descartada";
      // BG-052: en el sync en vivo, si el estado local cambió mientras el GET viajaba, lo cargado
      // es ANTERIOR a lo que hay en pantalla. Se descarta entero, datos y revisión: pintarlo borraba
      // la edición recién hecha y adoptar su revisión dejaba que la siguiente escritura la borrara
      // también del servidor. Si traía una escritura de otro dispositivo, el guardado pendiente sale
      // con la revisión que este conocía, recibe 409 y el drenador converge avisando.
      if (modo === "si-no-cambio" && (get().data !== before || pendingSave)) return "descartada";
      if (modo === "converge") { soltarPendiente(); sinGuardar = false; }
      repo.adopt(snap.revision);
      baseRechazada = false;
      // BG-010: adoptar datos ajenos sin subir el suelo de la secuencia haría que el próximo
      // movimiento naciera con un `createdAt` ya usado por otro dispositivo.
      seedSeqFrom(loaded);
      // BG-011: la ventana de undo de un retiro (ADR-07) se valida por igualdad de REFERENCIA
      // sobre `data`. Si nadie mutó localmente, el resync solo devuelve NUESTRA propia escritura:
      // la ventana se re-apunta al estado recién cargado en vez de morir.
      if (reserveUndo && before === reserveUndo.afterData) {
        reserveUndo = { ...reserveUndo, afterData: loaded };
      }
      // BG-066: si el calendario cambió (otro dispositivo pasó a ciclos o volvió a meses), el filtro
      // pasa al periodo en curso del calendario nuevo; el anterior podría no existir en él.
      const cambioCalendario = JSON.stringify(before.cycles ?? null) !== JSON.stringify(loaded.cycles ?? null);
      set({ data: loaded, ...(cambioCalendario ? { period: { mode: "month" as const, month: nowFor(loaded) } } : {}) });
      alCargar(snap.revision);
      return "ok";
    } catch {
      // Un 401 aquí es la otra vía por la que se descubre una sesión muerta: el sync en vivo
      // dispara resync y el GET rebota. El resto de fallos se ignoran — una recarga o el próximo
      // evento re-sincronizan (FR-510).
      if (epoca === sesionEpoca && repo.unauthorized) onSessionExpired();
      return "fallo";
    }
  };
  const doResync = async (modo: "converge" | "si-no-cambio" = "converge"): Promise<boolean> =>
    (await cargar(modo)) === "ok";
  /**
   * BG-105 — la recarga que sigue a un rechazo definitivo. Si no llega, queda debida (ver
   * `recargaDebida`) con su aviso fijo; antes se ignoraba y el cambio rechazado seguía viajando.
   */
  const recargarTrasRechazo = async (): Promise<void> => {
    const r = await cargar("converge");
    if (r === "ok" || r === "descartada" || get().sessionExpired) return;
    recargaDebida = true;
    // Un cuerpo ilegible ya dejó su propio aviso, que pide otra cosa («no edites»).
    if (r !== "ilegible") set({ storageError: "rejected" });
  };

  /**
   * La sesión dejó de ser válida: se descarta lo pendiente y se BORRAN los datos en memoria. No
   * basta con enrutar al login — mientras el estado siga en el store, cualquier render posterior
   * volvería a pintar las finanzas de una sesión que ya no existe (FR-1102, criterio edge).
   */
  /** Descarta lo que hay en memoria: el estado de quien ya no está. Lo comparten caducar y salir. */
  const forget = () => {
    soltarPendiente();
    baseRechazada = false;
    sinGuardar = false;
    puestaAlDiaPendiente = false;
    mayorRevisionVista = 0;
    convergenciaPendiente = false;
    recargaDebida = false;
    cerradoAqui = null;
    sesionEpoca += 1;
    cargaGen += 1;
    reserveUndo = null;
    set({ data: buildSeed(OWNER, seedPeriod()), hydrated: false, loadFailed: false, storageError: null, toast: null, toastUndo: false });
  };

  /**
   * BG-088 — converger al servidor tras un conflicto, y decir la VERDAD de cómo fue.
   *
   * Antes cada 409 hacía `doResync()` y avisaba «se recargó la versión del servidor» sin mirar si la
   * recarga había llegado. Si fallaba (red, 5xx), en pantalla seguía el estado perdedor con un aviso
   * que decía lo contrario, y —con la revisión ya adoptada por el repositorio— la siguiente edición
   * se guardaba encima de lo del otro dispositivo. Ahora la revisión solo se adopta con sus datos, el
   * aviso distingue los dos casos, y la recarga que no llegó queda debida: la reintentan el sync, la
   * reconexión y cualquier guardado (que recibe otro 409 y vuelve aquí).
   *
   * Se llama SIEMPRE con la cola de guardado retenida —dentro del drenador o de `exclusive`—: una
   * recarga que adopta siempre no puede cruzarse con un guardado en vuelo, o al llegar tarde borraría
   * lo que ese guardado acaba de dejar en el servidor.
   *
   * @param avisar false para quien ya muestra su propio mensaje (la previsualización de ciclos);
   *   "si-falla" para quien sigue trabajando si la recarga llega (el reintento del cierre, FR-3604).
   * @returns true si la versión del servidor quedó cargada.
   */
  const convergerTrasConflicto = async (avisar: boolean | "si-falla" = true): Promise<boolean | "vacio"> => {
    const base = repo?.currentRevision ?? 0;
    const epoca = sesionEpoca;
    const yaDebia = convergenciaPendiente;
    if (!yaDebia) revisionEnConflicto = base;
    const r = await cargar("converge");
    // La sesión se olvidó mientras tanto: ni aviso ni marca, o saldrían en la pantalla de acceso.
    if (epoca !== sesionEpoca || get().sessionExpired) return false;
    // Convergido: por esta carga, o por otra POSTERIOR al conflicto que se adoptó mientras esta viajaba.
    if (r === "ok" || (repo?.currentRevision ?? 0) > base) {
      convergenciaPendiente = false;
      if (get().storageError === "conflict") set({ storageError: null });
      if (avisar === true) get().showToast(CONFLICTO);
      return true;
    }
    if (r === "vacio") {
      // El servidor no tiene ledger: el 409 no venía de otro dispositivo, sino de que la siembra de un
      // usuario nuevo no llegó a guardarse. No hay nada que recargar ni a quién culpar: se siembra.
      repo?.adopt(0);
      baseRechazada = false;
      reenviar();
      return "vacio";
    }
    convergenciaPendiente = true;
    // El aviso fijo dice lo que pasa de verdad; el del toast dura dos segundos. Si lo que llegó era
    // ilegible, se queda el aviso de eso, que pide otra cosa («no edites»).
    if (r !== "ilegible") set({ storageError: "conflict" });
    // Un reintento que vuelve a fallar no repite el aviso: el fijo ya lo dice, y la reconexión reintenta
    // cada pocos segundos mientras el servidor no responde.
    if (avisar && !yaDebia) get().showToast(CONFLICTO_SIN_RECARGA);
    return false;
  };

  const onSessionExpired = () => {
    forget();
    set({ sessionExpired: true });
  };

  /**
   * FR-3601 / FR-3602 / FR-3603 — tras un 409, volver a hacer sobre la versión del servidor lo que el
   * usuario hizo y el servidor aún no tiene. Corre DENTRO del drenador, con la cola retenida: sigue
   * habiendo una sola petición del libro en vuelo (NFR-3606). Deja en `pendingSave` lo que hay que
   * enviar, o nada si no quedó ningún cambio que guardar.
   *
   * Lo que se edite mientras viaja la lectura ya está en el diario cuando esta vuelve, así que entra
   * en el resultado: el snapshot que esa edición dejó en la cola se sobrescribe (BG-052).
   */
  const reaplicarTrasConflicto = async (): Promise<Carga> => {
    if (!repo) return "fallo";
    const epoca = sesionEpoca;
    let snap: { state: LedgerState | null; revision: number };
    try {
      snap = await repo.fetchSnapshot();
    } catch {
      if (epoca !== sesionEpoca) return "descartada";
      if (repo.unauthorized) { onSessionExpired(); return "fallo"; }
      // La LECTURA falló: es un fallo de red como cualquier otro, no un conflicto sin resolver
      // (AC-3601d). No se adopta nada; pantalla y diario se conservan y el siguiente guardado —que
      // recibirá otro 409— lo vuelve a intentar.
      pendingSave = null;
      sinGuardar = true;
      set({ storageError: "network" });
      return "fallo";
    }
    // La sesión se olvidó mientras la lectura viajaba: esta respuesta ya no es de nadie.
    if (epoca !== sesionEpoca) return "descartada";
    const remoto = snap.state;
    if (!remoto) {
      if (repo.malformed) {
        // Cuerpo ilegible: no se sabe qué hay en el servidor. Se conserva lo que hay y se avisa.
        pendingSave = null;
        sinGuardar = true;
        set({ storageError: "malformed" });
        return "ilegible";
      }
      // 204: el servidor no tiene libro; el 409 venía de una siembra que no llegó. Se envía lo que hay.
      repo.adopt(0);
      baseRechazada = false;
      recargaDebida = false;
      pendingSave = get().data;
      return "vacio";
    }

    // 1) Las dudas. Un guardado que falló por red pudo haber entrado.
    let pendientes = diario;
    let huboDudas = false;
    if (inciertos.length > 0) {
      const entro = [...inciertos].reverse().find((i) => mismoContenido(remoto, i.snapshot));
      if (entro) {
        // El servidor tiene exactamente lo que ese guardado envió: entró y nadie escribió después.
        // Sus intenciones están hechas; las demás no pudieron entrar (llevaban la misma base).
        pendientes = diario.slice(entro.cubre);
      } else {
        // Otra sesión escribió además. Lo que una intención dudosa CREÓ se reconoce por su id: si
        // está en el servidor, entró y no se repite (un movimiento no se registra dos veces). Las que
        // no crean nada fijan un valor, y repetirlas da el mismo resultado. Como no hay certeza
        // completa de qué quedó, se avisa.
        // Queda un tercer caso: la que SUMA sin dejar id (un retiro planeado sin nota). No hay forma
        // de saber si entró, y repetirla la duplicaría: se descarta, con el mismo aviso.
        const hay = idsDe(remoto);
        pendientes = diario.filter((i) =>
          !(i.incierta && (i.cinta.some((id) => hay.has(id)) || (i.aditiva === true && i.cinta.length === 0))));
        huboDudas = diario.some((i) => i.incierta);
      }
    }
    for (const i of pendientes) i.incierta = false;

    // 2) Plegar sobre lo que devolvió el servidor.
    seedSeqFrom(remoto);
    const antes = get().data;
    const r = reaplicar(remoto, pendientes);
    repo.adopt(snap.revision);
    baseRechazada = false;
    cargaGen += 1;
    convergenciaPendiente = false;
    recargaDebida = false;
    sinGuardar = false;
    // La ventana de «Deshacer» de un retiro apuntaba a un estado que ya no es el de pantalla (ADR-07).
    reserveUndo = null;
    if (get().toastUndo) toastSeq += 1;
    const cambioCalendario = JSON.stringify(antes.cycles ?? null) !== JSON.stringify(r.state.cycles ?? null);
    set({
      data: r.state,
      storageError: null,
      ...(get().toastUndo ? { toast: null, toastUndo: false } : {}),
      ...(cambioCalendario ? { period: { mode: "month" as const, month: nowFor(r.state) } } : {}),
    });
    inciertos = [];
    if (r.state !== remoto) {
      diario = r.aplicadas;
      pendingSave = r.state;
    } else {
      // Nada que guardar: todo se descartó o el servidor ya lo tenía.
      diario = [];
      pendingSave = null;
    }

    // 3) Un solo aviso, si algo no se pudo hacer o quedó en duda.
    avisarDescartes(r.descartadas.map((d) => d.motivo), huboDudas);
    return "ok";
  };
  /**
   * El aviso de lo que una reaplicación no pudo conservar. Se guarda además en `avisoDescarte` para
   * quien vaya a mostrar su propio mensaje justo después (el cierre): un aviso que tapa a otro en el
   * mismo instante es un descarte en silencio.
   */
  let avisoDescarte: string | null = null;
  const avisarDescartes = (motivos: string[], huboDudas: boolean) => {
    avisoDescarte =
      huboDudas || motivos.some((m) => m !== "cerrado") ? CONFLICTO
      : motivos.length > 0 ? "Ese mes está cerrado: el cambio no se guardó."
      : null;
    if (avisoDescarte) get().showToast(avisoDescarte);
  };
  /** `aviso`, precedido de lo que la puesta al día descartó, si descartó algo. */
  const trasDescarte = (aviso: string) => {
    const previo = avisoDescarte;
    avisoDescarte = null;
    return previo && previo !== aviso ? `${previo} ${aviso}` : aviso;
  };

  /**
   * FR-3604 — ponerse al día tras un 409 del cierre o de la reapertura, para decidir si se reintenta.
   * Con cambios propios sin confirmar se conservan (la rutina de reaplicación); sin ellos, es la
   * convergencia de siempre, callada si llega y con su aviso si no (BG-088). Corre dentro de `exclusive`.
   *
   * @returns true si la versión del servidor quedó en pantalla.
   */
  const alDiaTrasConflicto = async (): Promise<boolean> => {
    avisoDescarte = null;
    if (diario.length > 0) return (await reaplicarTrasConflicto()) === "ok";
    // Sin cambios propios al empezar. Pero el usuario puede teclear mientras la lectura viaja: eso
    // entra en ESTE array, que la convergencia suelta al llegar. Se guarda la referencia y, si algo
    // entró, se vuelve a hacer sobre lo recién cargado en vez de perderse sin aviso.
    const tecleado = diario;
    if ((await convergerTrasConflicto("si-falla")) !== true) return false;
    if (tecleado.length > 0) {
      const remoto = get().data;
      const r = reaplicar(remoto, tecleado);
      if (r.state !== remoto) {
        set({ data: r.state });
        diario = r.aplicadas;
        pendingSave = r.state; // sale cuando `exclusive` suelte la cola
      }
      avisarDescartes(r.descartadas.map((d) => d.motivo), false);
    }
    return true;
  };

  const drainSaves = async () => {
    if (saveInFlight || !repo) return;
    saveInFlight = true;
    // FR-3601: cuántos 409 seguidos lleva esta vuelta. Al cuarto se deja de insistir.
    let rechazos = 0;
    try {
      while (pendingSave) {
        if (recargaDebida) {
          // BG-105: la versión del servidor primero, con lo hecho después encima; la vuelta siguiente
          // envía el resultado. Si la lectura vuelve a fallar, `pendingSave` queda vacío y el diario
          // conserva la edición (`sinGuardar`): la reintentan la reconexión y el siguiente guardado.
          const r = await reaplicarTrasConflicto();
          if (r === "fallo" && recargaDebida && get().storageError === "network") set({ storageError: "rejected" });
          continue;
        }
        const data = pendingSave;
        pendingSave = null;
        // El snapshot lleva TODO lo hecho hasta ahora: confirma el diario entero tal como está. Si
        // mientras viaja el diario se suelta (salir, converger), ya no es este y no se toca.
        const elDiario = diario;
        const cubre = diario.length;
        /**
         * `save` devuelve false en DOS casos distintos y cada uno pide una respuesta distinta:
         *   · 409 stale  → converger al servidor (ADR-06/FR-508) y AVISAR: con las escrituras ya
         *     serializadas, un 409 solo puede venir de OTRA sesión, y descartar lo local en
         *     silencio era el defecto de BL-010. `conflicted` lo distingue.
         *   · red / 5xx  → el cambio NO llegó a la fuente de verdad: avisar sin bloquear (FR-212).
         * El StorageBanner se re-apunta aquí (decisión del usuario 2026-07-30): su disparador de
         * cuota de localStorage desapareció con el modo retirado.
         *
         * @aitri-trace FR-ID: FR-1103, US-ID: US-1103, AC-ID: AC-1103c, TC-ID: TC-SFU-103e
         */
        const ok = await repo.save(OWNER, data);
        if (ok !== false) {
          // BG-055: un guardado que llegó apaga el aviso de red de uno anterior; el snapshot que acaba
          // de entrar lleva también lo que aquel no pudo guardar.
          // Y si quedaba debida la recarga de un conflicto, ya no: el servidor aceptó la base de este
          // cliente, así que lo que tiene es su versión más lo que acaba de escribir.
          sinGuardar = false;
          convergenciaPendiente = false;
          baseRechazada = false; // el servidor aceptó esta base
          rechazos = 0;
          // Confirmado: esas intenciones ya están en el servidor. Y si entró con esta base, ningún
          // guardado anterior de resultado dudoso había entrado.
          if (diario === elDiario) diario.splice(0, cubre);
          inciertos = [];
          if (get().storageError === "network" || get().storageError === "conflict") set({ storageError: null });
          continue;
        }
        if (repo.unauthorized) {
          onSessionExpired();
          return;
        }
        if (repo.closedViolation) {
          // Rechazo DEFINITIVO, no un fallo de red: reintentar nunca lo va a arreglar, así que se
          // descarta lo pendiente y se converge al servidor. Sin esta rama caía en «no se pudo
          // guardar» y el usuario reintentaría eternamente algo que jamás se va a aceptar.
          const periodos = repo.closedViolation;
          repo.closedViolation = null;
          const habiaMas = pendingSave !== null;
          soltarPendiente(); // con su diario: lo rechazado no vuelve en un conflicto posterior
          await recargarTrasRechazo();
          get().showToast(conLoPosterior(
            periodos.length === 1
              ? `Ese mes está cerrado: el cambio no se guardó.`
              : `Esos meses están cerrados: el cambio no se guardó.`,
            habiaMas
          ));
          return;
        }
        if (repo.cellMismatch) {
          // Feature diario-de-celda (NFR-2502): la escritura habría descuadrado una celda. Es
          // definitivo como el cierre —el mismo snapshot nunca se va a aceptar—, así que se descarta
          // lo pendiente, se converge al servidor y se dice. Sin esta rama caía en «no se pudo
          // guardar» y el usuario reintentaría para siempre.
          const celdas = repo.cellMismatch;
          repo.cellMismatch = null;
          const habiaMas = pendingSave !== null;
          soltarPendiente(); // con su diario: lo rechazado no vuelve en un conflicto posterior
          await recargarTrasRechazo();
          get().showToast(conLoPosterior(
            celdas.length === 1
              ? "Esa celda no cuadra con sus movimientos: el cambio no se guardó."
              : "Esas celdas no cuadran con sus movimientos: el cambio no se guardó.",
            habiaMas
          ));
          return;
        }
        if (repo.definitiveRejection) {
          // BG-055: rechazo definitivo, como los dos de arriba. Antes caía en «no se pudo guardar»:
          // el estado rechazado se quedaba en memoria y cada guardado posterior fallaba igual.
          const motivo = repo.definitiveRejection;
          repo.definitiveRejection = null;
          const habiaMas = pendingSave !== null;
          soltarPendiente(); // con su diario: lo rechazado no vuelve en un conflicto posterior
          await recargarTrasRechazo();
          get().showToast(conLoPosterior(
            motivo === "period_mismatch"
              ? "Una fecha no corresponde a su periodo: el cambio no se guardó."
              : "El cambio dejaba una reserva por encima de lo permitido: no se guardó.",
            habiaMas
          ));
          return;
        }
        if (repo.conflicted) {
          // Otra sesión escribió primero —que puede ser la página anterior de este mismo usuario—.
          // FR-3601: los cambios sin confirmar se vuelven a hacer sobre la versión del servidor y se
          // guardan; la vuelta siguiente del bucle envía el resultado. Sin diario (un reenvío de lo
          // que había en pantalla) o al cuarto rechazo seguido, lo de siempre: el servidor gana y se avisa.
          baseRechazada = true;
          rechazos += 1;
          if (diario.length === 0 || rechazos > MAX_REAPLICACIONES) {
            soltarPendiente();
            await convergerTrasConflicto();
          } else {
            await reaplicarTrasConflicto();
          }
        } else {
          sinGuardar = true;
          // El guardado pudo haber entrado aunque su respuesta no llegara. Sus intenciones quedan en
          // duda: no se re-ejecutan a ciegas sobre un servidor que podría tenerlas ya (duplicaría un
          // movimiento). Si la base ya estaba rechazada no hay duda posible: no entró.
          if (!baseRechazada && diario === elDiario && cubre > 0) {
            for (let i = 0; i < cubre; i++) diario[i]!.incierta = true;
            inciertos.push({ snapshot: data, cubre });
          }
          // Con la recarga de un conflicto todavía debida, el aviso que vale es el suyo: lo que hay en
          // pantalla no «sigue intacto», va a descartarse cuando esa recarga llegue.
          set({ storageError: convergenciaPendiente ? "conflict" : "network" });
        }
      }
    } finally {
      saveInFlight = false;
    }
  };

  // La vuelta del drenador en curso, para quien necesite esperar a que la cola se vacíe (BG-067).
  let drainPromise: Promise<void> | null = null;
  const kickDrain = () => {
    // Sin repositorio no hay nada que drenar: `drainSaves` volvería sin consumir `pendingSave`, y el
    // reinicio de abajo giraría sin fin.
    if (drainPromise || !repo) return;
    drainPromise = drainSaves().finally(() => {
      drainPromise = null;
      // Un snapshot que llegó mientras la vuelta terminaba no puede quedar varado.
      if (pendingSave && !saveInFlight) { kickDrain(); return; }
      // La puesta al día que la reconexión pidió con un guardado en vuelo corre ahora, ya sin él.
      if (puestaAlDiaPendiente && !saveInFlight) {
        puestaAlDiaPendiente = false;
        void get().resync(true); // por la misma puerta que la reconexión: mira lo debido antes de recargar
      }
    });
  };
  /**
   * Guarda un cambio del usuario (FR-3601): el snapshot va a la cola, como siempre, y la intención al
   * diario, para poder repetirla si el servidor rechaza el guardado por revisión vieja.
   */
  const commit = (data: LedgerState, intent: Intent) => {
    diario.push(intent);
    pendingSave = data;
    kickDrain();
  };
  /** Vuelve a enviar lo que hay en pantalla, sin un cambio nuevo: no añade nada al diario. */
  const reenviar = () => {
    pendingSave = get().data;
    kickDrain();
  };
  /**
   * Espera a que no quede ningún guardado en vuelo ni pendiente (BG-067). Las escrituras que no son
   * el snapshot —declarar la apertura, cambiar de modo— salen con la revisión conocida; si salieran
   * mientras el snapshot viaja, una de las dos recibía un 409 de la otra: la declaración se reintentaba
   * a ciegas, o el guardado de la celda recién tecleada se descartaba con un falso «otro dispositivo».
   */
  const waitSaves = async () => {
    while (drainPromise) await drainPromise;
  };
  /**
   * BG-067 (revisión adversarial): las escrituras que no son el snapshot —apertura, modo, cierre— se
   * hacen con la cola RETENIDA, de principio a fin, incluida la recarga que las sigue. Esperar la cola
   * solo antes no bastaba: un guardado que salía DURANTE la escritura chocaba con ella (el falso «otro
   * dispositivo» seguía), y uno que salía durante la recarga de un conflicto llevaba la revisión nueva
   * sobre datos viejos y borraba en el servidor lo del otro dispositivo. Lo que se teclee mientras
   * tanto espera y sale después, con la revisión buena; si hubo conflicto, la recarga lo descarta
   * avisando. Las escrituras exclusivas se encadenan entre sí.
   */
  /*
   * BG-096 — `guardarAntes`: la escritura va a fijar cifras en el servidor (cerrar el mes) o a recargar
   * el libro entero (cambiar el modo de periodo). Si un guardado anterior falló por red, la edición que
   * llevaba está en pantalla pero no en el servidor: el cierre congelaba cifras sin ella y la recarga la
   * borraba, con su aviso, sin decir nada. Antes de seguir se reintenta UNA vez; `fn` recibe si quedó
   * guardado todo, para negarse y decirlo si no.
   */
  let exclusiveChain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: (todoGuardado: boolean) => Promise<T>, guardarAntes = false): Promise<T> => {
    const run = exclusiveChain.then(async () => {
      // Lo que se descarte desde aquí (la cola que se espera, el reintento) se dice con el aviso de `fn`.
      if (guardarAntes) avisoDescarte = null;
      await waitSaves();
      if (guardarAntes && sinGuardar && !pendingSave) { reenviar(); await waitSaves(); }
      const todoGuardado = !sinGuardar;
      saveInFlight = true; // `drainSaves` no arranca mientras esté puesto
      try {
        return await fn(todoGuardado);
      } finally {
        saveInFlight = false;
        if (pendingSave) kickDrain();
        // Una puesta al día de reconexión que llegó con la cola retenida no se pierde: corre ahora.
        else if (puestaAlDiaPendiente) { puestaAlDiaPendiente = false; void get().resync(true); }
      }
    });
    exclusiveChain = run.catch(() => undefined);
    return run;
  };
  // FR-3601 — piezas con las que cada acción describe su intención. `aplicar` recibe el estado sobre
  // el que hay que volver a hacer el cambio y recalcula a partir de él periodos, calendario y reglas;
  // solo los argumentos del usuario, la fecha y el horizonte se capturan como valor.
  const periodosDe = (base: LedgerState, horizon: Horizon): PeriodKey[] => periodsFor(base, horizon, nowFor(base));
  const NO_ESTA = { inaplicable: "ausente" as const };
  const NO_REGLA = { inaplicable: "regla" as const };
  const NO_CERRADO = { inaplicable: "cerrado" as const };
  const intencion = (etiqueta: string, toca: PeriodKey[], cinta: string[], aplicar: Intent["aplicar"]): Intent =>
    ({ etiqueta, aplicar, cinta, toca, incierta: false });

  // Anti doble-tap: firma + timestamp del último guardado (no persistido; vive en la sesión).
  let lastSig: string | null = null;
  let lastAt = 0;

  // Undo de UN nivel para retiros de reserva (ADR-07): el retiro que se hizo + el estado que produjo
  // la operación. Si `data` ya no es ESE objeto (cualquier mutación posterior), el undo se descarta
  // solo — la igualdad de referencia es la ventana de validez.
  //
  // BG-080 (b): se guarda el MOVIMIENTO, no una foto del estado anterior. Deshacer restauraba esa
  // foto entera, y si otro dispositivo había escrito dentro de los seis segundos —el sync en vivo
  // recarga y la ventana se re-apunta a lo cargado (BG-011)— el deshacer borraba esa escritura, aquí
  // y en el servidor. Ahora deshacer quita solo el retiro, sobre el estado que haya.
  let reserveUndo: { movementId: string; afterData: LedgerState } | null = null;

  // BG-080 (e): un aviso se identifica por su turno, no por su texto. Con el texto, dos retiros
  // iguales a cinco segundos hacían que el temporizador del primero quitara el aviso del segundo, y
  // con él su «Deshacer».
  let toastSeq = 0;
  const pushToast = (msg: string, undo: boolean, ms: number) => {
    const turno = ++toastSeq;
    set({ toast: msg, toastUndo: undo });
    setTimeout(() => {
      if (toastSeq === turno) set({ toast: null, toastUndo: false });
    }, ms);
  };

  return {
    data: buildSeed(OWNER, seedPeriod()),
    hydrated: false,
    // ux-consistency FR-312: arrancar en el MES EN CURSO (según el reloj), no en un año/mes fijo.
    // Supersede el default 'Año' de FR-106; el usuario cambia el filtro Mes/Año libremente.
    period: { mode: "month", month: seedPeriod() },
    horizon: DEFAULT_HORIZON,
    activePeriods: () => periodsFor(get().data, get().horizon, nowFor(get().data)),
    visiblePeriods: () => {
      const all = periodsFor(get().data, get().horizon, nowFor(get().data));
      const f = get().period;
      return f.mode === "year" ? visiblesFor(all, f.year) : all;
    },
    /**
     * Cierra el mes cerrable (FR-2002). La AUTORIDAD es el servidor: aquí solo se pide y se
     * refleja lo que él decida. Tras un cierre se re-hidrata para que el estado local traiga la
     * frontera nueva y su revisión.
     *
     * @aitri-trace FR-ID: FR-2002, US-ID: US-2002, AC-ID: AC-2005, TC-ID: TC-CDM-093h
     */
    closeMonth: async () => {
      // FR-3604: el mes que el usuario confirmó —el que rotulaba el botón— y la frontera de entonces,
      // tomados EN EL CLIC: dentro de `exclusive` ya pudo correr la reaplicación de un guardado en
      // vuelo y el estado ser otro. El servidor decide qué mes cierra con solo la revisión: pedirlo a
      // ciegas cerraría el mes SIGUIENTE si otra sesión ya cerró este. Se pide —la primera vez y en
      // cada reintento— solo si el mes por cerrar sigue siendo el mismo y la frontera no se movió.
      const h = get().horizon;
      const cerrable = (d: LedgerState) => nextClosable(d, nowFor(d), periodsFor(d, h, nowFor(d)));
      const objetivo = cerrable(get().data);
      const frontera = closureFor(get().data).closedThrough;
      return exclusive(async (todoGuardado) => {
      if (!repo) return;
      // BG-096: cerrar sin la edición que no se pudo guardar congelaría el mes sin ella.
      if (!todoGuardado) { get().showToast(NO_CERRO_SIN_GUARDAR); return; }
      /** true si ya no toca cerrar lo que se confirmó; deja dicho por qué. */
      const cambioElObjetivo = (): boolean => {
        const ahora = get().data;
        if (cerrable(ahora) === objetivo && closureFor(ahora).closedThrough === frontera) return false;
        // BG-100: lo cerró ESTA página, con una confirmación anterior (un segundo «Cerrar» desde otra
        // pantalla de Cierre mientras el primero viajaba). No hay nada que contar: el aviso del cierre
        // ya está en pantalla y taparlo con «ya estaba cerrado» lo convertiría en un error que no hubo.
        if (objetivo !== null && objetivo === cerradoAqui && isClosed(ahora.closure, objetivo)) return true;
        get().showToast(trasDescarte(
          objetivo !== null && isClosed(ahora.closure, objetivo)
            ? `${cycleLabel(calendarFor(ahora), objetivo)} ya estaba cerrado.`
            : CONFLICTO
        ));
        return true;
      };
      // El aviso de lo que se descartó se limpia al ENTRAR en `exclusive` (ver `guardarAntes`), no aquí:
      // lo que el reintento del guardado acaba de descartar tiene que verse junto al aviso del cierre.
      if (objetivo !== null && cambioElObjetivo()) return;
      let res = await repo.closure("close");
      for (let n = 0; !res.ok && res.reason === "revision_conflict" && n < MAX_REAPLICACIONES; n++) {
        if (!(await alDiaTrasConflicto())) return;
        if (objetivo === null || cambioElObjetivo()) {
          if (objetivo === null) get().showToast(trasDescarte(CONFLICTO));
          return;
        }
        res = await repo.closure("close");
      }
      if (!res.ok && res.reason === "unauthorized") { onSessionExpired(); return; } // BG-073
      if (res.ok) {
        set({ data: { ...get().data, closure: res.closure } });
        cerradoAqui = res.closure.closedThrough;
        // El aviso nombra el periodo que el SERVIDOR cerró (decisión del usuario, 8-oct-2026): con el
        // cierre también en el teléfono, «Mes cerrado.» a secas no decía cuál.
        const cerrado = res.closure.closedThrough;
        get().showToast(trasDescarte(cerrado ? `${cycleLabel(calendarFor(get().data), cerrado)} cerrado.` : "Mes cerrado."));
        return;
      }
      if (res.reason === "revision_conflict") {
        await convergerTrasConflicto();
        return;
      }
      // FR-2512: el cierre se rechazó porque hay celdas descuadradas que ESTA pestaña no conocía —
      // si las conociera, el botón ni siquiera se habría podido pulsar. Hay que RESINCRONIZAR, igual
      // que con un conflicto de revisión y por el mismo motivo: sin traerse el estado real, el
      // control seguiría ofreciendo cerrar un mes que el servidor no va a cerrar nunca, y el usuario
      // repetiría el clic sin entender nada. Tras el resync, `blockedBy` se recalcula solo y el botón
      // queda deshabilitado con las celdas nombradas (TC-DDC-217f).
      if (res.reason === "unbalanced_cells") {
        await doResync();
        get().showToast("No se pudo cerrar: hay celdas que no cuadran con sus movimientos.");
        return;
      }
      get().showToast(
        res.reason === "not_closable"
          ? "No hay ningún mes por cerrar."
          : "No se pudo cerrar el mes."
      );
      }, true);
    },

    /**
     * Reabre el último mes cerrado (FR-2005). Los dos rechazos posibles se explican distinto
     * porque piden acciones distintas: «ya hay uno reabierto» tiene salida (ciérralo primero) y
     * «no hay nada cerrado» no la tiene.
     *
     * @aitri-trace FR-ID: FR-2005, US-ID: US-2005, AC-ID: AC-2015, TC-ID: TC-CDM-093h
     */
    reopenMonth: async () => {
      // FR-3604: igual que el cierre — el mes por reabrir se toma en el clic y se pide solo si sigue siendo ese.
      const objetivo = nextReopenable(get().data.closure);
      const frontera = closureFor(get().data).closedThrough;
      return exclusive(async () => {
      if (!repo) return;
      const cambioElObjetivo = (): boolean => {
        const ahora = get().data;
        if (nextReopenable(ahora.closure) === objetivo && closureFor(ahora).closedThrough === frontera) return false;
        get().showToast(trasDescarte(
          objetivo !== null && !isClosed(ahora.closure, objetivo)
            ? `${cycleLabel(calendarFor(ahora), objetivo)} ya estaba abierto.`
            : CONFLICTO
        ));
        return true;
      };
      avisoDescarte = null;
      if (objetivo !== null && cambioElObjetivo()) return;
      let res = await repo.closure("reopen");
      for (let n = 0; !res.ok && res.reason === "revision_conflict" && n < MAX_REAPLICACIONES; n++) {
        if (!(await alDiaTrasConflicto())) return;
        if (objetivo === null || cambioElObjetivo()) {
          if (objetivo === null) get().showToast(trasDescarte(CONFLICTO));
          return;
        }
        res = await repo.closure("reopen");
      }
      if (!res.ok && res.reason === "unauthorized") { onSessionExpired(); return; } // BG-073
      if (res.ok) {
        set({ data: { ...get().data, closure: res.closure } });
        cerradoAqui = null; // BG-100: lo que esta página cerró ya no está cerrado
        const reabierto = res.closure.reopened;
        get().showToast(
          reabierto
            ? `${cycleLabel(calendarFor(get().data), reabierto)} reabierto: ya puedes corregirlo.`
            : "Mes reabierto: ya puedes corregirlo."
        );
        return;
      }
      if (res.reason === "revision_conflict") {
        await convergerTrasConflicto();
        return;
      }
      get().showToast(
        res.reason === "already_reopened"
          ? "Ya tienes un mes reabierto: ciérralo antes de reabrir otro."
          : "No hay ningún mes cerrado que reabrir."
      );
      });
    },

    setHorizon: (h) => {
      const next = normalizeHorizon(h);
      if (next === get().horizon) return;
      set({ horizon: next });
      // La preferencia vive en la CUENTA, no en el navegador (ADR-06): viaja entre dispositivos y
      // no toca el snapshot del ledger, así que no sube `revision` (FR-1907).
      void fetch("/api/v1/preferences/horizon", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ horizon: next }),
      }).catch(() => { /* una preferencia que no se pudo guardar no rompe la sesión */ });
    },
    /**
     * @aitri-trace FR-ID: FR-2202, US-ID: US-2202, AC-ID: AC-2204, TC-ID: TC-MSI-021h, TC-MSI-024f
     */
    previewPeriodMode: async (target) => exclusive(async () => {
      if (!repo) return { ok: false as const, code: "network" };
      const res = await repo.previewCycles(target);
      // BG-073: una sesión muerta vuelve al login, como en el guardado; no se queda en «inténtalo de nuevo».
      if (!res.ok && res.code === "unauthorized") onSessionExpired();
      // BG-067: tras un 409 se converge, como tras cualquier conflicto. El aviso lo pone el formulario.
      if (!res.ok && res.code === "revision_conflict") await convergerTrasConflicto(false);
      return res;
    }),
    applyPeriodMode: async (target) => exclusive(async (todoGuardado) => {
      if (!repo) return { ok: false as const, code: "network" };
      // BG-096: la recarga que sigue al cambio borraría la edición que no se pudo guardar.
      if (!todoGuardado) return { ok: false as const, code: "unsaved_changes" };
      const res = await repo.applyCycles(target);
      if (!res.ok) {
        if (res.code === "unauthorized") { onSessionExpired(); return res; } // BG-073
        if (res.code === "network") set({ storageError: "network" });
        if (res.code === "revision_conflict") await convergerTrasConflicto(); // BG-067: ver previewPeriodMode
        return res;
      }
      // El estado reubicado se recarga de la fuente de verdad: el servidor lo escribió en una
      // transacción y devolver el snapshot entero sería duplicar el camino de `resync`.
      // Si la recarga no llega, se avisa: la pantalla seguiría en el modo anterior sin decirlo.
      if (!(await doResync())) {
        set({ storageError: "network" });
        return { ok: true as const };
      }
      // BG-066: el calendario cambió; el filtro pasa al periodo en curso del calendario nuevo.
      set({ storageError: null, period: { mode: "month", month: nowFor(get().data) } });
      return { ok: true as const };
    }, true),
    setStart: async (startMonth, openingBalance, opts) => exclusive(async () => {
      if (!repo) return { ok: false as const, reason: "no_repo" };
      // La declaración AUTOMÁTICA de la tarjeta de arranque solo vale si nadie declaró antes. Se mira
      // aquí, con la cola ya vaciada: un guardado que recibió 409 puede haber traído mientras tanto la
      // apertura que otro dispositivo acaba de declarar, y «este mes, saldo 0» la pisaría.
      if (opts?.soloSiNoDeclarada) {
        const d = get().data;
        if (d.startMonth || d.openingBalance != null) return { ok: false as const, reason: "ya_declarada" };
      }
      const res = await repo.saveStart(startMonth, openingBalance);
      if (!res.ok) {
        if (res.reason === "unauthorized") { onSessionExpired(); return res; } // BG-073
        // El estado NO se toca: un rechazo por regla o un fallo de red no puede dejar la interfaz
        // afirmando una declaración que no llegó a existir (riesgo R5 del TRD).
        if (res.reason === "network") set({ storageError: "network" });
        // BG-067: con la cola retenida, un 409 solo puede venir de otro dispositivo. Se converge y se
        // avisa. Quien reintenta (la tarjeta de arranque) debe mirar antes si ya hay apertura.
        if (res.reason === "revision_conflict") {
          const r = await convergerTrasConflicto();
          // Sin ledger en el servidor no hubo ningún otro dispositivo: es la siembra que no había
          // llegado, y ya va en camino. Quien llama lo trata como un fallo corriente y reintenta.
          if (r === "vacio") return { ok: false as const, reason: "ledger_sin_crear" };
          return { ...res, recargado: r };
        }
        return res;
      }
      set((st) => ({
        data: { ...st.data, startMonth: res.startMonth as PeriodKey, openingBalance: res.openingBalance },
        storageError: null,
      }));
      return { ok: true as const };
    }),
    toast: null,
    toastUndo: false,
    storageError: null,
    sessionExpired: false,
    loadFailed: false,
    clearForLogout: () => forget(),
    prepararSalida: async (topeMs = 5000) => {
      if (!repo) return true;
      let reloj: ReturnType<typeof setTimeout> | undefined;
      const tope = new Promise<void>((r) => { reloj = setTimeout(r, topeMs); });
      const vaciar = (async () => {
        await exclusiveChain; // un cierre o un cambio de modo en curso termina primero
        await waitSaves();
        if (sinGuardar && !pendingSave) { reenviar(); await waitSaves(); }
      })();
      try {
        await Promise.race([vaciar, tope]);
      } finally {
        clearTimeout(reloj);
      }
      return !sinGuardar && !pendingSave && !saveInFlight;
    },
    clearSessionExpired: () => {
      if (repo) repo.unauthorized = false;
      set({ sessionExpired: false, storageError: null });
    },
    showToast: (msg) => {
      // Tras una sesión muerta no se avisa nada: la pantalla es la de acceso (revisión de BG-073).
      if (get().sessionExpired) return;
      pushToast(msg, false, 2000);
    },

    applyReserveEdit: (leafId, month, plane, newAmount) => {
      const h = get().horizon;
      const cinta: string[] = [];
      const calc = (base: LedgerState) => applyReserveCellEdit(base, { leafId, period: month, plane, newAmount }, periodosDe(base, h));
      const result = withUidTape(cinta, () => calc(get().data));
      if ("rejected" in result || result.noop) return result;
      reserveUndo = null; // editar celdas descarta la ventana de undo del último retiro
      set({ data: result.state });
      commit(result.state, intencion("applyReserveEdit", [month], cinta, (base) => {
        if (!findNode(base.nodes, leafId)) return NO_ESTA;
        const r = calc(base);
        if ("rejected" in r) return NO_REGLA;
        return r.noop ? base : r.state;
      }));
      return result;
    },

    applyReserveWithdrawal: (from, month, amount, note) => {
      const prev = get().data;
      // BG-080 (a): un mes cerrado no admite retiros. La celda ya no ofrece el formulario; esto es la
      // misma regla en la puerta de las acciones de la grilla (FR-2003). El registro móvil entra por
      // `addMovement`, que no tiene esta guarda: ahí sigue mandando el rechazo del servidor (BL-083).
      if (isClosed(prev.closure, month)) return { rejected: "invalid_target" as const };
      // FR-1802 — el retiro nace CON fecha: la lista de operaciones la muestra y la edición la
      // conserva. Antes los retiros de la grilla nacían sin ella (solo el Registrar móvil la pasaba).
      // BG-051: la fecha es la que la celda propone —hoy en hora LOCAL si cae en la columna, si no
      // su último día a mediodía—, igual que el ajuste de `setLeafAmount`. Con `toISOString()` salía
      // el momento presente en UTC, fuera del periodo de la columna, y el servidor rechazaba el
      // snapshot entero con `period_mismatch`.
      const date = proposedDate(calendarFor(prev), month, new Date());
      const h = get().horizon;
      const cinta: string[] = [];
      // La fecha propuesta vale mientras caiga en la columna; si el calendario del estado de destino es
      // otro (la otra sesión cambió de modo de periodo), se vuelve a proponer con ese calendario.
      const ahora = new Date();
      const fechaEn = (base: LedgerState) => (isDateInPeriod(calendarFor(base), month, date) ? date : proposedDate(calendarFor(base), month, ahora));
      const calc = (base: LedgerState) =>
        applyReserveOp(base, { from, to: AVAILABLE_ID, period: month, amount, date: fechaEn(base), ...(note !== undefined ? { note } : {}) }, periodosDe(base, h));
      const result = withUidTape(cinta, () => calc(prev));
      if ("rejected" in result) return result;
      // Retiro: red mínima para un gesto rápido — toast 6s con Deshacer (un nivel).
      reserveUndo = { movementId: result.movement.id, afterData: result.state };
      set({ data: result.state });
      commit(result.state, intencion("applyReserveWithdrawal", [month], cinta, (base) => {
        if (!findNode(base.nodes, from)) return NO_ESTA;
        const r = calc(base);
        return "rejected" in r ? NO_REGLA : r.state;
      }));
      pushToast(retiroToast(prev, result.movement.target, result.movement.amount), true, 6000);
      return result;
    },

    undoLastReserveOp: () => {
      // Solo si NADA mutó después del retiro: la referencia del estado vigente debe ser la que la
      // operación produjo (ADR-07: un nivel, en memoria).
      if (!reserveUndo || get().data !== reserveUndo.afterData) {
        reserveUndo = null;
        return;
      }
      const { movementId } = reserveUndo;
      reserveUndo = null;
      const actual = get().data;
      const retiro = actual.movements.find((m) => m.id === movementId);
      // El mes se cerró entre el retiro y el deshacer (otro dispositivo): ya no se toca (FR-2003).
      if (retiro && isClosed(actual.closure, retiro.period)) {
        get().showToast("Ese mes ya está cerrado: el retiro no se puede deshacer.");
        return;
      }
      const h = get().horizon;
      const calc = (base: LedgerState) => removeReserveOp(base, movementId, periodosDe(base, h));
      const result = calc(actual);
      if ("rejected" in result) {
        // Quitar el retiro rompería una regla: es lo que pasa cuando el retiro cubría un gasto —sin
        // él, el mes queda con gastos sin respaldo—. Se dice el motivo real, con el texto de la regla.
        const v = result.rejected;
        get().showToast(
          retiro && typeof v !== "string" && !v.ok
            ? `No se puede deshacer el retiro. ${blockMessage(actual, v, { editedMonth: retiro.period })}`
            : "No se puede deshacer el retiro."
        );
        return;
      }
      toastSeq += 1; // el temporizador del aviso que se cierra ya no tiene nada que quitar
      set({ ...(result.state !== actual ? { data: result.state } : {}), toast: null, toastUndo: false });
      if (result.state !== actual) {
        commit(result.state, intencion("undoLastReserveOp", retiro ? [retiro.period] : [], [], (base) => {
          if (!base.movements.some((m) => m.id === movementId)) return base; // ya no está: es lo que se quería
          const r = calc(base);
          return "rejected" in r ? NO_REGLA : r.state;
        }));
      }
    },

    removeReserveWithdrawal: (movementId) => {
      const prev = get().data;
      const h = get().horizon;
      const calc = (base: LedgerState) => removeReserveOp(base, movementId, periodosDe(base, h));
      const result = calc(prev);
      if ("rejected" in result) return { ok: false, rejected: result.rejected };
      if (result.state === prev) return { ok: true }; // no era una operación eliminable: no-op
      const quitada = prev.movements.find((m) => m.id === movementId);
      reserveUndo = null;
      set({ data: result.state });
      commit(result.state, intencion("removeReserveWithdrawal", quitada ? [quitada.period] : [], [], (base) => {
        if (!base.movements.some((m) => m.id === movementId)) return base; // ya no está: es lo que se quería
        const r = calc(base);
        return "rejected" in r ? NO_REGLA : r.state;
      }));
      return { ok: true };
    },

    editReserveOp: (movementId, amount) => {
      const prev = get().data;
      const editada = prev.movements.find((m) => m.id === movementId);
      if (editada && isClosed(prev.closure, editada.period)) return { ok: false, rejected: "invalid_target" as const }; // BG-080 (a)
      const h = get().horizon;
      const calc = (base: LedgerState) => editReserveOp(base, movementId, amount, periodosDe(base, h));
      const result = calc(prev);
      if ("rejected" in result) return { ok: false, rejected: result.rejected };
      if (result.state === prev) return { ok: true }; // mismo monto: no-op
      reserveUndo = null;
      set({ data: result.state });
      commit(result.state, intencion("editReserveOp", editada ? [editada.period] : [], [], (base) => {
        if (!base.movements.some((m) => m.id === movementId)) return NO_ESTA;
        const r = calc(base);
        return "rejected" in r ? NO_REGLA : r.state;
      }));
      return { ok: true };
    },

    // Sin toast con Deshacer, a diferencia del retiro real: el plan no es un gesto irreversible y la
    // corrección vive en la lista del mismo formulario (FR-3003), como las ediciones de celda del plan.
    //
    // @aitri-trace FR-ID: FR-3002, US-ID: US-3002, AC-ID: AC-3005, TC-ID: TC-SDB-019h
    planWithdrawal: (from, month, amount, note) => {
      const prev = get().data;
      const h = get().horizon;
      const day = todayISO();
      const cinta: string[] = [];
      const calc = (base: LedgerState) => planRetiro(base, { leafId: from, period: month, amount, note, day }, periodosDe(base, h));
      const result = withUidTape(cinta, () => calc(prev));
      if ("rejected" in result) return { ok: false, rejected: result.rejected };
      reserveUndo = null;
      set({ data: result.state });
      commit(result.state, {
        ...intencion("planWithdrawal", [month], cinta, (base) => {
          if (!findNode(base.nodes, from)) return NO_ESTA;
          const r = calc(base);
          return "rejected" in r ? NO_REGLA : r.state;
        }),
        aditiva: true, // el plan SUMA al que hubiera, y sin nota no deja id
      });
      return { ok: true };
    },

    // @aitri-trace FR-ID: FR-3003, US-ID: US-3003, AC-ID: AC-3009, TC-ID: TC-SDB-036h, TC-SDB-037f
    editPlannedWithdrawal: (leafId, month, amount) => {
      const prev = get().data;
      const h = get().horizon;
      const cinta: string[] = [];
      const calc = (base: LedgerState) => editPlannedRetiro(base, leafId, month, amount, periodosDe(base, h));
      const result = withUidTape(cinta, () => calc(prev));
      if ("rejected" in result) return { ok: false, rejected: result.rejected };
      if (result.state === prev) return { ok: true }; // mismo monto: no-op
      reserveUndo = null;
      set({ data: result.state });
      commit(result.state, intencion("editPlannedWithdrawal", [month], cinta, (base) => {
        if (!findNode(base.nodes, leafId)) return NO_ESTA;
        const r = calc(base);
        return "rejected" in r ? NO_REGLA : r.state;
      }));
      return { ok: true };
    },

    // fecha-de-comentario (FR-2601): el día es el LOCAL del navegador en el momento del Enter; el
    // servidor corre en UTC y de noche daría el día siguiente (ADR-02 del TRD).
    //
    // @aitri-trace FR-ID: FR-2601, US-ID: US-2601, AC-ID: AC-2601a, TC-ID: TC-FDC-001h, TC-FDC-002e
    addCellNote: (leafId, month, text, plane = "actual") => {
      const h = get().horizon;
      const day = todayISO();
      const cinta: string[] = [];
      const calc = (base: LedgerState) => addCellNote(base, leafId, month, text, periodosDe(base, h), day, plane);
      const result = withUidTape(cinta, () => calc(get().data));
      if ("rejected" in result) return false;
      set({ data: result.state });
      // Un comentario no es una cifra: el cierre del mes no lo impide (`toca` vacío).
      commit(result.state, intencion("addCellNote", [], cinta, (base) => {
        if (!findNode(base.nodes, leafId)) return NO_ESTA;
        const r = calc(base);
        return "rejected" in r ? NO_REGLA : r.state;
      }));
      return true;
    },

    hydrate: async () => {
      if (!repo) {
        set({ hydrated: true });
        return;
      }
      // Entrar de nuevo cierra el episodio anterior: sin esto, el gate seguiría en el login tras
      // un re-login válido.
      repo.unauthorized = false;
      // BG-059: un reintento vuelve a «cargando» mientras espera; si falla otra vez, vuelve el error.
      set({ sessionExpired: false, loadFailed: false });
      // Split de almacenamiento (FR-509, completado por FR-1104): localStorage NUNCA guarda datos
      // financieros. La limpieza es INCONDICIONAL (ADR-05): un navegador con restos del modo
      // retirado queda limpio al primer arranque, que es lo único que garantiza "cero claves
      // ledger.* tras cualquier flujo" tras descartar la ruta de importación. Es quirúrgica: toca
      // el espacio ledger.* y jamás las preferencias del dispositivo (theme, ancho de columna).
      //
      // @aitri-trace FR-ID: FR-1104, US-ID: US-1104, AC-ID: AC-1104a, TC-ID: TC-SFU-104f
      if (typeof window !== "undefined") {
        try {
          window.localStorage.removeItem(STORAGE_KEYS.nodes);
          window.localStorage.removeItem(STORAGE_KEYS.budget);
        } catch {
          // localStorage indisponible: los datos financieros no dependen de él (TC-SFU-104e).
        }
      }
      let loaded: LedgerState | null = null;
      let revision = 0;
      const antes = get().data;
      const yaHidratado = get().hydrated;
      try {
        // El dueño lo resuelve el servidor desde la sesión. Se lee SIN adoptar la revisión (BG-052):
        // se adopta más abajo, solo si lo cargado va a quedar en pantalla.
        const snap = await repo.fetchSnapshot();
        loaded = snap.state;
        revision = snap.revision;
      } catch {
        // Servidor inalcanzable / no autenticado: no se cae a datos locales (no existen). Un 401
        // es concluyente —la sesión no sirve— y devuelve al login; el resto marca hidratado para
        // no bloquear el render, que es lo que el gate necesita para pintar el error de conexión.
        if (repo.unauthorized) onSessionExpired();
        // BG-059: en la PRIMERA carga no hay datos que mostrar; el gate pinta el error con
        // «Reintentar». Antes se marcaba hidratado y el shell pintaba la semilla vacía sin avisar.
        else if (!yaHidratado) set({ loadFailed: true });
        else set({ hydrated: true });
        return;
      }
      // BG-012: `null` tiene DOS causas y solo una autoriza a sembrar. Un 204 es "usuario nuevo".
      // Un cuerpo que no cumple el contrato es "no sé qué hay en el servidor": sembrar ahí
      // ESCRIBIRÍA la semilla encima de datos reales — el fallo de un bug del servidor se
      // convertiría en pérdida de datos del usuario. Se marca el aviso y no se persiste nada.
      if (!loaded && repo.malformed) {
        set({ hydrated: true, storageError: "malformed" });
        return;
      }
      // BG-052: una RE-hidratación con escrituras locales en curso traería un estado anterior a lo
      // que hay en pantalla; se descarta igual que en `doResync`. La primera hidratación no entra
      // aquí: antes de ella no hay nada que el usuario haya podido editar.
      // Y con una edición que no llegó a guardarse: lo cargado no la tiene (ver `sinGuardar`).
      if (yaHidratado && (get().data !== antes || saveInFlight || pendingSave || sinGuardar)) {
        if (sinGuardar && !saveInFlight && !pendingSave) reenviar();
        return;
      }
      // Y nunca hacia atrás: la respuesta de una re-hidratación que viajó mientras un guardado llegaba
      // trae un estado anterior al que este cliente ya tiene confirmado (BG-088, revisión adversarial).
      if (yaHidratado && loaded && revision < repo.currentRevision) return;
      repo.adopt(loaded ? revision : 0);
      baseRechazada = false; // base nueva: toda adopción de revisión la baja
      alCargar(loaded ? revision : 0);
      // BG-010: `nextSeq()` solo era monotónico dentro del proceso, así que la primera escritura de
      // esta sesión reutilizaba `createdAt` bajos y se colaba delante de las anteriores en el orden
      // de `GET /api/v1/movements`. El suelo se siembra ANTES de la primera mutación posible.
      if (loaded) seedSeqFrom(loaded);
      // Usuario nuevo (204 → null): el CLIENTE siembra con buildSeed y persiste (FR-513).
      const data = loaded ?? buildSeed(OWNER, seedPeriod());
      if (!loaded) await repo.save(OWNER, data);
      // BG-066: el filtro arranca en el periodo EN CURSO según el calendario cargado. Al crearse el
      // store se inicializa con el mes calendario (aún no hay datos), y con ciclos activos ese mes
      // nombra el ciclo que ya terminó: un ciclo se llama por el mes en que termina.
      // Solo en la PRIMERA hidratación: navegar entre páginas (volver de Configuración) re-hidrata, y
      // reiniciar ahí el filtro borraba el que el usuario había elegido (TC-MSI-033e). Un calendario
      // que cambie después lo recoge `doResync`.
      set({ data, hydrated: true, loadFailed: false, ...(yaHidratado ? {} : { period: { mode: "month" as const, month: nowFor(data) } }) });
      // El horizonte vive en la cuenta (FR-1907/ADR-06). Se lee DESPUÉS de pintar: es una
      // preferencia, no un dato del ledger, así que no debe retrasar la primera pintura — y si la
      // lectura falla, la app se queda con el defecto de 24 en vez de romperse.
      void fetch("/api/v1/preferences/horizon")
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (j && typeof j.horizon === "number") set({ horizon: normalizeHorizon(j.horizon) }); })
        .catch(() => { /* preferencia ilegible: se queda el defecto */ });
      // FR-3605: el saludo del canal en vivo pudo llegar mientras esta carga viajaba (arrancan
      // juntos). Si dijo una revisión posterior a la que se acaba de cargar, la página nació atrasada.
      if (mayorRevisionVista > repo.currentRevision) void get().resync();
    },

    revisionVista: (revision) => {
      if (!Number.isFinite(revision)) return;
      if (revision > mayorRevisionVista) mayorRevisionVista = revision;
      // Antes de la primera carga no hay con qué comparar: `hydrate()` compara al terminar.
      if (!repo || !get().hydrated) return;
      if (revision > repo.currentRevision) void get().resync();
    },

    /** Re-carga desde la fuente de verdad (sync en vivo / resolución de conflicto). */
    resync: async (porReconexion = false) => {
      // BL-010: con un save en vuelo (o pendiente), lo que cargaríamos es ANTERIOR a lo que este
      // cliente ya tiene en pantalla — el resync machacaba el estado local (p. ej. borraba el nodo
      // recién creado en demote-node). El evento SSE que se salta aquí es inofensivo: si era
      // nuestro propio eco no aportaba nada, y si era una escritura ajena el PUT en vuelo va a
      // recibir 409 y el drenador converge y avisa.
      //
      // La puesta al día de una RECONEXIÓN no es un eco: lo publicado durante el corte no vuelve a
      // llegar, así que si se salta aquí se debe, y corre cuando la cola quede libre.
      if (saveInFlight || pendingSave) {
        if (porReconexion) puestaAlDiaPendiente = true;
        return;
      }
      // BG-088: quedó debida la recarga de un conflicto. Es la que toca ahora, y avisa al llegar. Con
      // la cola retenida: adopta siempre, así que no puede cruzarse con un guardado ni con otra igual.
      if (convergenciaPendiente) {
        await exclusive(async () => { if (convergenciaPendiente) await convergerTrasConflicto(); });
        return;
      }
      // Hay una edición en pantalla que el servidor no tiene: recargar la borraría. Se reintenta el
      // guardado; si llega, apaga el aviso, y si otro dispositivo escribió antes, el 409 converge
      // avisando, como cualquier conflicto.
      if (sinGuardar) { reenviar(); return; }
      await doResync("si-no-cambio");
    },

    /**
     * @aitri-trace FR-ID: FR-212, US-ID: US-212, AC-ID: AC-216, TC-ID: TC-SUT-242f
     */
    addMovement: (input) => {
      // Anti doble-tap: un guardado idéntico dentro de la ventana no se duplica (FR-212).
      const sig = [input.type, input.catId, input.subId ?? "", input.amount, input.period, input.date ?? "", input.note ?? "", input.from ?? "", input.to ?? ""].join("|");
      const now = Date.now();
      if (lastSig === sig && now - lastAt < DOUBLE_TAP_MS) return false;

      const prev = get().data;
      const h = get().horizon;
      const cinta: string[] = [];
      const calc = (base: LedgerState) => addMovement(base, input, periodosDe(base, h));
      const data = withUidTape(cinta, () => calc(prev));
      if (data === prev) return false; // inválido: no se persiste
      lastSig = sig;
      lastAt = now;
      set({ data });
      commit(data, intencion("addMovement", [input.period], cinta, (base) => {
        if (!findNode(base.nodes, input.catId) || (input.subId && !findNode(base.nodes, input.subId))) return NO_ESTA;
        // Con otro calendario en el estado de destino, la fecha puede haber quedado fuera de su periodo.
        if (input.date && !isDateInPeriod(calendarFor(base), input.period, input.date)) return NO_REGLA;
        const r = calc(base);
        return r === base ? NO_REGLA : r;
      }));
      return true;
    },
    createNode: (input) => {
      const prev = get().data;
      const cinta: string[] = [];
      // Una sola definición para la primera vez y para la reaplicación (FR-3601).
      const calc = (base: LedgerState): LedgerState | typeof NO_REGLA | typeof NO_CERRADO => {
        const r = createNode(base, input);
        if (r === base) return NO_REGLA; // rechazado (forma inválida)
        // BG-095: el primer hijo de una hoja se lleva sus cifras; si alguna es de un mes cerrado, el
        // servidor rechazaría el guardado. No se aplica ni se envía.
        return structureChangeTouchesClosed(base, r) ? NO_CERRADO : r;
      };
      const data = withUidTape(cinta, () => calc(prev));
      if ("inaplicable" in data) {
        if (data === NO_CERRADO) get().showToast(TOCA_CERRADO);
        return null;
      }
      set({ data });
      commit(data, intencion("createNode", [], cinta, (base) =>
        input.parentId !== null && !findNode(base.nodes, input.parentId) ? NO_ESTA : calc(base)));
      return data.nodes[data.nodes.length - 1]?.id ?? null;
    },
    renameNode: (id, name) => {
      const data = renameNode(get().data, id, name);
      set({ data });
      commit(data, intencion("renameNode", [], [], (base) => (findNode(base.nodes, id) ? renameNode(base, id, name) : NO_ESTA)));
    },
    setNodeIcon: (id, icon) => {
      const data = setNodeIcon(get().data, id, icon);
      set({ data });
      commit(data, intencion("setNodeIcon", [], [], (base) => (findNode(base.nodes, id) ? setNodeIcon(base, id, icon) : NO_ESTA)));
    },
    deleteNode: (id) => {
      const prev = get().data;
      const h = get().horizon;
      const calc = (base: LedgerState) => {
        const r = deleteNode(base, id, periodosDe(base, h));
        if ("blocked" in r) return r;
        return structureChangeTouchesClosed(base, r.state) ? NO_CERRADO : r; // BG-095
      };
      const res = calc(prev);
      if ("blocked" in res) return res.blocked;
      if ("inaplicable" in res) { get().showToast(TOCA_CERRADO); return "closed_period"; }
      set({ data: res.state });
      commit(res.state, intencion("deleteNode", [], [], (base) => {
        if (!findNode(base.nodes, id)) return base; // la otra sesión ya lo borró: es lo que se quería
        const r = calc(base);
        if ("blocked" in r) return NO_REGLA;
        return "inaplicable" in r ? r : r.state;
      }));
      return "ok";
    },
    moveNode: (id, dest) => {
      const prev = get().data;
      const calc = (base: LedgerState) => {
        const r = moveNode(base, id, dest);
        if ("rejected" in r) return r;
        return structureChangeTouchesClosed(base, r.state) ? NO_CERRADO : r; // BG-095
      };
      const res = calc(prev);
      if ("rejected" in res) return res.rejected;
      if ("inaplicable" in res) { get().showToast(TOCA_CERRADO); return "closed_period"; }
      set({ data: res.state });
      commit(res.state, intencion("moveNode", [], [], (base) => {
        if (!findNode(base.nodes, id)) return NO_ESTA;
        const r = calc(base);
        if ("rejected" in r) return NO_REGLA;
        return "inaplicable" in r ? r : r.state;
      }));
      return "ok";
    },
    /**
     * Añadir un movimiento DESDE el Detalle de una celda (FR-2502).
     *
     * Reutiliza `addMovement` del dominio —la misma vía que «Nuevo movimiento»— derivando el tipo y
     * la categoría de la HOJA que se está editando: la celda ya dice dónde va, así que no hay un
     * segundo formulario que pueda discrepar del primero (NFR-2504).
     *
     * La fecha se valida contra el periodo de la CELDA antes de tocar nada: un movimiento fechado
     * fuera de su ciclo lo rechazaría el servidor con `period_mismatch`, y esperar a ese viaje sería
     * darle al usuario un error tarde y sin contexto.
     *
     * @returns true si se creó y se persistió; false si fue inválido o un doble-tap.
     *
     * @aitri-trace FR-ID: FR-2502, US-ID: US-2502, AC-ID: AC-2502a, TC-ID: TC-DDC-022h, TC-DDC-030e, TC-DDC-048f
     */
    addMovementInCell: ({ leafId, period, amount, note, date }) => {
      const prev = get().data;
      const node = findNode(prev.nodes, leafId);
      if (!node || node.type === "transfer") return false; // los bolsillos no se registran así (NFR-2503)
      if (!isDateInPeriod(calendarFor(prev), period, date)) return false;
      // FR-2502: una nota de más de 280 se RECHAZA, no se recorta. `normalizeNote` (FR-211) sí
      // recorta duro, y esa regla del registro móvil no se toca: la puerta nueva es más estricta
      // que el dominio a propósito, porque aquí el usuario ve el contador y puede corregir.
      if (note != null && note.trim().length > CELL_NOTE_MAX) return false;

      const catId = node.level === "sub" && node.parentId ? node.parentId : leafId;
      const subId = node.level === "sub" ? leafId : null;
      // Anti doble-tap: la MISMA ventana y la misma firma que el registro (FR-212).
      const sig = [node.type, catId, subId ?? "", amount, period, date, note ?? "", "", ""].join("|");
      const now = Date.now();
      if (lastSig === sig && now - lastAt < DOUBLE_TAP_MS) return false;

      const h = get().horizon;
      const cinta: string[] = [];
      // La hoja se vuelve a mirar en el estado de destino: su tipo y su lugar en el árbol pudieron cambiar.
      const calc = (base: LedgerState): LedgerState | typeof NO_ESTA | typeof NO_REGLA => {
        const hoja = findNode(base.nodes, leafId);
        if (!hoja) return NO_ESTA;
        if (hoja.type === "transfer" || !isDateInPeriod(calendarFor(base), period, date)) return NO_REGLA;
        const cat = hoja.level === "sub" && hoja.parentId ? hoja.parentId : leafId;
        const sub = hoja.level === "sub" ? leafId : null;
        const r = addMovement(base, { type: hoja.type, catId: cat, subId: sub, amount, period, date, ...(note !== undefined ? { note } : {}) }, periodosDe(base, h));
        return r === base ? NO_REGLA : r;
      };
      const data = withUidTape(cinta, () => calc(prev));
      if ("inaplicable" in data) return false; // monto inválido: no se persiste
      lastSig = sig;
      lastAt = now;
      set({ data });
      commit(data, intencion("addMovementInCell", [period], cinta, calc));
      return true;
    },
    /**
     * Editar un movimiento desde el Detalle (FR-2505).
     *
     * Corre la MISMA función que el servidor (`editMovement` del dominio), así que lo que el
     * navegador acepta y lo que el PATCH acepta no pueden divergir. El cierre se comprueba ANTES
     * aquí porque el dominio no conoce la frontera: sin esto la escritura saldría optimista y
     * volvería rebotada, y el usuario vería su cambio aparecer y desaparecer.
     *
     * @aitri-trace FR-ID: FR-2505, US-ID: US-2505, AC-ID: AC-2505a, TC-ID: TC-DDC-082h, TC-DDC-093f
     */
    editMovement: (id, patch) => {
      const prev = get().data;
      const mv = prev.movements.find((m) => m.id === id);
      if (!mv) return { ok: false, reason: "not_found" };
      if (isClosed(prev.closure, mv.period)) return { ok: false, reason: "closed" };

      const h = get().horizon;
      const calc = (base: LedgerState) => editMovement(base, id, patch, calendarFor(base), periodosDe(base, h));
      const r = calc(prev);
      if ("rejected" in r) {
        return r.rejected === "negative_cell"
          ? { ok: false, reason: "negative_cell", cells: r.cells }
          : { ok: false, reason: r.rejected };
      }
      set({ data: r.state });
      commit(r.state, intencion("editMovement", [], [], (base) => {
        const actual = base.movements.find((m) => m.id === id);
        if (!actual) return NO_ESTA;
        if (isClosed(base.closure, actual.period)) return NO_CERRADO;
        const x = calc(base);
        if ("rejected" in x) return NO_REGLA;
        // El cambio pudo MOVER el movimiento a otro periodo: tampoco puede caer en uno cerrado.
        const movido = x.state.movements.find((m) => m.id === id);
        return movido && isClosed(base.closure, movido.period) ? NO_CERRADO : x.state;
      }));
      return { ok: true };
    },

    /**
     * Borrar un movimiento desde el Detalle (FR-2506).
     *
     * @aitri-trace FR-ID: FR-2506, US-ID: US-2506, AC-ID: AC-2506a, TC-ID: TC-DDC-112h, TC-DDC-119f
     */
    deleteMovement: (id) => {
      const prev = get().data;
      const mv = prev.movements.find((m) => m.id === id);
      if (!mv) return { ok: false, reason: "not_found" };
      if (isClosed(prev.closure, mv.period)) return { ok: false, reason: "closed" };

      const r = deleteMovement(prev, id);
      if ("rejected" in r) {
        return r.rejected === "negative_cell"
          ? { ok: false, reason: "negative_cell", cells: r.cells }
          : { ok: false, reason: r.rejected };
      }
      set({ data: r.state });
      commit(r.state, intencion("deleteMovement", [], [], (base) => {
        const actual = base.movements.find((m) => m.id === id);
        if (!actual) return base; // la otra sesión ya lo borró: es lo que se quería
        if (isClosed(base.closure, actual.period)) return NO_CERRADO;
        const x = deleteMovement(base, id);
        return "rejected" in x ? NO_REGLA : x.state;
      }));
      return { ok: true };
    },

    setLeafAmount: (leafId, month, kind, value) => {
      const prev = get().data;
      const node = findNode(prev.nodes, leafId);
      // FR-2504: teclear el Ejecutado de una hoja de gasto o ingreso no ASIGNA la cifra — crea un
      // ajuste por la diferencia con lo que suman sus movimientos, y así la celda nunca deja de
      // estar respaldada por el journal. El plano Presupuestado (NFR-2506) y los bolsillos
      // (NFR-2503) siguen exactamente por donde iban.
      if (kind === "actual" && node && node.type !== "transfer") {
        const fecha = proposedDate(calendarFor(prev), month, new Date());
        const h = get().horizon;
        const cinta: string[] = [];
        const ahora = new Date();
        const fechaEn = (base: LedgerState) => (isDateInPeriod(calendarFor(base), month, fecha) ? fecha : proposedDate(calendarFor(base), month, ahora));
        const calc = (base: LedgerState) => adjustCell(base, leafId, month, value, fechaEn(base), periodosDe(base, h));
        const r = withUidTape(cinta, () => calc(prev));
        if ("rejected" in r) return;
        // Confirmar la cifra que la celda ya tiene, cuadrada: no hay nada que escribir. Sin esto, cada
        // «Guardar» o Enter sobre una celda sin tocar mandaba un snapshot idéntico —una revisión más
        // para chocar con otro dispositivo— y mataba la ventana de «Deshacer» dejando su botón a la vista.
        if (r.created === null && (prev.actuals[leafId]?.[month] ?? 0) === (r.state.actuals[leafId]?.[month] ?? 0)) return;
        set({ data: r.state });
        // Teclear el ejecutado FIJA el total de la celda: si la otra sesión registró algo en ella, el
        // ajuste se recalcula contra lo que haya y su movimiento se conserva (FR-3602, «mismo dato»).
        commit(r.state, intencion("setLeafAmount:ajuste", [month], cinta, (base) => {
          if (!findNode(base.nodes, leafId)) return NO_ESTA;
          const x = calc(base);
          return "rejected" in x ? NO_REGLA : x.state;
        }));
        return;
      }
      const h = get().horizon;
      const calc = (base: LedgerState) => setLeafAmount(base, leafId, month, kind, value, periodosDe(base, h));
      const data = calc(prev);
      const mapa = kind === "budget" ? "budgets" : "actuals";
      if (data === prev || (prev[mapa][leafId]?.[month] ?? 0) === (data[mapa][leafId]?.[month] ?? 0)) return; // misma cifra: nada que guardar
      const fijado = data[mapa][leafId]?.[month] ?? 0;
      set({ data });
      commit(data, intencion("setLeafAmount", [month], [], (base) => {
        const hoja = findNode(base.nodes, leafId);
        if (!hoja) return NO_ESTA;
        // La hoja dejó de serlo (la otra sesión le creó un hijo, que se llevó sus cifras): ya no es editable.
        if (base.nodes.some((n) => n.parentId === leafId)) return NO_REGLA;
        const x = calc(base);
        return x === base && (base[mapa][leafId]?.[month] ?? 0) !== fijado ? NO_REGLA : x;
      }));
    },
    setPeriod: (period) => set({ period }),
  };
});

/**
 * LOS DOS RANGOS, COMO HOOKS — BG-001 de multi-anio.
 *
 * Antes cada consumidor escribía `useLedgerStore((s) => s.activePeriods)()`: eso se suscribe a la
 * IDENTIDAD de la función, que es estable de por vida, no a las entradas de las que depende el
 * resultado. Zustand no veía cambio alguno y no re-renderizaba, así que cambiar el horizonte en
 * marcha no repintaba nada — la grilla solo se actualizaba de rebote, cuando otra suscripción
 * (`data` o `period`) provocaba el render y de paso re-evaluaba la función. El defecto era
 * invisible mientras el horizonte no tuvo control: se leía una vez al hidratar, antes de que
 * hubiera nada pintado.
 *
 * Estos hooks se suscriben a lo que de verdad determina la lista. Devolver una lista MEMOIZADA es
 * lo que los hace seguros: `periodsFor` y `visiblesFor` cachean por identidad, así que el selector
 * devuelve la misma referencia mientras las entradas no cambien y no hay bucle de render.
 */
export function useActivePeriods(): PeriodKey[] {
  return useLedgerStore((s) => periodsFor(s.data, s.horizon, nowFor(s.data)));
}

export function useVisiblePeriods(): PeriodKey[] {
  return useLedgerStore((s) => {
    const all = periodsFor(s.data, s.horizon, nowFor(s.data));
    return s.period.mode === "year" ? visiblesFor(all, s.period.year) : all;
  });
}

// Seam de test: expone el store para que los e2e observen el estado en vivo (actualizado por el
// sync SSE) sin recargar. Incondicional tras retirar el flag; sigue siendo no-op en SSR.
if (typeof window !== "undefined") {
  (window as unknown as { __ledgerStore?: typeof useLedgerStore }).__ledgerStore = useLedgerStore;
}

export type { NodeType };

/**
 * EL CIERRE, COMO HOOKS — mismo patrón que `useActivePeriods` (BG-001 de multi-anio).
 *
 * Se suscriben a lo que de verdad determina el resultado, no a la identidad de una función. Esa
 * lección costó un defecto entero: el horizonte cambiaba en el store y la grilla no repintaba.
 *
 * @aitri-trace FR-ID: FR-2009, US-ID: US-2009, AC-ID: AC-2028, TC-ID: TC-CDM-090h
 */
export function useClosure(): Closure {
  return useLedgerStore((s) => closureFor(s.data));
}

/**
 * `closureOf` MEMOIZADO por identidad del estado.
 *
 * `normalizeClosure` construye un objeto NUEVO en cada llamada, así que usarlo tal cual dentro de
 * un selector devuelve una referencia distinta en cada render: React entra en bucle y la pantalla
 * muere con el error #185. Es la MISMA clase de defecto que BG-001 de multi-anio —identidad contra
 * suscripción— y tiene una trampa añadida: con nada cerrado, `normalizeClosure` devuelve la
 * constante compartida NO_CLOSURE, así que el bucle NO aparece. Solo se manifiesta en cuanto hay
 * un mes cerrado, que es justo el estado que ninguna prueba anterior ejercitaba.
 */
const closureMemo = new WeakMap<object, Closure>();
function closureFor(data: LedgerState): Closure {
  let c = closureMemo.get(data);
  // Feature ciclos (FR-2409): la vecindad «reabierto = siguiente del cerrado» se verifica en el
  // borde con el calendario real, una sola vez por estado (el servidor hace lo mismo al cargar).
  if (!c) { c = checkClosureNeighbors(closureOf(data), calendarFor(data).next); closureMemo.set(data, c); }
  return c;
}

/**
 * FR-2010. Los meses posteriores al reabierto que se movieron, con su antes y su después.
 *
 * MEMOIZADO por identidad del estado, por el mismo motivo que `closureFor` y `pendingFor`: sin
 * memoizar devuelve un array nuevo en cada render y el componente entra en bucle. La clave incluye
 * el horizonte porque el rango depende de él.
 *
 * Recalcula en CADA edición, que es exactamente lo que se quiere: la identidad de `data` cambia al
 * mutar, así que la lista se refresca sola sin ningún efecto ni suscripción aparte.
 *
 * @aitri-trace FR-ID: FR-2010, US-ID: US-2010, AC-ID: AC-2032, TC-ID: TC-CDM-107h
 */
export function useDownstreamImpact(): ImpactRow[] {
  return useLedgerStore((s) => impactFor(s.data, s.horizon, nowFor(s.data)));
}

const impactMemo = new WeakMap<object, Map<string, ImpactRow[]>>();
function impactFor(data: LedgerState, horizon: Horizon, now: PeriodKey): ImpactRow[] {
  let byKey = impactMemo.get(data);
  if (!byKey) { byKey = new Map(); impactMemo.set(data, byKey); }
  const key = `${horizon}:${now}`;
  let rows = byKey.get(key);
  if (!rows) {
    rows = downstreamImpact(data, periodsFor(data, horizon, now), closureFor(data));
    byKey.set(key, rows);
  }
  return rows;
}

/** ¿Está cerrado este periodo? Lo consultan las celdas y las cabeceras de columna. */
export function useIsClosed(period: PeriodKey): boolean {
  return useLedgerStore((s) => isClosed(s.data.closure, period));
}

export interface ClosureStatus {
  /** El mes que se puede cerrar ahora, o null. */
  closable: PeriodKey | null;
  /** El mes que se puede reabrir ahora, o null. */
  reopenable: PeriodKey | null;
  /** El mes actualmente reabierto, o null. */
  reopened: PeriodKey | null;
  /** Meses ya terminados y sin cerrar. Alimenta el aviso (FR-2006). */
  pending: PeriodKey[];
  /** FR-2512: las celdas descuadradas que impiden cerrar `closable`. Vacío = se puede cerrar. */
  blockedBy: { nodeId: string; name: string }[];
}

/**
 * Todo lo que el control y el aviso necesitan saber, en una sola suscripción.
 *
 * @aitri-trace FR-ID: FR-2006, US-ID: US-2006, AC-ID: AC-2019, TC-ID: TC-CDM-060h, TC-CDM-093h
 */
export function useClosureStatus(): ClosureStatus {
  const closable = useLedgerStore((s) => nextClosable(s.data, nowFor(s.data), periodsFor(s.data, s.horizon, nowFor(s.data))));
  const reopenable = useLedgerStore((s) => nextReopenable(s.data.closure));
  const reopened = useLedgerStore((s) => closureFor(s.data).reopened);
  const pending = useLedgerStore((s) => pendingFor(s.data, s.horizon, nowFor(s.data)));
  // FR-2512: lo que impide cerrar. Se deriva del MISMO `closeBlockers` que corre el servidor, así
  // que el botón y el 422 no pueden discrepar: aquí es ergonomía, allí es la autoridad (ADR-12).
  const blockedBy = useLedgerStore((s) =>
    closable === null ? VACIO : blockersFor(s.data, closable, periodsFor(s.data, s.horizon, nowFor(s.data)))
  );
  return { closable, reopenable, reopened, pending, blockedBy };
}

/** Lista vacía ESTABLE: devolver `[]` nuevo en cada llamada re-renderiza el control sin motivo. */
const VACIO: { nodeId: string; name: string }[] = [];

/**
 * `unclosedEndedPeriods` MEMOIZADO por identidad — igual que `periodsFor` y por el mismo motivo.
 *
 * Un selector de zustand que construya un array nuevo en cada llamada devuelve una referencia
 * distinta cada vez, así que el componente se re-renderiza con CUALQUIER cambio del store y React
 * llega a avisar de que el snapshot no está cacheado. La lista tiene que ser estable mientras sus
 * entradas no cambien.
 */
const pendingMemo = new WeakMap<object, Map<string, PeriodKey[]>>();
function pendingFor(data: LedgerState, horizon: Horizon, now: PeriodKey): PeriodKey[] {
  let byKey = pendingMemo.get(data);
  if (!byKey) { byKey = new Map(); pendingMemo.set(data, byKey); }
  const c = closureFor(data);
  const key = `${horizon}:${now}:${c.closedThrough ?? ""}`;
  let list = byKey.get(key);
  if (!list) { list = unclosedEndedPeriods(data, now, periodsFor(data, horizon, now)); byKey.set(key, list); }
  return list;
}

/**
 * `closeBlockers` MEMOIZADO por identidad, por el MISMO motivo que `pendingFor` de arriba (FR-2512).
 *
 * Sin esto la app entera se caía al cargar con «Maximum update depth exceeded» (React #185): el
 * selector construía un array nuevo en cada llamada, así que `useSyncExternalStore` veía un snapshot
 * distinto en cada comprobación y volvía a renderizar sin fin. El caso vacío ya estaba resuelto con
 * la constante `VACIO`; faltaba la otra mitad, que es justo la que se ejecuta cuando hay algo que
 * mostrar — o sea, el bucle solo aparecía con celdas descuadradas de verdad.
 *
 * La `WeakMap` va sobre `data`: cada escritura del ledger crea un estado nuevo, así que la caché se
 * invalida sola y no puede servir una lista vieja.
 */
const blockersMemo = new WeakMap<object, Map<string, { nodeId: string; name: string }[]>>();
function blockersFor(data: LedgerState, period: PeriodKey, periods: PeriodKey[]): { nodeId: string; name: string }[] {
  let byKey = blockersMemo.get(data);
  if (!byKey) { byKey = new Map(); blockersMemo.set(data, byKey); }
  const key = `${period}:${periods.join(",")}`;
  let list = byKey.get(key);
  if (!list) { list = closeBlockers(data, period, periods); byKey.set(key, list); }
  // Lista vacía: se devuelve la constante estable, no un `[]` recién cacheado por cada clave.
  return list.length === 0 ? VACIO : list;
}
