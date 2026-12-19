/**
 * src/services/portfolio-sync/sync-record.ts — v0.2.28 (2026-12-18)
 * Historial:
 *  - v0.2.28: al actualizar un contacto existente, el correo de Ingemax se agrega en una petición aparte si el contacto no lo tiene
 *  - v0.2.27: el contacto creado se registra en el índice; si Clientify dice que la cédula ya existe, se busca de nuevo en el índice
 *  - v0.2.26: si el negocio va a una etapa de mora, el contacto se pasa a "Contacto de Marketing" antes de mover la etapa
 *  - v0.2.24: negocio nuevo nace en "Al Día" y se mueve con PATCH a su etapa de mora (dispara la automatización)
 *  - v0.2.22: el propietario del contacto se pide explícitamente (fields=id,owner,owner_name) en la API v2
 *  - v0.2.20: el negocio nuevo verifica que quedó a nombre del propietario del contacto; si no, lo corrige
 *  - v0.2.19: si el contacto del índice ya no existe en Clientify (NOT_FOUND), se crea uno nuevo
 *  - v0.2.18: al actualizar un contacto no se duplica el teléfono si ya lo tiene (con o sin prefijo)
 *  - v0.2.17: el teléfono se escribe en Clientify en formato internacional (+57...)
 *  - v0.2.16: contacto nuevo a nombre del asesor de Ingemax (o del token + nota); negocio nuevo a nombre del propietario del contacto
 *  - v0.2.10: si el teléfono coincide con varios contactos, se desempata por correo antes de marcar CONFLICT
 *  - v0.2.8: el error al mover la etapa del funnel se marca con el prefijo "[etapa]"
 *  - v0.2.7: `estado_cartera` ya no se envía a Clientify; solo se usa para decidir la etapa del funnel
 *  - v0.2.2: Paso 2: se quita el escaneo completo de contactos (findContactByIdentificacionScan)
 *  - v0.2.0: versión base (commit 8804a02)
 */
import type { IngemaxCarteraMovimiento } from "@/types/ingemax.types";
import type { PortfolioSyncRecord } from "@/services/qstash/publish";
import { getEnv } from "@/config/env";
import { DEAL_WON_STATUS_CODE, INTEGRATION_CONTACT_TAG } from "@/config/sync-config";
import type { DerivedCartera, PortfolioRecordResult } from "@/types/sync.types";
import {
  addContactNote,
  addContactEmail,
  addContactPhone,
  contactEmails,
  createContact,
  getContact,
  MARKETING_STATUS_MARKETING,
  setContactAsMarketing,
  tagContact,
  searchContactByEmail,
  searchContactByIdentificacion,
  searchContactByTelefono,
  registerContactInIndex,
  updateContact,
  type CreateContactInput,
} from "@/services/clientify/contacts";
import {
  CARTERA_STAGE_IDS,
  closeDealAsWon,
  createDeal,
  moveDealToCarteraStage,
  searchDealByNegociacion,
  updateDealCarteraFields,
  updateDealOwner,
} from "@/services/clientify/deals";
import { findClientifyUserEmail, ownerRaw, resolveOwnerEmail } from "@/services/clientify/owner";
import { getLeadByDocumento } from "@/services/ingemax/customers";
import { logger } from "@/utils/logging";
import { formatPhone } from "@/domain/phone";
import { derivePortfolioCartera, getCarteraStageKey } from "@/domain/portfolio-derivation";
import { isAlreadyProcessed, markProcessed } from "@/services/redis/idempotency";
import type { IngemaxCliente } from "@/services/ingemax/cliente";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Throttle entre llamadas a Clientify DENTRO del mismo registro.
// Clientify.com = 1000 req/min = 1 cada 60ms. Con 200ms + 500ms global = 700ms por llamada, ~85/min por lambda.
const CLIENTIFY_CALL_DELAY_MS = 200;
const throttle = () => sleep(CLIENTIFY_CALL_DELAY_MS);

/** Flujo A completo para un único registro de cartera (secciones 5-9). */
/** REGLA NEGOCIOS: si encuentra el contacto lo actualiza con Ingemax, si no lo crea con Ingemax. */
export async function syncPortfolioRecord(
  record: PortfolioSyncRecord,
  movimientos: IngemaxCarteraMovimiento[] | null,
  clienteIngemax?: IngemaxCliente | null,
): Promise<PortfolioRecordResult> {
  // Sección 5, regla adicional: sin identificación no hay forma de buscar el contacto.
  if (!record.cliente_identificacion) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: null,
      status: "failed",
      errorCode: "INVALID_SOURCE_RECORD",
      message: "cliente_identificacion vacío o nulo",
    };
  }

  // Sección 7: validar negociación antes de tocar Clientify.
  if (!record.id_venta) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "failed",
      errorCode: "INCONSISTENT_NEGOTIATION",
      message: "Falta id_venta para identificar la negociación de forma inequívoca",
    };
  }

  // Estados de Ingemax: Reservado, Separado, Vendido, Entregado.
  // Entregado va a ganado y ya, sin mirar mora.
  const esEntregado =
    String(record.estado_negocio ?? "").trim().toLowerCase() === "entregado";

  // estado-carteras solo incluye negociaciones activas.
  // EXCEPCIÓN: Entregado sí se procesa aunque no tenga movimientos,
  // porque un entregado ya no debe cartera y puede no venir en estado-carteras,
  // pero igual hay que cerrarlo como ganado en Clientify.
  if (movimientos === null && !esEntregado) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "skipped",
      message: "La negociación no aparece en estado-carteras (inactiva, desistida o sin cartera)",
    };
  }

  const derived = movimientos
    ? derivePortfolioCartera({ movimientos, graceDays: getEnv().PORTFOLIO_MORA_GRACE_DAYS })
    : null;
  // Entregado no usa mora. AL_DIA es solo placeholder para crear el negocio,
  // después se cierra con POST /close/ y no se queda en esa etapa.
  const stageKey = derived ? getCarteraStageKey(derived) : "AL_DIA";

  const idempotencyPayload = { record, derived, clienteIngemax: clienteIngemax ?? null };
  const alreadyProcessed = await isAlreadyProcessed("portfolio", String(record.id_venta), idempotencyPayload);
  if (alreadyProcessed) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "skipped",
      message: "Ya procesado con el mismo estado (idempotencia)",
    };
  }

  // --- Fuente de verdad para datos del contacto ---
  const nombreDesdePartes =
    clienteIngemax?.nombres || clienteIngemax?.apellidos
      ? [clienteIngemax?.nombres, clienteIngemax?.apellidos].filter(Boolean).join(" ").trim() || null
      : null;

  const telefonoFinal = clienteIngemax?.telefono ?? record.cliente_telefono ?? null;
  const correoFinal = clienteIngemax?.correo ?? record.cliente_correo ?? null;

  // v0.2.17 — Teléfono en formato internacional para Clientify (+573001234567).
  // La búsqueda del contacto sigue usando el teléfono original: el índice
  // compara los últimos 10 dígitos, así que el prefijo no cambia el resultado.
  const telefonoFormateado = formatPhone(telefonoFinal);
  if (telefonoFormateado && !telefonoFormateado.recognized) {
    logger.warn({
      event: "telefono_no_reconocido",
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      telefono: telefonoFinal,
    });
  }
  const nombreFinal = record.cliente_negocio ?? clienteIngemax?.nombre ?? nombreDesdePartes ?? null;

  // Mapeo Ingemax -> Clientify (CreateContactInput)
  type IngemaxClienteConExtras = IngemaxCliente & Partial<{
    tipo_documento: string | null;
    fecha_expedicion: string | null;
    genero: string | null;
    ciudad_residencia: string | null;
    fuente: string | null;
    fecha_nacimiento: string | null;
    profesion: string | null;
    ingresos_mensuales: number | null;
    rango_ingresos: string | null;
    tipo_actividad: string | null;
    estado_civil: string | null;
    direccion: string | null;
    barrio: string | null;
    estado_negociacion: string | null;
  }>;

  const clienteConExtras = clienteIngemax as IngemaxClienteConExtras | null;

  const contactInput: CreateContactInput = {
    identificacion: record.cliente_identificacion,
    telefono: telefonoFormateado?.value ?? null,
    correo: correoFinal,
    nombreCompleto: nombreFinal,
    nombres: clienteIngemax?.nombres ?? null,
    apellidos: clienteIngemax?.apellidos ?? null,
    tipo_documento: clienteConExtras?.tipo_documento ?? null,
    fecha_expedicion: clienteConExtras?.fecha_expedicion ?? null,
    genero: clienteConExtras?.genero ?? null,
    ciudad_residencia: clienteConExtras?.ciudad_residencia ?? null,
    fuente: clienteConExtras?.fuente ?? null,
    fecha_nacimiento: clienteConExtras?.fecha_nacimiento ?? null,
    profesion: clienteConExtras?.profesion ?? null,
    ingresos_mensuales: clienteConExtras?.ingresos_mensuales ?? null,
    rango_ingresos: clienteConExtras?.rango_ingresos ?? null,
    tipo_actividad: clienteConExtras?.tipo_actividad ?? null,
    estado_civil: clienteConExtras?.estado_civil ?? null,
    direccion: clienteConExtras?.direccion ?? null,
    barrio: clienteConExtras?.barrio ?? null,
    estado_negociacion: clienteConExtras?.estado_negociacion ?? record.estado_negocio ?? null,
  };

  // --- 1. NEGOCIO PRIMERO: buscar por negociacion = id_venta ---
  await throttle();
  const dealSearch = await searchDealByNegociacion(String(record.id_venta));
  if (!dealSearch.success) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "failed",
      errorCode: dealSearch.error.code,
      message: dealSearch.error.message,
    };
  }

  if (dealSearch.data.length > 1) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "failed",
      errorCode: "CONFLICT",
      message: `Se encontraron ${dealSearch.data.length} negocios para la misma negociacion; no se selecciona arbitrariamente`,
    };
  }

  let deal = dealSearch.data[0];

  // --- 2. CONTACTO: buscar NIF -> teléfono -> email -> scan, luego crear/actualizar ---
  // Orden fijo: 1. NIF -> 2. teléfono -> 3. email
  // Si lo encuentra en un nivel, no busca en el siguiente.
  // Si en un nivel hay >1, es CONFLICT.
  // Si lo encuentra -> updateContact. Si no -> createContact.
  await throttle();
  const primarySearch = await searchContactByIdentificacion(record.cliente_identificacion);
  if (!primarySearch.success) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "failed",
      errorCode: primarySearch.error.code,
      message: primarySearch.error.message,
    };
  }

  let matches = primarySearch.data;

  if (matches.length > 1) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "failed",
      errorCode: "CONFLICT",
      message: `Se encontraron ${matches.length} contactos para la misma identificación; no se selecciona arbitrariamente`,
    };
  }

  // 2. Teléfono. Solo si por NIF no se encontró nada.
  // v0.2.10: si el teléfono coincide con varios contactos, no se falla aquí:
  // se intenta desempatar por correo (paso 3).
  let phoneAmbiguousCount = 0;
  if (matches.length === 0 && telefonoFinal) {
    await throttle();
    const secondarySearch = await searchContactByTelefono(telefonoFinal);
    if (!secondarySearch.success) {
      return {
        id_venta: record.id_venta,
        cliente_identificacion: record.cliente_identificacion,
        status: "failed",
        errorCode: secondarySearch.error.code,
        message: secondarySearch.error.message,
      };
    }
    matches = secondarySearch.data;

    if (matches.length > 1) {
      phoneAmbiguousCount = matches.length;
      matches = [];
    }
  }

  // 3. Email. Si por NIF y teléfono no se encontró un único contacto
  // (no hubo coincidencias, o el teléfono era ambiguo).
  if (matches.length === 0 && correoFinal) {
    await throttle();
    const tertiarySearch = await searchContactByEmail(correoFinal);
    if (!tertiarySearch.success) {
      return {
        id_venta: record.id_venta,
        cliente_identificacion: record.cliente_identificacion,
        status: "failed",
        errorCode: tertiarySearch.error.code,
        message: tertiarySearch.error.message,
      };
    }
    matches = tertiarySearch.data;

    if (matches.length > 1) {
      return {
        id_venta: record.id_venta,
        cliente_identificacion: record.cliente_identificacion,
        status: "failed",
        errorCode: "CONFLICT",
        message: `Se encontraron ${matches.length} contactos para el mismo email; no se selecciona arbitrariamente`,
      };
    }
  }

  // Teléfono ambiguo y el correo no desempató: no se elige ni se crea un
  // contacto nuevo (sería otro duplicado con el mismo teléfono).
  if (phoneAmbiguousCount > 0 && matches.length === 0) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "failed",
      errorCode: "CONFLICT",
      message: `Se encontraron ${phoneAmbiguousCount} contactos para el mismo teléfono y el correo no permitió desempatar${
        correoFinal ? "" : " (el cliente no tiene correo en Ingemax)"
      }; no se selecciona arbitrariamente`,
    };
  }

  // Sin escaneo en vivo: recorrer todos los contactos por registro saturaba Clientify.
  // Si el contacto se creó a mano después de construir el índice, createContact
  // devolverá CONFLICT (409) y el registro se reintenta en la próxima corrida,
  // cuando el índice ya lo incluya.
  let contact = matches[0];
  // Propietario con el que se creará el negocio (si hay que crearlo).
  let contactOwnerEmail: string | null = null;

  // Crear o actualizar el contacto con los datos de Ingemax
  if (contact) {
    await throttle();
    // v0.2.18 — El teléfono NO va en la actualización: Clientify lo agregaría
    // como un número más y quedaría duplicado (3008215407 y +573008215407).
    const updateContactResult = await updateContact(contact.id, { ...contactInput, telefono: null });
    if (!updateContactResult.success && updateContactResult.error.code === "NOT_FOUND") {
      // v0.2.19 — El contacto se borró en Clientify después de construir el
      // índice: se trata como inexistente y se crea uno nuevo (más abajo).
      logger.warn({ event: "contacto_indice_no_existe", id_venta: record.id_venta, contactId: contact.id });
      contact = undefined;
    } else if (!updateContactResult.success) {
      return {
        id_venta: record.id_venta,
        cliente_identificacion: record.cliente_identificacion,
        status: "failed",
        errorCode: updateContactResult.error.code,
        message: updateContactResult.error.message,
      };
    } else {
      contact = updateContactResult.data;

      // Solo se agrega el teléfono si el contacto no tiene ya ese número, en
      // ningún formato (se comparan los últimos 10 dígitos).
      const nuevoTelefono = telefonoFormateado?.value ?? null;
      if (nuevoTelefono) {
        const last10 = (v: string) => v.replace(/\D/g, "").slice(-10);
        const yaLoTiene = (contact.phones ?? []).some(
          (p) => typeof p?.phone === "string" && last10(p.phone) === last10(nuevoTelefono),
        );
        if (!yaLoTiene) {
          await throttle();
          const phoneResult = await addContactPhone(contact.id, nuevoTelefono);
          if (phoneResult.success) {
            contact = phoneResult.data;
          } else {
            logger.warn({ event: "contacto_telefono_fallo", id_venta: record.id_venta, contactId: contact.id, message: phoneResult.error.message });
          }
        }
      }

      // v0.2.28 — El correo enviado junto con el resto de datos no quedaba en
      // contactos existentes: se agrega aparte si el contacto no lo tiene.
      const nuevoCorreo = correoFinal?.trim() || null;
      if (nuevoCorreo && !contactEmails(contact).includes(nuevoCorreo.toLowerCase())) {
        await throttle();
        const emailResult = await addContactEmail(contact.id, nuevoCorreo);
        if (!emailResult.success) {
          logger.warn({ event: "contacto_correo_fallo", id_venta: record.id_venta, contactId: contact.id, message: emailResult.error.message });
        } else {
          contact = emailResult.data;
          const quedo = contactEmails(contact).includes(nuevoCorreo.toLowerCase());
          logger.info({ event: quedo ? "contacto_correo_agregado" : "contacto_correo_no_aplicado", id_venta: record.id_venta, contactId: contact.id });
        }
      }
    }
  }

  if (!contact) {
    // v0.2.16 — El contacto nuevo nace a nombre del asesor que tiene en Ingemax.
    const asesor = await getIngemaxAsesor(record.cliente_identificacion);

    await throttle();
    const createContactResult = await createContact(contactInput, asesor.ownerEmail);

    // v0.2.27 — "La cédula ya existe": otro negocio del mismo cliente lo creó
    // en esta misma corrida (p. ej. en un lote que corrió en paralelo). Se busca
    // de nuevo en el índice, que ese otro registro ya actualizó.
    if (!createContactResult.success && createContactResult.error.code === "CONFLICT") {
      const again = await searchContactByIdentificacion(record.cliente_identificacion);
      if (again.success && again.data.length === 1) {
        const existing = await getContact(again.data[0]!.id);
        if (existing.success) {
          logger.info({ event: "contacto_creado_en_esta_corrida", id_venta: record.id_venta, contactId: again.data[0]!.id });
          contact = existing.data;
        }
      }
    }

    if (contact) {
      // Encontrado tras el CONFLICT: se sigue con ese contacto.
    } else if (!createContactResult.success) {
      return {
        id_venta: record.id_venta,
        cliente_identificacion: record.cliente_identificacion,
        status: "failed",
        errorCode: createContactResult.error.code,
        message: createContactResult.error.message,
      };
    } else {
      contact = createContactResult.data;
      contactOwnerEmail = asesor.ownerEmail;

      // v0.2.27 — Al índice de inmediato, para los demás negocios de este cliente.
      await registerContactInIndex(contact.id, {
        identificacion: record.cliente_identificacion,
        telefono: telefonoFormateado?.value ?? null,
        correo: correoFinal,
      });

      // Marca para identificar en Clientify los contactos creados por la integración.
      const tag = await tagContact(contact.id, [INTEGRATION_CONTACT_TAG]);
      if (!tag.success) {
        logger.warn({ event: "contacto_etiqueta_fallo", id_venta: record.id_venta, contactId: contact.id, message: tag.error.message });
      }

      // El asesor de Ingemax no existe como usuario en Clientify: el contacto
      // queda a nombre del dueño del token y se deja una nota con el asesor real.
      if (!asesor.ownerEmail && asesor.nombres.length > 0) {
        const nota = await addContactNote(
          contact.id,
          "Asesor en Ingemax",
          `En Ingemax este cliente está a nombre de: ${asesor.nombres.join(", ")}. ` +
            "Ese asesor no existe como usuario en Clientify, por eso el contacto quedó asignado al usuario de la integración.",
        );
        if (!nota.success) {
          logger.warn({ event: "contacto_nota_asesor_fallo", id_venta: record.id_venta, contactId: contact.id, message: nota.error.message });
        }
      }
    }
  }

  // --- 3. Si el negocio NO existe, crearlo ligado al contacto ---
  if (!deal) {
    await throttle();
    // v0.2.16 — El negocio nuevo va a nombre del propietario del contacto.
    // Si el contacto ya existía, se lee su propietario en Clientify.
    // v0.2.22 — La API v2 solo devuelve el correo del propietario (`owner`)
    // si se pide en `fields`; sin eso trae solo el nombre (`owner_name`).
    let contactoOwnerRaw: Record<string, unknown> = ownerRaw(contact);
    if (!contactOwnerEmail) {
      const withOwner = await getContact(contact.id, "id,owner,owner_name");
      if (withOwner.success) {
        contactoOwnerRaw = ownerRaw(withOwner.data);
        contactOwnerEmail = await resolveOwnerEmail(withOwner.data);
      }
    }
    // Respaldo: traducir el nombre con la lista de usuarios.
    if (!contactOwnerEmail) contactOwnerEmail = await resolveOwnerEmail(contact);

    // v0.2.24 — Todo negocio nuevo nace en "Al Día" (sin automatización). Si
    // tiene mora, el PASO 2 lo mueve con PATCH a su etapa: ese cambio de etapa
    // dispara la automatización de Clientify. Los entregados se cierran como ganados.
    const ingresoStageId = CARTERA_STAGE_IDS.AL_DIA;
    const createDealResult = await createDeal({
      initialStageId: ingresoStageId,
      ownerEmail: contactOwnerEmail,
      contactId: contact.id,
      nombreNegocio: nombreFinal ?? String(record.id_venta),
      negociacion: String(record.id_venta),
      stageKey,
      amount: record.valor_venta,
    });

    if (!createDealResult.success) {
      return {
        id_venta: record.id_venta,
        cliente_identificacion: record.cliente_identificacion,
        status: "failed",
        errorCode: createDealResult.error.code,
        message: createDealResult.error.message,
      };
    }

    // Etapa en la que realmente nació (la respuesta puede no traerla).
    deal = {
      ...createDealResult.data,
      pipeline_stage_id: ingresoStageId,
    } as typeof createDealResult.data;

    // v0.2.20 — Verificar que el negocio quedó a nombre del propietario del
    // contacto; si Clientify lo dejó a nombre del token, se corrige.
    const dealOwnerEmail = await resolveOwnerEmail(deal);
    let corregido = false;
    if (contactOwnerEmail && (dealOwnerEmail ?? "").toLowerCase() !== contactOwnerEmail.toLowerCase()) {
      await throttle();
      const fix = await updateDealOwner(deal.id, contactOwnerEmail);
      corregido = fix.success;
      if (!fix.success) {
        logger.warn({ event: "negocio_propietario_fallo", id_venta: record.id_venta, dealId: deal.id, propietario: contactOwnerEmail, message: fix.error.message });
      }
    }
    logger.info({
      event: "negocio_creado_propietario",
      id_venta: record.id_venta,
      dealId: deal.id,
      propietarioContacto: contactOwnerEmail,
      propietarioNegocio: dealOwnerEmail,
      corregido,
      ...(contactOwnerEmail ? {} : { contactoOwnerRaw }),
      ...(dealOwnerEmail ? {} : { negocioOwnerRaw: ownerRaw(deal) }),
    });
  }

  // --- PASO 1: Guardar los campos de cartera en el negocio ---
  // `estado_cartera` NO se guarda en Clientify: solo es funcional para decidir
  // la etapa del funnel (getCarteraStageKey), que se mueve en el PASO 2.
  const carteraFields: Partial<DerivedCartera> = derived ? { ...derived } : {};
  delete carteraFields.estado_cartera;

  await throttle();
  const updateResult = await updateDealCarteraFields(deal.id, {
    negociacion: record.id_venta,
    encargo_fiduciario: record.encargo_fiduciario ?? null,
    valor_venta: record.valor_venta,
    proyecto_negocio: record.proyecto_negocio,
    ...carteraFields,
  });

  if (!updateResult.success) {
    return {
      id_venta: record.id_venta,
      cliente_identificacion: record.cliente_identificacion,
      status: "failed",
      errorCode: updateResult.error.code,
      message: updateResult.error.message,
    };
  }

  // --- PASO 2: Entregado -> ganado y ya. Otros -> etapa según mora ---
  if (esEntregado) {
    // Ya está ganado, no volver a cerrarlo (idempotencia + evita error de Clientify).
    if (deal.status !== DEAL_WON_STATUS_CODE) {
      await throttle();
      const closeResult = await closeDealAsWon(deal.id);
      if (!closeResult.success) {
        return {
          id_venta: record.id_venta,
          cliente_identificacion: record.cliente_identificacion,
          status: "failed",
          errorCode: closeResult.error.code,
          message: closeResult.error.message,
        };
      }
    }
  } else {
    const targetStageId = CARTERA_STAGE_IDS[stageKey];
    const currentStageId = (deal as unknown as { pipeline_stage_id?: number }).pipeline_stage_id;

    // v0.2.26 — Solo los clientes en mora entran a las automatizaciones, y
    // Clientify solo las aplica a "Contactos de Marketing". Se marca ANTES de
    // mover la etapa, para que el contacto ya esté habilitado cuando se dispare.
    // "Al Día" y ganados no se tocan. Si falla, se avisa y se sigue.
    if (stageKey !== "AL_DIA" && contact.marketing_status !== MARKETING_STATUS_MARKETING) {
      await throttle();
      const mk = await setContactAsMarketing(contact.id);
      if (mk.success) {
        logger.info({ event: "contacto_marketing_activado", id_venta: record.id_venta, contactId: contact.id, etapa: stageKey });
      } else {
        logger.warn({ event: "contacto_marketing_fallo", id_venta: record.id_venta, contactId: contact.id, message: mk.error.message });
      }
    }

    if (targetStageId > 0 && currentStageId !== targetStageId) {
      await throttle();
      const moveResult = await moveDealToCarteraStage(deal.id, stageKey);
      if (!moveResult.success) {
        return {
          id_venta: record.id_venta,
          cliente_identificacion: record.cliente_identificacion,
          status: "failed",
          errorCode: moveResult.error.code,
          message: `[etapa] ${moveResult.error.message}`,
        };
      }
    }
  }

  await markProcessed("portfolio", String(record.id_venta), idempotencyPayload);

  return {
    id_venta: record.id_venta,
    cliente_identificacion: record.cliente_identificacion,
    status: "updated",
  };
}

/**
 * v0.2.16 — Asesor del cliente en Ingemax (consultar-registro-ext, endpoint 12).
 * ownerEmail: correo del primer asesor que existe como usuario en Clientify (o null).
 * nombres: los asesores que tiene en Ingemax, para la nota cuando no existen en Clientify.
 */
async function getIngemaxAsesor(documento: string): Promise<{ ownerEmail: string | null; nombres: string[] }> {
  const lead = await getLeadByDocumento(documento);
  const asesores = lead.success && lead.data && Array.isArray(lead.data.asesores) ? lead.data.asesores : [];

  for (const a of asesores) {
    const email = await findClientifyUserEmail({ correo: a.correo, nombre: a.nombre });
    if (email) return { ownerEmail: email, nombres: [] };
  }

  const nombres = asesores
    .map((a) => [a.nombre, a.correo ? `(${a.correo})` : null].filter(Boolean).join(" "))
    .filter((n) => n.length > 0);
  return { ownerEmail: null, nombres };
}
