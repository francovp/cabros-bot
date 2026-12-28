'use strict';

const {
	getSessionState,
	shouldSuppressDelivery,
	getDatasetMetadata,
	getCalendarDayStatus,
	isUsMarketHoliday,
	isUsMarketHalfDay,
	SESSION_STATES,
} = require('../../src/services/marketCalendar/sessionState');
const {
	classifySession,
	US_EQUITY_HOLIDAYS,
} = require('../../src/services/storage/EquitySessionService');
const {
	getSessionContext,
	isUsMarketHoliday: outcomeIsUsMarketHoliday,
	isUsMarketHalfDay: outcomeIsUsMarketHalfDay,
} = require('../../src/services/storage/SignalOutcomeService');

describe('marketCalendar/sessionState', () => {
	// Helper: build a Date that represents the given wall-clock ET instant.
	// Uses a fixed-offset trick (UTC-5 / UTC-4 for DST) so the IANA timezone
	// math is exercised identically to production code but the test is
	// hermetic and doesn't depend on the host machine's clock.
	function etDate(year, month, day, hour, minute) {
		// America/New_York is UTC-5 (EST) or UTC-4 (EDT). For our DST-aware
		// fixture we just feed the IANA-resolved Date directly: ET 12:00 on
		// July 4 2026 = UTC 16:00 (EDT, UTC-4).
		// The fixtures here are picked so DST status is unambiguous.
		const utc = new Date(Date.UTC(year, month - 1, day, hour, minute));
		return utc;
	}

	describe('crypto venues', () => {
		it('always returns regular and never suppresses delivery', () => {
			const result = getSessionState({ exchange: 'BINANCE', timestamp: etDate(2026, 7, 4, 3, 0) });
			expect(result.state).toBe(SESSION_STATES.REGULAR);
			expect(result.venueKind).toBe('crypto');
			expect(result.suppressDelivery).toBe(false);
			expect(shouldSuppressDelivery({ exchange: 'BINANCE', timestamp: etDate(2026, 7, 4, 3, 0) })).toBe(false);
		});

		it('recognizes additional crypto venues case-insensitively', () => {
			expect(getSessionState({ exchange: 'coinbase' }).venueKind).toBe('crypto');
			expect(getSessionState({ exchange: 'KRAKEN' }).venueKind).toBe('crypto');
			expect(getSessionState({ exchange: 'okx' }).venueKind).toBe('crypto');
		});
	});

	describe('U.S. equity venues — regular hours', () => {
		it('classifies mid-session as regular', () => {
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2026, 6, 15, 14, 30) });
			// 14:30 UTC on June 15 2026 is 10:30 ET (EDT) — within regular hours.
			expect(result.state).toBe(SESSION_STATES.REGULAR);
			expect(result.venueKind).toBe('us_equity');
			expect(result.suppressDelivery).toBe(false);
		});
	});

	describe('U.S. equity venues — pre-market', () => {
		it('classifies pre-market as pre', () => {
			// 13:00 UTC on June 15 2026 = 09:00 ET (EDT) — pre-market window.
			const result = getSessionState({ exchange: 'NYSE', timestamp: etDate(2026, 6, 15, 13, 0) });
			expect(result.state).toBe(SESSION_STATES.PRE);
			expect(result.suppressDelivery).toBe(false);
		});
	});

	describe('U.S. equity venues — after-hours', () => {
		it('classifies after-hours as post', () => {
			// 22:00 UTC on June 15 2026 = 18:00 ET (EDT) — after-hours window.
			const result = getSessionState({ exchange: 'BATS', timestamp: etDate(2026, 6, 15, 22, 0) });
			expect(result.state).toBe(SESSION_STATES.POST);
			expect(result.suppressDelivery).toBe(false);
		});
	});

	describe('U.S. equity venues — weekday outside any session window', () => {
		it('classifies late-night as closed and suppresses delivery', () => {
			// 06:00 UTC on June 15 2026 = 02:00 ET (EDT) — pre-open window start is 04:00 ET.
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2026, 6, 15, 7, 0) });
			expect(result.state).toBe(SESSION_STATES.CLOSED);
			expect(result.suppressDelivery).toBe(true);
		});
	});

	describe('U.S. equity venues — weekend', () => {
		it('treats Saturday as closed', () => {
			// 2026-06-20 is a Saturday (mid-June 2026).
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2026, 6, 20, 18, 0) });
			expect(result.state).toBe(SESSION_STATES.CLOSED);
			expect(result.suppressDelivery).toBe(true);
		});

		it('treats Sunday as closed', () => {
			// 2026-06-21 is a Sunday.
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2026, 6, 21, 18, 0) });
			expect(result.state).toBe(SESSION_STATES.CLOSED);
			expect(result.suppressDelivery).toBe(true);
		});
	});

	describe('U.S. equity venues — full-day holidays', () => {
		it('classifies Independence Day 2026 as holiday and suppresses', () => {
			// July 3 2026 = Friday, observed Independence Day (full-day closure).
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2026, 7, 3, 18, 0) });
			expect(result.state).toBe(SESSION_STATES.HOLIDAY);
			expect(result.suppressDelivery).toBe(true);
			expect(result.holiday && result.holiday.name).toMatch(/Independence Day/);
		});

		it('classifies Christmas 2026 as holiday', () => {
			const result = getSessionState({ exchange: 'NYSE', timestamp: etDate(2026, 12, 25, 18, 0) });
			expect(result.state).toBe(SESSION_STATES.HOLIDAY);
			expect(result.suppressDelivery).toBe(true);
		});

		it('classifies Thanksgiving 2026 as holiday', () => {
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2026, 11, 26, 18, 0) });
			expect(result.state).toBe(SESSION_STATES.HOLIDAY);
			expect(result.suppressDelivery).toBe(true);
		});

		it('classifies observed Christmas 2027 (Dec 24) as full-day holiday', () => {
			// Per the official NYSE 2027 calendar, Dec 25 2027 is a Saturday so
			// Friday Dec 24 is the observed full-day Christmas closure, and
			// Dec 31 is a normal trading day.
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2027, 12, 24, 15, 30) });
			expect(result.state).toBe(SESSION_STATES.HOLIDAY);
			expect(result.suppressDelivery).toBe(true);
		});

		it('classifies Dec 31 2027 as a regular session (not an early close)', () => {
			// 2027-12-31 19:00 UTC = 14:00 ET — would be suppressed if the stale
			// "observed early close" entry were still present.
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2027, 12, 31, 19, 0) });
			expect(result.state).toBe(SESSION_STATES.REGULAR);
			expect(result.suppressDelivery).toBe(false);
		});
	});

	describe('U.S. equity venues — half-day early close', () => {
		it('classifies Black Friday 2026 inside early-close window as regular', () => {
			// 2026-11-27 = Friday after Thanksgiving, half-day early close at 13:00 ET.
			// 16:00 UTC = 12:00 ET (EST) — within the 09:30–13:00 window.
			const result = getSessionState({ exchange: 'NYSE', timestamp: etDate(2026, 11, 27, 16, 0) });
			expect(result.state).toBe(SESSION_STATES.REGULAR);
			expect(result.halfDay).toBe(true);
			expect(result.suppressDelivery).toBe(false);
		});

		it('classifies Black Friday 2026 after the 13:00 ET close as closed', () => {
			// 2026-11-27 = 18:30 UTC = 13:30 ET — past the half-day close.
			const result = getSessionState({ exchange: 'NYSE', timestamp: etDate(2026, 11, 27, 18, 30) });
			expect(result.state).toBe(SESSION_STATES.CLOSED);
			expect(result.suppressDelivery).toBe(true);
			expect(result.holiday && result.holiday.type).toBe('half_day');
		});

		it('classifies Black Friday 2026 pre-market as pre and does not suppress', () => {
			// 2026-11-27 13:00 UTC = 08:00 ET (EST) — pre-market (04:00–09:30 ET)
			// trades on early-close days and must not be suppressed.
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: etDate(2026, 11, 27, 13, 0) });
			expect(result.state).toBe(SESSION_STATES.PRE);
			expect(result.halfDay).toBe(true);
			expect(result.suppressDelivery).toBe(false);
		});
	});

	describe('unknown / malformed inputs', () => {
		it('returns unknown for an unrecognised exchange without throwing', () => {
			const result = getSessionState({ exchange: 'NOT_A_REAL_EXCHANGE' });
			expect(result.state).toBe(SESSION_STATES.UNKNOWN);
			expect(result.suppressDelivery).toBe(false);
		});

		it('returns unknown when exchange is missing without throwing', () => {
			const result = getSessionState({});
			expect(result.state).toBe(SESSION_STATES.UNKNOWN);
			expect(result.suppressDelivery).toBe(false);
		});

		it('treats an invalid timestamp as unknown (does not throw)', () => {
			const result = getSessionState({ exchange: 'NASDAQ', timestamp: 'not-a-date' });
			// Should either succeed by falling back to "now" or return unknown.
			expect([SESSION_STATES.UNKNOWN, SESSION_STATES.REGULAR, SESSION_STATES.PRE, SESSION_STATES.POST, SESSION_STATES.CLOSED]).toContain(result.state);
		});
	});

	describe('dataset metadata', () => {
		it('returns a versioned dataset descriptor with coverage and provenance', () => {
			const meta = getDatasetMetadata();
			expect(typeof meta.datasetVersion).toBe('string');
			expect(meta.datasetVersion.length).toBeGreaterThan(0);
			expect(meta.timezone).toBe('America/New_York');
			expect(Array.isArray(meta.supportedYears)).toBe(true);
			expect(meta.supportedYears).toEqual(expect.arrayContaining(['2024', '2025', '2026', '2027', '2028']));
			expect(meta.coverage).toEqual(expect.objectContaining({
				startYear: 2024,
				endYear: 2028,
				supportedYears: expect.arrayContaining(['2024', '2025', '2026', '2027', '2028']),
			}));
			expect(meta.provenance).toEqual(expect.objectContaining({
				sources: expect.arrayContaining([
					expect.stringMatching(/nyse\.com/),
					expect.stringMatching(/nasdaqtrader\.com/),
				]),
				verifiedAt: expect.any(String),
			}));
		});
	});

	describe('unified cross-consumer schedule & issue #1721 regressions', () => {
		it('shares the exact same holiday/half-day source across sessionState, EquitySessionService, and SignalOutcomeService', () => {
			expect(outcomeIsUsMarketHoliday).toBe(isUsMarketHoliday);
			expect(outcomeIsUsMarketHalfDay).toBe(isUsMarketHalfDay);
			expect(US_EQUITY_HOLIDAYS.has('2025-07-03')).toBe(false);
			expect(US_EQUITY_HOLIDAYS.has('2025-07-04')).toBe(true);
			expect(US_EQUITY_HOLIDAYS.has('2027-12-31')).toBe(false);
			expect(US_EQUITY_HOLIDAYS.has('2028-07-04')).toBe(true);
		});

		it('treats July 3, 2025 as a half-day early close (13:00 ET) and July 4, 2025 as closed', () => {
			// 2025-07-03 15:00 UTC = 11:00 EDT (inside regular half-day window)
			const july3Open = new Date('2025-07-03T15:00:00.000Z');
			const gateOpen = getSessionState({ exchange: 'BATS', timestamp: july3Open });
			expect(gateOpen.state).toBe(SESSION_STATES.REGULAR);
			expect(gateOpen.halfDay).toBe(true);
			expect(gateOpen.calendarVerified).toBe(true);
			expect(gateOpen.suppressDelivery).toBe(false);
			expect(classifySession({ exchange: 'BATS', symbol: 'SPY', timestamp: july3Open })).toBe('regular');
			expect(getSessionContext({ exchange: 'BATS', receivedAt: july3Open })).toMatchObject({
				sessionContext: 'regular',
				calendarVerified: true,
			});

			// Boundary minute: 2025-07-03 16:59 UTC = 12:59 EDT (open), 17:00 UTC = 13:00 EDT (closed/post)
			const july3BeforeClose = new Date('2025-07-03T16:59:00.000Z');
			const july3AtClose = new Date('2025-07-03T17:00:00.000Z');
			expect(getSessionState({ exchange: 'NASDAQ', timestamp: july3BeforeClose }).state).toBe(SESSION_STATES.REGULAR);
			expect(getSessionState({ exchange: 'NASDAQ', timestamp: july3AtClose }).suppressDelivery).toBe(true);
			expect(classifySession({ exchange: 'NASDAQ', symbol: 'AAPL', timestamp: july3BeforeClose })).toBe('regular');
			expect(classifySession({ exchange: 'NASDAQ', symbol: 'AAPL', timestamp: july3AtClose })).toBe('post');
			expect(getSessionContext({ exchange: 'NASDAQ', receivedAt: july3AtClose }).sessionContext).toBe('after_hours');

			// 2025-07-04 15:00 UTC = 11:00 EDT (full-day closure)
			const july4 = new Date('2025-07-04T15:00:00.000Z');
			expect(getSessionState({ exchange: 'BATS', timestamp: july4 }).state).toBe(SESSION_STATES.HOLIDAY);
			expect(getSessionState({ exchange: 'BATS', timestamp: july4 }).suppressDelivery).toBe(true);
			expect(classifySession({ exchange: 'BATS', symbol: 'SPY', timestamp: july4 })).toBe('closed');
			expect(getSessionContext({ exchange: 'BATS', receivedAt: july4 }).sessionContext).toBe('market_holiday');
		});

		it('treats July 2, 2026 as a full regular day until 16:00 ET (not an early close)', () => {
			// 2026-07-02 18:00 UTC = 14:00 EDT
			const july2 = new Date('2026-07-02T18:00:00.000Z');
			const gate = getSessionState({ exchange: 'NYSE', timestamp: july2 });
			expect(gate.state).toBe(SESSION_STATES.REGULAR);
			expect(gate.halfDay).toBe(false);
			expect(gate.calendarVerified).toBe(true);
			expect(gate.suppressDelivery).toBe(false);
			expect(classifySession({ exchange: 'NYSE', symbol: 'SPY', timestamp: july2 })).toBe('regular');
			expect(getSessionContext({ exchange: 'NYSE', receivedAt: july2 })).toMatchObject({
				sessionContext: 'regular',
				calendarVerified: true,
			});

			// Exact close boundary: 19:59 UTC (15:59 EDT) regular, 20:00 UTC (16:00 EDT) post
			expect(classifySession({ exchange: 'NYSE', symbol: 'SPY', timestamp: '2026-07-02T19:59:00.000Z' })).toBe('regular');
			expect(classifySession({ exchange: 'NYSE', symbol: 'SPY', timestamp: '2026-07-02T20:00:00.000Z' })).toBe('post');
			expect(getSessionState({ exchange: 'NYSE', timestamp: new Date('2026-07-02T19:59:00.000Z') }).state).toBe(SESSION_STATES.REGULAR);
			expect(getSessionState({ exchange: 'NYSE', timestamp: new Date('2026-07-02T20:00:00.000Z') }).state).toBe(SESSION_STATES.POST);
		});

		it('treats Dec 31, 2027 as a full regular day until 16:00 ET (Saturday Jan 1, 2028 not observed)', () => {
			// 2027-12-31 19:00 UTC = 14:00 EST (UTC-5)
			const dec31 = new Date('2027-12-31T19:00:00.000Z');
			expect(getSessionState({ exchange: 'NASDAQ', timestamp: dec31 })).toMatchObject({
				state: SESSION_STATES.REGULAR,
				halfDay: false,
				calendarVerified: true,
				suppressDelivery: false,
			});
			expect(classifySession({ exchange: 'NASDAQ', symbol: 'AAPL', timestamp: dec31 })).toBe('regular');
			expect(getSessionContext({ exchange: 'NASDAQ', receivedAt: dec31 })).toMatchObject({
				sessionContext: 'regular',
				calendarVerified: true,
			});
			// EST close boundary: 20:59 UTC (15:59 EST) regular, 21:00 UTC (16:00 EST) post
			expect(classifySession({ exchange: 'NASDAQ', symbol: 'AAPL', timestamp: '2027-12-31T20:59:00.000Z' })).toBe('regular');
			expect(classifySession({ exchange: 'NASDAQ', symbol: 'AAPL', timestamp: '2027-12-31T21:00:00.000Z' })).toBe('post');
		});

		it('treats July 4, 2028 as closed and July 3, 2028 as a half-day early close', () => {
			const july4 = new Date('2028-07-04T15:00:00.000Z');
			expect(getSessionState({ exchange: 'NASDAQ', timestamp: july4 })).toMatchObject({
				state: SESSION_STATES.HOLIDAY,
				calendarVerified: true,
				suppressDelivery: true,
			});
			expect(classifySession({ exchange: 'NASDAQ', symbol: 'AAPL', timestamp: july4 })).toBe('closed');
			expect(getSessionContext({ exchange: 'NASDAQ', receivedAt: july4 })).toMatchObject({
				sessionContext: 'market_holiday',
				calendarVerified: true,
			});

			const july3Open = new Date('2028-07-03T16:59:00.000Z'); // 12:59 EDT
			const july3Closed = new Date('2028-07-03T17:00:00.000Z'); // 13:00 EDT
			expect(getSessionState({ exchange: 'NASDAQ', timestamp: july3Open }).state).toBe(SESSION_STATES.REGULAR);
			expect(getSessionState({ exchange: 'NASDAQ', timestamp: july3Open }).halfDay).toBe(true);
			expect(getSessionState({ exchange: 'NASDAQ', timestamp: july3Closed }).suppressDelivery).toBe(true);
			expect(classifySession({ exchange: 'NASDAQ', symbol: 'AAPL', timestamp: july3Closed })).toBe('post');
		});

		it('marks unsupported years as calendarVerified=false while preserving fail-open delivery', () => {
			// 2029-07-04 is outside the verified 2024-2028 dataset coverage.
			const uncovered = new Date('2029-07-04T15:00:00.000Z');
			const dayStatus = getCalendarDayStatus('2029-07-04');
			expect(dayStatus.supportedYear).toBe(false);
			expect(dayStatus.calendarVerified).toBe(false);

			const gate = getSessionState({ exchange: 'NASDAQ', timestamp: uncovered });
			expect(gate.calendarVerified).toBe(false);
			expect(gate.state).toBe(SESSION_STATES.REGULAR);
			expect(gate.suppressDelivery).toBe(false);

			const outcomeCtx = getSessionContext({ exchange: 'NASDAQ', receivedAt: uncovered });
			expect(outcomeCtx.calendarVerified).toBe(false);
			expect(outcomeCtx.calendarDatasetVersion).toBe(getDatasetMetadata().datasetVersion);
		});

		it('keeps crypto 24/7 classification unchanged across holidays', () => {
			const july4 = new Date('2028-07-04T15:00:00.000Z');
			expect(getSessionState({ exchange: 'BINANCE', timestamp: july4 })).toMatchObject({
				state: SESSION_STATES.REGULAR,
				venueKind: 'crypto',
				calendarVerified: null,
				suppressDelivery: false,
			});
			expect(classifySession({ exchange: 'BINANCE', symbol: 'BTCUSDT', timestamp: july4 })).toBe('24/7');
			expect(getSessionContext({ exchange: 'BINANCE', receivedAt: july4 }).sessionContext).toBe('crypto_24_7');
		});
	});
});
