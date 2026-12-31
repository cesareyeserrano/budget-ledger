// @aitri-trace FR-ID: FR-505, US-ID: US-505, AC-ID: AC-505a, TC-ID: TC-BE-017h
/**
 * Module: server/data/ledgerRepo
 * Purpose: ÚNICA capa que toca la BD del ledger. Aislamiento estructural (FR-505): TODA función
 *   exige `ownerId` como primer parámetro y compone `WHERE owner_id = $1` por construcción — es
 *   imposible llamarla sin owner. Escritura por snapshot replace en UNA transacción con lock
 *   optimista por `revision` (ADR-06/FR-508): nunca deja un estado parcial. La escritura de un
 *   movimiento reutiliza la mutación pura COMPARTIDA del dominio (addMovement) — cero divergencia
 *   con el cliente (NFR-507).
 * Dependencies: drizzle-orm, ../db/client, @/domain
 */
import "server-only";
import { and, asc, desc, eq, like, sql } from "drizzle-orm";
import { db, type DbTx } from "../db/client";
import { testFailAfter } from "../clock";
import { ledger, node, amountCell, movement, cellNote, closureEvent, cycleConfigVersion, relocationOrigin } from "../db/schema";
import type { AmountMap, CellNotesMap, LedgerNode, LedgerState, PeriodKey, Movement, NodeLevel, NodeType } from "@/domain";
import { addMovement, movementTargetOk, migrateStateV3toV4, migrateStateV4toV5, repairMovementCats, repairOrphanedCellNotes, repairOrphanedPocketJournal, type NewMovement } from "@/domain";
// Feature diario-de-celda (FR-2505, FR-2506): editar y borrar reutilizan la MISMA mutación pura que
// el cliente, igual que `addMovement` — es lo que hace imposible que las dos vías diverjan.
import { deleteMovement, editMovement, repairOpeningAdjustmentDates, OPENING_ADJUSTMENT_PREFIX, type MovementPatch, type NegativeCell } from "@/domain/adjust";
// Feature diario-de-celda (NFR-2502): el cuadre RELATIVO — una escritura no puede descuadrar una
// celda que antes cuadraba, y un descuadre previo no bloquea operaciones sobre otras celdas.
import { closeBlockers, worsenedCellMismatches } from "@/domain/mismatch";
import { comparePeriods, isPeriodKey, monthOf } from "@/domain/periods";
import {
  buildCalendar, isValidMovementPeriod, normalizeCycleConfig, NO_CYCLES, type Calendar,
} from "@/domain/cycles";
import { currentPeriodFor } from "@/lib/date";
import { oldestPeriodWithData, newestPeriodWithData } from "@/domain/range";
import { worsenedBy } from "@/domain/guard";
import { AVAILABLE_ID, applyReserveOp, convertPlannedRetiros, isPlannedRetiroKey, type ReserveVerdict, type ReserveWarning } from "@/domain/reserve";
import {
  closedPeriodsViolated, closeMonth, isClosed, normalizeClosure, reopenMonth, NO_CLOSURE, checkClosureNeighbors,
} from "@/domain/closure";
import { normalizeOpeningBalance, normalizeStartMonth } from "@/domain/opening";
import { closedStartBlocker, newlyOrphanedByStart } from "@/domain/openingGuard";
import { seedSeqFrom } from "@/domain/ids";
import { PERIOD_KEY } from "@/domain/validation";
import type { Closure, CycleConfig, CycleVersion, MovementOrigin, OriginPart
} from "@/domain/types";

// Versiones de DATOS. 2 = aportes sin journal de retiros · 3 = saldos con arrastre (revertido) · 4 = celdas
// con los aportes y los retiros en el journal (2026-07-29).
// Feature contrapartidas-reserva (FR-1604): el mover deja de escribir la celda del destino, asi
// que las celdas de un ledger v4 llevan dentro llegadas que ahora vienen del journal. v5 las quita.
const DATA_VERSION_COUNTERPARTY = 5;
const DATA_VERSION_BALANCES = 3;
// Feature saldo-de-bolsillo (FR-3006): el retiro planeado pasa a tener bolsillo. v7 = la fila global
// `@retiros` ya se repartió en filas `@retiros:<bolsillo>` (o no había nada que repartir).
//
// Es 7 y NO 6, contra lo que dice el TRD de la feature: la migración 0002_multi_anio ya estampó 6 en
// los ledgers que existían entonces (marca del formato de periodos), y desde contrapartidas-reserva
// cada guardado reescribe 5. Con 6, un ledger que no se guardó desde 0002 se saltaría el reparto y su
// fila global quedaría sin convertir para siempre. Con 7 no hay ledger que ya la tenga.
const DATA_VERSION_PLAN_BY_POCKET = 7;

/** Límite de filas por INSERT para no exceder el tope de parámetros de Postgres. */
const INSERT_CHUNK = 500;

export interface LoadResult {
  revision: number;
  state: LedgerState;
}

export type SaveResult =
  | { ok: true; revision: number }
  | { ok: false; conflict: true; revision: number }
  /** Feature cierre-de-mes (FR-2003): la escritura tocaba cifras de meses cerrados. */
  | { ok: false; closedViolation: true; periods: PeriodKey[] }
  /** Feature reglas-en-el-servidor (FR-2101): la escritura dejaba algún mes peor de lo que estaba. */
  | { ok: false; domainViolation: true; violations: ReserveWarning[] }
  /** Feature ciclos (FR-2405/NFR-2408): claves fuera del calendario o periodo incoherente con la fecha. */
  | { ok: false; periodMismatch: true; ids: string[] }
  /** Feature diario-de-celda (NFR-2502): la escritura DESCUADRA una celda que antes cuadraba con la
   *  suma de sus movimientos. Relativo: un descuadre previo no bloquea otras celdas. */
  | { ok: false; cellMismatch: true; cells: { nodeId: string; period: PeriodKey; cell: number; sum: number }[] };

// ── Feature ciclos: la configuración versionada y el calendario del dueño ───────────────────────

type DbLike = DbTx | typeof db;

function versionFromRow(r: typeof cycleConfigVersion.$inferSelect): CycleVersion {
  return {
    seq: r.id,
    mode: r.mode === "cycle" ? "cycle" : "month",
    anchorDay: r.anchorDay,
    eomPolicy: r.eomPolicy === "last_day" || r.eomPolicy === "shift" ? r.eomPolicy : null,
    effectiveFrom: String(r.effectiveFrom),
    firstPay: r.firstPay === null ? null : String(r.firstPay),
    restoreStartMonth: r.restoreStartMonth,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
  };
}

/**
 * Las versiones de ciclos del dueño, en orden de creación. Sin filas = modo mes (`NO_CYCLES`).
 *
 * @aitri-trace FR-ID: FR-2401, US-ID: US-2401, AC-ID: AC-2402, TC-ID: TC-CIC-037h, TC-CIC-169h
 */
export async function loadCyclesIn(conn: DbLike, ownerId: string): Promise<CycleConfig> {
  const rows = await conn.select().from(cycleConfigVersion).where(eq(cycleConfigVersion.ownerId, ownerId)).orderBy(asc(cycleConfigVersion.id));
  if (rows.length === 0) return NO_CYCLES;
  return normalizeCycleConfig({ versions: rows.map(versionFromRow) });
}

/**
 * Feature ciclos, re-derivación del 2026-09-10 (ADR-07). La memoria de origen del dueño. SOLO servidor:
 * la adjunta `loadStateInTx` para el endpoint de ciclos; `loadLedger` (GET) no la expone y `PUT /ledger`
 * no la escribe.
 *
 * @aitri-trace FR-ID: FR-2410, US-ID: US-2410, AC-ID: AC-2433, TC-ID: TC-CIC-090h, TC-CIC-177h
 */
export async function loadOriginsIn(conn: DbLike, ownerId: string): Promise<OriginPart[]> {
  const rows = await conn.select().from(relocationOrigin).where(eq(relocationOrigin.ownerId, ownerId));
  return rows.map((r) => ({
    subject: r.subject as OriginPart["subject"], ref: r.ref, period: r.period as PeriodKey, originPeriod: r.originPeriod as PeriodKey, amount: r.amount,
  }));
}

/**
 * El mes de la fecha más antigua entre los movimientos con fecha, o null. FR-3501: un ingreso diferido
 * cuenta en un periodo POSTERIOR a su fecha; si es el dato más antiguo, el mes de su fecha queda antes
 * de todos los periodos con datos y una tabla acotada por ellos no lo contendría («fecha fuera del
 * calendario»). Se usa SOLO en los calendarios con los que se VALIDA el periodo de un movimiento: el
 * calendario general (cierre, reubicación, inicio de historia) no cambia de cotas.
 */
function oldestMovementDateMonth(state: LedgerState): PeriodKey | null {
  let oldest: PeriodKey | null = null;
  for (const m of state.movements ?? []) {
    const k = m.date?.slice(0, 7);
    if (k && isPeriodKey(k) && (oldest === null || comparePeriods(k, oldest) < 0)) oldest = k;
  }
  return oldest;
}

/**
 * El calendario del dueño para un estado, con cotas que cubren sus datos y las claves extra.
 * En modo mes es `MONTH_CALENDAR`, así que todo lo anterior a la feature sigue igual.
 *
 * @aitri-trace FR-ID: FR-2409, US-ID: US-2409, AC-ID: AC-2429, TC-ID: TC-CIC-082h, TC-CIC-111f
 */
export function calendarOf(state: LedgerState, ...extra: (PeriodKey | null | undefined)[]): Calendar {
  const ends = [oldestPeriodWithData(state), newestPeriodWithData(state), normalizeStartMonth(state.startMonth), ...extra]
    .filter((p): p is PeriodKey => !!p && isPeriodKey(p)).map(monthOf);
  const from = ends.length > 0 ? ends.reduce((a, b) => (comparePeriods(a, b) <= 0 ? a : b)) : "2026-01";
  const to = ends.length > 0 ? ends.reduce((a, b) => (comparePeriods(a, b) >= 0 ? a : b)) : "2026-12";
  return buildCalendar(state.cycles, { from, to });
}

/** Reconstruye un LedgerState a partir de las filas de la BD de un owner. */
function rowsToState(
  ownerId: string,
  nodeRows: (typeof node.$inferSelect)[],
  cellRows: (typeof amountCell.$inferSelect)[],
  movementRows: (typeof movement.$inferSelect)[],
  cellNoteRows: (typeof cellNote.$inferSelect)[] = []
): LedgerState {
  const nodes: LedgerNode[] = nodeRows
    .map((r) => ({
      id: r.id,
      ownerId: r.ownerId,
      type: r.type as NodeType,
      level: r.level as NodeLevel,
      parentId: r.parentId,
      name: r.name,
      icon: r.icon,
      ...(r.system ? { system: true } : {}),
      order: r.sortOrder,
    }))
    .sort((a, b) => a.order - b.order);

  const budgets: AmountMap = {};
  const actuals: AmountMap = {};
  for (const c of cellRows) {
    const store = c.kind === "budget" ? budgets : actuals;
    (store[c.nodeId] ??= {})[c.period as PeriodKey] = c.amount;
  }

  const movements: Movement[] = movementRows.map((r) => ({
    id: r.id,
    ownerId: r.ownerId,
    type: r.type as NodeType,
    catId: r.catId,
    subId: r.subId,
    target: r.target,
    amount: r.amount,
    period: r.period as PeriodKey,
    createdAt: r.createdAt,
    ...(r.date != null ? { date: r.date } : {}),
    ...(r.note != null ? { note: r.note } : {}),
    // FR-1010: quinta capa del precedente date/note — sin esto los extremos se perderían al leer.
    ...(r.fromId != null ? { from: r.fromId } : {}),
    ...(r.toId != null ? { to: r.toId } : {}),
    // FR-2504: solo el ajuste se marca. 'manual' es la ausencia del campo, así que un ledger previo
    // se lee exactamente igual que antes de la migración 0009.
    ...(r.kind === "adjustment" ? { kind: "adjustment" as const } : {}),
    // FR-3413: la marca de un movimiento registrado por un agente. Las tres columnas van juntas
    // (CHECK movement_origin_ck), así que con la referencia basta para saber que están.
    ...(r.originRef != null && r.agentTokenId != null && r.agentName != null
      ? { origin: { ref: r.originRef, agentId: r.agentTokenId, agentName: r.agentName } }
      : {}),
  }));

  // FR-1012: observaciones manuales por celda.
  const cellNotes: CellNotesMap = {};
  for (const r of cellNoteRows) {
    // fecha-de-comentario: NULL en la columna → clave AUSENTE en memoria, nunca `date: null`.
    // @aitri-trace FR-ID: FR-2601, US-ID: US-2601, AC-ID: AC-2601c, TC-ID: TC-FDC-004h, TC-FDC-006f
    ((cellNotes[r.nodeId] ??= {})[r.period as PeriodKey] ??= []).push({
      id: r.id, createdAt: r.createdAt, text: r.text, ...(r.date !== null ? { date: r.date } : {}),
      // BG-089: NULL → clave ausente (Ejecutado); solo 'budget' viaja.
      ...(r.plane === "budget" ? { plane: "budget" as const } : {}),
    });
  }
  for (const byMonth of Object.values(cellNotes)) {
    for (const list of Object.values(byMonth)) list?.sort((a, b) => a.createdAt - b.createdAt);
  }

  return { ownerId, nodes, budgets, actuals, movements, ...(cellNoteRows.length > 0 ? { cellNotes } : {}) };
}

/**
 * Carga el ledger de un usuario.
 * @param ownerId id del usuario autenticado (de la sesión, nunca del payload)
 * @returns { revision, state } o null si el usuario nunca persistió (→ el caller responde 204)
 */
/**
 * Feature cambio-no-se-pierde (FR-3605): solo la revisión vigente del libro, para el saludo del
 * canal en vivo. No dispara migraciones: si hay una pendiente, la revisión que devuelve es anterior
 * a la que dará la próxima lectura completa, y el cliente la ignora por ser menor que la suya.
 *
 * @returns la revisión, o null si la cuenta no tiene libro
 */
export async function loadRevision(ownerId: string): Promise<number | null> {
  const [head] = await db.select({ revision: ledger.revision }).from(ledger).where(eq(ledger.ownerId, ownerId));
  return head ? head.revision : null;
}

export async function loadLedger(ownerId: string, reparado = false): Promise<LoadResult | null> {
  const [previa] = await db.select({ dataVersion: ledger.dataVersion }).from(ledger).where(eq(ledger.ownerId, ownerId));
  if (!previa) return null;

  // En modo servidor el DUEÑO de las migraciones de formato es el servidor — lazy, aquí.
  if (previa.dataVersion < DATA_VERSION_COUNTERPARTY) await migrateLedgerToV4(ownerId);
  // FR-3006: una sola vez por ledger, después de la v5 y antes de leer.
  if (previa.dataVersion < DATA_VERSION_PLAN_BY_POCKET) await convertPlannedRetirosFor(ownerId);
  // La cabecera y las tablas se leen de UNA sola foto de la base (BL-080): sueltas, un guardado que
  // entraba en medio daba filas de una revisión con el número de otra. La cabecera se vuelve a leer
  // aquí dentro, y así también trae la `revision` que dejaron las migraciones de arriba: devolver la de
  // antes dejaba al cliente con una base vieja y su primer guardado recibía un 409 evitable (BG-079 (c)).
  const foto = await db.transaction(async (tx) => {
    const [cabecera] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId));
    if (!cabecera) return null;
    const [nodeRows, cellRows, movementRows, cellNoteRows, cycles] = await Promise.all([
      tx.select().from(node).where(eq(node.ownerId, ownerId)),
      tx.select().from(amountCell).where(eq(amountCell.ownerId, ownerId)),
      tx.select().from(movement).where(eq(movement.ownerId, ownerId)).orderBy(desc(movement.createdAt)),
      tx.select().from(cellNote).where(eq(cellNote.ownerId, ownerId)),
      loadCyclesIn(tx, ownerId),
    ]);
    return { cabecera, nodeRows, cellRows, movementRows, cellNoteRows, cycles };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  if (!foto) return null;
  const { cabecera: head, nodeRows, cellRows, movementRows, cellNoteRows, cycles } = foto;
  const base = rowsToState(ownerId, nodeRows, cellRows, movementRows, cellNoteRows);
  const state = cycles.versions.length > 0 ? { ...base, cycles } : base;
  // BG-053, BG-077 y BG-079: la comprobación es pura y corre sobre lo ya leído, así que una carga sana no
  // paga nada. Solo si hay rastro de un defecto se abre la transacción que repara, y se vuelve a cargar
  // una vez. Se juzga CON los ciclos: sin ellos el calendario sería el de meses y BG-079 no se vería.
  // Se vuelve a cargar SIEMPRE que lo leído traía rastro, lo haya reparado esta petición u otra: con
  // dos cargas a la vez, la que llega segunda encuentra el trabajo hecho, y devolver lo que leyó antes
  // era entregar el estado sin reparar con una revisión que la base ya dejó atrás.
  if (!reparado && repairLoaded(state).repaired > 0) {
    await repairOnLoadFor(ownerId);
    return loadLedger(ownerId, true);
  }
  return {
    revision: head.revision,
    state: { ...state, closure: closureFromRow(head, calendarOf(state)), ...openingFromRow(head) },
  };
}

/**
 * Las reparaciones de datos que corren al cargar, en orden: los movimientos de un bolsillo que ya no es
 * hoja (BG-053), las notas de celda sin dueño (BG-077), la fecha de los ajustes de apertura en claves de
 * transición (BG-079) y el par categoría/subcategoría de los movimientos (BG-078). Pura: sin nada que reparar devuelve el mismo estado y `repaired: 0`.
 */
function repairLoaded(state: LedgerState): { state: LedgerState; repaired: number } {
  const journal = repairOrphanedPocketJournal(state);
  const notes = repairOrphanedCellNotes(journal.state);
  // El calendario tiene que cubrir las claves de esos ajustes, o `rangeOf` no las conoce (BG-063).
  const claves = notes.state.movements.filter((m) => m.id.startsWith(OPENING_ADJUSTMENT_PREFIX)).map((m) => m.period);
  const dates = claves.length > 0
    ? repairOpeningAdjustmentDates(notes.state, calendarOf(notes.state, ...claves))
    : { state: notes.state, repaired: [] as string[] };
  const cats = repairMovementCats(dates.state);
  return {
    state: cats.state,
    repaired: journal.repaired.length + notes.repaired.length + dates.repaired.length + cats.repaired.length,
  };
}

/**
 * BG-053, BG-077 y BG-079 — repara, al cargar, los movimientos que quedaron apuntando a un bolsillo que
 * ya no es hoja (ver `repairOrphanedPocketJournal`), las notas de celda que quedaron sin dueño (ver
 * `repairOrphanedCellNotes`) y la fecha de los ajustes de apertura que la migración 0011 dejó fuera de
 * su ciclo de transición (ver `repairOpeningAdjustmentDates`). Dentro de una transacción con la fila ancla bloqueada: vuelve a leer el
 * estado, repara, reescribe el snapshot y sube `revision`, de modo que un navegador con el snapshot
 * anterior recibe 409 y re-sincroniza en vez de pisar la reparación.
 *
 * No pasa por los guardias de escritura a propósito: es una reparación de datos, no una edición del
 * usuario. Los totales del Balance —también los de un mes cerrado— no cambian; cambia a qué bolsillo
 * pertenece el saldo, y ninguna cifra de celda se toca.
 *
 * @returns true si reparó algo.
 * @throws Nunca: un fallo se registra y el ledger se sirve sin reparar; la próxima carga lo reintenta.
 */
async function repairOnLoadFor(ownerId: string): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
      if (!head) return false;
      const { state: next, repaired } = repairLoaded(await loadStateInTx(tx, ownerId));
      if (repaired === 0) return false;
      await tx.delete(node).where(eq(node.ownerId, ownerId));
      await tx.delete(amountCell).where(eq(amountCell.ownerId, ownerId));
      await tx.delete(movement).where(eq(movement.ownerId, ownerId));
      await tx.delete(cellNote).where(eq(cellNote.ownerId, ownerId));
      await insertSnapshot(tx, ownerId, next);
      await tx.update(ledger).set({ revision: head.revision + 1, updatedAt: new Date() }).where(eq(ledger.ownerId, ownerId));
      console.log(`[ledger] datos reparados al cargar (BG-053, BG-077, BG-078, BG-079) para ${ownerId}: ${repaired}`);
      return true;
    });
  } catch (err) {
    console.error(`[ledger] no se pudo reparar los datos al cargar (BG-053, BG-077, BG-078, BG-079): ${String(err)}`);
    return false;
  }
}

/**
 * FR-3006 (saldo-de-bolsillo). Reparte UNA vez los retiros planeados sin bolsillo de un ledger y lo marca
 * en `data_version = 7`, dentro de una transacción con la fila ancla bloqueada.
 *
 * Si la conversión cambió algo, se reescriben SOLO las filas de retiros planeados y se sube `revision`:
 * un navegador con el snapshot anterior recibe 409 y re-sincroniza en vez de pisar la conversión. Si no
 * había nada que repartir, solo se sube la marca.
 *
 * Un fallo NO impide cargar: se registra, la transacción se revierte entera (la base queda como estaba, en
 * su versión anterior) y el ledger se sirve sin convertir; la próxima carga lo reintenta (TC-SDB-163f).
 *
 * @param ownerId Usuario de la sesión.
 * @returns true si convirtió algo.
 * @throws Nunca: los errores se registran y se absorben.
 *
 * @aitri-trace FR-ID: FR-3006, US-ID: US-3006, AC-ID: AC-3023, TC-ID: TC-SDB-053f, TC-SDB-054h, TC-SDB-161h, TC-SDB-162e, TC-SDB-163f
 */
async function convertPlannedRetirosFor(ownerId: string): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
      if (!head || head.dataVersion >= DATA_VERSION_PLAN_BY_POCKET) return false;
      const { converted } = await persistPlannedRetirosInTx(tx, ownerId, await loadStateInTx(tx, ownerId));
      if (converted) {
        await tx.update(ledger).set({ revision: head.revision + 1, updatedAt: new Date() }).where(eq(ledger.ownerId, ownerId));
        console.log(`[ledger] retiros planeados repartidos por bolsillo (FR-3006) para ${ownerId}`);
      }
      return converted;
    });
  } catch (err) {
    console.error(`[ledger] no se pudo repartir los retiros planeados (FR-3006): ${String(err)}`);
    return false;
  }
}

/**
 * El paso v7 de la cadena de datos, DENTRO de una transacción con la fila ancla bloqueada: reparte los
 * retiros planeados sin bolsillo, reescribe SOLO sus filas y sella `data_version = 7`. No toca
 * `revision`: lo decide el llamador (la carga la sube; el paso que corre dentro de otra escritura, no).
 *
 * @aitri-trace FR-ID: FR-3006, US-ID: US-3006, AC-ID: AC-3020, TC-ID: TC-SDB-054h, TC-SDB-162e
 */
async function persistPlannedRetirosInTx(
  tx: DbTx, ownerId: string, state: LedgerState
): Promise<{ state: LedgerState; converted: boolean }> {
  const { state: next, converted } = convertPlannedRetiros(state, serverScope(state));
  if (converted) {
    await tx.delete(amountCell).where(and(eq(amountCell.ownerId, ownerId), like(amountCell.nodeId, "@retiros%")));
    const filas = Object.entries(next.budgets)
      .filter(([id]) => isPlannedRetiroKey(id))
      .flatMap(([nodeId, porMes]) =>
        Object.entries(porMes ?? {})
          .filter(([, amount]) => (amount ?? 0) > 0)
          .map(([period, amount]) => ({ ownerId, nodeId, period, kind: "budget", amount: amount as number }))
      );
    for (let i = 0; i < filas.length; i += INSERT_CHUNK) {
      const slice = filas.slice(i, i + INSERT_CHUNK);
      if (slice.length > 0) await tx.insert(amountCell).values(slice);
    }
  }
  await tx.update(ledger).set({ dataVersion: DATA_VERSION_PLAN_BY_POCKET }).where(eq(ledger.ownerId, ownerId));
  return { state: next, converted };
}

/**
 * La APERTURA declarada de la fila ancla, normalizada (FR-2201/FR-2202).
 *
 * Se normaliza SIEMPRE por el mismo motivo que `closureFromRow`: los CHECK de la migracion 0006 son
 * una segunda barrera independiente, no la primera, y una fila escrita a mano por un operador o
 * anterior a la migracion no puede impedir que la app arranque. Un valor corrupto se comporta como
 * «no declarado», que es el estado seguro (TC-MSI-002f, TC-MSI-014f).
 *
 * @param head La fila de `ledger` del usuario.
 * @returns Los dos campos ya normalizados, listos para mezclar en el snapshot.
 * @throws Nunca.
 *
 * @aitri-trace FR-ID: FR-2207, US-ID: US-2207, AC-ID: AC-2219, TC-ID: TC-MSI-060h, TC-MSI-062e
 */
function openingFromRow(head: { startMonth: string | null; openingBalance: number | null }): {
  startMonth: PeriodKey | null;
  openingBalance: number | null;
} {
  return {
    startMonth: normalizeStartMonth(head.startMonth),
    openingBalance: normalizeOpeningBalance(head.openingBalance),
  };
}

/**
 * El `closure` de la fila ancla, normalizado.
 *
 * Se normaliza SIEMPRE, aunque la base tenga CHECKs de formato: los CHECKs son una segunda barrera
 * independiente, no la primera, y una fila escrita antes de la migracion o a mano por un operador
 * no puede impedir que la app arranque (TC-CDM-013f).
 *
 * @aitri-trace FR-ID: FR-2001, US-ID: US-2001, AC-ID: AC-2001, TC-ID: TC-CDM-010h, TC-CDM-262e
 */
export function closureFromRow(head: {
  closedThrough: string | null;
  reopenedPeriod: string | null;
  reopenBaseAvailable?: number | null;
  reopenBaseReserved?: number | null;
}, cal?: Calendar): Closure {
  // La linea de base solo se ofrece si sus DOS componentes estan: `normalizeClosure` la descarta
  // entera si no cuadra, y nunca inventa un «antes» (FR-2010).
  const reopenBaseline =
    head.reopenBaseAvailable == null || head.reopenBaseReserved == null
      ? undefined
      : { available: head.reopenBaseAvailable, reservedBalance: head.reopenBaseReserved };
  const c = normalizeClosure({
    closedThrough: head.closedThrough,
    reopened: head.reopenedPeriod,
    reopenBaseline,
  });
  // Feature ciclos (FLAG-1, hallazgo 3/A): la vecindad «reopened = siguiente de closedThrough» se
  // verifica AQUÍ, en el borde y con el calendario real, una sola vez.
  return cal ? checkClosureNeighbors(c, cal.next) : c;
}

/** Las dos columnas de la linea de base a partir de un `Closure` — el bicondicional del CHECK. */
export function baselineColumns(closure: Closure): {
  reopenBaseAvailable: number | null;
  reopenBaseReserved: number | null;
} {
  const b = closure.reopened === null ? undefined : closure.reopenBaseline;
  return {
    reopenBaseAvailable: b ? b.available : null,
    reopenBaseReserved: b ? b.reservedBalance : null,
  };
}

/**
 * Migración lazy de DATOS al modelo v4, DENTRO de una transacción con `for update` sobre la fila
 * ancla — dos dispositivos que cargan a la vez se serializan y el re-check del marcador garantiza
 * que corre EXACTAMENTE una vez. Caminos:
 * · v2→v4: las celdas ya eran aportes — identidad; solo se estampa el marcador.
 * · v3→v4: se deshace el acumulado de saldos (deltas) y los deltas negativos entran al journal
 *   como retiros sintetizados (la historia operada no se pierde).
 * No destructiva: nodos, movimientos previos y celdas expense/income quedan intactos.
 *
 * @param ownerId usuario autenticado (el lock es por su fila ancla)
 * @returns el estado ya migrado con su revision
 * @throws Propaga errores de BD: la transacción revierte completa (sin estado parcial).
 *
 * @aitri-trace FR-ID: FR-1010, US-ID: US-1010, AC-ID: AC-1010b, TC-ID: TC-TRF-110e
 */
async function migrateLedgerToV4(ownerId: string): Promise<LoadResult | null> {
  return db.transaction(async (tx) => {
    const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    if (!head) return null;

    const [nodeRows, cellRows, movementRows, cellNoteRows] = await Promise.all([
      tx.select().from(node).where(eq(node.ownerId, ownerId)),
      tx.select().from(amountCell).where(eq(amountCell.ownerId, ownerId)),
      tx.select().from(movement).where(eq(movement.ownerId, ownerId)).orderBy(desc(movement.createdAt)),
      tx.select().from(cellNote).where(eq(cellNote.ownerId, ownerId)),
    ]);
    const state = rowsToState(ownerId, nodeRows, cellRows, movementRows, cellNoteRows);
    const migratedState = await ensureV4InTx(tx, ownerId, head.dataVersion, state);
    return { revision: head.revision, state: migratedState };
  });
}

/**
 * Garantiza el modelo v4 DENTRO de una transacción que ya tiene el lock de la fila ancla: si el
 * marcador está al día devuelve el estado tal cual (re-check post-lock); si es v2, solo estampa
 * (identidad); si es v3, deshace saldos, persiste celdas + retiros sintetizados y estampa — todo
 * en el commit del llamador. La comparten loadLedger e insertMovement (hallazgo adversarial 4:
 * un POST sobre un ledger v3 sin migrar leería saldos como aportes).
 */
async function ensureV4InTx(tx: DbTx, ownerId: string, dataVersion: number, state: LedgerState): Promise<LedgerState> {
  if (dataVersion >= DATA_VERSION_COUNTERPARTY) return state;

  // v2 = identidad (aportes ya); v3 = deshacer saldos + retiros sintetizados al journal.
  const migratedState: LedgerState = dataVersion === DATA_VERSION_BALANCES ? migrateStateV3toV4(state) : state;

  if (dataVersion === DATA_VERSION_BALANCES) {
    // Reemplazo de celdas + retiros sintetizados + marcador en el MISMO commit (todo o nada).
    await tx.delete(amountCell).where(eq(amountCell.ownerId, ownerId));
    const cellValues: (typeof amountCell.$inferInsert)[] = [];
    for (const [kind, map] of [
      ["budget", migratedState.budgets],
      ["actual", migratedState.actuals],
    ] as const) {
      for (const [nodeId, months] of Object.entries(map)) {
        for (const [month, amount] of Object.entries(months)) {
          if (amount == null) continue;
          cellValues.push({ ownerId, nodeId, period: month, kind, amount });
        }
      }
    }
    for (let i = 0; i < cellValues.length; i += INSERT_CHUNK) {
      const slice = cellValues.slice(i, i + INSERT_CHUNK);
      if (slice.length > 0) await tx.insert(amountCell).values(slice);
    }
    const newMovements = migratedState.movements.filter((m) => !state.movements.some((p) => p.id === m.id));
    for (const mv of newMovements) {
      await tx.insert(movement).values({
        ownerId,
        id: mv.id,
        type: mv.type,
        catId: mv.catId,
        subId: mv.subId,
        target: mv.target,
        amount: mv.amount,
        period: mv.period,
        createdAt: mv.createdAt,
        date: mv.date ?? null,
        note: mv.note ?? null,
        fromId: mv.from ?? null,
        toId: mv.to ?? null,
        // FR-2504: tercer punto que escribe movimientos (los retiros sintetizados de la migración
        // v3→v4). Son siempre manuales, pero se declara explícito para no depender del DEFAULT.
        kind: mv.kind ?? "manual",
      });
    }
  }
  // ── v4 -> v5 (FR-1604): quitar de la celda del destino la llegada de cada MOVER ──────────────
  // Solo corre si el ledger venia por debajo de v5. Las celdas que cambian se reescriben una a una
  // (no un replace masivo): el conjunto afectado es pequeno —una fila por destino y mes con mover—
  // y asi la conversion no toca ni una celda que no le corresponda.
  const { state: v5State, residues } = migrateStateV4toV5(migratedState);
  if (residues.length > 0) {
    // [RISK-1] del diseno: la celda del destino se edito a la baja DESPUES del mover, asi que la
    // resta no cabia. Se acoto a 0 y el desvio se deja VISIBLE en vez de silencioso.
    console.warn(
      `[migracion v5] owner=${ownerId}: ${residues.length} celda(s) no cubrian su mover; acotadas a 0. ` +
        residues.map((r) => `${r.leafId}/${r.month} falto ${r.shortfall}`).join(" | ")
    );
  }
  for (const [leafId, months] of Object.entries(v5State.actuals)) {
    for (const [month, amount] of Object.entries(months ?? {})) {
      if (amount == null) continue;
      const previo = migratedState.actuals[leafId]?.[month as keyof typeof months];
      if (previo === amount) continue;
      await tx
        .insert(amountCell)
        .values({ ownerId, nodeId: leafId, period: month, kind: "actual", amount })
        .onConflictDoUpdate({
          target: [amountCell.ownerId, amountCell.nodeId, amountCell.period, amountCell.kind],
          set: { amount },
        });
    }
  }

  await tx
    .update(ledger)
    .set({ dataVersion: DATA_VERSION_COUNTERPARTY, updatedAt: new Date() })
    .where(eq(ledger.ownerId, ownerId));

  // El final de la cadena es v7 (FR-3006): un ledger que se migra aquí sale también con sus retiros
  // planeados repartidos, igual que por la carga.
  return (await persistPlannedRetirosInTx(tx, ownerId, v5State)).state;
}

/** Inserta las filas derivadas de un LedgerState dentro de una transacción (owner ya fijado). */
export async function insertSnapshot(tx: DbTx, ownerId: string, state: LedgerState): Promise<void> {
  const nodeValues = state.nodes.map((n) => ({
    ownerId,
    id: n.id,
    type: n.type,
    level: n.level,
    parentId: n.parentId,
    name: n.name,
    icon: n.icon,
    system: n.system ?? false,
    sortOrder: n.order,
  }));

  const cellValues: (typeof amountCell.$inferInsert)[] = [];
  for (const [kind, map] of [
    ["budget", state.budgets],
    ["actual", state.actuals],
  ] as const) {
    for (const [nodeId, months] of Object.entries(map)) {
      for (const [month, amount] of Object.entries(months)) {
        if (amount == null) continue;
        cellValues.push({ ownerId, nodeId, period: month, kind, amount });
      }
    }
  }

  const movementValues = state.movements.map((m) => ({
    ownerId,
    id: m.id,
    type: m.type,
    catId: m.catId,
    subId: m.subId,
    target: m.target,
    amount: m.amount,
    period: m.period,
    createdAt: m.createdAt,
    date: m.date ?? null,
    note: m.note ?? null,
    fromId: m.from ?? null,
    toId: m.to ?? null,
    // FR-2504: el snapshot se BORRA y se reinserta en cada guardado, así que sin esta línea el
    // `kind` se perdería en el primer PUT y un ajuste negativo chocaría con el CHECK de la 0009.
    kind: m.kind ?? "manual",
    // FR-3413: el snapshot se borra y se reinserta, así que la marca del agente viaja con el
    // movimiento. Quien llama desde el PUT ya la repuso desde lo guardado (`conservarOrigen`).
    originRef: m.origin?.ref ?? null,
    agentTokenId: m.origin?.agentId ?? null,
    agentName: m.origin?.agentName ?? null,
  }));

  for (let i = 0; i < nodeValues.length; i += INSERT_CHUNK) {
    const slice = nodeValues.slice(i, i + INSERT_CHUNK);
    if (slice.length > 0) await tx.insert(node).values(slice);
  }
  for (let i = 0; i < cellValues.length; i += INSERT_CHUNK) {
    const slice = cellValues.slice(i, i + INSERT_CHUNK);
    if (slice.length > 0) await tx.insert(amountCell).values(slice);
  }
  for (let i = 0; i < movementValues.length; i += INSERT_CHUNK) {
    const slice = movementValues.slice(i, i + INSERT_CHUNK);
    if (slice.length > 0) await tx.insert(movement).values(slice);
  }

  // FR-1012: observaciones por celda (quinta capa del snapshot).
  const noteValues: (typeof cellNote.$inferInsert)[] = [];
  for (const [nodeId, byMonth] of Object.entries(state.cellNotes ?? {})) {
    for (const [month, notes] of Object.entries(byMonth)) {
      for (const n of notes ?? []) {
        noteValues.push({ ownerId, nodeId, period: month, id: n.id, createdAt: n.createdAt, text: n.text, date: n.date ?? null, plane: n.plane ?? null });
      }
    }
  }
  for (let i = 0; i < noteValues.length; i += INSERT_CHUNK) {
    const slice = noteValues.slice(i, i + INSERT_CHUNK);
    if (slice.length > 0) await tx.insert(cellNote).values(slice);
  }
}

/**
 * Reemplaza el ledger completo de un usuario en UNA transacción, con lock optimista por revision.
 * @param ownerId usuario autenticado
 * @param state estado completo a persistir (el ownerId del payload se ignora: manda este parámetro)
 * @param baseRevision revisión que el cliente creía vigente
 * @returns { ok:true, revision } si aplicó; { ok:false, conflict:true, revision } si estaba stale (→409)
 */
/** Carga el estado del owner DENTRO de una transacción. Lo usan el guardia y las operaciones de cierre. */
export async function loadStateInTx(tx: DbTx, ownerId: string): Promise<LedgerState> {
  const [nodeRows, cellRows, movementRows, cellNoteRows] = await Promise.all([
    tx.select().from(node).where(eq(node.ownerId, ownerId)),
    tx.select().from(amountCell).where(eq(amountCell.ownerId, ownerId)),
    tx.select().from(movement).where(eq(movement.ownerId, ownerId)).orderBy(desc(movement.createdAt)),
    tx.select().from(cellNote).where(eq(cellNote.ownerId, ownerId)),
  ]);
  const [cycles, origins] = await Promise.all([loadCyclesIn(tx, ownerId), loadOriginsIn(tx, ownerId)]);
  const base = rowsToState(ownerId, nodeRows, cellRows, movementRows, cellNoteRows);
  // BG-060: el contador de `createdAt` es del PROCESO y arranca en 0 en cada reinicio del servidor.
  // Lo que el dominio cree a partir de este estado (ajustes, notas, la conversión v4) tiene que nacer
  // DESPUÉS de lo guardado, o se ordena delante de movimientos anteriores. Solo eleva el suelo.
  seedSeqFrom(base);
  const withCycles = cycles.versions.length > 0 ? { ...base, cycles } : base;
  return origins.length > 0 ? { ...withCycles, origins } : withCycles;
}

/**
 * Feature ciclos (FR-2405, RV-01/RV-02). Los ids de movimiento cuyo periodo no casa con su fecha,
 * más un marcador por cada clave de celda/nota fuera del calendario. Vacío = coherente.
 *
 * BG-078 (a): un movimiento SIN fecha en modo ciclos solo se rechaza si es nuevo. Los que ya estaban
 * guardados así —un movimiento viejo que sobrevivió a la activación, como dice FR-2404— se aceptan
 * mientras sigan sin fecha y en el mismo periodo. Antes la regla era absoluta, y un solo movimiento
 * de esos hacía que TODO guardado respondiera 422, también el que lo habría arreglado. Crear uno sin
 * fecha, quitarle la fecha a uno o cambiar de periodo a uno sin fecha se sigue rechazando.
 *
 * @param prev El estado GUARDADO, leído por el servidor; sin él la regla es la absoluta de siempre.
 *
 * @aitri-trace FR-ID: FR-2405, US-ID: US-2405, AC-ID: AC-2417, TC-ID: TC-CIC-050f, TC-CIC-101f
 */
export function periodMismatches(state: LedgerState, calBase: Calendar, prev?: LedgerState | null): string[] {
  const sinFechaGuardados = new Map((prev?.movements ?? []).filter((m) => !m.date).map((m) => [m.id, m.period]));
  const ids: string[] = [];
  const used = new Set<PeriodKey>();
  for (const m of [state.budgets, state.actuals]) for (const cells of Object.values(m)) for (const p of Object.keys(cells ?? {})) used.add(p);
  for (const byP of Object.values(state.cellNotes ?? {})) for (const p of Object.keys(byP ?? {})) used.add(p);
  for (const mv of state.movements) used.add(mv.period);
  // Solo claves BIEN FORMADAS: una malformada («2026-13») no es asunto del calendario — la
  // rechazan Zod en el borde y el CHECK de la base, como siempre (TC-MAN-242e sigue igual).
  const validas = [...used].filter((k) => isPeriodKey(k)).sort(comparePeriods);
  // BG-063: la tabla de ciclos tiene que cubrir TODAS las claves que se juzgan. `calendarOf` acota
  // por los datos (que ignoran las celdas en cero) y por el mes de inicio; con el inicio lejos, una
  // celda en cero fuera de esa ventana caía fuera de la tabla y salía como «periodo inexistente».
  const cal = calBase.mode === "cycle" && validas.length > 0
    ? calendarOf(state, validas[0], validas[validas.length - 1], oldestMovementDateMonth(state))
    : calBase;
  if (validas.length > 0) {
    const allowed = new Set(cal.keys(monthOf(validas[0]!), monthOf(validas[validas.length - 1]!)));
    for (const k of validas) if (!allowed.has(k)) ids.push(`period:${k}`);
  }
  for (const mv of state.movements) {
    if (cal.mode === "cycle" && !mv.date) {
      if (sinFechaGuardados.get(mv.id) !== mv.period) ids.push(mv.id);
      continue;
    }
    if (mv.date && !isValidMovementPeriod(cal, mv)) ids.push(mv.id);
  }
  return ids;
}

/**
 * La marca de origen de un movimiento la pone y la conserva SOLO el servidor (feature tony-ledger,
 * FR-3413, ADR-03). El snapshot del navegador se borra y se reinserta entero, así que lo que el
 * cuerpo diga de `origin` no cuenta: a cada movimiento entrante se le pone el `origin` del
 * movimiento GUARDADO con su mismo id, o ninguno si el guardado no lo tiene.
 *
 * Con eso un guardado no puede inventar la marca en un movimiento manual, ni cambiarla, ni quitarla
 * de uno del agente — y una pestaña con código anterior, que reenvía los movimientos sin `origin`,
 * tampoco la pierde. Lo único que el navegador puede hacer con un movimiento del agente es editarlo
 * o borrarlo entero, como cualquier otro.
 *
 * @param prev Estado guardado (lo que el servidor leyó).
 * @param next Estado entrante (lo que mandó el cliente).
 * @returns El entrante con el origen autoritativo. El mismo objeto si no hay nada que reponer.
 * @throws Nunca.
 *
 * @aitri-trace FR-ID: FR-3413, US-ID: US-3413, AC-ID: AC-3413b, TC-ID: TC-AGT-131h, TC-AGT-133f, TC-AGT-135e
 */
export function conservarOrigen(prev: LedgerState, next: LedgerState): LedgerState {
  const guardados = new Map(prev.movements.filter((m) => m.origin).map((m) => [m.id, m.origin!]));
  if (guardados.size === 0 && !next.movements.some((m) => m.origin)) return next;
  return {
    ...next,
    movements: next.movements.map((m) => {
      const { origin: _delCliente, ...resto } = m;
      void _delCliente;
      const origin = guardados.get(m.id);
      return origin ? { ...resto, origin } : resto;
    }),
  };
}

/** Devuelve `next` con el plano de Presupuestado repuesto en los comentarios que lo tienen en `prev`. */
function conservarPlanoDeComentarios(prev: LedgerState, next: LedgerState): LedgerState {
  const dePresupuesto = new Set<string>();
  for (const byP of Object.values(prev.cellNotes ?? {})) {
    for (const notes of Object.values(byP ?? {})) for (const n of notes ?? []) if (n.plane === "budget") dePresupuesto.add(n.id);
  }
  if (dePresupuesto.size === 0 || !next.cellNotes) return next;
  let cambio = false;
  const cellNotes: CellNotesMap = {};
  for (const [nodeId, byP] of Object.entries(next.cellNotes)) {
    cellNotes[nodeId] = {};
    for (const [period, notes] of Object.entries(byP ?? {})) {
      cellNotes[nodeId]![period as PeriodKey] = (notes ?? []).map((n) => {
        if (n.plane || !dePresupuesto.has(n.id)) return n;
        cambio = true;
        return { ...n, plane: "budget" as const };
      });
    }
  }
  return cambio ? { ...next, cellNotes } : next;
}

export async function saveLedger(
  ownerId: string,
  state: LedgerState,
  baseRevision: number
): Promise<SaveResult> {
  return db.transaction(async (tx) => {
    // Bloquea la fila ancla para serializar escrituras concurrentes del MISMO usuario.
    let [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    if (!head) {
      // BG-079 (d): en el PRIMER guardado no hay fila que bloquear. Dos dispositivos a la vez veían
      // ambos revisión 0, el segundo chocaba con la clave primaria y la respuesta era un 500. Un
      // candado consultivo por usuario, que dura lo que la transacción, los pone en fila: el segundo
      // vuelve a mirar, encuentra la fila del primero y recibe el 409 de siempre.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${ownerId}, 0))`);
      [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    }
    const current = head?.revision ?? 0;
    if (current !== baseRevision) {
      return { ok: false, conflict: true, revision: current };
    }

    // ── EL GUARDIA (FR-2003, NFR-2005) ────────────────────────────────────────────────────────
    // Corre AQUI: despues del `for update` y ANTES de la primera escritura, asi que no hay ventana
    // entre validar y escribir (TC-CDM-243h). Y compara contra el estado PERSISTIDO que lee el
    // propio servidor, no contra lo que el cliente afirme que habia: un cliente que mienta sobre
    // el estado previo no consigue nada (TC-CDM-038e).
    //
    // Es un PUNTO DE ESTRANGULAMIENTO (ADR-12), no una comprobacion por operacion: las seis vias
    // de escritura que FR-2003 enumera acaban todas en budgets, actuals o movements, asi que
    // compararlas las cubre a todas — y cubre las que aun no existen.
    //
    // ── EL GUARDIA DE DOMINIO (FR-2101, feature reglas-en-el-servidor) ────────────────────────
    // Antes de esta feature la ÚNICA validación de dominio del servidor era la del cierre: el techo
    // y el déficit vivían solo en el navegador, así que una peticion fabricada a mano escribía lo
    // que quisiera. La regla no se reescribe aquí — se LLAMA la misma que usa el cliente
    // (`worsenedBy` → `chainCheck`), que es lo que hace imposible que las dos divergan.
    //
    // El estado previo se carga UNA sola vez y lo comparten los dos guardias (NFR-2105): antes se
    // cargaba solo cuando había meses cerrados; ahora hace falta siempre.
    // BG-063: los dos estados se juzgan con la apertura GUARDADA. `loadStateInTx` no la adjunta, y la
    // del cuerpo no vale: este PUT no la escribe (la mueve solo `saveStartFor`), así que dejar que la
    // petición la afirme era dejarle inventar cupo para el techo.
    const prev = head ? { ...(await loadStateInTx(tx, ownerId)), ...openingFromRow(head) } : null;
    state = { ...state, ...(head ? openingFromRow(head) : { startMonth: null, openingBalance: null }) };
    // Feature ciclos (ADR-03): la configuración NO viaja en el snapshot — solo la cambia
    // `applyCyclesFor`. Un cliente con código anterior no puede borrarla ni alterarla desde aquí.
    if (prev?.cycles) state = { ...state, cycles: prev.cycles };
    else if ("cycles" in state) { const { cycles: _ignored, ...rest } = state; void _ignored; state = rest as LedgerState; }
    // FR-3006: un cliente con código anterior puede reenviar la fila global `@retiros`; se reparte
    // aquí, antes de juzgar, con la misma regla que la conversión de la carga (TC-SDB-055e).
    state = convertPlannedRetiros(state, serverScope(state)).state;
    // BG-089: un cliente con código anterior (una pestaña abierta desde antes del despliegue) no conoce
    // el plano de un comentario: lo pierde al cargar y reenvía el snapshot sin él, con lo que todos los
    // comentarios de Presupuestado pasarían a Ejecutado para siempre. Ninguna operación cambia un
    // comentario de celda, así que el que llega sin plano y está GUARDADO como de Presupuestado lo sigue
    // siendo. Los ids sobreviven a mover un nodo y a cambiar de periodo.
    if (prev) state = conservarPlanoDeComentarios(prev, state);
    // FR-3413: lo mismo con la marca de los movimientos del agente. Sin estado previo (primer
    // guardado) no hay marca que conservar y la que traiga el cuerpo se descarta.
    state = conservarOrigen(prev ?? { ...state, movements: [] }, state);
    const cal = calendarOf(state);
    const closure = head ? closureFromRow(head, cal) : NO_CLOSURE;
    const mismatch = periodMismatches(state, cal, prev);
    if (mismatch.length > 0) return { ok: false, periodMismatch: true, ids: mismatch };

    // ORDEN (ADR-19): el cierre PRIMERO y su rechazo corta. «Ese mes está cerrado» es una respuesta
    // completa: arreglar la reserva no desbloquearía nada, así que mandar al usuario a hacerlo
    // sería pedirle trabajo inútil.
    if (prev && closure.closedThrough !== null) {
      const violated = closedPeriodsViolated({ ...prev, closure }, state);
      if (violated.length > 0) return { ok: false, closedViolation: true, periods: violated };
    }

    if (prev) {
      // El rango juzgado es la UNIÓN de los dos alcances: un mes que la escritura estrena tiene que
      // entrar en el juicio, o crear un mes sería la puerta de escape (TC-RES-015e).
      // BG-063: el rango arranca en el mes de inicio declarado si es anterior a los datos, o la
      // apertura no entraría en el techo. Es el MISMO rango que el cierre (`closureScope`).
      const scope = unionScope(state, closureScope(prev), closureScope(state));

      // ── CUADRE RELATIVO (NFR-2502, feature diario-de-celda) ──────────────────────────────────
      // Va ANTES de las reglas de reservas y DESPUÉS del cierre, en el orden que fija el TRD. Es
      // relativo como `worsenedBy`: solo rechaza lo que la escritura EMPEORA, así que un descuadre
      // que ya venía en los datos no deja el libro entero en solo lectura — el usuario lo resuelve
      // cuando quiera (FR-2511), pero nadie puede crear uno nuevo sin enterarse.
      const descuadres = worsenedCellMismatches(prev, state, scope);
      if (descuadres.length > 0) return { ok: false, cellMismatch: true, cells: descuadres };

      const violations = worsenedBy(prev, state, scope);
      if (violations.length > 0) return { ok: false, domainViolation: true, violations };
    }

    // Snapshot replace: borra lo del owner y reinserta (owner fijado por parámetro, nunca del estado).
    await tx.delete(node).where(eq(node.ownerId, ownerId));
    await tx.delete(amountCell).where(eq(amountCell.ownerId, ownerId));
    await tx.delete(movement).where(eq(movement.ownerId, ownerId));
    await tx.delete(cellNote).where(eq(cellNote.ownerId, ownerId));
    await insertSnapshot(tx, ownerId, { ...state, ownerId });

    // El snapshot que llega ya habla semántica v3 (el cliente cargó migrado antes de escribir).
    // Estampar el marcador evita que un ledger nuevo (default 2) se "re-migre" — cumsum sobre
    // saldos sería la corrupción exacta que la marca existe para impedir (FR-1010).
    const revision = current + 1;
    if (head) {
      // OJO: `closedThrough`/`reopenedPeriod` NO se tocan aqui. El snapshot del cliente puede
      // traer un `closure`, pero el PUT del ledger no es la via para mover la frontera — solo la
      // mueven closeMonthFor/reopenMonthFor. Ignorarlo es lo que impide que alguien se abra un mes
      // bajandose la frontera en el mismo snapshot con el que lo edita.
      await tx
        .update(ledger)
        .set({ revision, updatedAt: new Date(), dataVersion: DATA_VERSION_PLAN_BY_POCKET })
        .where(eq(ledger.ownerId, ownerId));
    } else {
      await tx.insert(ledger).values({ ownerId, revision, updatedAt: new Date(), dataVersion: DATA_VERSION_PLAN_BY_POCKET });
    }
    return { ok: true, revision };
  });
}

/**
 * Lista los movimientos de un usuario (opcionalmente filtrados por mes), más nuevos primero.
 * @param ownerId usuario autenticado
 * @param period filtro opcional de periodo ("YYYY-MM")
 */
/**
 * El rango de periodos con el que el SERVIDOR valida (FR-1909).
 *
 * El servidor no conoce el horizonte que el usuario eligió en su navegador —es una preferencia de
 * presentación (ADR-06)— y no debe: lo que valida son las reglas del dominio sobre los periodos que
 * REALMENTE existen en el estado, más el periodo que la petición trae. Un rango más ancho no
 * cambiaría ningún veredicto: los periodos vacíos del final no acotan nada.
 */
/**
 * El rango que juzga el guardia: la unión de dos alcances, como rango CONTINUO.
 *
 * Continuo y no la simple concatenación porque el arrastre encadena: juzgar 2026-06 y 2026-09 sin
 * los meses de en medio daría un veredicto sobre una serie que no existe.
 */
export function unionScope(state: LedgerState, a: readonly PeriodKey[], b: readonly PeriodKey[]): PeriodKey[] {
  const all = [...a, ...b];
  if (all.length === 0) return [];
  const from = all.reduce((x, y) => (comparePeriods(x, y) <= 0 ? x : y));
  const to = all.reduce((x, y) => (comparePeriods(x, y) >= 0 ? x : y));
  // Feature ciclos (FLAG-1 (4)): la lista sale del calendario del dueño, con las transiciones.
  return calendarOf(state, from, to).keys(monthOf(from), monthOf(to));
}

/**
 * El rango con el que se decide el CIERRE (feature cierre-coherente, FR-2701): los mismos extremos que
 * `serverScope` MÁS el mes de inicio declarado (`ledger.start_month`) como suelo.
 *
 * Nació aparte de `serverScope` para no tocar el juicio de las escrituras (ADR-01). Desde BG-063 también
 * lo usan ellas —PUT, POST, PATCH y DELETE—: sin el mes de inicio, la apertura no entraba en el techo.
 *
 * El inicio declarado AÑADE suelo, nunca recorta (ADR-02): el extremo inferior es el MÍNIMO, así que un
 * dato anterior al inicio sigue extendiendo el rango hacia atrás. La frontera del cierre es el tercer
 * ancla, con la misma regla (BG-094). `normalizeStartMonth` degrada un valor
 * ausente o corrupto a `null`, que se filtra igual que hoy: sin inicio declarado, esto es `serverScope`.
 *
 * Es la MISMA regla que el cliente ya aplica en `activeBounds` (`src/domain/range.ts`), y esa coincidencia
 * es justamente lo que FR-2703 exige: el mes que el botón nombra y el que el servidor cierra.
 *
 * @param state Estado del ledger; debe llevar `startMonth` (lo componen `closeMonthFor`/`reopenMonthFor`).
 * @param extra Periodo adicional a cubrir, normalmente el mes en curso.
 * @returns El rango continuo de periodos, del calendario del dueño.
 * @throws Nunca.
 *
 * @aitri-trace FR-ID: FR-2701, US-ID: US-2701, AC-ID: AC-2701a, TC-ID: TC-CCO-001h, TC-CCO-003e, TC-CCO-004f
 */
export function closureScope(state: LedgerState, extra?: PeriodKey): PeriodKey[] {
  const declarado = normalizeStartMonth(state.startMonth);
  // BG-094 — la FRONTERA del cierre ancla igual que el inicio declarado, que es lo que ya hace el
  // cliente en `activeBounds` (ADR-14): un mes que se cerró existe, tenga cifras o no. Sin este ancla,
  // con la frontera antes del primer dato y sin inicio declarado, el rango del servidor empezaba en el
  // primer dato y `nextClosable` saltaba los meses vacíos de en medio: el botón nombraba uno y aquí se
  // cerraba otro. Se normaliza antes de anclar: una frontera basura no fija el inicio del rango.
  const frontera = normalizeClosure(state.closure).closedThrough;
  const base = serverScope(state, extra);
  if (!declarado && !frontera) return base;
  // El SUELO sale del inicio declarado, de la frontera y de los datos, NUNCA de `extra`: `extra` es el
  // mes en curso, que `serverScope` añade para cubrir el presente, no un periodo que el usuario tenga.
  // Tomarlo como suelo dejaba cerrable un mes ANTERIOR al inicio declarado cuando el ledger está vacío
  // (TC-CCO-023f).
  const conDatos = oldestPeriodWithData(state);
  const desde = [conDatos, declarado, frontera]
    .filter((p): p is PeriodKey => !!p)
    .reduce((a, b) => (comparePeriods(a, b) <= 0 ? a : b));
  if (base.length === 0) return calendarOf(state, extra).keys(monthOf(desde), monthOf(desde));
  const hasta = comparePeriods(base[base.length - 1], desde) > 0 ? base[base.length - 1] : desde;
  return calendarOf(state, extra).keys(monthOf(desde), monthOf(hasta));
}

export function serverScope(state: LedgerState, extra?: PeriodKey): PeriodKey[] {
  const oldest = oldestPeriodWithData(state);
  const newest = newestPeriodWithData(state);
  const ends = [oldest, newest, extra].filter((p): p is PeriodKey => !!p && isPeriodKey(p));
  if (ends.length === 0) return extra && isPeriodKey(extra) ? [extra] : [];
  const from = ends.reduce((a, b) => (comparePeriods(a, b) <= 0 ? a : b));
  const to = ends.reduce((a, b) => (comparePeriods(a, b) >= 0 ? a : b));
  // Feature ciclos (FLAG-1 (4)): sin horizonte, como siempre; con las transiciones del calendario.
  return calendarOf(state, extra).keys(monthOf(from), monthOf(to));
}

export async function getMovements(ownerId: string, period?: PeriodKey): Promise<Movement[]> {
  const where = period
    ? and(eq(movement.ownerId, ownerId), eq(movement.period, period))
    : eq(movement.ownerId, ownerId);
  const rows = await db.select().from(movement).where(where).orderBy(desc(movement.createdAt));
  return rowsToState(ownerId, [], [], rows).movements;
}

/**
 * Lee un movimiento por id, SOLO si pertenece al usuario.
 * @returns el movimiento o null (el caller responde 404 indistinguible de inexistente, AC-505b)
 */
export async function getMovement(ownerId: string, id: string): Promise<Movement | null> {
  const rows = await db
    .select()
    .from(movement)
    .where(and(eq(movement.ownerId, ownerId), eq(movement.id, id)));
  const [mv] = rowsToState(ownerId, [], [], rows).movements;
  return mv ?? null;
}

/**
 * Inserta un movimiento ejecutando la mutación pura COMPARTIDA del dominio (addMovement — que para
 * type "transfer" delega en applyReserveOp, ADR-05) y persistiendo el DIFF COMPLETO de celdas
 * `actual` que la mutación produjo, en UNA transacción con bump de revision. Deja de asumir
 * "un movimiento = una celda": una operación De→A escribe hasta dos celdas (FR-1004); un fallo a
 * mitad revierte todo (sin estado parcial).
 * @param ownerId usuario autenticado
 * @param input datos del movimiento (validados en el borde por Zod antes de llegar aquí)
 * @returns { movement, revision } o null si el dominio rechazó (monto inválido, techo/piso, extremos inválidos)
 *
 * @aitri-trace FR-ID: FR-1004, US-ID: US-1004, AC-ID: AC-1004c, TC-ID: TC-TRF-304e
 */
export async function insertMovement(ownerId: string, input: NewMovement): Promise<InsertMovementResult> {
  // El cuerpo vive en `insertMovementWith`, que comparte con la puerta para agentes (feature
  // tony-ledger, NFR-3404): una sola secuencia de guardias para las dos vías. Aquí el plan es
  // trivial —el movimiento ya viene resuelto— y no hay salida temprana, así que el tipo no cambia.
  return (await insertMovementWith<never>(ownerId, () => ({ input }))) as InsertMovementResult;
}

/** Lo que devuelve registrar un movimiento. `null` = el dominio lo rechazó sin más detalle. */
export type InsertMovementResult =
  | { movement: Movement; revision: number }
  | { closedViolation: true }
  | { domainViolation: true; violations: ReserveWarning[] }
  | { periodMismatch: true; expected: PeriodKey | null }
  | { invalidTarget: true }
  | { noLedger: true }
  | null;

/**
 * El movimiento a registrar, decidido DESPUÉS de leer el estado y con la fila del libro bloqueada.
 * `origin` lo marca como registrado por un agente. `early` corta sin escribir: lo usa la puerta
 * para agentes cuando la referencia ya existe (FR-3409) o cuando no puede resolver el destino.
 */
export type InsertPlan<E> = { input: NewMovement; origin?: MovementOrigin } | { early: E };

/**
 * Registra un movimiento con la mutación pura del dominio y TODOS los guardias del servidor, en una
 * transacción con `FOR UPDATE` sobre la fila del libro. Es el cuerpo de `insertMovement` (la API
 * del navegador) y de la puerta para agentes: las dos vías aceptan y rechazan lo mismo porque
 * ejecutan este mismo código (NFR-3404).
 *
 * @param ownerId Usuario dueño del libro — nunca sale del cuerpo de la petición.
 * @param plan Recibe el estado guardado y la revisión, y devuelve el movimiento a registrar o una
 *   salida temprana. Corre DENTRO del bloqueo: lo que lea no puede cambiar antes de escribir.
 * @returns El movimiento y la revisión nueva, el motivo del rechazo, o `{ early }`.
 * @throws Si la base falla; la transacción revierte entera.
 *
 * @aitri-trace FR-ID: FR-3408, US-ID: US-3408, AC-ID: AC-3408a, TC-ID: TC-AGT-080h, TC-AGT-081h, TC-AGT-215h, TC-AGT-216f
 */
export async function insertMovementWith<E>(
  ownerId: string,
  plan: (prev: LedgerState, revision: number) => InsertPlan<E>
): Promise<InsertMovementResult | { early: E }> {
  return db.transaction(async (tx) => {
    const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    // BG-079 (d): un usuario que todavía no guardó su ledger no tiene dónde registrar. No es un fallo
    // del servidor —antes se lanzaba y salía como 500—, y el servidor tampoco siembra (FR-513).
    if (!head) return { noLedger: true as const };
    const cycles = await loadCyclesIn(tx, ownerId);

    // Cargar el estado del owner y correr la mutación pura del dominio (misma lógica que el cliente).
    const [nodeRows, cellRows, movementRows] = await Promise.all([
      tx.select().from(node).where(eq(node.ownerId, ownerId)),
      tx.select().from(amountCell).where(eq(amountCell.ownerId, ownerId)),
      tx.select().from(movement).where(eq(movement.ownerId, ownerId)).orderBy(asc(movement.createdAt)),
    ]);
    // Modelo v4 garantizado ANTES de operar: un ledger v3 sin migrar leería saldos como aportes
    // y aceptaría retiros del doble (hallazgo adversarial 4).
    const leido = rowsToState(ownerId, nodeRows, cellRows, movementRows);
    // BG-060: esta vía lee la base por su cuenta (no pasa por `loadStateInTx`), así que siembra aquí
    // el suelo de `createdAt` ANTES de que `ensureV4InTx` o `addMovement` creen movimientos.
    seedSeqFrom(leido);
    const base = await ensureV4InTx(tx, ownerId, head.dataVersion, leido);
    // BG-063: con la apertura guardada; sin ella, un aporte pagado con el saldo inicial no cabía.
    const conApertura: LedgerState = { ...base, ...openingFromRow(head) };
    const prev: LedgerState = cycles.versions.length > 0 ? { ...conApertura, cycles } : conApertura;
    // BG-064: un gasto o ingreso sobre una categoría que no existe, no es hoja o no es de su tipo se
    // rechaza con su propio motivo — el cliente tiene que poder distinguirlo de un monto inválido.
    const planeado = plan(prev, head.revision);
    if ("early" in planeado) return { early: planeado.early };
    const { input, origin } = planeado;
    if (input.type !== "transfer" && !movementTargetOk(prev.nodes, input)) return { invalidTarget: true as const };
    const cal = calendarOf(prev, input.period);
    // Feature ciclos (FR-2405, FR-2406, NFR-2408): el periodo tiene que ser el de la fecha (o el
    // ciclo que un ingreso abre dentro de la ventana). En ciclos la fecha es obligatoria.
    if (cal.mode === "cycle" && !input.date) return { periodMismatch: true as const, expected: null };
    // FR-3501: la validación usa una tabla que contiene también el mes de la fecha (un ingreso diferido
    // la tiene antes de su periodo); el calendario de arriba, el del cierre, no cambia de cotas.
    const calValida = input.date ? calendarOf(prev, input.period, input.date.slice(0, 7)) : cal;
    if (input.date && !isValidMovementPeriod(calValida, { type: input.type, period: input.period, date: input.date })) {
      let expected: PeriodKey | null = null;
      try { expected = cal.periodForDate(input.date); } catch { expected = null; }
      return { periodMismatch: true as const, expected };
    }
    // El rango activo se deriva del propio estado más el periodo del movimiento: el servidor no
    // tiene la preferencia de horizonte del cliente, y no la necesita — lo que valida son las
    // reglas del dominio sobre los periodos que existen (ADR-02).
    // EL GUARDIA, segunda via de escritura (FR-2003). insertMovement no pasa por saveLedger, asi
    // que si no se comprobara aqui quedaria un agujero — y es justo el que FR-2003 nombra primero:
    // «registrar un movimiento nuevo con periodo de un mes cerrado» (TC-CDM-033f).
    const closure = closureFromRow(head, cal);
    if (closure.closedThrough !== null) {
      const next0 = addMovement(prev, input, closureScope(prev, input.period));
      if (next0 !== prev && closedPeriodsViolated({ ...prev, closure }, next0).length > 0) {
        return { closedViolation: true as const };
      }
    }

    const next = addMovement(prev, input, closureScope(prev, input.period));
    if (next === prev) {
      // A un agente hay que decirle POR QUÉ (FR-3410): la regla y el límite son lo que le permite
      // contárselo al dueño. `addMovement` se traga el veredicto, así que se le pregunta otra vez a
      // la misma función que lo emitió. La API del navegador conserva su respuesta de siempre.
      if (origin && input.type === "transfer") {
        const r = applyReserveOp(prev, {
          from: input.from ?? AVAILABLE_ID, to: input.to ?? (input.subId ?? input.catId),
          period: input.period, amount: Number(input.amount),
        }, closureScope(prev, input.period));
        if ("rejected" in r) {
          if (r.rejected === "invalid_target") return { invalidTarget: true as const };
          if (!r.rejected.ok) {
            const { rule, period, leafId, limit } = r.rejected;
            return { domainViolation: true as const, violations: [{ rule, period, ...(leafId ? { leafId } : {}), limit }] };
          }
        }
      }
      return null; // rechazado por el dominio (monto/extremos inválidos o techo/piso)
    }

    // EL GUARDIA DE DOMINIO en la segunda vía (FR-2101). Un movimiento de tipo `transfer` ya venía
    // validado —`addMovement` delega en `applyReserveOp`, que aplica techo y piso y devuelve el
    // mismo estado al rechazar—, pero uno de INGRESO o GASTO no pasaba por ninguna comprobación:
    // ese era el agujero. Se juzga el estado resultante, no la operación, así que cubre las dos
    // clases con una sola llamada (TC-RES-016f).
    const scope = unionScope(prev, closureScope(prev, input.period), closureScope(next, input.period));
    const violations = worsenedBy(prev, next, scope);
    if (violations.length > 0) return { domainViolation: true as const, violations };

    // addMovement hace unshift: el nuevo va primero. La marca de origen la pone el servidor (FR-3413).
    const mv: Movement = origin ? { ...next.movements[0], origin } : next.movements[0];
    await tx.insert(movement).values({
      ownerId,
      id: mv.id,
      type: mv.type,
      catId: mv.catId,
      subId: mv.subId,
      target: mv.target,
      amount: mv.amount,
      period: mv.period,
      createdAt: mv.createdAt,
      date: mv.date ?? null,
      note: mv.note ?? null,
      fromId: mv.from ?? null,
      toId: mv.to ?? null,
      originRef: origin?.ref ?? null,
      agentTokenId: origin?.agentId ?? null,
      agentName: origin?.agentName ?? null,
    });
    // SOLO PRUEBAS: fuerza un fallo a mitad de la transacción para comprobar que revierte entera.
    // Paso propio: el de la reubicación de ciclos (`first_insert`) no debe cortar también esto.
    testFailAfter("movement_insert");

    // Upsert de TODAS las celdas `actual` cuyo valor cambió con la mutación (diff completo):
    // un gasto/ingreso toca una; una operación de reserva De→A, hasta dos (FR-1004).
    for (const [nodeId, months] of Object.entries(next.actuals)) {
      for (const [month, amount] of Object.entries(months)) {
        if (amount == null || prev.actuals[nodeId]?.[month as PeriodKey] === amount) continue;
        await tx
          .insert(amountCell)
          .values({ ownerId, nodeId, period: month, kind: "actual", amount })
          .onConflictDoUpdate({
            target: [amountCell.ownerId, amountCell.nodeId, amountCell.period, amountCell.kind],
            set: { amount },
          });
      }
    }

    const revision = head.revision + 1;
    await tx.update(ledger).set({ revision, updatedAt: new Date() }).where(eq(ledger.ownerId, ownerId));
    return { movement: mv, revision };
  });
}

// ── Feature diario-de-celda: editar y borrar un movimiento (FR-2505, FR-2506) ───────────────────

/** Lo que devuelven `updateMovement` y `removeMovement`. El éxito trae la revisión nueva. */
export type MovementWriteResult =
  | { ok: true; movement: Movement; revision: number }
  | { ok: false; notFound: true }
  | { ok: false; rejected: "unsupported_type" | "invalid_amount" | "invalid_target" | "period_mismatch" | "period_not_allowed" | "cell_already_changed" }
  | { ok: false; closedViolation: true; periods: PeriodKey[] }
  | { ok: false; negativeCell: true; cells: NegativeCell[] }
  | { ok: false; cellMismatch: true; cells: { nodeId: string; period: PeriodKey; cell: number; sum: number }[] }
  | { ok: false; domainViolation: true; violations: ReserveWarning[] };

/**
 * El cuerpo compartido de PATCH y DELETE: una transacción con `FOR UPDATE`, la mutación pura del
 * dominio y el mismo orden de validación que el PUT (ADR-02, TC-DDC-326e).
 *
 * EL ORDEN NO ES ARBITRARIO (TC-DDC-328e): dueño → tipo → CIERRE → lo que el cambio provoca. Un
 * movimiento de un mes cerrado se rechaza por estar cerrado, no por la celda que dejaría negativa:
 * «ese mes está cerrado» es una respuesta completa, y mandar al usuario a arreglar la celda sería
 * pedirle trabajo que no desbloquea nada.
 */
async function writeMovement(
  ownerId: string,
  id: string,
  mutar: (prev: LedgerState, cal: Calendar, scope: readonly PeriodKey[]) => MovementMutation
): Promise<MovementWriteResult> {
  return writeMovementWith(ownerId, (state) => state.movements.find((m) => m.id === id), mutar);
}

/**
 * BG-102: los periodos que una edición puede tocar, para `WriteMovementOpts.destino`: el pedido y, si
 * cambia la fecha, su mes y el periodo que el calendario le da. Son los mismos que el registro ya
 * añade al calendario (`calendarOf(prev, input.period, input.date.slice(0, 7))`); el periodo de la
 * fecha hace falta además del mes porque en ciclos puede ser el siguiente, y el rango que juzga la
 * edición tiene que contenerlo.
 *
 * @param prev Estado del dueño antes del cambio.
 * @param patch El periodo y la fecha pedidos (cualquiera puede faltar).
 * @returns Los periodos válidos, sin nulos; vacío si el cambio no mueve el movimiento.
 * @throws Nunca — una fecha que el calendario no ubica aporta solo su mes (y lo rechaza el dominio).
 */
export function editDestinations(prev: LedgerState, patch: { period?: PeriodKey; date?: string }): PeriodKey[] {
  const out: PeriodKey[] = patch.period ? [patch.period] : [];
  const mes = patch.date?.slice(0, 7);
  // El año acotado ANTES de construir el calendario, como en el registro: un «9999» no lo ensancha.
  if (!mes || !PERIOD_KEY.safeParse(mes).success) return out;
  out.push(mes as PeriodKey);
  try {
    const periodo = calendarOf(prev, mes as PeriodKey).periodForDate(patch.date!);
    if (PERIOD_KEY.safeParse(periodo).success) out.push(periodo);
  } catch {
    // Sin periodo para esa fecha: el dominio la rechaza con su motivo.
  }
  return out;
}

/** Lo que puede devolver la mutación pura que se le pasa a `writeMovementWith`. */
export type MovementMutation =
  | { state: LedgerState }
  | { rejected: "not_found" | "unsupported_type" | "invalid_amount" | "invalid_target" | "period_mismatch" | "period_not_allowed" | "cell_already_changed" }
  | { rejected: "negative_cell"; cells: NegativeCell[] }
  | { rejected: ReserveVerdict };

/** Lo que la puerta para agentes le pide de más al cuerpo compartido de editar y borrar. */
export interface WriteMovementOpts {
  /** Solo movimientos registrados por un agente; uno manual se contesta como inexistente (FR-3411). */
  soloDeAgente?: boolean;
  /** Admite movimientos de bolsillo: deshacer una reserva, un retiro o un mover (FR-3412). */
  bolsillos?: boolean;
  /**
   * Periodos a los que la mutación puede llevar el movimiento; se añaden al calendario y al rango que
   * la juzgan. BG-102: TODOS los que el cambio puede tocar —el pedido y el de la fecha nueva—, no uno.
   */
  destino?: (prev: LedgerState) => readonly (PeriodKey | null | undefined)[];
}

/**
 * El cuerpo de `writeMovement`, con el movimiento localizado por una función —por id, o por su
 * referencia de origen— dentro del estado del DUEÑO y con la fila del libro ya bloqueada. Lo usan
 * las dos vías: la API del navegador (por id, sin opciones: su comportamiento no cambia) y la
 * puerta para agentes (NFR-3404).
 *
 * @param ownerId Usuario dueño del libro.
 * @param localizar Devuelve el movimiento a tocar, o `undefined` si no está en esta cuenta.
 * @param mutar La mutación pura del dominio; recibe también el movimiento localizado.
 * @param opts Restricciones y permisos de la puerta para agentes.
 * @returns El movimiento resultante y la revisión nueva, o el motivo del rechazo.
 * @throws Si la base falla; la transacción revierte entera.
 *
 * @aitri-trace FR-ID: FR-3411, US-ID: US-3411, AC-ID: AC-3411a, TC-ID: TC-AGT-110h, TC-AGT-112f, TC-AGT-120h, TC-AGT-123f
 */
export async function writeMovementWith(
  ownerId: string,
  localizar: (state: LedgerState) => Movement | undefined,
  mutar: (prev: LedgerState, cal: Calendar, scope: readonly PeriodKey[], actual: Movement) => MovementMutation,
  opts: WriteMovementOpts = {}
): Promise<MovementWriteResult> {
  return db.transaction(async (tx) => {
    const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    if (!head) return { ok: false, notFound: true };
    // BG-063: con la apertura guardada, igual que el PUT y el POST.
    const prev = { ...(await loadStateInTx(tx, ownerId)), ...openingFromRow(head) };
    // FR-3506: el periodo de destino puede quedar más allá de los datos (un ingreso llevado a un ciclo
    // lejano); el calendario tiene que contenerlo para poder validarlo.
    // BG-102: con TODOS los periodos que el cambio puede tocar. Con uno solo, una fecha nueva lejos de
    // los datos quedaba fuera del calendario cuando además se pedía un periodo (o en el navegador, que
    // no pasaba la fecha): editar la rechazaba y registrar la misma fecha se aceptaba.
    const haciaDonde = (opts.destino?.(prev) ?? []).filter((p): p is PeriodKey => !!p && isPeriodKey(p));
    const cal = calendarOf(prev, ...haciaDonde);

    // Dueño: el movimiento se busca DENTRO del estado del owner, así que uno ajeno simplemente no
    // está — 404 indistinguible de inexistente, sin filtrar si existe en otra cuenta (NFR-2501).
    const actual = localizar(prev);
    if (!actual) return { ok: false, notFound: true };
    // FR-3411/FR-3412: un agente solo toca lo que registró un agente. Lo manual, para él, no existe:
    // el mismo 404 que un id inventado, sin decir cuál de las dos cosas pasó.
    if (opts.soloDeAgente && !actual.origin) return { ok: false, notFound: true };
    const id = actual.id;

    // TIPO antes que CIERRE (TC-DDC-328e), y el orden tiene consecuencia: un movimiento de bolsillo
    // en un mes cerrado no se edita por aquí NI aunque se reabra el mes, así que responder «mes
    // cerrado» mandaría al usuario a reabrirlo para nada. Lo primero que se le dice es lo que de
    // verdad le bloquea.
    if (actual.type === "transfer" && !opts.bolsillos) return { ok: false, rejected: "unsupported_type" };

    // CIERRE, antes que nada de lo que el cambio provoque. Se mira el periodo DE ORIGEN aquí; el de
    // destino lo caza `closedPeriodsViolated` más abajo, sobre el estado ya mutado.
    const closure = closureFromRow(head, cal);
    if (isClosed(closure, actual.period)) {
      return { ok: false, closedViolation: true, periods: [actual.period] };
    }

    const scope = haciaDonde.reduce(
      (acc, p) => unionScope(prev, acc, closureScope(prev, p)), closureScope(prev, actual.period));
    const res = mutar(prev, cal, scope, actual);
    if ("rejected" in res) {
      if (res.rejected === "not_found") return { ok: false, notFound: true };
      if (res.rejected === "negative_cell") {
        return { ok: false, negativeCell: true, cells: "cells" in res ? res.cells : [] };
      }
      // Un veredicto de reserva (techo, piso, déficit): la misma forma que ya emite el guardia.
      if (typeof res.rejected === "object") {
        if (res.rejected.ok) return { ok: false, rejected: "invalid_target" };
        const { rule, period, leafId, limit } = res.rejected;
        return { ok: false, domainViolation: true, violations: [{ rule, period, ...(leafId ? { leafId } : {}), limit }] };
      }
      return { ok: false, rejected: res.rejected };
    }
    const next = res.state;

    // El mismo guardia estructural del PUT: caza mover un movimiento HACIA un mes cerrado y también
    // cambiarle solo la nota, la fecha o el kind dentro de uno (FR-2507, `diffMovements`).
    //
    // ESTE COMENTARIO ERA FALSO cuando se escribió (EP-03): `diffMovements` no comparaba esos tres
    // campos, así que el guardia NO cazaba esos cambios. Los casos de esta ruta pasaban por otra
    // razón —la comprobación de cierre de arriba rechaza por el periodo de ORIGEN antes de llegar
    // aquí—, de modo que el agujero solo era alcanzable por el PUT del snapshot. Se tapó en EP-04
    // añadiendo los tres campos a la comparación (TC-DDC-137f, 2026-09-17).
    const violated = closedPeriodsViolated({ ...prev, closure }, next);
    if (violated.length > 0) return { ok: false, closedViolation: true, periods: violated };

    const juicio = unionScope(prev, scope, closureScope(next, actual.period));
    const descuadres = worsenedCellMismatches(prev, next, juicio);
    if (descuadres.length > 0) return { ok: false, cellMismatch: true, cells: descuadres };

    const violations = worsenedBy(prev, next, juicio);
    if (violations.length > 0) return { ok: false, domainViolation: true, violations };

    // Persistir: la fila del movimiento y el DIFF de celdas que la mutación produjo. Editar puede
    // tocar DOS celdas (origen y destino) y borrar una; el diff las cubre sin saber cuál es cuál.
    const mv = next.movements.find((m) => m.id === id);
    if (mv) {
      await tx.update(movement).set({
        type: mv.type, catId: mv.catId, subId: mv.subId, target: mv.target,
        amount: mv.amount, period: mv.period, date: mv.date ?? null, note: mv.note ?? null,
      }).where(and(eq(movement.ownerId, ownerId), eq(movement.id, id)));
    } else {
      await tx.delete(movement).where(and(eq(movement.ownerId, ownerId), eq(movement.id, id)));
    }

    for (const [nodeId, months] of Object.entries(next.actuals)) {
      for (const [month, amount] of Object.entries(months)) {
        if (amount == null || prev.actuals[nodeId]?.[month as PeriodKey] === amount) continue;
        await tx
          .insert(amountCell)
          .values({ ownerId, nodeId, period: month, kind: "actual", amount })
          .onConflictDoUpdate({
            target: [amountCell.ownerId, amountCell.nodeId, amountCell.period, amountCell.kind],
            set: { amount },
          });
      }
    }

    const revision = head.revision + 1;
    await tx.update(ledger).set({ revision, updatedAt: new Date() }).where(eq(ledger.ownerId, ownerId));
    return { ok: true, movement: mv ?? actual, revision };
  });
}

/**
 * Edita un movimiento del usuario: monto, nota, fecha y categoría (FR-2505).
 *
 * El `kind` guardado NO se toca y es lo que juzga el monto: un ajuste puede pasar a negativo, un
 * movimiento manual nunca (TC-DDC-077e, TC-DDC-097f).
 *
 * @param ownerId Usuario autenticado — nunca sale del cuerpo de la petición.
 * @param id Movimiento a editar.
 * @param patch Campos a cambiar (validados en el borde por Zod).
 * @returns El movimiento ya editado y la revisión nueva, o el motivo del rechazo.
 *
 * @aitri-trace FR-ID: FR-2505, US-ID: US-2505, AC-ID: AC-2505a, TC-ID: TC-DDC-095h, TC-DDC-091f, TC-DDC-302f
 */
export async function updateMovement(
  ownerId: string, id: string, patch: MovementPatch
): Promise<MovementWriteResult> {
  // FR-3504: un periodo pedido explícitamente puede estar fuera de los datos: se añade al rango que
  // juzga la edición (sin esto, «2027-06» sin datos sería «fuera de rango»). BG-102: y la FECHA nueva
  // también, con su mes y su periodo, como ya hacía el registro.
  const destino = (prev: LedgerState) => editDestinations(prev, patch);
  return writeMovementWith(ownerId, (state) => state.movements.find((m) => m.id === id),
    (prev, cal, scope) => editMovement(prev, id, patch, cal, scope), { destino });
}

/**
 * Borra un movimiento del usuario (FR-2506). La celda baja lo que él aportaba; borrar un ajuste
 * negativo la SUBE, que es como se deshace una corrección de más (TC-DDC-121e).
 *
 * @aitri-trace FR-ID: FR-2506, US-ID: US-2506, AC-ID: AC-2506a, TC-ID: TC-DDC-114e, TC-DDC-117f, TC-DDC-303f
 */
export async function removeMovement(ownerId: string, id: string): Promise<MovementWriteResult> {
  return writeMovement(ownerId, id, (prev) => deleteMovement(prev, id));
}

// ── Feature cierre-de-mes ────────────────────────────────────────────────────────────────────────

export type ClosureResult =
  | { ok: true; revision: number; closure: Closure }
  | { ok: false; conflict: true; revision: number }
  | { ok: false; rejected: "not_closable" | "nothing_closed" | "already_reopened" }
  /** Feature diario-de-celda (FR-2512): el mes que toca cerrar tiene celdas descuadradas. Viajan
   *  NOMBRADAS: «no se puede cerrar» sin decir cuáles manda al usuario a buscarlas una por una. */
  | { ok: false; rejected: "unbalanced_cells"; period: PeriodKey; cells: { nodeId: string; name: string }[] };

/**
 * Cierra el mes cerrable del usuario. El CLIENTE NO PROPONE cuál: el servidor lo deriva.
 *
 * Que la petición no lleve el periodo no es un detalle de comodidad — es lo que hace que un cierre
 * fuera de orden NO SEA EXPRESABLE en el protocolo (FR-2002, TC-CDM-022f). Misma filosofía que la
 * frontera escalar: preferir lo indecible a lo vigilado.
 *
 * @aitri-trace FR-ID: FR-2002, US-ID: US-2002, AC-ID: AC-2005, TC-ID: TC-CDM-010h, TC-CDM-023f, TC-CDM-081h
 */
export async function closeMonthFor(
  ownerId: string,
  baseRevision: number,
  /** Un periodo («YYYY-MM») o, desde la feature ciclos, «hoy» como fecha ISO («YYYY-MM-DD»): el
   *  periodo en curso se deriva del calendario del dueño (FR-2409, FLAG-2). */
  currentPeriodOrToday: string
): Promise<ClosureResult> {
  return db.transaction(async (tx) => {
    const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    const current = head?.revision ?? 0;
    if (!head || current !== baseRevision) return { ok: false, conflict: true, revision: current };

    const state = await loadStateInTx(tx, ownerId);
    // El SERVIDOR no conoce el horizonte del navegador (es preferencia de presentación, ADR-06):
    // valida sobre los periodos que REALMENTE existen más el mes en curso, igual que serverScope.
    const esPeriodo: boolean = isPeriodKey(currentPeriodOrToday);
    const cal = calendarOf(state, esPeriodo ? currentPeriodOrToday : currentPeriodOrToday.slice(0, 7));
    const currentPeriod: PeriodKey = esPeriodo ? currentPeriodOrToday : currentPeriodFor(cal, currentPeriodOrToday);
    // cierre-coherente (FR-2701): `loadStateInTx` NO carga el mes de inicio, así que sin esta línea el
    // estado con el que se cierra no lo conocería y anclar en él sería un cambio INERTE (riesgo alto del
    // TRD). Sale de la fila `ledger` que esta transacción ya tiene bloqueada.
    const conCierre = { ...state, closure: closureFromRow(head, cal), ...openingFromRow(head) };
    const res = closeMonth(conCierre, currentPeriod, closureScope(conCierre, currentPeriod));
    if (!res.ok) return { ok: false, rejected: res.reason };

    // FR-2512: un mes con celdas descuadradas NO se cierra. Va aquí y no antes porque hasta esta
    // línea no se sabe QUÉ mes se cierra —lo deriva el servidor, el cliente no lo propone— y la
    // regla es sobre ESE mes: un descuadre en uno posterior no bloquea, porque todavía se puede
    // arreglar. Y va antes de la primera escritura: el rechazo no deja rastro (TC-DDC-215f).
    //
    // Reabrir NO pasa por aquí a propósito (TC-DDC-216f): la regla es del cierre. Bloquear la
    // reapertura por descuadres dejaría al usuario sin la única vía que tiene para arreglarlos.
    const bloqueantes = closeBlockers(conCierre, res.closed, closureScope(conCierre, currentPeriod));
    if (bloqueantes.length > 0) {
      return { ok: false, rejected: "unbalanced_cells", period: res.closed, cells: bloqueantes };
    }

    const revision = current + 1;
    await tx
      .update(ledger)
      .set({
        revision,
        updatedAt: new Date(),
        closedThrough: res.closure.closedThrough,
        reopenedPeriod: res.closure.reopened,
        ...baselineColumns(res.closure),
      })
      .where(eq(ledger.ownerId, ownerId));
    // Dentro de la MISMA transacción: no existe un cierre sin rastro (TC-CDM-056f).
    await tx.insert(closureEvent).values({ ownerId, period: res.closed, action: "close" });
    return { ok: true, revision, closure: res.closure };
  });
}

/** Resultado de declarar la apertura (FR-2201/FR-2202/FR-2207). */
export type StartResult =
  | { ok: true; revision: number; startMonth: PeriodKey; openingBalance: number | null }
  | { ok: false; conflict: true; revision: number }
  | { ok: false; rejected: "month_closed"; period: PeriodKey }
  | { ok: false; rejected: "would_orphan"; periods: PeriodKey[] }
  | { ok: false; rejected: "not_in_calendar" };

/**
 * Declara el MES DE INICIO y el SALDO INICIAL del usuario, en una sola operacion y una sola
 * transaccion (ADR-02 del TRD).
 *
 * POR QUE UN ENDPOINT PROPIO Y NO EL PUT DEL SNAPSHOT. Las dos reglas de abajo son invariantes de
 * dominio, y NFR-2205 exige que se evaluen en el SERVIDOR. El proyecto tiene el contraejemplo
 * abierto: BG-002 documenta que `PUT /api/v1/ledger` acepta cualquier snapshot sin validar los
 * invariantes porque «la regla vive SOLO en el navegador». Aqui no se repite.
 *
 * Las dos reglas, ambas dentro de la transaccion y con la fila bloqueada:
 *   1. FR-2205 — el mes de inicio VIGENTE (el declarado o, sin declaración, el primero con datos) y
 *      el PROPUESTO tienen que estar abiertos (BG-065). Cambiar la apertura recalcula toda la serie
 *      hacia adelante, incluidos meses que el usuario dio por buenos al cerrarlos.
 *   2. FR-2206 — mover el inicio hacia adelante no puede dejar meses con datos fuera del historial.
 *      Se impide, no se avisa: es el mismo principio de «cero perdida silenciosa» del borrado de
 *      categorias.
 *
 * @param ownerId        El usuario, tomado SIEMPRE de la sesion — nunca del cuerpo.
 * @param baseRevision   La revision que el cliente cree vigente (lock optimista).
 * @param startMonth     El mes de inicio propuesto, ya validado en forma por `startPutSchema`.
 * @param openingBalance El saldo de apertura, o null para «no traigo dinero previo».
 * @returns El resultado discriminado; nunca lanza por una regla de negocio.
 * @throws Solo errores de infraestructura de la base (los propaga la transaccion).
 *
 * @aitri-trace FR-ID: FR-2207, US-ID: US-2207, AC-ID: AC-2219, TC-ID: TC-MSI-041f, TC-MSI-051f, TC-MSI-060h, TC-MSI-061f
 */
export async function saveStartFor(
  ownerId: string,
  baseRevision: number,
  startMonth: PeriodKey,
  openingBalance: number | null
): Promise<StartResult> {
  return db.transaction(async (tx) => {
    const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    const current = head?.revision ?? 0;
    if (!head || current !== baseRevision) return { ok: false, conflict: true, revision: current };

    // `loadStateInTx` no adjunta la apertura: se toma de la fila ancla, que es la vigente.
    const state = { ...(await loadStateInTx(tx, ownerId)), ...openingFromRow(head) };
    const closure = closureFromRow(head, calendarOf(state));

    // BG-103: el mes de inicio tiene que ser una clave del calendario del dueño. `startPutSchema` solo
    // mira la forma, y esa admite la «t» de una transición: en modo mes «2026-05t» no existe, la
    // apertura lo comparaba tal cual (contaba 0) y activar ciclos después chocaba con
    // `cycle_cfg_restore_ck` (500). En ciclos, una transición que el calendario sí tiene es legítima
    // (TC-CIC-114f). Es la misma comprobación que `resolvePeriod` hace en la puerta del agente.
    const mes = monthOf(startMonth);
    if (!calendarOf(state, mes).keys(mes, mes).includes(startMonth)) {
      return { ok: false, rejected: "not_in_calendar" };
    }

    // Regla 1 (FR-2205). Lo que el cierre protege es la serie ya congelada. BG-065: antes solo se
    // miraba el mes DECLARADO, y sin declaración la regla no corría — con meses cerrados, declarar
    // por primera vez movía sus saldos. Ahora se juzgan el inicio efectivo y el propuesto.
    const bloqueante = closedStartBlocker(state, closure, startMonth);
    if (bloqueante !== null) {
      return { ok: false, rejected: "month_closed", period: bloqueante };
    }

    // Regla 2 (FR-2206). Mover hacia atras nunca huerfana nada: no habra ningun periodo anterior al
    // candidato. BG-085: solo cuentan los datos que el cambio saca del historial; los que ya estaban
    // antes del inicio (FR-1906, historia desde BG-054) no, o el saldo inicial no se podria editar.
    const huerfanos = newlyOrphanedByStart(state, startMonth);
    if (huerfanos.length > 0) {
      return { ok: false, rejected: "would_orphan", periods: huerfanos };
    }

    const revision = current + 1;
    await tx
      .update(ledger)
      .set({ revision, updatedAt: new Date(), startMonth, openingBalance })
      .where(eq(ledger.ownerId, ownerId));
    return { ok: true, revision, startMonth, openingBalance };
  });
}

/**
 * Reabre el último mes cerrado. Uno a la vez: hay que volver a cerrarlo antes de reabrir otro, y
 * al cerrarlo el último cerrado vuelve a ser el mismo — así que un mes más antiguo nunca queda al
 * alcance (FR-2005/ADR-13, TC-CDM-053e).
 *
 * @aitri-trace FR-ID: FR-2005, US-ID: US-2005, AC-ID: AC-2015, TC-ID: TC-CDM-050h, TC-CDM-052f, TC-CDM-054f, TC-CDM-056f
 */
export async function reopenMonthFor(ownerId: string, baseRevision: number): Promise<ClosureResult> {
  return db.transaction(async (tx) => {
    const [head] = await tx.select().from(ledger).where(eq(ledger.ownerId, ownerId)).for("update");
    const current = head?.revision ?? 0;
    if (!head || current !== baseRevision) return { ok: false, conflict: true, revision: current };

    const state = await loadStateInTx(tx, ownerId);
    const cal = calendarOf(state);
    const conCierre = { ...state, closure: closureFromRow(head, cal), ...openingFromRow(head) };
    // El rango entra como parámetro (ADR-02) y es el MISMO que usa el cierre (`closureScope`, feature
    // cierre-coherente): la línea de base se calcula sobre los periodos que REALMENTE existen más el mes de
    // inicio declarado, no sobre el horizonte del navegador, que el servidor no conoce. Si cerrar y reabrir
    // usaran rangos distintos, la línea de base saldría de otra serie.
    const res = reopenMonth(conCierre, closureScope(conCierre), cal.prev);
    if (!res.ok) return { ok: false, rejected: res.reason };

    const revision = current + 1;
    await tx
      .update(ledger)
      .set({
        revision,
        updatedAt: new Date(),
        closedThrough: res.closure.closedThrough,
        reopenedPeriod: res.closure.reopened,
        ...baselineColumns(res.closure),
      })
      .where(eq(ledger.ownerId, ownerId));
    await tx.insert(closureEvent).values({ ownerId, period: res.reopened, action: "reopen" });
    return { ok: true, revision, closure: res.closure };
  });
}

export interface ClosureEventRow {
  period: PeriodKey;
  action: "close" | "reopen";
  at: string;
}

export const CLOSURE_EVENTS_LIMIT = 200;

export interface ClosureEventPage {
  events: ClosureEventRow[];
  /** true si hay más historia de la que cabe en el tope: se DECLARA, no se oculta (TC-CDM-116e). */
  truncated: boolean;
}

/**
 * El rastro del usuario, más reciente primero. Solo lectura y SIEMPRE filtrado por su ownerId.
 *
 * Es lo que alimenta el historial que el usuario consulta (FR-2011). Sin paginación a propósito: un
 * producto de usuario único cierra ~12 veces al año, así que 200 filas son más de una década. Al
 * llegar al tope se devuelve `truncated: true` — mentir por omisión sería peor que el tope.
 *
 * El desempate por `id` no es cosmético: dos eventos del mismo instante dejarían el orden
 * indeterminado con `at` a solas, y el historial cambiaría de forma entre dos lecturas iguales.
 *
 * @aitri-trace FR-ID: FR-2005, US-ID: US-2005, AC-ID: AC-2018, TC-ID: TC-CDM-055h
 * @aitri-trace FR-ID: FR-2011, US-ID: US-2011, AC-ID: AC-2035, TC-ID: TC-CDM-110h, TC-CDM-111e, TC-CDM-112e, TC-CDM-116e
 */
export async function getClosureEvents(
  ownerId: string,
  limit = CLOSURE_EVENTS_LIMIT
): Promise<ClosureEventPage> {
  // Se pide UNA fila de más: si vuelve, hay historia más allá del tope. Es la forma barata de
  // saberlo sin un COUNT(*) aparte.
  const rows = await db
    .select()
    .from(closureEvent)
    .where(eq(closureEvent.ownerId, ownerId))
    .orderBy(desc(closureEvent.at), desc(closureEvent.id))
    .limit(limit + 1);
  const truncated = rows.length > limit;
  return {
    truncated,
    events: rows.slice(0, limit).map((r) => ({
      period: r.period as PeriodKey,
      action: r.action === "reopen" ? "reopen" : "close",
      at: r.at.toISOString(),
    })),
  };
}
