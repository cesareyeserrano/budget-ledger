// @aitri-trace FR-ID: FR-504, US-ID: US-504, AC-ID: AC-504a, TC-ID: TC-BE-015f
/**
 * Module: server/http
 * Purpose: withApi() — envoltura de TODA ruta /api/v1. Concentra las políticas transversales para que
 *   ninguna ruta pueda "olvidarlas": autenticación (sesión→userId, FR-504), validación Zod del cuerpo
 *   (FR-507), log estructurado por request (NFR-502), mapeo de errores consistente, y control de Origin
 *   para mutaciones (CORS restringido, NFR-512). El ownerId SIEMPRE sale de la sesión, jamás del payload.
 * Dependencies: zod, ./session, ./env
 */
import "server-only";
import type { ZodType } from "zod";
import { getSessionUser } from "./session";
import { env } from "./env";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { CUERPO_MAX } from "./schemas";

const gunzipAsync = promisify(gunzip);
import { writeGate } from "./writeGate";

/** Códigos de estado HTTP con nombre (sin números mágicos). */
export const HTTP = {
  OK: 200,
  CREATED: 201,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  /** El cuerpo supera el tamaño que la ruta acepta leer (BG-090). */
  PAYLOAD_TOO_LARGE: 413,
  UNPROCESSABLE: 422,
  CONFLICT: 409,
  TOO_MANY: 429,
  SERVER_ERROR: 500,
  /** El envío del correo de recuperación no pudo completarse (FR-1310). */
  BAD_GATEWAY: 502,
  /** La recuperación por correo no está configurada en este despliegue (FR-1311). */
  SERVICE_UNAVAILABLE: 503,
} as const;

export interface ApiContext<T> {
  userId: string;
  body: T;
  req: Request;
  params: Record<string, string>;
}

interface ApiOptions<T> {
  /** "required" (default) exige sesión válida; "public" no (p. ej. /health). */
  auth?: "required" | "public";
  /** Esquema Zod para validar el cuerpo JSON; si no valida → 422. */
  schema?: ZodType<T>;
  /** true en escrituras: exige que el Origin (si viene) esté en la allowlist (CSRF/CORS). */
  mutation?: boolean;
  /** Bytes de cuerpo que la ruta acepta leer; por encima → 413. Por defecto, CUERPO_MAX.porDefecto. */
  maxBodyBytes?: number;
  /**
   * Compuerta de escrituras (feature cambio-no-se-pierde, FR-3606). "write": la ruta incrementa la
   * revisión del libro y consta como escritura en curso desde que llega hasta que responde.
   * "read": la ruta espera (tope 5 s) a las escrituras en curso de su sesión o cuenta antes de leer.
   * Ausente: la ruta no participa (preferencias, vista previa, agente).
   */
  gate?: "write" | "read";
  /**
   * Feature cambio-no-se-pierde (FR-3607): la ruta acepta el cuerpo con `Content-Encoding: gzip`.
   * Opt-in por ruta (NFR-3608): solo `PUT /api/v1/ledger`, cuyo cliente comprime los guardados que
   * no caben en el tope de un envío `keepalive`.
   */
  gzip?: boolean;
}

/**
 * Lee el cuerpo como JSON sin pasar de `max` bytes (BG-090). Antes era `req.json()`, que lee lo que
 * llegue: el cuerpo entero quedaba en memoria antes de que nadie pudiera decir que era demasiado.
 *
 * Mira primero el tamaño DECLARADO (rechazo barato, sin leer nada) y después cuenta los bytes que
 * llegan de verdad, porque un cuerpo troceado no declara su tamaño y una cabecera puede mentir.
 *
 * FR-3607 / NFR-3608: con `gzip`, un cuerpo `Content-Encoding: gzip` se descomprime con el MISMO
 * tope en la salida (`maxOutputLength`): la descompresión se detiene al cruzarlo, así que un cuerpo
 * de pocos KB que se expande sin medida es un 413 y no memoria agotada. Solo gzip: cualquier otra
 * codificación en una ruta que lo acepta es `"codificacion"` (400). Sin `gzip`, la cabecera se
 * ignora y el cuerpo se lee como siempre.
 *
 * @returns `null` si el cuerpo (o lo descomprimido) supera `max`; `"codificacion"` si no se puede
 *   descomprimir; si no, `{ raw }` — `raw` es `undefined` cuando el JSON no se puede leer, que el
 *   esquema rechaza después con 422, igual que antes.
 */
export async function leerJson(req: Request, max: number): Promise<{ raw: unknown } | null>;
export async function leerJson(
  req: Request,
  max: number,
  gzip: boolean | undefined
): Promise<{ raw: unknown } | null | "codificacion">;
export async function leerJson(
  req: Request,
  max: number,
  gzip = false
): Promise<{ raw: unknown } | null | "codificacion"> {
  const codificacion = gzip ? (req.headers.get("content-encoding") ?? "identity").trim().toLowerCase() : "identity";
  if (codificacion !== "identity" && codificacion !== "gzip") return "codificacion";
  if (Number(req.headers.get("content-length") ?? NaN) > max) return null;
  if (!req.body) return { raw: undefined };
  const lector = req.body.getReader();
  const trozos: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await lector.cancel();
      return null;
    }
    trozos.push(value);
  }
  let bytes: Buffer = Buffer.concat(trozos);
  if (codificacion === "gzip") {
    try {
      bytes = await gunzipAsync(bytes, { maxOutputLength: max });
    } catch (err) {
      // Node corta la descompresión al pasar de `maxOutputLength` con este código; todo lo demás es
      // un gzip ilegible.
      return (err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? null : "codificacion";
    }
  }
  try {
    return { raw: JSON.parse(bytes.toString("utf8")) };
  } catch {
    return { raw: undefined };
  }
}

type RouteHandler<T> = (ctx: ApiContext<T>) => Response | Promise<Response>;
// Forma del segundo argumento que Next 15 pasa a los route handlers (RouteContext). Debe ser
// requerido y con params string|string[] o `next build` rechaza el export.
type NextRouteCtx = { params: Promise<Record<string, string | string[]>> };

let _rid = 0;
function nextRequestId(): string {
  _rid = (_rid + 1) % 1_000_000;
  return _rid.toString(36).padStart(4, "0");
}

/** Respuesta JSON con status. */
export function json(data: unknown, status: number = HTTP.OK): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Respuesta de error con forma única { error: { code, message } }. */
export function apiError(code: string, message: string, status: number): Response {
  return json({ error: { code, message } }, status);
}

/**
 * Envuelve un handler de ruta con auth + validación + log + control de Origin.
 * @param opts política de la ruta (auth, schema, mutation)
 * @param handler el handler que recibe { userId, body, req, params }
 * @returns una función compatible con los route handlers de Next (GET/POST/PUT/...)
 */
export function withApi<T = unknown>(opts: ApiOptions<T>, handler: RouteHandler<T>) {
  return async (req: Request, routeCtx?: NextRouteCtx): Promise<Response> => {
    // env() es memoizado y se resuelve en runtime (no al invocar withApi al cargar la ruta): así
    // `next build` no exige las envs al recolectar page data (NFR-510: validar en boot, no en build).
    const e = env();
    const start = performance.now();
    const rid = nextRequestId();
    const path = new URL(req.url).pathname;
    let status: number = HTTP.SERVER_ERROR;
    // FR-3606: la escritura consta desde AQUÍ —antes de autenticar y de leer el cuerpo—. Una lectura
    // de la misma sesión que llegue mientras tanto espera a que esta termine. Ver server/writeGate.
    // Las cookies ordenadas: la misma sesión da la misma clave aunque el navegador las mande en otro orden.
    const claveSesion = opts.gate
      ? (req.headers.get("cookie") ?? "").split(";").map((c) => c.trim()).filter(Boolean).sort().join("; ")
      : "";
    const paso = opts.gate === "write" ? writeGate.entrar(claveSesion) : null;

    const finish = (res: Response): Response => {
      status = res.status;
      return res;
    };

    try {
      // 1) Origin allowlist para mutaciones (defensa CSRF/CORS; nunca '*').
      if (opts.mutation) {
        const origin = req.headers.get("origin");
        if (origin && !e.allowedOrigins.includes(origin)) {
          return finish(apiError("origin_not_allowed", "Origen no permitido", HTTP.FORBIDDEN));
        }
      }

      // 2) Autenticación (FR-504): sin sesión válida → 401 y cero datos.
      let userId = "";
      if (opts.auth !== "public") {
        const user = await getSessionUser(req.headers);
        if (!user) return finish(apiError("unauthorized", "Autenticación requerida", HTTP.UNAUTHORIZED));
        userId = user.userId;
      }
      paso?.vincular(userId);
      // FR-3606: la lectura responde el estado POSTERIOR a las escrituras en curso de su cuenta.
      if (opts.gate === "read") await writeGate.esperar(claveSesion, userId);

      // 3) Validación del cuerpo (FR-507): payload inválido → 422 antes de tocar la BD. Y antes
      //    que eso, su tamaño: un cuerpo desmedido es 413 sin llegar a validarse (BG-090).
      let body = undefined as T;
      if (opts.schema) {
        const leido = await leerJson(req, opts.maxBodyBytes ?? CUERPO_MAX.porDefecto, opts.gzip);
        if (leido === "codificacion") {
          return finish(apiError("invalid_encoding", "Codificación del cuerpo no admitida", HTTP.BAD_REQUEST));
        }
        if (!leido) {
          return finish(apiError("payload_too_large", "Cuerpo demasiado grande", HTTP.PAYLOAD_TOO_LARGE));
        }
        const parsed = opts.schema.safeParse(leido.raw);
        if (!parsed.success) {
          return finish(apiError("invalid_payload", "Cuerpo inválido", HTTP.UNPROCESSABLE));
        }
        body = parsed.data;
      }

      const params = (routeCtx ? await routeCtx.params : {}) as Record<string, string>;
      return finish(await handler({ userId, body, req, params }));
    } catch (err) {
      // Nunca filtrar el detalle interno al cliente; se registra server-side.
      console.error(`[api] ${rid} ${req.method} ${path} error:`, err);
      return finish(apiError("internal_error", "Error interno", HTTP.SERVER_ERROR));
    } finally {
      paso?.salir();
      // Log estructurado (NFR-502): [ts] METHOD /path STATUS (dur) rid.
      const dur = Math.round(performance.now() - start);
      console.log(`[${new Date().toISOString()}] ${req.method} ${path} ${status} (${dur}ms) rid=${rid}`);
    }
  };
}
