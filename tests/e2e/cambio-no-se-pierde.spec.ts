import { test, expect, type Page, type Locator } from "./helpers/fixtures";
import type { Browser, BrowserContext } from "@playwright/test";
import type { LedgerNode, LedgerState } from "@/domain/types";
import { seedLedger } from "./helpers/seed";
import { fixToday } from "./helpers/cycles";
import { GMV, gmvBase } from "../fixtures/gmv-base";

// Feature cambio-no-se-pierde — lo que solo el NAVEGADOR puede afirmar: que recargar la página justo
// después de cambiar algo no hace que el cambio siguiente se pierda. Prefijo TC-CNP-*.
//
// Estas pruebas recargan la página (page.goto) SIN esperar a que el guardado anterior termine: esa
// prisa es justo lo que se prueba. No añadir esperas entre el clic y la navegación.

const MOBILE = { width: 375, height: 812 };
const HOY = "2026-08-25";
const M = "2026-08";
const PREV = "2026-07";
const CONFLICTO = "Otro dispositivo guardó cambios";

/** Siembra el libro de ejemplo con «hoy» fijo y abre el teléfono en la vista de presupuesto. */
async function abrirPresupuesto(page: Page): Promise<void> {
  await fixToday(page, HOY);
  await page.setViewportSize(MOBILE);
  await seedLedger(page, gmvBase(M, PREV));
  await page.goto("/");
  await expect(page.getByTestId("mobile-shell")).toBeVisible();
  await page.getByTestId("mb-nav").getByRole("tab", { name: "Presupuesto" }).click();
  await expect(page.getByTestId("mb-budget")).toBeVisible();
}

const titulo = (page: Page): Locator => page.getByTestId("mb-title");

/** Los nodos tal como los tiene el servidor. */
async function nodosGuardados(page: Page): Promise<{ id: string; parentId: string | null }[]> {
  const res = await page.request.get("/api/v1/ledger");
  expect(res.status()).toBe(200);
  return ((await res.json()) as { state: { nodes: { id: string; parentId: string | null }[] } }).state.nodes;
}

// ═══ FR-3601 / FR-3602 · dos sesiones de la misma cuenta ═════════════════════════════════════════

const ARRIENDO = "c-arriendo";
/** El libro de ejemplo más Gastos › Vivienda › Arriendo. */
function libroConArriendo() {
  const base = gmvBase(M, PREV);
  const extra: LedgerNode[] = [
    { id: "g-vivienda", ownerId: "local", type: "expense", level: "group", parentId: null, name: "Vivienda", icon: null, order: 7 },
    { id: ARRIENDO, ownerId: "local", type: "expense", level: "category", parentId: "g-vivienda", name: "Arriendo", icon: null, order: 0 },
  ];
  return { ...base, nodes: [...base.nodes, ...extra] };
}

/** El libro tal como lo tiene el servidor. */
async function libroGuardado(page: Page): Promise<{ revision: number; state: LedgerState }> {
  const res = await page.request.get("/api/v1/ledger");
  expect(res.status()).toBe(200);
  return (await res.json()) as { revision: number; state: LedgerState };
}

/** La sesión A escribe por la API con su propia sesión: es «otro dispositivo» para B. */
async function escribeA(page: Page, cambio: (s: LedgerState) => void): Promise<void> {
  const { revision, state } = await libroGuardado(page);
  cambio(state);
  const res = await page.request.put("/api/v1/ledger", { data: { baseRevision: revision, state } });
  expect(res.status()).toBe(200);
}

/**
 * La sesión B: otra ventana de la MISMA cuenta, con el canal en vivo bloqueado para que no se entere
 * de lo que escribe A. Así se queda atrasada de verdad, que es el caso que se prueba.
 */
async function sesionAtrasada(browser: Browser, page: Page, viewport: { width: number; height: number }): Promise<{ ctx: BrowserContext; b: Page }> {
  const ctx = await browser.newContext({ storageState: await page.context().storageState(), viewport });
  await ctx.route("**/api/v1/sync/stream", (r) => r.abort());
  const b = await ctx.newPage();
  await fixToday(b, HOY);
  return { ctx, b };
}

test("TC-CNP-002h: dos pestañas: el cambio de la atrasada queda guardado sin aviso", async ({ page, browser }) => {
  // @aitri-tc TC-CNP-002h
  await abrirPresupuesto(page);
  const { ctx, b } = await sesionAtrasada(browser, page, MOBILE);
  try {
    await b.goto(`/?v=p&d=node&id=${GMV.prueba}`);
    await expect(b.getByTestId("mb-node")).toBeVisible();

    // A mueve Mercado a Ocio, y su guardado termina. B no se entera.
    await page.goto(`/?v=p&d=node&id=${GMV.mercado}`);
    await page.getByTestId("mb-node-move").click();
    await page.locator(`[data-testid="mb-move-option"][data-dest="${GMV.ocio}"]`).click();
    await expect.poll(async () => (await nodosGuardados(page)).find((n) => n.id === GMV.mercado)?.parentId).toBe(GMV.ocio);

    // B, atrasada, borra Prueba.
    await b.getByTestId("mb-node-delete").click();
    await b.getByTestId("mb-confirm-yes").click();

    // Un tercer contexto lee el servidor: están los dos cambios.
    const tercero = await browser.newContext({ storageState: await page.context().storageState() });
    try {
      const c = await tercero.newPage();
      await expect.poll(async () => (await nodosGuardados(c)).some((n) => n.id === GMV.prueba)).toBe(false);
      expect((await nodosGuardados(c)).find((n) => n.id === GMV.mercado)?.parentId).toBe(GMV.ocio);
    } finally {
      await tercero.close();
    }
    await expect(b.getByText(CONFLICTO)).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});

test("TC-CNP-020h: dos sesiones cambian cosas distintas y el servidor conserva las dos", async ({ page, browser }) => {
  // @aitri-tc TC-CNP-020h
  const DESK = { width: 1440, height: 1250 };
  await fixToday(page, HOY);
  await page.setViewportSize(DESK);
  await seedLedger(page, libroConArriendo());
  const { ctx, b } = await sesionAtrasada(browser, page, DESK);
  try {
    await b.goto("/");
    await expect(b.getByTestId("budget-grid")).toBeVisible();
    const celda = b.locator(`[data-testid="cell-leaf"][data-cell="${ARRIENDO}"][data-month="${M}"][data-plane="budget"]`);
    await expect(celda).toBeVisible();

    // A renombra Mercado a Súper, y su guardado termina.
    await escribeA(page, (s) => { s.nodes.find((n) => n.id === GMV.mercado)!.name = "Súper"; });

    // B, atrasada, escribe el presupuesto de Arriendo.
    await celda.click();
    await b.getByLabel("Editar valor").fill("1000000");
    await b.getByLabel("Editar valor").press("Enter");

    const tercero = await browser.newContext({ storageState: await page.context().storageState() });
    try {
      const c = await tercero.newPage();
      await expect.poll(async () => (await libroGuardado(c)).state.budgets[ARRIENDO]?.[M]).toBe(1_000_000);
      expect((await libroGuardado(c)).state.nodes.find((n) => n.id === GMV.mercado)?.name).toBe("Súper");
    } finally {
      await tercero.close();
    }
    await expect(b.getByText(CONFLICTO)).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});

// ═══ FR-3604 · cerrar el mes desde una página atrasada ═══════════════════════════════════════════

test("TC-CNP-045h: teléfono: cerrar el mes desde una pestaña atrasada funciona", async ({ page, browser }) => {
  // @aitri-tc TC-CNP-045h
  const TELEFONO = { width: 390, height: 844 };
  await fixToday(page, HOY);
  await page.setViewportSize(TELEFONO);
  await seedLedger(page, gmvBase(M, PREV));
  const { ctx, b } = await sesionAtrasada(browser, page, TELEFONO);
  try {
    await b.goto("/?v=p&d=cierre");
    await expect(b.getByTestId("mb-closure-close-button")).toBeVisible();

    // A cambia el ícono de Mercado, y su guardado termina. B no se entera.
    await escribeA(page, (s) => { s.nodes.find((n) => n.id === GMV.mercado)!.icon = "pizza"; });

    await b.getByTestId("mb-closure-close-button").click();
    await b.getByTestId("mb-closure-confirm-yes").click();

    await expect(b.getByTestId("mb-closure-reopen-button")).toHaveText("Reabrir Julio 2026");
    expect((await libroGuardado(page)).state.closure?.closedThrough).toBe(PREV);
    await expect(b.getByText(CONFLICTO)).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});

// ═══ FR-3606 · la página recargada arranca al día ═══════════════════════════════════════════════

test("TC-CNP-066h: recargar justo después de cambiar algo no pierde el cambio siguiente", async ({ page }) => {
  // @aitri-tc TC-CNP-066h
  await abrirPresupuesto(page);
  await page.goto(`/?v=p&d=node&id=${GMV.mercado}`);
  await expect(page.getByTestId("mb-node")).toBeVisible();

  // Mover Mercado a Ocio y recargar en otra pantalla SIN esperar el guardado.
  await page.getByTestId("mb-node-move").click();
  await page.locator(`[data-testid="mb-move-option"][data-dest="${GMV.ocio}"]`).click();
  await page.goto(`/?v=p&d=node&id=${GMV.prueba}`);
  // Borrar Prueba y volver a recargar SIN esperar el guardado.
  await page.getByTestId("mb-node-delete").click();
  await page.getByTestId("mb-confirm-yes").click();
  await page.goto("/?v=p&d=org");
  await expect(titulo(page)).toHaveText("Organizar categorías");

  // Los dos cambios están en el servidor.
  await expect.poll(async () => (await nodosGuardados(page)).some((n) => n.id === GMV.prueba)).toBe(false);
  expect((await nodosGuardados(page)).find((n) => n.id === GMV.mercado)?.parentId).toBe(GMV.ocio);
  // Y nadie avisó de un conflicto que no hubo.
  await expect(page.getByText(CONFLICTO)).toHaveCount(0);
});

// ═══ FR-3607 · el guardado que ya salió sobrevive a la recarga ══════════════════════════════════

test("TC-CNP-140h: mover y recargar de inmediato deja el cambio guardado", async ({ page }) => {
  // @aitri-tc TC-CNP-140h
  await abrirPresupuesto(page);
  await page.goto(`/?v=p&d=node&id=${GMV.mercado}`);
  await expect(page.getByTestId("mb-node")).toBeVisible();

  // Mover Mercado a Ocio y recargar SIN esperar la respuesta del guardado.
  await page.getByTestId("mb-node-move").click();
  await page.locator(`[data-testid="mb-move-option"][data-dest="${GMV.ocio}"]`).click();
  await page.reload();

  // El cambio llegó al servidor aunque su página ya no existía…
  await expect.poll(async () => (await nodosGuardados(page)).find((n) => n.id === GMV.mercado)?.parentId).toBe(GMV.ocio);
  // …y la página nueva lo muestra: Mercado está dentro del grupo Ocio.
  await page.goto("/?v=p&d=org");
  await expect(titulo(page)).toHaveText("Organizar categorías");
  const ocio = page
    .getByTestId("mb-org-group")
    .filter({ has: page.getByTestId("mb-org-row-name").getByText("Ocio", { exact: true }) });
  await expect(ocio.getByTestId("mb-org-row-name").getByText("Mercado", { exact: true })).toBeVisible();
  await expect(page.getByText(CONFLICTO)).toHaveCount(0);
});

// ═══ NFR-3602 · el sync en vivo sigue igual ═════════════════════════════════════════════════════

const DESK = { width: 1440, height: 1250 };
const fila = (page: Page, nombre: RegExp): Locator =>
  page.getByTestId("node-row").filter({ has: page.getByTestId("row-label").filter({ hasText: nombre }) }).first();

test("TC-CNP-080h: un cambio en una sesión aparece en la otra sin recargar", async ({ page, browser }) => {
  // @aitri-tc TC-CNP-080h
  await fixToday(page, HOY);
  await page.setViewportSize(DESK);
  await seedLedger(page, gmvBase(M, PREV));
  await page.goto("/");
  await expect(page.getByTestId("budget-grid")).toBeVisible();
  await expect(fila(page, /^Mercado/)).toBeVisible();

  // La sesión B: otra ventana de la MISMA cuenta, con su propio canal en vivo.
  const otra = await browser.newContext({ storageState: await page.context().storageState(), viewport: DESK });
  try {
    const b = await otra.newPage();
    await fixToday(b, HOY);
    await b.goto("/");
    await expect(b.getByTestId("budget-grid")).toBeVisible();
    await expect(fila(b, /^Mercado/)).toBeVisible();

    // En A se renombra Mercado.
    await fila(page, /^Mercado/).hover();
    await fila(page, /^Mercado/).getByRole("button", { name: "Renombrar", exact: true }).click();
    await page.getByLabel("Nombre", { exact: true }).fill("Súper");
    await page.keyboard.press("Enter");
    await expect(fila(page, /^Súper/)).toBeVisible();

    // En B aparece sin recargar, en 5 s o menos.
    await expect(fila(b, /^Súper/)).toBeVisible({ timeout: 5000 });
    await expect(fila(b, /^Mercado/)).toHaveCount(0);
  } finally {
    await otra.close();
  }
});

// ═══ NFR-3605 · sin rutas nuevas ════════════════════════════════════════════════════════════════

test("TC-CNP-110h: una reaplicación solo usa GET y PUT del libro", async ({ page, browser }) => {
  // @aitri-tc TC-CNP-110h
  await fixToday(page, HOY);
  await page.setViewportSize(MOBILE);
  await seedLedger(page, libroConArriendo());
  const { ctx, b } = await sesionAtrasada(browser, page, MOBILE);
  try {
    await b.goto(`/?v=p&d=node&id=${GMV.mercado}`);
    await expect(b.getByTestId("mb-node")).toBeVisible();
    // Desde aquí se apunta todo lo que B pide a la API.
    const pedidas: string[] = [];
    const respuestas: number[] = [];
    b.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/") && !u.pathname.includes("/sync/stream")) pedidas.push(`${r.method()} ${u.pathname}`); });
    b.on("response", (r) => { if (new URL(r.url()).pathname.startsWith("/api/")) respuestas.push(r.status()); });

    // A cambia el ícono de Arriendo; B no se entera.
    await escribeA(page, (s) => { s.nodes.find((n) => n.id === ARRIENDO)!.icon = "home"; });

    // B, atrasada, renombra Mercado.
    await b.getByTestId("mb-node-rename").click();
    await b.getByTestId("mb-node-name-input").fill("Súper");
    await b.getByTestId("mb-node-name-save").click();

    await expect.poll(async () => (await libroGuardado(page)).state.nodes.find((n) => n.id === GMV.mercado)?.name).toBe("Súper");
    expect((await libroGuardado(page)).state.nodes.find((n) => n.id === ARRIENDO)?.icon).toBe("home");
    // El rechazo y el guardado de la reaplicación: las dos por la misma ruta de siempre.
    const escrituras = pedidas.filter((p) => !p.startsWith("GET "));
    expect([...new Set(escrituras)]).toEqual(["PUT /api/v1/ledger"]);
    expect(escrituras).toHaveLength(2);
    expect(pedidas).toContain("GET /api/v1/ledger");
    expect(respuestas).toContain(409);
    expect(respuestas).not.toContain(404);
  } finally {
    await ctx.close();
  }
});

test("TC-CNP-112f: ninguna ruta nueva responde bajo /api/v1", async ({ page }) => {
  // @aitri-tc TC-CNP-112f
  await abrirPresupuesto(page);
  const origin = new URL(page.url()).origin;
  for (const ruta of ["/api/v1/ledger/reapply", "/api/v1/ledger/operations"]) {
    const res = await page.request.post(ruta, { data: {}, headers: { origin } });
    expect([404, 405], `${ruta} → ${res.status()}`).toContain(res.status());
  }
});
