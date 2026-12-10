# UX / Design Spec — ingreso-en-ciclo-futuro

Archetype: [CLINICAL/TRUST] — reason: finanzas personales; el producto ya fija su sistema visual (tema claro/oscuro zinc de `stack-upgrade-theme`, sin decoración), y esta feature construye DENTRO de él. No hay mockups nuevos: se reutilizan los componentes vigentes del registro y de los editores.

Alcance de UI: FR-3502 (registrar) y FR-3503 (editor de escritorio y editor del teléfono). FR-3509 cambia solo CUÁNDO aparece la propuesta que ya existe (`OpeningCycleChoice`), no su forma. FR-3505/3506/3508/3510 son de la puerta del agente y no tienen UI (FR-3510, re-apertura del 2026-12-09: la consulta de periodo del agente propone el ciclo que abre; la pantalla no cambia).

Preview: UX_PREVIEW.html (mismo directorio) — lectura de los tokens del producto con el control nuevo encima; no vinculante.

## User Flows

### Flujo 1 — Registrar un ingreso que cuenta en un ciclo posterior (Dueño, FR-3502)
- **Entrada:** botón Registrar (escritorio: panel lateral; teléfono ≤760 px: pantalla de registro). Es el MISMO componente `Register` en los dos shells.
- **Pasos:**
  1. Elige tipo **Ingreso**, escribe el monto y la categoría, como hoy.
  2. Bajo el campo de fecha aparece la fila **«Cuenta en»** con un selector cuyo valor por defecto es el periodo de la fecha, marcado «(su fecha)». En modo ciclo reemplaza a la línea de texto `register-cycle` («Ciclo · Noviembre · 21 oct – 20 nov»): el selector muestra lo mismo y además se puede cambiar.
  3. Abre el selector y elige, p. ej., «Junio 2027 · 21 may – 20 jun».
  4. Bajo el selector aparece la ayuda «Fecha 10 nov 2026 · cuenta en Junio 2027» (texto secundario), para que se vea que la fecha no cambia.
  5. Guarda. Confirmación habitual (`ConfirmOverlay`).
- **Salida:** formulario listo para el siguiente; la elección vuelve a «(su fecha)» (igual que la propuesta tras BG-071).
- **Con fecha en la ventana del pago adelantado (FR-3509):** sigue apareciendo la tarjeta `OpeningCycleChoice` con «Mantener en Noviembre» / «Contar en Diciembre · 21 nov – 20 dic». Esa tarjeta y el selector son DOS vistas del MISMO valor: aceptar la propuesta pone el selector en Diciembre; elegir Diciembre en el selector marca «Contar en Diciembre» en la tarjeta; elegir otro ciclo deja la tarjeta sin opción marcada como «Contar en…» y con «Mantener» desmarcado también (el selector manda).
- **Cambiar la fecha** después de elegir: el selector vuelve a «(su fecha)» de la fecha nueva si el ciclo elegido quedó antes de ella; si sigue siendo igual o posterior, se conserva.
- **Ruta de error:**
  - Ciclo cerrado: aparece en la lista DESHABILITADO con el sufijo «· cerrado»; no se puede elegir. Si se cerró con el formulario abierto, al guardar se ve el aviso vigente de periodo cerrado bajo el selector y no se guarda.
  - Ciclo fuera del rango del presupuesto: no aparece en la lista (la lista solo tiene periodos que el calendario acepta).
  - Fecha fuera del rango (`outOfRange`, hoy): el selector se deshabilita y se ve el texto actual «Fuera del rango de tu presupuesto».
- **Escape:** cerrar el panel / volver, como hoy; nada se guarda.

### Flujo 2 — Ver y cambiar dónde cuenta un ingreso en el editor de escritorio (Dueño, FR-3503)
- **Entrada:** clic en un ingreso del Detalle de la celda → `MovementEditor` en línea.
- **Pasos:**
  1. En la fila de Fecha / Categoría se añade, para ingresos, un tercer campo **«Cuenta en»** con el mismo `Select` que Categoría. Valor inicial: el periodo donde cuenta HOY el movimiento.
  2. Si ese periodo no es el de su fecha, bajo la fila se ve «Fecha 10 nov 2026 · cuenta en Junio 2027».
  3. Elige otro ciclo → aparece el aviso existente `edit-period-notice` «Pasará a «Diciembre 2026 · 21 nov – 20 dic»».
  4. Enter o Guardar.
- **Salida:** el editor se cierra; el ingreso sale del Detalle de la celda de origen y aparece en el de destino.
- **Ruta de error:** ciclo destino cerrado → opción deshabilitada; ciclo ORIGEN cerrado (el ingreso está en un ciclo cerrado) → el selector se deshabilita y se ve el aviso vigente `edit-closed-warning` «Junio 2027 está cerrado. Para cambiar sus movimientos, reábrelo desde el cierre de mes.». Abrir y guardar sin tocar nada no mueve el ingreso.
- **Escape:** Escape o Cancelar cierran sin cambios (comportamiento vigente, TC-DDC-099e).

### Flujo 3 — Lo mismo en el editor del teléfono (Dueño, FR-3503)
- **Entrada:** Detalle → tocar el ingreso → `MovementEditScreen`.
- **Pasos:** bajo `DateTimeField` (y bajo la tarjeta de propuesta, si aparece) va el campo **«Cuenta en»**, ancho completo, con la ayuda «Fecha … · cuenta en …» si difiere. Guardar se habilita en cuanto el valor cambia (regla vigente `unchanged`).
- **Salida / error / escape:** iguales al Flujo 2, con los avisos del editor del teléfono vigentes. Las opciones son exactamente las mismas que en escritorio para el mismo ingreso.

### Flujo 4 — Gasto u operación de bolsillo
- El campo «Cuenta en» NO aparece (ni en el registro ni en los editores). En modo ciclo, el registro sigue mostrando la línea de texto `register-cycle` como hoy.

## Component Inventory

### Registrar (`Register`, escritorio y teléfono)
| Componente | Estados | Comportamiento | Heurísticas |
|---|---|---|---|
| **Selector «Cuenta en»** (`CountsInSelect`, nuevo; usa `Select` de `./ui/select`, el mismo de Categoría) — testid `register-counts-in` | **default:** valor = periodo de la fecha, etiqueta «Noviembre 2026 · 21 oct – 20 nov (su fecha)» · **loading:** n/a (el calendario ya está en memoria; mientras hidrata el registro entero muestra su skeleton) · **error:** si el elegido está cerrado al guardar, borde `--error` y el aviso de cierre debajo; no guarda · **empty:** nunca vacío: como mínimo tiene «(su fecha)» · **disabled:** fecha fuera de rango, o tipo ≠ ingreso (entonces no se monta) | Opciones: el periodo de la fecha + los 12 siguientes del calendario; cada una «Mes Año · rango» (en modo mes sin rango). Cerrados deshabilitados con «· cerrado». Teclado: flechas + Enter, como Categoría | H1, H4 (mismo control que Categoría), H5 (cerrados no elegibles), H6 (etiqueta visible) |
| Ayuda «Fecha … · cuenta en …» — testid `register-counts-in-hint` | default (visible solo si elegido ≠ su fecha) · resto n/a | Texto `caption` `--fg-secondary`; fecha corta + mes elegido | H1, H2 |
| Tarjeta de propuesta (`OpeningCycleChoice`, vigente) | sin cambios de forma; aparece según FR-3509 | Sincronizada con el selector (mismo valor) | H4 |
| Línea `register-cycle` (vigente) | se conserva para gasto y bolsillo; para ingreso la reemplaza el selector | — | H8 |

### Editor de escritorio (`MovementEditor`)
| Componente | Estados | Comportamiento | Heurísticas |
|---|---|---|---|
| **Selector «Cuenta en»** — testid `edit-counts-in` | default (periodo actual del movimiento) · loading n/a · error (destino cerrado: opción deshabilitada; carrera → `edit-closed-warning`) · empty n/a · disabled (origen cerrado) | Mismo `CountsInSelect`; misma lista que el registro, calculada desde la fecha del borrador; si el periodo actual está más allá de los 12, se incluye igual | H3 (Escape), H4, H5 |
| Ayuda «Fecha … · cuenta en …» — `edit-counts-in-hint` | visible si difiere | igual que en el registro | H1 |
| `edit-period-notice` (vigente) | — | Ya anuncia «Pasará a …» cuando cambia el periodo | H1 |

### Editor del teléfono (`MovementEditScreen`)
| Componente | Estados | Comportamiento | Heurísticas |
|---|---|---|---|
| **Selector «Cuenta en»** — `mb-edit-counts-in` | iguales al de escritorio | ancho completo, alto `--control-md` (40 px) | H4, H7 |
| Ayuda — `mb-edit-counts-in-hint` | visible si difiere | — | H1 |

## Nielsen Compliance
- **Registrar:** H1 la ayuda dice dónde contará antes de guardar; H4 el control es el mismo `Select` que Categoría y la tarjeta de propuesta no cambia; H5 los ciclos cerrados y anteriores no se pueden elegir (la lista empieza en «su fecha»); H6 etiqueta «Cuenta en» siempre visible; H8 un solo control nuevo, y en gastos no aparece. Compromiso: en la ventana del pago adelantado hay dos controles para el mismo dato (tarjeta + selector); se acepta porque la tarjeta es la pregunta guiada que el dueño ya conoce y el selector es el control general, y están sincronizados.
- **Editor de escritorio:** H1 «Pasará a …» y la ayuda; H3 Escape cancela; H5 opciones cerradas deshabilitadas; H9 el aviso de cierre dice qué hacer (reabrir desde el cierre de mes).
- **Editor del teléfono:** H4 mismas opciones que escritorio; H7 control de 40 px alcanzable con el pulgar; H9 mismos avisos.

## Design Tokens
Fuente: el estándar vigente del producto (`src/app/globals.css`, feature `stack-upgrade-theme`). No se añade ningún token. Razón de cada uno: es el que ya usa el control equivalente (Categoría).

| Rol | Claro | Oscuro | Uso aquí |
|---|---|---|---|
| background `--bg` | #f7f7f8 | #131316 | lienzo |
| surface `--bg-card` | #ffffff | #1b1b1f | panel del registro / editor |
| surface-2 `--bg-elevated` | #ffffff | #26262b | lista desplegable del selector |
| hover `--bg-card-hover` | #f1f1f3 | #26262b | opción en foco |
| primary / accent `--primary` | #1c1c1f | #f4f4f5 | foco del selector |
| text-primary `--fg` | #1c1c1f | #f4f4f5 | valor elegido |
| text-secondary `--fg-secondary` | #55555d | #b4b4bb | etiqueta «Cuenta en» y ayuda |
| text-muted `--fg-muted` | #6b6b73 | #9b9ba3 | sufijos «(su fecha)» y «· cerrado» |
| border `--border` | #e3e3e7 | #33333a | borde del selector |
| border-strong `--border-strong` | #d3d3d9 | #43434c | tarjeta de propuesta (vigente) |
| error `--error` = `--alert-strong` | #ad3932 | #ec6a66 | aviso de cierre |

- **Tipografía:** `--font-sans` (Inter) para etiquetas; montos y fechas en `tabular`; tamaños vigentes: etiqueta `text-sm`/`caption`, valor `text-caption` en el editor de escritorio (igual que Categoría).
- **Espaciado:** escala base 4 px; separación entre campos `gap-3` en el registro y `gap-1.5` en el editor de escritorio (los vigentes).
- **Radios / alturas:** `--radius-sm` 8 px; alto `--control-md` 40 px en registro y teléfono.
- **Contraste (calculado sobre la superficie donde va el control):** `--fg` 17.0:1 (claro, sobre #ffffff) / 15.6:1 (oscuro, sobre #1b1b1f); `--fg-secondary` 7.38:1 / 8.33:1; `--fg-muted` 5.28:1 / 6.22:1, y 4.68:1 / 5.46:1 sobre la opción en foco (`--bg-card-hover` claro, `--bg-elevated` oscuro); `--error` 6.16:1 / 5.58:1. Todo ≥4.5:1 (AA texto normal). Sin huecos.
- **Responsive:** 375 px — selector ancho completo en una línea propia, la lista desplegable no supera el ancho de la pantalla y el texto largo de la opción se recorta con elipsis (sin desbordar; holgura ≥8 px por la diferencia de medición Linux/macOS). 768 px y 1440 px — en el registro, ancho completo de la columna; en el editor de escritorio comparte fila con Fecha y Categoría (`flex-1 min-w-0`).
- **Motion:** el de `Select` vigente; respeta `prefers-reduced-motion`.
