/**
 * @fileoverview `fcc_spectrum_find_transmitters` — FCC-licensed sites within a
 * radius of a coordinate, nearest first, with direct assignments and receive candidates.
 * @module mcp-server/tools/definitions/find-transmitters
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { NARROW_RADIUS_KM, radiusCeilingKm } from '@/config/server-config.js';
import {
  bandText,
  callsignText,
  cell,
  inline,
  licenseeText,
  orList,
  renderAppliedFilters,
  stateSourceText,
  yesNo,
} from '@/mcp-server/tools/format-helpers.js';
import {
  blankAsUnset,
  cursorSchema,
  frequencySchema,
  latitudeSchema,
  liveStatusSchema,
  locationClassSchema,
  locationTypeSchema,
  longitudeSchema,
  radioServiceSchema,
  unitSchema,
} from '@/mcp-server/tools/input-schemas.js';
import { resolveBand } from '@/services/uls/normalize.js';
import {
  getUlsIndexService,
  PATH_COVERAGE_NOTICE,
  radioServiceLabel,
} from '@/services/uls/uls-index-service.js';

/** Calls that use the radius past 100 km, the input FCC_SPECTRUM_WIDE_RADIUS=false refuses. */
const wideRadiusSearches = createCounter(
  'fcc_spectrum.find_transmitters.wide_radius',
  'fcc_spectrum_find_transmitters calls with radius_km above 100 km',
  '{calls}',
);

const SiteFrequencySchema = z
  .object({
    frequencyMhz: z.number().describe('Assigned (center) frequency, MHz.'),
    receiveCandidate: z
      .object({
        transmitLocationNumber: z
          .number()
          .describe('Filed transmit location number on this license.'),
        transmitAntennaNumber: z
          .number()
          .describe('Antenna at that transmit location filing the frequency.'),
        pathNumbers: z
          .array(z.number().describe('Filed path number.'))
          .describe('Distinct path numbers from that antenna to this endpoint.'),
      })
      .optional()
      .describe(
        'Candidate receive frequency from the indicated transmitter. Power belongs to the transmitter. ULS identifies no specific frequency for a path. Absent for direct assignments.',
      ),
    upperMhz: z.number().optional().describe('Upper edge when the assignment is a range, MHz.'),
    bandwidthMhz: z
      .number()
      .optional()
      .describe(
        'Widest necessary bandwidth parsed from the emission designators, MHz; a designator 20% of the assigned frequency or wider is a filing error and is left out.',
      ),
    stationClasses: z
      .array(z.string().describe('One ULS class-of-station code, e.g. "FB2".'))
      .describe(
        'Distinct station classes filed for this frequency across antennas and modulation steps; decode each with fcc_spectrum_list_reference, topic "station_classes", filter set to the code. Unknown filed codes remain unchanged.',
      ),
    maxErpW: z.number().optional().describe('Highest effective radiated power filed, watts.'),
    maxEirpDbm: z
      .number()
      .optional()
      .describe('Highest effective isotropic radiated power filed, dBm.'),
    emissions: z
      .array(z.string().describe('One emission designator, e.g. "11K2F3E".'))
      .describe('Distinct emission designators filed for this frequency.'),
  })
  .describe(
    'Direct assignment collapsed across antennas, or a receive candidate per transmit antenna.',
  );

const SiteSchema = z
  .object({
    usi: z
      .string()
      .describe('Unique system identifier of the license; pass it to fcc_spectrum_get_license.'),
    callsign: z.string().optional().describe('Callsign, or lease ID on a lease.'),
    isLease: z.boolean().describe('True for a spectrum leasing arrangement.'),
    licenseStatus: z.string().describe('License status code (A, L, or X).'),
    radioServiceCode: z.string().describe('Two-character ULS radio service code.'),
    radioServiceLabel: z.string().describe('Label of the radio service code.'),
    licenseeName: z
      .string()
      .nullable()
      .describe('Licensee (lessee on a lease) as filed; null when redacted or not on file.'),
    licenseeRedacted: z
      .boolean()
      .describe('True when the licensee is an individual whose name is withheld.'),
    locationNumber: z
      .number()
      .describe(
        "Location number within the license; pass it as location_number to fcc_spectrum_get_license to read the location's antennas and frequencies.",
      ),
    locationTypeCode: z
      .string()
      .optional()
      .describe(
        'ULS location type code, e.g. F (fixed), M (mobile), T (temporary fixed); absent when not filed.',
      ),
    locationTypeLabel: z
      .string()
      .optional()
      .describe('Label of the location type code, e.g. "Mobile"; absent when no type is filed.'),
    locationClassCode: z
      .string()
      .optional()
      .describe(
        'Filed FCC location class: C centerpoint, L area description, P passive repeater, R receive, T transmit; absent when not filed.',
      ),
    locationClassLabel: z
      .string()
      .optional()
      .describe(
        'FCC label of the filed class; absent for an unknown code. Authorization metadata does not establish actual on-air activity.',
      ),
    distanceKm: z
      .number()
      .describe(
        'Great-circle distance from the search center to latitude/longitude, km; for an operating area (radiusKm filed) that is its center, so the area can reach nearer.',
      ),
    latitude: z
      .number()
      .describe(
        'Latitude as filed, decimal degrees (NAD83): the site, or the center of an operating area.',
      ),
    longitude: z
      .number()
      .describe(
        'Longitude as filed, decimal degrees (NAD83): the site, or the center of an operating area.',
      ),
    radiusKm: z
      .number()
      .optional()
      .describe(
        'Radius of operation around latitude/longitude, km, as filed; mobile (M) and temporary-fixed (T) areas file one, and some fixed and other sites do. Absent when not filed.',
      ),
    groundElevationM: z
      .number()
      .optional()
      .describe('Ground elevation, meters above mean sea level.'),
    overallHeightM: z.number().optional().describe('Overall structure height, meters.'),
    asrNumber: z
      .string()
      .optional()
      .describe(
        'FCC Antenna Structure Registration number: seven digits, never the 9999999 placeholder; omitted when the filing holds anything else (the placeholder, N/A, an application file number).',
      ),
    county: z.string().optional().describe('Site county, as filed.'),
    state: z.string().optional().describe('Site state: as filed, or derived from the coordinates.'),
    stateFromCoordinates: z
      .boolean()
      .optional()
      .describe('True when state was derived from the coordinates rather than filed.'),
    sitesSharingNumber: z
      .number()
      .optional()
      .describe(
        "Sites the license files under this location number, when more than one; each is returned as its own site, and frequencies then lists the number's frequencies, since ULS does not say which site uses each.",
      ),
    frequencyCount: z
      .number()
      .describe(
        'Direct assignments plus candidate rows per transmitting antenna, before the display limit.',
      ),
    frequenciesShown: z.number().describe('Frequencies listed, after max_frequencies_per_site.'),
    frequencies: z
      .array(SiteFrequencySchema)
      .describe('Matching rows in ascending frequency order.'),
  })
  .describe('One FCC-licensed site with its filed location role.');

export const findTransmitters = tool('fcc_spectrum_find_transmitters', {
  title: 'Find FCC-licensed sites near a point',
  description:
    'Find FCC-licensed sites within a radius of a coordinate, nearest first, with callsign, licensee, distance, coordinates, filed location type and class, ground elevation, structure height, and direct assignments. Frequency and band searches also match candidate receive frequencies at unique receive (R) and passive (P) path endpoints via the transmit antenna. ULS does not specify which frequency each path uses or establish on-air activity. Omit location_class to include all roles. Filter by radio service, location type, location class, and live status (active by default). Coordinates are decimal degrees. Mobile and temporary-fixed areas match at their center and include radiusKm. Sites without valid coordinates are omitted. For market-area licenses without site records use fcc_spectrum_search_frequencies.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({
    latitude: latitudeSchema.describe(
      'Search center latitude in decimal degrees, south negative, e.g. 47.6205.',
    ),
    longitude: longitudeSchema.describe(
      'Search center longitude in decimal degrees, west negative, e.g. -122.3493.',
    ),
    radius_km: z
      .number()
      .min(0.1)
      .check(({ value, issues }) => {
        const maximum = radiusCeilingKm();
        if (value > maximum) {
          issues.push({
            code: 'too_big',
            origin: 'number',
            maximum,
            inclusive: true,
            input: value,
          });
        }
      })
      .default(5)
      .meta({
        get maximum() {
          return radiusCeilingKm();
        },
        get description() {
          return `Search radius in km (0.1–${radiusCeilingKm()}).`;
        },
      }),
    frequency_low: blankAsUnset(frequencySchema.optional()).describe(
      "Frequency in unit, or the band's lower edge with frequency_high. Two bands must overlap beyond a shared edge. Point searches and point assignments include a ±0.5 Hz tolerance.",
    ),
    frequency_high: blankAsUnset(frequencySchema.optional()).describe(
      'Band upper edge in unit; requires frequency_low.',
    ),
    unit: blankAsUnset(unitSchema).describe('Unit of the frequencies: kHz, MHz (default), or GHz.'),
    radio_service: blankAsUnset(radioServiceSchema.optional()).describe(
      'Two-character radio service code, e.g. "IG" (industrial/business pool); see fcc_spectrum_list_reference topic "radio_services".',
    ),
    location_type: blankAsUnset(locationTypeSchema.optional()).describe(
      'One ULS location type code, case-insensitive: "F" keeps fixed sites only, "M" mobile and "T" temporary-fixed operating areas; see fcc_spectrum_list_reference topic "location_types". Omit for every type.',
    ),
    location_class: blankAsUnset(locationClassSchema.optional()).describe(
      'One filed FCC location class, case-insensitive: C Centerpoint, L IQ/QQ Area of Operation Desc, P Passive Repeater Location, R Receive Location, T Transmit Location. Omit for every class; filed classes do not establish actual on-air activity.',
    ),
    status: blankAsUnset(liveStatusSchema).describe(
      'A active (default), L pending legal, X term pending, or "any" for all three. Other statuses keep no site records.',
    ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(25)
      .describe(
        'Positive integer sites per page; values above 100 are clamped to 100 with a notice.',
      ),
    max_frequencies_per_site: z
      .number()
      .int()
      .min(1)
      .default(10)
      .describe(
        'Positive integer frequency budget per site; values above 50 are clamped to 50 with a notice. frequencyCount carries the full count.',
      ),
    cursor: cursorSchema.describe(
      'nextCursor from the previous page of the same search; omit for the first page.',
    ),
  }),
  output: z.object({
    sites: z
      .array(SiteSchema)
      .describe(
        'FCC-licensed sites, nearest first; filed classes can include transmit, receive, and passive roles.',
      ),
    nextCursor: z
      .string()
      .optional()
      .describe('Pass as cursor with the same inputs for the next page; absent on the last page.'),
  }),
  enrichment: {
    dataAsOf: z.string().describe('Creation time of the newest applied ULS file (ISO 8601).'),
    totalCount: z
      .number()
      .describe('Sites within the radius matching the filters, across every page.'),
    truncated: z.boolean().describe('True when more sites follow this page.'),
    shown: z.number().describe('Sites on this page.'),
    cap: z.number().describe('The page limit applied.'),
    searchCenter: z
      .object({
        latitude: z.number().describe('Center latitude, decimal degrees.'),
        longitude: z.number().describe('Center longitude, decimal degrees.'),
        radiusKm: z.number().describe('Search radius, km.'),
      })
      .describe('The search circle as the server applied it.'),
    appliedFilters: z
      .object({
        frequency_low_mhz: z.number().optional().describe('Band lower edge, converted to MHz.'),
        frequency_high_mhz: z.number().optional().describe('Band upper edge, converted to MHz.'),
        radio_service: z.string().optional().describe('Radio service code filter.'),
        location_type: z.string().optional().describe('Location type code filter.'),
        location_class: z.string().optional().describe('Filed location class filter.'),
        status: z.string().describe('Status filter, default included.'),
        max_frequencies_per_site: z.number().describe('Per-site frequency cap applied.'),
      })
      .describe('Filters as the server applied them, normalized values and defaults included.'),
    notice: z
      .string()
      .optional()
      .describe('Path coverage, how to widen the search, or how to page further.'),
  },
  enrichmentTrailer: {
    searchCenter: {
      render: (center: { latitude: number; longitude: number; radiusKm: number }) =>
        `**Search center:** ${center.latitude}, ${center.longitude} · radius ${center.radiusKm} km`,
    },
    appliedFilters: { render: renderAppliedFilters },
  },
  errors: [
    {
      reason: 'index_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No completed index generation is published yet.',
      retryable: false,
      recovery:
        'The local ULS index has not been built yet; call fcc_spectrum_list_reference with topic "coverage" to see its build status. An operator must run the mirror:init script once before searches work.',
    },
    {
      reason: 'invalid_frequency_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'frequency_high is below frequency_low, is given without frequency_low, or the band exceeds 300 GHz.',
      recovery:
        'Pass frequency_low whenever frequency_high is set, keep frequency_high at or above frequency_low in the same unit, and keep both at or below 300 GHz; omit frequency_high to match one frequency.',
    },
    {
      reason: 'unknown_radio_service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The radio service code is neither in the FCC code table nor held by the index.',
      recovery:
        'Call fcc_spectrum_list_reference with topic "radio_services" to find the two-letter code for this service.',
    },
    {
      reason: 'service_not_indexed',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The radio service code is valid but no indexed service group carries it.',
      recovery:
        'This deployment does not index that service; call fcc_spectrum_list_reference with topic "coverage" to see which service groups are loaded.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor does not decode, belongs to an earlier index generation, or was minted for a search with another center, radius, or filter.',
      severity: 'notice',
      recovery:
        'Call fcc_spectrum_find_transmitters again with the same inputs and no cursor to start from the first page.',
    },
  ],

  async handler(input, ctx) {
    if (input.radius_km > NARROW_RADIUS_KM) {
      wideRadiusSearches.add(1);
      ctx.log.info('Transmitter search wider than 100 km', { radiusKm: input.radius_km });
    }
    const limit = Math.min(input.limit, 100);
    const maxFrequenciesPerSite = Math.min(input.max_frequencies_per_site, 50);
    const index = getUlsIndexService();
    const dataAsOf = await index.dataAsOf();
    if (dataAsOf === undefined) throw ctx.fail('index_not_ready');

    const band = resolveBand(input.frequency_low, input.frequency_high, input.unit);
    const appliedFilters = {
      ...(band?.ok && {
        frequency_low_mhz: band.lowMhz,
        frequency_high_mhz: band.highMhz,
      }),
      ...(input.radio_service && { radio_service: input.radio_service }),
      ...(input.location_type && { location_type: input.location_type }),
      ...(input.location_class && { location_class: input.location_class }),
      status: input.status,
      max_frequencies_per_site: maxFrequenciesPerSite,
    };
    ctx.enrich({
      dataAsOf,
      truncated: false,
      shown: 0,
      cap: limit,
      searchCenter: {
        latitude: input.latitude,
        longitude: input.longitude,
        radiusKm: input.radius_km,
      },
      appliedFilters,
    });
    ctx.enrich.total(0);

    if (band && !band.ok) {
      throw ctx.fail(
        'invalid_frequency_range',
        band.reason === 'above_max'
          ? 'The band reaches above 300 GHz (300000 MHz), the top of the radio spectrum ULS licenses.'
          : band.reason === 'high_without_low'
            ? 'frequency_high was given without frequency_low.'
            : `frequency_high (${input.frequency_high} ${input.unit}) is below frequency_low (${input.frequency_low} ${input.unit}).`,
      );
    }
    if (input.radio_service) {
      const code = input.radio_service;
      const known = await index.classifyRadioService(code);
      if (known === 'unknown') {
        throw ctx.fail('unknown_radio_service', `"${code}" is not a ULS radio service code.`, {
          radioService: code,
        });
      }
      if (known === 'not_indexed') {
        throw ctx.fail(
          'service_not_indexed',
          `Radio service ${code} (${radioServiceLabel(code)}) is not in any service group this deployment indexes (${index.services.join(', ')}).`,
          { radioService: code },
        );
      }
    }

    const page = await index.findTransmitters({
      latitude: input.latitude,
      longitude: input.longitude,
      radiusKm: input.radius_km,
      band: band && { lowMhz: band.lowMhz, highMhz: band.highMhz },
      radioService: input.radio_service,
      locationType: input.location_type,
      locationClass: input.location_class,
      status: input.status,
      limit,
      maxFrequenciesPerSite,
      cursor: input.cursor,
    });
    if (!page.ok) throw ctx.fail('invalid_cursor');

    ctx.enrich.total(page.total);
    ctx.enrich({ shown: page.rows.length });
    ctx.log.info('Transmitter search', { total: page.total, shown: page.rows.length });

    const fragments: string[] = [];
    if (input.limit > limit) fragments.push(`limit ${input.limit} was clamped to ${limit}.`);
    if (input.max_frequencies_per_site > maxFrequenciesPerSite)
      fragments.push(
        `max_frequencies_per_site ${input.max_frequencies_per_site} was clamped to ${maxFrequenciesPerSite}.`,
      );
    if (page.total === 0) {
      const ceiling = radiusCeilingKm();
      const widen = orList([
        input.radius_km < ceiling && `raise radius_km (max ${ceiling})`,
        band &&
          (input.frequency_high === undefined
            ? 'widen the band with frequency_high'
            : 'widen the band (lower frequency_low or raise frequency_high)'),
        input.radio_service && 'drop radio_service',
        input.location_type && 'drop location_type',
        input.location_class && 'drop location_class',
        input.status !== 'any' && 'pass status "any"',
        band && 'call fcc_spectrum_search_frequencies to search by state',
      ]);
      const verb =
        band && page.pathCoverageIncomplete === undefined ? 'is authorized on' : 'matches';
      fragments.push(
        `No FCC-licensed site within ${input.radius_km} km ${verb}${band ? ` ${bandText(band.lowMhz, band.highMhz)} under` : ''} these filters${widen ? `; ${widen}` : ''}.`,
        'Market-area licenses (PCS, AWS, 700 MHz, 3.7 GHz) usually have no site records; call fcc_spectrum_search_frequencies with kind "market".',
      );
    }
    if (page.pathCoverageIncomplete !== undefined) {
      fragments.push(
        'Candidate receive frequencies come from the path transmitter. ULS does not tie a frequency to a specific path. Missing or shared receive locations and intermediate hops are excluded from path matching.',
      );
      if (page.pathCoverageIncomplete) fragments.push(PATH_COVERAGE_NOTICE);
    }
    if (page.nextCursor) {
      fragments.push(
        `Showing ${page.rows.length} of ${page.total} sites; pass nextCursor as cursor with the same inputs for the next page.`,
      );
      ctx.enrich.truncated({
        shown: page.rows.length,
        cap: limit,
        guidance: fragments.join(' '),
      });
    } else if (fragments.length) {
      ctx.enrich.notice(fragments.join(' '));
    }

    return { sites: page.rows, ...(page.nextCursor && { nextCursor: page.nextCursor }) };
  },

  format: (result) => {
    const lines: string[] = [`## FCC-licensed sites (${result.sites.length} on this page)`];
    for (const site of result.sites) {
      const place = [site.county && inline(site.county), site.state].filter(Boolean).join(', ');
      lines.push(
        '',
        `### ${site.distanceKm} km · ${callsignText(site.callsign)} · USI ${site.usi} · location ${site.locationNumber}`,
        `- **Licensee:** ${licenseeText(site.licenseeName, site.licenseeRedacted)} · **Redacted:** ${yesNo(site.licenseeRedacted)} · **Lease:** ${yesNo(site.isLease)}`,
        `- **Status:** ${site.licenseStatus} · **Service:** ${site.radioServiceCode} (${inline(site.radioServiceLabel)})${site.locationTypeCode ? ` · **Location type:** ${site.locationTypeCode}${site.locationTypeLabel ? ` (${site.locationTypeLabel})` : ''}` : ''}`,
        `- **Coordinates:** ${site.latitude}, ${site.longitude}${site.radiusKm !== undefined ? ` · **Radius of operation:** ${site.radiusKm} km` : ''}${site.groundElevationM !== undefined ? ` · **Ground elevation:** ${site.groundElevationM} m` : ''}${site.overallHeightM !== undefined ? ` · **Overall height:** ${site.overallHeightM} m` : ''}${site.asrNumber ? ` · **ASR:** ${site.asrNumber}` : ''}`,
      );
      if (site.locationClassCode)
        lines.push(
          `- **Location class:** ${inline(site.locationClassCode)}${site.locationClassLabel ? ` (${site.locationClassLabel})` : ''}`,
        );
      if (place) {
        lines.push(`- **Place:** ${place}${stateSourceText(site.stateFromCoordinates)}`);
      }
      if (site.sitesSharingNumber !== undefined) {
        lines.push(
          `- **Shared location number:** ${site.sitesSharingNumber} sites share location ${site.locationNumber}; the frequencies below are filed against the number, and ULS does not say which site uses each.`,
        );
      }
      lines.push(`- **Frequencies:** ${site.frequenciesShown} of ${site.frequencyCount} listed`);
      if (!site.frequencies.length) continue;
      lines.push(
        '',
        '| Frequency MHz | Upper MHz | Bandwidth MHz | Station classes | Max ERP W | Max EIRP dBm | Emissions |',
        '|--------------:|----------:|--------------:|:----------------|----------:|-------------:|:----------|',
      );
      for (const frequency of site.frequencies) {
        const source = frequency.receiveCandidate;
        const provenance = source
          ? ` (Candidate receive from transmitter location ${source.transmitLocationNumber}, antenna ${source.transmitAntennaNumber}, path numbers ${source.pathNumbers.join(', ')}. Power is the transmitter’s.)`
          : '';
        lines.push(
          `| ${frequency.frequencyMhz}${provenance} | ${frequency.upperMhz ?? '—'} | ${frequency.bandwidthMhz ?? '—'} | ${frequency.stationClasses.length ? cell(frequency.stationClasses.join(', ')) : '—'} | ${frequency.maxErpW ?? '—'} | ${frequency.maxEirpDbm ?? '—'} | ${frequency.emissions.length ? cell(frequency.emissions.join(', ')) : '—'} |`,
        );
      }
    }
    if (result.sites.length === 0) lines.push('', 'No sites matched.');
    if (result.nextCursor) lines.push('', `**nextCursor:** ${result.nextCursor}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
