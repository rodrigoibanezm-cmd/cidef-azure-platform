# SALES RAW espejo v01 — candidato aislado, sin despliegue

## Contrato

Capa exclusivamente diagnóstica, de conservación y recuperación. No es P1,
no reemplaza ninguna RAW vigente y no modifica importadores, canónico, P1/P2,
consumidores ni rutas MCP. Sin infraestructura adicional ni cambios a la
ejecución diaria existente. El punto de entrada independiente es
`scripts/mirror-sales-raw-azure.js`; no se invoca automáticamente.

Reutiliza `SOURCE_PREFIXES`, `inspectDay`, `createContainer`,
`withSourceContext` y `downloadBlobObject` (If-Match). El manifiesto de
backfill tiene la misma forma Key/ETag/LastModified/size/prefix del diario, más
date de origen. No escribe, mueve, copia ni elimina los XLSX de Blob. Si un objeto
fue sobrescrito antes del backfill, no se puede recuperar su versión anterior
sin un original retenido por Blob. Revisar retención/versionado con TI; este
cambio no configura almacenamiento. Un ETag ya cargado conserva su espejo
aunque cambie el Blob. SHA-256 del XLSX permite verificar los bytes recuperados.

Se conservan TODAS las hojas (incluidas ocultas), encabezados sin normalizar,
celdas originales por posición, duplicados, filas vacías dentro del rango
usado y columnas presentes en el archivo, sin filtros comerciales. Celdas
ausentes se representan por ausencia de su índice; no se confunden con
valores cero, booleanos o cadenas vacías. Cada celda contiene tipo y valor
SheetJS, texto formateado, formato numérico y fórmula si existen. Los números
Excel se mantienen como tales; date1904 se guarda por libro. El contrato es
tabular, no reproducción visual del workbook: estilos, macros, gráficos,
comentarios, artefactos de Excel y bytes exactos permanecen en Blob. Si
el parser/DB no acepta una celda, aborta el archivo: nunca trunca ni omite
silenciosamente una fila. Una versión futura del parser requiere ampliar
explícitamente format, no reinterpretar antiguas cargas.

## Esquema PostgreSQL privado

- `sales_raw_mirror_v01.manifest`: cuenta, contenedor, clave, ETag, fecha
  del nombre, prefijo, LastModified, bytes, SHA-256 y momento de importación.
- `workbook`: hash+versión, calendario Excel. Los archivos idénticos no
  duplican libro ni mapa de posiciones.
- `sheet`: nombre/índice, rango, visibilidad, primera fila y arreglo ordenado
  de IDs de contenido. Hojas vacías conservan metadata aunque no aparecen
  en la vista de filas.
- `row_payload`: contenido por SHA-256, una sola copia de cada fila distinta
  (también entre snapshots). La posición no participa en el hash:
  se conservan repeticiones reales mediante el mapa de posiciones.
- `source_rows` (security_invoker): reconstruye archivo, hoja, número físico
  de fila, rango, calendario y celdas. Cada celda es [columna Excel 1-based,
  {t,v,w,z,f,F,D}], con propiedades opcionales.

El mapa de posiciones es el costo necesario para conservar el orden exacto
de cada libro diferente; no se duplica el payload de cada snapshot. Aun
con el mismo contenido tabular, XLSX con bytes distintos registra otro
libro/mapa; se preservan identidades y ETags. No se presume paridad de
volumen/rendimiento productivo; medir almacenamiento y latencia antes de
programar backfill grande.

## Seguridad / preparación (solo después de autorización)

El repositorio es público: nunca guardar ni imprimir archivos reales,
teléfonos, RUT, correos, nombres, credenciales o resultados de consulta.
El esquema entero es sensible (no solo NV). Usar un rol dedicado de
login, sin superuser, CREATEROLE, CREATEDB, BYPASSRLS ni roles globales de
lectura/escritura; NO reutilizar AZURE_DATABASE_URL ni el rol MCP/RAW.
DBA debe crear el esquema `sales_raw_mirror_v01` con ese rol como owner y
sin grants a otros roles; el CLI también puede crearlo cuando el rol tiene
CREATE en la DB. Reutilizar credenciales de Blob **solo lectura** autorizadas
(usualmente SAS o cadena existente) y custodiar ambas conexiones fuera del
repo. No ampliar permisos de los consumidores existentes.

El inicializador revoca PUBLIC, verifica propietario y rechaza ACL explícitas
de terceros, incluso las provenientes de default privileges. El acceso
queda restringido al owner dedicado y a administradores privilegiados
inherentes de PostgreSQL; impedir pertenencia al rol owner y verificar
que MCP/P1 y demás cuentas no tengan pg_read_all_data, acceso de admin
o roles heredados equivalentes. Si no se puede garantizar, usar PostgreSQL
aislado autorizado para el espejo en vez de compartir la DB productiva.
No otorgar USAGE/SELECT a usuarios comerciales. No publicar una vista de
teléfonos, API ni herramienta MCP. La recuperación es una consulta de un
operador expresamente autorizado, con auditoría de acceso del entorno.

## Backfill (procedimiento, NO ejecutado)

1. En checkout aprobado instalar dependencias existentes: `npm install
   --ignore-scripts --no-audit --no-fund`. Provisionar y comprobar acceso
   dedicado según sección anterior, retención y capacidad.
2. Definir `AZURE_STORAGE_CONNECTION_STRING`, `AZURE_CONTAINER` (default
   cidef) y `SALES_RAW_MIRROR_DATABASE_URL` mediante el mecanismo de secretos
   autorizado. El destino debe ser Azure PostgreSQL; TLS verificado.
3. Dry-run, sin DB ni descarga de celdas:

   ```sh
   node scripts/mirror-sales-raw-azure.js --from YYYY-MM-DD --to YYYY-MM-DD
   ```

   El rango descubre archivos disponibles bajo los cuatro prefijos,
   formatos fecha con/sin guiones bajos y secuencias intradía numeradas.
   Omite fechas sin archivos, pero no crea cobertura artificial. No
   incluye Sin_Dealers. Revisar faltantes por prefijo/fecha; el espejo no
   declara completitud comercial. Para un día de cuatro fuentes exactas:
   `--dates YYYY-MM-DD[,YYYY-MM-DD]` usa el preflight diario estricto.
4. Tras aprobación de escritura, repetir en rangos acotados con `--apply`.
   Transacción por archivo, lock propio, reintento idempotente por cuenta,
   contenedor, clave, ETag y formato. Saltar versiones ya cargadas sin
   descargar XLSX; reutilizar contenido exacto y deduplicar filas cambiadas.
   Un fallo revierte el archivo y detiene el lote, no los anteriores.
   Repetir el mismo comando para continuar; correcciones de ETag se agregan,
   nunca reemplazan historia. No usar refresh SALES/Derivadas para backfill.
5. Conciliar manifiesto contra Blob (clave, ETag, tamaño), conteo por hoja
   vía cardinality(row_ids), posiciones y muestreo de celdas/rangos contra
   originales por operador autorizado. Validar permisos con las identidades
   reales de los consumidores sin consultar valores sensibles. No habilitar
   carga automática hasta aprobación.

### Recuperación de teléfonos de NV históricas

Consultas solo en sesión privada autorizada. Identificar los encabezados
originales y sus índices físicos por **archivo/ETag/hoja**; no asumir
columnas fijas. Ejemplo genérico parametrizado (sin resultados reales):

```sql
SELECT r.source_date,r.blob_key,r.etag,r.sheet_name,r.row_number,
       n.cell->1->>'v' AS nota,
       coalesce(p.cell->1->>'w',p.cell->1->>'v') AS telefono
FROM sales_raw_mirror_v01.source_rows r
CROSS JOIN LATERAL jsonb_array_elements(r.cells) AS n(cell)
CROSS JOIN LATERAL jsonb_array_elements(r.cells) AS p(cell)
WHERE r.blob_key=$1 AND r.etag=$2 AND r.sheet_index=$3
  AND (n.cell->>0)::int=$4 AND (p.cell->>0)::int=$5
  AND n.cell->1->>'v'=$6;
```

Los parámetros 4/5 son índices de nota/teléfono identificados en la cabecera;
6 es la NV buscada. No resolver conflictos automáticamente, no inferir que
un teléfono histórico sigue vigente y no actualizar notas existentes.

## CI y límites

Workflow `.github/workflows/ci-sales-raw-mirror.yml`: PostgreSQL 16 efímero
en el runner, fixtures XLSX sintéticos, pruebas de paridad de cada celda y
fila, dos hojas, duplicados, metadatos, variantes históricas, ETag race,
repetición, cambios de esquema y recuperación de teléfono con notas
existentes intactas. Comprueba aislamiento ACL y rollback; regresión del
refresh existente. Sin credenciales Azure, deploy, datos reales ni escrituras
productivas. Localmente se permite PGlite efímero; CI exige servidor PG 16.

## Actualización incremental desde Data Admin (30/12/2026)

El backfill manual registrado hasta el 28/12 dejó 281 claves en el espejo.
El botón existente **Actualizar derivadas** ya invoca
`scripts/refresh-sales-derived-azure.js --dates ...` con la imagen heredada
del Job Azure `cidef-data-loader-job` (Data Admin: `sales-runner.js`, prepare/args).
No se modifica el panel, endpoint, worker, cola, credenciales, plantilla ni
se crea un Job. Dockerfile.sales-refresh ya copia src/loaders/sales.

El CLI de Derivadas, después de finalizar todas las derivadas y liberar su lock,
ejecuta el espejo como etapa independiente:

- Reutiliza `AZURE_STORAGE_CONNECTION_STRING`, contenedor y
  `AZURE_DATABASE_URL` del Job. Adquiere otro cliente del pool existente y
  ejecuta `SET ROLE sales_raw_mirror_owner`, comprueba el rol y propiedad del
  esquema provisionado. La conexión se destruye al finalizar, incluso en fallo.
  No crea usuarios, secrets, tablas, esquemas ni cambia ACL. El usuario confirmó
  previamente SET ROLE desde cidefadmin y el acceso MCP RAW; conservar permisos.
- Lista únicamente metadata bajo los cuatro prefijos, compara cuenta, contenedor,
  clave, ETag y formato contra el manifiesto en una consulta. No usa un watermark
  de fecha: detecta archivos tardíos, versiones intradía y correcciones antiguas.
  Solo candidatos nuevos/modificados reciben GET Properties y descarga If-Match.
  LIST puede omitir comillas del ETag; comparación normalizada, HEAD conserva el
  ETag original. Archivos ya registrados: cero HEAD, descargas o parseo.
- Reutiliza transacción por archivo, lock propio, SHA-256 y deduplicación del
  espejo. No actualiza las RAW vigentes, P1, canónico ni fuentes comerciales.
- Stdout JSON: stage sales_raw_mirror_v01 RUNNING, MANIFEST (observed, unchanged,
  pending), estado por candidato y COMPLETED/SKIPPED con conteos, o FAILED con
  código sanitizado. El worker Data Admin recoge estos logs sin cambios. El
  manifiesto propio es el ledger de archivos (no un nuevo ledger de etapas).
  Fallo de espejo hace fallar el Job, pero no revierte derivadas ni archivos
  previamente confirmados; reintentar omite archivos ya completados.
- Una carga parcial por faltantes o archivos intradía no inventa cobertura
  comercial. La lista se limita a formatos de nombre admitidos por el espejo,
  independientemente del corte comercial seleccionado.

Validación previa a activar: CI aislado, luego autorización separada para
publicar imagen mediante Action manual publish-sales-derived-image.yml,
fijar su digest únicamente en el Job existente. Verificar que la credencial
real del Job (sin imprimirla) permite SET ROLE y leer Blob; no ampliar permisos
si falla. No publicar ZIP Data Admin: hereda la imagen del Job. Una vez
autorizada la actualización, ejecutar el botón, revisar logs y conciliar
claves/ETags contra Blob. La ejecución de CI no ejecuta el Job productivo.
Rollback: restaurar el digest anterior del Job; los datos del espejo quedan.
