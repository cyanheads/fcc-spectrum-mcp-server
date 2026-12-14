/**
 * @fileoverview Tests for `fcc_spectrum_search_licenses` over the fixture index: the cold
 * and dangling-pointer index, every declared error reason on both surfaces, input
 * normalization and blank optional inputs, truncation disclosure and cursor paging, the
 * zero-hit and redaction notices, the required enrichment on the zero-result and under-cap
 * pages, and `format()` parity with registry text carrying CR/LF and `|`.
 * @module tests/tools/search-licenses.tool.test
 */

import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { searchLicenses } from '@/mcp-server/tools/definitions/search-licenses.tool.js';
import { LICENSE_STATUSES } from '@/services/uls/codes.js';
import { createUlsStore, writePointer } from '@/services/uls/schema.js';
import {
  type ContractResult,
  contractText,
  errorOf,
  expectCarries,
  expectDeclaredError,
  FIXTURE_GENERATION_ID,
  forgeCursor,
  formattedText,
  type PageEnrichment,
  releaseIndex,
  renderedText,
  successOf,
  useIndex,
} from '../fixtures/tool-harness.js';
import {
  carrierNamesWeekly,
  LEASE_PARTIES_WEEKLY,
  LICENSE_DATES_WEEKLY,
  MARKET_CODES_WEEKLY,
} from '../fixtures/uls-fixtures.js';
import {
  buildFixtureIndex,
  type FixtureIndex,
  makeTempMirror,
  type TempMirror,
} from '../fixtures/uls-index.js';

type Output = Awaited<ReturnType<typeof searchLicenses.handler>>;
type License = Output['licenses'][number];
type Page = Output & PageEnrichment;

const DATA_AS_OF = '2026-09-27T13:44:10Z';

/** Every CD (paging) record in callsign-then-USI order, status any. */
const PAGING_ORDER = ['1001', '1005', '1002', '1003', '1006', '1007', '1009'];

const ACTIVE_ONLY =
  'Only active records were searched; pass status "any" to include expired, cancelled, and terminated licenses.';
const NAME_SEARCH_EXCLUDES_INDIVIDUALS =
  'Individual licensees are excluded from name search while redaction is on; search by callsign or frn instead.';

const run = (input: Record<string, unknown>) => runToolContract(searchLicenses, input as never);

const page = (result: ContractResult) => successOf<Page>(result);
const usis = (licenses: readonly License[]) => licenses.map((license) => license.usi);

describe('cold index', () => {
  let cold: TempMirror;
  beforeAll(async () => {
    cold = await makeTempMirror('search-licenses-cold');
  });
  afterAll(async () => {
    await releaseIndex();
    await cold.remove();
  });

  it.each([
    ['a callsign search', { callsign: 'KZZ901' }],
    ['a search with no criteria', { status: 'any' }],
  ])('fails %s with index_not_ready before any other check', async (_label, input) => {
    await useIndex(cold.mirrorDir);
    const error = expectDeclaredError(searchLicenses, await run(input), 'index_not_ready');
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.retryable).toBe(false);
    expect(contractText(await run(input))).toContain('not retryable');
  });

  it('fails with index_not_ready when current.json names a missing generation', async () => {
    const dangling = await makeTempMirror('search-licenses-dangling');
    try {
      await writePointer(dangling.mirrorDir, {
        file: 'fcc-uls-20990101T000000Z.db',
        publishedAt: '2026-09-29T20:00:00Z',
      });
      await useIndex(dangling.mirrorDir);
      expectDeclaredError(searchLicenses, await run({ callsign: 'KZZ901' }), 'index_not_ready');
    } finally {
      await releaseIndex();
      await dangling.remove();
    }
  });
});

describe('warm index', () => {
  let fixture: FixtureIndex;
  beforeAll(async () => {
    fixture = await buildFixtureIndex();
  });
  beforeEach(async () => {
    await useIndex(fixture.mirrorDir);
  });
  afterAll(async () => {
    await releaseIndex();
    await fixture.dispose();
  });

  describe('declared errors', () => {
    it.each([
      ['only status and limit', { status: 'any', limit: 5 }],
      [
        'every criterion blank',
        {
          callsign: '',
          licensee: '   ',
          frn: ' ',
          lessor_frn: ' ',
          market_code: ' ',
          radio_service: '',
          state: '',
          status: '',
        },
      ],
    ])('fails no_criteria with %s', async (_label, input) => {
      const error = expectDeclaredError(searchLicenses, await run(input), 'no_criteria');
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    });

    it('names market_code among the criteria no_criteria asks for', async () => {
      const error = expectDeclaredError(
        searchLicenses,
        await run({ status: 'any' }),
        'no_criteria',
      );
      expect(error.data?.recovery?.hint).toContain('market_code');
      expect(error.data?.recovery?.hint).toContain('lessor_frn');
    });

    it('fails unknown_radio_service for a code neither the table nor the index holds', async () => {
      const error = expectDeclaredError(
        searchLicenses,
        await run({ radio_service: ' q9 ' }),
        'unknown_radio_service',
      );
      expect(error.message).toBe('"Q9" is not a ULS radio service code.');
      expect(error.data?.radioService).toBe('Q9');
    });

    it('fails service_not_indexed for a known code no indexed group carries', async () => {
      const error = expectDeclaredError(
        searchLicenses,
        await run({ radio_service: 'CL' }),
        'service_not_indexed',
      );
      expect(error.message).toBe(
        'Radio service CL (Cellular) is not in any service group this deployment indexes (paging, mdsitfs, amat).',
      );
      expect(error.data?.radioService).toBe('CL');
    });

    it.each([
      ['a cursor that does not decode', 'garbage'],
      ['a cursor from another generation', forgeCursor('20990101T000000Z', 'c', 'KZZ901', 1001)],
      ['a find_transmitters cursor', forgeCursor(FIXTURE_GENERATION_ID, 't', 0, 1001, 1, 1)],
      [
        'a name-search cursor on a callsign search',
        forgeCursor(FIXTURE_GENERATION_ID, 'r', -1, 1001),
      ],
    ])('fails invalid_cursor for %s', async (_label, cursor) => {
      expectDeclaredError(
        searchLicenses,
        await run({ radio_service: 'CD', cursor }),
        'invalid_cursor',
      );
    });

    it('logs invalid_cursor at notice, as a caller-input rejection rather than a fault', () => {
      expect(
        searchLicenses.errors?.find((entry) => entry.reason === 'invalid_cursor')?.severity,
      ).toBe('notice');
    });

    it.each([
      ['limit 0', { callsign: 'KZZ901', limit: 0 }],
      ['a prefix-portable callsign', { callsign: 'VE3/N0CALL' }],
      ['a prefix-portable callsign with a 4-character base', { callsign: 'KL7/AZ0Z' }],
      ['an 11-digit FRN', { frn: '12345678901' }],
      ['an unknown state name', { state: 'Atlantis' }],
      ['an unknown status', { callsign: 'KZZ901', status: 'Q' }],
      ['a three-character service code', { radio_service: 'ABC' }],
      ['a 201-character licensee', { licensee: 'x'.repeat(201) }],
      ['a licensee with no letter or digit', { licensee: ' !!! ' }],
      ['a punctuation-only licensee with a bad cursor', { licensee: '&-.', cursor: 'bad' }],
      ['a cursor with spaces', { callsign: 'KZZ901', cursor: 'has space' }],
      ['a status word that names two statuses', { callsign: 'KZZ901', status: 'pending' }],
    ])('rejects %s with InvalidParams', async (_label, input) => {
      const error = errorOf(await run(input));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
    });

    it('names the rule when licensee has nothing searchable', () => {
      const parsed = searchLicenses.input.safeParse({ licensee: '!!!' });
      expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
        'licensee needs at least one letter or digit; punctuation alone has nothing to search.',
      ]);
    });
  });

  describe('inputs', () => {
    it('echoes normalized callsign and status in appliedFilters', async () => {
      const result = page(await run({ callsign: ' kzz901/4 ', status: 'ANY' }));
      expect(result.appliedFilters).toEqual({ callsign: 'KZZ901', status: 'any' });
      expect(usis(result.licenses)).toEqual(['1001', '1005']);
    });

    it('reads a spelled-out status as its code', async () => {
      const result = page(await run({ callsign: 'KZZ901', status: ' Expired ' }));
      expect(result.appliedFilters).toEqual({ callsign: 'KZZ901', status: 'E' });
      expect(usis(result.licenses)).toEqual(['1005']);
    });

    it('describes each status code with the label it renders', () => {
      const described = searchLicenses.input.shape.status.description;
      for (const [code, label] of Object.entries(LICENSE_STATUSES)) {
        expect(described).toContain(`${code} ${label.toLowerCase().replace(/ status$/, '')}`);
      }
      expect(
        searchLicenses.output.shape.licenses.element.shape.licenseStatus.description,
      ).toContain('C canceled');
    });

    it('echoes a padded FRN, a state name as its code, and the default status', async () => {
      const result = page(await run({ frn: '123-4567', state: 'washington' }));
      expect(result.appliedFilters).toEqual({ frn: '0001234567', status: 'A', state: 'WA' });
      expect(usis(result.licenses)).toEqual(['1001']);
    });

    it('reads blank optional inputs as unset', async () => {
      const input = {
        callsign: 'KZZ901',
        licensee: '',
        frn: '  ',
        radio_service: '',
        state: ' ',
        status: '',
        cursor: '',
      };
      const parsed = searchLicenses.input.parse(input);
      expect(parsed).toMatchObject({ callsign: 'KZZ901', status: 'A', limit: 25 });
      for (const key of ['licensee', 'frn', 'radio_service', 'state', 'cursor'] as const) {
        expect(parsed[key]).toBeUndefined();
      }
      const result = page(await run(input));
      expect(result.appliedFilters).toEqual({ callsign: 'KZZ901', status: 'A' });
      expect(usis(result.licenses)).toEqual(['1001']);
      expect(result.notice).toBeUndefined();
    });

    it('accepts an index-observed code the FCC table lacks', async () => {
      const result = page(await run({ radio_service: 'zq' }));
      expect(result.appliedFilters).toEqual({ radio_service: 'ZQ', status: 'A' });
      expect(result.licenses).toEqual([
        expect.objectContaining({ usi: '1008', radioServiceCode: 'ZQ', radioServiceLabel: 'ZQ' }),
      ]);
    });
  });

  describe('paging', () => {
    it('finds leases by normalized lessor FRN alone, keeping lessee identities', async () => {
      const result = await run({ lessor_frn: ' 333-4444 ' });
      const data = page(result);
      expect(data.appliedFilters).toEqual({ lessor_frn: '0003334444', status: 'A' });
      expect(data.totalCount).toBe(2);
      expect(usis(data.licenses)).toEqual(['2002', '2004']);
      expect(data.licenses[0]).toMatchObject({
        frn: '0004445555',
        licenseeName: 'Leaseholder Wireless LLC',
        leasedFrom: [{ usi: '2001', callsign: 'KZZ801', frn: '0003334444' }],
      });
      expect(data.notice).toContain('parent');
      expect(contractText(result)).toContain('lessor_frn="0003334444"');
      expectCarries(contractText(result), data);
    });

    it('keeps the callsign and ranked cursors for searches without a lessor', async () => {
      const ordered = page(await run({ radio_service: 'CD', status: 'any', limit: 3 }));
      expect(ordered.nextCursor).toBe(
        forgeCursor(FIXTURE_GENERATION_ID, 'c', 'rJ8OkVw1nmcq7FYTpddz7w', 'KZZ902', 1002),
      );
      const ranked = page(await run({ licensee: 'paging', status: 'any', limit: 2 }));
      expect(ranked.nextCursor).toBe(
        forgeCursor(
          `${FIXTURE_GENERATION_ID}+0.`,
          'r',
          'VU0SC9NfTzeBpc8dQor69Q',
          -1.2455478391807664,
          1005,
        ),
      );
      const lease = page(await run({ callsign: 'L000000001' }));
      expect(lease.licenses).toMatchObject([{ usi: '2002', isLease: true }]);
      expect(lease.licenses[0]).not.toHaveProperty('leasedFrom');
    });

    it.each([101, 1000000])(
      'clamps requested limit %i and composes empty-result guidance',
      async (requested) => {
        for (const input of [{ radio_service: 'CD', status: 'any' }, { callsign: 'ZZZZZZ' }]) {
          const baseline = page(await run({ ...input, limit: 100 }));
          const result = await run({ ...input, limit: requested });
          const actual = page(result);
          const { notice: _baselineNotice, ...expected } = baseline;
          const { notice: _actualNotice, ...bounded } = actual;
          expect(bounded).toEqual(expected);
          expect(actual.notice).toContain(`limit ${requested} was clamped to 100`);
          expect(contractText(result)).toContain(`limit ${requested} was clamped to 100`);
          if (baseline.notice) expect(actual.notice).toContain(baseline.notice);
        }
      },
    );
    it('discloses truncation and follows the cursor to the last page', async () => {
      const first = await run({ radio_service: 'CD', status: 'any', limit: 3 });
      const one = page(first);
      expect(one).toMatchObject({ totalCount: 7, truncated: true, shown: 3, cap: 3 });
      const notice =
        'Showing 3 of 7 records; pass nextCursor as cursor with the same filters for the next page.';
      expect(one.notice).toBe(notice);
      expect(one.nextCursor).toEqual(expect.any(String));
      const rendered = contractText(first);
      expect(rendered).toContain(`**nextCursor:** ${one.nextCursor}`);
      expect(rendered).toContain(`> ${notice}`);
      expect(rendered).toContain('**truncated:** true');

      const two = page(
        await run({ radio_service: 'CD', status: 'any', limit: 3, cursor: one.nextCursor }),
      );
      expect(two).toMatchObject({ totalCount: 7, truncated: true, shown: 3 });
      const three = page(
        await run({ radio_service: 'CD', status: 'any', limit: 3, cursor: two.nextCursor }),
      );
      expect(three).toMatchObject({ totalCount: 7, truncated: false, shown: 1, cap: 3 });
      expect(three.nextCursor).toBeUndefined();
      expect(three.notice).toBeUndefined();
      expect([...usis(one.licenses), ...usis(two.licenses), ...usis(three.licenses)]).toEqual(
        PAGING_ORDER,
      );
    });

    it('pages a name search in rank order without repeats, keeping the redaction notice', async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const result = page(
          await run({ licensee: 'paging', status: 'any', limit: 2, ...(cursor && { cursor }) }),
        );
        pages++;
        expect(result.totalCount).toBe(4);
        expect(result.notice?.startsWith(NAME_SEARCH_EXCLUDES_INDIVIDUALS)).toBe(true);
        seen.push(...usis(result.licenses));
        cursor = result.nextCursor;
      } while (cursor);
      expect(pages).toBe(2);
      expect(seen).toHaveLength(4);
      expect(new Set(seen)).toEqual(new Set(['1001', '1005', '1006', '1007']));
    });
  });

  describe('cursors and search inputs', () => {
    /** The page the first page of `input` continues to under `next`. */
    const continued = async (
      input: Record<string, unknown>,
      next: Record<string, unknown>,
    ): Promise<Page> => {
      const first = page(await run(input));
      expect(first.nextCursor).toEqual(expect.any(String));
      return page(await run({ ...next, cursor: first.nextCursor }));
    };

    it.each<[string, Record<string, unknown>, Record<string, unknown>, string[]]>([
      [
        'a state name for its code and the default status passed',
        { state: 'WA', limit: 1 },
        { state: 'Washington', status: 'active', limit: 1 },
        ['1003'],
      ],
      [
        'an unpadded FRN for the padded one',
        { frn: '0001234567', status: 'any', limit: 1 },
        { frn: '123-4567', status: 'ANY', limit: 1 },
        ['1005'],
      ],
      [
        'a callsign in another case with a portable suffix',
        { callsign: 'KZZ901', status: 'any', limit: 1 },
        { callsign: 'kzz901/4', status: 'any', limit: 1 },
        ['1005'],
      ],
      [
        'another limit',
        { radio_service: 'CD', status: 'any', limit: 3 },
        { radio_service: 'CD', status: 'any', limit: 4 },
        PAGING_ORDER.slice(3),
      ],
    ])('continues a search given %s', async (_label, input, equivalent, expected) => {
      expect(usis((await continued(input, equivalent)).licenses)).toEqual(expected);
    });

    it('continues a name search given other case and spacing', async () => {
      const named = { licensee: 'paging', status: 'any', limit: 2 };
      const expected = await continued(named, named);
      const actual = await continued(named, { ...named, licensee: '  PAGING ' });
      expect(actual.licenses).toHaveLength(2);
      expect(usis(actual.licenses)).toEqual(usis(expected.licenses));
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      [
        'another status',
        { radio_service: 'CD', status: 'any', limit: 3 },
        { radio_service: 'CD', status: 'A', limit: 3 },
      ],
      [
        'other name words',
        { licensee: 'paging', status: 'any', limit: 2 },
        { licensee: 'example', status: 'any', limit: 2 },
      ],
    ])(
      'fails invalid_cursor on both surfaces for a cursor carried to %s',
      async (_label, input, other) => {
        const first = page(await run(input));
        expectDeclaredError(
          searchLicenses,
          await run({ ...other, cursor: first.nextCursor }),
          'invalid_cursor',
        );
      },
    );

    it('names the input mismatch in the invalid_cursor contract and keeps its recovery', () => {
      expect(searchLicenses.errors?.find((entry) => entry.reason === 'invalid_cursor')).toEqual({
        reason: 'invalid_cursor',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The cursor does not decode, belongs to an earlier index generation, was minted for a search with other filters, or is from a licensee search the daily refresh has since changed.',
        severity: 'notice',
        recovery:
          'Call fcc_spectrum_search_licenses again with the same filters and no cursor to start from the first page.',
      });
    });
  });

  describe('notices', () => {
    it('explains a zero-hit callsign search under the default status', async () => {
      const result = page(await run({ callsign: 'KZZ000' }));
      expect(result.notice).toBe(
        `${ACTIVE_ONLY} No record matching these filters carries callsign KZZ000 in the indexed service groups; call fcc_spectrum_get_license with this callsign, which reads every status and takes no other filter, or fcc_spectrum_list_reference with topic "coverage" to confirm the service group is loaded.`,
      );
    });

    it('names a non-default status and the FRN on a zero-hit FRN search', async () => {
      const result = page(await run({ frn: '9999999', status: 'e' }));
      expect(result.appliedFilters).toEqual({ frn: '0009999999', status: 'E' });
      expect(result.notice).toBe(
        'Only status E records were searched; pass status "any" to search every status. No record matching these filters carries FRN 0009999999; some licensees file no FRN, so also search by licensee name.',
      );
    });

    it('points a zero-hit state search at the site-location tools, with no status fragment under "any"', async () => {
      const result = page(await run({ state: 'TX', status: 'any' }));
      expect(result.notice).toBe(
        "state matches the licensee's mailing address; call fcc_spectrum_search_frequencies or fcc_spectrum_find_transmitters to search by site location.",
      );
    });

    it('says individuals are excluded when a redacted name search finds nothing', async () => {
      const result = page(await run({ licensee: 'pat', status: 'any' }));
      expect(result.totalCount).toBe(0);
      expect(result.notice).toBe(
        `${NAME_SEARCH_EXCLUDES_INDIVIDUALS} Name matching requires every word; drop a word or search by frn.`,
      );
    });

    it('keeps only the redaction fragment when a redacted name search has hits', async () => {
      const result = page(await run({ licensee: 'sample', status: 'any' }));
      expect(new Set(usis(result.licenses))).toEqual(new Set(['2001', '3002']));
      expect(result.notice).toBe(NAME_SEARCH_EXCLUDES_INDIVIDUALS);
    });

    it('finds the individual by name, with no notice, once redaction is off', async () => {
      await useIndex(fixture.mirrorDir, { redactIndividuals: false });
      const result = page(await run({ licensee: 'pat', status: 'any' }));
      expect(result.licenses).toEqual([
        expect.objectContaining({ usi: '1003', licenseeName: 'Pat Q Example' }),
      ]);
      expect(result.notice).toBeUndefined();
    });
  });

  describe('redaction', () => {
    it("withholds an individual's name and city on a callsign lookup", async () => {
      const result = await run({ callsign: 'KZZ903' });
      const [license] = page(result).licenses;
      expect(license).toMatchObject({
        usi: '1003',
        licenseeName: null,
        licenseeRedacted: true,
        applicantType: 'I',
        licenseeState: 'WA',
      });
      expect(license).not.toHaveProperty('licenseeCity');
      const rendered = contractText(result);
      expect(rendered.split('\n')).toContain(
        '- **Licensee:** Redacted (individual licensee) · **Redacted:** yes · **FRN:** 0005550001 · **Applicant type:** I',
      );
      expect(rendered).not.toContain('(redacted)');
      expect(rendered).not.toContain('Pat Q Example');
      expect(rendered).not.toContain('SPOKANE');
    });

    it('shows the name and city with redaction off', async () => {
      await useIndex(fixture.mirrorDir, { redactIndividuals: false });
      const result = await run({ callsign: 'KZZ903' });
      expect(page(result).licenses[0]).toMatchObject({
        licenseeName: 'Pat Q Example',
        licenseeRedacted: false,
        licenseeCity: 'SPOKANE',
      });
      expect(contractText(result)).toContain('- **Licensee address:** SPOKANE, WA');
    });
  });

  describe('enrichment contract (runToolContract)', () => {
    it('carries every required field and the notice on the zero-result page', async () => {
      const result = await run({ callsign: 'KZZ000' });
      const structured = page(result);
      expect(structured).toMatchObject({
        licenses: [],
        dataAsOf: DATA_AS_OF,
        totalCount: 0,
        truncated: false,
        shown: 0,
        cap: 25,
        appliedFilters: { callsign: 'KZZ000', status: 'A' },
      });
      expect(structured.nextCursor).toBeUndefined();
      const rendered = contractText(result);
      expect(rendered).toContain('No records matched.');
      expect(rendered).toContain(`**dataAsOf:** \`${DATA_AS_OF}\``);
      expect(rendered).toContain('**Applied filters:** callsign="KZZ000" · status="A"');
      expect(rendered).toContain('**0 total**');
      expect(rendered).toContain(`> ${structured.notice}`);
    });

    it('carries every record field on an under-cap page, with no notice or cursor', async () => {
      const result = await run({ callsign: 'KZZ901', status: 'any' });
      const structured = page(result);
      expect(structured).toMatchObject({
        dataAsOf: DATA_AS_OF,
        totalCount: 2,
        truncated: false,
        shown: 2,
        cap: 25,
        appliedFilters: { callsign: 'KZZ901', status: 'any' },
      });
      expect(structured.notice).toBeUndefined();
      expect(structured.nextCursor).toBeUndefined();
      const rendered = contractText(result);
      expectCarries(rendered, structured.licenses);
      expect(rendered).toContain('**Lease:** no');
      expect(rendered).toContain('**2 total**');
      expect(rendered).not.toContain('nextCursor');
    });

    it('labels a lease and a record filed without a callsign', async () => {
      const result = await run({ state: 'ND', status: 'any' });
      const structured = page(result);
      const rendered = contractText(result);
      expectCarries(rendered, structured.licenses);
      expect(structured.licenses.find((license) => license.usi === '2007')).not.toHaveProperty(
        'callsign',
      );
      expect(rendered).toContain('### (no callsign) · USI 2007');
      expect(structured.licenses.find((license) => license.usi === '2004')?.isLease).toBe(true);
      expect(rendered).toContain('### L000000002 · USI 2004');
      expect(rendered).toMatch(/### L000000002 · USI 2004\n[^\n]*\n[^\n]*\*\*Lease:\*\* yes/);
    });
  });

  describe('format()', () => {
    it('keeps a CR in a fixture licensee name verbatim in structuredContent and off the line', async () => {
      const result = await run({ callsign: 'KZZ907', status: 'any' });
      expect(page(result).licenses[0]?.licenseeName).toBe('Carriage\rReturn Paging');
      const rendered = contractText(result);
      expect(rendered).toContain(
        '- **Licensee:** Carriage Return Paging · **Redacted:** no · **FRN:** 0002223333',
      );
      expect(rendered).not.toContain('\r');
    });

    it('flattens CR/LF in every registry text slot and keeps a pipe on its line', () => {
      const license: License = {
        usi: '77',
        callsign: 'KZZ077',
        isLease: false,
        licenseStatus: 'A',
        statusLabel: 'Active',
        radioServiceCode: 'CD',
        radioServiceLabel: 'Paging\r\nand Radiotelephone',
        serviceGroup: 'paging',
        licenseeName: 'Acme\r\nRadio | Relay\nCo',
        licenseeRedacted: false,
        licenseeCity: 'NEW\rYORK',
        licenseeState: 'NY',
        locationCount: 1,
        frequencyCount: 2,
        marketCode: 'BTA001',
        marketName: 'Fargo\r\nMoorhead, ND-MN',
      };
      const rendered = formattedText(searchLicenses.format?.({ licenses: [license] }));
      expect(rendered).not.toMatch(/\r/);
      const lines = rendered.split('\n');
      expect(renderedText(rendered)).toContain('Licensee: Acme Radio | Relay Co · Redacted: no');
      expect(lines).toContain(
        '- **Status:** A (Active) · **Service:** CD (Paging and Radiotelephone) · **Group:** paging · **Lease:** no',
      );
      expect(lines).toContain('- **Licensee address:** NEW YORK, NY');
      expect(lines).toContain('- **Market:** BTA001 — Fargo Moorhead, ND-MN');
      expect(
        rendered.startsWith('## FCC ULS licenses (1 on this page)\n\n### KZZ077 · USI 77\n'),
      ).toBe(true);
    });

    it('distinguishes a licensee ULS never filed from a redacted one', () => {
      const base: License = {
        usi: '78',
        isLease: true,
        licenseStatus: 'A',
        statusLabel: 'Active',
        radioServiceCode: 'BR',
        radioServiceLabel: 'Broadband Radio Service',
        serviceGroup: 'mdsitfs',
        licenseeName: null,
        licenseeRedacted: false,
        locationCount: 0,
        frequencyCount: 0,
      };
      const rendered = formattedText(
        searchLicenses.format?.({
          licenses: [base, { ...base, usi: '79', licenseeRedacted: true }],
          nextCursor: 'abc_DEF-1',
        }),
      );
      expect(rendered).toContain(
        '### (no callsign) · USI 78\n- **Licensee:** Not on file · **Redacted:** no\n',
      );
      expect(rendered).toContain(
        '### (no callsign) · USI 79\n- **Licensee:** Redacted (individual licensee) · **Redacted:** yes\n',
      );
      expect(rendered).toContain('**Lease:** yes');
      expect(rendered.endsWith('**nextCursor:** abc_DEF-1')).toBe(true);
    });
  });
});

describe('lease search by parent FRN', () => {
  const lessor_frn = '0003334444';
  let fixture: FixtureIndex;
  beforeAll(async () => {
    fixture = await buildFixtureIndex({ weekly: { paging: LEASE_PARTIES_WEEKLY } });
    const store = createUlsStore(join(fixture.mirrorDir, fixture.generation));
    try {
      // Duplicate link, multiple matching parents, unrelated parent, and an LL on a non-lease.
      (await store.raw()).exec(`
        UPDATE licenses SET frn = '0003334444' WHERE usi IN (7304, 2007);
        UPDATE licenses SET frn = '0001112222' WHERE usi = 7301;
        UPDATE licenses SET license_status = 'C' WHERE usi = 2004;
        INSERT INTO lease_links (lease_usi, parent_usi, parent_callsign) VALUES
          (2002, 2001, 'KZZ801'), (2002, 7304, NULL), (2002, 7301, 'KZZ731'),
          (7303, 2007, NULL), (7301, 2001, 'KZZ801'), (7306, 7398, 'KZZ801');
      `);
    } finally {
      await store.close();
    }
  });
  beforeEach(async () => {
    await useIndex(fixture.mirrorDir);
  });
  afterAll(async () => {
    await releaseIndex();
    await fixture.dispose();
  });

  it('limits parent identifiers to distinct matches and filters on the lease', async () => {
    const input = {
      lessor_frn,
      frn: '4445555',
      callsign: 'L000000001',
      market_code: 'BTA138',
      radio_service: 'BR',
      state: 'MN',
      granted_after: '2015-05-05',
    };
    const result = await run(input);
    const data = page(result);
    expect(data.totalCount).toBe(1);
    expect(data.licenses[0]?.leasedFrom).toEqual([
      { usi: '2001', callsign: 'KZZ801', frn: lessor_frn },
      { usi: '7304', callsign: 'KZZ734', frn: lessor_frn },
    ]);
    expectCarries(contractText(result), data);
    expect(JSON.stringify(result)).not.toMatch(/Morgan|TACOMA|KZZ731/);
    for (const change of [
      { frn: lessor_frn },
      { market_code: 'BTA028' },
      { radio_service: 'CD' },
      { state: 'ND' },
      { granted_after: '2015-05-06' },
    ]) {
      expect(page(await run({ ...input, ...change })).totalCount).toBe(0);
    }
  });

  it('keeps the lessee redacted and omits an unfiled parent callsign', async () => {
    const result = await run({ lessor_frn, callsign: 'L000073003' });
    expect(page(result).licenses).toMatchObject([
      {
        licenseeRedacted: true,
        licenseeName: null,
        leasedFrom: [{ usi: '2007', frn: lessor_frn }],
      },
    ]);
    expect(contractText(result)).toContain('(no callsign) · USI 2007');
    expect(JSON.stringify(result)).not.toMatch(/Jordan|OLYMPIA|Legacy Broadband/);
    const byName = { lessor_frn, licensee: 'Jordan' };
    expect(page(await run(byName)).totalCount).toBe(0);
    await useIndex(fixture.mirrorDir, { redactIndividuals: false });
    expect(usis(page(await run(byName)).licenses)).toEqual(['7303']);
  });

  it('requires an indexed parent USI with a filed FRN, even if a callsign matches', async () => {
    for (const callsign of ['L000073006', 'L000073008']) {
      const result = await run({ lessor_frn, status: 'any', callsign });
      expect(page(result)).toMatchObject({ totalCount: 0, licenses: [] });
      expect(page(result).notice).toContain('missing parent or unfiled FRN');
      expect(contractText(result)).toContain('missing parent or unfiled FRN');
    }
  });

  it('defaults to active leases and discloses a clamped limit', async () => {
    const result = await run({ lessor_frn, limit: 101 });
    expect(page(result)).toMatchObject({ totalCount: 3, cap: 100, truncated: false });
    expect(usis(page(result).licenses)).toEqual(['2002', '7303', '7305']);
    expect(contractText(result)).toContain('limit 101 was clamped to 100');
  });

  it.each([
    ['callsign', { radio_service: 'BR' }],
    ['rank', { licensee: 'le' }],
  ] as const)('counts leases once and binds the %s cursor', async (_, filters) => {
    const input = { ...filters, status: 'any', limit: 1 };
    const first = page(await run({ ...input, lessor_frn }));
    expect(first).toMatchObject({ totalCount: 2, truncated: true, shown: 1 });
    const cursor = first.nextCursor;
    if (!cursor) throw new Error('Expected a lease cursor');
    const last = page(await run({ ...input, lessor_frn: '333-4444', cursor }));
    expect(last).toMatchObject({ totalCount: 2, truncated: false, shown: 1 });
    expect(usis([...first.licenses, ...last.licenses]).sort()).toEqual(['2002', '2004']);
    for (const changed of [undefined, '1112222']) {
      expectDeclaredError(
        searchLicenses,
        await run({ ...input, lessor_frn: changed, cursor }),
        'invalid_cursor',
      );
    }
    const [generation, tag, digest, ...key] = JSON.parse(
      Buffer.from(cursor, 'base64url').toString(),
    );
    const legacy = forgeCursor(generation, tag, ...key);
    expectDeclaredError(
      searchLicenses,
      await run({ ...input, lessor_frn, cursor: legacy }),
      'invalid_cursor',
    );
    const past = forgeCursor(generation, tag, digest, tag === 'c' ? 'Z' : 1, 99999);
    expect(page(await run({ ...input, lessor_frn, cursor: past }))).toMatchObject({
      totalCount: 2,
      shown: 0,
      truncated: false,
      licenses: [],
    });
  });

  it.each(['12345678901', 'bad', '---'])('rejects malformed lessor_frn %j', async (value) => {
    const error = errorOf(await run({ lessor_frn: value }));
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['lessor_frn'] })]);
  });
});

describe('licensee names joined by - or &', () => {
  let carriers: FixtureIndex;
  beforeAll(async () => {
    carriers = await buildFixtureIndex({ weekly: { paging: carrierNamesWeekly() } });
  });
  beforeEach(async () => {
    await useIndex(carriers.mirrorDir);
  });
  afterAll(async () => {
    await releaseIndex();
    await carriers.dispose();
  });

  it.each([
    ['T-Mobile', ['6001']],
    ['t-mobile license', ['6001']],
    ['AT&T', ['6004']],
    ['AT & T', ['6004']],
    ['T Mobile', ['6001']],
  ])('matches %s as joined words, not one-letter prefixes', async (licensee, expected) => {
    const result = page(await run({ licensee }));
    expect(usis(result.licenses)).toEqual(expected);
    expect(result.totalCount).toBe(expected.length);
  });

  it('still matches a plain multi-word name as word prefixes in any order', async () => {
    const result = page(await run({ licensee: 'acme wire' }));
    expect(new Set(usis(result.licenses))).toEqual(new Set(['6006', '6007']));
  });
});

describe('market codes', () => {
  let markets: FixtureIndex;
  beforeAll(async () => {
    markets = await buildFixtureIndex({
      groups: ['paging'],
      weekly: { paging: MARKET_CODES_WEEKLY },
    });
  });
  beforeEach(async () => {
    await useIndex(markets.mirrorDir, { services: ['paging'] });
  });
  afterAll(async () => {
    await releaseIndex();
    await markets.dispose();
  });

  const CODE_SOURCE =
    'market_code matches a market code exactly; codes come from the marketCode field of fcc_spectrum_search_licenses and fcc_spectrum_search_frequencies results.';

  it('searches by market code alone, normalized, on both surfaces', async () => {
    const result = await run({ market_code: 'pea16' });
    const structured = page(result);
    expect(structured).toMatchObject({
      totalCount: 2,
      shown: 2,
      truncated: false,
      appliedFilters: { market_code: 'PEA016', status: 'A' },
    });
    expect(usis(structured.licenses)).toEqual(['8003', '8004']);
    expect(structured.licenses.map((license) => license.marketCode)).toEqual(['PEA016', 'PEA016']);
    expect(structured.notice).toBeUndefined();
    const rendered = contractText(result);
    expect(rendered).toContain('- **Market:** PEA016 — Seattle, WA');
    expect(rendered).toContain('market_code="PEA016"');
    expectCarries(rendered, structured.licenses);
  });

  it('keeps two codes apart, and every status under "any"', async () => {
    expect(usis(page(await run({ market_code: 'PEA017' })).licenses)).toEqual(['8005']);
    expect(usis(page(await run({ market_code: 'PEA016', status: 'any' })).licenses)).toEqual([
      '8003',
      '8004',
      '8006',
    ]);
    expect(page(await run({ frn: '800003' })).totalCount).toBe(2);
    expect(usis(page(await run({ frn: '800003', market_code: 'PEA017' })).licenses)).toEqual([
      '8005',
    ]);
  });

  it.each([
    ['d6037', 'D06037', '8008'],
    [' nw ', 'NW', '8007'],
    ['cma-020', 'CMA020', '8001'],
  ])('reads %s as %s', async (input, code, first) => {
    const structured = page(await run({ market_code: input }));
    expect(structured.appliedFilters).toMatchObject({ market_code: code });
    expect(structured.licenses[0]?.usi).toBe(first);
  });

  it("withholds an individual's name and city on a market-code search", async () => {
    const individual = page(await run({ market_code: 'PEA016' })).licenses.find(
      (license) => license.usi === '8004',
    );
    expect(individual).toMatchObject({ licenseeName: null, licenseeRedacted: true });
    expect(individual).not.toHaveProperty('licenseeCity');
  });

  it('pages a market-code search past its first page', async () => {
    const first = page(await run({ market_code: 'PEA016', status: 'any', limit: 1 }));
    expect(first).toMatchObject({ totalCount: 3, shown: 1, truncated: true });
    const second = page(
      await run({ market_code: 'PEA016', status: 'any', limit: 1, cursor: first.nextCursor }),
    );
    const third = page(
      await run({ market_code: 'PEA016', status: 'any', limit: 1, cursor: second.nextCursor }),
    );
    expect([first, second, third].flatMap((result) => usis(result.licenses))).toEqual([
      '8003',
      '8004',
      '8006',
    ]);
    expect(third.nextCursor).toBeUndefined();
  });

  it('says where codes come from when a well-formed code matches nothing', async () => {
    const result = await run({ market_code: 'PEA999' });
    const structured = page(result);
    expect(structured).toMatchObject({ totalCount: 0, shown: 0, licenses: [] });
    expect(structured.notice).toBe(`${ACTIVE_ONLY} ${CODE_SOURCE}`);
    expect(contractText(result)).toContain(CODE_SOURCE);
  });

  it.each([['Seattle'], ['PEA0016'], ['16']])(
    'rejects market_code %s with InvalidParams',
    async (market_code) => {
      const error = errorOf(await run({ market_code }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toContain('market_code: Invalid string: must match pattern');
    },
  );
});

describe('expiration and grant date bounds', () => {
  let dated: FixtureIndex;
  beforeAll(async () => {
    dated = await buildFixtureIndex({
      groups: ['paging'],
      weekly: { paging: LICENSE_DATES_WEEKLY },
    });
  });
  beforeEach(async () => {
    await useIndex(dated.mirrorDir, { services: ['paging'] });
  });
  afterAll(async () => {
    await releaseIndex();
    await dated.dispose();
  });

  /** FRN 0009200000 holds every record of the dated fixture, USIs 9201–9208. */
  const FRN = { frn: '9200000' };
  const BOUNDS = ['expires_after', 'expires_before', 'granted_after', 'granted_before'] as const;

  it('keeps active records expiring by a date on both surfaces, echoing the bound', async () => {
    const result = await run({ ...FRN, expires_before: '2027-06-30' });
    const structured = page(result);
    expect(structured).toMatchObject({
      totalCount: 3,
      shown: 3,
      truncated: false,
      appliedFilters: { frn: '0009200000', status: 'A', expires_before: '2027-06-30' },
    });
    expect(usis(structured.licenses)).toEqual(['9201', '9202', '9207']);
    expect(structured.licenses.map((license) => license.expiredDate)).toEqual([
      '2027-06-29',
      '2027-06-30',
      '2026-12-31',
    ]);
    expect(structured.notice).toBeUndefined();
    const rendered = contractText(result);
    expect(rendered).toContain(
      '**Applied filters:** frn="0009200000" · status="A" · expires_before="2027-06-30"',
    );
    expectCarries(rendered, structured.licenses);
  });

  it('applies every bound inclusively, alone and paired, and echoes each', async () => {
    const result = page(
      await run({
        ...FRN,
        status: 'any',
        expires_after: '2027-06-30',
        expires_before: '2028-02-29',
        granted_after: '2017-07-01',
        granted_before: '2024-02-29',
      }),
    );
    expect(usis(result.licenses)).toEqual(['9202', '9208']);
    expect(result.appliedFilters).toEqual({
      frn: '0009200000',
      status: 'any',
      expires_after: '2027-06-30',
      expires_before: '2028-02-29',
      granted_after: '2017-07-01',
      granted_before: '2024-02-29',
    });
    expect(
      usis(
        page(await run({ ...FRN, granted_after: '2017-06-30', granted_before: '2017-06-30' }))
          .licenses,
      ),
    ).toEqual(['9201']);
  });

  it('never matches a record without the bounded date', async () => {
    const expiring = page(await run({ ...FRN, status: 'any', expires_after: '1900-01-01' }));
    expect(usis(expiring.licenses)).not.toContain('9204');
    expect(usis(expiring.licenses)).not.toContain('9206');
    expect(expiring.totalCount).toBe(6);
    const granted = page(await run({ ...FRN, status: 'any', granted_before: '2099-12-31' }));
    expect(usis(granted.licenses)).not.toContain('9204');
    expect(usis(granted.licenses)).not.toContain('9207');
    expect(granted.totalCount).toBe(6);
  });

  it('keeps relevance order and an exact total on a bounded name search', async () => {
    const ranked = page(await run({ licensee: 'dated', limit: 100 })).licenses;
    const result = page(await run({ licensee: 'dated', expires_before: '2027-06-30' }));
    expect(result.totalCount).toBe(3);
    expect(usis(result.licenses)).toEqual(
      usis(ranked).filter((usi) => ['9201', '9202', '9207'].includes(usi)),
    );
  });

  it('pages a bounded search, and fails invalid_cursor when a bound changes between pages', async () => {
    const input = { ...FRN, status: 'any', granted_after: '2017-07-01', limit: 2 };
    const one = page(await run(input));
    expect(one).toMatchObject({ totalCount: 4, shown: 2, truncated: true });
    const two = page(await run({ ...input, limit: 3, cursor: one.nextCursor }));
    expect(usis([...one.licenses, ...two.licenses])).toEqual(['9202', '9203', '9206', '9208']);
    for (const changed of [
      { granted_after: '2017-07-02' },
      { granted_after: undefined },
      { expires_before: '2099-12-31' },
    ]) {
      expectDeclaredError(
        searchLicenses,
        await run({ ...input, ...changed, cursor: one.nextCursor }),
        'invalid_cursor',
      );
    }
  });

  it.each(BOUNDS)('fails no_criteria with %s and no search field', async (bound) => {
    const error = expectDeclaredError(
      searchLicenses,
      await run({ [bound]: '2027-06-30', status: 'any' }),
      'no_criteria',
    );
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
  });

  it.each([
    ['expires', { expires_after: '2027-07-01', expires_before: '2027-06-30' }],
    ['granted', { granted_after: '2017-07-01', granted_before: '2017-06-30' }],
  ])('fails invalid_date_range when %s_after is later than %s_before', async (prefix, range) => {
    const result = await run({ ...FRN, ...range });
    const error = expectDeclaredError(searchLicenses, result, 'invalid_date_range');
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    const [after, before] = Object.values(range);
    expect(error.message).toBe(
      `${prefix}_after (${after}) is later than ${prefix}_before (${before}); no record can match.`,
    );
    // Equal bounds match that one day.
    expect(page(await run({ ...FRN, ...range, [`${prefix}_after`]: before })).totalCount).toBe(1);
  });

  it('says how the bounds narrowed a search that finds nothing', async () => {
    const result = await run({
      ...FRN,
      expires_after: '2030-01-01',
      granted_after: '2017-01-01',
      granted_before: '2017-12-31',
    });
    const structured = page(result);
    expect(structured.totalCount).toBe(0);
    const fragment =
      'Only records expiring on or after 2030-01-01 and granted 2017-01-01 through 2017-12-31 were searched; a record that files no such date never matches, so widen or drop the date bounds.';
    expect(structured.notice).toBe(
      `Only active records were searched; pass status "any" to include expired, cancelled, and terminated licenses. ${fragment} No record matching these filters carries FRN 0009200000; some licensees file no FRN, so also search by licensee name.`,
    );
    expect(contractText(result)).toContain(fragment);
  });

  it.each([
    [
      'a date bound',
      { callsign: 'KZZ921', expires_before: '2027-06-28' },
      'Only records expiring on or before 2027-06-28 were searched; a record that files no such date never matches, so widen or drop the date bounds. ',
    ],
    ['the default status', { callsign: 'KZZ925' }, ''],
  ])(
    'keeps the zero-hit callsign fragment true when %s excludes an indexed callsign',
    async (_label, input, dateFragment) => {
      // The callsign is indexed: with no status or date bound the same search finds it.
      expect(page(await run({ callsign: input.callsign, status: 'any' })).totalCount).toBe(1);
      const result = await run(input);
      const structured = page(result);
      expect(structured.totalCount).toBe(0);
      const fragment = `No record matching these filters carries callsign ${input.callsign} in the indexed service groups; call fcc_spectrum_get_license with this callsign, which reads every status and takes no other filter, or fcc_spectrum_list_reference with topic "coverage" to confirm the service group is loaded.`;
      expect(structured.notice).toBe(`${ACTIVE_ONLY} ${dateFragment}${fragment}`);
      expect(contractText(result)).toContain(fragment);
    },
  );

  it.each(BOUNDS)('reads a blank %s as unset', async (bound) => {
    const result = page(await run({ ...FRN, [bound]: '  ' }));
    expect(result.appliedFilters).toEqual({ frn: '0009200000', status: 'A' });
    expect(result.totalCount).toBe(7);
  });

  it.each(
    BOUNDS.flatMap((bound) =>
      ['2027-02-30', '2027-6-30', '06/30/2027', '2027-06-30T00:00:00Z'].map(
        (value) => [bound, value] as const,
      ),
    ),
  )('rejects %s %j with InvalidParams', async (bound, value) => {
    const error = errorOf(await run({ ...FRN, [bound]: value }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.issues).toEqual([expect.objectContaining({ path: [bound] })]);
  });

  it('accepts a leap day and advertises each bound as a calendar date', () => {
    for (const bound of BOUNDS) {
      expect(searchLicenses.input.safeParse({ ...FRN, [bound]: '2028-02-29' }).success).toBe(true);
    }
    const advertised = z.toJSONSchema(searchLicenses.input, { io: 'input' }) as {
      properties: Record<string, { format?: string; pattern?: string; type?: string }>;
    };
    for (const bound of BOUNDS) {
      expect(advertised.properties[bound]).toMatchObject({
        type: 'string',
        format: 'date',
        pattern: expect.any(String),
      });
    }
  });
});
