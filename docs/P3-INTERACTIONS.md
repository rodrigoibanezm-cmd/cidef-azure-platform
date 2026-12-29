# P3 · Registro de pregunta y respuesta (29/12/2026)

## Alcance
El usuario quiere medir preguntas reales por familia, auditar qué se respondió y detectar capacidades P2 faltantes. Se implementa el contrato portable `p3.interaction.v1` en el motor vigente (V1). V2 incorporará el mismo contrato al implementar su journal aislado; no se habilita otro servicio, tabla, base ni flujo de carga. No modifica criterios comerciales ni payloads P1/P2.

Una pregunta tiene un run_id; el cliente que conoce el texto exacto llama una vez con un UUID estable, pregunta original, respuesta final visible, familia (o UNCLASSIFIED), estado GENERATED/DELIVERED/DELIVERY_UNKNOWN y referencias explícitas P1 evidence_id / P2 execution_id que utilizó. El backend no puede observar lo que ChatGPT muestra tras la llamada MCP. GENERATED es correcto antes del renderizado; DELIVERED se usa solo cuando el cliente ha observado entrega; ambos son declaraciones del cliente, no una certificación de contenido o entrega. No registrar cadena de pensamiento, claves, datos que no sean necesarios ni información ajena al objetivo.

Referencia validada contra eventos exitosos del mismo run. Las referencias vacías son válidas si se trata de una respuesta sin hechos certificados o una limitación. No se infieren fuentes a partir de todos los intentos. La respuesta no adquiere autoridad P1/P2. Para contar preguntas, consultar eventos floor=P3, tool_name=p3_record_interaction, status=SUCCESS y agrupar por familia. No usar número de llamadas P1/P2 como frecuencia de preguntas. No incorporar a procesos internos que no son una interacción humana.

## Seguridad y almacenamiento
El MCP actual permite acceso anónimo. **No** se expone texto ni la nueva herramienta a llamadas anónimas. Se conserva la superficie normal; exclusivamente transporte con Authorization: Bearer (credencial privada de integración) y llave de cifrado válida habilita `p3_record_interaction`. Dos secretos distintos, nunca argumentos MCP, código, prompts, logs ni GitHub:
- P3_INTERACTION_TOKEN: aleatorio, ≥32 caracteres, únicamente cliente institucional autorizado.
- P3_INTERACTION_ENCRYPTION_KEY: 32 bytes aleatorios codificados en base64; mantener en almacén restringido. No rotar/eliminar sin preservar capacidad de descifrar o plan de migración. No reutilizar el token como llave.
La ausencia o error de cualquiera mantiene función deshabilitada. No se ha creado ningún secreto ni cambiado Azure. No exponer token de administración a terceros.

Se añade evento append-only P3 a p3_events existente, mismo run_id. Metadata no sensible (familia, estado y refs) consultable en el journal; ciphertext AES-256-GCM con IV aleatorio y AAD vinculado a interacción y run. HMAC de entrada para idempotencia, no hash plano de preguntas predecibles. No se duplica evidencia. El UUID es clave de reintento; mismos campos y UUID devuelven ALREADY_RECORDED, otros campos con mismo UUID fallan. Recordar que un cliente que manda antes de entregar solo registra una versión generada y no puede reescribirla. El registro de una entrega posterior requeriría un evento de confirmación adicional, no implementado. No se crean tablas ni DDL nuevo; usa p3_runs/p3_events inicializadas. Transacción acotada; errores no muestran texto ni detalles de SQL. `run_trace` omite sealed incluso si tiene token; no devuelve pregunta/respuesta. RAW puede ver metadata/ciphertext, no la llave.

Admin con permiso de lectura DB y llave puede recuperar una interacción concreta usando `node scripts/read-p3-interaction.mjs UUID` con P3_READONLY_DATABASE_URL y P3_INTERACTION_ENCRYPTION_KEY definidas de forma segura. No exponer el script como endpoint ni volcar transcripts masivamente. Antes de habilitar producción definir responsables, política de retención y rotación/eliminación, y disponibilidad de credenciales al cliente. Un cliente ChatGPT/MCP anónimo no reportará por sí mismo: requiere integración de autenticación capaz de enviar el header del servicio, validación específica del cliente y mandato explícito de capturar solo texto autorizado. No declarar grabación operativa con CI verde.

## Validación y siguiente paso
CI unificado incluye MCP SDK real + PostgreSQL 16 efímero: rechazo anónimo, secret/llave inválidos, round-trip, cifrado/no plaintext, referencias de otro run, reintentos, conflicto y rollback. No usa PostgreSQL productivo. Se debe comprobar, tras autorización, deployment, activación de secretos, captura real del cliente y recuperación autorizada del texto; si el cliente no admite credencial HTTP privada, evaluar integración con la autenticación existente sin debilitar seguridad. La pregunta y respuesta solo se capturan si el cliente las envía.


## Resultado CI — 29/12/2026
- [CI 52640779191](https://github.com/rodrigoibanezm-cmd/cidef-azure-platform/actions/runs/52640779191) SUCCESS: 23/23 regresión; 4/4 P3 incluyendo PostgreSQL 16 aislado y MCP SDK real, 0 skip. Auditoría crítica PASS (2 altas y 1 moderada preexistentes reportadas; no afirmar cero vulnerabilidades).
- [Smoke 52640779206](https://github.com/rodrigoibanezm-cmd/cidef-azure-platform/actions/runs/52640779206) SUCCESS: build Docker, startup y tools/list anónimo sin captura. 
- Código base 9d21a3c9d189a59c874cf89fe57bf845442f48dd, sin despliegue, credenciales o activación. La prueba de cliente real autorizado y política de retención preceden puesta en marcha. 
