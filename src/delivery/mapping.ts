/**
 * Submission row → Core SaveCall input. sos-relay-PRD.md §8.2, §13.3; integration.md §4.2, §7;
 * docs/live-sos-plan.md §3.2. Pure.
 *
 * One tap: the call's Name is fixed, its Nature is the relay's text stored with the submission
 * (SOS_NATURE_TEXT), ContactName is the account's full name and ContactInfo the account's phone.
 */
import type { SaveCallInput } from '../core/types.js';
import type { Submission } from '../db/types.js';
import type { DepartmentDefinition } from '../departments/definitions.js';

export const PLACEHOLDER_ADDRESS = 'See map location';
export const PLACEHOLDER_NAME = 'Unknown caller';
/** The Name of every SOS call. */
export const CALL_NAME = '[PUBLIC SOS] SOS';

/** department_state.required_address / required_name: Core's field policy requires the field. */
export interface FieldPolicyFlags {
  requiredAddress: boolean;
  requiredName: boolean;
}

export type MappingSubmission = Pick<
  Submission,
  | 'id'
  | 'reference'
  | 'nature_label'
  | 'phone'
  | 'lat'
  | 'lon'
  | 'accuracy_m'
  | 'routed_how'
  | 'routed_outside_m'
  | 'location_captured_at'
  | 'location_source'
  | 'address'
  | 'accepted_at'
> & {
  /** The account's full name, read with the submission at delivery time. */
  contact_name: string | null;
};

function text(v: string | null | undefined): string | undefined {
  if (v === null || v === undefined) return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

/** "lat,lon", six decimals, dot separator, no spaces. Undefined without a real point. */
export function formatGeolocation(lat: number | null, lon: number | null): string | undefined {
  if (lat === null || lon === null || !Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return undefined;
  if (lat === 0 && lon === 0) return undefined;
  return `${lat.toFixed(6)},${lon.toFixed(6)}`;
}

/** ISO 8601 to the second, e.g. 2026-11-17T14:03:22Z. */
function isoSeconds(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The note block of PRD §8.2. Lines with no data are left out. */
export function buildNote(sub: MappingSubmission): string {
  const lines = [
    'Public SOS submission (unverified member of the public)',
    `Submitted: ${isoSeconds(sub.accepted_at)}   Reference: ${sub.reference}`,
  ];
  const phone = text(sub.phone);
  if (phone) lines.push(`Phone: ${phone} (unverified)`);

  const geo = formatGeolocation(sub.lat, sub.lon);
  if (geo) {
    const parts = [`Location: ${geo}`];
    if (sub.accuracy_m !== null && Number.isFinite(sub.accuracy_m)) {
      parts.push(`accuracy ±${Math.round(sub.accuracy_m)} m`);
    }
    if (sub.location_source) parts.push(`source ${sub.location_source}`);
    if (sub.location_captured_at) {
      const ageS = Math.max(
        0,
        Math.round((sub.accepted_at.getTime() - sub.location_captured_at.getTime()) / 1000),
      );
      parts.push(`captured ${ageS} s before submission`);
    }
    lines.push(parts.join('  '));
  }

  if (sub.routed_how === 'margin' && sub.routed_outside_m !== null && sub.accuracy_m !== null) {
    lines.push(
      `Fix ${Math.round(sub.routed_outside_m)} m outside coverage edge, accuracy ±${Math.round(sub.accuracy_m)} m`,
    );
  }

  const address = text(sub.address);
  if (address) lines.push(`Address given: ${address}`);
  return lines.join('\n');
}

export function buildSaveCallInput(
  sub: MappingSubmission,
  department: Pick<DepartmentDefinition, 'callTypeName' | 'priorityId'>,
  policy: FieldPolicyFlags,
): SaveCallInput {
  const geolocation = formatGeolocation(sub.lat, sub.lon);

  let address = text(sub.address);
  // Only an honest placeholder: the caller sent a location but no address.
  if (address === undefined && policy.requiredAddress && geolocation !== undefined) {
    address = PLACEHOLDER_ADDRESS;
  }
  let contactName = text(sub.contact_name);
  if (contactName === undefined && policy.requiredName) contactName = PLACEHOLDER_NAME;

  const input: SaveCallInput = {
    Priority: department.priorityId,
    Type: text(department.callTypeName),
    Name: CALL_NAME,
    Nature: sub.nature_label.trim(),
    Geolocation: geolocation,
    Address: address,
    ContactName: contactName,
    ContactInfo: text(sub.phone),
    ExternalId: sub.id,
    ReferenceId: sub.reference,
    Note: buildNote(sub),
  };
  // Drop undefined keys so the object itself carries only fields with data.
  for (const k of Object.keys(input) as (keyof SaveCallInput)[]) {
    if (input[k] === undefined) delete input[k];
  }
  return input;
}
