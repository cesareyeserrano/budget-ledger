// @vitest-environment jsdom
/**
 * BG-107 (auditoría 2026-12-03, BUG-45) — el aviso de «monto entero» quedaba en el formulario vacío de
 * Registrar después de guardar.
 *
 * En modo no estricto (Registrar) el aviso era estado interno de `AmountDisplay`: no se limpiaba cuando
 * Register reiniciaba el monto, y mientras se veía «Guardar» seguía habilitado y guardaba la última
 * cifra válida. Lo correcto: un cambio del monto que viene DE FUERA (el reinicio) retira el aviso, y
 * con el aviso a la vista el formulario no guarda.
 */
import React, { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act, screen, fireEvent } from "@testing-library/react";
import type { LedgerState } from "@/domain/types";
import { MONTO_ENTERO_MSG, parsePesos } from "@/lib/money";
import { AmountDisplay } from "@/components/register/AmountDisplay";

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
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

const campo = () => screen.getByTestId("amount-input") as HTMLInputElement;
const aviso = () => screen.queryByTestId("amount-error")?.textContent ?? null;
const guardar = () => screen.getByTestId("save-button") as HTMLButtonElement;
const escribir = (v: string) => fireEvent.change(campo(), { target: { value: v } });

async function registrar() {
  vi.resetModules();
  const store = (await import("@/state/store")).useLedgerStore;
  await store.getState().hydrate();
  const { Register } = await import("@/components/register/Register");
  render(React.createElement(Register));
  return store;
}

describe("BG-107 · el aviso de monto entero en Registrar", () => {
  it("BG-107-a: con el aviso a la vista Guardar se deshabilita y no guarda la última cifra válida", async () => {
    const store = await registrar();
    escribir("1500");
    fireEvent.click(screen.getByTestId("category-c-vivienda"));
    expect(guardar().disabled).toBe(false);
    escribir("$1.500,");
    expect(aviso()).toBe(MONTO_ENTERO_MSG);
    expect(guardar().disabled).toBe(true);
    fireEvent.click(guardar());
    expect(store.getState().data.movements).toHaveLength(0);
  });

  it("BG-107-b: el reinicio tras guardar deja el formulario sin aviso y listo para el siguiente", async () => {
    const store = await registrar();
    escribir("25000");
    fireEvent.click(screen.getByTestId("category-c-vivienda"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fireEvent.click(guardar());
    expect(store.getState().data.movements).toHaveLength(1);
    // Con la confirmación en pantalla el campo sigue activo: una coma ahí enciende el aviso.
    escribir("$25.000,");
    expect(aviso()).toBe(MONTO_ENTERO_MSG);
    act(() => { vi.advanceTimersByTime(2100); });
    expect(campo().value).toBe("");
    expect(aviso()).toBeNull();
    vi.useRealTimers();

    escribir("3000");
    fireEvent.click(screen.getByTestId("category-c-vivienda"));
    expect(guardar().disabled).toBe(false);
    fireEvent.click(guardar());
    expect(store.getState().data.movements.map((m) => m.amount)).toContain(3000);
  });

  it("BG-107-c: corregir la coma vuelve a habilitar Guardar y guarda la cifra corregida", async () => {
    const store = await registrar();
    escribir("1500");
    fireEvent.click(screen.getByTestId("category-c-vivienda"));
    escribir("$1.500,5");
    expect(guardar().disabled).toBe(true);
    escribir("$1.500");
    expect(aviso()).toBeNull();
    expect(guardar().disabled).toBe(false);
    fireEvent.click(guardar());
    expect(store.getState().data.movements.map((m) => m.amount)).toEqual([1500]);
  });

  it("BG-107-d: AmountDisplay retira el aviso cuando el monto cambia desde fuera", () => {
    const onInvalid = vi.fn();
    let reiniciar = () => {};
    function Campo() {
      const [raw, setRaw] = useState("");
      reiniciar = () => setRaw("");
      return React.createElement(AmountDisplay, { amount: parsePesos(raw), type: "expense", onDigits: setRaw, onInvalidChange: onInvalid });
    }
    render(React.createElement(Campo));
    escribir("700");
    escribir("$700,");
    expect(aviso()).toBe(MONTO_ENTERO_MSG);
    expect(onInvalid).toHaveBeenLastCalledWith(true);
    act(() => { reiniciar(); });
    expect(aviso()).toBeNull();
    expect(campo().value).toBe("");
    expect(onInvalid).toHaveBeenLastCalledWith(false);
  });
});
