"use client";

import type { NodeType } from "@/domain/types";
import { signOf } from "@/domain/sign";
import { useEffect, useRef, useState } from "react";
import { formatCOP, MONTO_ENTERO_MSG } from "@/lib/money";
import { typeColorVar } from "@/components/format";

/** Máximo de dígitos del monto (dentro del rango seguro de enteros JS). */
export const MAX_AMOUNT_DIGITS = 15;

/**
 * Tamaño de fuente del monto según la longitud del texto formateado: cifras largas se
 * reducen en vez de desbordar el contenedor (FR-207).
 */
export function fontSizeForDisplay(display: string): string {
  const len = display.length || 2; // "$0" placeholder → 2
  if (len <= 8) return "3.5rem";
  if (len <= 10) return "2.75rem";
  if (len <= 13) return "2.25rem";
  return "1.75rem";
}

interface Props {
  amount: number;
  type: NodeType;
  onDigits: (raw: string) => void;
  error?: boolean;
  /**
   * Admite montos NEGATIVOS (presupuesto-movil FR-3107): solo un ajuste puede serlo. Muestra el «−»
   * delante de la cifra y acepta teclearlo al inicio; `onDigits` recibe entonces «-» + dígitos.
   * Apagado, el campo se comporta como siempre: el registro nunca lo enciende.
   */
  signed?: boolean;
  /** Con `signed`: lo tecleado empieza por «−» aunque aún no haya dígitos (un «−0» numérico no existe). */
  negative?: boolean;
  /** Id de prueba del campo. Por defecto el del registro. */
  testId?: string;
  /**
   * ESTRICTO (presupuesto-movil FR-3107): cualquier carácter que no sea parte de un monto —una letra,
   * por ejemplo— se señala con el mensaje de monto entero en vez de descartarse en silencio. Al
   * EDITAR, «3a0» no puede convertirse en 30 sin que el usuario lo vea. Apagado, como siempre.
   */
  strict?: boolean;
  /** Avisa cuando lo tecleado deja de ser (o vuelve a ser) un monto válido, para deshabilitar el guardado. */
  onInvalidChange?: (invalid: boolean) => void;
}

/**
 * Monto protagonista EDITABLE: el número grande ES el <input> (inputMode='numeric', teclado
 * nativo). Signo a la izquierda y caret en el color del tipo activo; formato COP en vivo.
 *
 * @aitri-trace FR-ID: FR-207, US-ID: US-207, AC-ID: AC-207, TC-ID: TC-SUT-220h
 */
export function AmountDisplay({
  amount, type, onDigits, error = false, signed = false, negative = false, testId = "amount-input", strict = false, onInvalidChange,
}: Props) {
  // BG-101: lo tecleado que no es un monto se CONSERVA tal cual, como hace `amountDraftState`. Antes se
  // rechazaba solo la pulsación con la coma y el campo volvía a la cifra: la tecla siguiente llegaba sin
  // coma y los dígitos se fundían («1500,50» tecla a tecla → 150.050). Mientras haya texto pendiente el
  // aviso está a la vista, el monto se queda en la última cifra válida y quien usa el campo no guarda.
  const [pending, setPendingState] = useState<string | null>(null);
  const noEntero = pending !== null;
  const setPending = (v: string | null) => {
    setPendingState(v);
    onInvalidChange?.(v !== null);
  };
  // BG-107: un cambio del monto que viene DE FUERA (Register lo reinicia tras guardar, la edición cambia
  // el signo con su botón) manda sobre lo pendiente: el aviso no puede quedar sobre un campo vacío.
  // Mientras hay texto pendiente el campo no emite cifras, así que todo cambio de `amount` es externo.
  const seen = useRef({ amount, negative });
  useEffect(() => {
    if (seen.current.amount === amount && seen.current.negative === negative) return;
    seen.current = { amount, negative };
    if (pending !== null) {
      setPendingState(null);
      onInvalidChange?.(false);
    }
  }, [amount, negative, pending, onInvalidChange]);
  const color = typeColorVar(type);
  const display = signed
    ? `${negative || amount < 0 ? "−" : ""}${amount !== 0 ? formatCOP(Math.abs(amount)) : ""}`
    : amount > 0 ? formatCOP(amount) : "";
  const fontSize = fontSizeForDisplay(pending ?? (display || "$0"));

  return (
    <div className="flex flex-col items-center gap-2">
      <div data-testid="amount-display" className="flex w-full items-center justify-center gap-1" style={{ color }}>
        <span
          data-testid="amount-sign"
          className="flex shrink-0 items-center font-medium"
          style={{ fontSize, lineHeight: 1 }}
          aria-hidden
        >
          {signed ? "" : signOf(type)}
        </span>
        <input
          inputMode="numeric"
          pattern={signed ? undefined : "[0-9]*"}
          aria-label="Monto en pesos"
          data-testid={testId}
          value={pending ?? display}
          onChange={(e) => {
            const text = e.target.value;
            // BG-076 (FR-207): una coma o un signo no se funden en los dígitos («1500,50» → 150.050).
            // El campo muestra la cifra con sus puntos de miles, así que el punto no se puede juzgar aquí.
            const invalid =
              (strict && /[^\d.$\s]/.test(signed ? text.replace(/[-−]/g, "") : text)) ||
              (signed ? /,/.test(text) : /[,-]/.test(text));
            if (invalid) { setPending(text); return; }
            setPending(null);
            if (signed) {
              // El cursor suele estar al FINAL, así que un «−» vale en cualquier posición y ALTERNA el
              // signo: el campo ya muestra uno si es negativo, y teclear otro lo quita.
              const menos = (text.match(/[-−]/g) ?? []).length;
              onDigits((menos % 2 === 1 ? "-" : "") + text.replace(/[^\d]/g, "").slice(0, MAX_AMOUNT_DIGITS));
              return;
            }
            onDigits(text.replace(/[^\d]/g, "").slice(0, MAX_AMOUNT_DIGITS));
          }}
          // BG-101: salir del campo ya NO retira el aviso. El campo muestra lo escrito, así que siempre
          // hay algo que corregir, y retirarlo al tocar «Guardar» (el toque saca el foco antes del clic)
          // habilitaba el botón y guardaba en silencio la cifra anterior.
          placeholder="$0"
          className="tabular min-w-0 flex-1 bg-transparent text-center font-medium outline-none placeholder:opacity-40"
          style={{ fontSize, lineHeight: 1, color, caretColor: color }}
        />
      </div>
      {noEntero && (
        <p data-testid="amount-error" className="text-sm" style={{ color: "var(--error)" }} role="alert">{MONTO_ENTERO_MSG}</p>
      )}
      {error && !noEntero && (
        <p className="text-sm" style={{ color: "var(--error)" }} role="alert">
          Escribe un monto mayor que 0.
        </p>
      )}
    </div>
  );
}
