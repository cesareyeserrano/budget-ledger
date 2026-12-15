/**
 * Feature ingreso-en-ciclo-futuro · EP-03 — el selector «Cuenta en» en el registro y en los editores.
 *
 * Módulo:       tests/e2e/ingreso-en-ciclo-futuro.spec.ts
 * Propósito:    Lo que el dueño VE: elegir en qué ciclo cuenta un ingreso al registrarlo (FR-3502) y al
 *               editarlo en escritorio y en el teléfono (FR-3503), con los ciclos cerrados deshabilitados,
 *               la sincronía con la propuesta del ciclo que abre y el ancho a 375 px.
 * Dependencias: ./helpers (sesión por worker, siembra, ciclos, reloj fijo), ../fixtures/ciclos.
 *
 * Cifras inventadas. Ciclos con día de pago 21: «2026-12» va del 21-nov-2026 al 20-dic-2026. «Hoy» se
 * fija en cada caso (reloj del navegador y cabecera del servidor), así que la suite no depende de la
 * fecha real.
 */
import { test, expect, type Page } from "./helpers/fixtures";
import { seedLedger } from "./helpers/seed";
import { applyCycles, closeViaApi, fixToday } from "./helpers/cycles";
import { NODOS_SYN } from "../fixtures/ciclos";
import type { LedgerState, Movement } from "@/domain/types";

const DESK = { width: 1440, height: 900 };
const MOBILE = { width: 375, height: 812 };
/** Holgura de ancho: Linux mide el texto unos 3 px más ancho que macOS. */
const HOLGURA = 8;

const ingreso = (id: string, amount: number, date: string, period: string): Movement => ({
  id, ownerId: "local", type: "income", catId: "c-salario", subId: null, target: "c-salario", amount,
  period: period as Movement["period"], createdAt: 1, date,
});

/** Ciclos activos (día 21), libro sembrado y, si se pide, mes de inicio declarado. */
async function preparar(page: Page, hoy: string, movements: Movement[] = [], inicio?: string): Promise<void> {
  await fixToday(page, hoy);
  await applyCycles(page, { mode: "cycle", anchorDay: 21 });
  const actuals: LedgerState["actuals"] = {};
  for (const m of movements) actuals[m.target] = { ...(actuals[m.target] ?? {}), [m.period]: (actuals[m.target]?.[m.period] ?? 0) + m.amount };
  await seedLedger(page, { nodes: NODOS_SYN, budgets: {}, actuals, movements });
  if (inicio) {
    const rev = ((await (await page.request.get("/api/v1/ledger")).json()) as { revision: number }).revision;
    const res = await page.request.put("/api/v1/ledger/start", { data: { baseRevision: rev, startMonth: inicio, openingBalance: 0 } });
    expect(res.ok(), await res.text()).toBe(true);
  }
}

/** Cierra `n` periodos en orden, con «hoy» del servidor en `hoy`. */
async function cerrar(page: Page, hoy: string, n: number): Promise<void> {
  await page.context().setExtraHTTPHeaders({ "x-ledger-today": hoy });
  for (let i = 0; i < n; i++) expect(await closeViaApi(page)).toBe(200);
}

async function abrirRegistro(page: Page, viewport = DESK): Promise<void> {
  await page.setViewportSize(viewport);
  await page.goto("/");
  const nuevo = page.getByRole("button", { name: "Nuevo movimiento" });
  await expect(page.getByTestId("date-field").or(nuevo).first()).toBeVisible();
  if (!(await page.getByTestId("date-field").isVisible())) await nuevo.click();
  await expect(page.getByTestId("date-field")).toBeVisible();
}

/** Elige un día en el calendario del Registro (react-day-picker con desplegables). */
async function fijarFecha(page: Page, iso: string): Promise<void> {
  const [y, m] = iso.split("-").map(Number) as [number, number];
  await page.getByTestId("date-field").click();
  const pop = page.getByTestId("date-popover");
  await expect(pop.locator("select.rdp-years_dropdown")).toBeVisible();
  await pop.locator("select.rdp-years_dropdown").selectOption(String(y));
  await pop.locator("select.rdp-months_dropdown").selectOption(String(m - 1));
  await pop.locator(`[data-day="${iso}"]:not([data-outside]) button`).click();
  await expect(pop).toHaveCount(0);
}

/** Abre el selector «Cuenta en» y elige la opción que empieza por `texto`. */
async function elegir(page: Page, prefijo: string, texto: string): Promise<void> {
  await page.getByTestId(`${prefijo}counts-in`).click();
  await page.getByRole("option", { name: new RegExp(`^${texto}`) }).click();
}

/** El libro guardado en el servidor, con su revisión. */
async function readLedger(page: Page): Promise<{ state: LedgerState; revision: number }> {
  const res = await page.request.get("/api/v1/ledger");
  expect(res.status()).toBe(200);
  return (await res.json()) as { state: LedgerState; revision: number };
}

const periodosDe = async (page: Page, amount: number): Promise<string[]> =>
  (await readLedger(page)).state.movements.filter((m: Movement) => m.amount === amount).map((m: Movement) => m.period);

const celda = (page: Page, node: string, month: string) =>
  page.locator(`[data-cell="${node}"][data-month="${month}"][data-plane="actual"]`).first();

async function abrirEditorEscritorio(page: Page, period: string): Promise<ReturnType<Page["locator"]>> {
  await celda(page, "c-salario", period).click();
  const panel = page.getByTestId("cell-notes");
  await expect(panel).toBeVisible();
  await panel.getByTestId("detail-row").first().getByLabel("Editar movimiento").click();
  const editor = panel.getByTestId("movement-editor");
  await expect(editor).toBeVisible();
  return editor;
}

/** Abre en el teléfono la edición del único ingreso de Salario del periodo en curso. */
async function abrirEditorMovil(page: Page): Promise<void> {
  await page.getByTestId("mb-nav").getByRole("tab", { name: "Presupuesto" }).click();
  await expect(page.getByTestId("mb-budget")).toBeVisible();
  for (let i = 0; i < 12; i++) {
    const plegadas = page.locator('[data-testid="mb-row"][aria-expanded="false"]');
    if ((await plegadas.count()) === 0) break;
    await plegadas.first().click();
  }
  await page.getByTestId("mb-row").filter({ has: page.getByTestId("mb-row-name").getByText("Salario", { exact: true }) }).click();
  await expect(page.getByTestId("mb-leaf")).toBeVisible();
  await page.getByTestId("mb-mov-edit").first().click();
  await expect(page.getByTestId("mb-edit-form")).toBeVisible();
}

const textosDeOpciones = (page: Page) => page.getByRole("option").allInnerTexts();

/** Relación de contraste WCAG entre dos colores «rgb(...)». */
function contraste(a: string, b: string): number {
  const lum = (s: string) => {
    const [r, g, bl] = (s.match(/\d+(\.\d+)?/g) ?? ["0", "0", "0"]).slice(0, 3).map(Number).map((c) => {
      const x = c / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}
/** El primer fondo opaco subiendo desde el elemento. */
const fondo = (loc: ReturnType<Page["locator"]>) => loc.evaluate((el) => {
  for (let n: Element | null = el; n; n = n.parentElement) {
    const c = getComputedStyle(n).backgroundColor;
    if (c && !c.endsWith(", 0)") && c !== "transparent") return c;
  }
  return "rgb(255, 255, 255)";
});

test.describe("FR-3502 · registrar un ingreso eligiendo el ciclo", () => {
  test("TC-ICF-010h: registrar un ingreso eligiendo junio de 2027 lo cuenta allí y conserva la fecha", async ({ page }) => {
    // @aitri-tc TC-ICF-010h
    await preparar(page, "2026-11-10");
    await abrirRegistro(page);
    await page.getByTestId("type-income").click();
    await page.getByTestId("amount-input").fill("1000000");
    await page.getByTestId("category-c-salario").click();
    await elegir(page, "register-", "Junio 2027");
    await expect(page.getByTestId("register-counts-in-hint")).toHaveText("Fecha 10 nov 2026 · cuenta en Junio 2027");
    await page.getByTestId("save-button").click();
    await expect.poll(() => periodosDe(page, 1_000_000)).toEqual(["2027-06"]);
    const { state } = await readLedger(page);
    const mv = state.movements.find((m: Movement) => m.amount === 1_000_000)!;
    expect(mv.date!.slice(0, 10)).toBe("2026-11-10");
    expect(state.actuals["c-salario"]?.["2027-06"]).toBe(1_000_000);
    expect(state.actuals["c-salario"]?.["2026-11"] ?? 0).toBe(0);
  });

  test("TC-ICF-011e: sin tocar la elección, el ingreso cuenta en el periodo de su fecha", async ({ page }) => {
    // @aitri-tc TC-ICF-011e
    await preparar(page, "2026-11-10");
    await abrirRegistro(page);
    await page.getByTestId("type-income").click();
    await expect(page.getByTestId("register-counts-in")).toContainText("Noviembre 2026 · 21 oct – 20 nov (su fecha)");
    await expect(page.getByTestId("register-counts-in-hint")).toHaveCount(0);
    await page.getByTestId("amount-input").fill("200000");
    await page.getByTestId("category-c-salario").click();
    await page.getByTestId("save-button").click();
    await expect.poll(() => periodosDe(page, 200_000)).toEqual(["2026-11"]);
  });

  test("TC-ICF-012e: para un gasto o un bolsillo la elección no aparece", async ({ page }) => {
    // @aitri-tc TC-ICF-012e
    await preparar(page, "2026-11-10");
    await abrirRegistro(page);
    await page.getByTestId("type-expense").click();
    await expect(page.getByTestId("register-cycle")).toBeVisible();
    await expect(page.getByTestId("register-counts-in")).toHaveCount(0);
    await page.getByTestId("type-transfer").click();
    await expect(page.getByTestId("register-counts-in")).toHaveCount(0);
    await page.getByTestId("type-income").click();
    await expect(page.getByTestId("register-counts-in")).toHaveCount(1);
  });

  test("TC-ICF-013e: la propuesta del ciclo que abre y el selector son el mismo valor", async ({ page }) => {
    // @aitri-tc TC-ICF-013e
    await preparar(page, "2026-11-19");
    await abrirRegistro(page);
    await page.getByTestId("type-income").click();
    await page.getByTestId("amount-input").fill("4500000");
    await page.getByTestId("category-c-salario").click();
    await page.getByTestId("proposal-accept").click();
    await expect(page.getByTestId("register-counts-in")).toContainText("Diciembre 2026 · 21 nov – 20 dic");
    await elegir(page, "register-", "Enero 2027");
    await expect(page.getByTestId("proposal-accept")).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("proposal-keep")).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("save-button").click();
    await expect.poll(() => periodosDe(page, 4_500_000)).toEqual(["2027-01"]);
  });

  test("TC-ICF-014f: un periodo cerrado aparece deshabilitado y guardar en él no procede", async ({ page }) => {
    // @aitri-tc TC-ICF-014f
    await preparar(page, "2026-12-05", [], "2026-11");
    await cerrar(page, "2026-12-05", 1);
    expect((await readLedger(page)).state.closure?.closedThrough).toBe("2026-11");
    await fixToday(page, "2026-11-10");
    await abrirRegistro(page);
    await page.getByTestId("type-income").click();
    await page.getByTestId("amount-input").fill("700000");
    await page.getByTestId("category-c-salario").click();
    await expect(page.getByTestId("register-closed-warning")).toHaveText("Noviembre 2026 está cerrado. Para cambiar sus movimientos, reábrelo desde el cierre de mes.");
    await expect(page.getByTestId("save-button")).toBeDisabled();
    await page.getByTestId("register-counts-in").click();
    const cerrada = page.getByRole("option", { name: /^Noviembre 2026/ });
    await expect(cerrada).toHaveAttribute("aria-disabled", "true");
    await expect(cerrada).toContainText("· cerrado");
    await page.getByRole("option", { name: /^Diciembre 2026/ }).click();
    await expect(page.getByTestId("register-closed-warning")).toHaveCount(0);
    await page.getByTestId("save-button").click();
    await expect.poll(() => periodosDe(page, 700_000)).toEqual(["2026-12"]);
  });

  test("TC-ICF-015h: a 375 px el selector cabe sin desbordar", async ({ page }) => {
    // @aitri-tc TC-ICF-015h
    await preparar(page, "2026-11-10");
    await abrirRegistro(page, MOBILE);
    await page.getByTestId("type-income").click();
    const sel = page.getByTestId("register-counts-in");
    const caja = (await sel.boundingBox())!;
    expect(caja.x + caja.width).toBeLessThanOrEqual(MOBILE.width - HOLGURA);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await sel.click();
    const lista = page.getByRole("listbox");
    await expect(lista).toBeVisible();
    const cajaLista = (await lista.boundingBox())!;
    expect(cajaLista.x).toBeGreaterThanOrEqual(0);
    expect(cajaLista.x + cajaLista.width).toBeLessThanOrEqual(MOBILE.width);
    const opcion = page.getByRole("option").first().locator("span.truncate").first();
    expect(await opcion.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
  });

  test("TC-ICF-016e: cambiar la fecha conserva o reinicia la elección según la regla", async ({ page }) => {
    // @aitri-tc TC-ICF-016e
    await preparar(page, "2026-11-10");
    await abrirRegistro(page);
    await page.getByTestId("type-income").click();
    await elegir(page, "register-", "Junio 2027");
    await fijarFecha(page, "2026-12-05");
    await expect(page.getByTestId("register-counts-in")).toContainText("Junio 2027");
    await elegir(page, "register-", "Diciembre 2026");
    await fijarFecha(page, "2027-01-15");
    await expect(page.getByTestId("register-counts-in")).toContainText("Enero 2027 · 21 dic – 20 ene (su fecha)");
  });

  test("TC-ICF-017h: contraste y tamaño del control según los tokens", async ({ page }) => {
    // @aitri-tc TC-ICF-017h
    await preparar(page, "2026-11-10");
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await abrirRegistro(page);
      await page.getByTestId("type-income").click();
      const sel = page.getByTestId("register-counts-in");
      const etiqueta = page.getByText("Cuenta en", { exact: true });
      const ratioEtiqueta = contraste(await etiqueta.evaluate((el) => getComputedStyle(el).color), await fondo(etiqueta));
      const ratioValor = contraste(await sel.evaluate((el) => getComputedStyle(el).color), await fondo(sel));
      expect(ratioEtiqueta, `${scheme} etiqueta`).toBeGreaterThanOrEqual(4.5);
      expect(ratioValor, `${scheme} valor`).toBeGreaterThanOrEqual(4.5);
      expect((await sel.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    }
  });

  test("TC-ICF-019e: con la fecha fuera del rango el selector se deshabilita", async ({ page }) => {
    // @aitri-tc TC-ICF-019e
    await preparar(page, "2026-11-10");
    await abrirRegistro(page);
    await page.getByTestId("type-income").click();
    await page.getByTestId("amount-input").fill("1000");
    await page.getByTestId("category-c-salario").click();
    await fijarFecha(page, "2030-01-15");
    await expect(page.getByTestId("register-cycle")).toContainText("Fuera del rango de tu presupuesto");
    await expect(page.getByTestId("register-counts-in")).toBeDisabled();
    await expect(page.getByTestId("save-button")).toBeDisabled();
  });
});

test.describe("FR-3503 · ver y cambiar el ciclo en los editores", () => {
  const PRIMA = ingreso("m-prima", 1_000_000, "2026-11-10T12:00", "2027-06");

  test("TC-ICF-020h: el editor de escritorio muestra dónde cuenta un ingreso diferido", async ({ page }) => {
    // @aitri-tc TC-ICF-020h
    await preparar(page, "2027-06-05", [PRIMA]);
    await page.setViewportSize(DESK);
    await page.goto("/");
    await expect(page.getByTestId("budget-grid")).toBeVisible();
    const editor = await abrirEditorEscritorio(page, "2027-06");
    await expect(editor.getByTestId("edit-counts-in")).toContainText("Junio 2027 · 21 may – 20 jun");
    await expect(editor.getByTestId("edit-counts-in-hint")).toHaveText("Fecha 10 nov 2026 · cuenta en Junio 2027");
  });

  test("TC-ICF-021h: cambiar el ciclo en el editor mueve el ingreso sin cambiar la fecha", async ({ page }) => {
    // @aitri-tc TC-ICF-021h
    await preparar(page, "2027-06-05", [PRIMA]);
    await page.setViewportSize(DESK);
    await page.goto("/");
    await expect(page.getByTestId("budget-grid")).toBeVisible();
    const editor = await abrirEditorEscritorio(page, "2027-06");
    await elegir(page, "edit-", "Diciembre 2026");
    await expect(editor.getByTestId("edit-period-notice")).toHaveText("Pasará a «Diciembre 2026 · 21 nov – 20 dic»");
    await editor.getByLabel("Monto").press("Enter");
    await expect.poll(async () => (await readLedger(page)).state.actuals["c-salario"]?.["2026-12"]).toBe(1_000_000);
    const { state } = await readLedger(page);
    expect(state.actuals["c-salario"]?.["2027-06"] ?? 0).toBe(0);
    expect(state.movements.find((m: Movement) => m.id === "m-prima")).toMatchObject({ period: "2026-12", date: "2026-11-10T12:00" });
  });

  test("TC-ICF-022e: abrir y guardar sin tocar nada no mueve el ingreso", async ({ page }) => {
    // @aitri-tc TC-ICF-022e
    await preparar(page, "2027-06-05", [PRIMA]);
    await page.setViewportSize(DESK);
    await page.goto("/");
    await expect(page.getByTestId("budget-grid")).toBeVisible();
    const antes = (await readLedger(page)).revision;
    const editor = await abrirEditorEscritorio(page, "2027-06");
    await editor.getByLabel("Monto").press("Enter");
    await expect(editor).toHaveCount(0);
    const { state, revision } = await readLedger(page);
    expect(state.movements.find((m: Movement) => m.id === "m-prima")!.period).toBe("2027-06");
    expect(revision).toBeGreaterThanOrEqual(antes);
    expect(state.actuals["c-salario"]?.["2027-06"]).toBe(1_000_000);
  });

  test("TC-ICF-023f: con el ciclo de origen cerrado no se puede mover y se avisa", async ({ page }) => {
    // @aitri-tc TC-ICF-023f
    // En un mes cerrado el Detalle no ofrece editar (FR-2507): el aviso dice cómo seguir.
    const octubre = ingreso("m-oct", 600_000, "2026-10-10T12:00", "2026-12");
    await preparar(page, "2027-01-05", [octubre], "2026-10");
    await cerrar(page, "2027-01-05", 3);
    expect((await readLedger(page)).state.closure?.closedThrough).toBe("2026-12");
    await page.setViewportSize(DESK);
    await page.goto("/");
    await expect(page.getByTestId("budget-grid")).toBeVisible();
    await celda(page, "c-salario", "2026-12").click();
    const panel = page.getByTestId("cell-notes");
    await expect(panel.getByTestId("closed-notice")).toHaveText("Diciembre 2026 está cerrado. Para cambiar sus movimientos, reábrelo desde el cierre de mes.");
    await expect(panel.getByLabel("Editar movimiento")).toHaveCount(0);
    await expect(page.getByTestId("edit-counts-in")).toHaveCount(0);
    expect((await readLedger(page)).state.movements.find((m: Movement) => m.id === "m-oct")!.period).toBe("2026-12");
  });

  test("TC-ICF-024e: el editor del teléfono ofrece las mismas opciones que el de escritorio", async ({ page }) => {
    // @aitri-tc TC-ICF-024e
    await preparar(page, "2027-06-05", [PRIMA]);
    await page.setViewportSize(DESK);
    await page.goto("/");
    await expect(page.getByTestId("budget-grid")).toBeVisible();
    await abrirEditorEscritorio(page, "2027-06");
    await page.getByTestId("edit-counts-in").click();
    const escritorio = await textosDeOpciones(page);
    await page.keyboard.press("Escape");

    await page.setViewportSize(MOBILE);
    await page.goto("/");
    await expect(page.getByTestId("mobile-shell")).toBeVisible();
    await abrirEditorMovil(page);
    await expect(page.getByTestId("mb-edit-counts-in-hint")).toHaveText("Fecha 10 nov 2026 · cuenta en Junio 2027");
    await page.getByTestId("mb-edit-counts-in").click();
    const movil = await textosDeOpciones(page);
    expect(movil).toEqual(escritorio);
    expect(movil).toHaveLength(13);
    expect(movil[0]).toMatch(/^Noviembre 2026/);
    expect(movil[12]).toMatch(/^Noviembre 2027/);
    await expect(page.getByRole("option", { name: /^Junio 2027/ })).toHaveAttribute("aria-selected", "true");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  test("TC-ICF-025h: en el teléfono, cambiar el ciclo habilita Guardar y mueve el ingreso", async ({ page }) => {
    // @aitri-tc TC-ICF-025h
    await preparar(page, "2027-06-05", [PRIMA]);
    await page.setViewportSize(MOBILE);
    await page.goto("/");
    await expect(page.getByTestId("mobile-shell")).toBeVisible();
    await abrirEditorMovil(page);
    const guardar = page.getByTestId("mb-edit-save");
    await expect(guardar).toBeDisabled();
    await elegir(page, "mb-edit-", "Enero 2027");
    await expect(guardar).toBeEnabled();
    await guardar.click();
    await expect.poll(async () => (await readLedger(page)).state.movements.find((m: Movement) => m.id === "m-prima")?.period).toBe("2027-01");
  });

  test("TC-ICF-026f: opciones de ciclos cerrados deshabilitadas en el editor", async ({ page }) => {
    // @aitri-tc TC-ICF-026f
    const octubre = ingreso("m-oct", 600_000, "2026-10-10T12:00", "2026-12");
    await preparar(page, "2026-12-05", [octubre], "2026-10");
    await cerrar(page, "2026-12-05", 2);
    expect((await readLedger(page)).state.closure?.closedThrough).toBe("2026-11");
    await page.setViewportSize(DESK);
    await page.goto("/");
    await expect(page.getByTestId("budget-grid")).toBeVisible();
    const editor = await abrirEditorEscritorio(page, "2026-12");
    await editor.getByTestId("edit-counts-in").click();
    const oct = page.getByRole("option", { name: /^Octubre 2026/ });
    const nov = page.getByRole("option", { name: /^Noviembre 2026/ });
    await expect(oct).toHaveAttribute("aria-disabled", "true");
    await expect(oct).toContainText("(su fecha)");
    await expect(oct).toContainText("· cerrado");
    await expect(nov).toHaveAttribute("aria-disabled", "true");
    await oct.click({ force: true });
    await expect(editor.getByTestId("edit-counts-in")).toContainText("Diciembre 2026");
  });
});
