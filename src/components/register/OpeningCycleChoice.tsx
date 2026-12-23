"use client";
// @aitri-trace components:OpeningCycleChoice — feature ciclos (FR-2406), BG-110.
//
// Módulo:       src/components/register/OpeningCycleChoice.tsx
// Propósito:    La pregunta del pago adelantado: «¿Es el salario que abre Diciembre?», con las dos
//               opciones (mantener en el ciclo de la fecha o contar en el que abre). Vivía dentro de
//               Register; se extrajo sin cambiar texto ni testids para que los dos editores de
//               movimientos hagan la MISMA pregunta (FR-2406: editar vuelve a ofrecer la propuesta).
// Dependencias: @/domain/periods, @/state/store (tipo del calendario), lucide-react.

import { Info } from "lucide-react";
import { periodMonthLabel, monthOf } from "@/domain/periods";
import type { PeriodKey } from "@/domain/types";
import type { useCalendar } from "@/state/store";

type Cal = ReturnType<typeof useCalendar>;

/**
 * La propuesta de contar un ingreso en el ciclo que abre (FR-2406).
 *
 * @param cal Calendario vigente.
 * @param date Fecha escrita, «YYYY-MM-DDTHH:mm».
 * @param proposal Ciclo que abre el pago (lo que devuelve `proposeOpeningCycle`).
 * @param datePeriod Ciclo de la fecha: la opción «Mantener en …».
 * @param value true si se cuenta en el ciclo que abre; false si en el de su fecha; null si en otro
 *   periodo posterior elegido en «Cuenta en» (FR-3502): ninguna de las dos opciones queda marcada.
 * @param onChange Recibe la elección.
 * @param testIdPrefix Prefijo de los testids; vacío en el registro, «edit-» en los editores.
 * @throws Nunca.
 *
 * @aitri-trace FR-ID: FR-2406, US-ID: US-2406, TC-ID: BG-110
 */
export function OpeningCycleChoice({
  cal, date, proposal, datePeriod, value, onChange, testIdPrefix = "",
}: {
  cal: Cal;
  date: string;
  proposal: PeriodKey;
  datePeriod: PeriodKey;
  value: boolean | null;
  onChange: (countInOpening: boolean) => void;
  testIdPrefix?: string;
}) {
  return (
    <div data-testid={`${testIdPrefix}opening-proposal`} className="flex flex-col gap-2 rounded-(--radius-sm) border border-border-strong p-3">
      <p className="caption flex items-start gap-2 text-fg-secondary">
        <Info size={14} data-icon="info" className="mt-0.5 shrink-0" aria-hidden />
        <span>Este ingreso cae {proposalDays(cal, date, proposal)} antes de tu día de pago ({anchorDayOf(cal)}). ¿Es el salario que abre {periodMonthLabel(monthOf(proposal))}?</span>
      </p>
      <div role="radiogroup" aria-label="Ciclo del ingreso" className="flex flex-col gap-1 sm:inline-flex sm:flex-row sm:overflow-hidden sm:rounded-(--radius-sm) sm:border sm:border-border">
        <button type="button" role="radio" aria-checked={value === false} data-testid={`${testIdPrefix}proposal-keep`} onClick={() => onChange(false)}
          className={`h-(--control-md) rounded-(--radius-sm) border border-border px-3 label sm:rounded-none sm:border-0 ${value === false ? "bg-card-hover text-fg" : "text-fg-secondary"}`}>
          Mantener en {periodMonthLabel(monthOf(datePeriod))}
        </button>
        <button type="button" role="radio" aria-checked={value === true} data-testid={`${testIdPrefix}proposal-accept`} onClick={() => onChange(true)}
          className={`h-(--control-md) rounded-(--radius-sm) border border-border px-3 label sm:rounded-none sm:border-0 ${value === true ? "bg-card-hover text-fg" : "text-fg-secondary"}`}>
          Contar en {periodMonthLabel(monthOf(proposal))} · {cal.rangeLabel(proposal)}
        </button>
      </div>
    </div>
  );
}

/** «1 día» / «3 días» entre la fecha del ingreso y el inicio del ciclo propuesto (FR-2406). */
function proposalDays(cal: Cal, iso: string, proposal: string): string {
  const start = cal.rangeOf(proposal)?.start;
  if (!start) return "";
  const n = Math.round((Date.parse(`${start}T00:00:00Z`) - Date.parse(`${iso.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  return `${n} ${n === 1 ? "día" : "días"}`;
}

/** El día de pago vigente, para el texto de la propuesta. */
function anchorDayOf(cal: Cal): number | string {
  const vs = cal.config.versions.filter((v) => v.mode === "cycle");
  return vs[vs.length - 1]?.anchorDay ?? "";
}
