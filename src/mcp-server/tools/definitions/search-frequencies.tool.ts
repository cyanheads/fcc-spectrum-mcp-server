/**
 * @fileoverview `fcc_spectrum_search_frequencies` — ULS authorizations whose occupied band
 * overlaps a frequency or band: site assignments (one row per site and frequency) and
 * market-area spectrum blocks, filtered by state, radio service, licensee, FRN, market code,
 * and status.
 * @module mcp-server/tools/definitions/search-frequencies
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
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
  caseFolded,
  cursorSchema,
  frequencySchema,
  frnSchema,
  licenseeSchema,
  liveStatusSchema,
  marketCodeSchema,
  radioServiceSchema,
  stateSchema,
  unitSchema,
} from '@/mcp-server/tools/input-schemas.js';
import { PAL_BAND_MHZ } from '@/services/uls/codes.js';
import { resolveBand } from '@/services/uls/normalize.js';
import {
  getUlsIndexService,
  OVERLAP_EPSILON_MHZ,
  radioServiceLabel,
} from '@/services/uls/uls-index-service.js';

const KINDS = ['site', 'market', 'both'] as const;

const AssignmentSchema = z
  .object({
    kind: z
      .enum(['site', 'market'])
      .describe(
        'site: a frequency at a transmitter site; market: a spectrum block across a market area.',
      ),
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
    frequencyMhz: z
      .number()
      .describe('Assigned frequency (site) or block lower edge (market), MHz.'),
    upperMhz: z
      .number()
      .optional()
      .describe('Upper edge of a ranged site assignment or of a market block, MHz.'),
    bandwidthMhz: z
      .number()
      .optional()
      .describe(
        'Widest necessary bandwidth parsed from the emission designators, MHz (site rows); a designator 20% of the assigned frequency or wider is a filing error and is left out.',
      ),
    stationClasses: z
      .array(z.string().describe('One ULS class-of-station code.'))
      .optional()
      .describe(
        'Distinct station classes filed for this frequency at the site (site rows); decode each with fcc_spectrum_list_reference, topic "station_classes", filter set to the code. Unknown filed codes remain unchanged.',
      ),
    maxErpW: z
      .number()
      .optional()
      .describe('Highest effective radiated power filed, watts (site rows).'),
    emissions: z
      .array(z.string().describe('One emission designator.'))
      .optional()
      .describe('Distinct emission designators filed for this frequency (site rows).'),
    locationNumber: z
      .number()
      .optional()
      .describe(
        "Location number within the license (site rows); pass it as location_number to fcc_spectrum_get_license to read the location's antennas and frequencies.",
      ),
    locationClassCode: z
      .string()
      .optional()
      .describe(
        'Filed FCC location class, only on a single-site assignment; absent on shared-number assignments and market rows.',
      ),
    locationClassLabel: z
      .string()
      .optional()
      .describe(
        'FCC label of the filed class, only when known on a single-site assignment. Authorization metadata does not establish actual on-air activity.',
      ),
    locationTypeCode: z
      .string()
      .optional()
      .describe(
        'ULS location type code, e.g. F (fixed), M (mobile), T (temporary fixed) (site rows at a single site; absent when not filed).',
      ),
    locationTypeLabel: z
      .string()
      .optional()
      .describe('Label of the location type code, e.g. "Mobile" (site rows at a single site).'),
    latitude: z
      .number()
      .optional()
      .describe(
        'Site latitude, decimal degrees (site rows with valid coordinates); the center of an operating area when radiusKm is filed.',
      ),
    longitude: z
      .number()
      .optional()
      .describe(
        'Site longitude, decimal degrees (site rows with valid coordinates); the center of an operating area when radiusKm is filed.',
      ),
    radiusKm: z
      .number()
      .optional()
      .describe(
        'Radius of operation around latitude/longitude, km, as filed (site rows at a single site); mobile (M) and temporary-fixed (T) areas file one, and some fixed and other sites do.',
      ),
    county: z.string().optional().describe('Site county, as filed (site rows).'),
    state: z
      .string()
      .optional()
      .describe('Site state, as filed or derived from the coordinates (site rows).'),
    stateFromCoordinates: z
      .boolean()
      .optional()
      .describe('True when state was derived from the coordinates rather than filed (site rows).'),
    sitesSharingNumber: z
      .number()
      .optional()
      .describe(
        'Sites the license files under this location number, when more than one (site rows); ULS does not say which of them uses the frequency, so the row has no coordinates, location type, radius, county, or state. fcc_spectrum_get_license lists the sites.',
      ),
    marketCode: z
      .string()
      .optional()
      .describe('Market code (market rows); pass it as market_code to search that market.'),
    marketName: z
      .string()
      .optional()
      .describe('Market name as filed, cut at 30 characters by ULS (market rows).'),
    channelBlock: z.string().optional().describe('Channel block, as filed (market rows).'),
    partitionAreaIds: z
      .array(z.number().describe('One ULS partition area ID.'))
      .optional()
      .describe(
        'ULS partition areas this block is filed under (market rows); a partitioned license files one block per area, returned here as one row.',
      ),
  })
  .describe('One site assignment or market spectrum block.');

export const searchFrequencies = tool('fcc_spectrum_search_frequencies', {
  title: 'Search FCC ULS authorizations by frequency',
  description:
    "Find FCC ULS authorizations whose occupied band overlaps a frequency or band. Site assignments (land mobile, microwave, paging, cellular sites) return one row per site and frequency with the site's state and coordinates; market-area licenses and leases (PCS, AWS, 700 MHz, 3.45 and 3.7 GHz, and other auctioned blocks) return one row per spectrum block with its market code and name; 3.5 GHz Priority Access Licenses file no frequency, so list them with fcc_spectrum_search_licenses and radio_service PL. Filter by state, radio service, licensee, FRN, market code, and live status (active by default). For transmitter sites near a coordinate, use fcc_spectrum_find_transmitters.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({
    frequency_low: frequencySchema.describe(
      "Frequency in unit, or the band's lower edge with frequency_high. Two bands must overlap beyond a shared edge. Point searches and point assignments include a ±0.5 Hz tolerance.",
    ),
    frequency_high: blankAsUnset(frequencySchema.optional()).describe(
      'Band upper edge in unit; omit to search a single frequency.',
    ),
    unit: blankAsUnset(unitSchema).describe('Unit of the frequencies: kHz, MHz (default), or GHz.'),
    kind: blankAsUnset(caseFolded(z.enum(KINDS).default('both'))).describe(
      'site: transmitter-site assignments only; market: market-area spectrum blocks only; both (default).',
    ),
    state: blankAsUnset(stateSchema.optional()).describe(
      'Two-letter USPS code or full state name. Sites match on their filed state, or the state derived from their coordinates. Market blocks match when their FCC market area reaches the state (a multi-state market matches each of its states), their market name carries the state code, or their license files a site there; nationwide and Gulf of Mexico markets match no state.',
    ),
    radio_service: blankAsUnset(radioServiceSchema.optional()).describe(
      'Two-character radio service code, e.g. "WU" (700 MHz upper band); see fcc_spectrum_list_reference topic "radio_services".',
    ),
    licensee: blankAsUnset(licenseeSchema.optional()).describe(
      'Licensee name words, with at least one letter or digit; every word must match the start of a word in the name, in any order. A word joined by - or & ("T-Mobile", "AT&T") matches its pieces side by side.',
    ),
    frn: blankAsUnset(frnSchema.optional()).describe(
      "Licensee's FCC Registration Number, up to 10 digits; spaces and hyphens are removed and it is left-padded with zeros. Individual licensees match and are returned redacted.",
    ),
    market_code: blankAsUnset(marketCodeSchema.optional()).describe(
      'Market code of the license, matched exactly, e.g. "PEA016", "CMA020", or "NW" (nationwide); market rows carry it as marketCode. Applies to site and market rows alike, since cellular (CMA) licenses file sites rather than blocks. Case, spaces, and hyphens are ignored, and the digits are left-padded with zeros ("pea16" reads as PEA016).',
    ),
    status: blankAsUnset(liveStatusSchema).describe(
      'A active (default), L pending legal, X term pending, or "any" for all three. Other statuses keep no frequency records.',
    ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(50)
      .describe(
        'Positive integer rows per page; values above 200 are clamped to 200 with a notice.',
      ),
    cursor: cursorSchema.describe(
      'nextCursor from the previous page of the same search; omit for the first page.',
    ),
  }),
  output: z.object({
    assignments: z
      .array(AssignmentSchema)
      .describe('Matching site assignments and market blocks, frequency ascending.'),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Pass as cursor with the same inputs for the next page; absent on the last page. A page over a dense band can hold fewer rows than limit and still carry one.',
      ),
  }),
  enrichment: {
    dataAsOf: z.string().describe('Creation time of the newest applied ULS file (ISO 8601).'),
    totalCount: z
      .number()
      .describe(
        'Rows matching the filters, across every page; at least this many when totalIsLowerBound is true.',
      ),
    totalIsLowerBound: z
      .boolean()
      .optional()
      .describe(
        'True when a dense band was counted only in part, so totalCount is a lower bound; absent when the count is exact.',
      ),
    truncated: z.boolean().describe('True when more rows follow this page.'),
    shown: z.number().describe('Rows on this page.'),
    cap: z.number().describe('The page limit applied.'),
    appliedFilters: z
      .object({
        frequency_low_mhz: z.number().describe('Band lower edge, converted to MHz.'),
        frequency_high_mhz: z
          .number()
          .describe(
            'Band upper edge, converted to MHz (equal to the lower edge for one frequency).',
          ),
        kind: z.string().describe('Kinds searched.'),
        state: z.string().optional().describe('Normalized state filter.'),
        radio_service: z.string().optional().describe('Radio service code filter.'),
        licensee: z.string().optional().describe('Licensee name words searched.'),
        frn: z.string().optional().describe('Normalized FRN filter.'),
        market_code: z.string().optional().describe('Normalized market code filter.'),
        status: z.string().describe('Status filter, default included.'),
      })
      .describe('Filters as the server applied them, normalized values and defaults included.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Why nothing matched, what the state and redaction rules skipped, or how to page further.',
      ),
  },
  enrichmentTrailer: {
    appliedFilters: { render: renderAppliedFilters },
    totalIsLowerBound: { label: 'Total is a lower bound' },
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
      when: 'frequency_high is below frequency_low, or the band exceeds 300 GHz.',
      recovery:
        'Keep frequency_high at or above frequency_low in the same unit and both at or below 300 GHz; omit frequency_high to match one frequency.',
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
      when: 'The cursor does not decode, belongs to an earlier index generation, or was minted for a search with another band or filter.',
      severity: 'notice',
      recovery:
        'Call fcc_spectrum_search_frequencies again with the same inputs and no cursor to start from the first page.',
    },
  ],

  async handler(input, ctx) {
    const limit = Math.min(input.limit, 200);
    const index = getUlsIndexService();
    const dataAsOf = await index.dataAsOf();
    if (dataAsOf === undefined) throw ctx.fail('index_not_ready');

    const band = resolveBand(input.frequency_low, input.frequency_high, input.unit);
    if (!band?.ok) {
      throw ctx.fail(
        'invalid_frequency_range',
        band?.reason === 'high_below_low'
          ? `frequency_high (${input.frequency_high} ${input.unit}) is below frequency_low (${input.frequency_low} ${input.unit}).`
          : 'The band reaches above 300 GHz (300000 MHz), the top of the radio spectrum ULS licenses.',
      );
    }
    const appliedFilters = {
      frequency_low_mhz: band.lowMhz,
      frequency_high_mhz: band.highMhz,
      kind: input.kind,
      ...(input.state && { state: input.state }),
      ...(input.radio_service && { radio_service: input.radio_service }),
      ...(input.licensee && { licensee: input.licensee }),
      ...(input.frn && { frn: input.frn }),
      ...(input.market_code && { market_code: input.market_code }),
      status: input.status,
    };
    ctx.enrich({ dataAsOf, truncated: false, shown: 0, cap: limit, appliedFilters });
    ctx.enrich.total(0);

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

    const page = await index.searchFrequencies({
      band: { lowMhz: band.lowMhz, highMhz: band.highMhz },
      kind: input.kind,
      state: input.state,
      radioService: input.radio_service,
      licensee: input.licensee,
      frn: input.frn,
      marketCode: input.market_code,
      status: input.status,
      limit,
      cursor: input.cursor,
    });
    if (!page.ok) throw ctx.fail('invalid_cursor');

    const lowerBound = page.totalIsLowerBound === true;
    ctx.enrich.total(page.total);
    ctx.enrich({ shown: page.rows.length, ...(lowerBound && { totalIsLowerBound: true }) });
    ctx.log.info('Frequency search', { total: page.total, lowerBound, shown: page.rows.length });

    const fragments: string[] = [];
    if (input.limit > limit) fragments.push(`limit ${input.limit} was clamped to ${limit}.`);
    if (page.total === 0 && !lowerBound) {
      if (input.status === 'A') {
        fragments.push(
          'Only active records were searched; pass status "any" to include pending-legal and term-pending ones.',
        );
      }
      const widen = orList([
        input.state && 'drop state',
        input.radio_service && 'drop radio_service',
        input.licensee && 'drop licensee',
        input.market_code && 'drop market_code',
        input.frn && 'drop frn',
        'widen the band',
        input.kind !== 'both' && 'pass kind "both"',
      ]);
      fragments.push(
        `No authorization overlaps ${bandText(band.lowMhz, band.highMhz)}${input.state ? ` in ${input.state}` : ''} under these filters; ${widen}.`,
      );
      if (input.market_code) {
        fragments.push(
          'market_code matches a market code exactly; codes come from the marketCode field of fcc_spectrum_search_licenses and fcc_spectrum_search_frequencies results.',
        );
      }
    }
    if (input.state && input.kind !== 'site') {
      fragments.push(
        'State filtering on market licenses matches a block whose FCC market area reaches the state, whose market name carries the state code, or whose license files a site there; it skips nationwide and Gulf of Mexico markets, and Tribal land (TL) and MVDDS (MVD) markets with no state code in the name.',
      );
      if (!input.market_code) {
        fragments.push(
          'To search one market, including one this rule skips, pass its code as market_code without state.',
        );
      }
    }
    if (input.licensee && index.redactIndividuals) {
      fragments.push(
        'Individual licensees are excluded from name search while redaction is on; search without licensee to see them.',
      );
    }
    const overlapsPal =
      band.lowMhz === band.highMhz
        ? band.lowMhz - OVERLAP_EPSILON_MHZ <= PAL_BAND_MHZ.high &&
          band.highMhz + OVERLAP_EPSILON_MHZ >= PAL_BAND_MHZ.low
        : band.lowMhz < PAL_BAND_MHZ.high && band.highMhz > PAL_BAND_MHZ.low;
    if (
      overlapsPal &&
      input.kind !== 'site' &&
      (!input.radio_service || input.radio_service === 'PL')
    ) {
      fragments.push(
        `ULS files Priority Access Licenses (radio service PL, ${PAL_BAND_MHZ.low}–${PAL_BAND_MHZ.high} MHz) as a 10 MHz channel width with no frequency, so frequency search does not match them; list them with fcc_spectrum_search_licenses and radio_service "PL".`,
      );
    }
    if (page.nextCursor) {
      if (page.rows.length < limit) {
        fragments.push(
          'The scan stopped partway through the band to keep the call short; pass nextCursor as cursor with the same inputs to continue it.',
        );
        if (lowerBound && page.total > 0) fragments.push(`At least ${page.total} rows match.`);
      } else {
        fragments.push(
          `Showing ${page.rows.length} of ${lowerBound ? 'at least ' : ''}${page.total} rows; pass nextCursor as cursor with the same inputs for the next page.`,
        );
      }
      ctx.enrich.truncated({
        shown: page.rows.length,
        cap: limit,
        guidance: fragments.join(' '),
      });
    } else {
      if (lowerBound) {
        fragments.push(
          `This is the last page${page.total > 0 ? `; at least ${page.total} rows match across every page` : ''}.`,
        );
      }
      if (fragments.length) ctx.enrich.notice(fragments.join(' '));
    }

    return { assignments: page.rows, ...(page.nextCursor && { nextCursor: page.nextCursor }) };
  },

  format: (result) => {
    const lines: string[] = [
      `## Frequency authorizations (${result.assignments.length} on this page)`,
    ];
    for (const row of result.assignments) {
      lines.push(
        '',
        `### ${bandText(row.frequencyMhz, row.upperMhz)} · ${row.kind} · ${callsignText(row.callsign)} · USI ${row.usi}`,
        `- **Licensee:** ${licenseeText(row.licenseeName, row.licenseeRedacted)} · **Redacted:** ${yesNo(row.licenseeRedacted)} · **Lease:** ${yesNo(row.isLease)}`,
        `- **Status:** ${row.licenseStatus} · **Service:** ${row.radioServiceCode} (${inline(row.radioServiceLabel)})`,
      );
      if (row.locationClassCode)
        lines.push(
          `- **Location class:** ${inline(row.locationClassCode)}${row.locationClassLabel ? ` (${row.locationClassLabel})` : ''}`,
        );
      if (
        row.locationNumber !== undefined ||
        row.latitude !== undefined ||
        row.county ||
        row.state
      ) {
        const place = [row.county && inline(row.county), row.state].filter(Boolean).join(', ');
        lines.push(
          `- **Site:** location ${row.locationNumber ?? '—'}${row.locationTypeCode ? ` · type ${row.locationTypeCode}${row.locationTypeLabel ? ` (${row.locationTypeLabel})` : ''}` : ''}${row.latitude !== undefined && row.longitude !== undefined ? ` · ${row.latitude}, ${row.longitude}` : ''}${row.radiusKm !== undefined ? ` · radius of operation ${row.radiusKm} km` : ''}${place ? ` · ${place}` : ''}${stateSourceText(row.stateFromCoordinates)}${row.sitesSharingNumber !== undefined ? ` · ${row.sitesSharingNumber} sites share this location number; ULS does not say which uses this frequency` : ''}`,
        );
      }
      const technical = [
        row.bandwidthMhz !== undefined && `**Bandwidth:** ${row.bandwidthMhz} MHz`,
        row.stationClasses?.length && `**Station classes:** ${cell(row.stationClasses.join(', '))}`,
        row.maxErpW !== undefined && `**Max ERP:** ${row.maxErpW} W`,
        row.emissions?.length && `**Emissions:** ${cell(row.emissions.join(', '))}`,
      ].filter(Boolean);
      if (technical.length) lines.push(`- ${technical.join(' · ')}`);
      if (row.marketCode || row.marketName || row.channelBlock) {
        lines.push(
          `- **Market:** ${[row.marketCode, row.marketName && inline(row.marketName)].filter(Boolean).join(' — ')}${row.channelBlock ? ` · **Block:** ${inline(row.channelBlock)}` : ''}${row.partitionAreaIds?.length ? ` · **Partition areas:** ${row.partitionAreaIds.join(', ')}` : ''}`,
        );
      }
    }
    if (result.assignments.length === 0) {
      lines.push(
        '',
        result.nextCursor
          ? 'No rows on this page; nextCursor continues the scan.'
          : 'No authorizations matched.',
      );
    }
    if (result.nextCursor) lines.push('', `**nextCursor:** ${result.nextCursor}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
