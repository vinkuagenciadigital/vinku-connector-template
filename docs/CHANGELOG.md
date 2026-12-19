# Changelog — Integrador Ingemax ↔ Clientify

Cada archivo modificado lleva al inicio una cabecera con su versión e historial.

## v0.2.28 — 2026-12-18 — Correo en contactos existentes
- Caso: contacto existente (cédula 75101350) sin correo en Clientify aunque Ingemax lo envía (`clienteIngemax.correo`); el correo no está en ningún otro contacto. El PATCH con todos los datos no lo guardó.
- `contacts.ts`: nuevas `addContactEmail` (PATCH `{ email }` aparte, como el teléfono) y `contactEmails`. `clientify.types.ts`: `emails`.
- `sync-record.ts`: después de actualizar el contacto, si no tiene el correo de Ingemax se agrega. Logs `contacto_correo_agregado`, `contacto_correo_no_aplicado` (Clientify respondió bien pero el correo no quedó) y `contacto_correo_fallo` (no bloquea el registro).

## v0.2.27 — 2026-12-11 — Cliente con varios negocios en la misma corrida
- Caso: `CONFLICT` "A contact with this taxpayer identification number (NIF/NIT) already exists" al crear un contacto. El cliente tiene varios negocios: el primero creó el contacto y el índice (construido al inicio de la corrida) no lo conocía cuando llegó el segundo.
- `contact-index.ts`: nueva `registerContactInIndex`. `sync-record.ts`: todo contacto creado entra al índice de inmediato (cédula, teléfono y correo).
- `sync-record.ts`: si Clientify responde que la cédula ya existe, se busca de nuevo en el índice (cubre lotes que corren en paralelo) y se usa ese contacto (`contacto_creado_en_esta_corrida` en el log).

## v0.2.26 — 2026-12-11 — Contacto de Marketing para clientes en mora
- Clientify solo aplica las automatizaciones a "Contactos de Marketing" (`marketing_status = 2`; verificado en una cuenta real: los contactos con esa marca tienen 2, los demás 1).
- `sync-record.ts`: si el negocio queda en una etapa de mora (1-30, 31-60, 61-90, +90) y el contacto no es de marketing, se pasa a `marketing_status = 2` ANTES de mover la etapa. "Al Día" y entregados (ganados) no se tocan. Logs `contacto_marketing_activado` / `contacto_marketing_fallo` (no bloquea el registro).
- `contacts.ts`: `setContactAsMarketing`. `clientify.types.ts`: `marketing_status`.
- Nunca se quita la marca de marketing: un cliente que se pone al día sigue siendo de marketing.

## v0.2.25 — 2026-12-11 — Prueba con clientes específicos
- `schedules/portfolio-sync/route.ts`: nueva variable `PORTFOLIO_SYNC_TEST_DOCUMENTOS` (cédulas separadas por coma). Si tiene valor, la corrida procesa solo los negocios de esas cédulas (tiene prioridad sobre `PORTFOLIO_SYNC_TEST_LIMIT`). `portfolio_sync_estados_ingemax` muestra las cédulas y los id_venta encontrados.

## v0.2.24 — 2026-12-11 — Negocios nuevos disparan la automatización de mora
- Clientify dispara las automatizaciones de etapa con un cambio de etapa (`PATCH /v2/deals/{id}/` con `pipeline_stage_id`, negocio con contacto). Los negocios existentes ya se movían así; los nuevos nacían directo en su etapa y no había cambio.
- `sync-record.ts`: todo negocio nuevo nace en "Al Día / Sin Vencimientos" (sin automatización). Si tiene mora, se mueve enseguida con PATCH a "Mora 1-30", "31-60", "61-90" o "+90", y ese cambio dispara la automatización de esa etapa. Los entregados nacen en "Al Día" y se cierran como ganados.
- `deals.ts`: `createDeal` acepta `initialStageId` y lo registra en el índice.

## v0.2.23 — 2026-12-10 — Reintento ante "throttled" en consultas
- Caso: el índice de negocios falló con 429 "Solicitud fue regulada (throttled). Expected available in 1 second" y la corrida completa se canceló (502). Ocurrió con varias corridas disparadas a la vez.
- `client.ts`: toda consulta GET que recibe 429 espera lo que indica Clientify (+0,5 s, máx. 10 s) y se repite, hasta 3 veces. Cubre la construcción de los índices de contactos y negocios. Las escrituras no se reintentan aquí.
- Recomendación: no disparar el schedule varias veces seguidas; cada corrida recorre cientos de páginas de Clientify.

## v0.2.22 — 2026-12-10 — Propietario del contacto con la API v2
- Hallazgo: sin `fields`, la API v2 devuelve el propietario del contacto solo por nombre (`owner_name`), y Clientify exige el correo para asignar. La integración nunca pedía el campo `owner`.
- `sync-record.ts`: antes de crear un negocio consulta el contacto con `fields=id,owner,owner_name` para obtener el correo del propietario. Si no llega, traduce el nombre con la lista de usuarios.
- `contacts.ts`: `getContact` acepta `fields`.
- `owner.ts`: solo API v2 (la v1 se retira). `users/` se pide con `fields=id,email,username,first_name,last_name` y, si no trae usuarios, sin `fields`. Si sigue vacío, `propietario_usuarios_vacio` registra lo que devolvió Clientify.

## v0.2.21 — 2026-12-10 — Propietario del contacto por nombre
- Hallazgo: Clientify entrega el propietario del contacto solo como nombre (`owner_name`, p. ej. "Jenny"), sin correo. La integración no lo traducía a correo y el negocio nuevo quedaba a nombre del token.
- `owner.ts`: coincidencia por nombre flexible: nombre completo exacto; si no, el único usuario cuyo nombre completo empieza por ese texto, o cuyo primer nombre es ese texto. Con varios candidatos no adivina.
- `owner.ts`: logs `propietario_usuarios_cargados` (total y nombres de los usuarios, una vez por instancia) y `propietario_usuarios_fallo` (si la API no deja leer los usuarios).

## v0.2.20 — 2026-12-10 — Propietario del negocio nuevo verificado
- Caso: contacto existente a nombre de un asesor, negocio nuevo creado a nombre del dueño del token.
- `sync-record.ts`: si la respuesta de la actualización del contacto no trae el propietario, se consulta el contacto completo. Después de crear el negocio se verifica su propietario; si no coincide con el del contacto, se corrige con `updateDealOwner`.
- Log `negocio_creado_propietario` por cada negocio creado: propietario del contacto, propietario con que quedó el negocio, si se corrigió y, cuando no se pudo leer, lo que devolvió Clientify. `negocio_propietario_fallo` si la corrección falla.
- `deals.ts`: `updateDealOwner`. `owner.ts`: `ownerRaw`.

## v0.2.19 — 2026-12-10 — Índice de contactos sin contactos borrados
- `contact-index.ts`: el índice se borra antes de reconstruirse en cada corrida. Antes solo agregaba entradas y conservaba contactos borrados en Clientify; la integración intentaba actualizarlos y fallaba con `NOT_FOUND` en vez de crearlos.
- `contact-index.ts`: las cédulas de relleno (`0000000000`, un mismo dígito repetido, o menos de 5 caracteres) no se indexan ni se buscan: no identifican a nadie y unían clientes distintos en un mismo contacto. Para esos clientes se busca por teléfono y correo.
- `sync-record.ts`: si el contacto del índice responde `NOT_FOUND`, se trata como inexistente y se crea uno nuevo (`contacto_indice_no_existe` en el log).

## v0.2.18 — 2026-12-10 — Sin teléfonos duplicados
- Clientify AGREGA el teléfono que se envía al actualizar un contacto, no lo reemplaza. La v0.2.17 dejaba en los contactos existentes el número viejo y el nuevo con prefijo (`3008215407` y `+57 300 8215407`).
- `sync-record.ts`: al actualizar un contacto existente ya no se envía el teléfono. Solo se agrega (formateado con prefijo) si el contacto no tiene ese número en ningún formato (comparando los últimos 10 dígitos).
- Los contactos nuevos se siguen creando con el teléfono con prefijo.
- `contacts.ts`: nueva `addContactPhone`.
- Limitación: la integración no borra ni reemplaza teléfonos existentes. Los contactos que ya tenían el número sin prefijo lo conservan así.

## v0.2.17 — 2026-12-10 — Teléfono con prefijo de país
- `domain/phone.ts` (nuevo): normaliza el teléfono de Ingemax a formato internacional con `libphonenumber-js` (nueva dependencia, versión 1.11.20). Primero lo lee como internacional si trae `+` o `00`; luego como número colombiano (`3001234567`, `6017561234`, `573001234567` -> `+57...`); luego como internacional sin `+` (`13055551234` -> `+13055551234`).
- `sync-record.ts`: el contacto se crea y se actualiza en Clientify con el teléfono formateado. Si el número no se reconoce, se escribe como venía (solo dígitos) y se registra `telefono_no_reconocido`.
- La búsqueda del contacto por teléfono no cambia: el índice compara los últimos 10 dígitos.

## v0.2.16 — 2026-12-10 — Propietario: regla simple (reemplaza v0.2.12)
- Se retira la v0.2.12 (reasignación de negocios existentes) y se descartan las versiones de prueba v0.2.13 a v0.2.15. La integración no reasigna contactos ni negocios existentes.
- Contacto nuevo (no está en el índice): se crea a nombre del asesor que tiene en Ingemax (`consultar-registro-ext`, endpoint 12, campo `asesores`), buscado entre los usuarios de Clientify por correo y, si no, por nombre.
- Si el asesor no existe como usuario en Clientify: el contacto se crea a nombre del dueño de la API key y se deja una nota "Asesor en Ingemax" con el nombre del asesor.
- Negocio nuevo: se crea a nombre del propietario del contacto.
- Cada contacto que crea la integración lleva la etiqueta `integracion-ingemax` (`INTEGRATION_CONTACT_TAG` en `sync-config.ts`). Si falla, se avisa con `contacto_etiqueta_fallo` y el registro sigue.
- `owner.ts` (nuevo), `contacts.ts` (`createContact` con propietario, `addContactNote`), `deals.ts` (`ownerEmail` al crear), `ingemax.types.ts` (`asesores`), `clientify.types.ts` (`owner`).

## v0.2.11 — 2026-12-03 — El Flujo A solo trabaja con el pipeline Cartera
- `deal-index.ts`: el índice de negocios solo incluye negocios del pipeline Cartera (143284). Los negocios de otros pipelines con `Negociacion | Cartera` lleno van a un índice aparte, solo para avisar. `deal_index_built` ahora informa `otrosPipelines` y `sinPipelineId`.
- `deals.ts`: si un `id_venta` no está en Cartera pero sí en otro pipeline, se registra el aviso `negocio_en_otro_pipeline` (con el id del negocio y su pipeline), no se toca ese negocio y se crea el negocio en Cartera.
- `sync-config.ts`: `CARTERA_PIPELINE_ID` se mueve aquí (antes en `deals.ts`, que lo reexporta).
- Seguridad: si Clientify no devuelve `pipeline_id` de un negocio, se trata como de Cartera, para no duplicar negocios.

## v0.2.10 — 2026-12-03 — Desempate por correo
- `sync-record.ts`: si no se encuentra el contacto por identificación y el teléfono coincide con varios contactos, se busca por correo. Si el correo da un único contacto, se usa ese. Si el correo no da ninguno (o el cliente no tiene correo), el registro queda en `CONFLICT` sin crear un contacto nuevo, para no generar otro duplicado.

## v0.2.9 — 2026-12-03 — Proyecto faltante no bloquea el registro
- `deals.ts`: si Clientify rechaza `Proyecto | Cartera` porque el proyecto no está entre las opciones del desplegable, se omite ese campo, se guardan los demás y el registro sigue (se mueve la etapa). Se registra el evento `proyecto_no_existe_en_clientify` con el nombre exacto del proyecto, para agregarlo como opción.
- Los proyectos rechazados se recuerdan 24h en Redis (`clientify:proyectos-rechazados`), para no repetir el diagnóstico campo por campo en cada registro.
- Si Clientify rechaza cualquier otro campo, el registro sí falla y el mensaje nombra los campos.

## v0.2.8 — 2026-12-03 — Diagnóstico del 500 en PATCH deals
- `deals.ts`: si el PATCH de campos de cartera responde 5xx, se reintenta campo por campo. Los campos válidos quedan guardados y el error dice cuáles rechaza Clientify, por ejemplo `Clientify rechaza campos de cartera: Proyecto | Cartera="BAIKAL" [PATCH deals/123/]`.
- `sync-record.ts`: el error al mover la etapa del funnel lleva el prefijo `[etapa]`, para distinguirlo del PATCH de campos.

## v0.2.7 — 2026-12-03 — Estado de cartera no se guarda en Clientify
- `sync-record.ts`: `estado_cartera` se excluye de los campos que se escriben en el negocio. Solo es funcional para decidir la etapa del funnel. Ya no hace falta crear el campo `Estado de cartera | Cartera` en Clientify.

## v0.2.6 — 2026-12-03 — Diagnóstico de errores de Clientify
- `client.ts`: todo mensaje de error de Clientify termina con el método y la ruta de la llamada, por ejemplo `Clientify - 500 [PATCH deals/123/]`. Sirve para saber qué paso del registro falla.

## v0.2.5 — 2026-12-03 — Paso 4: lotes que nunca pasan de 300s
- `process-batch.ts`: presupuesto de 220s por invocación; lo pendiente se publica como continuación en QStash (60s después). Solo se reintenta un 429 real (máx. 2 veces, espera ≤ 30s). 3 rate limits seguidos pausan el lote y siguen en la continuación.
- `publish.ts`: campo `part` en `PortfolioSyncJob`, incluido en el `deduplicationId`.
- `jobs/portfolio-sync/route.ts`: `maxDuration = 300`.
- `schedules/portfolio-sync/route.ts`: modo prueba por env `PORTFOLIO_SYNC_TEST_LIMIT` (0 o vacío = completo); 60s entre lotes (~3,7h para 224 lotes, dentro del TTL de 6h de los índices).
- Nueva variable de entorno: `PORTFOLIO_SYNC_TEST_LIMIT`.

## v0.2.4 — 2026-12-03 — Paso 3: índice de negocios
- `deal-index.ts` (nuevo): índice `negociacion → negocio` en Redis, construido una vez por corrida.
- `deals.ts`: `searchDealByNegociacion` consulta el índice en vez de paginar todos los deals por registro; `createDeal` registra el negocio nuevo.
- `schedules/portfolio-sync/route.ts`: llama a `buildDealIndex()`; `maxDuration = 300`.

## v0.2.3 — 2026-12-03 — Corrección del índice de contactos
- `contact-index.ts`: `lookupIds` aceptaba solo string, pero Upstash ya devuelve el array deserializado. Resultado anterior: la búsqueda por identificación/teléfono/email nunca encontraba contactos y todo caía al escaneo completo.

## v0.2.2 — 2026-12-03 — Paso 2
- `sync-record.ts`: se elimina el escaneo completo de contactos (~223 páginas por registro).

## v0.2.1 — 2026-12-03 — Paso 1
- `client.ts`: respuestas no-JSON se clasifican por status HTTP. Un 500 de Clientify queda como `EXTERNAL_API_ERROR`, no `RATE_LIMIT_ERROR`.

## v0.2.0 — Versión base (commit 8804a02)
