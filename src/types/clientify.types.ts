/**
 * src/types/clientify.types.ts — v0.2.28 (2026-12-18)
 * Historial:
 *  - v0.2.28: `emails` en contacto
 *  - v0.2.26: `marketing_status` en contacto
 *  - v0.2.16: `owner` en contacto (formato libre, se resuelve en owner.ts)
 *  - v0.2.0: versión base (commit 8804a02)
 */
/**
 * Tipos del lado Clientify. La búsqueda de contacto por campo personalizado
 * (sección 6) se confirmó contra la API real: no existe un filtro server-side
 * por custom field (ni `?cf_<id>=`, ni `query=` busca en custom fields), así
 * que se resuelve indexando todos los contactos en Redis — ver
 * src/services/clientify/contact-index.ts y docs/DECISIONES.md.
 *
 * "Deal ganado" (sección 10) también se confirmó con el negocio: el campo es
 * `status` y el valor es el código numérico 3 (no un string) — ver
 * src/config/sync-config.ts::DEAL_WON_STATUS_CODE.
 */

export interface ClientifyCustomFieldEntry {
  field: string; // label exacto del campo, ej. "Identificacion | Cartera"
  value: unknown;
}

export interface ClientifyContactPhoneEntry {
  phone: string;
}

export interface ClientifyContactEmailEntry {
  email: string;
}

export interface ClientifyContact {
  id: number;
  first_name?: string;
  last_name?: string;
  email?: string;
  emails?: ClientifyContactEmailEntry[];
  phone?: string;
  phones?: ClientifyContactPhoneEntry[];
  custom_fields?: ClientifyCustomFieldEntry[];
  /** Propietario del contacto, en el formato que devuelva Clientify (ver owner.ts). */
  owner?: unknown;
  /** 1 = no es de marketing, 2 = "Contacto de Marketing", 3 = standby (verificado en una cuenta real). */
  marketing_status?: number;
}

/** Forma del deal según la API de Clientify v2. `status` es un código numérico. */
export interface ClientifyDeal {
  id: number;
  name?: string;
  contact: number; // id de contacto asociado
  status?: number;
  project_id?: number;
  custom_fields?: ClientifyCustomFieldEntry[];
}

export interface ClientifyContactSearchResult {
  count: number;
  next: string | null;
  results: ClientifyContact[];
}
