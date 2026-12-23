/**
 * Feature cambio-no-se-pierde — `ServerRepository.save` pide al navegador que termine el envío aunque
 * la página se descargue (FR-3607). TC: TC-CNP-153h.
 */
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KEEPALIVE_MAX, ServerRepository } from "@/data/serverRepository";
import { buildSeed } from "@/domain";
import type { LedgerState, Movement } from "@/domain/types";
import { P0 } from "../helpers/periods";

afterEach(() => vi.unstubAllGlobals());

describe("cambio-no-se-pierde · el guardado sale con keepalive", () => {
  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607a, TC-ID: TC-CNP-153h */
  it("TC-CNP-153h: save envía keepalive y, si comprime, la cabecera content-encoding", async () => {
    const llamadas: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        llamadas.push(init!);
        return new Response(JSON.stringify({ revision: llamadas.length }), { status: 200 });
      })
    );
    const repo = new ServerRepository();
    const chico = buildSeed("local", P0);
    const movimientos: Movement[] = Array.from({ length: 600 }, (_, i) => ({
      id: `mv-${i}`, ownerId: "local", type: "expense", catId: "c-x", subId: null, target: "c-x",
      amount: 1000 + i, period: P0, createdAt: i + 1, date: `${P0}-05T12:00`,
    }));
    const grande: LedgerState = { ...chico, movements: movimientos };
    expect(Buffer.byteLength(JSON.stringify(grande))).toBeGreaterThan(KEEPALIVE_MAX);

    expect(await repo.save("local", chico)).toBe(true);
    expect(await repo.save("local", grande)).toBe(true);

    expect(llamadas).toHaveLength(2);
    const [primero, segundo] = llamadas;
    expect(primero.method).toBe("PUT");
    expect(primero.keepalive).toBe(true);
    expect(typeof primero.body).toBe("string");
    expect(primero.headers).not.toHaveProperty("content-encoding");
    expect(JSON.parse(primero.body as string)).toEqual({ baseRevision: 0, state: chico });

    expect(segundo.keepalive).toBe(true);
    expect((segundo.headers as Record<string, string>)["content-encoding"]).toBe("gzip");
    expect(segundo.body).toBeInstanceOf(Uint8Array);
    expect((segundo.body as Uint8Array).byteLength).toBeLessThanOrEqual(KEEPALIVE_MAX);
    // La revisión base es la que devolvió el primer guardado; el estado viaja entero.
    expect(JSON.parse(gunzipSync(segundo.body as Uint8Array).toString("utf8"))).toEqual({ baseRevision: 1, state: grande });
  });
});
