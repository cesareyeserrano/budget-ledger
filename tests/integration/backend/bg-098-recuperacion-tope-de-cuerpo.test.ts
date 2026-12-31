/**
 * BG-098 — la ruta pública de recuperación leía cuerpos de cualquier tamaño.
 *
 * Módulo:       tests/integration/backend/bg-098-recuperacion-tope-de-cuerpo.test.ts
 * Propósito:    POST /api/v1/recovery/request parseaba `req.json()` por su cuenta y se saltaba el tope
 *               de BG-090. Ahora un cuerpo mayor que CUERPO_MAX.porDefecto responde 413 sin parsearse
 *               —declare o no su tamaño—, sin gastar el cupo del límite de frecuencia, y el 400 propio
 *               de la ruta sigue igual.
 * Dependencias: ruta real POST /api/v1/recovery/request.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { POST as recoveryPOST } from "@/app/api/v1/recovery/request/route";
import { __resetRateLimitForTests } from "@/server/rateLimit";
import { CUERPO_MAX } from "@/server/schemas";

const ORIGIN = "http://localhost:3100";

beforeEach(() => __resetRateLimitForTests());

/** Un cuerpo JSON válido en forma, con un relleno que lo lleva a `bytes` bytes. */
function cuerpoDe(email: string, bytes: number): string {
  const base = JSON.stringify({ email, relleno: "" });
  return JSON.stringify({ email, relleno: "r".repeat(Math.max(0, bytes - base.length)) });
}
const post = (body: BodyInit, headers: Record<string, string> = {}, extra: RequestInit = {}) =>
  recoveryPOST(new Request(`${ORIGIN}/api/v1/recovery/request`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body, ...extra,
  }));

describe("BG-098 · la recuperación aplica el tope de cuerpo de BG-090", () => {
  it("BG-098-a: un cuerpo que declara más del tope responde 413 con el código propio de la ruta", async () => {
    const cuerpo = cuerpoDe("persona@example.com", CUERPO_MAX.porDefecto + 1);
    const res = await post(cuerpo, { "content-length": String(Buffer.byteLength(cuerpo)) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "PAYLOAD_TOO_LARGE" });
  });

  it("BG-098-b: troceado y sin declarar el tamaño, 413 igualmente y se deja de leer", async () => {
    const trozo = new TextEncoder().encode("r".repeat(64 * 1024));
    let enviados = 0;
    const flujo = new ReadableStream<Uint8Array>({
      pull(c) {
        if (enviados >= CUERPO_MAX.porDefecto * 10) return c.close();
        enviados += trozo.byteLength;
        c.enqueue(trozo);
      },
    });
    const res = await post(flujo, {}, { duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect(enviados).toBeLessThan(CUERPO_MAX.porDefecto * 2);
  });

  it("BG-098-c: los cuerpos desmedidos no gastan el cupo del límite: el siguiente normal no es 429", async () => {
    const email = "cupo@example.com";
    for (let i = 0; i < 7; i += 1) {
      expect((await post(cuerpoDe(email, CUERPO_MAX.porDefecto + 1))).status).toBe(413);
    }
    const res = await post(JSON.stringify({ email }));
    expect([413, 429]).not.toContain(res.status);
  });

  it("BG-098-d: el 400 propio de la ruta no cambia — correo inválido, JSON roto o cuerpo vacío", async () => {
    for (const cuerpo of [JSON.stringify({ email: "no-es-un-correo" }), "{roto", ""]) {
      const res = await post(cuerpo);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "INVALID_EMAIL" });
    }
  });

  it("BG-098-e: justo en el tope el cuerpo se lee y se valida (borde: 400 por formato, no 413)", async () => {
    const cuerpo = cuerpoDe("no-es-un-correo", CUERPO_MAX.porDefecto);
    expect(Buffer.byteLength(cuerpo)).toBe(CUERPO_MAX.porDefecto);
    const res = await post(cuerpo);
    expect(res.status).toBe(400);
  });
});
