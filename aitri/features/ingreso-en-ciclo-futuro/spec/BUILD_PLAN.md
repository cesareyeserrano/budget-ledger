# BUILD_PLAN — ingreso-en-ciclo-futuro

Plan generation 1 (2026-12-09). Three epics in dependency order: the domain rule first (everything calls it), then the two HTTP doors, then the screens.

## EP-01 — Dominio: regla del periodo, ventana hábil, edición y reubicación   [status: done]
  Delivers:    US-3501, US-3504, US-3507, US-3509
  FRs:         FR-3501, FR-3504, FR-3507, FR-3509
  Makes pass:  TC-ICF-001h, TC-ICF-002f, TC-ICF-003f, TC-ICF-004e, TC-ICF-005e, TC-ICF-008e, TC-ICF-009e, TC-ICF-018f, TC-ICF-030h, TC-ICF-031h, TC-ICF-032e, TC-ICF-033e, TC-ICF-035f, TC-ICF-036e, TC-ICF-037e, TC-ICF-060h, TC-ICF-061e, TC-ICF-062e, TC-ICF-063f, TC-ICF-064e, TC-ICF-080h, TC-ICF-081h, TC-ICF-082e, TC-ICF-083e, TC-ICF-084e, TC-ICF-085e, TC-ICF-086e, TC-ICF-087f, TC-ICF-088f, TC-ICF-089e, TC-ICF-102e, TC-ICF-106f, TC-ICF-108e, TC-ICF-120e
  Build steps: skeleton → persistence/integrations → hardening
  Why here:    the app, the save guard and the agent all call these functions; nothing else can be built before the rule exists.
  Evidence (2026-12-09): `vitest run --project app tests/domain/ingreso-en-ciclo-futuro.test.ts` → 34/34 passed. Mutation probes: canDefer→false turns 11 TCs red; counting calendar days instead of business days turns TC-ICF-083e/084e/085e red. Full app project 1402/1402 passed. Note: relocation maps a deferred income BY NAME (not with mapDaylessKey, which translates by dates and would turn cycle «2027-06» into month «2027-05»).

## EP-02 — Puertas HTTP: navegador y agente   [status: done]
  Delivers:    US-3505, US-3506, US-3508
  FRs:         FR-3505, FR-3506, FR-3508 (+ the HTTP side of FR-3501/FR-3504)
  Makes pass:  TC-ICF-006h, TC-ICF-007f, TC-ICF-034f, TC-ICF-038e, TC-ICF-040h, TC-ICF-041f, TC-ICF-042f, TC-ICF-043f, TC-ICF-044f, TC-ICF-045e, TC-ICF-046e, TC-ICF-047e, TC-ICF-050h, TC-ICF-051e, TC-ICF-052f, TC-ICF-053f, TC-ICF-054e, TC-ICF-055e, TC-ICF-070h, TC-ICF-071e, TC-ICF-072f, TC-ICF-073e, TC-ICF-074h, TC-ICF-075e, TC-ICF-101h, TC-ICF-103f, TC-ICF-107h, TC-ICF-109f, TC-ICF-110h, TC-ICF-111e, TC-ICF-112f, TC-ICF-113h, TC-ICF-114e, TC-ICF-115f, TC-ICF-116h, TC-ICF-117e, TC-ICF-118f, TC-ICF-119h, TC-ICF-121f, TC-ICF-122h, TC-ICF-123f, TC-ICF-124f, TC-ICF-125e
  Build steps: skeleton → persistence/integrations → hardening
  Why here:    needs EP-01's rule; the screens of EP-03 save through the browser door.
  Evidence (2026-12-09): backend `tests/integration/backend/ingreso-en-ciclo-futuro.test.ts` 38/38 and unit `tests/unit/ingreso-en-ciclo-futuro-agente.test.ts` 5/5. Found and fixed on the way: the snapshot guard built its calendar from data periods only, so a deferred income that is the oldest datum had its date outside the table (TC-ICF-006h red) — the validation calendars now also span the oldest movement date (only the validation ones: widening the general calendar moved closure/historyStart and broke 13 ciclos tests, reverted). Four existing tests encoded the superseded rule and were updated with the reason written in place: TC-AGT-192e (16→17 codes), TC-AGT-116f and TC-AGT-250f (`period` is now part of the agent contract), TC-CIC-060f (an income may count in any later cycle; earlier cycle and expense still rejected). Rerun of those 7 files: 235/235.

## EP-03 — Pantallas: registro y editores   [status: done]
  Delivers:    US-3502, US-3503
  FRs:         FR-3502, FR-3503
  Makes pass:  TC-ICF-010h, TC-ICF-011e, TC-ICF-012e, TC-ICF-013e, TC-ICF-014f, TC-ICF-015h, TC-ICF-016e, TC-ICF-017h, TC-ICF-019e, TC-ICF-020h, TC-ICF-021h, TC-ICF-022e, TC-ICF-023f, TC-ICF-024e, TC-ICF-025h, TC-ICF-026f, TC-ICF-104h, TC-ICF-105e
  Build steps: skeleton → persistence/integrations → hardening
  Why here:    last: it sits on the domain (options, verdict) and on the browser PATCH with `period`.
  Evidence (2026-12-09): e2e `tests/e2e/ingreso-en-ciclo-futuro.spec.ts` 16/16 (isolated build), jsdom `tests/integration/ingreso-en-ciclo-futuro-pantallas.test.ts` 2/2. Full Playwright suite via e2e.sh: 800 passed, 0 failed. Full vitest (app + backend): 2087/2087. typecheck and lint clean; design-tokens gate green. Deviations recorded as technical_debt: register-cycle line kept for incomes (existing e2e read it); a closed origin month offers no editor (FR-2507), so TC-ICF-023f asserts the closed notice.

## EP-04 — La consulta de periodo propone el ciclo que abre (re-apertura del 2026-12-09)   [status: done]
  Delivers:    US-3510
  FRs:         FR-3510
  Makes pass:  TC-ICF-090h, TC-ICF-091f, TC-ICF-092e, TC-ICF-093f
  Build steps: skeleton → persistence/integrations → hardening
  Why here:    added after the feature was sealed: the owner chose that T-Agent asks in the FIRST notice, before recording, so the agent needs the proposal from GET /period.
  Evidence (2026-12-09): backend `ingreso-en-ciclo-futuro.test.ts` + `agente-lecturas.test.ts` 60/60. TC-AGT-170h compared the whole /period response; updated with the additive `incomeOpeningCycle: null` and the reason written in place. docs/agent-api.md documents the field.
  Follow-up: verify-complete flagged AC-3510d with no TC of its own (the invalid-date check lived inside TC-ICF-091f, traced to AC-3510b); split into TC-ICF-093f.
