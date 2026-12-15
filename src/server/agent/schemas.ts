/**
 * Module: server/agent/schemas
 * Purpose: Los esquemas Zod de entrada de la puerta para agentes (NFR-3411). ESTRICTOS: un campo de
 *   más es un cliente que cree estar mandando algo que no existe —un periodo, un ownerId— y es
 *   mejor un 422 que un silencio. Reutilizan los validadores del dominio (monto, fecha) para que el
 *   agente y la app no puedan divergir en qué es un dato válido.
 * Dependencies: zod, @/domain/validation
 */
import { z } from "zod";
import { MOVEMENT_DATE, PERIOD_KEY, amountSchema } from "@/domain/validation";

/** Longitud máxima de un id de nodo o de un extremo De→A. */
export const AGENT_ID_MAX = 64;
/** Longitud máxima de la referencia de origen (FR-3409). */
export const AGENT_REF_MAX = 128;
/** Longitud máxima de la nota de un movimiento. */
export const AGENT_NOTE_MAX = 280;
/** Prefijo con el que una ruta señala «por referencia» en vez de por id: /movements/ref:L300. */
export const REF_KEY_PREFIX = "ref:";

/**
 * Texto que se puede guardar y volver a leer igual. Postgres rechaza el carácter nulo en `text`
 * —la escritura acabaría en un 500 con la sentencia y sus parámetros en el log—, y un sustituto
 * Unicode suelto se guarda como otro carácter: dos referencias distintas acabarían siendo la misma.
 * Los saltos de línea y el tabulador de una nota sí valen.
 */
const DE_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** Un sustituto alto sin su bajo detrás, o un bajo sin su alto delante. */
const SUSTITUTO_SUELTO = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const textoLimpio = (s: string): boolean => !DE_CONTROL.test(s) && !SUSTITUTO_SUELTO.test(s);
const MSG_TEXTO = "Contiene caracteres de control o Unicode mal formado";

const nodeId = z.string().min(1).max(AGENT_ID_MAX).refine(textoLimpio, MSG_TEXTO);
const ref = z.string().min(1).max(AGENT_REF_MAX).refine(textoLimpio, MSG_TEXTO);
const note = z.string().max(AGENT_NOTE_MAX).refine(textoLimpio, MSG_TEXTO).nullable().optional();

/**
 * Registrar un gasto o un ingreso. Sin `period`, el servidor lo deriva de la fecha (FR-3408). Con él,
 * el servidor lo valida con la regla única (FR-3501, FR-3505): para un ingreso, el de su fecha o uno
 * posterior; para un gasto, solo el de su fecha.
 */
const gastoOIngreso = z
  .object({
    type: z.enum(["expense", "income"]), target: nodeId, amount: amountSchema, date: MOVEMENT_DATE,
    period: PERIOD_KEY.optional(), note, ref,
  })
  .strict();

/** Registrar una operación de bolsillo: reservar, sacar o mover (extremos De→A). Sin `period`: va por su fecha. */
const bolsillo = z
  .object({ type: z.literal("transfer"), from: nodeId, to: nodeId, amount: amountSchema, date: MOVEMENT_DATE, note, ref })
  .strict();

/**
 * Cuerpo de POST /api/agent/v1/movements.
 * @aitri-trace FR-ID: FR-3408, US-ID: US-3408, AC-ID: AC-3408c, TC-ID: TC-AGT-085f, TC-AGT-036f, TC-AGT-094f
 * @aitri-trace FR-ID: FR-3505, US-ID: US-3505, AC-ID: AC-3505d, TC-ID: TC-ICF-043f, TC-ICF-113h, TC-ICF-114e
 */
export const agentMovementSchema = z.union([gastoOIngreso, bolsillo]);
export type AgentMovementInput = z.infer<typeof agentMovementSchema>;

/**
 * Cuerpo de PATCH /api/agent/v1/movements/{key}: al menos un campo, y solo estos cinco. La referencia
 * no se puede cambiar; el periodo sí (FR-3506), con la regla única.
 * @aitri-trace FR-ID: FR-3411, US-ID: US-3411, AC-ID: AC-3411c, TC-ID: TC-AGT-116f
 * @aitri-trace FR-ID: FR-3506, US-ID: US-3506, AC-ID: AC-3506a, TC-ID: TC-ICF-054e
 */
export const agentPatchSchema = z
  .object({ amount: amountSchema.optional(), date: MOVEMENT_DATE.optional(), note, target: nodeId.optional(), period: PERIOD_KEY.optional() })
  .strict()
  .refine((p) => Object.keys(p).length > 0, "Nada que cambiar");
export type AgentPatchInput = z.infer<typeof agentPatchSchema>;
