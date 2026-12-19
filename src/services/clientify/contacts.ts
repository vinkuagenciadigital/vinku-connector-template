/**
 * src/services/clientify/contacts.ts — v0.2.28 (2026-12-18)
 * Historial:
 *  - v0.2.28: nueva addContactEmail (agrega el correo solo cuando el contacto no lo tiene)
 *  - v0.2.27: reexporta registerContactInIndex
 *  - v0.2.26: nueva setContactAsMarketing
 *  - v0.2.22: getContact acepta `fields` (la API v2 solo devuelve el correo del propietario si se pide `owner`)
 *  - v0.2.18: nueva addContactPhone (agrega un teléfono solo cuando el contacto no lo tiene)
 *  - v0.2.16: createContact acepta el propietario; nuevas addContactNote y tagContact
 *  - v0.2.0: versión base (commit 8804a02)
 */
import { clientifyRequest } from "@/services/clientify/client";
import {
  lookupContactIdsByEmail,
  lookupContactIdsByIdentificacion,
  lookupContactIdsByTelefono,
} from "@/services/clientify/contact-index";
import type { ClientifyContact } from "@/types/clientify.types";
import { ok, type ServiceResult } from "@/utils/errors";

function toCustomFieldsArray(fields: Record<string, unknown>): { field: string; value: unknown }[] {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([field, value]) => ({ field, value }));
}

/**
 * Sección 6, resuelto contra la API real (ver docs/DECISIONES.md): Clientify
 * no soporta filtrar contactos por custom field vía query params (`?cf_<id>=`
 * no filtra, `query=` no busca en custom fields — se probó contra la cuenta
 * real). La resolución se hace contra el índice construido por
 * buildContactIndex() (src/services/clientify/contact-index.ts), que se
 * corre una vez al inicio de cada job semanal. Estas funciones solo mapean
 * los ids resueltos a la forma ClientifyContact[] que espera el llamador.
 */
export async function searchContactByIdentificacion(
  identificacion: string,
): Promise<ServiceResult<ClientifyContact[]>> {
  const result = await lookupContactIdsByIdentificacion(identificacion);
  if (!result.success) return result;
  const ids = Array.isArray(result.data) ? result.data : [];
  return ok(ids.map((id) => ({ id })));
}

/** Búsqueda secundaria por teléfono (sección 6), mismo mecanismo de índice. */
export async function searchContactByTelefono(
  telefono: string,
): Promise<ServiceResult<ClientifyContact[]>> {
  const result = await lookupContactIdsByTelefono(telefono);
  if (!result.success) return result;
  const ids = Array.isArray(result.data) ? result.data : [];
  return ok(ids.map((id) => ({ id })));
}

/** Búsqueda terciaria por email (sección 6, nueva lógica), mismo mecanismo de índice. */
export async function searchContactByEmail(
  email: string,
): Promise<ServiceResult<ClientifyContact[]>> {
  const result = await lookupContactIdsByEmail(email);
  if (!result.success) return result;
  const ids = Array.isArray(result.data) ? result.data : [];
  return ok(ids.map((id) => ({ id })));
}

export interface CreateContactInput {
  identificacion: string;
  telefono: string | null;
  correo: string | null;
  nombreCompleto: string | null;
  // --- Nuevos: vienen de IngemaxCliente, todos opcionales ---
  nombres?: string | null;
  apellidos?: string | null;
  tipo_documento?: string | null;
  fecha_expedicion?: string | null;
  genero?: string | null;
  ciudad_residencia?: string | null;
  fuente?: string | null;
  fecha_nacimiento?: string | null;
  profesion?: string | null;
  ingresos_mensuales?: number | null;
  rango_ingresos?: string | null;
  tipo_actividad?: string | null;
  estado_civil?: string | null;
  direccion?: string | null;
  barrio?: string | null;
  estado_negociacion?: string | null;
}

function splitNombreCompleto(nombreCompleto: string | null): { first_name: string; last_name: string } {
  if (!nombreCompleto) return { first_name: "", last_name: "" };
  const parts = nombreCompleto.trim().split(/\s+/);
  const first_name = parts[0] ?? "";
  const last_name = parts.slice(1).join(" ");
  return { first_name, last_name };
}

// Ingemax manda "" cuando no hay dato, y DD/MM/YYYY en fechas.
// Esto lo convierte a undefined para no guardar strings vacíos,
// y las fechas a YYYY-MM-DD que es lo que espera Clientify.
function cleanStr(value: string | null | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

function toClientifyDate(value: string | null | undefined): string | undefined {
  const v = cleanStr(value);
  if (!v) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  return v;
}

// --- NUEVO Paso 2: body común para crear y actualizar ---
// Así crear y actualizar guardan exactamente los mismos campos.
// Solo manda los campos que traen valor, nunca pisa un dato bueno con "" o null.
function buildContactBody(input: CreateContactInput): Record<string, unknown> {
  const fallback = splitNombreCompleto(input.nombreCompleto);
  const first_name = cleanStr(input.nombres) ?? fallback.first_name;
  const last_name = cleanStr(input.apellidos) ?? fallback.last_name;

  const addresses =
    cleanStr(input.direccion) || cleanStr(input.ciudad_residencia)
      ? [
          {
            street: cleanStr(input.direccion),
            city: cleanStr(input.ciudad_residencia),
          },
        ]
      : undefined;

  const custom_fields = toCustomFieldsArray({
    tipo_documento: cleanStr(input.tipo_documento),
    fecha_expedicion: toClientifyDate(input.fecha_expedicion),
    genero: cleanStr(input.genero),
    barrio: cleanStr(input.barrio),
    estado_civil: cleanStr(input.estado_civil),
    tipo_actividad: cleanStr(input.tipo_actividad),
    ingresos_mensuales: input.ingresos_mensuales ?? undefined,
    rango_ingresos: cleanStr(input.rango_ingresos),
    estado_negociacion: cleanStr(input.estado_negociacion),
    fuente: cleanStr(input.fuente),
  });

  return {
    ...(first_name ? { first_name } : {}),
    ...(last_name ? { last_name } : {}),
    taxpayer_identification_number: input.identificacion,
    ...(cleanStr(input.telefono) ? { phone: cleanStr(input.telefono) } : {}),
    ...(cleanStr(input.correo) ? { email: cleanStr(input.correo) } : {}),
    ...(toClientifyDate(input.fecha_nacimiento) ? { birthday: toClientifyDate(input.fecha_nacimiento) } : {}),
    ...(cleanStr(input.profesion) ? { title: cleanStr(input.profesion) } : {}),
    ...(addresses ? { addresses } : {}),
    ...(custom_fields.length > 0 ? { custom_fields } : {}),
  };
}

/**
 * POST /contacts/ - Crea el contacto cuando no se encontró en los 3 niveles.
 * Escribe la identificación en el campo nativo de V2 (taxpayer_identification_number).
 * Los 7 nativos van en campos nativos, los 10 restantes van en custom fields
 * con el mismo nombre que en Ingemax.
 */
export function createContact(
  input: CreateContactInput,
  ownerEmail?: string | null,
): Promise<ServiceResult<ClientifyContact>> {
  return clientifyRequest<ClientifyContact>({
    method: "POST",
    path: "contacts/",
    // v0.2.16: sin ownerEmail, Clientify asigna el contacto al dueño de la API key.
    body: { ...buildContactBody(input), ...(ownerEmail ? { owner: ownerEmail } : {}) },
  });
}

/**
 * v0.2.18 — PATCH /contacts/{id}/ con { phone }. Clientify AGREGA el teléfono a
 * la lista del contacto (no reemplaza), por eso solo se llama cuando el
 * contacto no tiene ya ese número.
 */
export function addContactPhone(contactId: number, phone: string): Promise<ServiceResult<ClientifyContact>> {
  return clientifyRequest<ClientifyContact>({
    method: "PATCH",
    path: `contacts/${contactId}/`,
    body: { phone },
  });
}

/**
 * v0.2.28 — PATCH /contacts/{id}/ con { email } en una petición aparte.
 * Caso real: al actualizar un contacto existente con el resto de datos,
 * Clientify no guardó el correo que venía en el mismo PATCH.
 */
export function addContactEmail(contactId: number, email: string): Promise<ServiceResult<ClientifyContact>> {
  return clientifyRequest<ClientifyContact>({
    method: "PATCH",
    path: `contacts/${contactId}/`,
    body: { email },
  });
}

/** Correos del contacto en minúsculas (campo `email` y lista `emails`). */
export function contactEmails(contact: ClientifyContact): string[] {
  const list = [contact.email, ...(contact.emails ?? []).map((e) => e?.email)];
  return list.filter((e): e is string => typeof e === "string" && e.trim() !== "").map((e) => e.trim().toLowerCase());
}

/**
 * v0.2.26 — "Contacto de Marketing" en Clientify = marketing_status 2
 * (verificado: los contactos con esa marca tienen 2; los que no, 1).
 */
export const MARKETING_STATUS_MARKETING = 2;

/** v0.2.26 — PATCH /contacts/{id}/ con { marketing_status: 2 }: habilita el contacto para automatizaciones. */
export function setContactAsMarketing(contactId: number): Promise<ServiceResult<ClientifyContact>> {
  return clientifyRequest<ClientifyContact>({
    method: "PATCH",
    path: `contacts/${contactId}/`,
    body: { marketing_status: MARKETING_STATUS_MARKETING },
  });
}

/** v0.2.16 — PATCH /contacts/{id}/ con { tags }: etiqueta un contacto (se usa solo en contactos recién creados). */
export function tagContact(contactId: number, tags: string[]): Promise<ServiceResult<unknown>> {
  return clientifyRequest<unknown>({
    method: "PATCH",
    path: `contacts/${contactId}/`,
    body: { tags },
  });
}

/** v0.2.16 — POST /contacts/{id}/note/: deja una nota en el muro del contacto. */
export function addContactNote(contactId: number, titulo: string, texto: string): Promise<ServiceResult<unknown>> {
  return clientifyRequest<unknown>({
    method: "POST",
    path: `contacts/${contactId}/note/`,
    body: { name: titulo, comment: texto },
  });
}

/**
 * PATCH /contacts/{id}/ - Actualiza el contacto cuando SÍ se encontró.
 * Usa el mismo body que createContact, para que crear y actualizar
 * guarden exactamente lo mismo.
 * Esto también completa la identificación cuando se encontró por
 * teléfono o email y el contacto todavía no la tenía.
 */
export function updateContact(
  contactId: number,
  input: CreateContactInput,
): Promise<ServiceResult<ClientifyContact>> {
  return clientifyRequest<ClientifyContact>({
    method: "PATCH",
    path: `contacts/${contactId}/`,
    body: buildContactBody(input),
  });
}

export async function getContact(contactId: number, fields?: string): Promise<ServiceResult<ClientifyContact>> {
  return clientifyRequest<ClientifyContact>({ path: `contacts/${contactId}/`, ...(fields ? { query: { fields } } : {}) });
}

type ContactWithTin = ClientifyContact & {
  taxpayer_identification_number?: string | null;
  nif?: string | null;
  tax_id?: string | null;
  identification_number?: string | null;
  custom_fields?: Array<{ field?: string | null; value?: unknown }> | Record<string, unknown> | null;
};

function normalizeIdentificacionLocal(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function extractTinLocal(contact: ContactWithTin): string | null {
  const native = contact.taxpayer_identification_number ?? contact.nif ?? contact.tax_id ?? contact.identification_number;
  if (native) return String(native);
  const cfRaw = contact.custom_fields as unknown;
  const customFields: Array<{ field?: string | null; value?: unknown }> = Array.isArray(cfRaw)
    ? cfRaw
    : cfRaw && typeof cfRaw === "object"
      ? Object.entries(cfRaw as Record<string, unknown>).map(([field, value]) => ({ field, value }))
      : [];
  for (const cf of customFields) {
    const label = String(cf.field ?? "").toLowerCase();
    if (
      label.includes("nif") || label.includes("nit") || label.includes("taxpayer") ||
      label.includes("identific") || label.includes("documento") ||
      label.includes("cedula") || label.includes("cédula")
    ) {
      if (cf.value !== null && cf.value !== undefined && String(cf.value).trim() !== "") {
        return String(cf.value);
      }
    }
  }
  return null;
}

export async function findContactByIdentificacionScan(
  identificacion: string,
): Promise<ServiceResult<ClientifyContact | null>> {
  const target = normalizeIdentificacionLocal(identificacion);
  let path: string | undefined = "contacts/";
  let query: Record<string, string | number> | undefined = {
    page_size: 100,
    fields: "id,first_name,last_name,email,emails,phone,phones,taxpayer_identification_number,nif,custom_fields,addresses",
  };
  while (path) {
    const result = await clientifyRequest<{ results?: unknown; next?: unknown } | unknown[]>({
      path,
      query,
    });
    if (!result.success) return result as ServiceResult<ClientifyContact | null>;
    let items: unknown[] = [];
    let next: string | null = null;
    if (Array.isArray(result.data)) {
      items = result.data;
    } else if (result.data && typeof result.data === "object") {
      const obj = result.data as { results?: unknown; next?: unknown };
      if (Array.isArray(obj.results)) items = obj.results;
      if (typeof obj.next === "string") next = obj.next;
    }
    for (const raw of items) {
      const contact = raw as ContactWithTin;
      const tin = extractTinLocal(contact);
      if (tin && normalizeIdentificacionLocal(tin) === target) {
        return ok(contact as ClientifyContact);
      }
    }
    path = next ?? undefined;
    query = undefined;
    if (path) await new Promise((r) => setTimeout(r, 500));
  }
  return ok(null);
}

export { registerContactInIndex } from "@/services/clientify/contact-index";
