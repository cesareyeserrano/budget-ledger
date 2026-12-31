/**
 * BL-106 — elegir el icono que una categoría ya tiene no es un cambio.
 *
 * Módulo:       tests/unit/bl-106-icono-igual-no-guarda.test.ts
 * Propósito:    Se guardaba un estado idéntico y subía la revisión. El dominio devuelve ahora el
 *               MISMO objeto, que es la señal que usa el store para no guardar.
 * Dependencias: @/domain (buildSeed, setNodeIcon).
 */
import { describe, expect, it } from "vitest";
import { buildSeed, setNodeIcon } from "@/domain";

describe("BL-106 · setNodeIcon", () => {
  it("con el mismo icono devuelve el mismo estado; con otro, uno nuevo", () => {
    const s = buildSeed("u", "2026-09");
    const n = s.nodes.find((x) => x.level === "category" && x.icon && !x.system)!;
    expect(setNodeIcon(s, n.id, n.icon!)).toBe(s);
    const otro = setNodeIcon(s, n.id, "pizza");
    expect(otro).not.toBe(s);
    expect(otro.nodes.find((x) => x.id === n.id)!.icon).toBe("pizza");
  });
});
