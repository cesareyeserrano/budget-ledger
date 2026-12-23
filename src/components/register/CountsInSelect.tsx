"use client";
// @aitri-trace components:CountsInSelect — feature ingreso-en-ciclo-futuro (FR-3502, FR-3503).
//
// Módulo:       src/components/register/CountsInSelect.tsx
// Propósito:    El selector «Cuenta en»: en qué periodo cuenta un ingreso —el de su fecha o uno
//               posterior—. Lo usan el registro y los dos editores de movimientos, con el MISMO Select
//               que la categoría (01_UX_SPEC.md, ADR-05). La fecha del banco no cambia: la ayuda de
//               debajo lo dice cuando el periodo elegido no es el de la fecha.
// Dependencias: ../ui/select, ../cycleText, @/domain (calendario, cierre), @/state/store (tipo).

import type { PeriodKey } from "@/domain/types";
import type { useCalendar } from "@/state/store";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { cycleLabel, shortDate, withRange } from "../cycleText";

type Cal = ReturnType<typeof useCalendar>;

/** Sufijo de la opción que corresponde a la fecha del movimiento. */
export const SU_FECHA = "(su fecha)";
/** Sufijo de una opción cerrada. */
export const CERRADO = "· cerrado";

/**
 * «Fecha 10 nov 2026 · cuenta en Junio 2027»: la ayuda que aparece cuando el periodo elegido no es el
 * de la fecha.
 *
 * @param cal Calendario vigente.
 * @param date Fecha del movimiento, «YYYY-MM-DD…».
 * @param period Periodo elegido.
 * @returns El texto de la ayuda.
 */
export function countsInHint(cal: Cal, date: string, period: PeriodKey): string {
  return `Fecha ${shortDate(date.slice(0, 10))} · cuenta en ${cycleLabel(cal, period)}`;
}

/**
 * El selector «Cuenta en».
 *
 * @param cal Calendario vigente (para los rótulos y rangos).
 * @param options Periodos que se pueden elegir, en orden; el primero es el de la fecha.
 * @param value Periodo elegido.
 * @param datePeriod Periodo de la fecha: lleva el sufijo «(su fecha)».
 * @param date Fecha del movimiento, para la ayuda.
 * @param isClosed Dice si un periodo está cerrado: esas opciones van deshabilitadas.
 * @param onChange Recibe el periodo elegido.
 * @param disabled Bloquea el selector (fecha fuera de rango, u origen cerrado en un editor).
 * @param testIdPrefix «register-», «edit-» o «mb-edit-».
 * @param compact Tamaño del editor de escritorio (texto caption, sin alto mínimo).
 * @throws Nunca.
 *
 * @aitri-trace FR-ID: FR-3502, US-ID: US-3502, AC-ID: AC-3502a, TC-ID: TC-ICF-010h, TC-ICF-014f, TC-ICF-015h
 * @aitri-trace FR-ID: FR-3503, US-ID: US-3503, AC-ID: AC-3503a, TC-ID: TC-ICF-020h, TC-ICF-023f, TC-ICF-026f
 */
export function CountsInSelect({
  cal, options, value, datePeriod, date, isClosed, onChange, disabled = false, testIdPrefix, compact = false,
}: {
  cal: Cal;
  options: readonly PeriodKey[];
  value: PeriodKey;
  datePeriod: PeriodKey;
  date: string;
  isClosed: (p: PeriodKey) => boolean;
  onChange: (p: PeriodKey) => void;
  disabled?: boolean;
  testIdPrefix: string;
  compact?: boolean;
}) {
  const lista = options.includes(value) ? options : [...options, value];
  const etiqueta = compact ? "text-caption" : "label";
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className={`${etiqueta} text-fg-secondary`}>Cuenta en</span>
      <Select value={value} onValueChange={(v) => onChange(v as PeriodKey)} disabled={disabled}>
        <SelectTrigger
          data-testid={`${testIdPrefix}counts-in`}
          aria-label="Cuenta en"
          aria-disabled={disabled || undefined}
          className={compact ? "h-auto min-w-0 py-1 text-caption" : "min-w-0"}
        >
          <span className="min-w-0 truncate"><SelectValue /></span>
        </SelectTrigger>
        <SelectContent className="max-w-[calc(100vw-16px)]">
          {lista.map((p) => {
            const cerrado = isClosed(p);
            return (
              <SelectItem key={p} value={p} disabled={cerrado} data-testid={`${testIdPrefix}counts-in-option`} className="min-w-0">
                <span className="block min-w-0 truncate">
                  {withRange(cal, p)}
                  {p === datePeriod && <span className="text-fg-muted"> {SU_FECHA}</span>}
                  {cerrado && <span className="text-fg-muted"> {CERRADO}</span>}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      {value !== datePeriod && (
        <span data-testid={`${testIdPrefix}counts-in-hint`} className="caption text-fg-secondary">
          {countsInHint(cal, date, value)}
        </span>
      )}
    </div>
  );
}
