// @aitri-trace domain:movementEditVerdict — features diario-de-celda (FR-2505) y presupuesto-movil (FR-3107), ADR-03.
//
// Módulo:       src/domain/movementEditVerdict.ts
// Propósito:    El ENSAYO de una edición en curso: qué se guardaría, qué lo impide y a qué periodo
//               pasaría el movimiento. Vivía dentro de `MovementEditor` (escritorio); se extrajo, sin
//               cambiar una sola regla, para que la pantalla de edición del teléfono decida con la
//               MISMA función. No es una validación paralela: corre la mutación real del dominio.
// Dependencias: ./adjust, ./closure, ./cycles, ./reserve (CELL_NOTE_MAX), ../lib/money.

import { amountInputError, parsePesos } from "../lib/money";
import {
  deleteMovement, editMovement,
  type DeleteMovementResult, type EditResult, type MovementPatch, type NegativeCell,
} from "./adjust";
import { isClosed } from "./closure";
import { countsInOptions, isDeferred, proposeOpeningCycle, type Calendar } from "./cycles";
import { comparePeriods } from "./periods";
import { CELL_NOTE_MAX } from "./reserve";
import type { LedgerState, Movement, PeriodKey } from "./types";

/** Lo que el usuario tiene escrito en el formulario, tal cual, sin interpretar. */
export interface MovementDraft {
  /** Texto del campo de monto. Un ajuste admite un «-» inicial. */
  amount: string;
  note: string;
  /** «YYYY-MM-DDTHH:mm». */
  date: string;
  /** Id de la hoja destino. */
  target: string;
  /**
   * FR-2406: contar el ingreso en el ciclo que abre su día de pago. Solo pesa si la fecha escrita cae
   * en la ventana del pago adelantado y no hay `period`. Sin ninguno de los dos, se aplica FR-3504.
   */
  countInOpening?: boolean;
  /** FR-3503: el periodo donde el usuario eligió contar el movimiento («Cuenta en»). Manda. */
  period?: PeriodKey;
}

/** Motivos de rechazo del ensayo que NO son una celda negativa. */
type OtherReject = Exclude<
  Extract<EditResult | DeleteMovementResult, { rejected: string }>["rejected"],
  "negative_cell"
>;

interface VerdictBase {
  /** Monto ya interpretado, con su signo. */
  amount: number;
  /** Mensaje de monto no entero, o null. */
  amountError: string | null;
  noteTooLong: boolean;
  /**
   * Lo escrito es un CERO (FR-2505: cero elimina): guardar sería borrar. Un signo suelto o el vacío no lo
   * son (BG-104): son una entrada incompleta.
   */
  erase: boolean;
  /** El cambio que se enviaría a `editMovement`. */
  patch: MovementPatch;
  /** Primera celda que quedaría por debajo de cero, si el ensayo se rechaza por eso. */
  negative: NegativeCell | null;
  /** Otro motivo de rechazo del ensayo, o null. */
  otherReject: OtherReject | null;
  /**
   * Periodo en el que quedaría el movimiento: el de la fecha escrita, o el ciclo que abre si el
   * ingreso se cuenta ahí (FR-2406). null si la fecha no cae en ningún periodo.
   */
  targetPeriod: PeriodKey | null;
  /** Periodo de la fecha escrita, sin la propuesta; null si no cae en ninguno. */
  datePeriod: PeriodKey | null;
  /** FR-2406: el ciclo que abre el pago, si la fecha escrita cae en su ventana; si no, null. */
  openingProposal: PeriodKey | null;
  /** FR-2406: con la propuesta a la vista, si el ingreso quedaría contado en el ciclo que abre. */
  countsInOpening: boolean;
  /**
   * FR-3502 / FR-3503: los periodos que el selector «Cuenta en» ofrece para la fecha escrita: el de la
   * fecha y, para un ingreso, los siguientes activos; incluye el periodo actual si queda más lejos.
   */
  countsInOptions: PeriodKey[];
  /** El periodo donde está HOY el movimiento está cerrado: no se puede sacar de ahí. */
  sourceClosed: boolean;
  /** Periodo al que PASARÍA el movimiento si cambia; null si se queda donde está. */
  movesTo: PeriodKey | null;
  /** El periodo de destino está cerrado. */
  targetClosed: boolean;
  /** El cambio se puede guardar tal como está. */
  canSave: boolean;
}

/** Veredicto de una edición en curso. */
export type EditVerdict = VerdictBase &
  (
    | { kind: "invalid"; reason: "amount" | "note" | "closed_target"; dry: null }
    | { kind: "delete"; dry: DeleteMovementResult }
    | { kind: "edit"; dry: EditResult }
  );

/**
 * Ensaya una edición y dice qué pasaría.
 *
 * Con el monto en 0 el ensayo es el del BORRADO —la misma función de la papelera—, para que las dos
 * vías den el mismo veredicto (FR-2505: cero elimina). El destino cerrado se comprueba aquí porque
 * `editMovement` es dominio puro y no conoce la frontera de cierre (FR-2507).
 *
 * «Sin cambios» NO forma parte del veredicto: escritorio no tiene esa regla. Quien la necesite la
 * calcula comparando el borrador con los valores iniciales.
 *
 * @param state Estado del ledger.
 * @param movement Movimiento que se edita.
 * @param draft Lo escrito en el formulario.
 * @param cal Calendario vigente (mes o ciclo).
 * @param periods Periodos activos.
 * @returns El veredicto; `canSave` resume si el botón principal debe estar habilitado.
 * @throws Nunca. Una fecha que no cae en ningún periodo deja `targetPeriod` en null.
 *
 * @aitri-trace FR-ID: FR-3107, US-ID: US-3107, AC-ID: AC-3119, TC-ID: TC-PMV-065h, TC-PMV-066f, TC-PMV-067e
 * @aitri-trace FR-ID: FR-3503, US-ID: US-3503, AC-ID: AC-3503a, TC-ID: TC-ICF-020h, TC-ICF-022e, TC-ICF-106f
 */
export function movementEditVerdict(
  state: LedgerState, movement: Movement, draft: MovementDraft, cal: Calendar, periods: readonly PeriodKey[]
): EditVerdict {
  const isAdjustment = movement.kind === "adjustment";
  // BG-076 (FR-207): un monto que no es entero en pesos se rechaza con su mensaje. El «−» inicial de
  // un ajuste sigue siendo válido: es el único movimiento que puede ser negativo (FR-2504).
  const sign = isAdjustment && draft.amount.startsWith("-") ? -1 : 1;
  const unsigned = isAdjustment ? draft.amount.replace(/^-/, "") : draft.amount;
  const amountError = amountInputError(unsigned);
  const amount = sign * parsePesos(draft.amount);
  const noteTooLong = draft.note.length > CELL_NOTE_MAX;
  // BG-104: sin el signo tiene que quedar una cifra. Un «-» suelto (o el «-» con que empieza «-500»)
  // validaba la cadena vacía y daba −0, que contaba como borrar: un Enter a medio teclear lo eliminaba.
  // Tampoco es un cero lo mal escrito («,», « - »): parsePesos lo lee como 0, pero nadie escribió cero.
  const complete = unsigned.trim() !== "";
  const erase = complete && !amountError && amount === 0;
  const amountOk =
    complete && !amountError && Number.isInteger(amount) && (erase || (isAdjustment ? amount !== 0 : amount >= 1));

  // FR-2406 / BG-099 / BG-110 / FR-3504. El periodo NO se rederiva de la fecha a ciegas: un ingreso
  // contado en un ciclo posterior tiene su fecha antes, y rederivarlo lo daba por «mudanza» aunque nadie
  // tocara la fecha (con ese ciclo cerrado, ni el monto se podía corregir). Se resuelve con la misma regla
  // que aplica `editMovement`: lo elegido manda; sin elección, la misma fecha conserva el periodo, y una
  // fecha nueva conserva un periodo diferido mientras siga cabiendo.
  let datePeriod: PeriodKey | null = null;
  try {
    datePeriod = cal.periodForDate(draft.date);
  } catch {
    datePeriod = null;
  }
  const openingProposal = datePeriod !== null ? proposeOpeningCycle(cal, movement.type, draft.date) : null;
  const sameDate = draft.date === movement.date;
  const implicit: PeriodKey | null = sameDate
    ? movement.period
    : datePeriod !== null && isDeferred(cal, movement) && comparePeriods(movement.period, datePeriod) >= 0
      ? movement.period
      : datePeriod;
  const targetPeriod: PeriodKey | null =
    draft.period !== undefined
      ? draft.period
      : draft.countInOpening !== undefined && openingProposal !== null
        ? (draft.countInOpening ? openingProposal : datePeriod)
        : implicit;
  const countsInOpening = openingProposal !== null && targetPeriod === openingProposal;

  const options = countsInOptions(cal, movement.type, draft.date, periods);
  if (movement.type === "income" && datePeriod !== null && !options.includes(movement.period)
    && comparePeriods(movement.period, datePeriod) > 0) options.push(movement.period);

  // El periodo viaja explícito solo cuando hace falta: un ingreso que cambia de periodo o de fecha.
  // Sin cambios, `editMovement` lo conserva; así abrir y guardar no envía nada que discutir.
  const sendPeriod = movement.type === "income" && targetPeriod !== null && (targetPeriod !== movement.period || !sameDate);
  const patch: MovementPatch = {
    amount,
    note: draft.note.trim() === "" ? null : draft.note,
    date: draft.date,
    ...(draft.target !== movement.target ? { catId: draft.target } : {}),
    ...(sendPeriod ? { period: targetPeriod } : {}),
  };

  const dry = amountOk && !noteTooLong
    ? (erase ? deleteMovement(state, movement.id) : editMovement(state, movement.id, patch, cal, periods))
    : null;
  const rejected = dry && "rejected" in dry ? dry : null;
  const negative = rejected && rejected.rejected === "negative_cell" ? rejected.cells[0] : null;
  const otherReject = rejected && rejected.rejected !== "negative_cell" ? rejected.rejected : null;

  const sourceClosed = isClosed(state.closure, movement.period);
  const changesPeriod = targetPeriod !== null && targetPeriod !== movement.period;
  const targetClosed = targetPeriod !== null && changesPeriod && isClosed(state.closure, targetPeriod);
  const canSave = amountOk && !noteTooLong && !targetClosed && dry !== null && !("rejected" in dry);

  const base: VerdictBase = {
    amount, amountError, noteTooLong, erase, patch, negative, otherReject, targetPeriod, datePeriod, openingProposal, countsInOpening,
    countsInOptions: options, sourceClosed, movesTo: changesPeriod ? targetPeriod : null, targetClosed, canSave,
  };
  if (!amountOk) return { ...base, kind: "invalid", reason: "amount", dry: null };
  if (noteTooLong) return { ...base, kind: "invalid", reason: "note", dry: null };
  if (targetClosed) return { ...base, kind: "invalid", reason: "closed_target", dry: null };
  return erase
    ? { ...base, kind: "delete", dry: dry as DeleteMovementResult }
    : { ...base, kind: "edit", dry: dry as EditResult };
}
