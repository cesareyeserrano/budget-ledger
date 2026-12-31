// @vitest-environment jsdom
/**
 * BG-108 (auditoría 2026-12-03, BUG-46) — la fecha por defecto de Registrar se quedaba vieja de un día
 * para otro.
 *
 * Register sigue montado (MobileShell lo esconde, no lo desmonta) y fijaba `date = nowForInput()` solo
 * al montar y tras guardar. Abierto el 30 a las 23:50 y usado el 1 a las 08:00, el gasto quedaba con
 * fecha del 30, en el mes anterior. Lo correcto: mientras el usuario NO haya elegido la fecha, la fecha
 * por defecto sigue a «ahora» —al volver a la pestaña y al tocar el formulario—; una fecha elegida a
 * mano no se cambia nunca.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act, screen, fireEvent } from "@testing-library/react";
import type { LedgerState } from "@/domain/types";

// Fechas inventadas: el formulario se abre la noche del 30 de noviembre y se usa el 1 de diciembre.
const NOCHE = new Date(2026, 10, 30, 23, 50);
const MANANA = new Date(2026, 11, 1, 8, 0);

const api = { revision: 0, stored: null as LedgerState | null };
beforeEach(() => {
  api.revision = 0; api.stored = null;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, req?: RequestInit) => {
    const u = String(url);
    const method = req?.method ?? "GET";
    if (u.includes("/preferences/horizon")) return new Response("{}", { status: 404 });
    if (method === "PUT") {
      const b = JSON.parse(String(req!.body)) as { baseRevision: number; state: LedgerState };
      api.revision += 1;
      api.stored = b.state;
      return new Response(JSON.stringify({ revision: api.revision }), { status: 200 });
    }
    if (api.stored === null) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ revision: api.revision, state: api.stored }), { status: 200 });
  }));
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOCHE);
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.doUnmock("@/components/register/DateTimeField"); vi.unstubAllGlobals(); vi.resetModules();
});

/** Monta el registro; con `fechaElegible`, el campo de fecha es un botón que elige el 28 de noviembre. */
async function registrar(fechaElegible = false) {
  vi.resetModules();
  if (fechaElegible) {
    vi.doMock("@/components/register/DateTimeField", () => ({
      DateTimeField: ({ value, onChange }: { value: string; onChange: (v: string) => void }) =>
        React.createElement("button", { type: "button", "data-testid": "date-field", onClick: () => onChange("2026-11-28T09:00") }, value),
    }));
  }
  const store = (await import("@/state/store")).useLedgerStore;
  await store.getState().hydrate();
  const { Register } = await import("@/components/register/Register");
  render(React.createElement(Register));
  return store;
}

const guardarGasto = (monto: string) => {
  fireEvent.change(screen.getByTestId("amount-input"), { target: { value: monto } });
  fireEvent.click(screen.getByTestId("category-c-vivienda"));
  const boton = screen.getByTestId("save-button");
  fireEvent.pointerDown(boton);
  fireEvent.click(boton);
};
const ultimo = (store: Awaited<ReturnType<typeof registrar>>) => store.getState().data.movements.at(-1)!;

describe("BG-108 · la fecha por defecto de Registrar sigue a hoy", () => {
  it("BG-108-a: al volver a la pestaña al día siguiente, el gasto se registra con la fecha de hoy", async () => {
    const store = await registrar();
    vi.setSystemTime(MANANA);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(screen.getByTestId("date-label").textContent).toBe("Hoy");
    guardarGasto("12000");
    expect(ultimo(store).date).toBe("2026-12-01T08:00");
    expect(ultimo(store).period).toBe("2026-12");
  });

  it("BG-108-b: sin cambiar de pestaña, tocar Guardar pasada la medianoche también usa la fecha de hoy", async () => {
    const store = await registrar();
    vi.setSystemTime(MANANA);
    guardarGasto("12000");
    expect(ultimo(store).date).toBe("2026-12-01T08:00");
    expect(ultimo(store).period).toBe("2026-12");
  });

  it("BG-108-c: una fecha elegida a mano no la cambia el paso del día", async () => {
    const store = await registrar(true);
    fireEvent.click(screen.getByTestId("date-field"));
    vi.setSystemTime(MANANA);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(screen.getByTestId("date-field").textContent).toBe("2026-11-28T09:00");
    guardarGasto("12000");
    expect(ultimo(store).date).toBe("2026-11-28T09:00");
    expect(ultimo(store).period).toBe("2026-11");
  });

  it("BG-108-d: con la pestaña oculta la fecha no se toca; al volver a verse, sí", async () => {
    await registrar(true); // el campo de prueba muestra el valor crudo, sin elegir nada
    const campo = () => screen.getByTestId("date-field").textContent;
    expect(campo()).toBe("2026-11-30T23:50");
    const visibilidad = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    vi.setSystemTime(MANANA);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(campo()).toBe("2026-11-30T23:50");
    visibilidad.mockReturnValue("visible");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(campo()).toBe("2026-12-01T08:00");
    visibilidad.mockRestore();
  });
});
