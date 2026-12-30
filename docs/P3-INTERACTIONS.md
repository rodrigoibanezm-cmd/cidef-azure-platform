# P3 · Registro de pregunta y respuesta (29/12/2026)

## Alcance
El usuario quiere medir preguntas reales por familia, auditar qué se respondió y detectar capacidades P2 faltantes. Se implementa el contrato portable `p3.interaction.v1` en el motor vigente (V1). V2 incorporará el mismo contrato al implementar su journal aislado; no se habilita otro servicio, tabla, base ni flujo de carga. No modifica criterios comerciales ni payloads P1/P2.

Una pregunta tiene un run_id; el cliente que conoce el texto exacto llama una vez con un UUID estable, pregunta original, respuesta final visible, familia (o UNCLASSIFIED), estado GENERATED/DELIVERED/DELIVERY_UNKNOWN y referencias explícitas P1 evidence_id / P2 execution_id que utilizó. El backend no puede observar lo que ChatGPT muestra tras la llamada MCP. GENERATED es correcto antes del renderizado; DELIVERED se usa solo cuando el cliente ha observado entrega; ambos son declaraciones del cliente, no una certificación de contenido o entrega. No registrar cadena de pensamiento, claves, datos que no sean necesarios ni información ajena al objetivo.

Referencia validada contra eventos exitosos del mismo run. Las referencias vacías son válidas si se trata de una respuesta sin hechos certificados o una limitación. No se infieren fuentes a partir de todos los intentos. La respuesta no adquiere autoridad P1/P2. Para contar preguntas, consultar eventos floor=P3, tool_name=p3_record_interaction, status=SUCCESS y agrupar por familia. No usar número de llamadas P1/P2 como frecuencia de preguntas. No incorporar a procesos internos que no son una interacción humana.

## Seguridad y almacenamiento (decisión actualizada 29/12, 20:58 CL)

Rodrigo decidió dejar la **escritura abierta** igual que el MCP actual, sin cliente autorizado ni token adicional. Es una declaración de cliente anónimo, no identidad comprobada ni entrega certificada. Exponer p3_record_interaction solo si el servidor tiene P3_INTERACTION_ENCRYPTION_KEY: 32 bytes aleatorios codificados en base64, en secreto de Azure. Nunca pasarlo al cliente, argumentos, prompts o código. No se crea secret en este commit. El servicio sin llave sigue funcionando igual, sin capture. Evita que el texto legible quede en RAW o en run_trace.

Un run_id existente de P3 (creado por las llamadas ordinarias) es obligatorio; no se crean runs desde el capturador abierto. Bloqueo del root serializa y limita a una interacción por run; UUID estable con contenido idéntico es idempotente, variaciones o segundo registro se rechazan. Una llamada anónima aún puede anticiparse al usuario y registrar texto falsificado si conoce el run_id; por eso los registros declaran capture_authority=ANONYMOUS_CLIENT_REPORTED, no se utilizan como evidencia certificada. No hay límite global de abuso ni autenticación fuerte; si se amplía el uso, revisar protección. No registrar credenciales, datos personales innecesarios ni razonamiento privado. Revisar política de retención antes de activar.

Se añade evento append-only P3 en p3_events existente, sin otra tabla. Metadata familia/estado/refs; ciphertext AES-256-GCM con IV aleatorio y AAD vinculada al run e interacción. HMAC de entrada para idempotencia, no hash plano de preguntas. No duplica payload. run_trace omite sealed aun en llamadas anónimas y no devuelve pregunta/respuesta. RAW puede ver metadata/ciphertext, no la llave. Admin autorizado puede recuperar UUID concreto usando node scripts/read-p3-interaction.mjs UUID con P3_READONLY_DATABASE_URL y P3_INTERACTION_ENCRYPTION_KEY seguros. No crear endpoint público de lectura. No habilitar esta grabación hasta autorización de despliegue/activación. 

## Validación y siguiente paso
CI unificado incluye MCP SDK real + PostgreSQL 16 efímero: captura deshabilitada sin llave válida, round-trip, cifrado/no plaintext, referencias de otro run, reintentos, conflicto y rollback. No usa PostgreSQL productivo. Se debe comprobar, tras autorización, despliegue, configuración de llave de servidor, captura real del cliente mediante MCP abierto y recuperación autorizada del texto. La pregunta y respuesta solo se capturan si el cliente las envía.


## Resultado CI — 29/12/2026
- [CI 52640779191](https://github.com/rodrigoibanezm-cmd/cidef-azure-platform/actions/runs/52640779191) SUCCESS: 23/23 regresión; 4/4 P3 incluyendo PostgreSQL 16 aislado y MCP SDK real, 0 skip. Auditoría crítica PASS (2 altas y 1 moderada preexistentes reportadas; no afirmar cero vulnerabilidades).
- [Smoke 52640779206](https://github.com/rodrigoibanezm-cmd/cidef-azure-platform/actions/runs/52640779206) SUCCESS: build Docker, startup y tools/list anónimo sin captura. 
- Código inicialmente probado (política de cliente autorizado, reemplazada por apertura posterior): 9d21a3c9d189a59c874cf89fe57bf845442f48dd, sin despliegue, activación. La prueba de cliente real y política de retención preceden puesta en marcha. 


## Modo descubrimiento, lectura transversal
Se puede analizar metadata de varios runs conjuntamente para priorizar P2. Consultar journal read-only, no convertir P3 en fuente de hechos comerciales:

```sql
SELECT input_json->>'family' AS family, count(*) AS interactions,
       count(*) FILTER (WHERE input_json->>'delivery_status'='DELIVERED') AS client_reported_delivered
FROM p3_events
WHERE floor='P3' AND tool_name='p3_record_interaction' AND status='SUCCESS'
GROUP BY 1 ORDER BY interactions DESC;
```
Ese recuento distingue interacciones de llamadas a herramientas. Cualquier lista de UUID seleccionada por período/familia se puede recuperar mediante lectura administrativa y llave; no se abren transcripts en el MCP anónimo. Usar varios runs para investigación no permite cruzar evidencia P1/P2 de diferentes runs en un cálculo certificado. Al pasar a producción revisar restricciones de acceso y captura; no diseñar roles futuros ahora.


## Resultado operativo 29/12 21:33 CL
- Apertura de captura commit ce0a6d67b4d33c3b639c3041a2dd6210345a264b, [CI 52641619082](https://github.com/rodrigoibanezm-cmd/cidef-azure-platform/actions/runs/52641619082) y [smoke 52641619070](https://github.com/rodrigoibanezm-cmd/cidef-azure-platform/actions/runs/52641619070) SUCCESS. Usuario ejecutó [deploy 52644362415](https://github.com/rodrigoibanezm-cmd/cidef-azure-platform/actions/runs/52644362415), revisión 119 verificada activa con SHA correcto. Usuario configuró sólo secretRef p3-interaction-key; revisión 120 Succeeded y tools/list contiene p3_record_interaction sin autenticación adicional.
- Prueba P1 real run p3-prueba-registro-20261229-2132, VIN_SALES OWN_STORES 316 al 29/12; evidencia p1.sales.1f17cbef3d602051c57cdcb7, evento 36131. Captura HTTP llamada por Rodrigo RECORDED, interaction_id 03918a16-2b90-4214-a675-6a8a1399d2af, secuencia 36132, GENERATED. Lectura diagnóstica persistencia confirmó un registro, referencia original válida, AES-256-GCM, sin campos plaintext; run_trace confirma ambos eventos y omite sealed. Cifrado roundtrip probado en CI; no se descifró registro real por no exponer secret. API de registro activa y verificada. No inferir que cliente habitual captura automáticamente; refrescar conector MCP y comprobar llamada final real. Prueba sintética de interacción no cuenta como demanda humana.
