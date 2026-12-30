/**
 * Module: components/auth/LogoutButton
 * Purpose: Control de sesión (pantalla P-2 del UX spec). Extraído del JSX inline del LoginGate y
 *   puesto sobre el sistema de diseño: Button variante `ghost`, tamaño `sm` (32px de la escala
 *   canónica FR-801). Sin confirmación: cerrar sesión no destruye datos —viven en el servidor—
 *   así que H3 de Nielsen no exige confirmar. La excepción es lo que aún NO está en el servidor
 *   (BG-106): un guardado que no llegó se avisa antes de salir.
 * Dependencies: @/lib/authClient, @/components/ui/button, @/state/store
 *
 * @aitri-trace FR-ID: FR-1108, US-ID: US-1108, AC-ID: AC-1108a, TC-ID: TC-SFU-108h
 */
"use client";
import { useRef } from "react";
import { signOut } from "@/lib/authClient";
import { Button } from "@/components/ui/button";
import { useLedgerStore } from "@/state/store";

const NO_SALIO = "No se pudo cerrar la sesión. Revisa la conexión y vuelve a intentarlo.";
const SIN_GUARDAR = "Tu último cambio todavía no se guardó y se perdería al salir. Pulsa Salir otra vez para salir igual.";
/** Ventana en la que un segundo «Salir» confirma salir con algo sin guardar. */
const CONFIRMAR_MS = 10_000;

export function LogoutButton() {
  const clearForLogout = useLedgerStore((s) => s.clearForLogout);
  const prepararSalida = useLedgerStore((s) => s.prepararSalida);
  const showToast = useLedgerStore((s) => s.showToast);
  // Un segundo clic mientras el primero espera los guardados no abre otra salida.
  const saliendo = useRef(false);
  // Cuándo se avisó de lo que no se ha guardado: un «Salir» dentro de la ventana sale igual.
  const avisadoEn = useRef(0);

  // BG-106: antes se olvidaba el store pasara lo que pasara (`signOut().finally(clearForLogout)`). Con
  // el cierre de sesión fallido la sesión seguía viva, el gate no volvía a hidratar y el shell se
  // quedaba en el spinner; y lo que estaba en la cola de guardado se perdía sin decir nada.
  const salir = async () => {
    if (saliendo.current) return;
    saliendo.current = true;
    try {
      const todoGuardado = await prepararSalida();
      if (!todoGuardado && Date.now() - avisadoEn.current > CONFIRMAR_MS) {
        avisadoEn.current = Date.now();
        showToast(SIN_GUARDAR);
        return;
      }
      avisadoEn.current = 0;
      let cerrada = false;
      try {
        // Better Auth no lanza ante un 5xx: responde `{ error }`.
        const r = (await signOut()) as { error?: unknown } | undefined;
        cerrada = !r?.error;
      } catch {
        cerrada = false;
      }
      if (!cerrada) {
        showToast(NO_SALIO);
        return;
      }
      clearForLogout();
    } finally {
      saliendo.current = false;
    }
  };

  // En el flujo del header de cada shell, junto al ThemeToggle — NO fijo sobre la esquina: la
  // versión `fixed top-2 right-2 z-50` quedaba encima del toggle de tema en escritorio y le
  // interceptaba los clics (regresión detectada por TC-SUT-213h y compañía).
  return (
    <Button type="button" variant="ghost" size="sm" data-testid="logout" onClick={() => void salir()}>
      Salir
    </Button>
  );
}
