# P1 SALES SQL-first — handoff para LLM
Actualizado: 2026-11-18. Estado: implementación parcial en main, SIN validación posterior ni despliegue confirmado.

## Instrucciones de lectura
Leer primero AGENTS.md, luego este documento, luego docs/MOTOR-LATENCY-IMPROVEMENT-LOG.md. Comprobar el estado real de main y del despliegue antes de actuar. Esta nota prevalece para la decisión reciente SQL-first; la bitácora anterior documenta etapas históricas.

## Objetivo y problema observado
Reducir latencia de P1 SALES sin alterar resultados certificados. Consultas pequeñas cargaban y procesaban ~47.000 filas de ventas_raw, catálogos y relaciones, además de calcular fingerprint sobre todo el input. Se observaron latencias excesivas incluso en una llamada directa, sin decisiones adicionales del LLM: vendedor Virginia Tampoa, 119 VIN mayo-octubre 2026, 97,9 s en P1 y 110,3 s totales; octubre 22 VIN, 28,3 s en P1. Ver bitácora para runs.
La selección inicial de herramientas por el LLM también introduce variabilidad, pero NO explica toda la latencia.

## Hipótesis y evidencia
Ejecutar primero SQL selectivo en Azure PostgreSQL para obtener VIN candidatos y cargar solo sus filas relacionadas; después aplicar reconocimiento/certificación P1 existente. No reemplazar las reglas comerciales de P1 por SQL ad hoc.
Caso acotado validado mediante scripts/diagnose-sales-first-cut.mjs y scripts/semantic-sales-prototype.mjs:
- OWN_STORES, brand_id=89, model_id=28, store_id=4, 2026-08-01 a 2026-08-31 (Foton G7, Pajaritos).
- SQL selectivo: 4 VIN; P1 completo: 4 VIN; sin registros faltantes/sobrantes en comparación realizada.
- El SQL de candidatos es experimental y NO constituye certificación universal de P1.
- Una medición anterior de P1 completo: 10.644 ms; preparación 7.339 ms; fingerprint 3.686 ms. Otra: 11.683 ms; preparación 8.492 ms; fingerprint 4.402 ms. No extrapolar estas mediciones a todos los casos.
- El fingerprint completo de las ~47.000 filas es costoso. No eliminar fingerprints de contratos/evidencias sin revisar consumidores.

## Decisiones cerradas por el usuario
1. SQL selectivo primero, sobre PostgreSQL existente; no cargar todas las ventas si el filtro permite reducir candidatos.
2. Reutilizar resultados y preparación SOLO dentro del mismo run_id. Entre runs, volver a consultar. P3 mantiene evidencia/trazabilidad y reutilización existente.
3. NO agregar cachés persistentes, tablas auxiliares, snapshots, versiones mensuales ni invalidación cross-run para esta optimización.
4. Reutilizar código existente, preservar P1/P2/P3 y exactitud comercial.
5. Una modificación funcional por ejecución, máximo dos archivos, pruebas mínimas, sin despliegue automático; separar implementación, validación y despliegue.
6. Priorizar cambios concretos, pequeños y medibles; no reabrir discusión arquitectónica ya resuelta.

## Estado exacto del código (verificar en main)
- scripts/semantic-sales-prototype.mjs: semanticSalesCandidates() obtiene VIN candidatos mediante SQL con filtros de sucursal, marca, modelo, mes; está declarado experimental/no certificado.
- lib/ventas/loadVentasRows.js: loadVentasRows(sql, candidateVins) ya admite filtrado de filas relacionadas por VIN.
- lib/data-floor/sales/preparation.js: prepareSalesInput({candidateVins,timings,fingerprint}) admite cargar filas por VIN; createSalesPreparation conserva reconocimiento P1 y fingerprint opcional.
- lib/data-floor/runUniverses.js: createRunUniverses() comparte preparación/universos por run_id, con limpieza por inactividad. Mantener este comportamiento.
- lib/data-floor/sales/factSet.js: mantiene certificación, selecciones y huellas de evidencia.
- Commit 84771ae6caa378c535cd5e0f1960e681a5432c16, en main: modificación de UN archivo, lib/data-floor/sales/dataset.js. Si NO se entrega una preparación explícita y los filtros son exactamente OWN_STORES + brand_id/model_id/store_id numéricos + date_from primer día del mes + date_to mismo mes, llama a semanticSalesCandidates() y pasa candidateVins a prepareSalesInput(). Las demás consultas conservan carga completa.
- IMPORTANTE: este commit NO conecta todavía la selección SQL al camino general getSalesRunFactSet() que reutiliza la preparación por run_id. NO afirmar que todo P1 ya está optimizado.
- No se ejecutó una validación posterior al commit 84771ae ni se autorizó despliegue de ese cambio. No afirmar que está en producción.

## Por qué esta ruta
El cuello de botella medido incluye carga/preparación de datos globales para preguntas locales. Ya existe un mecanismo de reutilización dentro del run, y el SQL de candidatos produjo los mismos 4 VIN para un caso concreto. Por eso el siguiente trabajo es conectar gradualmente selección temprana al camino certificado, sin crear otra capa de almacenamiento o invalidación.

## Dirección y siguiente paso
1. VALIDACIÓN mínima del commit 84771ae: ejecutar caso Foton G7 Pajaritos agosto 2026 por el camino dataset() modificado, comparar los 4 VIN certificados y medir tiempo; revisar errores. Sin GitHub Actions de tests.
2. Si pasa, IMPLEMENTACIÓN independiente: estudiar la interfaz de filtros y preparación compartida en getSalesRunFactSet()/createRunUniverses(), y habilitar SQL selectivo en el camino de consultas por run_id SIN que una preparación parcial se reutilice erróneamente para filtros distintos. Elegir un cambio acotado, sin crear caché entre runs. No asumir que el prototipo cubre otros universos, rangos, vendedores o consultas.
3. Validar el cambio concreto con una consulta cubierta y un control de reutilización dentro del mismo run. Si falla equivalencia, no desplegar.
4. DESPLIEGUE solo con autorización explícita del usuario, usando el flujo existente. GitHub Actions de despliegue no debe ejecutar pruebas.
5. Ampliar cobertura SQL selectivo incrementalmente, manteniendo fallback certificado para filtros no soportados.

## Alertas para el próximo LLM
- No confundir «SQL probado para 4 VIN» con «integración general lista».
- No confundir dataset() independiente con getSalesRunFactSet() por run_id.
- No declarar una mejora de latencia sin medir el camino real.
- No volver a proponer versiones mensuales, cachés persistentes o nuevas tablas.
- No desplegar por iniciativa propia.
- Informar en una línea qué cambió, commit, prueba y próximo bloqueo.

## Avance 2026-11-18 — objetivo SQL-first por run
- Selectividad agregada a `loadCommercialIdentityMap` y colores (VIN candidatos); sin filtros se mantiene ruta global.
- `createRunUniverses` separa preparaciones por `run_id` + scope de candidatos, evitando contaminar observaciones con filtros diferentes en un mismo run. Sin almacenamiento persistente ni reutilización entre runs.
- `getSalesRunFactSet()` puede preparar candidatos SQL-first para OWN_STORES + marca/modelo/sucursal numéricos + un mes; `observeSalesMany()` solo lo solicita cuando existe una única operación OBSERVE exacta. Resto conserva camino completo.
- **Interruptor de seguridad:** `SALES_SQL_FIRST_ENABLED=true` es necesario para activar este nuevo camino. Por defecto permanece apagado. No habilitar en producción sin autorización y validación certificada.
- Commits principales: `f244a343`, `bb1a6dfa` (identidad); `49be1520`, `b2ac7ad` (colores); `3fb8f6f`, `dd2a6ee`, `ba711846` (integración por run); `8023958` (flag apagado por defecto).
- Verificación estática: sintaxis JS de los cinco archivos alterados OK. Prueba aislada de `createRunUniverses`: mismo run/scope reutiliza; scopes diferentes, global y otro run quedan separados.
- Comparación real mediante MCP **desplegado anteriormente**, no código nuevo: 4 VIN contra 4 de P1, sin faltantes ni sobrantes; 5.731 ms selectivo vs 12.084 ms completo (medición aislada, no garantía de mejora general). `source_coverage_equal=false` sigue vigente. El probe no demuestra que el nuevo `getSalesRunFactSet` esté certificado ni mide la ruta aún no desplegada.
- **Bloqueo de certificación:** la cobertura/huellas del universo parcial difieren del universo completo. No presentar resultados de la ruta nueva como certificados hasta definir y validar la equivalencia de calidad/evidencia con P1; las firmas de contenido no deben mezclarse entre scopes.
- Próximo paso separado: ejecutar una validación de integración real en entorno no productivo, activando el flag solo allí, comparando VIN, campos, calidad, huellas y operación same-run con filtros distintos. Si no existe entorno seguro disponible, no habilitar el flag ni desplegar.

## 2026-11-18 — MCP validation tool ready for authorized deploy
- Implemented `sales_sql_first_validate` in `motor-test-azure/sales-sql-first-validate.js`, registered by existing `motor-test-azure/server.js` (no new service).
- Input: `OWN_STORES`, positive brand/model/store ids, monthly date_from/date_to. Read-only diagnostics compare full vs selectively prepared P1 via `getSalesRunFactSet`, VINs, selected commercial fields, coverage/validation, fingerprints and latency. Also tests reuse of same scope and isolation of other store in one run.
- `lib/data-floor/sales/preparation.js` has explicit `diagnostic_sql_first` opt-in, used only by the tool. The existing `SALES_SQL_FIRST_ENABLED` default stays OFF; diagnostic tool does not set environment variables or enable normal requests. Fixed date-guard regex in this module.
- Diagnostic status is FAIL unless records, VINs, coverage, validation, and scope-isolation checks all match. Source-fact fingerprints are reported (not expected to be equal for a subset), and partial coverage remains an open blocker.
- Code validation: syntax checks PASS for server, helper and preparation; registration, read-only annotation, opt-in and run-isolation guards checked. Live A/B requires authorized deploy of the existing MCP revision. Do not claim live validation yet.
- Commits: `11168250` (date guard), `8bc95efe` (tool initial), `b21ac81f` (helper), `177691cb` (isolated registration). No production deploy executed.

## Contrato diferencial de evidencia parcial (2026-11-18)
- Objetivo: SQL-first no puede declarar `P1_CERTIFIED` global si solo leyó los VIN candidatos.
- `getSalesRunFactSet` propaga los filtros exactos al fact set únicamente al usar SQL-first. `factSet.ref.source_scope='PARTIAL_SOURCE'` y `source_filters` describen esa cobertura. `select()` rechaza filtros diferentes o más amplios con `SALES_PARTIAL_SOURCE_FILTER_MISMATCH`.
- `observeSalesSelection()` devuelve `authority='P1_PARTIAL_SOURCE'`, `status='PARTIAL_SOURCE'`, `evidence_contract='p1.sql_first_partial_observation'` para resultados escalares selectivos (sufijo diferencial para dimensiones). Nunca reutiliza los IDs de evidencia de P1 completo. Los resultados de fuente completa mantienen el contrato original.
- `sales_sql_first_validate` exige igualdad de VIN, campos y valor, separación explícita de contratos, rechazo fuera de alcance y aislamiento dentro del run. **No exige igualdad de la cobertura global**; sigue mostrando la divergencia como dato de diagnóstico. Su PASS significa que cumple esos controles, no equivale a certificación global P1.
- Comprobación realizada: sintaxis y guardas del código en GitHub; aún no hay prueba A/B en ejecución real de esta revisión. SQL-first normal sigue desactivado por defecto. No desplegar sin autorización.
- Commits: `71004d61` / `435c0f7b` para scope en preparación/fact set; `85b68e11` / `b3eb752c` para contrato diferencial y validación MCP.

## Auditoría de ampliación SALES — 2026-11-19
- MCP desplegado: `sales_sql_first_validate` comparó P1 completo vs SQL-first para OWN_STORES, Foton G7 (brand_id=89, model_id=28). Antofagasta (store_id=5), agosto 2026: PASS 11/11, 7 VIN iguales, 26.305 ms vs 1.660 ms. Pajaritos (store_id=4), julio 2026: PASS 11/11, 2 VIN iguales, 24.926 ms vs 1.482 ms. Sin faltantes ni sobrantes; scope y aislamiento correctos.
- Controles P1 completo fuera de cobertura SQL-first: DEALERS, Foton G7, agosto 2026: 199 VIN, ~26,37 s, status CERTIFIED. OWN_STORES, Foton G7 agrupado por STORE, agosto 2026: ~32,15 s, status CERTIFIED; tienda Pajaritos 4 y Antofagasta 7, coherentes con casos selectivos anteriores. Estos controles NO certifican SQL-first para DEALERS o agrupaciones.
- Restricción real en `lib/data-floor/sales/preparation.js`: candidato selectivo solo `OWN_STORES`, `AUTO`, ids positivos escalares `store_id`/`model_id`/`brand_id`, primer día de mes a fecha final del mismo mes. `scripts/semantic-sales-prototype.mjs` obliga `store_id`, y `lib/data-floor/sales/multiObserve.js` habilita el candidato solo cuando hay una única operación OBSERVE. No existe soporte selectivo DEALERS ni agrupado; ambos preservan P1 completo.
- Próxima implementación a separar: ampliar generación de VIN candidatos/contrato y probar cobertura comparada para un segundo tipo de consulta, SIN tratar una fuente parcial como universo global ni habilitar en producción hasta validar. No modificar P1 certificado ni reutilizar entre runs.

## Ampliación SQL-first DEALERS y agrupaciones (2026-11-19) — código en main, pendiente de despliegue
- Se amplió `scripts/semantic-sales-prototype.mjs` para seleccionar candidatos por marca/modelo/mes bajo `DEALERS` (categoría raw Concesionaria) y `OWN_STORES` (Cliente General), con sucursal opcional solo en OWN_STORES. No se implementó filtro `dealer_id` individual: requiere resolver correctamente la identidad comercial antes de agregarlo.
- `lib/data-floor/sales/preparation.js` permite la ruta selectiva en ambos universos y con ausencia de sucursal; conserva filtro temporal exacto y flag `SALES_SQL_FIRST_ENABLED` APAGADO por defecto. `observeSalesMany` ya permitía `OBSERVE + group_by`; con marca/modelo/mes sin store puede usar candidatos de todas las tiendas. Las agrupaciones y otros formatos no cubiertos mantienen la ruta P1 completa.
- `motor-test-azure/sales-sql-first-validate.js` ahora admite `commercial_universe=DEALERS|OWN_STORES`, `store_id` opcional y `group_by=STORE|DEALER_GROUP`. Compara VIN, campos, valor/miembros de grupos, scope, evidencia parcial separada, rechazo fuera de alcance y aislamiento del run.
- Corrección técnica posterior: parámetros SQL contiguos cuando `store_id` está ausente (4 parámetros; con sucursal, 5).
- Revisiones locales sin acceso a DB nueva: sintaxis de los tres archivos OK, condiciones de activación/aislamiento y posiciones de parámetros revisadas. **NO se ha probado equivalencia real de DEALERS ni agrupaciones** contra P1 tras estos commits. NO declarar PASS ni activar flag hasta desplegar versión nueva y ejecutar validación MCP.
- Casos mínimos pendientes tras autorización de despliegue: (a) DEALERS, brand_id=89, model_id=28, agosto 2026, con y sin group_by=DEALER_GROUP; (b) OWN_STORES brand_id=89, model_id=28, agosto 2026 sin store, con group_by=STORE; (c) regresión OWN_STORES Pajaritos store_id=4, agosto. Si hay discrepancias, detener activación y diagnosticar cobertura por VIN.
- Cambios funcionales separados: DEALERS `ee03580e`, `05199e80`; agrupaciones `0cb5633e`, `8fd1c8ea`; herramienta validadora `72490b51`; fix placeholders `c5d692c5`. Sin despliegue.

## 2026-11-19 — alcance dealer individual (pendiente de deploy y A/B)
- Diagnóstico: `dealer_id` certificado se resuelve en `lib/ventas-commercial/buildVentasCommercialContext.js` primero por RUT de comprador `ventas_raw.cliente` + `dealers_master.rut_normalizado`, con fallback `vehiculo_canonico.dealer_id`. No se debe filtrar exclusivamente por vehículo canónico.
- Cambio funcional acotado: `scripts/semantic-sales-prototype.mjs` admite `dealer_id` positivo en universo DEALERS y aplica la unión de ambos caminos como predicado SQL sobre candidatos VIN; `lib/data-floor/sales/preparation.js` acepta `dealer_id` en ruta selectiva conservando `PARTIAL_SOURCE`, scope exacto y fallback P1 completo si no corresponde. Commits `2c48a559`, `672dc800`.
- Validador independiente: `motor-test-azure/sales-sql-first-validate.js` ahora acepta `dealer_id`, compara todas las filas y usa otro dealer como control de aislamiento. Commit `3f37147e`.
- Comprobación mínima hasta ahora: sintaxis JS de los tres archivos PASS. No se ha desplegado ni ejecutado el A/B de dealer individual. SQL-first normal sigue apagado por defecto.
- Próxima validación: tras despliegue autorizado, usar dealer_id real con ventas conocidas, misma marca/modelo/mes, comprobar 11/11, VIN, fecha, identificadores, cantidad, latencia y estados de evidencia. Si no hay equivalencia, no habilitar el alcance. El filtro seller_id requiere diagnóstico independiente: la identidad P1 pasa por resolución histórica de vendedores y no equivale a filtrar un campo RAW directamente.

## 2026-11-20 — seller_id SQL-first (implementado, sin deploy)
- P1 seller identity: `lib/ventas-org/loadOrganizationalIdentityMaps.js` agrupa `personas_master` por `usuario_canonico`, toma `persona_id` solo cuando `match_count=1`; `lib/ventas-org/enrichRecognizedSales.js` une por `vendedor_source_key`, derivado de `ventas_raw.nombre_usuario`. Los intervalos `VENDEDOR_CIDEF` controlan elegibilidad, pero NO sustituyen la identidad `seller_id`.
- `scripts/semantic-sales-prototype.mjs` admite seller_id entero positivo y selecciona VIN mediante coincidencia exacta usuario↔persona con unicidad. Mantiene marca/modelo/mes y filtros de sucursal o dealer opcionales. `lib/data-floor/sales/preparation.js` integra seller_id con scope parcial, fallback y aislación por run. SQL usa parámetro enlazado, corrección adicional commit `3d6e5551`.
- `motor-test-azure/sales-sql-first-validate.js` admite seller_id y usa un seller diferente para comprobar scope. Commits de desarrollo `8f5ae61a`, `fa5efc6b`, `bf7d14a7`. Sintaxis estática PASS en 3 archivos; NO se probó la ruta nueva con DB ni se desplegó.
- Baseline actual P1 con herramienta desplegada (run `sql-first-seller-baseline-20261120`): OWN_STORES, Foton G7, agosto 2026, 107 VIN totales. seller_id=232 Virginia Tampoa: 4 VIN; seller_id=44: 6; seller_id=111: 6. Evidencia P1 `CERTIFIED` agrupada por SELLER.
- Después de un despliegue explícitamente autorizado: ejecutar `sales_sql_first_validate` con OWN_STORES, brand_id=89, model_id=28, seller_id=232, date_from=2026-08-01, date_to=2026-08-31 (4 VIN esperados); segundo control seller_id=44 (6 VIN). Confirmar 11/11, igualdad de VIN/campos/medidas/validación, estados de evidencia, aislación y latencia. No habilitar el flag global hasta pasar. También validar seller + store en otro caso antes de ampliar.
- Riesgo controlado: pertenencia histórica a tienda se computa después del reconocimiento P1; el SQL candidato NO debe usar roles/intervalos para excluir VIN ni declarar certificación completa. No compartir resultados entre runs.

## 2026-11-24 — Certificación de alcance SQL-first (sin despliegue)
**Motivo:** 60/60 comparaciones anteriores NO garantizaban que la selección SQL fuese un superset de P1. Auditoría reveló dos riesgos reales: `parseFechaFactura` interpreta fechas slash como **MM/DD/YYYY** (la selección SQL anterior usaba DD/MM/YYYY) y SQL aplicaba filtros de identidad (producto/sucursal/dealer/vendedor) antes del reconocimiento, cuando dichos atributos se resuelven en P1.

**Invariante demostrable para la ruta mensual admitida:**
1. Una venta reconocida por P1 dentro del mes y del canal solicitado procede de una fila `ventas_raw` cuyo `categoria_cliente` coincide con el canal y cuya `fecha_factura` es parseable en ese mes.
2. La selección temprana ahora filtra **solo mes y categoría RAW**, con patrón compatible con `parseFechaFactura`; nunca adelanta filtros derivados de marca, modelo, tienda, dealer ni vendedor. Los filtros comerciales se aplican después del reconocimiento P1.
3. El VIN seleccionado incorpora **todas sus filas históricas** antes de reconocer LAST fecha_factura. Las filas sin VIN se conservan íntegramente (P1 las reconoce por fila). `loadSkuEvidence` incluye también sus SKU y consulta evidencia global por SKU; colores VIN se normalizan igual que el camino completo.
4. El conjunto de candidatos y las filas `ventas_raw` se capturan en **una sola sentencia PostgreSQL**, con un mismo snapshot MVCC de fuente. Esto evita omisiones causadas por cambios entre la consulta de candidatos y la lectura de ventas. Las lecturas de otras tablas mantienen la consistencia existente de P1; NO se introdujo una transacción global multi-tabla.
5. El fact set continúa rechazando consultas fuera de su `source_filters` exacto y aislando las preparaciones por `run_id`, filtros y nivel de certificación. No hay persistencia entre runs.

**Contrato de evidencia:**
- `SALES_SQL_FIRST_ENABLED=true` mantiene SQL-first habilitado; `SALES_SQL_FIRST_SCOPE_CERTIFIED=true` es **un opt-in independiente, por defecto apagado**.
- Solo cuando ambos están habilitados, una consulta selectiva soportada publica autoridad `P1_CERTIFIED`, contrato P1 de observación y `coverage.source_scope='SCOPED_CERTIFIED'`, con `lineage.scope_certification='SQL_FIRST_MONTHLY_SOURCE_SUPERSET_V1'`. No declara `FULL_SOURCE` ni cobertura global.
- Diagnósticos `diagnostic_sql_first=true` SIEMPRE conservan `P1_PARTIAL_SOURCE`; filtros no soportados conservan P1 completo. El fingerprint temporal global no se adjunta a evidencias scoped. No activar este opt-in en producción sin validación verde y autorización de despliegue/configuración.

**Validación automatizada:** `test/sales-sql-first-exhaustiveness.test.mjs` comprueba formatos de fecha, falta de pushdown de identidad, inclusión de ventas sin VIN, misma captura snapshot, autoridad y prohibición de scope más amplio. `scripts/validate-sales-declarative-optin.mjs` compara **todos los registros** de 4 universos mes×canal (mes anterior y tres meses atrás, derivado de la fecha de ejecución) contra P1 completo: VIN, source_id y todos los campos FIELDS, incluyendo modelos, dealers y vendedores. Además valida la ruta con opt-in certificado y el aislamiento entre niveles en un mismo run. `.github/workflows/validate-sales-declarative-optin.yml` es read-only y se activa si cambian selectores, loaders, reconocimiento y contratos afectados.

**Evidencia previa a la última revisión:** run `45409489663` y run `45409560973`, pruebas locales 5/5 y **2.156/2.156 registros** en agosto/octubre 2026, cero faltantes y atributos iguales. La prueba final del contrato `resolveSalesObservation` pasó en GitHub Actions run `45409999643` (job `138500892911`): **PASS**; 5/5 tests de invariantes, 4/4 ámbitos completos y **2.156 registros exactos**, cero omisiones, contrato declarativo `P1_CERTIFIED` con `SCOPED_CERTIFIED`, aislamiento de niveles dentro del run.

**Límite:** No confundir certificación de **alcance observado** con equivalencia de un universo global, ni con una transacción consistente de todas las tablas. Si se modifica el parser, la semántica de fuente/canal o la lectura de atributos, CI debe volver a pasar antes de habilitar la certificación scoped.


## 2026-12-01 — SALES base query latency
- Gate run 46646530220: 9/9 unit tests passed; full P1 loadVentasRows timed out at 120s before parity comparison. Source-level suspect: correlated normalized VIN stock exclusion over ventas_raw/vehiculos_raw. No EXPLAIN measurement yet.
- Rewrite stock exclusion as a left anti-join against distinct normalized available-stock VINs. Exact existing active/unreserved/no-invoice/no-date predicates preserved, including NULL VIN semantics and blank VIN behavior. Same statement/snapshot, same shared base query for full and SQL-first. No DDL, no new tables, no new business rule.
- Existing stock contract test updated and existing parity gate reports full/selective preparation milliseconds. Verify gate and real timing before motor deployment. Existing PostgreSQL MCP push-deploy guard marker [precurse-p1-only] used on commit to prevent automatic production deploy. No direct production change.

## 2026-12-01 — SALES historical/grouped latency (code only; gate pending)
- Live baseline after successful stock fix/deploy: P3 sales-history-baseline-20261201-series 41,874 ms (six months June–November), group 59,263 ms (October STORE, implicit cutoff). Both certified; traces show automatic 25-month LLM-only temporal fingerprint and SQL queueing. The implicit grouped path also loads all SALES twice to resolve cutoff and observe.
- Direct declarative SALES now returns only the requested evidence, consistent with already scoped requests. Explicit evidence shapes and legacy/internal routes retain existing temporal fingerprint behavior. The auxiliary fingerprint is not P2 input. No changes to recognition or business rules; monthly series still prepares once and independently recognizes each requested month as of its cutoff (do not group a single final-cutoff fact set).
- Grouped implicit cutoff and observation share one captured preparation, preserving COMPANY-wide latest-certified cutoff, original grouping/NETWORK behavior, and evidence semantics. Unit tests verify reuse and fingerprint routing; existing read-only parity workflow adds historical series comparison and grouped implicit/explicit equality and records timing. No deployment; auto PG MCP deployment skipped by existing commit guard.
- Previous gate 46648461981 PASS: 3,751 records, 6/6 scopes, 9/9 tests; deploy 46649918944 PASS; live daily 2026-10-15 OWN_STORES 15 in 4.98s P1_CERTIFIED (run sales-flex-postdeploy-20261201-daily).
