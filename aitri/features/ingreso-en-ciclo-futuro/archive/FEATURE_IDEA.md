## Feature
El dueño puede contar un ingreso en el ciclo de su fecha o en cualquier ciclo posterior, nunca en uno anterior. Lo elige desde la app (al registrar o editar) o desde el agente (al registrar o corregir). La ventana en que la app y el agente proponen solos el ciclo que abre (FR-2406) pasa de 3 días de calendario a 3 días hábiles antes del corte, y los fines de semana y festivos de Colombia que caigan en medio se suman a la ventana.

## Problem / Why
Origen: BL-097. El 2026-11-30 Cesar eligió la opción B: manual, y el bot pregunta. El 2026-12-09 lo amplió: «no quiero que sea rígido; el usuario debería poder decidir si en diciembre, enero o junio, siempre que sea a futuro y no pasado».

Problema 1, el salario adelantado. Cuando el 21 cae en fin de semana o festivo, el salario llega 1 a 3 días antes. El agente lo registra por su fecha, en el ciclo que cierra. Ese ciclo muestra dos salarios y el siguiente arranca sin ingreso. Pasó en UAT el 20-nov-2026 y ocurre unas 4 o 5 veces al año. La app ya pregunta al registrar, y desde BG-110 (commit 80ed500) también al editar. Pero la puerta del agente siempre deriva el periodo de la fecha (FR-3408), no acepta otra cosa, y al corregir la fecha de un ingreso lo devuelve al ciclo de su fecha.

El mismo día añadió: «los días antes deberían ser hábiles + calendario. Si el 21 es viernes, pero llega tres días antes hábiles, contaría desde el 18; pero si el 21 es domingo o lunes festivo, se suman esos días no laborales a los 3 días hábiles».

Problema 2, la regla es rígida. Hoy solo hay dos opciones: el ciclo de la fecha, o el siguiente si cae en la ventana de 3 días. Un ingreso que el dueño quiere gastar más adelante no se puede asignar a ese ciclo. Por ejemplo, una prima de noviembre pensada para el gasto de junio, o un pago recibido el 10 que es del ciclo siguiente.

## Target Users
- El dueño de la cuenta (Cesar), desde la app (escritorio y móvil) y hablando con el agente.
- El agente T-Agent (token de agente), que registra y corrige en nombre del dueño.

## New Behavior
- Regla del dominio: un ingreso puede contar en el periodo de su fecha o en cualquier periodo posterior del calendario de la cuenta. Nunca en uno anterior. La fecha del banco se conserva siempre.
- Al registrar un ingreso desde la app, el dueño puede elegir en qué ciclo cuenta: el de su fecha o uno posterior. Si la fecha cae en la ventana del pago adelantado, la app sigue preguntando sola si cuenta en el ciclo que abre (FR-2406).
- Al editar un ingreso en la app (escritorio y móvil), el editor muestra en qué ciclo cuenta y deja cambiarlo por el de su fecha o uno posterior.
- Al registrar un ingreso, el agente puede indicar el ciclo donde cuenta. Si no lo indica, cuenta en el de su fecha, como hoy.
- Al corregir un ingreso, el agente puede cambiar el ciclo donde cuenta sin tocar ningún otro campo.
- Un ciclo anterior al de la fecha se rechaza con un código propio y estable, y el libro no cambia. También se rechaza cualquier ciclo distinto del de la fecha para un gasto o una operación de bolsillo.
- Editar el monto, la nota o la hoja deja el ingreso en el ciclo elegido. Al cambiar la fecha:
  - un ingreso que cuenta en el ciclo de su fecha sigue a la fecha, como hoy;
  - un ingreso que cuenta en un ciclo posterior se queda en ese ciclo si sigue siendo igual o posterior al de la nueva fecha;
  - si la nueva fecha cae después del ciclo elegido, pasa al ciclo de la nueva fecha.
- La ventana de la propuesta del ciclo que abre se cuenta en días hábiles. Desde el día anterior al corte se retrocede hasta juntar 3 días hábiles (lunes a viernes que no sean festivos de Colombia). Todos los días entre ese tercer día hábil y el día anterior al corte están en la ventana, sean hábiles o no. Ejemplos: corte el viernes 21-ago-2026, ventana del 18 al 20; corte el domingo 21-mar-2027, ventana del 17 al 20; corte el lunes festivo 21-ago-2028, ventana del 16 al 20. Los festivos de Colombia (fijos, trasladados al lunes por la Ley Emiliani y los que dependen de la Pascua) se calculan en el dominio, sin servicio externo.
- Cada movimiento que devuelve el agente lleva dos datos nuevos: en qué ciclo cuenta, y si la fecha cae en la ventana del pago adelantado, el ciclo que abre propuesto. Con eso el agente sabe cuándo preguntar sin calcular ciclos.
- Los cierres siguen mandando: no se puede contar un ingreso en un ciclo cerrado, ni sacarlo de uno cerrado.

## Success Criteria
- Dado una cuenta en ciclos con corte el 21 y un salario fechado el 19-nov, cuando el agente lo registra indicando el ciclo 2026-12, entonces queda en 2026-12 con fecha 19-nov. El Ejecutado y el Disponible quedan iguales que si se hubiera registrado así desde la app.
- Dado una prima fechada el 10-nov, cuando el dueño la registra desde la app eligiendo el ciclo de junio de 2027, entonces cuenta en 2027-06 y no en 2026-11, y conserva su fecha.
- Dado ese mismo ingreso, cuando alguien pide contarlo en 2026-10 (anterior a su fecha), entonces recibe un rechazo con el código propio y el libro no cambia.
- Dado un ingreso del 19-nov que ya cuenta en 2026-12, cuando el agente le corrige la fecha al 20-nov sin decir nada del ciclo, entonces sigue en 2026-12.
- Dado una cuenta con corte el 21 y el 21-ago-2028 lunes festivo, cuando entra un ingreso el 16-ago-2028, entonces la app y el agente proponen el ciclo que abre. Uno del 15-ago-2028 no lo proponen.
- Dado un ingreso del 19-nov registrado por su fecha, cuando el agente lo registra o lo lee, entonces la respuesta dice que cuenta en 2026-11 y que el ciclo que abre propuesto es 2026-12.

## Touch Points
- MODIFICA FR-2405 y FR-2406 (feature ciclos). La validez del periodo de un movimiento (`isValidMovementPeriod` en `src/domain/cycles.ts`) pasa de «el de su fecha, o el que abre dentro de la ventana» a «el de su fecha o uno posterior, para ingresos». La ventana queda solo como propuesta, y su cálculo (`proposeOpeningCycle`, `OPENING_WINDOW_DAYS`) pasa a días hábiles con festivos de Colombia. La frontera del ciclo sigue nominal (decisión del 10-sep-2026); solo cambia la ventana de la propuesta.
- MODIFICA FR-2505 (editar un movimiento) y lo hecho en BG-110 y BG-099. Afecta a `editMovement` (`src/domain/adjust.ts`), `movementEditVerdict` (`src/domain/movementEditVerdict.ts`), `MovementEditor.tsx`, `mobile/MovementEditScreen.tsx` y `OpeningCycleChoice.tsx`.
- MODIFICA el registro de la app: `Register.tsx` (escritorio y móvil) y el esquema del navegador (`src/server/schemas.ts`).
- MODIFICA FR-3408 y FR-3411 (feature tony-ledger). El periodo del agente deja de salir siempre de la fecha. Afecta a `src/server/agent/schemas.ts`, `src/server/data/agentRepo.ts`, `src/server/agent/responses.ts` y `codes`, y a `docs/agent-api.md`.
- AMPLÍA la forma del movimiento del agente (FR-3416), de forma aditiva.
- REVISAR quién más usa `isValidMovementPeriod`: la reparación de ajustes de apertura (`repairOpeningAdjustmentDates`) y la validación del guardado completo (`ledgerRepo.ts`). Un cambio de configuración de ciclos no debe deshacer en silencio un ingreso diferido.

## Must Not Break (Regression Boundary)
- Un ingreso o gasto registrado sin indicar ciclo, desde la app o el agente, sigue cayendo en el periodo de su fecha, en modo mes y en modo ciclo (FR-2405, FR-3408).
- La pregunta del ciclo que abre en la ventana del pago adelantado (FR-2406, BG-110) sigue apareciendo al registrar y al editar.
- Editar sin tocar nada un ingreso que ya cuenta en el ciclo que abre no lo devuelve a su fecha (BG-110). Editar su monto con el ciclo anterior cerrado sigue permitido (BG-099).
- Los gastos y las operaciones de bolsillo siguen contando solo en el periodo de su fecha.
- La idempotencia por referencia del agente (FR-3409) no cambia.
- Los esquemas del agente siguen siendo estrictos (NFR-3411): un campo desconocido da 422.
- Los guardias de cierre, de reglas de reserva y de hoja siguen respondiendo igual en la app y en el agente.

## Out of Scope
- Que T-Agent pregunte y mande el ciclo. Es la parte 3 de BL-097 y va en el repositorio de T-Agent, con su propio pipeline.
- Contar un gasto o una operación de bolsillo en otro periodo.
- El ciclo por días hábiles (opción A) y el modo automático para la hoja Salario (opción C), descartados el 2026-11-30.
- Cambiar los rangos visibles de los ciclos o su frontera nominal.
- El Tony original (perfil `ledger`), que no tiene ciclos.
- Corregir el movimiento de UAT del 20-nov (L078), que se movió a mano al 21. Se hace como cambio de datos cuando esto esté en UAT.

## Assumptions
- [ASSUMPTION] Los festivos son los de Colombia, fijos en el código y no configurables.
- [ASSUMPTION] Solo ingresos. Cesar habló de ingresos; los gastos quedan como hoy.
- [ASSUMPTION] La regla vale en modo mes y en modo ciclo, con el periodo de cada modo.
- [ASSUMPTION] La app ofrece un rango acotado de ciclos posteriores (p. ej. hasta 12). El agente puede indicar cualquier periodo posterior que el calendario acepte.
