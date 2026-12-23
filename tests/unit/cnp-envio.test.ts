/**
 * Feature cambio-no-se-pierde — cómo sale el cuerpo de un guardado (FR-3607).
 * TCs: TC-CNP-141h · 142e · 143e · 149e.
 *
 * `keepalive` hace que el navegador termine el envío aunque la página se descargue, pero solo hasta
 * 64 KiB de cuerpo: lo que no cabe se comprime, y lo que ni comprimido cabe sale sin esa garantía.
 */
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cuerpoDeGuardado, KEEPALIVE_MAX } from "@/data/serverRepository";

/** Un JSON con la forma repetitiva de un libro: muchos movimientos con las mismas claves. */
function jsonDeLibro(bytes: number): string {
  const movements: unknown[] = [];
  let json = "";
  for (let i = 0; json.length < bytes; i++) {
    for (let k = 0; k < 50; k++, i++) {
      movements.push({ id: `mv-${i}`, ownerId: "local", type: "expense", catId: "c-mercado", subId: null, target: "c-mercado", amount: 1000 + i, period: "2026-08", createdAt: i, date: "2026-08-05T12:00" });
    }
    json = JSON.stringify({ baseRevision: 6, state: { movements } });
  }
  return json;
}

const texto = (body: string | Uint8Array, gzip: boolean): string =>
  typeof body === "string" ? body : gzip ? gunzipSync(body).toString("utf8") : Buffer.from(body).toString("utf8");

afterEach(() => vi.unstubAllGlobals());

describe("cambio-no-se-pierde · el cuerpo del guardado", () => {
  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607c, TC-ID: TC-CNP-141h */
  it("TC-CNP-141h: un guardado de 200 KB sale comprimido y cabe en el tope", async () => {
    const json = jsonDeLibro(200_000);
    expect(Buffer.byteLength(json)).toBeGreaterThanOrEqual(200_000);

    const envio = await cuerpoDeGuardado(json);

    expect(envio.gzip).toBe(true);
    expect(envio.body).toBeInstanceOf(Uint8Array);
    expect((envio.body as Uint8Array).byteLength).toBeLessThanOrEqual(KEEPALIVE_MAX);
    expect(envio.keepalive).toBe(true);
    expect(gunzipSync(envio.body as Uint8Array).toString("utf8")).toBe(json);
  });

  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607d, TC-ID: TC-CNP-142e */
  it("TC-CNP-142e: un guardado que aun comprimido no cabe sale sin keepalive", async () => {
    // Bytes aleatorios en base64: no comprimen por debajo de ~3/4 de su tamaño.
    const json = JSON.stringify({ baseRevision: 6, state: { nota: randomBytes(225_000).toString("base64") } });
    expect(Buffer.byteLength(json)).toBeGreaterThanOrEqual(300_000);

    const envio = await cuerpoDeGuardado(json);

    expect(envio.keepalive).toBe(false);
    expect(Buffer.byteLength(envio.body as Uint8Array)).toBeGreaterThan(KEEPALIVE_MAX);
    expect(texto(envio.body, envio.gzip)).toBe(json);
  });

  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607a, TC-ID: TC-CNP-143e */
  it("TC-CNP-143e: un guardado chico sale como texto, sin comprimir y con keepalive", async () => {
    const json = jsonDeLibro(5_000);
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(KEEPALIVE_MAX);

    const envio = await cuerpoDeGuardado(json);

    expect(envio.body).toBe(json);
    expect(envio.gzip).toBe(false);
    expect(envio.keepalive).toBe(true);
  });

  /** @aitri-trace FR-ID: FR-3607, US-ID: US-3607, AC-ID: AC-3607d, TC-ID: TC-CNP-149e */
  it("TC-CNP-149e: sin CompressionStream un guardado grande sale sin comprimir y sin keepalive", async () => {
    vi.stubGlobal("CompressionStream", undefined);
    const json = jsonDeLibro(200_000);

    const envio = await cuerpoDeGuardado(json);

    expect(envio.body).toBe(json);
    expect(envio.gzip).toBe(false);
    expect(envio.keepalive).toBe(false);
  });
});
