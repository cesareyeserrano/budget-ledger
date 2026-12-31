// @vitest-environment jsdom
/**
 * BG-109 (auditoría 2026-12-03, BUG-47) — `useTimedReveal` ocultaba los saldos antes de tiempo con StrictMode.
 *
 * El temporizador se armaba DENTRO del updater de `setShown`. StrictMode (`reactStrictMode: true`, el
 * :3100) ejecuta los updaters dos veces: un temporizador quedaba suelto y ocultaba un revelado
 * posterior antes de sus 10 segundos. Lo correcto: cada revelado dura sus 10 s desde que se muestra,
 * con StrictMode o sin él.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { REVEAL_MS, useTimedReveal } from "@/components/mobile/useTimedReveal";

const strict = ({ children }: { children: React.ReactNode }) => React.createElement(React.StrictMode, null, children);
const montar = (conStrict: boolean) => renderHook(() => useTimedReveal(), conStrict ? { wrapper: strict } : {});
const pasar = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("BG-109 · el revelado temporizado bajo StrictMode", () => {
  it("BG-109-a: mostrar, ocultar a los 3 s y mostrar a los 5 s sigue a la vista a los 10,5 s", () => {
    const { result } = montar(true);
    act(() => { result.current.toggle(); });
    pasar(3_000);
    act(() => { result.current.toggle(); });
    expect(result.current.shown).toBe(false);
    pasar(2_000);
    act(() => { result.current.toggle(); });
    pasar(5_500); // t = 10,5 s: aquí vencía el temporizador suelto del primer toque
    expect(result.current.shown).toBe(true);
    pasar(4_500); // t = 15 s: los 10 s del segundo revelado
    expect(result.current.shown).toBe(false);
  });

  it("BG-109-b: un revelado solo se oculta a los 10 s, con o sin StrictMode", () => {
    for (const conStrict of [false, true]) {
      const { result, unmount } = montar(conStrict);
      act(() => { result.current.toggle(); });
      pasar(REVEAL_MS - 1);
      expect(result.current.shown).toBe(true);
      pasar(1);
      expect(result.current.shown).toBe(false);
      unmount();
    }
  });

  it("BG-109-c: ocultar a mano no deja un temporizador que oculte el revelado siguiente", () => {
    const { result } = montar(true);
    act(() => { result.current.toggle(); });
    pasar(1_000);
    act(() => { result.current.hide(); });
    pasar(500);
    act(() => { result.current.toggle(); });
    pasar(9_000); // t = 10,5 s
    expect(result.current.shown).toBe(true);
    pasar(1_000);
    expect(result.current.shown).toBe(false);
  });

  it("BG-109-d: desmontar con los saldos a la vista no deja temporizadores vivos", () => {
    const { result, unmount } = montar(true);
    act(() => { result.current.toggle(); });
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
