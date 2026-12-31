"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NodeType } from "@/domain/types";
import { useLedgerStore, useActivePeriods, useCalendar } from "@/state/store";
import { AVAILABLE_ID, applyReserveOp, isAvailable, labelOfEnd, maxWithdrawal, reserveHeadroom } from "@/domain/reserve";
import { parsePesos } from "@/lib/money";
import { nowForInput, periodKeyFromDate } from "@/lib/date";
import { countsInOptions, proposeOpeningCycle } from "@/domain/cycles";
import { isClosed } from "@/domain/closure";
import { comparePeriods, periodLabel } from "@/domain/periods";
import type { PeriodKey } from "@/domain/types";
import { movementTargetOk } from "@/domain/mutations";
import { cycleLabel } from "../cycleText";
import { money } from "@/components/format";
import { blockMessage } from "@/components/reserveText";
import { AmountDisplay } from "./AmountDisplay";
import { TypeToggle } from "./TypeToggle";
import { CategoryRow, type LeafSelection } from "./CategoryRow";
import { ReserveRow, type ReserveEnds } from "./ReserveRow";
import { DateTimeField } from "./DateTimeField";
import { OpeningCycleChoice } from "./OpeningCycleChoice";
import { CountsInSelect } from "./CountsInSelect";
import { NoteField } from "./NoteField";
import { SaveButton } from "./SaveButton";
import { ConfirmOverlay } from "./ConfirmOverlay";

const CONFIRM_MS = 2000;

/**
 * Orquestador del registro móvil rediseñado (reemplaza MovementForm en ≤760px). Compone monto,
 * tipo (color propagado), categorías de la jerarquía, fecha, nota, guardado y overlay. GUARDA con
 * la semántica de datos existente (suma a Ejecutado + roll-ups); el `month` se deriva de la fecha.
 *
 * Feature transferencias (FR-1005): el tipo Reserva reemplaza el selector de categorías por las
 * filas De→A (saldos visibles, máximo/margen junto al monto, De=A imposible), guarda vía la
 * operación atómica del dominio (modelo v4: guardar suma el aporte a la celda del mes y
 * journaliza; sacar solo journaliza).
 *
 * @aitri-trace FR-ID: FR-207, US-ID: US-207, AC-ID: AC-207, TC-ID: TC-SUT-220h
 * @aitri-trace FR-ID: FR-1005, US-ID: US-1005, AC-ID: AC-1005, TC-ID: TC-TRF-105h, TC-TRF-205h
 */
export function Register() {
  const data = useLedgerStore((s) => s.data);
  const periods = useActivePeriods();
  const nodes = data.nodes;
  const add = useLedgerStore((s) => s.addMovement);

  const [type, setType] = useState<NodeType>("expense");
  const [rawAmount, setRawAmount] = useState("");
  // BG-107: lo tecleado no es un monto entero (una coma): el campo lo dice y aquí no se guarda la última
  // cifra válida que quedó por detrás. El campo lo retira solo cuando el monto se reinicia.
  const [amountInvalid, setAmountInvalid] = useState(false);
  const [sel, setSel] = useState<LeafSelection | null>(null);
  const [ends, setEnds] = useState<ReserveEnds>({ from: null, to: null });
  const [date, setDate] = useState("");
  const [note, setNote] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ amount: number; type: NodeType; summary?: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDate(nowForInput());
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  // BG-108: el registro sigue montado (MobileShell lo esconde, no lo desmonta), así que la fecha fijada
  // al montar se quedaba vieja: abierto el 30 a las 23:50 y usado el 1 a las 08:00, el gasto caía el 30,
  // en el mes anterior. Mientras el usuario no ELIJA la fecha, la de por defecto sigue a «ahora»: al
  // volver a la pestaña o a la ventana, y al tocar o teclear en el formulario (el toque de «Guardar» se
  // atiende antes de su clic, así que se guarda con la fecha de ese momento y la pantalla la muestra).
  // No se recalcula al guardar sin más: lo que se guarda tiene que ser lo que se ve, y la fecha decide
  // el periodo, el cierre y el cupo que el formulario ya juzgó. Una fecha elegida a mano no se toca.
  const dateChosen = useRef(false);
  const followNow = useCallback(() => {
    if (dateChosen.current) return;
    const now = nowForInput();
    setDate((d) => (d === now ? d : now));
  }, []);
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === "visible") followNow(); };
    window.addEventListener("focus", followNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", followNow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [followNow]);
  const chooseDate = (d: string) => {
    dateChosen.current = true;
    setDate(d);
  };

  const amount = useMemo(() => parsePesos(rawAmount), [rawAmount]);
  // Feature ciclos (FR-2405/FR-2406): el periodo sale del calendario vigente (en mes es el de siempre).
  // Un ingreso dentro de la ventana del pago adelantado recibe la PROPUESTA de contarse en el ciclo
  // que abre; el defecto es quedarse en el de su fecha, y solo si el usuario acepta cambia.
  const cal = useCalendar();
  const derivedPeriod = useMemo(() => { try { return cal.periodForDate(date); } catch { return null; } }, [cal, date]);
  const proposal = useMemo(() => (derivedPeriod && type === "income" ? proposeOpeningCycle(cal, "income", date) : null), [cal, derivedPeriod, type, date]);
  // FR-3502: el periodo donde cuenta un ingreso — null = el de su fecha. Sirve a las dos vistas del mismo
  // dato: la propuesta del ciclo que abre (FR-2406) y el selector «Cuenta en».
  const [chosen, setChosen] = useState<PeriodKey | null>(null);
  // Cambiar la fecha conserva la elección mientras siga siendo igual o posterior al periodo de la fecha
  // nueva (la misma regla que la edición, FR-3504); si quedó antes, vuelve a «su fecha».
  useEffect(() => {
    if (chosen !== null && (derivedPeriod === null || comparePeriods(chosen, derivedPeriod) <= 0)) setChosen(null);
  }, [chosen, derivedPeriod]);
  const month = (type === "income" ? chosen : null) ?? derivedPeriod ?? periodKeyFromDate(date);
  const outOfRange = cal.mode === "cycle" && (derivedPeriod === null || !periods.includes(month));
  const countsIn = useMemo(
    () => (type === "income" && derivedPeriod ? countsInOptions(cal, "income", date, periods) : []),
    [cal, type, derivedPeriod, date, periods]
  );
  const closedChoice = type === "income" && isClosed(data.closure, month);

  // FR-1005: la guía de estado bajo el monto — el límite visible MIENTRAS se teclea (H1/H5).
  const isReserve = type === "transfer";
  const reserveLimit = useMemo(() => {
    if (!isReserve || !ends.from) return null;
    // FR-1808/AC-1834 — el CUPO que queda, no el margen del mes: el margen no descuenta lo ya
    // reservado y prometería plata que el dominio va a rechazar. El número mostrado es exactamente
    // el que el rechazo usa como límite (FR-2803).
    if (isAvailable(ends.from)) return { label: "Cupo del mes", value: reserveHeadroom(data, month, periods) };
    // Sacar o mover DESDE una alcancía: el tope es lo extraíble viendo la serie completa, no el
    // saldo del mes — un retiro posterior ya pudo usar esa plata (auditoría 2026-09-01).
    return { label: "Máx.", value: maxWithdrawal(data, ends.from, month, periods) };
  }, [isReserve, ends.from, data, month, periods]);
  const overLimit = reserveLimit !== null && amount > reserveLimit.value;

  // BG-070: la categoría elegida puede desaparecer con el formulario abierto (otro dispositivo la
  // borra, le da su primera subcategoría, o mueve la sub a otra categoría). Se suelta la selección
  // en vez de guardar sobre un destino que ya no lo es — la misma regla que aplica el dominio.
  useEffect(() => {
    if (!sel) return;
    if (!movementTargetOk(nodes, { type, catId: sel.catId, subId: sel.subId })) setSel(null);
  }, [nodes, sel, type]);

  const saveEnabled = !outOfRange && !closedChoice && !amountInvalid && (isReserve
    ? amount > 0 && !!ends.from && !!ends.to && !overLimit
    : amount > 0);

  /** Cambiar de tipo conserva el monto pero deselecciona la categoría/los extremos (FR-208/209). */
  function onChangeType(t: NodeType) {
    setType(t);
    setSel(null);
    setChosen(null);
    setEnds({ from: null, to: null });
    setRuleError(null);
  }

  function resetForNext() {
    setRawAmount("");
    setSel(null);
    setEnds({ from: null, to: null });
    setNote("");
    dateChosen.current = false; // BG-108: el siguiente vuelve a la fecha de hoy
    setDate(nowForInput());
    setShowErrors(false);
    setRuleError(null);
    // BG-071: tras guardar, el siguiente ingreso vuelve a contar en el periodo de su fecha.
    setChosen(null);
  }

  function saveReserve() {
    const { from, to } = ends;
    if (amount <= 0 || !from || !to) {
      setShowErrors(true);
      return;
    }
    // La operación del registro: mismo dominio, mismo veredicto que la grilla (NFR-1004).
    const dry = applyReserveOp(data, { from, to, period: month, amount, date, note }, periods);
    if ("rejected" in dry) {
      // Carrera contra la guía (el estado cambió bajo los pies): el mensaje de la regla, bajo el monto.
      if (dry.rejected === "invalid_target") setRuleError("Operación inválida — revisa origen y destino");
      else if (!dry.rejected.ok) setRuleError(blockMessage(data, dry.rejected, { editedMonth: month, attempted: amount }));
      return;
    }
    const targetLeaf = isAvailable(to) ? from : to;
    const ok = add({ type: "transfer", catId: targetLeaf, amount, period: month, date, note, from, to });
    if (!ok) return; // doble-tap: sin overlay
    showConfirm({ amount, type, summary: `${money(amount)} · ${labelOfEnd(data, from)} → ${labelOfEnd(data, to)}` });
  }

  /** Muestra la confirmación y programa el reinicio del formulario; un solo temporizador vivo. */
  function showConfirm(c: NonNullable<typeof confirm>) {
    if (timer.current) clearTimeout(timer.current);
    setConfirm(c);
    timer.current = setTimeout(() => {
      timer.current = null;
      setConfirm(null);
      resetForNext();
    }, CONFIRM_MS);
  }

  function onSave() {
    // BG-081 (c): con la confirmación en pantalla el formulario todavía muestra lo que se acaba de
    // guardar. La ventana anti doble-tap del store dura 600 ms y la confirmación 2 s: un segundo Enter
    // sobre el botón, que conserva el foco, creaba un duplicado (FR-212: deshabilitado mientras persiste).
    if (confirm || amountInvalid) return;
    if (isReserve) {
      saveReserve();
      return;
    }
    if (amount <= 0 || sel === null) {
      setShowErrors(true);
      return;
    }
    const ok = add({
      type,
      catId: sel.catId,
      subId: sel.subId,
      amount,
      period: month,
      date,
      note,
    });
    if (!ok) return; // doble-tap o inválido: sin overlay
    showConfirm({ amount, type });
  }

  return (
    <div
      className="mx-auto flex w-full min-w-0 max-w-[480px] flex-col gap-6"
      style={{ animation: "mvScreenIn 0.26s ease" }}
      onPointerDownCapture={followNow}
      onKeyDownCapture={followNow}
    >
      {confirm && <ConfirmOverlay amount={confirm.amount} type={confirm.type} summary={confirm.summary} />}


      <TypeToggle value={type} onChange={onChangeType} />

      <AmountDisplay amount={amount} type={type} onDigits={setRawAmount} onInvalidChange={setAmountInvalid} error={showErrors && amount <= 0} />

      {/* FR-1005: la guía de estado bajo el monto — pasa a --error cuando el monto la excede (H9). */}
      {isReserve && reserveLimit && (
        <p data-testid="reserve-guide" className="tabular -mt-4 text-sm" style={{ color: overLimit ? "var(--error)" : "var(--fg-secondary)" }} role={overLimit ? "alert" : undefined}>
          {reserveLimit.label}: {money(reserveLimit.value)}
        </p>
      )}
      {isReserve && ruleError && (
        <p data-testid="reserve-rule-error" className="-mt-4 text-sm" role="alert" style={{ color: "var(--error)" }}>
          {ruleError}
        </p>
      )}

      {isReserve ? (
        <ReserveRow data={data} month={month} value={ends} onChange={(e) => { setEnds(e); setRuleError(null); }} error={showErrors && (!ends.from || !ends.to)} />
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <span className="text-sm font-medium text-fg-secondary">Categoría</span>
          <CategoryRow
            type={type}
            nodes={nodes}
            value={sel}
            onChange={setSel}
            error={showErrors && sel === null}
          />
        </div>
      )}

      <DateTimeField value={date} onChange={chooseDate} />
      {/* La línea del ciclo se conserva también para un ingreso: dice dónde cuenta, y la usan las pruebas
          vigentes de ciclos. «Cuenta en», debajo, es lo que permite cambiarlo (FR-3502). */}
      {cal.mode === "cycle" && (
        <p data-testid="register-cycle" className={outOfRange ? "caption text-(--alert-strong)" : "caption text-fg-secondary"}>
          {outOfRange ? "Fuera del rango de tu presupuesto" : <><span className="text-fg-muted">Ciclo</span> · {cycleLabel(cal, month).replace(/ \d{4}$/, "")} · {cal.rangeLabel(month)}</>}
        </p>
      )}
      {proposal && !outOfRange && (
        <OpeningCycleChoice cal={cal} date={date} proposal={proposal} datePeriod={derivedPeriod ?? month}
          value={month === proposal ? true : month === derivedPeriod ? false : null} onChange={(v) => setChosen(v ? proposal : null)} />
      )}
      {type === "income" && (
        <CountsInSelect cal={cal} options={countsIn} value={month} datePeriod={derivedPeriod ?? month} date={date}
          isClosed={(p) => isClosed(data.closure, p)} onChange={(p) => setChosen(p === derivedPeriod ? null : p)}
          disabled={outOfRange || countsIn.length === 0} testIdPrefix="register-" />
      )}
      {closedChoice && !outOfRange && (
        <p data-testid="register-closed-warning" role="alert" className="caption" style={{ color: "var(--error)" }}>
          {periodLabel(month)} está cerrado. Para cambiar sus movimientos, reábrelo desde el cierre de mes.
        </p>
      )}
      <NoteField value={note} onChange={setNote} />

      <SaveButton type={type} disabled={!saveEnabled || confirm !== null} onClick={onSave} />
    </div>
  );
}
